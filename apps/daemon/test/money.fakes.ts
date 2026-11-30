import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LaunchLine, MoneySpawner, SidecarChild, SpawnRequest } from '../src/money/sidecar'

/**
 * Fakes for the Money tests (plan phase 3): a fake Atlas on 127.0.0.1 (port 0) that serves the recorded synthetic fixtures
 * and enforces Atlas's rules (one-time launch token, session cookie, X-Atlas only to mint), records every request and every
 * violation of the read-only contract; a fake process starter; a fake ATLAS_HOME folder. Nothing real is ever started.
 */

const FIXTURES = join(__dirname, 'fixtures', 'atlas')
export const fixture = (name: string): unknown => JSON.parse(readFileSync(join(FIXTURES, name), 'utf8'))

export const FIXTURE_ROUTES: Record<string, string> = {
  '/healthz': 'healthz.json',
  '/api/dashboard': 'dashboard.json',
  '/api/accounts': 'accounts.json',
  '/api/holdings': 'holdings.json',
  '/api/investments/summary': 'investments-summary.json',
  '/api/transactions': 'transactions.json',
  '/api/budgets?month=2026-11': 'budgets-2026-11.json',
  '/api/budgets?month=2026-10': 'budgets-2026-10.json',
  '/api/reports/cashflow?months=6': 'reports-cashflow-6.json',
  '/api/reports/networth?months=12': 'reports-networth-12.json',
  '/api/reports/spending': 'reports-spending.json',
  '/api/categories': 'categories.json',
  '/api/fx': 'fx.json',
  '/api/connections': 'connections.json',
  '/api/import/batches': 'import-batches.json',
}

export interface AtlasRequest {
  method: string
  url: string
  headers: IncomingMessage['headers']
}

export interface FakeAtlas {
  url: string
  port: number
  requests: AtlasRequest[]
  /** Read-only contract violations seen (a write, an X-Atlas outside minting, a path off the read list). */
  violations: string[]
  /** The launch token the fake accepts once (set by the fake spawner from the launch line). */
  expectToken(token: string): void
  /** Override one answer (path with query, exactly as requested). */
  override(pathAndQuery: string, answer: { status: number; body?: unknown } | undefined): void
  /** Forget every session (Atlas restarted or the session expired): the next /api read gets 401. */
  dropSessions(): void
  /** The session cookie values issued so far. */
  issuedCookies: string[]
  mintedTokens: string[]
  close(): Promise<void>
}

const READ_PATHS = new Set(['/healthz', '/api/dashboard', '/api/accounts', '/api/holdings', '/api/investments/summary', '/api/investments/income', '/api/transactions', '/api/budgets', '/api/reports/cashflow', '/api/reports/networth', '/api/reports/spending', '/api/reports/merchants', '/api/categories', '/api/fx', '/api/connections', '/api/import/batches'])

export async function startFakeAtlas(opts: { healthy?: () => boolean } = {}): Promise<FakeAtlas> {
  const requests: AtlasRequest[] = []
  const violations: string[] = []
  const overrides = new Map<string, { status: number; body?: unknown }>()
  let token: string | undefined
  let tokenUsed = false
  const sessions = new Set<string>()
  const issuedCookies: string[] = []
  const mintedTokens: string[] = []
  let n = 0
  const server: Server = createServer((req, res) => {
    const url = req.url ?? '/'
    const method = req.method ?? 'GET'
    requests.push({ method, url, headers: req.headers })
    req.resume()
    const path = url.split('?')[0] ?? '/'
    const send = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
      const text = typeof body === 'string' ? body : JSON.stringify(body)
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...headers })
      res.end(text)
    }
    const cookie = /atlas_session=([^;\s]+)/.exec(String(req.headers.cookie ?? ''))?.[1]
    const signedIn = cookie !== undefined && sessions.has(cookie)
    const xAtlas = req.headers['x-atlas'] !== undefined

    if (path === '/__desktop_auth') {
      if (method !== 'GET') violations.push(`${method} ${path}`)
      if (xAtlas) violations.push(`X-Atlas on ${path}`)
      const presented = new URL(url, 'http://x').searchParams.get('token')
      if (token && presented === token && !tokenUsed) {
        tokenUsed = true
        const s = `sess${++n}${'x'.repeat(30)}`
        sessions.add(s)
        issuedCookies.push(s)
        return send(303, '', { Location: '/', 'Set-Cookie': `atlas_session=${s}; Path=/; HttpOnly; SameSite=strict` })
      }
      const minted = mintedTokens.indexOf(presented ?? '')
      if (minted >= 0) {
        mintedTokens.splice(minted, 1)
        return send(303, '', { Location: '/' })
      }
      return send(403, 'Forbidden')
    }
    if (path === '/__desktop_token') {
      if (method !== 'POST') return send(405, { detail: 'Method not allowed' })
      if (!signedIn) return send(401, { detail: 'Not authenticated' })
      if (req.headers['x-atlas'] !== '1') return send(403, { detail: 'Missing X-Atlas header' })
      const t = `mint${++n}${'y'.repeat(30)}`
      mintedTokens.push(t)
      return send(200, { token: t, expires_in: 60 })
    }
    if (method !== 'GET') violations.push(`${method} ${url}`)
    if (xAtlas) violations.push(`X-Atlas on ${url}`)
    if (!READ_PATHS.has(path)) violations.push(`off-list ${url}`)
    if (path === '/healthz') {
      if (opts.healthy && !opts.healthy()) return send(503, { ok: false })
    } else if (!signedIn) {
      return send(401, { detail: 'Not authenticated' })
    }
    const o = overrides.get(url)
    if (o) return send(o.status, o.body ?? {})
    const file = FIXTURE_ROUTES[url]
    if (!file) return send(404, { detail: 'Not Found' })
    send(200, readFileSync(join(FIXTURES, file), 'utf8'))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    violations,
    expectToken: (t) => {
      token = t
      tokenUsed = false
    },
    override: (p, a) => (a ? overrides.set(p, a) : overrides.delete(p)),
    dropSessions: () => sessions.clear(),
    issuedCookies,
    mintedTokens,
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}

