// The service worker's wiring (install, activate, fetch). The daemon prepends SW_CACHE and SW_PRECACHE for the current build
// and the rules of sw-decide.js; see src/pwa/serviceWorker.ts. Plain ES2020, no imports.

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches
      .open(SW_CACHE)
      .then(function (cache) {
        return Promise.all(
          SW_PRECACHE.map(function (path) {
            return fetch(path, { cache: 'no-cache', credentials: 'same-origin' }).then(function (res) {
              var kind = path === '/' ? 'network-first' : path === '/theme-init.js' ? 'network-first-script' : 'cache-first'
              if (!swMayStore(res, kind)) throw new Error('shell file not storable: ' + path)
              return cache.put(path, res)
            })
          }),
        )
      })
      .then(function () {
        return self.skipWaiting()
      }),
  )
})

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches
      .keys()
      .then(function (keys) {
        // Every other cache is an older build's shell (the daemon's origin holds no other caches): drop it.
        return Promise.all(
          keys
            .filter(function (k) {
              return k !== SW_CACHE
            })
            .map(function (k) {
              return caches.delete(k)
            }),
        )
      })
      .then(function () {
        return self.clients.claim()
      }),
  )
})

function swNetworkFirst(request) {
  return fetch(request)
    .then(function (res) {
      var key = swShellKey(request.url)
      if (key !== null && swMayStore(res, key === '/' ? 'network-first' : 'network-first-script')) {
        var copy = res.clone()
        caches.open(SW_CACHE).then(function (cache) {
          return cache.put(key, copy)
        })
      }
      return res
    })
    .catch(function (err) {
      return caches.open(SW_CACHE).then(function (cache) {
        // A page load falls back to the cached "/"; the theme script only ever to its own entry (never to HTML).
        var fallback = swShellKey(request.url) === '/theme-init.js' ? '/theme-init.js' : '/'
        return cache.match(fallback).then(function (hit) {
          if (hit) return hit
          throw err
        })
      })
    })
}

function swCacheFirst(request) {
  return caches.open(SW_CACHE).then(function (cache) {
    return cache.match(request).then(function (hit) {
      if (hit) return hit
      return fetch(request).then(function (res) {
        if (swMayStore(res, 'cache-first')) cache.put(request, res.clone())
        return res
      })
    })
  })
}

self.addEventListener('fetch', function (event) {
  var r = event.request
  var kind = swDecide({ method: r.method, url: r.url, mode: r.mode, hasRange: r.headers.has('range') }, self.location.origin)
  if (kind === 'network-first') event.respondWith(swNetworkFirst(r))
  else if (kind === 'cache-first') event.respondWith(swCacheFirst(r))
  // 'bypass': no respondWith, so the browser handles the request as if there were no worker.
})
