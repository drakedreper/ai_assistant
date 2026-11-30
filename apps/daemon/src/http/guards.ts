import type { Context, MiddlewareHandler } from 'hono'
import { DaemonRoutes, VoiceRoutes } from '@ai-assistant/shared'
import type { Logger } from '../log'
import type { Security, Verdict } from '../security'

export type RouteClass = 'hook' | 'exchange' | 'browser' | 'static'

/** Which authentication regime a path falls under. */
const OPEN_AUTH_ROUTES: ReadonlySet<string> = new Set([DaemonRoutes.authExchange, DaemonRoutes.authState, DaemonRoutes.authLogin, DaemonRoutes.passkeyLoginOptions, DaemonRoutes.passkeyLoginVerify])

export function classify(path: string): RouteClass {
  if (path === '/hooks' || path.startsWith('/hooks/')) return 'hook'
  // Open (no cookie): the one-time code exchange and the sign-in routes. Host and Origin are still checked, and a POST needs
  // the daemon's own Origin and a JSON body, so another site cannot sign anyone in or probe passwords.
  if (OPEN_AUTH_ROUTES.has(path)) return 'exchange'
  // The OAuth redirect back from Google or Microsoft: a top-level navigation, so no cookie arrives (SameSite=Strict). The
  // route checks the one-time state itself (src/accounts/oauth.ts); only GET is served there.
  if (path === '/oauth/google/callback' || path === '/oauth/microsoft/callback') return 'exchange'
  if (path === '/api' || path.startsWith('/api/') || path === DaemonRoutes.ws) return 'browser'
  // The engine's door answers a plain HTTP request itself (stage/routes.ts: the stage token, never the cookie).
  if (path === DaemonRoutes.stageWs || path.startsWith(`${DaemonRoutes.stageWs}/`)) return 'static'
  // A plain HTTP request to any other socket path (/ws/terminal/..., /ws/voice, a feature door) needs the cookie like any
  // browser route and is never answered with the web app's files. The real upgrades are checked by their own listeners
  // (src/terminal/ws.ts, src/featureSockets.ts), which never go through this middleware.
  if (path.startsWith('/ws/')) return 'browser'
  return 'static'
}

function isJsonContentType(ct: string | undefined): boolean {
  if (!ct) return false
  return (ct.split(';')[0] ?? '').trim().toLowerCase() === 'application/json'
}

function hasBody(c: Context): boolean {
  const len = c.req.header('content-length')
  if (len !== undefined && Number(len) > 0) return true
  return c.req.header('transfer-encoding') !== undefined
}

export function reject(c: Context, v: Extract<Verdict, { ok: false }>, extra?: Record<string, string>): Response {
  if (extra) for (const [k, val] of Object.entries(extra)) c.header(k, val)
  return c.json({ error: v.code, message: v.message }, v.status)
}

/** Content files (src/content/routes.ts): the prefix and the one Cache-Control value securityHeaders keeps there. */
export const CONTENT_FILES_PREFIX = `${VoiceRoutes.content}/files/`
export const CONTENT_FILE_CACHE = 'private, no-cache'

/**
 * Headers for every response. No CORS headers are ever added: the browser app is same-origin (the Vite dev server
 * proxies), so there is no cross-origin reader to allow.
 */
export function securityHeaders(): MiddlewareHandler {
  return async (c, next) => {
    await next()
    const h = c.res.headers
    h.set('X-Content-Type-Options', 'nosniff')
    h.set('X-Frame-Options', 'DENY')
    h.set('Referrer-Policy', 'no-referrer')
    h.set('Cross-Origin-Opener-Policy', 'same-origin')
    h.set('Cross-Origin-Resource-Policy', 'same-origin')
    h.set('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=(), payment=(), usb=()')
    if (classify(c.req.path) !== 'static') {
      // The one exception: a content file the route served itself (src/content/routes.ts) keeps its own
      // 'private, no-cache' + ETag, so the browser stores the large VRM and GLB files and revalidates them. Only that exact
      // value under the files prefix is kept; every other answer there (404, errors) is no-store like the rest of /api.
      if (!(c.req.path.startsWith(CONTENT_FILES_PREFIX) && h.get('Cache-Control') === CONTENT_FILE_CACHE)) h.set('Cache-Control', 'no-store')
      if (!h.has('Content-Security-Policy')) h.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
    }
  }
}

/**
 * The request gate, in a fixed order:
 *   1. Host must be exactly 127.0.0.1:PORT or localhost:PORT (DNS rebinding)        -> 403
 *   2. Origin: absent only for safe (GET/HEAD) requests and for bearer-authenticated hooks;
 *      otherwise it must be in the allowlist                                          -> 403
 *   3. Mutating browser routes need Content-Type: application/json                   -> 415
 *   4. Browser routes need a valid session cookie; the hook route accepts ONLY the
 *      bearer hook token (a cookie is ignored there, the hook token is ignored on
 *      browser routes)                                                               -> 401
 */
export function guards(security: Security, log: Logger): MiddlewareHandler {
  return async (c, next) => {
    const method = c.req.method.toUpperCase()
    const cls = classify(c.req.path)
    const safe = method === 'GET' || method === 'HEAD'

    const host = security.checkHost(c.req.header('host'))
    if (!host.ok) {
      // The route class, never the concrete path (an id or a name in a URL must not reach a log or the log file).
      log.warn('rejected request: bad host', { route: cls })
      return reject(c, host)
    }

    const origin = security.checkOrigin(c.req.header('origin'), !safe && cls !== 'hook')
    if (!origin.ok) {
      log.warn('rejected request: bad origin', { route: cls, method })
      return reject(c, origin)
    }

    // The hook route skips the content-type rule: its auth is a bearer token (no ambient credentials, so no CSRF),
    // and the exact headers Claude Code sends were not verified against a live client.
    if (!safe && method !== 'OPTIONS' && cls !== 'hook') {
      const ct = c.req.header('content-type')
      const okType = isJsonContentType(ct) || (ct === undefined && !hasBody(c))
      if (!okType) return reject(c, { ok: false, status: 415, code: 'unsupported_media_type', message: 'Content-Type must be application/json' })
    }

    switch (cls) {
      case 'browser': {
        const v = security.checkSessionCookie(c.req.header('cookie'))
        if (!v.ok) return reject(c, v)
        break
      }
      case 'hook': {
        if (!security.verifyHookToken(c.req.header('authorization'))) {
          return reject(c, { ok: false, status: 401, code: 'unauthorized', message: 'Bearer hook token required' })
        }
        break
      }
      case 'static':
        if (!safe) return c.json({ error: 'method_not_allowed', message: 'Only GET and HEAD are served here' }, 405)
        break
      case 'exchange':
        break
    }
    await next()
    return undefined
  }
}
