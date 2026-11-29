import { afterEach, describe, expect, it, vi } from 'vitest'
import { Snapshot } from '@ai-assistant/shared'
import type { DiscoveredConnector } from '@ai-assistant/agent-core'
import { loadConfig } from '../src/config'
import { IBKR } from '../src/connectors/policies'
import { createMemorySecretStore, createOsSecretStore, createUnavailableSecretStore, isPlausibleApiKey } from '../src/secrets/store'
import { json, makeDaemon, type TestDaemon } from './helpers'

const IBKR_FOUND: DiscoveredConnector = {
  name: 'claude.ai Interactive Brokers (IBKR)',
  status: 'connected',
  url: 'https://api.ibkr.com/v1/api/mcp',
  id: 'mcpsrv_01TestIbkrConnector0001',
  tools: [...IBKR.tools.map((t) => t.name), 'brand_new_tool'],
}
const GMAIL_FOUND: DiscoveredConnector = { name: 'claude.ai Gmail', status: 'connected', url: 'https://gmailmcp.googleapis.com/mcp/v1', id: 'mcpsrv_01TestGmailConnector001', tools: ['send_message'] }
const KEY = 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'

let td: TestDaemon | undefined
afterEach(async () => {
  await td?.cleanup()
  td = undefined
})

async function snap(t: TestDaemon) {
  return Snapshot.parse(await (await t.call('/api/snapshot')).json())
}
const setMode = (t: TestDaemon, mode: 'api-key' | 'local-login') => t.call('/api/settings/claude-mode', { method: 'PUT', json: { mode } })

