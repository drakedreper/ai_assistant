/**
 * The daemon's ONLY way to talk to Atlas (plan phase 3). Read-only by construction:
 *   - `get` sends GET to a fixed allow-list of read endpoints and nothing else (no path from input, no query keys outside
 *     the list). It never sends the `X-Atlas: 1` header, so Atlas itself refuses any write with 403 even if a bug issued one.
 *   - Excluded although they are GET: /api/connections/enablebanking/banks (outbound network), /api/documents/{i}/file,
 *     /api/about (local paths), /api/assistant/* (Atlas's own Claude).
 *   - The one exception is `mintSignInUrl`: POST /__desktop_token with the session cookie and `X-Atlas: 1`, which mints a
 *     one-time sign-in link for "Open Atlas". It changes no data.
 *   - Atlas's launch token works ONCE: `exchange` trades it for the atlas_session cookie, kept in memory only. A 401 later
 *     means the session is gone; the only way back is a sidecar restart (a new token), which the service asks for.
 *   - Every request has a timeout and a response size cap, and errors name the path only, never a URL with a token.
 */

export const ATLAS_READ_PATHS = [
  '/healthz',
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
] as const
export type AtlasReadPath = (typeof ATLAS_READ_PATHS)[number]

/** The query parameters each read may carry (anything else is refused before a request is made). */
const ALLOWED_QUERY: Partial<Record<AtlasReadPath, readonly string[]>> = {
  '/api/budgets': ['month'],
  '/api/reports/cashflow': ['months'],
  '/api/reports/networth': ['months'],
  '/api/reports/spending': ['month', 'months', 'group'],
  '/api/reports/merchants': ['month', 'months', 'limit'],
  '/api/investments/income': ['year'],
}

export type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; redirect: 'manual'; signal: AbortSignal }) => Promise<Response>

export interface AtlasClientOptions {
  /** http://127.0.0.1:<port>, built by the daemon from its own port choice, never from input. */
  baseUrl: string
  fetch?: FetchFn
  timeoutMs?: number
  /** Largest response body accepted (the unpaginated /api/transactions is the big one). */
  maxBytes?: number
}

export type AtlasErrorKind = 'auth' | 'timeout' | 'too_large' | 'http' | 'network' | 'protocol' | 'refused'

export class AtlasError extends Error {
  constructor(
    readonly kind: AtlasErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message)
    this.name = 'AtlasError'
  }
}

export interface AtlasClient {
  readonly baseUrl: string
  /** GET /healthz (public): { ok, version }. */
  health(): Promise<{ ok: boolean; version: string }>
  /** Trade the one-time launch token for the session cookie. */
  exchange(launchToken: string): Promise<void>
  /** Signed in (a session cookie is held)? */
  signedIn(): boolean
  get<T = unknown>(path: AtlasReadPath, query?: Record<string, string | number>): Promise<T>
  /** A fresh one-time "Open Atlas" address: http://127.0.0.1:<port>/__desktop_auth?token=<minted>. */
  mintSignInUrl(): Promise<string>
  /** Drop the session (Money off, hand back, restart). */
  forget(): void
  /** The secrets this client holds (for the logger's exact-match masking). */
  secretLiterals(): string[]
}

const LOOPBACK = /^http:\/\/127\.0\.0\.1:(\d{2,5})$/

