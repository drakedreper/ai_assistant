import { createContext, runInContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { buildServiceWorker, shellAssets, SW_DECIDE_SOURCE } from '../src/pwa/serviceWorker'

/**
 * The service worker's rules, tested on the exact text the daemon ships in /sw.js: sw-decide.js evaluated in a vm, and the
 * whole generated worker run against a fake worker global (caches, fetch, events).
 */

type Decide = (req: { method: string; url: string; mode: string; hasRange: boolean }, origin: string) => string
type MayStore = (res: { status: number; type?: string; headers: { get(n: string): string | null } }, kind: string) => boolean
type ShellKey = (url: string) => string | null

const rules = (() => {
  const ctx = createContext({ URL, decodeURIComponent })
  runInContext(SW_DECIDE_SOURCE, ctx)
  return { decide: ctx.swDecide as Decide, mayStore: ctx.swMayStore as MayStore, shellKey: ctx.swShellKey as ShellKey }
})()

const O = 'http://127.0.0.1:7421'
const req = (path: string, over: Partial<{ method: string; mode: string; hasRange: boolean; url: string }> = {}) => ({
  method: 'GET',
  url: `${O}${path}`,
  mode: 'cors',
  hasRange: false,
  ...over,
})
const headers = (h: Record<string, string>) => ({ get: (n: string) => h[n.toLowerCase()] ?? null })

const NEVER = ['/api', '/ws', '/oauth', '/hooks']

describe('swDecide: what the worker intercepts', () => {
  it('never intercepts /api, /ws, /oauth or /hooks, as a page load or a fetch, in any spelling', () => {
    const paths: string[] = []
    for (const p of NEVER) {
      paths.push(p, `${p}/`, `${p}/x`, `${p}/x/y?z=1`, p.toUpperCase() + '/x', `/%${p.charCodeAt(1).toString(16)}${p.slice(2)}/x`, `/${p}/x`)
    }
    paths.push(
      '/api/content/files/a.vrm',
      '/api/content/files/room-0123456789ab.glb',
      '/api/snapshot',
      '/api/auth/login',
      '/ws/terminal/t1',
      '/ws/voice',
      '/oauth/google/callback?code=c&state=s',
      '/oauth/microsoft/callback',
      '/hooks/claude',
      '/sw.js',
      '/manifest.webmanifest',
    )
    for (const path of paths) {
      for (const mode of ['navigate', 'cors', 'same-origin', 'no-cors']) {
        expect(rules.decide(req(path, { mode }), O), `${mode} ${path}`).toBe('bypass')
      }
    }
  })

  it('page loads on this origin are network-first (a new build and a signed-out state are always seen)', () => {
    expect(rules.decide(req('/', { mode: 'navigate' }), O)).toBe('network-first')
    expect(rules.decide(req('/index.html', { mode: 'navigate' }), O)).toBe('network-first')
    expect(rules.decide(req('/settings', { mode: 'navigate' }), O)).toBe('network-first')
  })

  it('hashed build assets are cache-first; anything else on the origin is left alone', () => {
    expect(rules.decide(req('/assets/index-B9x_k2Qa.js'), O)).toBe('cache-first')
    expect(rules.decide(req('/assets/index-Dk3l9aZz.css'), O)).toBe('cache-first')
    for (const path of ['/assets/model.vrm', '/assets/index-B9x_k2Qa.js?v=1', '/theme-init.js?v=1', '/theme-init.json', '/icons/icon-192.png', '/', '/assets/']) {
      expect(rules.decide(req(path), O), path).toBe('bypass')
    }
  })

  it('/theme-init.js (no query) is the one unhashed shell file: loaded network-first', () => {
    expect(rules.decide(req('/theme-init.js', { mode: 'no-cors' }), O)).toBe('network-first')
    expect(rules.decide(req('/theme-init.js', { method: 'POST' }), O)).toBe('bypass')
    expect(rules.decide(req('/theme-init.js', { url: 'https://evil.example/theme-init.js' }), O)).toBe('bypass')
  })

  it('only GET without a Range, only this origin', () => {
    expect(rules.decide(req('/assets/index-B9x_k2Qa.js', { method: 'POST' }), O)).toBe('bypass')
    expect(rules.decide(req('/', { method: 'HEAD', mode: 'navigate' }), O)).toBe('bypass')
    expect(rules.decide(req('/assets/index-B9x_k2Qa.js', { hasRange: true }), O)).toBe('bypass')
    expect(rules.decide(req('/', { mode: 'navigate', url: 'http://localhost:7421/' }), O)).toBe('bypass')
    expect(rules.decide(req('/', { mode: 'navigate', url: 'https://evil.example/assets/index-B9x_k2Qa.js' }), O)).toBe('bypass')
    expect(rules.decide(req('/', { url: 'not a url' }), O)).toBe('bypass')
  })
})

describe('swMayStore: what the worker may keep', () => {
  const html = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }
  const js = { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=31536000, immutable' }

  it('keeps a plain 200 shell file', () => {
    expect(rules.mayStore({ status: 200, type: 'basic', headers: headers(html) }, 'network-first')).toBe(true)
    expect(rules.mayStore({ status: 200, type: 'basic', headers: headers(js) }, 'cache-first')).toBe(true)
  })

  it('never keeps no-store or private answers, errors, redirects, opaque or non-HTML pages', () => {
    expect(rules.mayStore({ status: 200, type: 'basic', headers: headers({ ...html, 'cache-control': 'no-store' }) }, 'network-first')).toBe(false)
    expect(rules.mayStore({ status: 200, type: 'basic', headers: headers({ ...js, 'cache-control': 'private, no-cache' }) }, 'cache-first')).toBe(false)
    expect(rules.mayStore({ status: 404, type: 'basic', headers: headers(js) }, 'cache-first')).toBe(false)
    expect(rules.mayStore({ status: 302, type: 'basic', headers: headers(html) }, 'network-first')).toBe(false)
    expect(rules.mayStore({ status: 0, type: 'opaqueredirect', headers: headers(html) }, 'network-first')).toBe(false)
    expect(rules.mayStore({ status: 200, type: 'cors', headers: headers(js) }, 'cache-first')).toBe(false)
    expect(rules.mayStore({ status: 200, type: 'basic', headers: headers({ 'content-type': 'application/json' }) }, 'network-first')).toBe(false)
    expect(rules.mayStore({ status: 200, type: 'basic', headers: headers(js) }, 'bypass')).toBe(false)
  })

  it('stores page loads only under "/"', () => {
    expect(rules.shellKey(`${O}/`)).toBe('/')
    expect(rules.shellKey(`${O}/index.html`)).toBe('/')
    expect(rules.shellKey(`${O}/settings`)).toBeNull()
  })

  it('never stores a page load that has a query string (the one-time ?code= sign-in link)', () => {
    expect(rules.shellKey(`${O}/?code=abc`)).toBeNull()
    expect(rules.shellKey(`${O}/index.html?code=abc`)).toBeNull()
    expect(rules.shellKey(`${O}/?x=1`)).toBeNull()
  })
})

// ------------------------------------------------------------------ the whole generated worker, against a fake worker global

interface FakeRes {
  status: number
  type: string
  headers: { get(n: string): string | null; has(n: string): boolean }
  body: string
  /** Like Response.url: the URL it was fetched from (set by the fake fetch), kept by clone() and by the cache. */
  url: string
  clone(): FakeRes
}
const res = (body: string, h: Record<string, string>, status = 200): FakeRes => {
  const lower = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]))
  const r: FakeRes = {
    status,
    type: 'basic',
    headers: { get: (n) => lower[n.toLowerCase()] ?? null, has: (n) => n.toLowerCase() in lower },
    body,
    url: '',
    clone: () => Object.assign(res(body, h, status), { url: r.url }),
  }
  return r
}

