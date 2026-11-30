import { afterEach, describe, expect, it } from 'vitest'
import { AtlasOpenResponse, MoneyRefreshResponse, MoneyRoutes, MoneySettingsPatch, MoneyStatus } from '@ai-assistant/shared'
import { createMoneyFeature } from '../src/money/feature'
import { makeDaemon, type TestDaemon } from './helpers'
import { makeRecordingSpawner, startFakeAtlas, wait, type FakeAtlas } from './money.blind.fakes'

/**
 * BLIND tests (written from the contracts: packages/shared routes and schemas, the phase 3 design, features.ts).
 * Routes: while Money is off the money routes answer exactly like no route; while on, each needs the cookie and (writes)
 * the daemon's own Origin; the settings route takes { enabled } and nothing else, so ATLAS_HOME can never come over HTTP.
 */

const open: TestDaemon[] = []
const atlases: FakeAtlas[] = []
afterEach(async () => {
  for (const d of open.splice(0)) await d.cleanup()
  for (const a of atlases.splice(0)) await a.close()
})
async function daemon(opts: Parameters<typeof makeDaemon>[0] = {}): Promise<TestDaemon> {
  const d = await makeDaemon(opts)
  open.push(d)
  return d
}
/** Money on, talking to a fake Atlas (no process is spawned). */
async function onWithFakeAtlas(extra: Parameters<typeof makeDaemon>[0] = {}): Promise<{ d: TestDaemon; atlas: FakeAtlas }> {
  const atlas = await startFakeAtlas()
  atlases.push(atlas)
  const d = await daemon({ ...extra, featureFactories: { money: (deps) => createMoneyFeature(deps, { enabled: true, atlasBaseUrl: atlas.url }) } })
  await d.daemon.features.money.start()
  return { d, atlas }
}

const GUARDED = [MoneyRoutes.moneyStatus, MoneyRoutes.moneyRefresh, MoneyRoutes.atlasOpen] as const

describe('money routes while Money is OFF', () => {
  it('status answers 404 exactly like a route that does not exist (signed in)', async () => {
    const d = await daemon()
    const nope = await d.call('/api/no-such-route-at-all')
    const res = await d.call(MoneyRoutes.moneyStatus)
    expect(res.status).toBe(404)
    expect(await res.text()).toBe(await nope.text())
  })

  it('refresh answers 404 while off', async () => {
    const d = await daemon()
    const res = await d.call(MoneyRoutes.moneyRefresh, { method: 'POST', json: {} })
    expect(res.status).toBe(404)
  })

  it('atlas-open answers 404 while off and never hands out an address', async () => {
    const d = await daemon()
    const res = await d.call(MoneyRoutes.atlasOpen, { method: 'POST', json: {} })
    expect(res.status).toBe(404)
    expect(await res.text()).not.toMatch(/127\.0\.0\.1:\d{2,5}\/.*token/i)
  })

  it('the guarded routes still need the cookie first (401), as for every /api route', async () => {
    const d = await daemon()
    for (const path of GUARDED) {
      const res = await d.call(path, { method: path === MoneyRoutes.moneyStatus ? 'GET' : 'POST', json: path === MoneyRoutes.moneyStatus ? undefined : {}, cookie: false })
      expect([path, res.status]).toEqual([path, 401])
    }
  })

  it('off means off even when the daemon is in container mode with the option forced on', async () => {
    const d = await daemon({ config: { containerMode: true, money: { defaultOn: false, containerRefused: true } }, money: { enabled: true } })
    for (const path of GUARDED) {
      const res = await d.call(path, { method: path === MoneyRoutes.moneyStatus ? 'GET' : 'POST', json: path === MoneyRoutes.moneyStatus ? undefined : {} })
      expect([path, res.status]).toEqual([path, 404])
    }
  })

  it('switching it on over HTTP is refused in container mode and nothing is spawned', async () => {
    const { spawner, spawns } = makeRecordingSpawner()
    const d = await daemon({ config: { containerMode: true, money: { defaultOn: false, containerRefused: true } }, money: { spawner: spawner as never } })
    const res = await d.call(MoneyRoutes.moneySettings, { method: 'PUT', json: { enabled: true } })
    expect(res.status).not.toBe(200)
    expect(d.daemon.features.money.enabled()).toBe(false)
    await d.daemon.features.money.start()
    await wait(50)
    expect(spawns).toEqual([])
  })
})

