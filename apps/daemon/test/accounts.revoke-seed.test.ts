/**
 * Revoking Claude's mail and calendar reads (the switch off, or a sign-out while it was on) ends the Secretary
 * conversation WITHOUT the recent-chat seed: her recent replies may summarise mail gists and thread summaries, so the
 * next conversation must not open with them (Wave 3 recheck). A connector or backend change keeps the seed (control).
 *
 * The real path: a real daemon (SQLite, CommsService, the Google sign-in through the scripted fake), the real Secretary
 * lane on the zero-token stand-in, with a recording backend that keeps every turn each session is sent.
 */
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createFakeBackend, createMockToolBindings, createSecretaryLane, type SecretaryLaneImpl } from '@ai-assistant/agent-core'
import type { AgentBackend, UserTurn } from '@ai-assistant/shared'
import type { HttpFetch } from '../src/accounts/http'
import { createDaemon, type Daemon } from '../src/app'
import { composeLaneTools } from '../src/features'
import { createProjectResolver } from '../src/hooks/projects'
import { createMemorySecretStore } from '../src/secrets/store'
import { createTestBudget, makeTmp, testConfig } from './helpers'

const ME = 'owner@gmail.com'
const GIST_CANARY = 'GIST-CANARY-5e1d boss wants the Q3 numbers by Friday'
const SCOPES = ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.compose', 'https://www.googleapis.com/auth/calendar.readonly']

const gmail: HttpFetch = async (url) => {
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  const u = new URL(url)
  if (u.host === 'oauth2.googleapis.com' && u.pathname === '/token') return ok({ access_token: 'g-access', expires_in: 3600, refresh_token: 'g-refresh', scope: SCOPES.join(' ') })
  if (u.host === 'oauth2.googleapis.com') return ok({})
  if (u.host === 'gmail.googleapis.com') {
    if (u.pathname.endsWith('/profile')) return ok({ emailAddress: ME })
    if (u.pathname.endsWith('/threads')) return ok({ threads: [] })
  }
  if (u.host === 'www.googleapis.com' && u.pathname.includes('/calendar/')) return ok({ items: [] })
  throw new Error(`unexpected ${url}`)
}

/** The stand-in backend, keeping the turns each opened session is sent (index = session). */
function recordingBackend(): { backend: AgentBackend; sessions: UserTurn[][] } {
  const inner = createFakeBackend({ latencyMs: 0 })
  const sessions: UserTurn[][] = []
  return {
    sessions,
    backend: {
      kind: inner.kind,
      async open(o) {
        const s = await inner.open(o)
        const turns: UserTurn[] = []
        sessions.push(turns)
        const send = s.send.bind(s)
        return Object.assign(Object.create(s) as typeof s, {
          send(t: UserTurn) {
            turns.push(t)
            send(t)
          },
          events: s.events,
          id: s.id,
        })
      },
    },
  }
}

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

async function rig() {
  const tmp = makeTmp('revoke-seed-')
  cleanups.push(tmp.cleanup)
  const rec = recordingBackend()
  let lane!: SecretaryLaneImpl
  const daemon: Daemon = createDaemon({
    secrets: createMemorySecretStore(),
    config: testConfig(tmp.dir, { dbFile: join(tmp.dir, 'app.db'), port: 7421 }),
    budget: createTestBudget(),
    accounts: { fetch: gmail },
    lane: (ctx, extras) => {
      const tools = composeLaneTools(createMockToolBindings(), { stageTools: extras.stageTools, accountsLive: extras.accountsLive, featureTools: extras.featureTools })
      return (lane = createSecretaryLane({ ...ctx, backend: rec.backend, tools }))
    },
    resolver: createProjectResolver({ existsSync: () => false, readFileSync: () => '', isDirectory: () => false }),
  })
  cleanups.push(() => daemon.stop())
  await lane.start()
  const host = '127.0.0.1:7421'
  const code = daemon.security.issueExchangeCode().code
  const ex = await daemon.app.request('/api/auth/exchange', { method: 'POST', headers: { Host: host, Origin: `http://${host}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) })
  const cookie = (ex.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
  const call = (path: string, init: { method?: string; json?: unknown; cookie?: boolean } = {}) =>
    daemon.app.request(path, {
      method: init.method ?? 'GET',
      headers: { Host: host, Origin: `http://${host}`, ...(init.cookie === false ? {} : { Cookie: cookie }), ...(init.json !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(init.json !== undefined ? { body: JSON.stringify(init.json) } : {}),
    })
  const ask = async (text: string) => {
    expect((await call('/api/chat', { method: 'POST', json: { text } })).status).toBe(202)
    await lane.whenIdle()
  }
  // Sign in to Google through the real routes (the scripted fake answers), then let Claude read.
  await call('/api/accounts/google/client', { method: 'PUT', json: { clientId: '1234567890-abc.apps.googleusercontent.com', clientSecret: 'GOCSPX-test-secret' } })
  const authUrl = new URL(((await (await call('/api/accounts/google/connect', { method: 'POST', json: {} })).json()) as { authUrl: string }).authUrl)
  const state = authUrl.searchParams.get('state')!
  await call(`/oauth/google/callback?code=the-code&state=${encodeURIComponent(state)}`, { cookie: false })
  expect((await call('/api/settings/comms', { method: 'PUT', json: { claudeReads: true } })).status).toBeLessThan(300)
  // One conversation, then a reply of hers that summarises a mail gist (stored chat, which the seed is built from).
  await ask('hello')
  daemon.store.upsertChat({ id: 'msg-gist', role: 'assistant', createdAt: new Date().toISOString(), modality: 'text', parts: [{ type: 'text', text: GIST_CANARY }] })
  /** Everything the first turn of the newest session carried (the seed rides in its context). */
  const firstTurnOfNewSession = async () => {
    await ask('what next?')
    const last = rec.sessions.at(-1)!
    expect(rec.sessions.length).toBeGreaterThanOrEqual(2)
    return JSON.stringify(last[0])
  }
  return { daemon, lane, call, rec, firstTurnOfNewSession }
}

describe('revoking Claude reads ends the conversation without the recent-chat seed', () => {
  it('control: a connector-style renewal (keepSeed) carries the seed, so the check below can see it', async () => {
    const r = await rig()
    await r.lane.startFresh({ keepSeed: true })
    const first = await r.firstTurnOfNewSession()
    expect(first).toContain('GIST-CANARY-5e1d')
  })

  it('switching claudeReads off: the next conversation opens with no seed and no gist text', async () => {
    const r = await rig()
    const before = r.rec.sessions.length
    expect((await r.call('/api/settings/comms', { method: 'PUT', json: { claudeReads: false } })).status).toBeLessThan(300)
    const first = await r.firstTurnOfNewSession()
    expect(r.rec.sessions.length).toBe(before + 1)
    expect(first).not.toContain('GIST-CANARY-5e1d')
    expect(first).not.toContain('Earlier in this conversation')
  })

  it('signing out of Google while Claude could read: the next conversation opens with no seed and no gist text', async () => {
    const r = await rig()
    const before = r.rec.sessions.length
    expect((await r.call('/api/accounts/google', { method: 'DELETE' })).status).toBe(204)
    const first = await r.firstTurnOfNewSession()
    expect(r.rec.sessions.length).toBe(before + 1)
    expect(first).not.toContain('GIST-CANARY-5e1d')
    expect(first).not.toContain('Earlier in this conversation')
  })
})
