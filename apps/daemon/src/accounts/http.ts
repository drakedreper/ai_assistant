/**
 * Requests to Google and Microsoft (OAuth token endpoints, Gmail, Calendar, Graph). Like src/world/fetch.ts: a timeout, a
 * size cap and an injectable fetch, so no test ever reaches the network. Tokens travel only in the Authorization header
 * or a form body, never in a URL, and no error message ever contains one (bodies are not echoed).
 */
export type HttpFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal; redirect: 'error' }) => Promise<Response>

export class ProviderError extends Error {
  override name = 'ProviderError'
  constructor(
    message: string,
    readonly status: number,
    /** A machine code from the provider when it sent one (invalid_grant, InvalidAuthenticationToken...). */
    readonly code?: string,
  ) {
    super(message)
  }
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  bearer?: string
  /** JSON body (sets the content type). */
  json?: unknown
  /** Form body (application/x-www-form-urlencoded), for OAuth token endpoints. */
  form?: Record<string, string>
  headers?: Record<string, string>
  timeoutMs?: number
  maxBytes?: number
}

const hostOf = (url: string): string => {
  try {
    return new URL(url).host
  } catch {
    return 'the server'
  }
}

/**
 * Google says an API is switched off in the owner's Cloud project (reason accessNotConfigured or SERVICE_DISABLED):
 * which one, in words, so the owner knows what to enable. Undefined for every other answer.
 */
function googleApiDisabled(url: string, data: unknown): string | undefined {
  const e = (data as { error?: { errors?: Array<{ reason?: unknown }>; details?: Array<{ reason?: unknown }> } } | undefined)?.error
  if (!e || typeof e !== 'object') return undefined
  const reasons = [...(Array.isArray(e.errors) ? e.errors : []), ...(Array.isArray(e.details) ? e.details : [])].map((x) => x?.reason)
  if (!reasons.includes('accessNotConfigured') && !reasons.includes('SERVICE_DISABLED')) return undefined
  const host = hostOf(url)
  if (host === 'gmail.googleapis.com') return 'Gmail API'
  if (host === 'www.googleapis.com' && url.includes('/calendar/')) return 'Google Calendar API'
  return 'Google API this app uses'
}

/** A request whose answer is JSON (or empty). Throws ProviderError with the status and the provider's error code. */
export async function requestJson<T = unknown>(fetchFn: HttpFetch, url: string, o: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json', ...o.headers }
  if (o.bearer) headers.Authorization = `Bearer ${o.bearer}`
  let body: string | undefined
  if (o.json !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(o.json)
  } else if (o.form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded'
    body = new URLSearchParams(o.form).toString()
  }
  const timeoutMs = o.timeoutMs ?? 20_000
  const maxBytes = o.maxBytes ?? 4 * 1024 * 1024
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  let res: Response
  let text = ''
  try {
    try {
      res = await fetchFn(url, { method: o.method ?? (body !== undefined ? 'POST' : 'GET'), headers, ...(body !== undefined ? { body } : {}), signal: ctl.signal, redirect: 'error' })
    } catch {
      throw new ProviderError(ctl.signal.aborted ? `${hostOf(url)} did not answer within ${Math.round(timeoutMs / 1000)} s` : `${hostOf(url)} is not reachable`, 0)
    }
    if (res.body) {
      const reader = res.body.getReader()
      const chunks: Uint8Array[] = []
      let size = 0
      for (;;) {
        let step: Awaited<ReturnType<typeof reader.read>>
        try {
          step = await reader.read()
        } catch {
          throw new ProviderError(`${hostOf(url)} broke off the answer`, 0)
        }
        if (step.done) break
        size += step.value.byteLength
        if (size > maxBytes) {
          await reader.cancel().catch(() => undefined)
          throw new ProviderError(`${hostOf(url)} sent more than ${Math.round(maxBytes / 1024)} KB`, res.status)
        }
        chunks.push(step.value)
      }
      text = Buffer.concat(chunks).toString('utf8')
    }
  } finally {
    clearTimeout(timer)
  }
  let data: unknown = undefined
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      if (res.status >= 200 && res.status < 300) throw new ProviderError(`${hostOf(url)} did not send JSON`, res.status)
    }
  }
  if (res.status < 200 || res.status >= 300) {
    const disabled = googleApiDisabled(url, data)
    if (disabled) throw new ProviderError(`The ${disabled} is not enabled in your Google Cloud project. Enable it under APIs and services, Library, then press Sync now.`, res.status, 'api_disabled')
    const o2 = (data ?? {}) as { error?: unknown; error_description?: unknown }
    // Google OAuth: {error: "invalid_grant"}; Gmail/Calendar: {error: {code, status, message}}; Graph: {error: {code, message}}.
    const code = typeof o2.error === 'string' ? o2.error : typeof (o2.error as { code?: unknown })?.code === 'string' ? ((o2.error as { code: string }).code) : typeof (o2.error as { status?: unknown })?.status === 'string' ? (o2.error as { status: string }).status : undefined
    throw new ProviderError(`${hostOf(url)} answered HTTP ${res.status}${code ? ` (${String(code).slice(0, 60)})` : ''}`, res.status, code ? String(code).slice(0, 60) : undefined)
  }
  return data as T
}
