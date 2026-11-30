import { afterEach, describe, expect, it } from 'vitest'
import { MoneyRoutes, STAGE_TOOL_SURFACE, Snapshot, type AgentBackend, type FinanceSnapshot, type MarketQuote } from '@ai-assistant/shared'
import { createMockToolBindings } from '@ai-assistant/agent-core'
import type { FeatureFactories } from '../src/app'
import { loadConfig } from '../src/config'
import { collectFeatureTools, composeLaneTools, type FeatureDeps } from '../src/features'
import { createLogger, maskCredentialShapes } from '../src/log'
import { parseMoneyConfig } from '../src/money/config'
import { createMoneyFeature, type MoneyFeature } from '../src/money/feature'
import { WorldService, type WorldMarketsFeed } from '../src/world/service'
import { makeDaemon, type TestDaemon } from './helpers'

/**
 * Wave 0b (plan phase 3): the no-op money feature is wired through the feature lists; everything is off by default and an
 * off Money changes nothing anyone can see. Also the World markets seam, the shared Claude backend for features, the
 * process-exit hook, one binding per tool name and the Atlas credential masking in the log.
 */

const open: TestDaemon[] = []
afterEach(async () => {
  for (const d of open.splice(0)) await d.cleanup()
})
async function daemon(opts: Parameters<typeof makeDaemon>[0] = {}): Promise<TestDaemon> {
  const d = await makeDaemon(opts)
  open.push(d)
  return d
}

const ctx = { platform: 'linux' as const, homedir: '/home/u', exists: () => false, moduleDir: '/nowhere' }

/** A money feature built on the real stub, with members replaced. */
function money(extra: Partial<MoneyFeature> & { on?: boolean }, capture?: (deps: FeatureDeps) => void): FeatureFactories {
  return {
    money: (deps, opts) => {
      capture?.(deps)
      const base = createMoneyFeature(deps, opts)
      const { on, ...rest } = extra
      return { ...base, ...(on !== undefined ? { enabled: () => on } : {}), ...rest }
    },
  }
}

const nok = (amountMinor: string) => ({ amountMinor, currency: 'NOK' })

describe('money config: off by default', () => {
  it('MIRA_ATLAS switches it; it is off without it and with off', () => {
    expect(parseMoneyConfig({}, 'win32')).toEqual({ defaultOn: false, containerRefused: false })
    expect(parseMoneyConfig({ MIRA_ATLAS: 'on' }, 'win32').defaultOn).toBe(true)
    expect(parseMoneyConfig({ MIRA_ATLAS: '1' }, 'linux').defaultOn).toBe(true)
    expect(parseMoneyConfig({ MIRA_ATLAS: 'off' }, 'win32').defaultOn).toBe(false)
  })

  it('container mode forces it off whatever MIRA_ATLAS says', () => {
    expect(parseMoneyConfig({ MIRA_ATLAS: 'on', MIRA_CONTAINER: '1' }, 'linux')).toEqual({ defaultOn: false, containerRefused: true })
  })

  it('ATLAS_HOME must be absolute for the platform; a bad one is reported, never fatal, and never echoed', () => {
    expect(parseMoneyConfig({ ATLAS_HOME: 'D:\\atlas\\' }, 'win32').atlasHome).toBe('D:\\atlas')
    const bad = parseMoneyConfig({ ATLAS_HOME: 'atlas-secret-folder' }, 'win32')
    expect(bad.atlasHome).toBeUndefined()
    expect(bad.atlasHomeProblem).toMatch(/absolute/)
    expect(JSON.stringify(bad)).not.toContain('atlas-secret-folder')
    expect(parseMoneyConfig({ ATLAS_HOME: 'D:\\atlas' }, 'linux').atlasHome).toBeUndefined()
  })

  it('loadConfig uses the parser, and the config says defaultOn, never "enabled"', () => {
    expect(loadConfig({}, ctx).money).toEqual({ defaultOn: false, containerRefused: false })
    const env = { MIRA_ATLAS: 'on', ATLAS_HOME: '/opt/atlas' }
    expect(loadConfig(env, ctx).money).toEqual(parseMoneyConfig(env, 'linux'))
    expect(JSON.stringify(loadConfig(env, ctx).money)).not.toMatch(/enabled/i)
  })
})

