import { createHash } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { createDaemon } from '../src/app'
import { createProjectResolver } from '../src/hooks/projects'
import type { Logger } from '../src/log'
import { SECRET_SERVICE } from '../src/secrets/store'
import { FakeLane, createTestBudget, makeClock, makeTmp, refuseFetch, testConfig } from './helpers'

/**
 * The daemon's own secret store (no store injected) with a non-default DATA_DIR: app.ts must hand its data folder to the
 * store, so a throwaway daemon started by hand never opens the owner's real "Athena local assistant" entries. The keyring is
 * a spy (vi.mock below wraps both store constructors so that NO path here can load the real @napi-rs/keyring module).
 */

const spy = vi.hoisted(() => {
  const entries: Array<{ service: string; account: string }> = []
  const data = new Map<string, string>()
  const load = () => ({
    Entry: class {
      constructor(
        private s: string,
        private a: string,
      ) {
        entries.push({ service: s, account: a })
      }
      getPassword() {
        return data.get(`${this.s}/${this.a}`) ?? null
      }
      setPassword(v: string) {
        data.set(`${this.s}/${this.a}`, v)
      }
      deletePassword() {
        return data.delete(`${this.s}/${this.a}`)
      }
    },
  })
  return { entries, data, load }
})

vi.mock('../src/secrets/store', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/secrets/store')>()
  return {
    ...real,
    createDaemonSecretStore: (o: Parameters<typeof real.createDaemonSecretStore>[0]) => real.createDaemonSecretStore({ ...o, load: spy.load }),
    createOsSecretStore: (o: Parameters<typeof real.createOsSecretStore>[0] = {}) => real.createOsSecretStore({ ...o, load: o.load ?? spy.load }),
  }
})

afterEach(() => {
  vi.unstubAllEnvs()
})

it('a daemon with its own DATA_DIR and no override files its secrets under "(data-<8 hex>)", never the real name, and logs the service once', async () => {
  vi.stubEnv('MIRA_SECRETS', '')
  vi.stubEnv('MIRA_SECRET_SERVICE', '')
  vi.stubEnv('MIRA_CONTAINER', '')
  const tmp = makeTmp('secrets-datadir-')
  const config = testConfig(tmp.dir)
  const expected = `${SECRET_SERVICE} (data-${createHash('sha256').update(config.dataDir.toLowerCase(), 'utf8').digest('hex').slice(0, 8)})`
  const lines: Array<{ msg: string; meta?: Record<string, unknown> }> = []
  const log: Logger = {
    debug: () => undefined,
    info: (msg, meta) => void lines.push({ msg, ...(meta ? { meta } : {}) }),
    warn: () => undefined,
    error: () => undefined,
  }
  let lane!: FakeLane
  const daemon = createDaemon({
    config,
    log,
    budget: createTestBudget(),
    clock: makeClock().fn,
    lane: (ctx) => (lane = new FakeLane(ctx)),
    resolver: createProjectResolver({ existsSync: () => false, readFileSync: () => '', isDirectory: () => false }),
    world: { fetch: refuseFetch },
    accounts: { fetch: async (url) => { throw new Error(`network disabled in tests (${url})`) } },
    connectorsProbe: async () => { throw new Error('connector discovery disabled in tests') },
  })
  try {
    await lane.start()
    daemon.claude.saveApiKey('sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789')
    expect(spy.data.get(`${expected}/anthropic-api-key`)).toBeDefined()
    expect(spy.entries.length).toBeGreaterThan(0)
    expect([...new Set(spy.entries.map((e) => e.service))]).toEqual([expected])
    expect(spy.entries.some((e) => e.service === SECRET_SERVICE)).toBe(false)
    const named = lines.filter((l) => l.msg === 'secret store')
    expect(named).toHaveLength(1)
    expect(String(named[0]!.meta?.store)).toContain(expected)
    expect(JSON.stringify(lines)).not.toContain('sk-ant-')
  } finally {
    await daemon.stop()
    tmp.cleanup()
  }
})
