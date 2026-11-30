// The service worker's routing rules, as plain functions with no side effects. The daemon pastes this file verbatim into
// /sw.js (src/pwa/serviceWorker.ts), and test/pwa.sw.test.ts evaluates the same text in Node, so the tested rules are the
// shipped rules. Keep it plain ES2020 with no import, export or globals: it runs in a worker and in a vm context.
//
// What the worker may keep: the built app shell ONLY (index.html under the key "/", the hashed /assets/* files of the
// build, and /theme-init.js, the tiny script index.html runs first so an offline start keeps the chosen theme). Everything else goes to the network untouched; the never-touch prefixes are never even looked at by the worker's
// cache, whatever the request or response looks like.

/** Path prefixes the worker never intercepts: API, sockets, OAuth callbacks, hooks, and the worker and manifest themselves. */
var SW_NEVER = ['/api', '/ws', '/oauth', '/hooks', '/sw.js', '/manifest.webmanifest']

/** The one unhashed shell file the worker keeps: index.html loads it before the app. Stored network-first, so a changed one arrives on the next online load. */
var SW_THEME_INIT = '/theme-init.js'

/** A hashed build file (Vite names them name-HASH.ext, the hash 8 or more URL-safe characters). */
var SW_HASHED_ASSET = /^\/assets\/[A-Za-z0-9._-]+-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9]+$/

/** The path lower-cased, and also percent-decoded when that is possible, so /%61pi or /API cannot slip past a prefix. */
function swPathForms(pathname) {
  var forms = [pathname.toLowerCase()]
  try {
    forms.push(decodeURIComponent(pathname).toLowerCase())
  } catch (e) {
    /* malformed escape: the raw form is checked */
  }
  return forms
}

function swUnderNever(pathname) {
  var forms = swPathForms(pathname)
  for (var i = 0; i < forms.length; i++) {
    var p = forms[i].replace(/\\/g, '/').replace(/\/{2,}/g, '/')
    for (var j = 0; j < SW_NEVER.length; j++) {
      var prefix = SW_NEVER[j]
      if (p === prefix || p.indexOf(prefix + '/') === 0) return true
    }
  }
  return false
}

/**
 * What to do with one request.
 *   req: { method, url, mode, hasRange }  (mode is Request.mode: 'navigate' for a page load)
 *   origin: the worker's own origin (self.location.origin)
 * Returns 'bypass' (do not call respondWith at all), 'network-first' (a page load: fresh index.html, the cached one only
 * when the daemon cannot be reached) or 'cache-first' (a hashed asset of the build).
 */
function swDecide(req, origin) {
  if (!req || req.method !== 'GET') return 'bypass'
  if (req.hasRange) return 'bypass'
  var url
  try {
    url = new URL(req.url)
  } catch (e) {
    return 'bypass'
  }
  if (url.origin !== origin) return 'bypass'
  if (swUnderNever(url.pathname)) return 'bypass'
  if (req.mode === 'navigate') return 'network-first'
  if (url.search === '' && url.pathname === SW_THEME_INIT) return 'network-first'
  if (url.search === '' && SW_HASHED_ASSET.test(url.pathname)) return 'cache-first'
  return 'bypass'
}

/**
 * The cache key a network-first answer is stored under, or null when it is not stored. Only "/" (or
 * /index.html) and /theme-init.js, with NO query string, are stored: a page load like /?code=... (the one-time sign-in link) is answered from the
 * network but never kept, so the code cannot end up in Cache Storage (a cached Response keeps its request URL).
 */
function swShellKey(url) {
  var u = new URL(url)
  if (u.search !== '') return null
  var p = u.pathname
  if (p === SW_THEME_INIT) return SW_THEME_INIT
  return p === '/' || p === '/index.html' ? '/' : null
}

/**
 * May this response be stored? Only a plain 200 from this origin ('basic') that does not ask not to be stored, and
 * index.html only when it is HTML and /theme-init.js only when it is JavaScript.
 *   res: { status, type, headers: { get(name) } }   kind: 'network-first' | 'network-first-script' | 'cache-first'
 * There is no Set-Cookie check on purpose: Set-Cookie is a forbidden response header, so a worker never sees it
 * (headers.get('set-cookie') is always null there). What keeps cookies and private answers out of the cache is the path
 * allow-list: only "/" and /theme-init.js (swShellKey) and hashed /assets/* files (swDecide) are ever stored, and the daemon sets cookies only
 * under /api/auth/*, which the worker never intercepts (SW_NEVER).
 */
function swMayStore(res, kind) {
  if (!res || res.status !== 200) return false
  if (res.type !== undefined && res.type !== 'basic') return false
  var h = res.headers
  if (!h || typeof h.get !== 'function') return false
  var cc = (h.get('cache-control') || '').toLowerCase()
  if (cc.indexOf('no-store') !== -1 || cc.indexOf('private') !== -1) return false
  if (kind === 'network-first') return (h.get('content-type') || '').toLowerCase().indexOf('text/html') === 0
  if (kind === 'network-first-script') return (h.get('content-type') || '').toLowerCase().indexOf('javascript') !== -1
  return kind === 'cache-first'
}