describe('money feature: a no-op, off by default', () => {
  it('is in the feature list, off, not live; the snapshot keeps the sample finance and the int-atlas row', async () => {
    const d = await daemon()
    const m = d.daemon.features.money
    expect(m.id).toBe('money')
    // Wave 1 added the live-tools feature after money, so money is no longer last; it must still be listed once.
    expect(d.daemon.features.all.filter((f) => f === m)).toHaveLength(1)
    expect(m.enabled()).toBe(false)
    const snap = d.daemon.ctx.snapshots.build()
    expect(snap.mockSections).toContain('money')
    expect(snap.finance.connected).toBe(false)
    expect(snap.finance.source).toBeUndefined()
    expect(snap.settings.integrations.find((i) => i.id === 'int-atlas')?.state).toBe('mock')
    expect(snap.settings.money).toEqual({ enabled: false, state: 'off', atlasHomeOk: false })
    expect(m.tools).toBeUndefined()
    // Only the (off) live-tools feature lists bindings now; money offers none.
    expect(d.laneExtras.featureTools.filter((t) => t.feature === 'money')).toEqual([])
  })

  it('while off, no money route but the settings one is reachable: each answers exactly like a route that does not exist', async () => {
    // Phase 3: the settings route is `always` (so the user can switch Money on); every other route is `whenOn`.
    const d = await daemon()
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
      const init = method === 'GET' ? { method } : { method, json: { enabled: false } }
      const nope = await d.call('/api/no-such-route-at-all', init)
      const nopeBody = await nope.text()
      for (const path of Object.values(MoneyRoutes)) {
        // and without the cookie the guard answers first, as for every /api route (the settings route too)
        expect((await d.call(path, { ...init, cookie: false })).status).toBe(401)
        if (path === MoneyRoutes.moneySettings && method === 'PUT') continue
        const res = await d.call(path, init)
        expect([method, path, res.status]).toEqual([method, path, 404])
        expect(await res.text()).toBe(nopeBody)
      }
    }
  })

  it('switched on (option) without ATLAS_HOME: nothing live, nothing started, and Settings says why', async () => {
    const spawned: unknown[] = []
    const d = await daemon({ money: { enabled: true, spawner: ((...a: never[]) => void spawned.push(a)) as never, fakeAtlas: true } })
    const m = d.daemon.features.money
    expect(m.enabled()).toBe(true)
    expect(m.atlasBaseUrl).toBe(d.fakeAtlas?.url)
    const snap = d.daemon.ctx.snapshots.build()
    expect(snap.mockSections).toContain('money')
    expect(snap.finance.connected).toBe(false)
    expect(snap.settings.money).toEqual({ enabled: true, state: 'off', atlasHomeOk: false, lastError: expect.stringMatching(/ATLAS_HOME is not set/) })
    await d.daemon.features.money.start()
    await m.settled()
    expect(spawned).toEqual([])
    expect(d.fakeAtlas?.requests).toEqual([])
    expect(d.daemon.ctx.snapshots.settings().money).toMatchObject({ state: 'failed', lastError: expect.stringMatching(/ATLAS_HOME is not set/) })
  })

  it('container mode refuses it even when a test forces it on, and says why', async () => {
    const d = await daemon({ config: { containerMode: true, money: { defaultOn: false, containerRefused: true } }, money: { enabled: true } })
    expect(d.daemon.features.money.enabled()).toBe(false)
    // Both locks: the effective config is off too (Phase 3 code that reads config.defaultOn must see the refusal).
    expect(d.daemon.features.money.config.defaultOn).toBe(false)
    expect(d.daemon.ctx.snapshots.settings().money).toEqual({ enabled: false, state: 'off', atlasHomeOk: false, lastError: 'Money from Atlas cannot run in container mode.' })
  })

  it('a fake Atlas address must be loopback', async () => {
    await expect(makeDaemon({ featureFactories: { money: (deps) => createMoneyFeature(deps, { atlasBaseUrl: 'http://example.com:80' }) } })).rejects.toThrow(/atlasBaseUrl option must be a local address/)
  })
})

