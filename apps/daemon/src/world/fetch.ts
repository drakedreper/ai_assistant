/**
 * Outbound HTTP for the World screen: the only place the daemon fetches from the internet on its own.
 *
 * Every request is a plain GET with a generic User-Agent (nothing about the user or this PC), a timeout, and a size
 * cap, so a slow or huge feed can never hold the daemon up or fill its memory. Tests inject a fake `FetchLike`, so no
 * test ever touches the network.
 */
export type FetchLike = (url: string, init: { headers: Record<string, string>; signal: AbortSignal; redirect: 'follow' }) => Promise<Response>

export const USER_AGENT = 'Mira-daemon/0.1 (local personal dashboard)'

export class FetchError extends Error {
  override name = 'FetchError'
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
  }
}

export interface FetchTextOptions {
  timeoutMs?: number
  maxBytes?: number
  accept?: string
}

/** GET a URL as text. Throws FetchError (with a message a person can read) on a timeout, a non-2xx answer or a body over the cap. */
export async function fetchText(fetchFn: FetchLike, url: string, opts: FetchTextOptions = {}): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? 10_000
  const maxBytes = opts.maxBytes ?? 2 * 1024 * 1024
  const host = safeHost(url)
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    let res: Response
    try {
      res = await fetchFn(url, { headers: { 'User-Agent': USER_AGENT, Accept: opts.accept ?? '*/*' }, signal: ctl.signal, redirect: 'follow' })
    } catch (err) {
      if (ctl.signal.aborted) throw new FetchError(`${host} did not answer within ${Math.round(timeoutMs / 1000)} s`)
      throw new FetchError(`${host} is not reachable${err instanceof Error && err.message ? ` (${err.message.slice(0, 80)})` : ''}`)
    }
    if (res.status < 200 || res.status >= 300) {
      await res.body?.cancel().catch(() => undefined)
      throw new FetchError(`${host} answered HTTP ${res.status}`, res.status)
    }
    const declared = Number(res.headers.get('content-length') ?? '')
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => undefined)
      throw new FetchError(`${host} sent more than ${Math.round(maxBytes / 1024)} KB`)
    }
    if (!res.body) return ''
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    for (;;) {
      let step: Awaited<ReturnType<typeof reader.read>>
      try {
        step = await reader.read()
      } catch {
        throw new FetchError(ctl.signal.aborted ? `${host} did not finish within ${Math.round(timeoutMs / 1000)} s` : `${host} broke off the answer`)
      }
      if (step.done) break
      size += step.value.byteLength
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new FetchError(`${host} sent more than ${Math.round(maxBytes / 1024)} KB`)
      }
      chunks.push(step.value)
    }
    return Buffer.concat(chunks).toString('utf8')
  } finally {
    clearTimeout(timer)
  }
}

/** GET and parse JSON. */
export async function fetchJson(fetchFn: FetchLike, url: string, opts: FetchTextOptions = {}): Promise<unknown> {
  const text = await fetchText(fetchFn, url, { accept: 'application/json', ...opts })
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new FetchError(`${safeHost(url)} did not send valid JSON`)
  }
}

export function safeHost(url: string): string {
  try {
    return new URL(url).host || 'the server'
  } catch {
    return 'the server'
  }
}

/**
 * A link from a feed that is safe to put in an <a href>: plain http or https only (never javascript:, data: or file:),
 * no embedded user name or password, not absurdly long. Returns the normalised address, or undefined.
 */
export function safeHttpUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const s = raw.trim()
  if (s.length === 0 || s.length > 2000) return undefined
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(s)) return undefined
  try {
    const u = new URL(s)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return undefined
    if (u.username || u.password) return undefined
    return u.toString()
  } catch {
    return undefined
  }
}

/** Feed addresses the daemon refuses to fetch: its own machine (a feed must never be a way to poke at local services). */
export function isLocalAddress(url: string): boolean {
  let host: string
  try {
    host = new URL(url).hostname.toLowerCase()
  } catch {
    return true
  }
  host = host.replace(/^\[|\]$/g, '')
  return host === 'localhost' || host.endsWith('.localhost') || host === '0.0.0.0' || host === '::' || host === '::1' || /^127\./.test(host) || /^::ffff:(127\.|7f[0-9a-f]{2}:)/.test(host)
}
