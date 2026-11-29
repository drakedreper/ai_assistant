/**
 * With a real Gmail or Outlook.com account connected, the assistant's sample mail, calendar and contacts tools must not
 * answer with sample people and threads as if they were the user's (plan phase 6 wires the real ones). Through the real
 * Secretary lane, the fake backend and real SQLite, wired the way main.ts wires it.
 */
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createBudgetGuard, createFakeBackend, createMockToolBindings, createSecretaryLane, type SecretaryLaneImpl } from '@ai-assistant/agent-core'
import { Snapshot } from '@ai-assistant/shared'
import { guardSampleAccountTools, NOT_WIRED_YET } from '../src/accounts/toolGuard'
import { createDaemon } from '../src/app'
import { createProjectResolver } from '../src/hooks/projects'
import { createMemorySecretStore } from '../src/secrets/store'
import { makeTmp, testConfig } from './helpers'

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

const refuse = async (): Promise<Response> => {
  throw new Error('no network in tests')
}

async function rig() {
  const tmp = makeTmp('accounts-tools-')
  cleanups.push(tmp.cleanup)
  const secrets = createMemorySecretStore()
  let lane!: SecretaryLaneImpl
  const daemon = createDaemon({
    secrets,
    config: testConfig(tmp.dir, { dbFile: join(tmp.dir, 'app.db'), port: 7421 }),
    budget: createBudgetGuard({ lanes: [{ lane: 'secretary', dailyBudgetUsd: 4 }, { lane: 'reader', dailyBudgetUsd: 1 }, { lane: 'voice', dailyBudgetUsd: 1 }], globalDailyCapUsd: 10 }),
    accounts: { fetch: refuse },
    lane: (ctx, { accountsLive }) => (lane = createSecretaryLane({ ...ctx, backend: createFakeBackend({ latencyMs: 0 }), tools: guardSampleAccountTools(createMockToolBindings(), accountsLive) })),
    resolver: createProjectResolver({ existsSync: () => false, readFileSync: () => '', isDirectory: () => false }),
  })
  cleanups.push(() => daemon.stop())
  await lane.start()
  const code = daemon.security.issueExchangeCode().code
  const ex = await daemon.app.request('/api/auth/exchange', {
    method: 'POST',
    headers: { Host: '127.0.0.1:7421', Origin: 'http://127.0.0.1:7421', 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  })
  const cookie = (ex.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
  const ask = async (text: string) => {
    const res = await daemon.app.request('/api/chat', {
      method: 'POST',
      headers: { Host: '127.0.0.1:7421', Origin: 'http://127.0.0.1:7421', Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    })
    expect(res.status).toBe(202)
    await lane.whenIdle()
    const snap = Snapshot.parse(await (await daemon.app.request('/api/snapshot', { headers: { Host: '127.0.0.1:7421', Cookie: cookie } })).json())
    const reply = snap.chat.at(-1)!
    return { reply, text: reply.parts.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join(' ') }
  }
  return { daemon, secrets, ask }
}

describe('sample mail, calendar and contacts tools once a real account is connected', () => {
  it('unit: they step aside only while an account is connected; other tools are untouched', async () => {
    let live = false
    const tools = guardSampleAccountTools(createMockToolBindings(), () => live)
    const by = (name: string) => tools.find((t) => t.spec.name === name)!
    expect((await by('mail_search').handler({ query: 'Priya', limit: 3 })).text).toMatch(/Priya/)
    live = true
    for (const name of ['mail_search', 'mail_draft_reply', 'calendar_agenda', 'calendar_propose_event', 'contacts_find']) {
      const r = await by(name).handler({ query: 'Priya', limit: 3, threadId: 'x', body: 'y', from: '2026-11-29', to: '2026-11-29', title: 't', start: 's', end: 'e' })
      expect(r, name).toEqual({ text: NOT_WIRED_YET, isError: true })
    }
    // Specs are unchanged (lanes, tiers, locks), and tools of other servers still run.
    expect(tools.map((t) => t.spec)).toEqual(createMockToolBindings().map((t) => t.spec))
    expect((await by('finance_summary').handler({})).isError).toBeFalsy()
    live = false
    expect((await by('mail_search').handler({ query: 'Priya', limit: 3 })).text).toMatch(/Priya/)
  })

  it('through the lane: sample mail before any account, the honest notice once Gmail is connected, samples again after sign-out', async () => {
    const r = await rig()
    const before = await r.ask('anything new in my inbox?')
    expect(before.reply.parts.some((p) => p.type === 'tool' && p.tool === 'mail_search' && p.status === 'done')).toBe(true)
    expect(before.text).not.toContain('Not available yet')

    // A stored refresh token is what "connected" means (OAuthManager.connected).
    r.secrets.set('google-refresh-token', 'test-refresh-token')
    const live = await r.ask('anything new in my inbox?')
    expect(live.text).toContain('Not available yet')
    expect(live.text).not.toMatch(/Priya|Elena|Sam Ortiz|Marcus/)
    const cal = await r.ask('what is on my calendar today')
    expect(cal.text).toContain('Not available yet')
    expect(cal.text).not.toMatch(/Dana/)

    r.secrets.delete('google-refresh-token')
    const after = await r.ask('anything new in my inbox?')
    expect(after.text).not.toContain('Not available yet')
  })
})