describe('money feature: the generic seams carry it (what Phase 3 fills in)', () => {
  const live: Partial<FinanceSnapshot> = { connected: true, baseCurrency: 'NOK', source: { state: 'live', atlasState: 'running' }, upcomingBills: [], capabilities: { bills: false } }

  it('while on: its finance fragment replaces the sample, isLive makes money real, settings.money and int-atlas come from it', async () => {
    const sw = { on: true }
    let fin: FinanceSnapshot | undefined
    const d = await daemon({
      featureFactories: money({
        enabled: () => sw.on,
        finance: () => fin,
        snapshotFragment: () => (fin ? { finance: fin } : {}),
        settingsFragment: () => ({ money: { enabled: sw.on, state: 'running', atlasHomeOk: true } }),
        isLive: (s) => s === 'money' && fin !== undefined,
        integrations: (list) => list.map((i) => (i.id === 'int-atlas' ? { ...i, state: 'connected', detail: 'Live from Atlas' } : i)),
      }),
    })
    const sample = d.daemon.ctx.snapshots.build()
    fin = { ...sample.finance, ...live }
    const snap = d.daemon.ctx.snapshots.build()
    expect(snap.finance).toEqual(fin)
    expect(snap.mockSections).not.toContain('money')
    expect(snap.settings.money).toEqual({ enabled: true, state: 'running', atlasHomeOk: true })
    expect(snap.settings.integrations.find((i) => i.id === 'int-atlas')).toMatchObject({ state: 'connected', detail: 'Live from Atlas' })

    sw.on = false
    const off = d.daemon.ctx.snapshots.build()
    expect(off.finance).toEqual(sample.finance)
    expect(off.mockSections).toContain('money')
    expect(off.settings.integrations.find((i) => i.id === 'int-atlas')?.state).toBe('mock')
  })
})

