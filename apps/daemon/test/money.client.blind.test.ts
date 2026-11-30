import { afterEach, describe, expect, it } from 'vitest'
import { MoneyRoutes } from '@ai-assistant/shared'
import { createLogger } from '../src/log'
import { createMoneyFeature } from '../src/money/feature'
import { makeDaemon, type TestDaemon } from './helpers'
import { ALLOWED_ATLAS_PATHS, EXCLUDED_ATLAS_PATHS, startFakeAtlas, until, wait, type FakeAtlas } from './money.blind.fakes'

/**
 * BLIND tests (contracts only): the daemon reads Atlas through a GET-only client over a static path allowlist. No write
 * method ever reaches Atlas, no path outside the allowlist, no X-Atlas header, no daemon cookie, no inherited secret.
 * The fake Atlas follows the documented auth (healthz, /__desktop_auth 303 + atlas_session cookie, 401 on a stale cookie).
 */

const open: TestDaemon[] = []
const atlases: FakeAtlas[] = []
afterEach(async () => {
  for (const d of open.splice(0)) await d.cleanup()
  for (const a of atlases.splice(0)) await a.close()
})

async function run(opts: { bodyFor?: (p: string) => string | undefined; log?: string[] } = {}): Promise<{ d: TestDaemon; atlas: FakeAtlas; lines: string[] }> {
  const atlas = await startFakeAtlas(opts.bodyFor ? { bodyFor: opts.bodyFor } : {})
  atlases.push(atlas)
  const lines = opts.log ?? []
  const d = await makeDaemon({
    log: createLogger({ level: 'debug', sink: (l) => void lines.push(l) }),
    featureFactories: { money: (deps) => createMoneyFeature(deps, { enabled: true, atlasBaseUrl: atlas.url }) },
  })
  open.push(d)
  await d.daemon.features.money.start()
  return { d, atlas, lines }
}

async function refresh(d: TestDaemon): Promise<void> {
  await d.call(MoneyRoutes.moneyRefresh, { method: 'POST', json: {} })
}

