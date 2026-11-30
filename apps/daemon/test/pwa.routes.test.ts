import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SW_CSP } from '../src/pwa/serviceWorker'
import { makeDaemon, makeTmp, type TestDaemon } from './helpers'

/** The installable app (PWA): /sw.js and /manifest.webmanifest as the daemon serves them, and the CSP that allows them. */

const open: TestDaemon[] = []
const tmps: Array<() => void> = []
afterEach(async () => {
  for (const d of open.splice(0)) await d.cleanup()
  for (const c of tmps.splice(0)) c()
})

const INDEX = '<!doctype html><html><head><link rel="manifest" href="/manifest.webmanifest" /><script type="module" src="/assets/index-B9x_k2Qa.js"></script></head><body><div id="root"></div></body></html>'
const MANIFEST = '{"name":"Athena","short_name":"Athena","start_url":"/","scope":"/","display":"standalone"}'

async function withDist(): Promise<{ d: TestDaemon; dist: string }> {
  const t = makeTmp()
  tmps.push(t.cleanup)
  const dist = join(t.dir, 'dist')
  mkdirSync(join(dist, 'assets'), { recursive: true })
  writeFileSync(join(dist, 'index.html'), INDEX)
  writeFileSync(join(dist, 'manifest.webmanifest'), MANIFEST)
  writeFileSync(join(dist, 'assets', 'index-B9x_k2Qa.js'), 'console.log(1)')
  const d = await makeDaemon({ config: { webDist: dist } })
  open.push(d)
  return { d, dist }
}

describe('GET /sw.js', () => {
  it('is JavaScript, never stale (no-cache), with its own narrow CSP and no Service-Worker-Allowed', async () => {
    const { d } = await withDist()
    const r = await d.call('/sw.js', { cookie: false })
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(r.headers.get('cache-control')).toBe('no-cache')
    expect(r.headers.get('service-worker-allowed')).toBeNull()
    expect(r.headers.get('content-security-policy')).toBe(SW_CSP)
    expect(r.headers.get('x-content-type-options')).toBe('nosniff')
    expect(r.headers.get('set-cookie')).toBeNull()
    const body = await r.text()
    expect(body).toContain('var SW_PRECACHE = ["/","/assets/index-B9x_k2Qa.js","/theme-init.js"]')
    expect(body).toMatch(/var SW_CACHE = "athena-shell-[0-9a-f]{16}"/)
    expect(body).toContain('function swDecide(')
  })

  it('follows a new build: index.html changed, new cache name', async () => {
    const { d, dist } = await withDist()
    const first = await (await d.call('/sw.js')).text()
    writeFileSync(join(dist, 'index.html'), INDEX.replace('B9x_k2Qa', 'Q7rT_m2P'))
    const second = await (await d.call('/sw.js')).text()
    expect(second).toContain('/assets/index-Q7rT_m2P.js')
    const cacheName = (s: string) => /var SW_CACHE = "([^"]+)"/.exec(s)?.[1]
    expect(cacheName(second)).toBeDefined()
    expect(cacheName(second)).not.toBe(cacheName(first))
  })

  it('still checks the Host, refuses writes, and is 404 when the web app is not built', async () => {
    const { d } = await withDist()
    expect((await d.call('/sw.js', { host: 'evil.example.com' })).status).toBe(403)
    expect((await d.call('/sw.js', { method: 'POST', json: {} })).status).toBe(405)
    const bare = await makeDaemon({ config: { webDist: undefined } })
    open.push(bare)
    expect((await bare.call('/sw.js')).status).toBe(404)
  })

  it('answers HEAD without a body', async () => {
    const { d } = await withDist()
    const head = await d.call('/sw.js', { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(await head.text()).toBe('')
  })
})

describe('GET /manifest.webmanifest', () => {
  it('is served from the build as application/manifest+json, no-cache, without a login', async () => {
    const { d } = await withDist()
    const r = await d.call('/manifest.webmanifest', { cookie: false })
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toBe('application/manifest+json')
    expect(r.headers.get('cache-control')).toBe('no-cache')
    expect(JSON.parse(await r.text())).toMatchObject({ name: 'Athena', start_url: '/', scope: '/', display: 'standalone' })
  })
})

describe('the page CSP for the installable app', () => {
  it('allows the manifest and the worker from this origin only, and nothing new besides', async () => {
    const { d } = await withDist()
    const csp = (await d.call('/', { headers: { accept: 'text/html' } })).headers.get('content-security-policy') ?? ''
    const directives = csp.split(';').map((s) => s.trim())
    expect(directives).toContain("manifest-src 'self'")
    expect(directives).toContain("worker-src 'self' blob:")
    expect(directives.filter((x) => x.startsWith('manifest-src') || x.startsWith('worker-src'))).toHaveLength(2)
    expect(csp).not.toMatch(/https?:\/\/(?!127\.0\.0\.1|localhost)/)
    expect(csp).not.toContain('*')
  })

  it('index.html and hashed assets keep their cache rules (index never stale)', async () => {
    const { d } = await withDist()
    expect((await d.call('/', { headers: { accept: 'text/html' } })).headers.get('cache-control')).toBe('no-cache')
    expect((await d.call('/index.html')).headers.get('cache-control')).toBe('no-cache')
    expect((await d.call('/assets/index-B9x_k2Qa.js')).headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
  })
})
