import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDaemon } from '../src/app'
import { createProjectResolver } from '../src/hooks/projects'
import {
  SECRET_SERVICE,
  SecretStoreError,
  createDaemonSecretStore,
  createOsSecretStore,
  dataDirServiceSuffix,
  resolveSecretStoreOverrides,
  type SecretStore,
} from '../src/secrets/store'
import { FakeLane, createTestBudget, makeClock, makeDaemon, makeTmp, refuseFetch, testConfig, type TestDaemon } from './helpers'

/**
 * Secret-store isolation (MIRA_SECRET_SERVICE, MIRA_SECRETS=memory): a throwaway daemon must never construct a keyring
 * Entry for the owner's real service name, "Athena local assistant". Every test here injects a spy keyring; none loads
 * the real module or touches the real Credential Manager.
 */

const KEY = 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'

/** A keyring that records every Entry it is asked for (service and account) and keeps values in a map. */
function spyKeyring() {
  const entries: Array<{ service: string; account: string }> = []
  const data = new Map<string, string>()
  let loads = 0
  const load = () => {
    loads++
    return {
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
    }
  }
  return {
    load,
    entries,
    data,
    loads: () => loads,
    services: () => [...new Set(entries.map((e) => e.service))],
  }
}

/** Drive every operation the daemon uses, so any Entry the store would ever open is opened. */
function exercise(s: SecretStore): void {
  s.get('anthropic-api-key')
  s.set('anthropic-api-key', KEY)
  expect(s.get('anthropic-api-key')).toBe(KEY)
  s.set('google-refresh-token', 'r1')
  s.delete('google-refresh-token')
  s.delete('anthropic-api-key')
  expect(s.get('anthropic-api-key')).toBeUndefined()
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('secret-store isolation with a spy keyring', () => {
  it('without overrides uses the real service name (today\'s behaviour)', () => {
    const k = spyKeyring()
    const s = createOsSecretStore({ load: k.load, platform: 'win32', env: {} })
    expect(s.kind).toBe('credential-manager')
    exercise(s)
    expect(k.services()).toEqual([SECRET_SERVICE])
    expect(SECRET_SERVICE).toBe('Athena local assistant')
    expect(s.describe()).toBe('Windows Credential Manager (entry "Athena local assistant")')
    expect(resolveSecretStoreOverrides({})).toEqual({ mode: 'os', service: SECRET_SERVICE, isolated: false })
    // empty values are the same as unset
    expect(resolveSecretStoreOverrides({ MIRA_SECRETS: '', MIRA_SECRET_SERVICE: '  ' })).toEqual({ mode: 'os', service: SECRET_SERVICE, isolated: false })
  })

  it('MIRA_SECRET_SERVICE=<suffix> files every entry, the probe included, under "Athena local assistant (<suffix>)" and never the real name', () => {
    const k = spyKeyring()
    const s = createOsSecretStore({ load: k.load, platform: 'win32', env: { MIRA_SECRET_SERVICE: 'e2e-41521' } })
    expect(s.kind).toBe('credential-manager')
    exercise(s)
    expect(k.entries.length).toBeGreaterThan(3)
    expect(k.entries.some((e) => e.account === '__probe__')).toBe(true)
    expect(k.services()).toEqual(['Athena local assistant (e2e-41521)'])
    expect(k.entries.some((e) => e.service === SECRET_SERVICE)).toBe(false)
    expect(s.describe()).toContain('Athena local assistant (e2e-41521)')
    expect(resolveSecretStoreOverrides({ MIRA_SECRET_SERVICE: ' mira-builder-b ' })).toEqual({ mode: 'os', service: 'Athena local assistant (mira-builder-b)', isolated: true })
  })

  it('MIRA_SECRETS=memory never loads the keyring and never creates an Entry', () => {
    const k = spyKeyring()
    const s = createOsSecretStore({ load: k.load, platform: 'win32', env: { MIRA_SECRETS: 'memory' } })
    expect(s.kind).toBe('memory')
    exercise(s)
    expect(k.loads()).toBe(0)
    expect(k.entries).toEqual([])
    expect(s.describe()).toContain('MIRA_SECRETS=memory')
    // two stores do not share values
    const other = createOsSecretStore({ load: k.load, env: { MIRA_SECRETS: 'memory' } })
    s.set('anthropic-api-key', KEY)
    expect(other.get('anthropic-api-key')).toBeUndefined()
  })

  it('memory wins when both overrides are set', () => {
    const k = spyKeyring()
    const s = createOsSecretStore({ load: k.load, env: { MIRA_SECRETS: 'memory', MIRA_SECRET_SERVICE: 'x' } })
    expect(s.kind).toBe('memory')
    exercise(s)
    expect(k.loads()).toBe(0)
    expect(k.entries).toEqual([])
  })

  it('validates the suffix: short, safe characters only, and refuses before the keyring is touched', () => {
    const k = spyKeyring()
    const bidi = `abc${String.fromCodePoint(0x202e)}def`
    const zeroWidth = `ab${String.fromCodePoint(0x200b)}`
    const accented = `caf${String.fromCodePoint(0xe9)}`
    for (const bad of ['has space', '../x', 'a\\b', 'x)', '(x', 'x;y', '-lead', '.lead', '_lead', 'a'.repeat(33), 'x"y', bidi, zeroWidth, accented, 'a\nb']) {
      expect(() => createOsSecretStore({ load: k.load, env: { MIRA_SECRET_SERVICE: bad } }), JSON.stringify(bad)).toThrow(SecretStoreError)
      expect(() => resolveSecretStoreOverrides({ MIRA_SECRET_SERVICE: bad }), JSON.stringify(bad)).toThrow(/MIRA_SECRET_SERVICE must be 1 to 32/)
    }
    expect(k.loads()).toBe(0)
    expect(k.entries).toEqual([])
    for (const good of ['a', '7', 'mira-builder_1.x', 'a'.repeat(32), 'E2E-run-2026']) {
      expect(resolveSecretStoreOverrides({ MIRA_SECRET_SERVICE: good }).service, good).toBe(`${SECRET_SERVICE} (${good})`)
    }
  })

  it('refuses a MIRA_SECRETS value it does not know instead of falling back to the real entries', () => {
    const k = spyKeyring()
    for (const bad of ['memroy', 'file', 'os', 'MEMORY', '1']) {
      expect(() => createOsSecretStore({ load: k.load, env: { MIRA_SECRETS: bad } }), bad).toThrow(/MIRA_SECRETS accepts only "memory"/)
    }
    expect(k.loads()).toBe(0)
    expect(k.entries).toEqual([])
  })

  it('refuses MIRA_SECRETS=memory in container mode, with a clear error; a suffix is still allowed there', () => {
    const k = spyKeyring()
    for (const on of ['1', 'true', 'yes', 'on', ' TRUE ']) {
      expect(() => createOsSecretStore({ load: k.load, env: { MIRA_SECRETS: 'memory', MIRA_CONTAINER: on } }), on).toThrow(SecretStoreError)
      expect(() => createOsSecretStore({ load: k.load, env: { MIRA_SECRETS: 'memory', MIRA_CONTAINER: on } }), on).toThrow(/refused in container mode \(MIRA_CONTAINER=1\)/)
    }
    expect(k.loads()).toBe(0)
    for (const off of ['0', '', 'no', 'false']) {
      expect(createOsSecretStore({ load: k.load, env: { MIRA_SECRETS: 'memory', MIRA_CONTAINER: off } }).kind, off).toBe('memory')
    }
    const suffixed = createOsSecretStore({ load: k.load, env: { MIRA_SECRET_SERVICE: 'ci', MIRA_CONTAINER: '1' } })
    exercise(suffixed)
    expect(k.services()).toEqual(['Athena local assistant (ci)'])
  })

  it('a test that injects the keyring reads only the env it passes (a builder shell with an override set changes nothing there)', () => {
    vi.stubEnv('MIRA_SECRET_SERVICE', 'from-shell')
    vi.stubEnv('MIRA_SECRETS', '')
    const k = spyKeyring()
    exercise(createOsSecretStore({ load: k.load }))
    expect(k.services()).toEqual([SECRET_SERVICE])
  })

  it('never logs: building and using an isolated store writes nothing to stdout or stderr', () => {
    const written: string[] = []
    const out = vi.spyOn(process.stdout, 'write').mockImplementation((c: string | Uint8Array) => (written.push(String(c)), true))
    const err = vi.spyOn(process.stderr, 'write').mockImplementation((c: string | Uint8Array) => (written.push(String(c)), true))
    try {
      exercise(createOsSecretStore({ load: spyKeyring().load, env: { MIRA_SECRET_SERVICE: 'quiet' } }))
      exercise(createOsSecretStore({ load: spyKeyring().load, env: { MIRA_SECRETS: 'memory' } }))
    } finally {
      out.mockRestore()
      err.mockRestore()
    }
    expect(written.join('')).toBe('')
  })
})

describe('a non-default DATA_DIR isolates the secret store by default', () => {
  const WIN = { platform: 'win32' as const, homedir: 'C:\\Users\\ada', env: { APPDATA: 'C:\\Users\\ada\\AppData\\Roaming' } }
  const hex8 = (dir: string) => createHash('sha256').update(dir.toLowerCase(), 'utf8').digest('hex').slice(0, 8)

  it('the real install (default data folder) keeps the real service name exactly, case and trailing separator aside on Windows', () => {
    for (const dataDir of ['C:\\Users\\ada\\AppData\\Roaming\\ai-assistant', 'c:\\USERS\\ada\\appdata\\Roaming\\AI-Assistant\\', 'C:/Users/ada/AppData/Roaming/ai-assistant']) {
      const k = spyKeyring()
      const s = createDaemonSecretStore({ ...WIN, dataDir, containerMode: false, load: k.load })
      exercise(s)
      expect(k.services(), dataDir).toEqual([SECRET_SERVICE])
      expect(s.describe()).toBe('Windows Credential Manager (entry "Athena local assistant")')
    }
    // Linux: ~/.local/share of the account
    const k = spyKeyring()
    exercise(createDaemonSecretStore({ platform: 'linux', homedir: '/home/ada', env: {}, dataDir: '/home/ada/.local/share/ai-assistant', containerMode: false, load: k.load }))
    expect(k.services()).toEqual([SECRET_SERVICE])
  })

  it('a daemon that redirects APPDATA or XDG_DATA_HOME (not DATA_DIR) is isolated: the default folder comes from the account, not those variables', () => {
    const w = spyKeyring()
    const dirW = 'D:\\scratch\\fake-appdata\\ai-assistant'
    exercise(createDaemonSecretStore({ platform: 'win32', homedir: 'C:\\Users\\ada', env: { APPDATA: 'D:\\scratch\\fake-appdata' }, dataDir: dirW, containerMode: false, load: w.load }))
    expect(w.services()).toEqual([`Athena local assistant (data-${hex8(dirW)})`])
    const x = spyKeyring()
    exercise(createDaemonSecretStore({ platform: 'linux', homedir: '/home/ada', env: { XDG_DATA_HOME: '/srv/x' }, dataDir: '/srv/x/ai-assistant', containerMode: false, load: x.load }))
    expect(x.services()).toEqual([`Athena local assistant (data-${hex8('/srv/x/ai-assistant')})`])
    expect(x.services()).not.toContain(SECRET_SERVICE)
  })

  it('another DATA_DIR files every entry, the probe included, under "Athena local assistant (data-<8 hex>)" and never opens the real name', () => {
    const dataDir = 'D:\\scratch\\mira-e2e'
    const k = spyKeyring()
    const s = createDaemonSecretStore({ ...WIN, dataDir, containerMode: false, load: k.load })
    exercise(s)
    const expected = `Athena local assistant (data-${hex8(dataDir)})`
    expect(k.entries.some((e) => e.account === '__probe__')).toBe(true)
    expect(k.services()).toEqual([expected])
    expect(k.entries.some((e) => e.service === SECRET_SERVICE)).toBe(false)
    expect(s.describe()).toBe(`Windows Credential Manager (entry "${expected}")`)
    expect(expected).toMatch(/^Athena local assistant [(]data-[0-9a-f]{8}[)]$/)
    // stable per folder (case does not matter on Windows), different for another folder
    expect(dataDirServiceSuffix({ dataDir: 'd:\\SCRATCH\\mira-e2e\\', defaultDataDir: 'C:\\x', platform: 'win32' })).toBe(`data-${hex8(dataDir)}`)
    expect(dataDirServiceSuffix({ dataDir: 'D:\\scratch\\other', defaultDataDir: 'C:\\x', platform: 'win32' })).not.toBe(`data-${hex8(dataDir)}`)
    // a sibling of the default folder, and a case-different path on Linux, are other folders
    const l = spyKeyring()
    exercise(createDaemonSecretStore({ platform: 'linux', homedir: '/home/ada', env: {}, dataDir: '/home/ada/.local/share/AI-assistant', containerMode: false, load: l.load }))
    expect(l.services()).toEqual([`Athena local assistant (data-${hex8('/home/ada/.local/share/AI-assistant')})`])
    expect(dataDirServiceSuffix({ dataDir: 'C:\\Users\\ada\\AppData\\Roaming\\ai-assistant2', defaultDataDir: 'C:\\Users\\ada\\AppData\\Roaming\\ai-assistant', platform: 'win32' })).toMatch(/^data-/)
    expect(resolveSecretStoreOverrides({}, SECRET_SERVICE, { dataDir, defaultDataDir: 'C:\\a', platform: 'win32' }).isolated).toBe(true)
  })

  it('the explicit variables still win over the data-folder name', () => {
    const dataDir = 'D:\\scratch\\mira-e2e'
    const k = spyKeyring()
    exercise(createDaemonSecretStore({ ...WIN, env: { ...WIN.env, MIRA_SECRET_SERVICE: 'mine' }, dataDir, containerMode: false, load: k.load }))
    expect(k.services()).toEqual(['Athena local assistant (mine)'])
    const m = spyKeyring()
    const mem = createDaemonSecretStore({ ...WIN, env: { ...WIN.env, MIRA_SECRETS: 'memory' }, dataDir, containerMode: false, load: m.load })
    exercise(mem)
    expect(mem.kind).toBe('memory')
    expect(m.loads()).toBe(0)
    expect(() => createDaemonSecretStore({ ...WIN, env: { MIRA_SECRETS: 'nope' }, dataDir, containerMode: false, load: m.load })).toThrow(SecretStoreError)
  })

  it('container mode is unchanged: its own DATA_DIR keeps the real service name', () => {
    const k = spyKeyring()
    exercise(createDaemonSecretStore({ platform: 'linux', homedir: '/root', env: { MIRA_CONTAINER: '1', DATA_DIR: '/data' }, dataDir: '/data', containerMode: true, load: k.load }))
    const e = spyKeyring()
    exercise(createDaemonSecretStore({ platform: 'linux', homedir: '/root', env: { MIRA_CONTAINER: '1' }, dataDir: '/data', containerMode: false, load: e.load }))
    const c = spyKeyring()
    exercise(createDaemonSecretStore({ platform: 'linux', homedir: '/root', env: {}, dataDir: '/data', containerMode: true, load: c.load }))
    expect([...k.services(), ...e.services(), ...c.services()]).toEqual([SECRET_SERVICE, SECRET_SERVICE, SECRET_SERVICE])
  })

  it('the DATA_DIR in the environment does not change what the default folder is', () => {
    // createDaemonSecretStore works out the default with DATA_DIR unset: a DATA_DIR in env must not make itself the "default"
    const k = spyKeyring()
    exercise(createDaemonSecretStore({ ...WIN, env: { ...WIN.env, DATA_DIR: 'D:\\scratch\\d1' }, dataDir: 'D:\\scratch\\d1', containerMode: false, load: k.load }))
    expect(k.services()).toEqual([`Athena local assistant (data-${hex8('D:\\scratch\\d1')})`])
  })
})

describe('secret-store isolation through the daemon', () => {
  let td: TestDaemon | undefined
  afterEach(async () => {
    await td?.cleanup()
    td = undefined
  })

  it('a daemon whose store has MIRA_SECRET_SERVICE saves and removes the API key through the real routes, never under the real name', async () => {
    const k = spyKeyring()
    const secrets = createOsSecretStore({ load: k.load, platform: 'win32', env: { MIRA_SECRET_SERVICE: 'e2e-route' } })
    td = await makeDaemon({ secrets })
    expect((await td.call('/api/settings/claude-key', { method: 'PUT', json: { key: KEY } })).status).toBe(200)
    expect(k.data.get('Athena local assistant (e2e-route)/anthropic-api-key')).toBe(KEY)
    const snap = (await (await td.call('/api/snapshot')).json()) as { settings: { claude: { apiKey: { store: string; source: string } } } }
    expect(snap.settings.claude.apiKey).toMatchObject({ source: 'credential-store', store: expect.stringContaining('(e2e-route)') })
    expect((await td.call('/api/settings/claude-key', { method: 'DELETE' })).status).toBe(204)
    expect(k.data.size).toBe(0)
    expect(k.services()).toEqual(['Athena local assistant (e2e-route)'])
  })

  it('the daemon\'s default store (no store passed) honours MIRA_SECRETS=memory from the process environment', async () => {
    // Both are set so that even a broken memory switch would only ever open a suffixed entry, never the real one.
    vi.stubEnv('MIRA_SECRET_SERVICE', 'wave0-daemon-default')
    vi.stubEnv('MIRA_SECRETS', 'memory')
    vi.stubEnv('MIRA_CONTAINER', '')
    const tmp = makeTmp('secrets-isolation-')
    const clock = makeClock()
    let lane!: FakeLane
    const daemon = createDaemon({
      config: testConfig(tmp.dir),
      budget: createTestBudget(),
      clock: clock.fn,
      lane: (ctx) => (lane = new FakeLane(ctx)),
      resolver: createProjectResolver({ existsSync: () => false, readFileSync: () => '', isDirectory: () => false }),
      world: { fetch: refuseFetch },
      accounts: { fetch: async (url) => { throw new Error(`network disabled in tests (${url})`) } },
      connectorsProbe: async () => { throw new Error('connector discovery disabled in tests') },
    })
    try {
      await lane.start()
      expect(daemon.claude.apiKeyInfo()).toMatchObject({ store: 'In memory (MIRA_SECRETS=memory): forgotten when the daemon stops', canStore: true, set: false })
      daemon.claude.saveApiKey(KEY)
      expect(daemon.claude.apiKey()).toBe(KEY)
    } finally {
      await daemon.stop()
      tmp.cleanup()
    }
  })
})