describe('the Atlas client is GET-only', () => {
  it('a refresh reads Atlas (at least the dashboard), so the other cases are not vacuous', async () => {
    const { d, atlas } = await run()
    await refresh(d)
    expect(await until(() => atlas.requests.some((r) => r.path === '/api/dashboard'))).toBe(true)
  })

  it('every request that reaches Atlas is a GET', async () => {
    const { d, atlas } = await run()
    await refresh(d)
    await refresh(d)
    await wait(100)
    expect(atlas.requests.length).toBeGreaterThan(0)
    expect(atlas.requests.filter((r) => r.method !== 'GET')).toEqual([])
  })

  it('no request carries the X-Atlas header (without it Atlas itself refuses any write)', async () => {
    const { d, atlas } = await run()
    await refresh(d)
    await wait(100)
    expect(atlas.requests.filter((r) => 'x-atlas' in r.headers)).toEqual([])
  })

  it('every path requested is on the static allowlist', async () => {
    const { d, atlas } = await run()
    await refresh(d)
    await wait(100)
    const stray = atlas.requests.map((r) => r.path).filter((p) => !ALLOWED_ATLAS_PATHS.includes(p))
    expect(stray).toEqual([])
  })

  it('the excluded GETs are never requested (banks, documents, about, assistant, settings)', async () => {
    const { d, atlas } = await run()
    await refresh(d)
    await wait(100)
    const bad = atlas.requests.filter((r) => EXCLUDED_ATLAS_PATHS.some((x) => r.path === x || r.path.startsWith(x + '/')))
    expect(bad).toEqual([])
  })

  it('a refresh whose body asks for another path, method or host does not change what is requested', async () => {
    const { d, atlas } = await run()
    await d.call(MoneyRoutes.moneyRefresh, { method: 'POST', json: { path: '/api/settings', method: 'DELETE', url: 'http://127.0.0.1:1/', host: 'evil.example' } })
    await wait(100)
    expect(atlas.requests.filter((r) => r.method !== 'GET' || !ALLOWED_ATLAS_PATHS.includes(r.path))).toEqual([])
  })

  it('query strings on the money routes are not forwarded to Atlas', async () => {
    const { d, atlas } = await run()
    await d.call(`${MoneyRoutes.moneyRefresh}?path=/api/about&x=1`, { method: 'POST', json: {} })
    await d.call(`${MoneyRoutes.moneyStatus}?path=/api/about`)
    await wait(100)
    expect(atlas.requests.filter((r) => r.url.includes('about') || r.url.includes('x=1'))).toEqual([])
  })

  // Integrator (Wave 1, batch 2): this case was written before the one-time-token decision. Open Atlas (POST
  // /api/money/atlas-open) must mint a sign-in link with POST /__desktop_token + X-Atlas: 1, the ONE write the daemon may send
  // Atlas. Exactly that request is allowed, once per atlas-open POST and from nothing else; every other non-GET is refused.
  it('hammering every money route with every verb sends no non-GET to Atlas but the Open Atlas mint', async () => {
    const { d, atlas } = await run()
    let atlasOpenPosts = 0
    for (const path of Object.values(MoneyRoutes)) {
      for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
        const res = await d.call(path, { method, json: method === 'GET' ? undefined : { enabled: true } })
        if (path === MoneyRoutes.atlasOpen && method === 'POST') {
          expect(res.status).toBe(200)
          atlasOpenPosts++
        }
      }
    }
    await wait(150)
    const isMint = (r: (typeof atlas.requests)[number]) => r.method === 'POST' && r.url === '/__desktop_token' && r.headers['x-atlas'] === '1'
    const writes = atlas.requests.filter((r) => r.method !== 'GET')
    expect(writes.filter((r) => !isMint(r))).toEqual([])
    expect(writes.filter(isMint).length).toBe(atlasOpenPosts)
    // the mint carries X-Atlas; nothing else does
    expect(atlas.requests.filter((r) => 'x-atlas' in r.headers && !isMint(r))).toEqual([])
  })

  it('the mint POST happens only for Open Atlas: refreshes, status and settings send none', async () => {
    const { d, atlas } = await run()
    await refresh(d)
    await d.call(MoneyRoutes.moneyStatus)
    await d.call(MoneyRoutes.moneySettings, { method: 'PUT', json: { enabled: true } })
    await wait(100)
    expect(atlas.requests.filter((r) => r.method !== 'GET')).toEqual([])
    const res = await d.call(MoneyRoutes.atlasOpen, { method: 'POST', json: {} })
    expect(res.status).toBe(200)
    await wait(50)
    expect(atlas.requests.filter((r) => r.method !== 'GET').map((r) => [r.method, r.url, r.headers['x-atlas']])).toEqual([['POST', '/__desktop_token', '1']])
  })
})

