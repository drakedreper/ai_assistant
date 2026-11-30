import { EventEmitter } from 'node:events'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { makeTmp } from './helpers'

/**
 * Shared fakes for the blind money tests (written from the contracts only). Nothing here touches %APPDATA%\Atlas, the
 * Credential Manager or the network: the fake Atlas listens on 127.0.0.1 port 0 and the fake child is in memory.
 */

export interface SeenRequest {
  method: string
  url: string
  path: string
  headers: IncomingHttpHeaders
}

export interface FakeAtlas {
  url: string
  port: number
  requests: SeenRequest[]
  /** Every ?token= value the daemon sent to /__desktop_auth. */
  tokensSeen: string[]
  /** Every cookie value this fake issued. */
  cookiesIssued: string[]
  authCalls(): number
  /** Make the next /api request answer 401 once (cookie "expired"). */
  expireCookie(): void
  close(): Promise<void>
}

const JSON_BODIES: Record<string, unknown> = {
  '/healthz': { ok: true, version: '2.0.0' },
  '/api/dashboard': { base_currency: 'NOK', net_worth: 1000, assets: 1000, liabilities: 0, by_type: {}, month: '2026-11', month_spent: 0, month_income: 0, uncategorized_count: 0, fx_estimates: [], last_transaction_date: null },
  '/api/accounts': [],
  '/api/holdings': [],
  '/api/investments/summary': [],
  '/api/investments/income': [],
  '/api/transactions': [],
  '/api/budgets': [],
  '/api/reports/cashflow': [],
  '/api/reports/networth': [],
  '/api/reports/spending': [],
  '/api/reports/merchants': [],
  '/api/categories': [],
  '/api/fx': {},
  '/api/connections': [],
  '/api/import/batches': [],
}

/** A fake Atlas that follows the documented auth: /healthz public, /__desktop_auth 303 + Set-Cookie, /api needs the cookie, X-Atlas-less writes 403. */
export async function startFakeAtlas(opts: { bodyFor?: (path: string) => string | undefined } = {}): Promise<FakeAtlas> {
  const requests: SeenRequest[] = []
  const tokensSeen: string[] = []
  const cookiesIssued: string[] = []
  let auths = 0
  let expire = false
  const server = createServer((req, res) => {
    const url = req.url ?? '/'
    const path = url.split('?')[0] ?? '/'
    requests.push({ method: req.method ?? 'GET', url, path, headers: req.headers })
    req.resume()
    if (path === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(JSON_BODIES['/healthz']))
      return
    }
    if (path === '/__desktop_auth') {
      auths++
      const t = new URL(url, 'http://x').searchParams.get('token')
      if (t) tokensSeen.push(t)
      const cookie = `ATLAS-COOKIE-VALUE-${auths}-${Math.random().toString(36).slice(2, 12)}`
      cookiesIssued.push(cookie)
      res.writeHead(303, { Location: '/', 'Set-Cookie': `atlas_session=${cookie}; Path=/; HttpOnly; SameSite=Strict` })
      res.end()
      return
    }
    if ((req.method ?? 'GET') !== 'GET' && (req.headers['x-atlas'] ?? '') !== '1') {
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end('{"detail":"forbidden"}')
      return
    }
    const cookieHeader = String(req.headers.cookie ?? '')
    const ok = cookiesIssued.some((c) => cookieHeader.includes(`atlas_session=${c}`))
    if (expire || !ok) {
      expire = false
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end('{"detail":"unauthorized"}')
      return
    }
    // Integrator (Wave 1, batch 2): Open Atlas mints a one-time sign-in link (POST + cookie + X-Atlas: 1, checked above).
    if (path === '/__desktop_token' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ token: `MINTED-${Math.random().toString(36).slice(2, 14)}${'z'.repeat(24)}`, expires_in: 60 }))
      return
    }
    const custom = opts.bodyFor?.(path)
    const body = custom ?? JSON.stringify(JSON_BODIES[path] ?? { detail: 'not found' })
    res.writeHead(path in JSON_BODIES || custom !== undefined ? 200 : 404, { 'Content-Type': 'application/json' })
    res.end(body)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    tokensSeen,
    cookiesIssued,
    authCalls: () => auths,
    expireCookie: () => void (expire = true),
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r())
        server.closeAllConnections()
      }),
  }
}

/** Paths the client may ever request (the design's static allowlist). */
export const ALLOWED_ATLAS_PATHS = [
  '/healthz',
  '/__desktop_auth',
  '/api/dashboard',
  '/api/accounts',
  '/api/holdings',
  '/api/investments/summary',
  '/api/investments/income',
  '/api/transactions',
  '/api/budgets',
  '/api/reports/cashflow',
  '/api/reports/networth',
  '/api/reports/spending',
  '/api/reports/merchants',
  '/api/categories',
  '/api/fx',
  '/api/connections',
  '/api/import/batches',
]
/** GET routes of Atlas that must stay unreachable (outbound network, files, paths, assistant) plus settings. */
export const EXCLUDED_ATLAS_PATHS = ['/api/connections/enablebanking/banks', '/api/about', '/api/settings', '/api/assistant', '/api/documents']

// ---------------------------------------------------------------- fake sidecar child