export interface FakeChild extends SidecarChild {
  stdin: string
  stdinClosed: boolean
  exit(code: number | null): void
  exited: boolean
  killCalls: number
  kill(): void
}

export type ChildBehaviour = 'serve' | { exitWith: number } | 'hang'

export interface FakeSpawner {
  spawner: MoneySpawner
  calls: Array<{ req: SpawnRequest; child: FakeChild; launch?: LaunchLine }>
  /** What the next spawns do (shifted per spawn; the last one repeats). */
  behaviours: ChildBehaviour[]
}

let nextPid = 40000

/**
 * A fake process starter. 'serve': hands the launch token to the fake Atlas and exits 0 when stdin closes (like the real
 * launcher on end of file). { exitWith }: exits with that code right after reading the launch line. 'hang': ignores stdin.
 */
export function fakeSpawner(atlas?: FakeAtlas, behaviours: ChildBehaviour[] = ['serve']): FakeSpawner {
  const out: FakeSpawner = { spawner: undefined as never, calls: [], behaviours }
  out.spawner = (req) => {
    const behaviour = out.behaviours.length > 1 ? (out.behaviours.shift() as ChildBehaviour) : (out.behaviours[0] ?? 'serve')
    let exitCb: ((c: number | null) => void) | undefined
    let exitCode: { c: number | null } | undefined
    const call: FakeSpawner['calls'][number] = { req, child: undefined as never }
    const child: FakeChild = {
      pid: ++nextPid,
      stdin: '',
      stdinClosed: false,
      exited: false,
      killCalls: 0,
      kill() {
        child.killCalls++
        child.exit(null)
      },
      write(t) {
        child.stdin += t
        if (!call.launch) {
          const line = child.stdin.split('\n')[0]
          if (line && child.stdin.includes('\n')) {
            call.launch = JSON.parse(line) as LaunchLine
            if (behaviour === 'serve') atlas?.expectToken(call.launch.token)
            if (typeof behaviour === 'object') child.exit(behaviour.exitWith)
          }
        }
      },
      closeStdin() {
        child.stdinClosed = true
        if (behaviour === 'serve') setTimeout(() => child.exit(0), 5)
      },
      onExit(cb) {
        exitCb = cb
        if (exitCode) cb(exitCode.c)
      },
      exit(c) {
        if (child.exited) return
        child.exited = true
        exitCode = { c }
        exitCb?.(c)
      },
    }
    call.child = child
    out.calls.push(call)
    return child
  }
  return out
}

/** A fake ATLAS_HOME (backend\atlas\app.py, backend\main.py, the venv interpreter, a matching dist copy) and a data folder. */
export function makeAtlasHome(opts: { dist?: 'same' | 'different' | 'none' } = {}): { home: string; dataDir: string; root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'mira-p3d-atlas-'))
  const home = join(root, 'Atlas')
  const put = (rel: string, text: string): void => {
    const full = join(home, ...rel.split('/'))
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, text)
  }
  put('backend/atlas/app.py', 'app = None\n')
  put('backend/atlas/db.py', 'MIGRATIONS = [1, 2]\n')
  put('backend/main.py', 'from atlas.app import app\n')
  put(process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python', '')
  const dist = opts.dist ?? 'same'
  if (dist !== 'none') {
    put('dist/Atlas/_internal/backend/atlas/app.py', 'app = None\r\n')
    put('dist/Atlas/_internal/backend/atlas/db.py', dist === 'same' ? 'MIGRATIONS = [1, 2]\n' : 'MIGRATIONS = [1, 2, 3]\n')
  }
  const dataDir = join(root, 'throwaway-data')
  mkdirSync(dataDir)
  return { home, dataDir, root, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

export const noKill = { kills: [] as number[], syncKills: [] as number[] }
/** A tree killer that records instead of killing. */
export function recordingKiller() {
  const kills: number[] = []
  const syncKills: number[] = []
  return {
    kills,
    syncKills,
    killer: {
      terminate: async (pid: number) => void kills.push(pid),
      forceKill: async (pid: number) => void kills.push(pid),
      forceKillSync: (pid: number) => void syncKills.push(pid),
      reap: async () => [],
    },
  }
}