const INDEX = '<!doctype html><html><head><script type="module" src="/assets/index-B9x_k2Qa.js"></script><link rel="stylesheet" href="/assets/index-Dk3l9aZz.css"><script src="/theme-init.js"></script></head><body></body></html>'

function runWorker(network: (url: string) => FakeRes | Error) {
  const store = new Map<string, Map<string, FakeRes>>()
  const keyOf = (r: string | { url: string }) => {
    const u = new URL(typeof r === 'string' ? r : r.url, O)
    return u.pathname + u.search
  }
  const caches = {
    open: async (name: string) => {
      if (!store.has(name)) store.set(name, new Map())
      const m = store.get(name) as Map<string, FakeRes>
      return {
        put: async (r: string | { url: string }, v: FakeRes) => void m.set(keyOf(r), v),
        match: async (r: string | { url: string }) => m.get(keyOf(r)),
      }
    },
    keys: async () => [...store.keys()],
    delete: async (name: string) => store.delete(name),
  }
  const fetched: string[] = []
  const fetch = async (r: string | { url: string }) => {
    const url = new URL(typeof r === 'string' ? r : r.url, O).href
    fetched.push(url)
    const out = network(url)
    if (out instanceof Error) throw out
    out.url = url
    return out
  }
  const listeners: Record<string, (e: unknown) => void> = {}
  const self = {
    location: { origin: O },
    addEventListener: (t: string, fn: (e: unknown) => void) => void (listeners[t] = fn),
    skipWaiting: async () => undefined,
    clients: { claim: async () => undefined },
  }
  const ctx = createContext({ self, caches, fetch, URL, decodeURIComponent, Promise, Error })
  const built = buildServiceWorker(INDEX)
  runInContext(built.script, ctx)

  const lifecycle = async (type: 'install' | 'activate') => {
    let wait: Promise<unknown> = Promise.resolve()
    listeners[type]?.({ waitUntil: (p: Promise<unknown>) => void (wait = p) })
    await wait
  }
  const request = async (path: string, mode = 'cors', extra: Record<string, string> = {}) => {
    let answered: Promise<FakeRes> | undefined
    const request = { url: `${O}${path}`, method: 'GET', mode, headers: { has: (n: string) => n.toLowerCase() in extra } }
    listeners.fetch?.({ request, respondWith: (p: Promise<FakeRes>) => void (answered = p) })
    return answered ? await answered : 'bypass'
  }
  return { store, fetched, built, lifecycle, request }
}