describe('claude.ai connectors', () => {
  it('nothing is on by default, and the lane gets no connector', async () => {
    td = await makeDaemon({ connectorsProbe: async () => [IBKR_FOUND] })
    const s = await snap(td)
    expect(s.settings.connectors?.items).toEqual([expect.objectContaining({ key: 'ibkr', state: 'not_found', enabled: false })])
    expect(td.daemon.connectors.externalServers()).toEqual([])
  })

  it('discovery needs the subscription login', async () => {
    let probed = 0
    td = await makeDaemon({ connectorsProbe: async () => (probed++, [IBKR_FOUND]) })
    await setMode(td, 'api-key')
    const res = await td.call('/api/connectors/discover', { method: 'POST', json: {} })
    expect(res.status).toBe(409)
    expect((await json(res)).error).toBe('needs_subscription')
    expect(probed).toBe(0)
  })

  it('discover, switch IBKR on: the lane gets it with the policy, unknown tools locked, and the conversation renews', async () => {
    td = await makeDaemon({ connectorsProbe: async () => [IBKR_FOUND, GMAIL_FOUND] })
    await setMode(td, 'local-login')
    const found = await json<{ items: Array<{ key: string; state: string; tools: Record<string, number>; note?: string }>; others: string[] }>(await td.call('/api/connectors/discover', { method: 'POST', json: {} }))
    expect(found.items[0]).toMatchObject({ key: 'ibkr', state: 'available', tools: { read: 36, approval: 10, locked: 3, unknown: 1 } })
    expect(found.items[0]!.note).toContain('1 tool this app does not know yet')
    expect(found.others).toEqual(['Gmail'])
    // Gmail has no policy: it can never be switched on here.
    expect((await td.call('/api/connectors/gmail', { method: 'PUT', json: { on: true } })).status).toBe(404)

    const fresh = td.lane.freshStarts
    const on = await td.call('/api/connectors/ibkr', { method: 'PUT', json: { on: true } })
    expect(on.status).toBe(200)
    expect(td.lane.freshStarts).toBe(fresh + 1)
    const servers = td.daemon.connectors.externalServers()
    expect(servers).toHaveLength(1)
    expect(servers[0]).toMatchObject({ key: 'ibkr', config: { type: 'claudeai-proxy', url: IBKR_FOUND.url, id: IBKR_FOUND.id } })
    const tools = Object.fromEntries(servers[0]!.tools.map((t) => [t.name, t]))
    expect(tools.get_price_snapshot).toMatchObject({ tier: 'T0', readOnly: true })
    expect(tools.create_alert).toMatchObject({ tier: 'T3' })
    expect(tools.create_order_instruction).toMatchObject({ locked: true })
    expect(tools.delete_order_instruction).toMatchObject({ locked: true })
    expect(tools.brand_new_tool).toMatchObject({ locked: true })
    const s = await snap(td)
    expect(s.settings.connectors?.items[0]).toMatchObject({ state: 'enabled', enabled: true })
    expect(s.settings.audit.map((a) => a.action)).toContain('Switched on the Interactive Brokers (IBKR) connector for chat')

    // Switching the connection to an API key drops every connector (they authenticate through the claude.ai login).
    await setMode(td, 'api-key')
    expect(td.daemon.connectors.externalServers()).toEqual([])
  })

  it('refuses to switch on a connector that is missing or not signed in, and switching off renews the conversation', async () => {
    let found: DiscoveredConnector[] = []
    td = await makeDaemon({ connectorsProbe: async () => found })
    await setMode(td, 'local-login')
    await td.call('/api/connectors/discover', { method: 'POST', json: {} })
    expect((await td.call('/api/connectors/ibkr', { method: 'PUT', json: { on: true } })).status).toBe(409)
    found = [{ ...IBKR_FOUND, status: 'needs-auth', tools: [] }]
    await td.call('/api/connectors/discover', { method: 'POST', json: {} })
    const res = await td.call('/api/connectors/ibkr', { method: 'PUT', json: { on: true } })
    expect(res.status).toBe(409)
    expect((await json(res)).error).toBe('not_connected')

    found = [IBKR_FOUND]
    await td.call('/api/connectors/discover', { method: 'POST', json: {} })
    await td.call('/api/connectors/ibkr', { method: 'PUT', json: { on: true } })
    const fresh = td.lane.freshStarts
    await td.call('/api/connectors/ibkr', { method: 'PUT', json: { on: false } })
    expect(td.lane.freshStarts).toBe(fresh + 1)
    expect(td.daemon.connectors.externalServers()).toEqual([])
  })

  it('a connector found later with a different id is used with the new id only after a new discovery', async () => {
    let found: DiscoveredConnector[] = [IBKR_FOUND]
    td = await makeDaemon({ connectorsProbe: async () => found })
    await setMode(td, 'local-login')
    await td.call('/api/connectors/discover', { method: 'POST', json: {} })
    await td.call('/api/connectors/ibkr', { method: 'PUT', json: { on: true } })
    found = [{ ...IBKR_FOUND, id: 'mcpsrv_01AAAAAAAAAAAAAAAAAAAAAA' }]
    expect(td.daemon.connectors.externalServers()[0]!.config.id).toBe(IBKR_FOUND.id)
    await td.call('/api/connectors/discover', { method: 'POST', json: {} })
    expect(td.daemon.connectors.externalServers()[0]!.config.id).toBe('mcpsrv_01AAAAAAAAAAAAAAAAAAAAAA')
  })

  it('a failed discovery says why and keeps what was found before', async () => {
    let fail = false
    td = await makeDaemon({
      connectorsProbe: async () => {
        if (fail) throw new Error('claude.exe not found')
        return [IBKR_FOUND]
      },
    })
    await setMode(td, 'local-login')
    await td.call('/api/connectors/discover', { method: 'POST', json: {} })
    fail = true
    const res = await td.call('/api/connectors/discover', { method: 'POST', json: {} })
    expect(res.status).toBe(502)
    const s = await snap(td)
    expect(s.settings.connectors?.error).toContain('claude.exe not found')
    expect(s.settings.connectors?.items[0]?.state).toBe('available')
  })

  it('the connector routes need the session cookie and the own Origin', async () => {
    td = await makeDaemon({ connectorsProbe: async () => [IBKR_FOUND] })
    expect((await td.call('/api/connectors/discover', { method: 'POST', json: {}, cookie: false })).status).toBe(401)
    expect((await td.call('/api/connectors/ibkr', { method: 'PUT', json: { on: true }, origin: 'http://evil.example' })).status).toBe(403)
  })
})

describe('the IBKR policy', () => {
  it('lists all 49 tools once: 36 reads, 10 changes behind a card, 3 locked (orders and feedback)', () => {
    const names = IBKR.tools.map((t) => t.name)
    expect(new Set(names).size).toBe(names.length)
    expect(names).toHaveLength(49)
    expect(IBKR.tools.filter((t) => t.tier === 'T0' && t.readOnly && !t.locked)).toHaveLength(36)
    expect(IBKR.tools.filter((t) => t.tier === 'T3' && !t.locked)).toHaveLength(10)
    expect(IBKR.tools.filter((t) => t.locked).map((t) => t.name).sort()).toEqual(['create_order_instruction', 'delete_order_instruction', 'provide_customer_feedback'])
    // Nothing that can trade or write runs without a card.
    for (const t of IBKR.tools) if (!t.readOnly) expect(t.locked === true || t.tier === 'T3').toBe(true)
  })
})

