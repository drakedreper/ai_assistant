/**
 * The ONE switch for Claude reading mail and calendar (plan phase 6, integrator decision): the live mail, calendar,
 * contacts and news tools and the tool-less Reader lane are OFF by default. Only PUT /api/settings/comms
 * { claudeReads: true } turns them on. While off, no Claude session is ever opened with mail text, the Reader lane shows
 * as disabled, and Settings says nothing goes to Claude. Driven through the real daemon: a connected Gmail over a scripted
 * fetch, the real accounts sync, the lane tools as main.ts composes them, and the agent-core fake backend.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { createFakeBackend, createMockToolBindings } from '@ai-assistant/agent-core'
import type { AgentBackend, OpenSessionOptions, Snapshot, ToolBinding } from '@ai-assistant/shared'
import type { HttpFetch } from '../src/accounts/http'
import { composeLaneTools } from '../src/features'
import { createMemorySecretStore } from '../src/secrets/store'
import { json, makeDaemon, type TestDaemon } from './helpers'

const ME = 'owner@gmail.com'
const BODY = 'SWITCH-BODY-CANARY'
const SUBJ = 'SWITCH-SUBJ-CANARY'
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url')
const SCOPES = ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.compose', 'https://www.googleapis.com/auth/calendar.readonly']

const gmail: HttpFetch = async (url) => {
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  const u = new URL(url)
  if (u.host === 'oauth2.googleapis.com' && u.pathname === '/token') return ok({ access_token: 'g-access', expires_in: 3600, refresh_token: 'g-refresh', scope: SCOPES.join(' ') })
  if (u.host === 'oauth2.googleapis.com') return ok({})
  if (u.host === 'gmail.googleapis.com') {
    if (u.pathname.endsWith('/profile')) return ok({ emailAddress: ME })
    if (u.pathname.endsWith('/threads')) return ok({ threads: [{ id: 'tA', snippet: 'a snippet', historyId: '100' }] })
    if (u.pathname.endsWith('/threads/tA') && u.searchParams.get('format') === 'full')
      return ok({ messages: [{ id: 'mA1', internalDate: '1700000000000', labelIds: ['INBOX'], payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: 'Ann <ann@example.com>' }, { name: 'To', value: ME }], body: { data: b64(BODY) } } }] })
    if (u.pathname.endsWith('/threads/tA'))
      return ok({ id: 'tA', historyId: '100', messages: [{ id: 'mA1', internalDate: String(Date.parse('2026-11-02T08:00:00Z')), labelIds: ['INBOX', 'UNREAD'], payload: { headers: [{ name: 'From', value: 'Ann <ann@example.com>' }, { name: 'To', value: ME }, { name: 'Subject', value: SUBJ }, { name: 'Message-ID', value: '<a@example.com>' }] } }] })
  }
  if (u.host === 'www.googleapis.com' && u.pathname.includes('/calendar/')) return ok({ items: [] })
  throw new Error(`unexpected ${url}`)
}

/** The agent-core fake backend, recording every session it opens (the Reader opens one per read). */
function countingBackend(): { backend: AgentBackend; opens: OpenSessionOptions[] } {
  const inner = createFakeBackend()
  const opens: OpenSessionOptions[] = []
  return {
    opens,
    backend: {
      kind: inner.kind,
      open(o) {
        opens.push(o)
        return inner.open(o)
      },
    },
  }
}

let td: TestDaemon | undefined
afterEach(async () => {
  await td?.cleanup()
  td = undefined
})

async function connected() {
  const rec = countingBackend()
  const t = await makeDaemon({ accountsFetch: gmail, secrets: createMemorySecretStore(), backend: rec.backend })
  td = t
  await t.call('/api/accounts/google/client', { method: 'PUT', json: { clientId: '1234567890-abc.apps.googleusercontent.com', clientSecret: 'GOCSPX-test-secret' } })
  const authUrl = new URL((await json<{ authUrl: string }>(await t.call('/api/accounts/google/connect', { method: 'POST', json: {} }))).authUrl)
  const state = authUrl.searchParams.get('state')!
  await t.call(`/oauth/google/callback?code=the-code&state=${encodeURIComponent(state)}`, { cookie: false, host: `127.0.0.1:${t.daemon.security.getPort()}` })
  await t.call('/api/comms/refresh', { method: 'POST', json: {} })
  // The Secretary's tools exactly as main.ts composes them.
  const tools = composeLaneTools(createMockToolBindings(), { stageTools: [], accountsLive: t.laneExtras.accountsLive, featureTools: t.laneExtras.featureTools })
  const tool = (name: string): ToolBinding => tools.find((b) => b.spec.name === name)!
  return { t, rec, tool }
}