async function readCapped(res: Response, max: number): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? 'NaN')
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => undefined)
    throw new AtlasError('too_large', 'Atlas sent more data than Mira accepts')
  }
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      await reader.cancel().catch(() => undefined)
      throw new AtlasError('too_large', 'Atlas sent more data than Mira accepts')
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export function createAtlasClient(opts: AtlasClientOptions): AtlasClient {
  const base = opts.baseUrl.replace(/\/+$/, '')
  if (!LOOPBACK.test(base)) throw new AtlasError('refused', 'Atlas lives on http://127.0.0.1:<port> only')
  const doFetch: FetchFn = opts.fetch ?? ((url, init) => fetch(url, init))
  const timeoutMs = opts.timeoutMs ?? 15_000
  const maxBytes = opts.maxBytes ?? 16 * 1024 * 1024
  let cookie: string | undefined
  let launchToken: string | undefined

  const request = async (method: 'GET' | 'POST', pathAndQuery: string, headers: Record<string, string>, label: string): Promise<Response> => {
    try {
      return await doFetch(`${base}${pathAndQuery}`, { method, headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
    } catch (err) {
      const name = (err as Error | undefined)?.name
      if (name === 'TimeoutError' || name === 'AbortError') throw new AtlasError('timeout', `Atlas did not answer in time (${label})`)
      throw new AtlasError('network', `Atlas could not be reached (${label})`)
    }
  }

  const readJson = async <T>(res: Response, label: string): Promise<T> => {
    const text = await readCapped(res, maxBytes)
    try {
      return JSON.parse(text) as T
    } catch {
      throw new AtlasError('protocol', `Atlas sent something that is not JSON (${label})`)
    }
  }

  const cookieHeader = (): Record<string, string> => (cookie ? { Cookie: `atlas_session=${cookie}` } : {})

  return {
    baseUrl: base,
    async health() {
      const res = await request('GET', '/healthz', { Accept: 'application/json' }, '/healthz')
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined)
        throw new AtlasError('http', `Atlas health check answered ${res.status}`, res.status)
      }
      const body = await readJson<{ ok?: unknown; version?: unknown }>(res, '/healthz')
      return { ok: body.ok === true, version: typeof body.version === 'string' ? body.version.slice(0, 40) : 'unknown' }
    },
    async exchange(token) {
      launchToken = token
      cookie = undefined
      const res = await request('GET', `/__desktop_auth?token=${encodeURIComponent(token)}`, {}, 'sign-in')
      await res.body?.cancel().catch(() => undefined)
      if (res.status !== 303 && res.status !== 302) throw new AtlasError('auth', `Atlas refused the sign-in (${res.status})`, res.status)
      const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie') ?? '']
      for (const sc of setCookies) {
        const m = /^\s*atlas_session=([^;]+)/.exec(sc)
        if (m?.[1]) cookie = m[1]
      }
      if (!cookie) throw new AtlasError('auth', 'Atlas sent no session after the sign-in')
    },
    signedIn: () => cookie !== undefined,
    async get<T>(path: AtlasReadPath, query?: Record<string, string | number>): Promise<T> {
      if (!(ATLAS_READ_PATHS as readonly string[]).includes(path)) throw new AtlasError('refused', 'That Atlas address is not on the read list')
      const allowed = ALLOWED_QUERY[path] ?? []
      const qs = new URLSearchParams()
      for (const [k, v] of Object.entries(query ?? {})) {
        if (!allowed.includes(k)) throw new AtlasError('refused', `Query ${k} is not allowed for ${path}`)
        qs.set(k, String(v))
      }
      if (path !== '/healthz' && !cookie) throw new AtlasError('auth', 'Not signed in to Atlas')
      const q = qs.toString()
      const res = await request('GET', q ? `${path}?${q}` : path, { Accept: 'application/json', ...cookieHeader() }, path)
      if (res.status === 401) {
        await res.body?.cancel().catch(() => undefined)
        cookie = undefined
        throw new AtlasError('auth', 'The Atlas session ended', 401)
      }
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined)
        throw new AtlasError('http', `Atlas answered ${res.status} for ${path}`, res.status)
      }
      return readJson<T>(res, path)
    },
    async mintSignInUrl() {
      if (!cookie) throw new AtlasError('auth', 'Not signed in to Atlas')
      // The ONE request with X-Atlas: it mints a one-time sign-in link and changes no data.
      const res = await request('POST', '/__desktop_token', { Accept: 'application/json', 'X-Atlas': '1', ...cookieHeader() }, '/__desktop_token')
      if (res.status === 401) {
        await res.body?.cancel().catch(() => undefined)
        cookie = undefined
        throw new AtlasError('auth', 'The Atlas session ended', 401)
      }
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined)
        throw new AtlasError('http', `Atlas would not make a sign-in link (${res.status})`, res.status)
      }
      const body = await readJson<{ token?: unknown }>(res, '/__desktop_token')
      const t = body.token
      if (typeof t !== 'string' || !/^[A-Za-z0-9_-]{16,512}$/.test(t)) throw new AtlasError('protocol', 'Atlas sent an odd sign-in link')
      return `${base}/__desktop_auth?token=${t}`
    },
    forget() {
      cookie = undefined
      launchToken = undefined
    },
    secretLiterals: () => [cookie, launchToken].filter((s): s is string => typeof s === 'string' && s.length > 0),
  }
}