describe('Claude settings: backend and API key', () => {
  it('switches between the stand-in and real Claude, renews the conversation, and is audited', async () => {
    td = await makeDaemon()
    expect((await snap(td)).settings.claude.backend).toBe('fake')
    const fresh = td.lane.freshStarts
    const res = await td.call('/api/settings/claude-backend', { method: 'PUT', json: { backend: 'sdk' } })
    expect(res.status).toBe(200)
    expect(td.daemon.claude.backend()).toBe('sdk')
    expect(td.lane.freshStarts).toBe(fresh + 1)
    const s = await snap(td)
    expect(s.settings.claude).toMatchObject({ backend: 'sdk', backendLocked: false })
    expect(s.settings.audit.map((a) => a.action)).toContain('Switched her to real Claude')
  })

  it('refuses a backend change when CLAUDE_BACKEND is set in the environment', async () => {
    td = await makeDaemon({ config: { backendFromEnv: true, backend: 'fake' } })
    const res = await td.call('/api/settings/claude-backend', { method: 'PUT', json: { backend: 'sdk' } })
    expect(res.status).toBe(409)
    expect(td.daemon.claude.backend()).toBe('fake')
    expect((await snap(td)).settings.claude.backendLocked).toBe(true)
  })

  it('stores the key write-only: never in a response, the snapshot, the audit log or a log line', async () => {
    const secrets = createMemorySecretStore()
    td = await makeDaemon({ secrets, config: { logLevel: 'warn' } })
    expect((await td.call('/api/settings/claude-key', { method: 'PUT', json: { key: 'not-a-key' } })).status).toBe(400)
    const res = await td.call('/api/settings/claude-key', { method: 'PUT', json: { key: `  ${KEY}  ` } })
    expect(res.status).toBe(200)
    expect(await res.text()).not.toContain(KEY)
    expect(secrets.get('anthropic-api-key')).toBe(KEY)
    const raw = await (await td.call('/api/snapshot')).text()
    expect(raw).not.toContain(KEY)
    const s = Snapshot.parse(JSON.parse(raw))
    expect(s.settings.claude.apiKey).toMatchObject({ set: true, source: 'credential-store' })
    expect(td.daemon.store.listAudit(50).some((a) => JSON.stringify(a).includes(KEY))).toBe(false)
    // A log line never shows it (the daemon's logger masks the stored key as well as credential shapes).
    const written: string[] = []
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => (written.push(String(chunk)), true))
    try {
      td.daemon.ctx.log.warn(`oops ${KEY}`, { key: KEY })
    } finally {
      spy.mockRestore()
    }
    expect(written.join('')).not.toContain(KEY)
    // The lane reads it when a session opens.
    expect(td.daemon.claude.apiKey()).toBe(KEY)

    expect((await td.call('/api/settings/claude-key', { method: 'DELETE' })).status).toBe(204)
    expect(secrets.get('anthropic-api-key')).toBeUndefined()
    expect((await snap(td)).settings.claude.apiKey).toMatchObject({ set: false, source: 'none' })
  })

  it('the environment key wins and Settings says so', async () => {
    td = await makeDaemon({ config: { apiKey: KEY } })
    expect((await snap(td)).settings.claude.apiKey).toMatchObject({ set: true, source: 'environment' })
  })

  it('a machine without a credential store refuses to save, with a reason, and never writes a file', async () => {
    td = await makeDaemon({ secrets: createUnavailableSecretStore('no keyring daemon') })
    const res = await td.call('/api/settings/claude-key', { method: 'PUT', json: { key: KEY } })
    expect(res.status).toBe(503)
    expect((await json(res)).message).toContain('no keyring daemon')
    expect((await snap(td)).settings.claude.apiKey).toMatchObject({ set: false, canStore: false })
  })

  it('a new key in API-key mode renews the conversation; in subscription mode it does not', async () => {
    td = await makeDaemon()
    await setMode(td, 'local-login')
    let fresh = td.lane.freshStarts
    await td.call('/api/settings/claude-key', { method: 'PUT', json: { key: KEY } })
    expect(td.lane.freshStarts).toBe(fresh)
    await setMode(td, 'api-key')
    fresh = td.lane.freshStarts
    await td.call('/api/settings/claude-key', { method: 'PUT', json: { key: KEY } })
    expect(td.lane.freshStarts).toBe(fresh + 1)
  })

  it('changing the connection mode renews the conversation (it used to need a restart)', async () => {
    td = await makeDaemon()
    await setMode(td, 'local-login')
    const fresh = td.lane.freshStarts
    await setMode(td, 'api-key')
    expect(td.lane.freshStarts).toBe(fresh + 1)
    await setMode(td, 'api-key')
    expect(td.lane.freshStarts).toBe(fresh + 1)
  })
})