describe('World markets seam (phase 3)', () => {
  const quote = (symbol: string, extra: Record<string, unknown> = {}): MarketQuote & Record<string, unknown> => ({ symbol, label: symbol, price: 100, changePct: 1.5, series: [99, 100], asOf: '2026-11-28', changeBasis: 'cost', source: 'atlas', ...extra })

  it('while Money is on and has a feed: the quotes replace the samples, with only their known fields', async () => {
    let feed: WorldMarketsFeed | undefined = { quotes: [quote('EQNR', { quantity: 120, marketValue: nok('3600000'), accountNumber: '1234.56.78901' })], state: 'live', updatedAt: '2026-11-30T09:00:00Z' }
    const d = await daemon({ featureFactories: money({ on: true, marketsFeed: () => feed }) })
    const w = d.daemon.ctx.snapshots.build().world
    expect(w.markets).toEqual([{ symbol: 'EQNR', label: 'EQNR', price: 100, changePct: 1.5, series: [99, 100], asOf: '2026-11-28', changeBasis: 'cost', source: 'atlas' }])
    expect(JSON.stringify(w)).not.toMatch(/quantity|marketValue|1234\.56/)
    expect(w.sources?.markets).toEqual({ state: 'live', updatedAt: '2026-11-30T09:00:00Z' })

    feed = { quotes: [quote('EQNR')], state: 'stale', updatedAt: '2026-11-30T09:00:00Z' }
    expect(d.daemon.ctx.snapshots.build().world.sources?.markets).toEqual({ state: 'live', updatedAt: '2026-11-30T09:00:00Z', error: 'The last refresh failed; these are the last prices read.' })

    feed = undefined
    const sample = d.daemon.ctx.snapshots.build().world
    expect(sample.sources?.markets).toEqual({ state: 'sample' })
    expect(sample.markets.length).toBeGreaterThan(0)
    expect(sample.markets.every((q) => q.source === undefined)).toBe(true)
  })

  it('while Money is off its feed is never asked for; a throwing or empty feed falls back to the samples', async () => {
    let asked = 0
    const off = await daemon({ featureFactories: money({ on: false, marketsFeed: () => (asked++, { quotes: [quote('X')], state: 'live' }) }) })
    expect(off.daemon.ctx.snapshots.build().world.sources?.markets).toEqual({ state: 'sample' })
    expect(asked).toBe(0)

    const lines: string[] = []
    const boom = await daemon({ log: createLogger({ level: 'warn', sink: (l) => void lines.push(l) }), featureFactories: money({ on: true, marketsFeed: () => { throw new Error('atlas exploded') } }) })
    expect(boom.daemon.ctx.snapshots.build().world.sources?.markets).toEqual({ state: 'sample' })
    expect(lines.some((l) => l.includes('marketsFeed'))).toBe(true)

    const junk = await daemon({ featureFactories: money({ on: true, marketsFeed: () => ({ quotes: [{ symbol: 5 } as never], state: 'live' }) }) })
    expect(junk.daemon.ctx.snapshots.build().world.sources?.markets).toEqual({ state: 'sample' })
  })

  it('WorldService on its own: a throwing markets source falls back to the samples and is logged (no app.ts wrapper)', async () => {
    const d = await daemon()
    const lines: string[] = []
    const svc = new WorldService({
      store: d.daemon.store,
      log: createLogger({ level: 'warn', sink: (l) => void lines.push(l) }),
      now: () => new Date(),
      fetch: async () => { throw new Error('no network') },
      onChange: () => undefined,
      marketsSource: () => { throw new Error('feed exploded') },
    })
    const fx = d.daemon.ctx.snapshots.build().world
    const w = svc.compose(fx)
    expect(w.markets).toEqual(fx.markets)
    expect(w.sources?.markets).toEqual({ state: 'sample' })
    expect(lines.some((l) => l.includes('world markets source failed'))).toBe(true)
  })

  it('drops an updatedAt that is not a date, so the snapshot still parses', async () => {
    const d = await daemon({ featureFactories: money({ on: true, marketsFeed: () => ({ quotes: [quote('EQNR')], state: 'live', updatedAt: 'today' }) }) })
    const snap = d.daemon.ctx.snapshots.build()
    expect(snap.world.sources?.markets).toEqual({ state: 'live' })
    expect(Snapshot.safeParse(snap).success).toBe(true)
  })

  it('caps the tiles at 12', async () => {
    const d = await daemon({ featureFactories: money({ on: true, marketsFeed: () => ({ quotes: Array.from({ length: 30 }, (_, i) => quote(`S${i}`)), state: 'live' }) }) })
    expect(d.daemon.ctx.snapshots.build().world.markets).toHaveLength(12)
  })
})

describe('the ONE Claude backend reaches the lane factory and the features', () => {
  const backend: AgentBackend = { kind: 'fake', open: async () => { throw new Error('not in this test') } }

  it('passed in: LaneExtras.backend and FeatureDeps.backend are that object', async () => {
    let seen: AgentBackend | undefined
    const d = await daemon({ backend, featureFactories: money({}, (deps) => (seen = deps.backend)) })
    expect(d.laneExtras.backend).toBe(backend)
    expect(seen).toBe(backend)
  })

  it('absent: neither gets one (the lane keeps its own, a feature must refuse its Claude work)', async () => {
    let seen: AgentBackend | undefined | 'unset' = 'unset'
    const d = await daemon({ featureFactories: money({}, (deps) => (seen = deps.backend)) })
    expect(d.laneExtras.backend).toBeUndefined()
    expect(seen).toBeUndefined()
  })
})