describe('money routes while Money is ON: the cookie and the Origin', () => {
  it('status without the cookie is 401', async () => {
    const { d } = await onWithFakeAtlas()
    expect((await d.call(MoneyRoutes.moneyStatus, { cookie: false })).status).toBe(401)
  })

  it('settings without the cookie is 401', async () => {
    const { d } = await onWithFakeAtlas()
    expect((await d.call(MoneyRoutes.moneySettings, { method: 'PUT', json: { enabled: true }, cookie: false })).status).toBe(401)
  })

  it('refresh without the cookie is 401 and reads nothing from Atlas', async () => {
    const { d, atlas } = await onWithFakeAtlas()
    const before = atlas.requests.length
    expect((await d.call(MoneyRoutes.moneyRefresh, { method: 'POST', json: {}, cookie: false })).status).toBe(401)
    await wait(50)
    expect(atlas.requests.length).toBe(before)
  })

  it('atlas-open without the cookie is 401 and never returns an address', async () => {
    const { d } = await onWithFakeAtlas()
    const res = await d.call(MoneyRoutes.atlasOpen, { method: 'POST', json: {}, cookie: false })
    expect(res.status).toBe(401)
    expect(await res.text()).not.toMatch(/127\.0\.0\.1/)
  })

  it('a wrong Host is refused (403) on every money route', async () => {
    const { d } = await onWithFakeAtlas()
    for (const path of Object.values(MoneyRoutes)) {
      const method = path === MoneyRoutes.moneyStatus ? 'GET' : path === MoneyRoutes.moneySettings ? 'PUT' : 'POST'
      const res = await d.call(path, { method, json: method === 'GET' ? undefined : { enabled: true }, host: 'evil.example:7421' })
      expect([path, res.status]).toEqual([path, 403])
    }
  })

  it('writes with a foreign Origin are refused (403): settings, refresh, atlas-open', async () => {
    const { d } = await onWithFakeAtlas()
    expect((await d.call(MoneyRoutes.moneySettings, { method: 'PUT', json: { enabled: true }, origin: 'http://evil.example' })).status).toBe(403)
    expect((await d.call(MoneyRoutes.moneyRefresh, { method: 'POST', json: {}, origin: 'http://evil.example' })).status).toBe(403)
    expect((await d.call(MoneyRoutes.atlasOpen, { method: 'POST', json: {}, origin: 'http://evil.example' })).status).toBe(403)
  })

  it('writes with no Origin at all are refused (403)', async () => {
    const { d } = await onWithFakeAtlas()
    expect((await d.call(MoneyRoutes.moneySettings, { method: 'PUT', json: { enabled: true }, origin: false })).status).toBe(403)
    expect((await d.call(MoneyRoutes.atlasOpen, { method: 'POST', json: {}, origin: false })).status).toBe(403)
  })

  it('status with the cookie answers a MoneyStatus that carries no path, port or token', async () => {
    const { d } = await onWithFakeAtlas()
    const res = await d.call(MoneyRoutes.moneyStatus)
    expect(res.status).toBe(200)
    const text = await res.text()
    const parsed = MoneyStatus.parse(JSON.parse(text))
    expect(parsed.enabled).toBe(true)
    expect(text).not.toMatch(/token|secret|atlas_session|AppData|\\\\|:\\/i)
  })

  it('refresh answers a MoneyRefreshResponse', async () => {
    const { d } = await onWithFakeAtlas()
    const res = await d.call(MoneyRoutes.moneyRefresh, { method: 'POST', json: {} })
    expect([200, 202, 409, 503]).toContain(res.status)
    MoneyRefreshResponse.parse(await res.json())
  })

  it('atlas-open answers only a loopback http address, or refuses when the sidecar is not running', async () => {
    const { d } = await onWithFakeAtlas()
    const res = await d.call(MoneyRoutes.atlasOpen, { method: 'POST', json: {} })
    if (res.status === 200) AtlasOpenResponse.parse(await res.json())
    else expect([404, 409, 503]).toContain(res.status)
  })

  it('an unsupported verb on a money route is not a way in (404 or 405) and Atlas never sees it', async () => {
    const { d, atlas } = await onWithFakeAtlas()
    const before = atlas.requests.length
    for (const method of ['DELETE', 'PATCH', 'PUT']) {
      const res = await d.call(MoneyRoutes.moneyRefresh, { method, json: {} })
      expect([method, [404, 405].includes(res.status)]).toEqual([method, true])
    }
    const del = await d.call(MoneyRoutes.moneyStatus, { method: 'DELETE' })
    expect([404, 405]).toContain(del.status)
    await wait(30)
    expect(atlas.requests.slice(before).filter((r) => r.method !== 'GET')).toEqual([])
  })
})

