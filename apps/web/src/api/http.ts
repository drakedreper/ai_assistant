/**
 * One JSON request to the daemon for the Settings clients (World, Claude, connectors): same origin, the session cookie,
 * a timeout, and errors as ApiError with the daemon's code and a message a person can read. The daemon answers with a
 * snapshot.reset or settings.update over the WebSocket after a change, so callers never patch the store themselves.
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

export async function apiCall(method: string, path: string, body?: unknown, timeoutMs = 20_000, extraHeaders: Record<string, string> = {}): Promise<unknown> {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  let res: Response
  let text: string
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      signal: ctl.signal,
      headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...extraHeaders },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    text = await res.text()
  } catch {
    throw new ApiError(0, 'unreachable', ctl.signal.aborted ? 'The daemon took too long to answer.' : 'The daemon is not reachable. Is it still running?')
  } finally {
    clearTimeout(timer)
  }
  let data: unknown
  try {
    data = text ? (JSON.parse(text) as unknown) : undefined
  } catch {
    data = undefined
  }
  if (res.status >= 200 && res.status < 300) return data
  const o = data !== null && typeof data === 'object' ? (data as Record<string, unknown>) : {}
  const code = typeof o.error === 'string' ? o.error : 'error'
  const message = typeof o.message === 'string' && o.message ? o.message : `The daemon answered HTTP ${res.status}.`
  throw new ApiError(res.status, code, res.status === 401 ? 'This browser is signed out of the daemon. Sign in again.' : message)
}

export function describeApiError(err: unknown): string {
  if (err instanceof ApiError) return err.message
  if (err instanceof Error && err.name === 'ZodError') return 'That is not valid.'
  return err instanceof Error ? err.message.slice(0, 200) : 'Something went wrong.'
}