describe('process-exit hook', () => {
  it('is registered while the daemon runs, calls money.onProcessExit, and is removed on stop', async () => {
    let kills = 0
    const before = process.listeners('exit').length
    const d = await makeDaemon({ signIn: false, config: { port: 0 }, featureFactories: money({ onProcessExit: () => void kills++ }) })
    expect(process.listeners('exit').length).toBe(before)
    await d.daemon.start()
    // Other parts of the daemon (the terminals) keep their own exit handlers: find the money one by its name.
    const added = process.listeners('exit').slice(before).filter((l) => l.name === 'exitHook')
    expect(added).toHaveLength(1)
    ;(added[0] as () => void)()
    expect(kills).toBe(1)
    await d.cleanup()
    expect(process.listeners('exit').filter((l) => l.name === 'exitHook')).toHaveLength(0)
    expect(process.listeners('exit').length).toBe(before)
  })

  it('a throwing onProcessExit never throws out of the exit handler', async () => {
    const before = process.listeners('exit').length
    const d = await makeDaemon({ signIn: false, config: { port: 0 }, featureFactories: money({ onProcessExit: () => { throw new Error('no') } }) })
    await d.daemon.start()
    const added = process.listeners('exit').slice(before).filter((l) => l.name === 'exitHook')
    expect(added).toHaveLength(1)
    expect(() => (added[0] as () => void)()).not.toThrow()
    await d.cleanup()
  })
})

describe('one binding per tool name', () => {
  it('the lane tools (sample, stage, every feature) have each name once, finance_holdings included, and money adds none', async () => {
    const d = await daemon({ money: { enabled: true } })
    const stage = STAGE_TOOL_SURFACE.map((spec) => ({ spec, handler: async () => ({ text: 'ok' }) }))
    const lane = composeLaneTools(createMockToolBindings(), { stageTools: stage, accountsLive: () => false, featureTools: collectFeatureTools(d.daemon.features.all) })
    const names = lane.map((b) => b.spec.name)
    expect(new Set(names).size).toBe(names.length)
    for (const n of ['finance_summary', 'finance_transactions', 'finance_holdings', 'finance_move_money']) expect(names.filter((x) => x === n), n).toHaveLength(1)
    expect(collectFeatureTools(d.daemon.features.all).filter((t) => t.spec.name.startsWith('finance_'))).toEqual([])
  })
})

describe('log: Atlas credentials are masked by shape', () => {
  it('the atlas_session cookie and a ?token= / &token= in a URL never reach a line', () => {
    const lines: string[] = []
    const log = createLogger({ level: 'info', sink: (l) => void lines.push(l) })
    log.info('request', { headers: 'aia_sid_7421=sess-AAAA; atlas_session=eyJhbGciOiJIUzI1NiJ9.SESSIONVALUE.sig', url: 'http://127.0.0.1:51234/__desktop_auth?token=DESKTOPTOKENVALUE1234&x=1' })
    log.warn('atlas failed GET http://127.0.0.1:51234/x?a=1&token=SECONDTOKEN#frag')
    const all = lines.join('\n')
    for (const secret of ['sess-AAAA', 'SESSIONVALUE', 'DESKTOPTOKENVALUE1234', 'SECONDTOKEN']) expect(all).not.toContain(secret)
    expect(all).toContain('atlas_session=***')
    expect(all).toContain('?token=***&x=1')
    expect(all).toContain('&token=***')
  })

  it('each shape is masked by its own pattern, even a short value the generic redactor would not catch', () => {
    expect(maskCredentialShapes('GET http://127.0.0.1:5123/__desktop_auth?token=ab12&x=1')).toBe('GET http://127.0.0.1:5123/__desktop_auth?token=***&x=1')
    expect(maskCredentialShapes('url=/x?a=1&token=zz9;')).toBe('url=/x?a=1&token=***;')
    expect(maskCredentialShapes('Cookie: atlas_session=s1; other=2')).toBe('Cookie: atlas_session=***; other=2')
    expect(maskCredentialShapes('Cookie: aia_sid_7421=s2')).toBe('Cookie: aia_sid_7421=***')
  })

  it('leaves ordinary text alone', () => {
    expect(maskCredentialShapes('token budget is low; tokens=5; mytoken=abc')).toBe('token budget is low; tokens=5; mytoken=abc')
  })
})
