import { loopbackUrl } from '../net/loopback'

/**
 * The HTTP client for local model servers ONLY (ZONOS3 today, Whisper next). It keeps the rule that only src/world reaches
 * the internet: every request goes to a base address that passes net/loopback.ts (checked again here, not only when the
 * configuration was read), with
 *   - `redirect: 'error'`: a server that answers 3xx can never send the daemon anywhere else, not even another local port;
 *   - a deadline for the whole request (connect, first byte, body) and an AbortSignal (barge-in, shutdown);
 *   - a byte cap on the body: past it the request is cut (`truncate`) or fails (`too_large`); a huge answer is never buffered;
 *   - a fixed request path shape (no query, no "..", no percent-encoding) and no credentials of any kind.
 * Errors carry a kind and one short line: never the URL, the request body (spoken text) or the response body.
 */

export type LoopbackHttpErrorKind = 'bad_address' | 'unreachable' | 'timeout' | 'aborted' | 'too_large'

export class LoopbackHttpError extends Error {
  override name = 'LoopbackHttpError'
  constructor(
    readonly kind: LoopbackHttpErrorKind,
    message: string,
  ) {
    super(message)
  }
}

export interface LoopbackRequest {
  method: 'GET' | 'POST'
  /** An absolute path like /v2/generate: letters, digits and / _ . - only. */
  path: string
  /** A JSON body (sent with Content-Type: application/json). */
  json?: unknown
  /** The deadline for the whole request, body included. */
  timeoutMs: number
  /** Most bytes read from the body. */
  maxBytes: number
  /** At the byte cap: stop reading and return what arrived (true), or fail with too_large (false, the default). */
  truncate?: boolean
  signal?: AbortSignal
}

export interface LoopbackResponse {
  status: number
  headers: Headers
  body: Uint8Array
  /** The body was cut at maxBytes. */
  truncated: boolean
}

export interface LoopbackClientOptions {
  /** Container mode (MIRA_CONTAINER=1): host.docker.internal is accepted. */
  containerMode?: boolean
  /** The fetch to use (default: the global one). Tests use the real one against servers on 127.0.0.1. */
  fetch?: typeof fetch
}

const PATH = /^\/[A-Za-z0-9/_.-]{0,200}$/

export async function loopbackRequest(baseUrl: string, req: LoopbackRequest, opts: LoopbackClientOptions = {}): Promise<LoopbackResponse> {
  const base = loopbackUrl(baseUrl, { containerMode: opts.containerMode === true })
  if (!base.ok) throw new LoopbackHttpError('bad_address', 'the model server address is not a local address')
  if (!PATH.test(req.path) || req.path.split('/').some((s) => s === '.' || s === '..')) throw new LoopbackHttpError('bad_address', 'the request path is not allowed')
  const maxBytes = Math.max(0, Math.floor(req.maxBytes))
  const timeoutMs = Math.max(1, Math.min(Math.floor(req.timeoutMs), 300_000))

  const ctl = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    ctl.abort()
  }, timeoutMs)
  timer.unref?.()
  const onAbort = (): void => ctl.abort()
  if (req.signal?.aborted) ctl.abort()
  else req.signal?.addEventListener('abort', onAbort, { once: true })
  const fail = (err: unknown): never => {
    if (err instanceof LoopbackHttpError) throw err
    if (timedOut) throw new LoopbackHttpError('timeout', 'the model server did not answer in time')
    if (req.signal?.aborted) throw new LoopbackHttpError('aborted', 'the request was cancelled')
    throw new LoopbackHttpError('unreachable', 'the model server could not be reached')
  }

  try {
    const doFetch = opts.fetch ?? fetch
    let res: Response
    try {
      res = await doFetch(`${base.url}${req.path}`, {
        method: req.method,
        redirect: 'error',
        credentials: 'omit',
        headers: req.json !== undefined ? { 'Content-Type': 'application/json', Accept: '*/*' } : { Accept: '*/*' },
        ...(req.json !== undefined ? { body: JSON.stringify(req.json) } : {}),
        signal: ctl.signal,
      })
    } catch (err) {
      return fail(err)
    }
    // fetch follows nothing (redirect: 'error'), but an opaque or 3xx answer is refused here too, whatever the runtime does.
    if (res.status >= 300 && res.status < 400) {
      void res.body?.cancel().catch(() => undefined)
      throw new LoopbackHttpError('unreachable', 'the model server answered with a redirect')
    }
    const chunks: Uint8Array[] = []
    let total = 0
    let truncated = false
    const reader = res.body?.getReader()
    if (reader) {
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value || value.byteLength === 0) continue
          if (total + value.byteLength > maxBytes) {
            if (req.truncate !== true) throw new LoopbackHttpError('too_large', 'the model server answered with too much data')
            const room = maxBytes - total
            if (room > 0) chunks.push(value.subarray(0, room))
            total = maxBytes
            truncated = true
            break
          }
          chunks.push(value)
          total += value.byteLength
        }
      } catch (err) {
        return fail(err)
      } finally {
        reader.cancel().catch(() => undefined)
      }
    }
    const body = new Uint8Array(total)
    let at = 0
    for (const c of chunks) {
      body.set(c, at)
      at += c.byteLength
    }
    return { status: res.status, headers: res.headers, body, truncated }
  } finally {
    clearTimeout(timer)
    req.signal?.removeEventListener('abort', onAbort)
  }
}