export interface FakeChild extends EventEmitter {
  pid: number
  killed: boolean
  killCalls: number
  stdin: PassThrough
  stdout: PassThrough
  stderr: PassThrough
  /** Everything the daemon wrote to the child's stdin. */
  stdinText(): string
  stdinEnded(): boolean
  /** Simulate the process ending. */
  exit(code: number | null, signal?: NodeJS.Signals | null): void
  kill(sig?: NodeJS.Signals | number): boolean
}

export function makeFakeChild(pid = 4242): FakeChild {
  const ee = new EventEmitter() as FakeChild
  ee.pid = pid
  ee.killed = false
  ee.killCalls = 0
  ee.stdin = new PassThrough()
  ee.stdout = new PassThrough()
  ee.stderr = new PassThrough()
  const chunks: Buffer[] = []
  let ended = false
  ee.stdin.on('data', (c: Buffer) => chunks.push(Buffer.from(c)))
  ee.stdin.on('end', () => void (ended = true))
  ee.stdin.on('finish', () => void (ended = true))
  ee.stdout.resume()
  ee.stderr.resume()
  ee.stdinText = () => Buffer.concat(chunks).toString('utf8')
  ee.stdinEnded = () => ended
  ee.exit = (code, signal = null) => {
    ee.emit('exit', code, signal)
    ee.emit('close', code, signal)
  }
  ee.kill = () => {
    ee.killed = true
    ee.killCalls++
    queueMicrotask(() => ee.exit(null, 'SIGKILL'))
    return true
  }
  return ee
}

export interface SpawnRecord {
  /** The raw arguments the spawner was called with. */
  args: unknown[]
  child: FakeChild
}

/** A spawner that records its arguments and hands back a fake child. `onSpawn` can make the child exit shortly after. */
export function makeRecordingSpawner(onSpawn?: (child: FakeChild, n: number) => void): { spawner: (...a: never[]) => unknown; spawns: SpawnRecord[] } {
  const spawns: SpawnRecord[] = []
  const spawner = (...args: never[]): unknown => {
    const child = makeFakeChild(5000 + spawns.length)
    spawns.push({ args: args as unknown[], child })
    if (onSpawn) setTimeout(() => onSpawn(child, spawns.length), 5)
    return child
  }
  return { spawner, spawns }
}

/** Every string anywhere in a value (argv entries, env keys and values, option fields). */
export function allStrings(v: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 6 || v === null || v === undefined) return out
  if (typeof v === 'string') out.push(v)
  else if (Array.isArray(v)) for (const x of v) allStrings(x, out, depth + 1)
  else if (typeof v === 'object' && !(v instanceof EventEmitter)) {
    for (const [k, x] of Object.entries(v as object)) {
      out.push(k)
      allStrings(x, out, depth + 1)
    }
  }
  return out
}

/** Find the first object property called `name` anywhere in the spawner arguments. */
export function findProp(args: unknown[], name: string, depth = 0): unknown {
  if (depth > 5) return undefined
  for (const a of args) {
    if (a && typeof a === 'object' && !Array.isArray(a) && !(a instanceof EventEmitter)) {
      if (name in (a as object)) return (a as Record<string, unknown>)[name]
      const inner = findProp(Object.values(a as object), name, depth + 1)
      if (inner !== undefined) return inner
    }
  }
  return undefined
}

export function findArgv(args: unknown[]): string[] {
  const arr = args.find((a): a is string[] => Array.isArray(a) && a.every((x) => typeof x === 'string'))
  if (arr) return arr
  const named = findProp(args, 'args') ?? findProp(args, 'argv')
  return Array.isArray(named) ? (named as string[]) : []
}

/** The JSON line the daemon wrote to the sidecar's stdin: { port, token, secretKey, dataDir, inboxDir }. */
export function stdinPayload(child: FakeChild): Record<string, unknown> | undefined {
  const line = child.stdinText().split('\n').find((l) => l.trim().startsWith('{'))
  if (!line) return undefined
  try {
    return JSON.parse(line) as Record<string, unknown>
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------- a throwaway ATLAS_HOME

/** A folder that looks like an Atlas install (backend\atlas\app.py, .venv\Scripts\python.exe, frontend). `distSame` adds the bundled backend, equal or different. */
export function makeFakeAtlasHome(opts: { distSame?: boolean } = {}): { dir: string; cleanup: () => void } {
  const tmp = makeTmp('atlas-home-')
  const put = (rel: string, text: string) => {
    const f = join(tmp.dir, ...rel.split('/'))
    mkdirSync(dirname(f), { recursive: true })
    writeFileSync(f, text)
  }
  put('backend/atlas/app.py', 'APP = 1\n')
  put('backend/atlas/db.py', 'MIGRATIONS = [1]\n')
  put('backend/main.py', 'from atlas.app import app\n')
  put('.venv/pyvenv.cfg', 'home = C:\\Python312\n')
  put('.venv/Scripts/python.exe', 'not really python')
  put('frontend/index.html', '<html></html>')
  if (opts.distSame !== undefined) {
    put('dist/Atlas/_internal/backend/atlas/app.py', opts.distSame ? 'APP = 1\n' : 'APP = 2 # different\n')
    put('dist/Atlas/_internal/backend/atlas/db.py', 'MIGRATIONS = [1]\n')
  }
  return tmp
}

export async function wait(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms))
}

export async function until(cond: () => boolean | Promise<boolean>, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await cond()) return true
    await wait(20)
  }
  return cond()
}
