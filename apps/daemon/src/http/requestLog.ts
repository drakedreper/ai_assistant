import { randomBytes } from 'node:crypto'
import type { MiddlewareHandler } from 'hono'
import type { Logger } from '../log'

/**
 * The request access log (plan Wave 2, platform-logging-backups). One line per HTTP request, written AFTER the response:
 * a request id, the method, the route TEMPLATE, the status and the time in milliseconds. Nothing else.
 *
 * What is never logged, by construction (the line is built from these five fields and nothing a request carries):
 * - the query string (`?code=` sign-in codes, `?token=`), and the concrete path: only the template Hono matched
 *   (`/api/tasks/:id`), so an id or a name in a URL never reaches a log;
 * - any header, in particular Cookie and Authorization: every `aia_sid_<port>` cookie on 127.0.0.1 is sent to every local
 *   daemon, so a header dump would copy another daemon's session;
 * - a body, a client address, the Host or Origin.
 * The logger still masks credential shapes and the daemon's secret literals on top of that.
 *
 * An inbound `X-Request-Id` is ignored (it is attacker-controlled text that would be copied into the log); the daemon makes
 * its own id and returns it in the response header so a person can match a browser error to a line.
 *
 * Mount it FIRST (before the guards), so a request the guards turn away is logged too:
 *   app.use('*', requestLog(log))
 * A request that matched no route of its own (a missing file, a refused request, the static web app) has no template of
 * its own and is logged as `(other)`: its real path is exactly what must not be written.
 */
export interface RequestLogOptions {
  /** Milliseconds from any monotonic clock. Defaults to performance.now(). */
  now?: () => number
  /** The request id. Defaults to 12 random hex characters. */
  newId?: () => string
}

const METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])

/** The template of the route that answered, or `(other)` for the catch-alls (`*`, `/*`) that stand for any path. */
export function routeTemplate(routePath: string | undefined): string {
  if (!routePath || routePath === '*' || routePath === '/*') return '(other)'
  return routePath
}

export function requestLog(log: Logger, opts: RequestLogOptions = {}): MiddlewareHandler {
  const now = opts.now ?? (() => performance.now())
  const newId = opts.newId ?? (() => randomBytes(6).toString('hex'))
  return async (c, next) => {
    const started = now()
    const id = newId()
    c.header('X-Request-Id', id)
    let thrown = false
    try {
      await next()
    } catch (err) {
      thrown = true
      throw err
    } finally {
      const status = thrown ? 500 : c.res.status
      const method = METHODS.has(c.req.method) ? c.req.method : 'OTHER'
      const meta = { id, method, route: routeTemplate(c.req.routePath), status, ms: Math.max(0, Math.round(now() - started)) }
      if (status >= 500) log.warn('http', meta)
      else log.info('http', meta)
    }
  }
}
