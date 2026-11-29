import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import type { FeatureFactories } from '../src/app'
import type { DaemonFeature, FeatureSocket, FeatureSocketInfo } from '../src/features'
import { assertFeatureSocketPath, createFeatureUpgrades } from '../src/featureSockets'
import { createLogger } from '../src/log'
import { makeDaemon, type TestDaemon } from './helpers'

const SESSION_PATH = '/ws/feature-test'
const TOKEN_PATH = '/ws/feature-token'
const TOKEN = 'tok-0123456789abcdef'

const open: TestDaemon[] = []
const sockets: WebSocket[] = []
const servers: Server[] = []
afterEach(async () => {
  for (const s of sockets.splice(0)) s.terminate()
  for (const d of open.splice(0)) await d.cleanup()
  for (const s of servers.splice(0)) await new Promise<void>((r) => (s.close(() => r()), s.closeAllConnections()))
})

interface Seen {
  info: FeatureSocketInfo[]
}

function featureSockets(seen: Seen): FeatureSocket[] {
  const onConnection = (ws: WebSocket, info: FeatureSocketInfo): void => {
    seen.info.push(info)
    ws.send('hello-feature')
  }
  return [
    { path: SESSION_PATH, auth: 'session', maxPayload: 1024, onConnection },
    { path: TOKEN_PATH, auth: { bearer: (a) => a === `Bearer ${TOKEN}` }, maxPayload: 1024, onConnection },
  ]
}

function voiceWith(sw: { on: boolean }, seen: Seen): FeatureFactories {
  return { voice: (deps) => ({ id: 'voice', config: deps.config.voice, enabled: () => sw.on, sockets: () => featureSockets(seen), start: () => undefined, stop: async () => undefined }) }
}

/** A daemon really listening on an ephemeral loopback port, signed in over HTTP like a browser. */
async function live(factories?: FeatureFactories): Promise<TestDaemon & { origin: string; port: number; cookie: string }> {
  const d = await makeDaemon({ signIn: false, config: { port: 0 }, ...(factories ? { featureFactories: factories } : {}) })
  open.push(d)
  const info = await d.daemon.start()
  const origin = `http://127.0.0.1:${info.port}`
  const cookie = await new Promise<string>((resolve, reject) => {
    const body = JSON.stringify({ code: info.code })
    const req = httpRequest({ host: '127.0.0.1', port: info.port, method: 'POST', path: '/api/auth/exchange', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Origin: origin } }, (res) => {
      res.resume()
      res.on('end', () => resolve(String(res.headers['set-cookie']?.[0] ?? '').split(';')[0] ?? ''))
    })
    req.on('error', reject)
    req.end(body)
  })
  d.cookie = cookie
  return Object.assign(d, { origin, port: info.port, cookie })
}

type Outcome = { status: number; body: string } | { ws: WebSocket; first: string }

/** Try an upgrade: either the HTTP refusal (status and body) or the open socket and its first message. */
function tryUpgrade(url: string, headers: Record<string, string>): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers })
    sockets.push(ws)
    ws.on('unexpected-response', (_req, res) => {
      let body = ''
      res.on('data', (c: Buffer) => (body += c.toString()))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
    })
    ws.once('message', (data) => resolve({ ws, first: data.toString() }))
    ws.on('error', (err) => {
      if (!/Unexpected server response/.test(err.message)) reject(err)
    })
  })
}

const status = (o: Outcome): number => ('status' in o ? o.status : 101)