describe('config: the claude program and the default connection', () => {
  const ctx = (exists: (p: string) => boolean) => ({ platform: 'win32' as const, homedir: 'C:\\Users\\me', exists, moduleDir: 'C:\\x\\apps\\daemon\\src' })

  it('finds claude.exe in ~/.local/bin and then defaults to the subscription login', () => {
    const c = loadConfig({}, ctx((p) => p === 'C:\\Users\\me\\.local\\bin\\claude.exe'))
    expect(c).toMatchObject({ claudeExecutable: 'C:\\Users\\me\\.local\\bin\\claude.exe', claudeExecutableSource: 'detected', authMode: 'local-login', backendFromEnv: false, backend: 'fake' })
  })

  it('without it the default stays an API key; the environment always wins', () => {
    expect(loadConfig({}, ctx(() => false))).toMatchObject({ authMode: 'api-key', backendFromEnv: false })
    expect(loadConfig({}, ctx(() => false)).claudeExecutable).toBeUndefined()
    const env = loadConfig({ CLAUDE_EXECUTABLE: 'D:\\tools\\claude.exe', CLAUDE_AUTH_MODE: 'api-key', CLAUDE_BACKEND: 'sdk' }, ctx(() => true))
    expect(env).toMatchObject({ claudeExecutable: 'D:\\tools\\claude.exe', claudeExecutableSource: 'env', authMode: 'api-key', backend: 'sdk', backendFromEnv: true })
  })
})

describe('the OS secret store', () => {
  function fakeKeyring(fail?: 'load' | 'probe' | 'set') {
    const data = new Map<string, string>()
    return {
      data,
      load: () => {
        if (fail === 'load') throw new Error('no native module')
        return {
          Entry: class {
            constructor(
              private s: string,
              private a: string,
            ) {}
            getPassword() {
              if (fail === 'probe') throw new Error('no secret service')
              return data.get(`${this.s}/${this.a}`) ?? null
            }
            setPassword(v: string) {
              if (fail === 'set') throw new Error('access denied')
              data.set(`${this.s}/${this.a}`, v)
            }
            deletePassword() {
              return data.delete(`${this.s}/${this.a}`)
            }
          },
        }
      },
    }
  }

  it('keeps the key in the credential store under the app service, with a cache', () => {
    const k = fakeKeyring()
    const s = createOsSecretStore({ load: k.load, platform: 'win32', service: 'svc' })
    expect(s.kind).toBe('credential-manager')
    expect(s.describe()).toContain('Windows Credential Manager')
    expect(s.get('anthropic-api-key')).toBeUndefined()
    s.set('anthropic-api-key', KEY)
    expect(k.data.get('svc/anthropic-api-key')).toBe(KEY)
    expect(s.get('anthropic-api-key')).toBe(KEY)
    s.delete('anthropic-api-key')
    expect(k.data.has('svc/anthropic-api-key')).toBe(false)
    expect(s.get('anthropic-api-key')).toBeUndefined()
  })

  it('is unavailable (never a file) when the module or the store cannot be opened, and reports a refused write', () => {
    expect(createOsSecretStore({ load: fakeKeyring('load').load }).kind).toBe('unavailable')
    const probe = createOsSecretStore({ load: fakeKeyring('probe').load })
    expect(probe.kind).toBe('unavailable')
    expect(() => probe.set('anthropic-api-key', KEY)).toThrow(/cannot be stored/)
    const refusing = createOsSecretStore({ load: fakeKeyring('set').load })
    expect(() => refusing.set('anthropic-api-key', KEY)).toThrow(/refused to store it: access denied/)
  })

  it('accepts only plausible keys', () => {
    expect(isPlausibleApiKey(KEY)).toBe(true)
    for (const bad of ['', 'sk-ant-short', 'sk-live-ABCDEFGHIJKLMNOPQRSTUVWXYZ', `sk-ant-${'a'.repeat(30)} x`, 'sk-ant-<script>alert(1)</script>xxxxxxxx']) expect(isPlausibleApiKey(bad), bad).toBe(false)
  })
})
