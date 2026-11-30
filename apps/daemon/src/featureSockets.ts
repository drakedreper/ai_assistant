import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import type { DaemonFeature, FeatureSocket } from './features'
import type { Logger } from './log'
import { peerAllowed } from './net/peer'
import type { Security, Verdict } from './security'
import { duplicatedDecisionHeader } from './stage/upgrade'

/**
 * The generic, feature-owned WebSocket upgrade hook. ONE 'upgrade' listener serves every FeatureSocket of every feature.
 * It claims a path only while a feature that declares it is ON; otherwise it does nothing and the main /ws handler
 * (src/ws.ts) answers 404 as for any unknown path, so an off feature opens no door at all.
 *
 * For a claimed path, in this order, before the upgrade completes (a plain HTTP answer, no socket is created):
 *   1. the request target carries no query string (a token in a URL would reach logs and history: refused, never read);
 *   2. the peer is loopback (a private address only in container mode, see net/peer.ts);
 *   3. HTTP/1.1, and Host, Origin and Authorization each at most once (an ambiguous request is refused, not judged);
 *   4. auth 'session': Host, Origin (required) and the browser session cookie, exactly like /ws (security.checkUpgrade);
 *      auth { bearer }: Host, Origin absent or allowlisted, then the feature's token check; the cookie is never read;
 *   5. the socket's client limit, counting the handshakes still in progress; it is checked again when a handshake completes,
 *      and a socket over the limit is closed at once (1013).
 * Signing out closes the session sockets of the revoked sessions (dropRevoked, wired in app.ts). Turning the feature off
 * does not close open sockets by itself: the feature does that (it owns them).
 */

export interface FeatureUpgrades {
  /** Is `pathname` a feature socket that is open right now (registered, and its feature on)? */
  claims(pathname: string): boolean
  attach(server: Server): void
  /** Close (4401) every session socket whose session is no longer valid. */
  dropRevoked(): number
  stats(): { accepted: number; rejected: number }
  close(): Promise<void>
}

export interface FeatureUpgradeDeps {
  security: Security
  log: Logger
  features: readonly DaemonFeature[]
  /** Container mode (MIRA_CONTAINER=1): private peer addresses are accepted besides loopback. */
  containerMode?: boolean
  /** Test hook: the peer address check (default: net/peer.ts peerAllowed). */
  peerAllowed?: (address: string | undefined, containerMode: boolean) => boolean
  /** Test hook: runs a handshake that passed every check later, as an asynchronous handshake would (default: at once). */
  deferHandshake?: (complete: () => void) => void
  /** How often session sockets are checked against the session store, so a session that simply EXPIRES is dropped too (default 30 s). */
  heartbeatMs?: number
}

interface Entry {
  feature: DaemonFeature
  socket: FeatureSocket
  wss: WebSocketServer
  /** Handshakes that passed every check and have not completed (or failed) yet: they count against maxClients. */
  pending: number
}

function reject(socket: Duplex, status: number, code: string): void {
  const text: Record<number, string> = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 503: 'Service Unavailable' }
  const body = JSON.stringify({ error: code })
  socket.write(`HTTP/1.1 ${status} ${text[status] ?? 'Error'}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nCache-Control: no-store\r\n\r\n${body}`)
  socket.destroy()
}

/**
 * A feature socket path: under /ws/, plain characters only, and never one of the core doors. Nothing that STARTS with
 * /ws/stage or /ws/terminal either: the stage and terminal listeners see those first (the main /ws handler leaves every
 * /ws/stage* path to the stage door), so a feature door there would be answered by the wrong listener.
 */
export function assertFeatureSocketPath(featureId: string, path: string): void {
  const ok =
    typeof path === 'string' && /^\/ws\/[a-z0-9][a-z0-9-]{0,31}$/.test(path) && !path.startsWith('/ws/stage') && !path.startsWith('/ws/terminal')
  if (!ok) throw new Error(`feature ${featureId}: socket path ${String(path)} is not allowed`)
}