describe('feature sockets', () => {
  it('a feature socket path is not claimed while its feature is off: /ws answers 404 as for any unknown path', async () => {
    const sw = { on: false }
    const seen: Seen = { info: [] }
    const d = await live(voiceWith(sw, seen))
    const headers = { Origin: d.origin, Cookie: d.cookie }
    const unknown = await tryUpgrade(`ws://127.0.0.1:${d.port}/ws/no-such-door`, headers)
    const off = await tryUpgrade(`ws://127.0.0.1:${d.port}${SESSION_PATH}`, headers)
    expect(off).toEqual(unknown)
    expect(status(off)).toBe(404)
    expect(d.daemon.features.upgrades.claims(SESSION_PATH)).toBe(false)
    expect(seen.info).toEqual([])
  })

  it('a session socket needs Host, Origin and the cookie, and no query string; then the feature gets the socket', async () => {
    const sw = { on: true }
    const seen: Seen = { info: [] }
    const d = await live(voiceWith(sw, seen))
    const url = `ws://127.0.0.1:${d.port}${SESSION_PATH}`
    expect(status(await tryUpgrade(url, { Origin: d.origin }))).toBe(401) // no cookie
    expect(status(await tryUpgrade(url, { Cookie: d.cookie }))).toBe(403) // no Origin
    expect(status(await tryUpgrade(url, { Origin: 'http://evil.example', Cookie: d.cookie }))).toBe(403)
    expect(status(await tryUpgrade(url, { Origin: d.origin, Cookie: d.cookie, Host: `evil.example:${d.port}` }))).toBe(403)
    expect(status(await tryUpgrade(url, { Origin: d.origin, Cookie: 'aia_sid_0=forged' }))).toBe(401)
    expect(status(await tryUpgrade(`${url}?ticket=abc`, { Origin: d.origin, Cookie: d.cookie }))).toBe(400)
    // The bearer door's token opens nothing here.
    expect(status(await tryUpgrade(url, { Origin: d.origin, Authorization: `Bearer ${TOKEN}` }))).toBe(401)
    expect(seen.info).toEqual([])

    const ok = await tryUpgrade(url, { Origin: d.origin, Cookie: d.cookie })
    expect('ws' in ok && ok.first).toBe('hello-feature')
    expect(seen.info).toHaveLength(1)
    expect(seen.info[0]!.sessionKey).toMatch(/^[0-9a-f]{64}$/)
    expect(seen.info[0]!.ownOrigin).toBe(true)
  })

  it('a bearer socket needs its own token (the cookie alone opens nothing) and an allowlisted Origin if one is sent', async () => {
    const seen: Seen = { info: [] }
    const d = await live(voiceWith({ on: true }, seen))
    const url = `ws://127.0.0.1:${d.port}${TOKEN_PATH}`
    expect(status(await tryUpgrade(url, { Origin: d.origin, Cookie: d.cookie }))).toBe(401)
    expect(status(await tryUpgrade(url, { Authorization: 'Bearer wrong' }))).toBe(401)
    expect(status(await tryUpgrade(url, { Authorization: `Bearer ${TOKEN}`, Origin: 'http://evil.example' }))).toBe(403)
    const ok = await tryUpgrade(url, { Authorization: `Bearer ${TOKEN}` })
    expect('ws' in ok && ok.first).toBe('hello-feature')
    expect(seen.info.map((i) => i.sessionKey)).toEqual([undefined])
  })

  it('signing out closes the session sockets (4401); switching off stops new ones', async () => {
    const sw = { on: true }
    const seen: Seen = { info: [] }
    const d = await live(voiceWith(sw, seen))
    const ok = await tryUpgrade(`ws://127.0.0.1:${d.port}${SESSION_PATH}`, { Origin: d.origin, Cookie: d.cookie })
    if (!('ws' in ok)) throw new Error(`upgrade refused: ${ok.status}`)
    const closed = new Promise<number>((r) => ok.ws.on('close', (code) => r(code)))
    d.daemon.security.revokeAllSessions()
    expect(await closed).toBe(4401)
    sw.on = false
    const after = await tryUpgrade(`ws://127.0.0.1:${d.port}${SESSION_PATH}`, { Origin: d.origin, Cookie: d.cookie })
    expect(status(after)).toBe(404)
  })

  it('the main /ws feed is untouched', async () => {
    const d = await live(voiceWith({ on: true }, { info: [] }))
    const ok = await tryUpgrade(`ws://127.0.0.1:${d.port}/ws`, { Origin: d.origin, Cookie: d.cookie })
    expect('ws' in ok && JSON.parse(ok.first).type).toBe('hello')
    expect(status(await tryUpgrade(`ws://127.0.0.1:${d.port}/ws`, { Origin: d.origin }))).toBe(401)
  })

  it('refuses a peer that is not loopback (the second lock), before any auth', async () => {
    const d = await live()
    const seen: Seen = { info: [] }
    const f: DaemonFeature = { id: 'voice', enabled: () => true, sockets: () => featureSockets(seen), start: () => undefined, stop: async () => undefined }
    const upgrades = createFeatureUpgrades({ security: d.daemon.security, log: createLogger({ level: 'silent' }), features: [f], peerAllowed: () => false })
    const server = createServer()
    servers.push(server)
    upgrades.attach(server)
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const port = (server.address() as AddressInfo).port
    // Host must name the daemon's port (that is what security checks), the socket is this test server.
    const res = await tryUpgrade(`ws://127.0.0.1:${port}${SESSION_PATH}`, { Host: `127.0.0.1:${d.port}`, Origin: d.origin, Cookie: d.cookie })
    expect(res).toEqual({ status: 403, body: JSON.stringify({ error: 'not_loopback' }) })
    expect(seen.info).toEqual([])
    await upgrades.close()
  })

  it('socket paths: under /ws/, plain names, never a core door, never declared twice', () => {
    for (const bad of ['/ws', '/ws/', '/ws/stage', '/ws/terminal', '/ws/stagehand', '/ws/stage-2', '/ws/terminals', '/ws/terminal-x', '/ws/Voice', '/ws/voice/x', '/ws/voice?x', '/api/voice', 'ws/voice', '/ws/../x']) {
      expect(() => assertFeatureSocketPath('voice', bad), bad).toThrow(/not allowed/)
    }
    for (const good of ['/ws/voice', '/ws/stag', '/ws/term', '/ws/my-stage', '/ws/x-terminal']) expect(() => assertFeatureSocketPath('voice', good), good).not.toThrow()
    const seen: Seen = { info: [] }
    const f = (id: string): DaemonFeature => ({ id, enabled: () => true, sockets: () => featureSockets(seen), start: () => undefined, stop: async () => undefined })
    expect(() => createFeatureUpgrades({ security: {} as never, log: createLogger({ level: 'silent' }), features: [f('voice'), f('brain')] })).toThrow(/declared twice/)
  })

  it('the client limit counts handshakes still in progress: several arriving together never open more than maxClients', async () => {
    const d = await live()
    const seen: Seen = { info: [] }
    const capped: FeatureSocket = {
      path: TOKEN_PATH,
      auth: { bearer: (a) => a === `Bearer ${TOKEN}` },
      maxPayload: 1024,
      maxClients: 2,
      onConnection: (ws, info) => {
        seen.info.push(info)
        ws.send('hello-feature')
      },
    }
    const f: DaemonFeature = { id: 'voice', enabled: () => true, sockets: () => [capped], start: () => undefined, stop: async () => undefined }
    // Every handshake that passes the checks is held here and completed later, as an asynchronous handshake would be.
    const held: Array<() => void> = []
    const upgrades = createFeatureUpgrades({ security: d.daemon.security, log: createLogger({ level: 'silent' }), features: [f], deferHandshake: (c) => void held.push(c) })
    const server = createServer()
    servers.push(server)
    upgrades.attach(server)
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const port = (server.address() as AddressInfo).port
    const url = `ws://127.0.0.1:${port}${TOKEN_PATH}`
    const headers = { Host: `127.0.0.1:${d.port}`, Authorization: `Bearer ${TOKEN}` }

    type Attempt = { status: number; body: string } | { ws: WebSocket; first: string } | { closed: number }
    const attempt = (): Promise<Attempt> =>
      new Promise((resolve) => {
        const ws = new WebSocket(url, { headers })
        sockets.push(ws)
        ws.on('unexpected-response', (_req, res) => {
          let body = ''
          res.on('data', (c: Buffer) => (body += c.toString()))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
        })
        ws.once('message', (data) => resolve({ ws, first: data.toString() }))
        ws.once('close', (code) => resolve({ closed: code }))
        ws.on('error', () => undefined)
      })
    const waitFor = async (cond: () => boolean): Promise<void> => {
      const deadline = Date.now() + 5000
      while (!cond()) {
        if (Date.now() > deadline) throw new Error('timed out')
        await new Promise((r) => setTimeout(r, 10))
      }
    }
    const kind = (a: Attempt): string => ('status' in a ? `http ${a.status} ${a.body}` : 'ws' in a ? `open ${a.first}` : `closed ${a.closed}`)

    try {
      // Four together while none has completed: two are in progress, the other two are refused at once.
      const four = [attempt(), attempt(), attempt(), attempt()]
      await waitFor(() => held.length + upgrades.stats().rejected === 4)
      expect(held).toHaveLength(2)
      for (const c of held.splice(0)) c()
      const outcomes = (await Promise.all(four)).map(kind).sort()
      expect(outcomes).toEqual(['http 503 {"error":"too_many_clients"}', 'http 503 {"error":"too_many_clients"}', 'open hello-feature', 'open hello-feature'])
      expect(seen.info).toHaveLength(2)

      // A handshake abandoned before it completes gives its place back: close one of the two open sockets (one place free),
      // abandon a handshake in that place, and the place is free again (if the abandoned one were still counted, none would be).
      const opened = (await Promise.all(four)).filter((a): a is { ws: WebSocket; first: string } => 'ws' in a)
      const closed = new Promise((r) => opened[0]!.ws.once('close', r))
      opened[0]!.ws.close()
      await closed
      await new Promise((r) => setTimeout(r, 100))
      const abandoned = attempt()
      await waitFor(() => held.length === 1)
      for (const s of sockets) if (s.readyState === WebSocket.CONNECTING) s.terminate()
      expect(kind(await abandoned)).toMatch(/^closed /)
      await new Promise((r) => setTimeout(r, 200))
      held.splice(0).forEach((c) => c()) // completing it now does nothing: its socket is gone
      const rejectedBefore = upgrades.stats().rejected
      const two = [attempt(), attempt()]
      await waitFor(() => held.length + upgrades.stats().rejected - rejectedBefore === 2)
      expect(held).toHaveLength(1) // one place is free (two minus the one still open)
      for (const c of held.splice(0)) c()
      expect((await Promise.all(two)).map(kind).sort()).toEqual(['http 503 {"error":"too_many_clients"}', 'open hello-feature'])
    } finally {
      // whatever happened, nothing stays half open (a held handshake would keep the test server from closing)
      for (const c of held.splice(0)) c()
      await upgrades.close()
    }
  })
})
