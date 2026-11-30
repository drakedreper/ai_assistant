import { afterEach, describe, expect, it } from 'vitest'
import { createMoneyFeature } from '../src/money/feature'
import { makeDaemon, payloads } from './helpers'
import { fakeSpawner, makeAtlasHome, recordingKiller, startFakeAtlas } from './money.fakes'

/**
 * Integrator wiring (Wave 1, batch 2): app.ts adds the money feature's secretLiterals() (the Atlas launch token and session
 * cookie) to the daemon's exact-secret literals. The real path that reads those literals and can be observed in a test is
 * the hook projection (it masks every hook payload against them before anything is stored): a Claude Code hook that
 * echoes the launch token or the session cookie must leave neither in the database.
 */

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

const SID = 'sess-money-0001'

describe('the daemon logger literals at start', () => {
  it('a daemon that builds its own secret store logs its first line without touching money before it exists', async () => {
    // The first log line (the secret store's name) is written before the features are built; `literals` reads `money`
    // then, so it must be declared before that line (a later `let` threw a ReferenceError at start).
    const saved = process.env.MIRA_SECRETS
    process.env.MIRA_SECRETS = 'memory'
    try {
      const d = await makeDaemon({ secrets: null, config: { logLevel: 'info' } })
      cleanups.push(() => d.cleanup())
      expect(d.daemon.features.money.enabled()).toBe(false)
    } finally {
      if (saved === undefined) delete process.env.MIRA_SECRETS
      else process.env.MIRA_SECRETS = saved
    }
  })
})

describe('the Atlas launch token and session cookie are daemon literals', () => {
  it('a hook payload that echoes them is stored masked', async () => {
    const atlas = await startFakeAtlas()
    cleanups.push(() => atlas.close())
    const home = makeAtlasHome()
    cleanups.push(home.cleanup)
    const spawn = fakeSpawner(atlas)
    const d = await makeDaemon({
      featureFactories: {
        money: (deps, opts) =>
          createMoneyFeature(deps, { ...opts, enabled: true, atlasBaseUrl: atlas.url, spawner: spawn.spawner, atlasHome: home.home, atlasDataDir: home.dataDir, daemonIsDefault: false, killer: recordingKiller().killer, orphans: { isAlive: () => false }, timings: { pollMs: 10, readyTimeoutMs: 2000, stopGraceMs: 200 } }),
      },
    })
    cleanups.push(() => d.cleanup())
    const m = d.daemon.features.money
    await m.start()
    await m.settled()
    for (let i = 0; i < 300 && m.finance()?.source?.state !== 'live'; i++) await new Promise((r) => setTimeout(r, 10))
    expect(m.finance()?.source?.state).toBe('live')
    const token = spawn.calls[0]!.launch!.token
    const cookie = atlas.issuedCookies[0]!
    expect(m.secretLiterals()).toEqual(expect.arrayContaining([token, cookie]))

    // Each secret alone, between plain words, so a credential SHAPE rule cannot be what masks it.
    await d.hookAndDrain('UserPromptSubmit', payloads.base(SID, 'UserPromptSubmit', { prompt: `launch ${token} done` }))
    await d.hookAndDrain('UserPromptSubmit', payloads.base(SID, 'UserPromptSubmit', { prompt: `cookie ${cookie} done` }))
    const stored = JSON.stringify(d.daemon.store.listAgentEvents(10)) + JSON.stringify(d.daemon.store.listEvents(SID, 10))
    expect(stored).toContain('launch') // the prompts were stored (non-vacuity)
    expect(stored).not.toContain(token)
    expect(stored).not.toContain(cookie)
  })
})