describe('money settings: { enabled } and nothing else', () => {
  const evil = ['atlasHome', 'ATLAS_HOME', 'home', 'path', 'port', 'dataDir', 'token', 'url', 'atlasBaseUrl', 'python', 'command']

  it('the shared schema is strict and has enabled alone (the contract the route must apply)', () => {
    expect(MoneySettingsPatch.safeParse({ enabled: true }).success).toBe(true)
    for (const k of evil) expect(MoneySettingsPatch.safeParse({ enabled: true, [k]: 'x' }).success).toBe(false)
  })

  for (const key of evil) {
    it(`an extra "${key}" field is refused (400) and changes nothing`, async () => {
      const { spawner, spawns } = makeRecordingSpawner()
      const d = await daemon({ money: { enabled: false, spawner: spawner as never } })
      const res = await d.call(MoneyRoutes.moneySettings, { method: 'PUT', json: { enabled: true, [key]: 'C:\\evil\\atlas' } })
      expect(res.status).toBe(400)
      expect(d.daemon.features.money.enabled()).toBe(false)
      const text = JSON.stringify(d.daemon.ctx.snapshots.settings().money)
      expect(text).not.toContain('evil')
      await d.daemon.features.money.start()
      await wait(30)
      expect(spawns).toEqual([])
    })
  }

  it('an empty body, a non-boolean enabled and an array are refused (400)', async () => {
    const d = await daemon()
    for (const json of [{}, { enabled: 'yes' }, { enabled: 1 }, [true], null]) {
      const res = await d.call(MoneyRoutes.moneySettings, { method: 'PUT', json })
      expect([JSON.stringify(json), res.status]).toEqual([JSON.stringify(json), 400])
    }
  })

  it('the settings snapshot never carries ATLAS_HOME, a port or a token whatever the environment has', async () => {
    const d = await daemon({ config: { money: { defaultOn: false, containerRefused: false, atlasHome: 'D:\\private-atlas-home' } } })
    const text = JSON.stringify(d.daemon.ctx.snapshots.build().settings)
    expect(text).not.toContain('private-atlas-home')
  })

  it('PUT enabled:true then enabled:false is reflected in the snapshot switch and back (no restart needed)', async () => {
    const d = await daemon()
    const on = await d.call(MoneyRoutes.moneySettings, { method: 'PUT', json: { enabled: true } })
    expect(on.status).toBe(200)
    expect(d.daemon.ctx.snapshots.settings().money?.enabled).toBe(true)
    const off = await d.call(MoneyRoutes.moneySettings, { method: 'PUT', json: { enabled: false } })
    expect(off.status).toBe(200)
    expect(d.daemon.ctx.snapshots.settings().money?.enabled).toBe(false)
    expect((await d.call(MoneyRoutes.moneyStatus)).status).toBe(404)
  })
})