const snapshot = async (t: TestDaemon) => json<Snapshot>(await t.call('/api/snapshot'))
const readerLane = (s: Snapshot) => s.settings.claude.lanes.find((l) => l.id === 'reader')!
const mailRow = (s: Snapshot) => s.settings.integrations.find((i) => i.id === 'int-mail')!

describe('Claude reads mail and calendar: one switch, off by default', () => {
  it('is off on a fresh daemon: no Reader session, Reader lane disabled, Settings says nothing goes to Claude', async () => {
    const { t, rec, tool } = await connected()
    expect(t.daemon.features.liveTools.enabled()).toBe(false)
    const r1 = await tool('mail_summarize_thread').handler({ threadId: 'tA' })
    const r2 = await tool('mail_search').handler({ query: 'Ann', limit: 5 })
    expect(rec.opens).toHaveLength(0)
    expect(`${r1.text} ${r2.text}`).not.toContain(BODY)
    const s = await snapshot(t)
    expect(readerLane(s).enabled).toBe(false)
    expect(s.comms?.claudeReads).toBeUndefined()
    expect(mailRow(s).dataLeaves).toContain('Nothing goes to Claude')
  })

  it('even a live-tool binding called directly while off never opens a Reader session (the Reader lane is disabled too)', async () => {
    const { t, rec } = await connected()
    const live = t.laneExtras.featureTools.find((b) => b.feature === 'live-tools' && b.spec.name === 'mail_summarize_thread')!
    expect(live.enabled()).toBe(false)
    await live.handler({ threadId: 'tA' })
    expect(rec.opens).toHaveLength(0)
  })

  it('PUT /api/settings/comms { claudeReads: true } turns on the live tools and the Reader; false turns them off again', async () => {
    const { t, rec, tool } = await connected()
    expect((await t.call('/api/settings/comms', { method: 'PUT', json: { claudeReads: true } })).status).toBe(200)
    expect(t.daemon.features.liveTools.enabled()).toBe(true)
    let s = await snapshot(t)
    expect(readerLane(s).enabled).toBe(true)
    expect(s.comms?.claudeReads).toBe(true)
    expect(mailRow(s).dataLeaves).toContain('Reader')
    // The lane was composed while the switch was off: the merged binding still answers live once it is on.
    await tool('mail_summarize_thread').handler({ threadId: 'tA' })
    expect(rec.opens.length).toBeGreaterThan(0)
    expect(rec.opens.every((o) => o.lane === 'reader' && (o.tools ?? []).length === 0)).toBe(true)

    expect((await t.call('/api/settings/comms', { method: 'PUT', json: { claudeReads: false } })).status).toBe(200)
    const before = rec.opens.length
    await tool('mail_summarize_thread').handler({ threadId: 'tA' })
    expect(rec.opens).toHaveLength(before)
    s = await snapshot(t)
    expect(readerLane(s).enabled).toBe(false)
    expect(s.comms?.claudeReads).toBeUndefined()
  })

  it('switching it OFF ends the Secretary conversation (it may quote gists and summaries); on, or off again, does not', async () => {
    const { t } = await connected()
    const fresh = t.lane.freshStarts
    await t.call('/api/settings/comms', { method: 'PUT', json: { claudeReads: true } })
    expect(t.lane.freshStarts).toBe(fresh)
    await t.call('/api/settings/comms', { method: 'PUT', json: { claudeReads: false } })
    expect(t.lane.freshStarts).toBe(fresh + 1)
    // Already off: nothing to end (no token spent on a new conversation).
    await t.call('/api/settings/comms', { method: 'PUT', json: { claudeReads: false } })
    await t.call('/api/settings/comms', { method: 'PUT', json: { vips: ['boss@example.com'] } })
    expect(t.lane.freshStarts).toBe(fresh + 1)
  })

  it('signing out of Google while Claude may read ends the Secretary conversation; while it may not, nothing to end', async () => {
    const a = await connected()
    await a.t.call('/api/settings/comms', { method: 'PUT', json: { claudeReads: true } })
    const fresh = a.t.lane.freshStarts
    expect((await a.t.call('/api/accounts/google', { method: 'DELETE' })).status).toBe(204)
    expect(a.t.lane.freshStarts).toBe(fresh + 1)
    await a.t.cleanup()
    td = undefined

    const b = await connected()
    const before = b.t.lane.freshStarts
    expect((await b.t.call('/api/accounts/google', { method: 'DELETE' })).status).toBe(204)
    expect(b.t.lane.freshStarts).toBe(before)
  })

  it('the switch is audited and refuses a non-boolean', async () => {
    const { t } = await connected()
    expect((await t.call('/api/settings/comms', { method: 'PUT', json: { claudeReads: 'yes' } })).status).toBe(400)
    await t.call('/api/settings/comms', { method: 'PUT', json: { claudeReads: true } })
    const s = await snapshot(t)
    expect(s.settings.audit.some((a) => /Claude reads mail and calendar: on/.test(a.action))).toBe(true)
  })
})