describe('the Atlas client keeps the daemon out of Atlas and Atlas out of the daemon', () => {
  it('never forwards the daemon session cookie, an Authorization header or the daemon tokens to Atlas', async () => {
    const { d, atlas } = await run()
    await refresh(d)
    await wait(100)
    const cookie = d.cookie ?? ''
    const value = cookie.split('=').slice(1).join('=')
    for (const r of atlas.requests) {
      const h = r.headers
      expect(h.authorization).toBeUndefined()
      expect(String(h.cookie ?? '')).not.toMatch(/aia_sid/)
      if (value) expect(JSON.stringify(h)).not.toContain(value)
    }
  })

  it('sends Host 127.0.0.1:<the fake Atlas port> built by the daemon, never a name from input', async () => {
    const { d, atlas } = await run()
    await d.call(MoneyRoutes.moneyRefresh, { method: 'POST', json: {}, headers: { 'X-Forwarded-Host': 'evil.example' } })
    await wait(100)
    for (const r of atlas.requests) expect(r.headers.host).toBe(`127.0.0.1:${atlas.port}`)
  })

  it('exchanges the token at /__desktop_auth without following the redirect and sends the cookie it got back', async () => {
    const { d, atlas } = await run()
    await refresh(d)
    await until(() => atlas.requests.some((r) => r.path === '/api/dashboard'))
    const apiReqs = atlas.requests.filter((r) => r.path.startsWith('/api/'))
    expect(atlas.authCalls()).toBeGreaterThanOrEqual(1)
    // a followed redirect would have requested "/" with the cookie
    expect(atlas.requests.filter((r) => r.path === '/')).toEqual([])
    for (const r of apiReqs) expect(String(r.headers.cookie)).toMatch(/atlas_session=ATLAS-COOKIE-VALUE-/)
  })

  it('on a 401 it exchanges again and retries (a new cookie is issued), instead of failing or looping', async () => {
    const { d, atlas } = await run()
    await refresh(d)
    await until(() => atlas.requests.some((r) => r.path === '/api/dashboard'))
    const before = atlas.authCalls()
    atlas.expireCookie()
    await refresh(d)
    await wait(300)
    expect(atlas.authCalls()).toBeGreaterThan(before)
    expect(atlas.authCalls()).toBeLessThan(before + 4)
  })

  it('neither the Atlas cookie value nor the token reaches the log, the snapshot, the status or the settings', async () => {
    const lines: string[] = []
    const { d, atlas } = await run({ log: lines })
    await refresh(d)
    await until(() => atlas.cookiesIssued.length > 0 && atlas.tokensSeen.length > 0)
    const secrets = [...atlas.cookiesIssued, ...atlas.tokensSeen].filter((s) => s.length >= 8)
    expect(secrets.length).toBeGreaterThan(0)
    const surfaces = [lines.join('\n'), JSON.stringify(d.daemon.ctx.snapshots.build()), await (await d.call(MoneyRoutes.moneyStatus)).text(), JSON.stringify(d.daemon.ctx.snapshots.settings())]
    for (const s of secrets) for (const text of surfaces) expect(text).not.toContain(s)
  })

  it('does not log the Cookie header or a ?token= address of the auth exchange', async () => {
    const lines: string[] = []
    const { d } = await run({ log: lines })
    await refresh(d)
    await wait(150)
    const all = lines.join('\n')
    expect(all).not.toMatch(/atlas_session=(?!\*|\[|<)[A-Za-z0-9-]{8,}/)
    expect(all).not.toMatch(/[?&]token=(?!\*|\[|<)[A-Za-z0-9_-]{8,}/)
  })
})

describe('the Atlas client bounds what it accepts', () => {
  it('a huge answer is capped: the daemon stays responsive and the status error is short and carries no body', async () => {
    const marker = 'FAKE-DESCRIPTION-MARKER'
    const huge = JSON.stringify([{ id: 1, description: marker.repeat(1_000_000) }])
    const { d } = await run({ bodyFor: (p) => (p === '/api/transactions' ? huge : undefined) })
    await refresh(d)
    await wait(300)
    const res = await d.call(MoneyRoutes.moneyStatus)
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain(marker)
    const lastError = (JSON.parse(text) as { lastError?: string }).lastError
    expect((lastError ?? '').length).toBeLessThanOrEqual(300)
  })

  it('a garbage (non-JSON) answer leaves the sample finance in place and leaks nothing', async () => {
    const { d } = await run({ bodyFor: (p) => (p === '/api/dashboard' ? '<html>Traceback: C:\\Users\\drake\\AppData\\Roaming\\Atlas\\atlas.db</html>' : undefined) })
    await refresh(d)
    await wait(200)
    const snap = JSON.stringify(d.daemon.ctx.snapshots.build())
    expect(snap).not.toContain('Traceback')
    expect(snap).not.toContain('atlas.db')
    expect((await d.call(MoneyRoutes.moneyStatus)).status).toBe(200)
  })

  it('an account_number from Atlas never reaches the snapshot or the tools text', async () => {
    const acct = [{ id: 1, name: 'Main', institution: 'Bank', institution_id: null, type: 'checking', currency: 'NOK', balance: 100, balance_mode: 'manual', opening_balance: 0, account_number: '1234.56.78901', inbox_folder: 'C:\\inbox', archived: false, notes: 'private note', created_at: '2026-01-01T00:00:00' }]
    const { d } = await run({ bodyFor: (p) => (p === '/api/accounts' ? JSON.stringify(acct) : undefined) })
    await refresh(d)
    await wait(300)
    const snap = JSON.stringify(d.daemon.ctx.snapshots.build())
    expect(snap).not.toContain('1234.56.78901')
    expect(snap).not.toContain('private note')
    expect(snap).not.toContain('C:\\\\inbox')
  })
})
