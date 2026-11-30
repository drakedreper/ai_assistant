import { afterEach, describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { AtlasOpenResponse, MoneyRoutes, MoneyStatus, Snapshot } from '@ai-assistant/shared'
import { createLogger, type Logger } from '../src/log'
import { createMoneyFeature, MONEY_SETTINGS_KV, type MoneyFeature, type MoneyFeatureOptions } from '../src/money/feature'
import { writePidRecord } from '../src/money/orphans'
import { makeDaemon, type TestDaemon } from './helpers'
import { fakeSpawner, makeAtlasHome, recordingKiller, startFakeAtlas, type ChildBehaviour, type FakeAtlas, type FakeSpawner } from './money.fakes'

/**
 * The money feature through the real path (plan phase 3): a real daemon (makeDaemon: real routes, guards, SQLite, snapshot
 * builder), the real feature, supervisor, client, mapper and service, with a fake process starter and a fake Atlas on
 * 127.0.0.1 serving the recorded synthetic fixtures. Nothing real is started.
 */

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

interface Rig {
  d: TestDaemon
  m: MoneyFeature
  atlas: FakeAtlas
  spawn: FakeSpawner
  kills: number[]
  syncKills: number[]
  lines: string[]
}

async function rig(o: { behaviours?: ChildBehaviour[]; enabled?: boolean; dist?: 'same' | 'different' | 'none'; opts?: Partial<MoneyFeatureOptions>; config?: Parameters<typeof makeDaemon>[0] extends infer T ? (T extends { config?: infer C } ? C : never) : never; log?: Logger } = {}): Promise<Rig> {
  const atlas = await startFakeAtlas()
  cleanups.push(() => atlas.close())
  const home = makeAtlasHome({ dist: o.dist ?? 'same' })
  cleanups.push(home.cleanup)
  const spawn = fakeSpawner(atlas, o.behaviours ?? ['serve'])
  const k = recordingKiller()
  const lines: string[] = []
  const log = o.log ?? createLogger({ level: 'debug', sink: (l) => void lines.push(l) })
  const d = await makeDaemon({
    log,
    ...(o.config ? { config: o.config } : {}),
    featureFactories: {
      money: (deps, opts) =>
        createMoneyFeature(deps, {
          ...opts,
          enabled: o.enabled ?? true,
          atlasBaseUrl: atlas.url,
          spawner: spawn.spawner,
          atlasHome: home.home,
          atlasDataDir: home.dataDir,
          daemonIsDefault: false,
          killer: k.killer,
          orphans: { isAlive: () => false },
          timings: { pollMs: 10, readyTimeoutMs: 2000, stopGraceMs: 200, backoffMs: [5, 5, 5, 5, 5] },
          ...o.opts,
        }),
    },
  })
  cleanups.push(() => d.cleanup())
  return { d, m: d.daemon.features.money, atlas, spawn, kills: k.kills, syncKills: k.syncKills, lines }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until(fn: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await sleep(10)
  }
}
async function startLive(r: Rig): Promise<void> {
  await r.m.start()
  await r.m.settled()
  await until(() => r.m.finance()?.source?.state === 'live')
}

describe('off by default: nothing starts, the whenOn routes do not exist', () => {
  it('a default daemon spawns nothing and only the settings route answers', async () => {
    const r = await rig({ enabled: false })
    await r.m.start()
    expect(r.spawn.calls).toEqual([])
    expect(r.atlas.requests).toEqual([])
    for (const path of [MoneyRoutes.moneyStatus, MoneyRoutes.moneyRefresh, MoneyRoutes.atlasOpen, MoneyRoutes.moneyStart, MoneyRoutes.moneyHandBack]) {
      const res = await r.d.call(path, path === MoneyRoutes.moneyStatus ? {} : { method: 'POST', json: {} })
      expect([path, res.status]).toEqual([path, 404])
    }
    const snap = r.d.daemon.ctx.snapshots.build()
    expect(snap.mockSections).toContain('money')
    expect(snap.finance.source).toBeUndefined()
    // the settings route is there (always), cookie-guarded
    expect((await r.d.call(MoneyRoutes.moneySettings, { method: 'PUT', json: { enabled: false }, cookie: false })).status).toBe(401)
  })
})

describe('live through the real path', () => {
  it('start: the sidecar runs, Atlas is read GET-only, the snapshot becomes live NOK, World markets come from Atlas', async () => {
    const r = await rig()
    await startLive(r)
    const snap = r.d.daemon.ctx.snapshots.build()
    expect(Snapshot.safeParse(snap).success).toBe(true)
    expect(snap.mockSections).not.toContain('money')
    expect(snap.finance).toMatchObject({ connected: true, baseCurrency: 'NOK', source: { state: 'live', atlasState: 'running' }, capabilities: { bills: false }, upcomingBills: [] })
    expect(snap.finance.accounts.map((a) => a.name)).toContain('Everyday Checking')
    expect(snap.settings.money).toEqual({ enabled: true, state: 'running', atlasHomeOk: true })
    expect(snap.settings.integrations.find((i) => i.id === 'int-atlas')).toMatchObject({ state: 'connected', detail: expect.stringMatching(/Live from Atlas/) })
    const tiles = snap.world.markets
    expect(tiles.map((q) => q.symbol).sort()).toEqual(['AAPL', 'BTC', 'GEQX'])
    expect(tiles.every((q) => q.source === 'atlas' && q.changeBasis === 'cost')).toBe(true)
    expect(JSON.stringify(tiles)).not.toMatch(/quantity|marketValue|costBasis/)
    expect(snap.world.sources?.markets?.state).toBe('live')
    // read-only: only GETs (plus nothing else), no X-Atlas anywhere
    expect(r.atlas.violations).toEqual([])
    expect(r.atlas.requests.filter((q) => q.method !== 'GET')).toEqual([])
    // the situation line names no amounts
    expect(r.m.situation?.()).toMatch(/live from Atlas/)
    expect(r.m.situation?.()).not.toMatch(/\d{3}/)
  })

  it('status and refresh routes answer; refresh reads Atlas again', async () => {
    const r = await rig()
    await startLive(r)
    const st = MoneyStatus.parse(await (await r.d.call(MoneyRoutes.moneyStatus)).json())
    expect(st).toMatchObject({ enabled: true, state: 'running', atlasHomeOk: true, source: { state: 'live' } })
    const before = r.atlas.requests.filter((q) => q.url === '/api/dashboard').length
    const res = await r.d.call(MoneyRoutes.moneyRefresh, { method: 'POST', json: {} })
    expect(await res.json()).toEqual({ accepted: true })
    expect(r.atlas.requests.filter((q) => q.url === '/api/dashboard').length).toBe(before + 1)
  })

  it('the finance tools read the live numbers (main.ts passes money.finance; one binding)', async () => {
    const r = await rig()
    await startLive(r)
    const { createMockToolBindings } = await import('@ai-assistant/agent-core')
    const tools = createMockToolBindings({ finance: () => (r.m.enabled() ? r.m.finance() : undefined) })
    const summary = await tools.find((t) => t.spec.name === 'finance_summary')!.handler({})
    expect(summary.text).toMatch(/NOK|kr/)
    expect(summary.text).not.toMatch(/Mock data/)
    const holdings = await tools.find((t) => t.spec.name === 'finance_holdings')!.handler({ limit: 20 })
    expect(holdings.text).toMatch(/AAPL/)
    const move = await tools.find((t) => t.spec.name === 'finance_move_money')!.handler({})
    expect(move.isError).toBe(true)
    expect(move.text).toMatch(/Locked/)
  })
})

describe('Open Atlas', () => {
  it('own page: a one-time sign-in address on 127.0.0.1 that works once; the dev server and no cookie are refused', async () => {
    const r = await rig()
    await startLive(r)
    const res = await r.d.call(MoneyRoutes.atlasOpen, { method: 'POST', json: {} })
    expect(res.status).toBe(200)
    const { url } = AtlasOpenResponse.parse(await res.json())
    expect(url.startsWith(`${r.atlas.url}/__desktop_auth?token=mint`)).toBe(true)
    expect(url).not.toContain(r.spawn.calls[0]!.launch!.token)
    expect((await fetch(url, { redirect: 'manual' })).status).toBe(303)
    expect((await fetch(url, { redirect: 'manual' })).status).toBe(403)
    expect((await r.d.call(MoneyRoutes.atlasOpen, { method: 'POST', json: {}, origin: 'http://127.0.0.1:5173' })).status).toBe(403)
    expect((await r.d.call(MoneyRoutes.atlasOpen, { method: 'POST', json: {}, cookie: false })).status).toBe(401)
    expect((await r.d.call(MoneyRoutes.atlasOpen, { method: 'POST', json: {}, origin: 'http://evil.example' })).status).toBe(403)
    // the minted token and the session cookie never reach the daemon log
    const all = r.lines.join('\n')
    expect(all).not.toContain(url.split('token=')[1])
    expect(all).not.toContain(r.atlas.issuedCookies[0])
  })
})

describe('Atlas.exe open, Start and hand back', () => {
  it('exit 3: atlas_open with no retry; Settings and int-atlas say so; Start (pressed) launches again', async () => {
    const r = await rig({ behaviours: [{ exitWith: 3 }, 'serve'] })
    await r.m.start()
    await r.m.settled()
    await sleep(60)
    expect(r.spawn.calls).toHaveLength(1)
    const snap = r.d.daemon.ctx.snapshots.build()
    expect(snap.settings.money).toMatchObject({ enabled: true, state: 'atlas_open', lastError: expect.stringMatching(/Atlas\.exe is open/) })
    expect(snap.settings.integrations.find((i) => i.id === 'int-atlas')).toMatchObject({ state: 'mock', detail: expect.stringMatching(/Atlas\.exe is open/) })
    expect(snap.mockSections).toContain('money')
    expect(r.m.situation?.()).toMatch(/Atlas\.exe is open/)
    const res = await r.d.call(MoneyRoutes.moneyStart, { method: 'POST', json: {} })
    expect(await res.json()).toEqual({ accepted: true })
    expect(r.spawn.calls).toHaveLength(2)
    await until(() => r.m.finance()?.source?.state === 'live')
  })

  it('hand back: the sidecar stops gracefully, the last numbers stay, marked stale; World markets stale too', async () => {
    const r = await rig()
    await startLive(r)
    const res = await r.d.call(MoneyRoutes.moneyHandBack, { method: 'POST', json: {} })
    expect(await res.json()).toEqual({ accepted: true })
    expect(r.spawn.calls[0]!.child.stdin.endsWith('stop\n')).toBe(true)
    expect(r.spawn.calls[0]!.child.stdinClosed).toBe(true)
    const snap = r.d.daemon.ctx.snapshots.build()
    expect(snap.finance.source).toMatchObject({ state: 'stale', atlasState: 'off', error: expect.stringMatching(/Handed back/) })
    expect(snap.mockSections).not.toContain('money')
    expect(snap.settings.integrations.find((i) => i.id === 'int-atlas')).toMatchObject({ state: 'connected', detail: expect.stringMatching(/^Stale/) })
    expect(snap.world.sources?.markets?.error).toBeTruthy()
    // a refresh is refused while Atlas is not running
    expect((await r.d.call(MoneyRoutes.moneyRefresh, { method: 'POST', json: {} })).status).toBe(409)
    // nothing restarts on its own
    await sleep(60)
    expect(r.spawn.calls).toHaveLength(1)
  })
})

describe('the Settings switch', () => {
  it('only { enabled } is accepted; off stops the sidecar and drops back to the samples; on starts it again', async () => {
    const r = await rig()
    await startLive(r)
    for (const bad of [{ enabled: true, atlasHome: 'C:\\evil' }, { atlasDataDir: 'C:\\x' }, { enabled: 'yes' }, {}]) {
      expect((await r.d.call(MoneyRoutes.moneySettings, { method: 'PUT', json: bad })).status, JSON.stringify(bad)).toBe(400)
    }
    const off = await r.d.call(MoneyRoutes.moneySettings, { method: 'PUT', json: { enabled: false } })
    expect(MoneyStatus.parse(await off.json())).toMatchObject({ enabled: false, state: 'off' })
    expect(r.d.daemon.store.kvGet(MONEY_SETTINGS_KV)).toEqual({ enabled: false })
    expect(r.m.finance()).toBeUndefined()
    expect(r.d.daemon.ctx.snapshots.build().mockSections).toContain('money')
    expect(r.spawn.calls[0]!.child.exited).toBe(true)
    // whenOn routes are gone again
    expect((await r.d.call(MoneyRoutes.moneyStatus)).status).toBe(404)
    await r.d.call(MoneyRoutes.moneySettings, { method: 'PUT', json: { enabled: true } })
    await r.m.settled()
    expect(r.spawn.calls).toHaveLength(2)
    await until(() => r.m.finance()?.source?.state === 'live')
  })

  it('container mode: switching on is refused and nothing is spawned', async () => {
    const r = await rig({ enabled: false, config: { containerMode: true, money: { defaultOn: false, containerRefused: true } } })
    const res = await r.d.call(MoneyRoutes.moneySettings, { method: 'PUT', json: { enabled: true } })
    expect(res.status).toBe(409)
    await r.m.start()
    expect(r.spawn.calls).toEqual([])
    expect(r.m.enabled()).toBe(false)
  })
})

describe('refusals and recovery', () => {
  it('Atlas source and Atlas.exe differ: failed with "rebuild Atlas", nothing spawned', async () => {
    const r = await rig({ dist: 'different' })
    await r.m.start()
    await r.m.settled()
    expect(r.spawn.calls).toEqual([])
    expect(r.d.daemon.ctx.snapshots.settings().money).toMatchObject({ state: 'failed', lastError: expect.stringMatching(/rebuild Atlas/) })
  })

  it('a test daemon without ATLAS_DATA_DIR runs Atlas on a throwaway folder in its own DATA_DIR, never the real one', async () => {
    const r = await rig({ opts: { atlasDataDir: undefined } })
    // atlasDataDir undefined in the spread keeps config's (none in tests)
    await startLive(r)
    const launch = r.spawn.calls[0]!.launch!
    expect(launch.dataDir).toBe(join(r.d.dataDir, 'atlas-data'))
    expect(launch).toMatchObject({ throwaway: true, mutex: false, env: { PYTHON_KEYRING_BACKEND: 'keyring.backends.fail.Keyring' } })
  })

  it('a test daemon pointed at the real Atlas folder is refused before any spawn', async () => {
    const r = await rig({ opts: { atlasDataDir: 'C:\\Users\\o\\AppData\\Roaming\\Atlas' }, config: { money: { defaultOn: true, containerRefused: false, realAtlasDataDir: 'C:\\Users\\o\\AppData\\Roaming\\Atlas' } } })
    await r.m.start()
    await r.m.settled()
    expect(r.spawn.calls).toEqual([])
    expect(r.d.daemon.ctx.snapshots.settings().money).toMatchObject({ state: 'failed', lastError: expect.stringMatching(/never opens your real Atlas data/) })
  })

  it('the Atlas session ends (401): the refresh fails, the numbers go stale, and the sidecar restarts with a new token', async () => {
    const r = await rig()
    await startLive(r)
    r.atlas.dropSessions()
    const res = await r.d.call(MoneyRoutes.moneyRefresh, { method: 'POST', json: {} })
    expect(await res.json()).toMatchObject({ accepted: false })
    await until(() => r.spawn.calls.length === 2 && r.m.finance()?.source?.state === 'live')
    expect(r.spawn.calls[1]!.launch!.token).not.toBe(r.spawn.calls[0]!.launch!.token)
  })

  it('a refresh that fails keeps the last numbers, marked stale with one readable line', async () => {
    const r = await rig()
    await startLive(r)
    r.atlas.override('/api/accounts', { status: 500, body: { detail: 'Traceback ... C:\\Users\\o\\secret\\path' } })
    await r.d.call(MoneyRoutes.moneyRefresh, { method: 'POST', json: {} })
    const f = r.m.finance()
    expect(f?.source).toMatchObject({ state: 'stale', error: 'Atlas answered 500 for /api/accounts' })
    expect(f?.accounts.length).toBe(6)
    expect(r.lines.join('\n')).not.toContain('secret\\path')
  })

  it('a sidecar left by a crashed daemon is ended at start (pid record + atlas_sidecar.py command line)', async () => {
    const killedByOrphans: number[] = []
    const r = await rig({ enabled: false, opts: { orphans: { isAlive: () => true, commandLine: async () => 'python.exe -I C:\\m\\atlas_sidecar.py' }, killer: { terminate: async () => undefined, forceKill: async (p: number) => void killedByOrphans.push(p), forceKillSync: () => undefined, reap: async () => [] } } })
    writePidRecord(r.d.dataDir, process.platform, { pids: [31337], port: 1, startedAt: 'x' })
    await r.m.start()
    expect(killedByOrphans).toEqual([31337])
    expect(r.spawn.calls).toEqual([])
  })

  it('daemon stop ends the sidecar; onProcessExit tree-kills it synchronously', async () => {
    const r = await rig()
    await startLive(r)
    r.m.onProcessExit()
    expect(r.syncKills).toEqual([r.spawn.calls[0]!.child.pid])
    await r.m.stop()
    expect(r.spawn.calls[0]!.child.stdinClosed).toBe(true)
    expect(r.d.daemon.ctx.snapshots.settings().money?.state).toBe('off')
  })
})