export function createFeatureUpgrades(deps: FeatureUpgradeDeps): FeatureUpgrades {
  const { security, log } = deps
  const containerMode = deps.containerMode === true
  const allowPeer = deps.peerAllowed ?? peerAllowed
  const runHandshake = deps.deferHandshake ?? ((complete: () => void) => complete())
  const stats = { accepted: 0, rejected: 0 }
  const entries = new Map<string, Entry>()
  const owners = new WeakMap<object, string | undefined>()
  let server: Server | undefined

  for (const feature of deps.features) {
    for (const socket of feature.sockets?.() ?? []) {
      assertFeatureSocketPath(feature.id, socket.path)
      if (entries.has(socket.path)) throw new Error(`socket ${socket.path} is declared twice (${entries.get(socket.path)!.feature.id} and ${feature.id})`)
      const wss = new WebSocketServer({ noServer: true, maxPayload: Math.max(1, Math.min(socket.maxPayload, 16 * 1024 * 1024)), perMessageDeflate: false })
      entries.set(socket.path, { feature, socket, wss, pending: 0 })
    }
  }

  const isOn = (e: Entry): boolean => {
    try {
      return e.feature.enabled()
    } catch {
      return false
    }
  }

  const pathOf = (req: IncomingMessage): string | undefined => {
    try {
      return new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    } catch {
      return undefined
    }
  }

  const claims = (pathname: string): boolean => {
    const e = entries.get(pathname)
    return e !== undefined && isOn(e)
  }

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const pathname = pathOf(req)
    if (pathname === undefined || !claims(pathname)) return // not ours (or the feature is off): the main handler answers
    const entry = entries.get(pathname)!
    socket.on('error', () => {})
    const no = (status: number, code: string): void => {
      stats.rejected++
      log.warn('rejected feature websocket upgrade', { feature: entry.feature.id, code })
      reject(socket, status, code)
    }
    if ((req.url ?? '').includes('?')) return no(400, 'no_query')
    if (!allowPeer(req.socket.remoteAddress, containerMode)) return no(403, containerMode ? 'peer_not_allowed' : 'not_loopback')
    if (req.httpVersion !== '1.1') return no(400, 'http_version')
    if (duplicatedDecisionHeader(req.rawHeaders ?? [])) return no(400, 'duplicate_header')

    const h = req.headers
    let verdict: Verdict
    let sessionKey: string | undefined
    if (entry.socket.auth === 'session') {
      verdict = security.checkUpgrade({
        ...(h.host !== undefined ? { host: h.host } : {}),
        ...(h.origin !== undefined ? { origin: h.origin } : {}),
        ...(h.cookie !== undefined ? { cookie: h.cookie } : {}),
      })
      if (verdict.ok) {
        const token = security.parseSessionCookie(h.cookie)
        sessionKey = token ? security.sessionKey(token) : undefined
      }
    } else {
      const host = security.checkHost(h.host)
      const origin = host.ok ? security.checkOrigin(h.origin, false) : host
      let tokenOk = false
      if (origin.ok) {
        try {
          tokenOk = entry.socket.auth.bearer(h.authorization) === true
        } catch {
          tokenOk = false
        }
      }
      verdict = !origin.ok ? origin : tokenOk ? { ok: true } : { ok: false, status: 401, code: 'unauthorized', message: 'A valid token is required' }
    }
    if (!verdict.ok) return no(verdict.status, verdict.code)
    const maxClients = entry.socket.maxClients ?? 4
    // Handshakes still in progress count too, so several arriving together cannot all pass this check.
    if (entry.wss.clients.size + entry.pending >= maxClients) return no(503, 'too_many_clients')
    const ownOrigin = security.isOwnOrigin(h.origin)

    entry.pending++
    let settled = false
    const settle = (): void => {
      if (settled) return
      settled = true
      entry.pending--
    }
    // A handshake that never completes (the socket closed, a bad key) gives its place back.
    socket.once('close', settle)
    const complete = (): void =>
      entry.wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
        settle()
        // handleUpgrade may complete later than the checks above: the feature may have been switched off in between.
        if (!isOn(entry)) {
          ws.close(1013, 'feature off')
          return
        }
        // And the limit is checked again (this socket is already counted in clients): never more than maxClients open.
        if (entry.wss.clients.size > maxClients) {
          stats.rejected++
          log.warn('rejected feature websocket upgrade', { feature: entry.feature.id, code: 'too_many_clients' })
          ws.close(1013, 'too many clients')
          return
        }
        stats.accepted++
        owners.set(ws, sessionKey)
        try {
          entry.socket.onConnection(ws, { sessionKey, ownOrigin, req })
        } catch (err) {
          log.warn('feature socket handler failed', { feature: entry.feature.id, error: err instanceof Error ? err.message : 'unknown' })
          ws.terminate()
        }
      })
    try {
      runHandshake(complete)
    } catch {
      settle()
      socket.destroy()
    }
  }

  const dropRevoked = (): number => {
    let n = 0
    for (const e of entries.values()) {
      if (e.socket.auth !== 'session') continue
      for (const ws of e.wss.clients) {
        const key = owners.get(ws)
        if (key !== undefined && security.validateSessionKey(key)) continue
        n++
        try {
          ws.close(4401, 'signed out')
        } catch {
          ws.terminate()
        }
        const t = setTimeout(() => ws.terminate(), 1000)
        t.unref?.()
      }
    }
    return n
  }
  let beat: ReturnType<typeof setInterval> | undefined

  return {
    claims,
    attach(s) {
      if (entries.size === 0) return // nothing declared: no listener at all
      server = s
      s.on('upgrade', onUpgrade)
      // Nothing fires when a session reaches its expiry, so look again on a timer (/ws and the terminal door do the same).
      if (!beat) {
        beat = setInterval(() => void dropRevoked(), deps.heartbeatMs ?? 30_000)
        beat.unref?.()
      }
    },
    dropRevoked,
    stats: () => ({ ...stats }),
    async close() {
      if (beat) clearInterval(beat)
      beat = undefined
      server?.off('upgrade', onUpgrade)
      server = undefined
      for (const e of entries.values()) for (const ws of e.wss.clients) ws.close(1001, 'daemon shutting down')
      const deadline = Date.now() + 500
      const open = (): number => [...entries.values()].reduce((a, e) => a + e.wss.clients.size, 0)
      while (open() > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
      for (const e of entries.values()) {
        for (const ws of e.wss.clients) ws.terminate()
        await new Promise<void>((resolve) => e.wss.close(() => resolve()))
      }
    },
  }
}