let themeInit = 'theme v1'
const shellNet = (url: string): FakeRes | Error => {
  const p = new URL(url).pathname
  if (p === '/') return res(INDEX, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' })
  if (p === '/theme-init.js') return res(themeInit, { 'content-type': 'text/javascript', 'cache-control': 'no-cache' })
  if (p.startsWith('/assets/')) return res(`asset ${p}`, { 'content-type': 'text/javascript', 'cache-control': 'public, max-age=31536000, immutable' })
  if (p.startsWith('/api/')) return res('{"secret":"api"}', { 'content-type': 'application/json', 'cache-control': 'no-store' })
  return res('other', { 'content-type': 'text/plain', 'cache-control': 'no-cache' })
}

describe('the generated worker', () => {
  it('precaches exactly index.html and the hashed assets index.html loads, under a cache named for the build', async () => {
    const w = runWorker(shellNet)
    expect(shellAssets(INDEX)).toEqual(['/assets/index-B9x_k2Qa.js', '/assets/index-Dk3l9aZz.css'])
    await w.lifecycle('install')
    expect([...w.store.keys()]).toEqual([w.built.cacheName])
    expect(w.built.cacheName).toMatch(/^athena-shell-[0-9a-f]{16}$/)
    expect([...(w.store.get(w.built.cacheName) as Map<string, FakeRes>).keys()].sort()).toEqual(['/', '/assets/index-B9x_k2Qa.js', '/assets/index-Dk3l9aZz.css', '/theme-init.js'])
  })

  it('a new build gets a new cache name; activate deletes every older cache', async () => {
    expect(buildServiceWorker(INDEX.replace('B9x_k2Qa', 'Zz9x_k2Q')).cacheName).not.toBe(buildServiceWorker(INDEX).cacheName)
    const w = runWorker(shellNet)
    w.store.set('athena-shell-0000000000000000', new Map([['/', res('old', {})]]))
    await w.lifecycle('install')
    await w.lifecycle('activate')
    expect([...w.store.keys()]).toEqual([w.built.cacheName])
  })

  it('a precache answer that is not storable (no-store) fails the install', async () => {
    const w = runWorker((url) => (new URL(url).pathname === '/' ? res(INDEX, { 'content-type': 'text/html', 'cache-control': 'no-store' }) : shellNet(url)))
    await expect(w.lifecycle('install')).rejects.toThrow(/not storable/)
  })

  it('the path allow-list: a same-origin GET 200 that is not "/" or a hashed asset is never stored, HTML or JSON', async () => {
    // Every answer here is a storable-looking plain 200 (no no-store, no private): only the path keeps it out.
    const w = runWorker((url) => {
      const p = new URL(url).pathname
      if (p === '/' || p === '/theme-init.js' || p.startsWith('/assets/index-')) return shellNet(url)
      if (p.endsWith('.json')) return res('{"private":"data"}', { 'content-type': 'application/json' })
      return res('<!doctype html><p>other page</p>', { 'content-type': 'text/html; charset=utf-8' })
    })
    await w.lifecycle('install')
    const shell = ['/', '/assets/index-B9x_k2Qa.js', '/assets/index-Dk3l9aZz.css', '/theme-init.js']
    for (const path of ['/settings', '/communication', '/data.json', '/theme-init.json', '/theme-init.js?v=1', '/icons/icon-192.png', '/assets/model.vrm', '/assets/x.json']) {
      await w.request(path, 'navigate')
      await w.request(path)
      await w.request(path, 'same-origin')
    }
    await new Promise((r) => setTimeout(r, 0))
    expect([...(w.store.get(w.built.cacheName) as Map<string, FakeRes>).keys()].sort()).toEqual(shell)
    for (const v of (w.store.get(w.built.cacheName) as Map<string, FakeRes>).values()) expect(v.body).not.toMatch(/private|other page/)
  })

  it('/theme-init.js is stored and refreshed network-first, so a changed one reaches the user on the next online load', async () => {
    themeInit = 'theme v1'
    const w = runWorker(shellNet)
    await w.lifecycle('install')
    const cache = w.store.get(w.built.cacheName) as Map<string, FakeRes>
    expect(cache.get('/theme-init.js')?.body).toBe('theme v1')
    themeInit = 'theme v2'
    const fresh = await w.request('/theme-init.js', 'no-cors')
    expect((fresh as FakeRes).body).toBe('theme v2')
    await new Promise((r) => setTimeout(r, 0))
    expect(cache.get('/theme-init.js')?.body).toBe('theme v2')
    // Offline: the stored copy answers the script (never the cached HTML page), and a query-string request is not stored.
    const offline = runWorker((url) => (new URL(url).pathname === '/' ? res(INDEX, { 'content-type': 'text/html' }) : new Error('offline')))
    offline.store.set(offline.built.cacheName, new Map([['/', res(INDEX, {})], ['/theme-init.js', res('theme cached', {})]]))
    expect(((await offline.request('/theme-init.js', 'no-cors')) as FakeRes).body).toBe('theme cached')
    await w.request('/theme-init.js?x=1', 'no-cors')
    expect([...cache.keys()].filter((k) => k.includes('?'))).toEqual([])
    // An HTML answer is not kept under the script key.
    const odd = runWorker((url) => (new URL(url).pathname === '/theme-init.js' ? res('<html>', { 'content-type': 'text/html' }) : shellNet(url)))
    await expect(odd.lifecycle('install')).rejects.toThrow(/not storable/)
  })

  it('a page load with the one-time ?code= leaves no cached response whose URL contains code=', async () => {
    const w = runWorker(shellNet)
    await w.lifecycle('install')
    const answer = await w.request('/?code=abc', 'navigate')
    expect(answer).not.toBe('bypass')
    expect((answer as FakeRes).url).toContain('code=abc')
    await w.request('/index.html?code=abc', 'navigate')
    await new Promise((r) => setTimeout(r, 0))
    for (const m of w.store.values()) {
      for (const [k, v] of m) {
        expect(k).not.toContain('code=')
        expect(v.url).not.toContain('code=')
      }
    }
    // The shell itself is still there (from the install), untouched by the page load.
    expect((w.store.get(w.built.cacheName) as Map<string, FakeRes>).get('/')?.url).toBe(`${O}/`)
  })

  it('never answers /api, /ws, /oauth or /hooks requests, and none of them ever lands in a cache', async () => {
    const w = runWorker(shellNet)
    await w.lifecycle('install')
    for (const path of ['/api/snapshot', '/api/content/files/room.glb', '/ws/voice', '/oauth/google/callback?code=x', '/hooks/claude']) {
      expect(await w.request(path, 'navigate'), path).toBe('bypass')
      expect(await w.request(path), path).toBe('bypass')
    }
    for (const m of w.store.values()) for (const k of m.keys()) expect(k).not.toMatch(/^\/(api|ws|oauth|hooks)/)
  })

  it('page loads go to the network first and refresh "/", and fall back to the cached "/" only when the daemon is down', async () => {
    let down = false
    let version = 'v1'
    const w = runWorker((url) => (down ? new Error('offline') : new URL(url).pathname === '/' ? res(`${INDEX}${version}`, { 'content-type': 'text/html' }) : shellNet(url)))
    await w.lifecycle('install')
    version = 'v2'
    const fresh = await w.request('/', 'navigate')
    expect(fresh).not.toBe('bypass')
    expect((fresh as FakeRes).body).toContain('v2')
    await new Promise((r) => setTimeout(r, 0))
    down = true
    const offline = await w.request('/', 'navigate')
    expect((offline as FakeRes).body).toContain('v2')
  })

  it('assets come from the cache once kept; a fresh one is kept unless it says no-store', async () => {
    const w = runWorker((url) =>
      new URL(url).pathname === '/assets/lazy-NoStore1.js' ? res('lazy', { 'content-type': 'text/javascript', 'cache-control': 'no-store' }) : shellNet(url),
    )
    await w.lifecycle('install')
    const before = w.fetched.length
    await w.request('/assets/index-B9x_k2Qa.js')
    expect(w.fetched.length).toBe(before)
    await w.request('/assets/chunk-AbCdEf12.js')
    await w.request('/assets/lazy-NoStore1.js')
    const keys = [...(w.store.get(w.built.cacheName) as Map<string, FakeRes>).keys()]
    expect(keys).toContain('/assets/chunk-AbCdEf12.js')
    expect(keys).not.toContain('/assets/lazy-NoStore1.js')
  })
})
