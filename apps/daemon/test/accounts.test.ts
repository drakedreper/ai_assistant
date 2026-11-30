import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CommsSnapshot, MailThreadDetail, Snapshot } from '@ai-assistant/shared'
import { buildReplyMime, mapGmailThread, mapGoogleEvent } from '../src/accounts/google'
import { ProviderError, requestJson, type HttpFetch } from '../src/accounts/http'
import { groupGraphMessages, mapOutlookEvent } from '../src/accounts/microsoft'
import { bodyText, htmlToText, parseAddress, parseAddressList } from '../src/accounts/text'
import { MAP_VERSION } from '../src/accounts/service'
import { triageThread } from '../src/accounts/triage'
import type { RawThread } from '../src/accounts/types'
import { classify } from '../src/http/guards'
import { createMemorySecretStore } from '../src/secrets/store'
import { json, makeDaemon, type TestDaemon } from './helpers'

const ME_G = 'owner@gmail.com'
const ME_M = 'owner@outlook.com'
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url')
const GOOGLE_SCOPES = ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.compose', 'https://www.googleapis.com/auth/calendar.readonly']

type Call = { method: string; url: string; body?: string; headers: Record<string, string> }

/** A scripted Google and Microsoft. Flip `revoked` to make every refresh fail with invalid_grant. */
function providers() {
  const calls: Call[] = []
  const state = { revoked: false, msRefresh: 1, accessN: 0, gProfile: ME_G, gScope: GOOGLE_SCOPES.join(' ') as string | undefined, issued: [] as string[], msReplyTo: undefined as string[] | undefined, msIgnoreRecipients: false }
  const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const fn: HttpFetch = async (url, init) => {
    calls.push({ method: init.method, url, ...(init.body !== undefined ? { body: init.body } : {}), headers: init.headers })
    const u = new URL(url)
    const form = init.body && init.headers['Content-Type'] === 'application/x-www-form-urlencoded' ? new URLSearchParams(init.body) : undefined
    if (u.host === 'oauth2.googleapis.com' && u.pathname === '/token') {
      if (form?.get('grant_type') === 'refresh_token' && state.revoked) return ok({ error: 'invalid_grant' }, 400)
      state.issued.push(`g-access-${state.accessN + 1}`)
      return ok({ access_token: `g-access-${++state.accessN}`, expires_in: 3600, ...(form?.get('grant_type') === 'authorization_code' ? { refresh_token: 'g-refresh-1', ...(state.gScope !== undefined ? { scope: state.gScope } : {}) } : {}) })
    }
    if (u.host === 'oauth2.googleapis.com' && u.pathname === '/revoke') return ok({})
    if (u.host === 'login.microsoftonline.com') {
      if (form?.get('grant_type') === 'refresh_token' && state.revoked) return ok({ error: 'invalid_grant' }, 400)
      state.issued.push(`m-access-${state.accessN + 1}`)
      return ok({ access_token: `m-access-${++state.accessN}`, expires_in: 3600, refresh_token: `m-refresh-${state.msRefresh++}` })
    }
    if (u.host === 'gmail.googleapis.com') {
      if (u.pathname.endsWith('/profile')) return ok({ emailAddress: state.gProfile })
      if (u.pathname.endsWith('/threads')) return ok({ threads: [{ id: 'tA', snippet: 'Could you confirm by Friday?', historyId: '100' }, { id: 'tB', snippet: 'Weekly digest', historyId: '200' }] })
      if (u.pathname.endsWith('/threads/tA') && u.searchParams.get('format') === 'full')
        return ok({
          messages: [
            { id: 'mA1', internalDate: '1700000000000', labelIds: ['INBOX'], payload: { mimeType: 'multipart/alternative', headers: [{ name: 'From', value: 'Landlord <landlord@example.com>' }, { name: 'To', value: ME_G }], parts: [{ mimeType: 'text/html', body: { data: b64('<p>Hello <b>there</b></p><script>alert(1)</script>') } }, { mimeType: 'text/plain', body: { data: b64('Hello there,\r\nplease confirm.\r\n\r\n\r\nThanks') } }] } },
          ],
        })
      if (u.pathname.endsWith('/threads/tA'))
        return ok({ id: 'tA', historyId: '100', messages: [{ id: 'mA1', internalDate: String(Date.parse('2026-11-02T08:00:00Z')), labelIds: ['INBOX', 'UNREAD'], payload: { headers: [{ name: 'From', value: 'Landlord <landlord@example.com>' }, { name: 'To', value: `Owner <${ME_G}>` }, { name: 'Subject', value: 'Lease renewal' }, { name: 'Message-ID', value: '<abc@example.com>' }] } }] })
      if (u.pathname.endsWith('/threads/tB'))
        return ok({ id: 'tB', historyId: '200', messages: [{ id: 'mB1', internalDate: String(Date.parse('2026-11-01T08:00:00Z')), labelIds: ['INBOX', 'CATEGORY_UPDATES'], payload: { headers: [{ name: 'From', value: 'news@shop.example' }, { name: 'To', value: ME_G }, { name: 'Subject', value: 'Weekly digest' }, { name: 'List-Unsubscribe', value: '<mailto:x@y>' }] } }] })
      if (u.pathname.endsWith('/drafts')) return ok({ id: 'd1', message: { id: 'x', threadId: 'tA' } })
    }
    if (u.host === 'www.googleapis.com' && u.pathname.includes('/calendar/')) return ok({ items: [{ id: 'e1', summary: 'Call with landlord', start: { dateTime: '2026-11-02T14:00:00Z' }, end: { dateTime: '2026-11-02T14:30:00Z' }, attendees: [{ email: 'landlord@example.com' }, { email: ME_G, self: true }], htmlLink: 'https://www.google.com/calendar/event?eid=e1' }, { id: 'e2', status: 'cancelled' }] })
    if (u.host === 'graph.microsoft.com') {
      if (u.pathname === '/v1.0/me') return ok({ mail: ME_M })
      if (u.pathname.includes('/mailFolders/inbox/messages')) return ok({ value: [{ id: 'o1', conversationId: 'c1', subject: 'Documents for the call', bodyPreview: 'Could you bring the Q3 statements?', receivedDateTime: '2026-11-02T07:40:00Z', isRead: false, from: { emailAddress: { name: 'Accountant', address: 'acc@firm.example' } }, toRecipients: [{ emailAddress: { address: ME_M } }], ...(state.msReplyTo ? { replyTo: state.msReplyTo.map((address) => ({ emailAddress: { address } })) } : {}), webLink: 'https://outlook.live.com/owa/?ItemID=o1', inferenceClassification: 'focused' }] })
      if (u.pathname.includes('/mailFolders/sentitems/messages')) return ok({ value: [] })
      if (u.pathname.includes('/calendarView')) return ok({ value: [{ id: 'x1', subject: 'Dentist', start: { dateTime: '2026-11-03T09:00:00.0000000' }, end: { dateTime: '2026-11-03T09:30:00.0000000' }, isAllDay: false, webLink: 'https://outlook.live.com/calendar/item/x1' }] })
      if (u.pathname.endsWith('/createReply')) {
        // Like Graph: the draft goes to every Reply-To address (else the sender) unless the request sets the recipients.
        const asked = (JSON.parse(init.body ?? '{}') as { message?: { toRecipients?: unknown[] } }).message?.toRecipients
        const dflt = (state.msReplyTo ?? ['acc@firm.example']).map((address) => ({ emailAddress: { address } }))
        return ok({ id: 'draft1', webLink: 'https://outlook.live.com/owa/?ItemID=draft1', toRecipients: asked && !state.msIgnoreRecipients ? asked : dflt }, 201)
      }
      if (init.method === 'DELETE' && u.pathname === '/v1.0/me/messages/draft1') return new Response(null, { status: 204 })
    }
    throw new Error(`unexpected ${init.method} ${url}`)
  }
  return { fn, calls, state }
}

let td: TestDaemon | undefined
afterEach(async () => {
  await td?.cleanup()
  td = undefined
})

async function snap(t: TestDaemon) {
  return Snapshot.parse(await (await t.call('/api/snapshot')).json())
}

async function connect(t: TestDaemon, p: 'google' | 'microsoft') {
  const authUrl = new URL((await json<{ authUrl: string }>(await t.call(`/api/accounts/${p}/connect`, { method: 'POST', json: {} }))).authUrl)
  const state = authUrl.searchParams.get('state')!
  const port = t.daemon.security.getPort()
  const host = p === 'google' ? `127.0.0.1:${port}` : `localhost:${port}`
  const res = await t.call(`/oauth/${p}/callback?code=the-code&state=${encodeURIComponent(state)}`, { cookie: false, host })
  return { authUrl, state, res }
}

async function setup(fn: HttpFetch) {
  const secrets = createMemorySecretStore()
  const t = await makeDaemon({ accountsFetch: fn, secrets })
  await t.call('/api/accounts/google/client', { method: 'PUT', json: { clientId: '1234567890-abc.apps.googleusercontent.com', clientSecret: 'GOCSPX-test-secret' } })
  await t.call('/api/accounts/microsoft/client', { method: 'PUT', json: { clientId: '00000000-1111-2222-3333-444444444444' } })
  return { t, secrets }
}

describe('signing in (OAuth with PKCE and a one-time state)', () => {
  it('nothing is configured or fetched by default; the snapshot keeps the samples and says how to register', async () => {
    const net = providers()
    td = await makeDaemon({ accountsFetch: net.fn })
    const s = await snap(td)
    const comms = CommsSnapshot.parse(s.comms)
    expect(comms.live).toBe(false)
    expect(comms.accounts.map((a) => [a.provider, a.state])).toEqual([['google', 'not_configured'], ['microsoft', 'not_configured']])
    expect(comms.accounts[0]!.redirectUri).toBe(`http://127.0.0.1:${td.daemon.security.getPort()}/oauth/google/callback`)
    expect(comms.accounts[1]!.redirectUri).toBe(`http://localhost:${td.daemon.security.getPort()}/oauth/microsoft/callback`)
    expect(net.calls).toEqual([])
  })

  it('saves the app registration: the Google secret goes to the credential store, never the snapshot', async () => {
    const net = providers()
    const { t, secrets } = await setup(net.fn)
    td = t
    expect(secrets.get('google-client-secret')).toBe('GOCSPX-test-secret')
    const raw = await (await t.call('/api/snapshot')).text()
    expect(raw).not.toContain('GOCSPX')
    expect((await t.call('/api/accounts/google/client', { method: 'PUT', json: { clientId: 'bad id with spaces' } })).status).toBe(400)
  })

  it('the sign-in address carries PKCE, the state, read-only scopes plus drafts, offline access and the loopback redirect', async () => {
    const net = providers()
    const { t } = await setup(net.fn)
    td = t
    const { authUrl } = await connect(t, 'google')
    const q = authUrl.searchParams
    expect(authUrl.origin + authUrl.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth')
    expect(q.get('code_challenge_method')).toBe('S256')
    expect(q.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(q.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(q.get('scope')!.split(' ').sort()).toEqual(['https://www.googleapis.com/auth/calendar.readonly', 'https://www.googleapis.com/auth/gmail.compose', 'https://www.googleapis.com/auth/gmail.readonly'])
    expect(q.get('access_type')).toBe('offline')
    expect(q.get('redirect_uri')).toBe(`http://127.0.0.1:${t.daemon.security.getPort()}/oauth/google/callback`)
  })

  it('the callback redeems the code with the PKCE verifier and the secret, stores the refresh token, and syncs', async () => {
    const net = providers()
    const { t, secrets } = await setup(net.fn)
    td = t
    const { authUrl, res } = await connect(t, 'google')
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('Signed in to Google')
    const tokenCall = net.calls.find((c) => c.url === 'https://oauth2.googleapis.com/token')!
    const form = new URLSearchParams(tokenCall.body)
    expect(form.get('grant_type')).toBe('authorization_code')
    expect(form.get('code')).toBe('the-code')
    expect(form.get('client_secret')).toBe('GOCSPX-test-secret')
    // The verifier matches the challenge that went to Google.
    expect(createHash('sha256').update(form.get('code_verifier')!).digest('base64url')).toBe(authUrl.searchParams.get('code_challenge'))
    expect(secrets.get('google-refresh-token')).toBe('g-refresh-1')

    await t.daemon.accounts.service.refresh(true)
    const s = await snap(t)
    expect(s.comms?.live).toBe(true)
    expect(s.comms?.accounts[0]).toMatchObject({ state: 'connected', email: ME_G })
    expect(s.mail.map((m) => m.subject)).toEqual(['Lease renewal', 'Weekly digest'])
    expect(s.mail[0]).toMatchObject({ triage: 'needs_reply', account: 'google', webLink: expect.stringContaining('mail.google.com') })
    expect(s.mail[0]!.priority?.reasons).toEqual(expect.arrayContaining(['Reply asked', 'Deadline mentioned']))
    expect(s.mail[1]).toMatchObject({ triage: 'newsletter' })
    expect(s.calendar.map((e) => e.title)).toEqual(['Call with landlord'])
    expect(s.mockSections).not.toContain('life')
    expect(s.settings.integrations.find((i) => i.id === 'int-mail')).toMatchObject({ state: 'connected', detail: expect.stringContaining(ME_G) })
    expect(s.settings.integrations.find((i) => i.id === 'int-cal')).toMatchObject({ state: 'connected' })
    expect(JSON.stringify(s)).not.toContain('g-refresh-1')
    expect(JSON.stringify(s)).not.toContain('g-access')
  })

  it('a wrong, replayed, expired or cross-provider state never signs anyone in', async () => {
    const net = providers()
    const { t, secrets } = await setup(net.fn)
    td = t
    const port = t.daemon.security.getPort()
    const cb = (p: string, state: string, host = `127.0.0.1:${port}`) => t.call(`/oauth/${p}/callback?code=c&state=${encodeURIComponent(state)}`, { cookie: false, host })
    expect((await cb('google', 'made-up-state')).status).toBe(400)
    // Started for Microsoft, presented to the Google callback.
    const msState = new URL((await json<{ authUrl: string }>(await t.call('/api/accounts/microsoft/connect', { method: 'POST', json: {} }))).authUrl).searchParams.get('state')!
    expect((await cb('google', msState)).status).toBe(400)
    // Used once: gone (the cross-provider attempt consumed it too).
    expect((await cb('microsoft', msState, `localhost:${port}`)).status).toBe(400)
    const { state } = await connect(t, 'google')
    expect((await cb('google', state)).status).toBe(400)
    // Expired after 10 minutes.
    const late = new URL((await json<{ authUrl: string }>(await t.call('/api/accounts/google/connect', { method: 'POST', json: {} }))).authUrl).searchParams.get('state')!
    t.clock.advance(11 * 60_000)
    expect((await cb('google', late)).status).toBe(400)
    expect(net.calls.filter((c) => c.url.includes('/token')).length).toBe(1)
    expect(secrets.get('google-refresh-token')).toBe('g-refresh-1')
    // States this app never issued (or already used) are not audited: any web page can navigate to the callback.
    expect(t.daemon.store.listAudit(50).filter((a) => a.action.startsWith('Signing in to')).length).toBe(0)
  })

  it('the callback is open (no cookie: it is a redirect) but still needs the daemon Host, and a declined consent connects nothing', async () => {
    const net = providers()
    const { t } = await setup(net.fn)
    td = t
    expect(classify('/oauth/google/callback')).toBe('exchange')
    expect(classify('/oauth/evil/callback')).toBe('static')
    expect((await t.call('/oauth/google/callback?code=c&state=s', { cookie: false, host: 'evil.example' })).status).toBe(403)
    const declined = await t.call('/oauth/google/callback?error=access_denied', { cookie: false })
    expect(declined.status).toBe(400)
    expect(await declined.text()).toContain('declined')
    expect((await t.call('/api/accounts/google/connect', { method: 'POST', json: {}, cookie: false })).status).toBe(401)
  })

  it('an expired access token is refreshed; Microsoft rotates its refresh token and the newest is kept', async () => {
    const net = providers()
    const { t, secrets } = await setup(net.fn)
    td = t
    await connect(t, 'microsoft')
    expect(secrets.get('microsoft-refresh-token')).toBe('m-refresh-1')
    await t.daemon.accounts.service.refresh(true)
    expect((await snap(t)).mail.map((m) => m.subject)).toEqual(['Documents for the call'])
    t.clock.advance(2 * 3_600_000)
    await t.daemon.accounts.service.refresh(true)
    expect(secrets.get('microsoft-refresh-token')).toBe('m-refresh-2')
    const refreshCall = net.calls.filter((c) => c.url.includes('login.microsoftonline.com')).at(-1)!
    expect(new URLSearchParams(refreshCall.body).get('grant_type')).toBe('refresh_token')
    // Tokens only ever in a header or a form body, never in a URL.
    expect(net.calls.some((c) => /access|refresh/.test(new URL(c.url).search))).toBe(false)
  })

  it('a revoked sign-in says so, forgets the token and the synced data', async () => {
    const net = providers()
    const { t, secrets } = await setup(net.fn)
    td = t
    await connect(t, 'google')
    await t.daemon.accounts.service.refresh(true)
    net.state.revoked = true
    t.clock.advance(2 * 3_600_000)
    await t.daemon.accounts.service.refresh(true)
    const s = await snap(t)
    expect(secrets.get('google-refresh-token')).toBeUndefined()
    expect(s.comms?.accounts[0]?.state).toBe('needs_signin')
    expect(s.comms?.live).toBe(false)
    expect(s.mail.some((m) => m.account === 'google')).toBe(false)
  })

  it('signing out revokes at Google, forgets the tokens and the data, and is audited', async () => {
    const net = providers()
    const { t, secrets } = await setup(net.fn)
    td = t
    await connect(t, 'google')
    await t.daemon.accounts.service.refresh(true)
    expect((await t.call('/api/accounts/google', { method: 'DELETE' })).status).toBe(204)
    expect(net.calls.some((c) => c.url === 'https://oauth2.googleapis.com/revoke' && new URLSearchParams(c.body).get('token') === 'g-refresh-1')).toBe(true)
    expect(secrets.get('google-refresh-token')).toBeUndefined()
    const s = await snap(t)
    expect(s.comms?.live).toBe(false)
    expect(s.settings.audit.map((a) => a.action)).toContain('Signed out of Google')
  })
})

describe('signing out while a sync runs', () => {
  it('a sync that finishes after the sign-out keeps nothing', async () => {
    const net = providers()
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => (release = r))
    let hold = false
    const slow: HttpFetch = async (url, init) => {
      if (hold && url.includes('/calendar/v3/')) await gate
      return net.fn(url, init)
    }
    const { t } = await setup(slow)
    td = t
    await connect(t, 'google')
    await t.daemon.accounts.service.refresh(true)
    hold = true
    const running = t.daemon.accounts.service.refresh(true)
    await new Promise((r) => setTimeout(r, 20))
    expect((await t.call('/api/accounts/google', { method: 'DELETE' })).status).toBe(204)
    release()
    await running
    const s = await snap(t)
    expect(s.comms?.live).toBe(false)
    expect(s.mail.some((m) => m.account === 'google')).toBe(false)
    // Not only hidden: nothing of the signed-out account stays in the database either.
    expect(t.daemon.store.kvGet<Record<string, unknown>>('comms.cache')?.google).toBeUndefined()
  })
})

describe('threads and drafts', () => {
  it('opens a thread as plain text: HTML is never passed on, line breaks are kept', async () => {
    const net = providers()
    const { t } = await setup(net.fn)
    td = t
    await connect(t, 'google')
    await t.daemon.accounts.service.refresh(true)
    const d = MailThreadDetail.parse(await (await t.call('/api/comms/threads/g:tA')).json())
    expect(d.messages[0]!.body).toBe('Hello there,\nplease confirm.\n\nThanks')
    expect(JSON.stringify(d)).not.toMatch(/<script|<p>/)
    expect((await t.call('/api/comms/threads/g:nope')).status).toBe(404)
  })

  it('saves a Gmail reply draft (never sent), threaded, and the audit never holds the text', async () => {
    const net = providers()
    const { t } = await setup(net.fn)
    td = t
    await connect(t, 'google')
    await t.daemon.accounts.service.refresh(true)
    const res = await t.call('/api/comms/threads/g:tA/draft', { method: 'POST', json: { body: 'Confirmed, thank you. Secret plans inside.' } })
    expect(res.status).toBe(200)
    const call = net.calls.find((c) => c.url.endsWith('/drafts'))!
    const sent = JSON.parse(call.body!) as { message: { threadId: string; raw: string } }
    expect(sent.message.threadId).toBe('tA')
    const mime = Buffer.from(sent.message.raw, 'base64url').toString('utf8')
    expect(mime).toContain('To: landlord@example.com\r\n')
    expect(mime).toContain('Subject: Re: Lease renewal\r\n')
    expect(mime).toContain('In-Reply-To: <abc@example.com>\r\n')
    expect(net.calls.some((c) => /\/send\b/.test(c.url))).toBe(false)
    expect(JSON.stringify(t.daemon.store.listAudit(20))).not.toContain('Secret plans')
    expect(t.daemon.store.listAudit(20).map((a) => a.action)).toContain('Saved a reply draft in Gmail')
  })

  it('saves an Outlook reply draft through createReply', async () => {
    const net = providers()
    const { t } = await setup(net.fn)
    td = t
    await connect(t, 'microsoft')
    await t.daemon.accounts.service.refresh(true)
    const r = await json<{ webLink?: string }>(await t.call('/api/comms/threads/m:c1/draft', { method: 'POST', json: { body: 'I will bring them.' } }))
    expect(r.webLink).toContain('outlook.live.com')
    const call = net.calls.find((c) => c.url.endsWith('/createReply'))!
    expect(call.url).toContain('/messages/o1/createReply')
    expect(JSON.parse(call.body!)).toEqual({ comment: 'I will bring them.', message: { toRecipients: [{ emailAddress: { address: 'acc@firm.example' } }] } })
  })

  it('Outlook with two Reply-To addresses: the draft goes to the one shown (the first), never to every Reply-To address', async () => {
    const net = providers()
    net.state.msReplyTo = ['boss@co.example', 'attacker@evil.example']
    const { t } = await setup(net.fn)
    td = t
    await connect(t, 'microsoft')
    await t.daemon.accounts.service.refresh(true)
    expect(t.daemon.accounts.service.replyAddress('m:c1')).toBe('boss@co.example')
    const res = await t.call('/api/comms/threads/m:c1/draft', { method: 'POST', json: { body: 'On it.' } })
    expect(res.status).toBe(200)
    expect((await json<{ to?: string }>(res)).to).toBe('boss@co.example')
    const call = net.calls.find((c) => c.url.endsWith('/createReply'))!
    expect((JSON.parse(call.body!) as { message?: unknown }).message).toEqual({ toRecipients: [{ emailAddress: { address: 'boss@co.example' } }] })
    expect(net.calls.some((c) => c.method === 'DELETE')).toBe(false)
  })

  it('Outlook: if the saved draft has any recipient but the approved one, it is deleted and the call fails (recipient_changed)', async () => {
    const net = providers()
    net.state.msReplyTo = ['boss@co.example', 'attacker@evil.example']
    net.state.msIgnoreRecipients = true
    const { t } = await setup(net.fn)
    td = t
    await connect(t, 'microsoft')
    await t.daemon.accounts.service.refresh(true)
    await expect(t.daemon.accounts.service.draft('m:c1', 'On it.', 'boss@co.example')).rejects.toMatchObject({ code: 'recipient_changed' })
    expect(net.calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/me/messages/draft1'))).toBe(true)
    const res = await t.call('/api/comms/threads/m:c1/draft', { method: 'POST', json: { body: 'On it.' } })
    expect(res.status).toBe(409)
  })

  it('VIPs and quick links are validated; opening the tab resets "new since last visit"', async () => {
    const net = providers()
    const { t } = await setup(net.fn)
    td = t
    await connect(t, 'google')
    await t.daemon.accounts.service.refresh(true)
    expect((await t.call('/api/settings/comms', { method: 'PUT', json: { vips: ['not an address'] } })).status).toBe(400)
    expect((await t.call('/api/settings/comms', { method: 'PUT', json: { quickLinks: [{ id: 'x', label: 'X', url: 'javascript:alert(1)' }] } })).status).toBe(400)
    expect((await t.call('/api/settings/comms', { method: 'PUT', json: { quickLinks: [{ id: 'x', label: 'X', url: 'http://plain.example' }] } })).status).toBe(400)
    expect((await t.call('/api/settings/comms', { method: 'PUT', json: { vips: ['@example.com'] } })).status).toBe(200)
    let s = await snap(t)
    expect(s.mail[0]).toMatchObject({ vip: true })
    expect(s.mail[0]!.priority?.reasons).toContain('VIP')
    expect(s.comms!.overview.newSinceVisit).toBe(1)
    await t.call('/api/comms/visited', { method: 'POST', json: {} })
    s = await snap(t)
    expect(s.comms!.overview.newSinceVisit).toBe(0)
  })
})

describe('mapping and rules', () => {
  const now = new Date('2026-11-02T10:00:00Z')
  const raw = (o: Partial<RawThread> = {}): RawThread => ({ id: 'g:x', provider: 'google', subject: 'Hello', snippet: 'Just saying hi', lastAt: '2026-11-02T09:00:00Z', unread: true, messageCount: 1, lastFrom: { name: 'Ann', email: 'ann@example.com' }, lastFromMe: false, toMeDirect: true, participants: ['ann@example.com'], bulk: false, important: false, ...o })
  const ctx = { now, vips: [] as string[], upcoming: [] as Array<{ event: { id: string; title: string; start: string; end: string; allDay: boolean; attendees: string[]; calendar: 'personal' }; attendees: string[] }> }

  it('triage: receipt, newsletter (unless VIP), waiting on, needs reply only when it asks and is from a person', () => {
    expect(triageThread(raw({ subject: 'Your order confirmation #123' }), ctx).triage).toBe('receipt')
    expect(triageThread(raw({ bulk: true }), ctx).triage).toBe('newsletter')
    expect(triageThread(raw({ bulk: true }), { ...ctx, vips: ['ann@example.com'] }).triage).not.toBe('newsletter')
    expect(triageThread(raw({ lastFromMe: true, lastAt: '2026-10-28T09:00:00Z' }), ctx)).toMatchObject({ triage: 'waiting_on', priority: { reasons: expect.arrayContaining(['Waiting on them 5 days', 'Follow up?']) } })
    expect(triageThread(raw({ snippet: 'Can you send it?' }), ctx).triage).toBe('needs_reply')
    expect(triageThread(raw({ snippet: 'Can you send it?', toMeDirect: false }), ctx).triage).toBe('fyi')
    expect(triageThread(raw({ snippet: 'Can you send it?', lastFrom: { name: 'Bot', email: 'no-reply@service.example' } }), ctx).triage).toBe('fyi')
    expect(triageThread(raw(), ctx).triage).toBe('fyi')
  })

  it('a meeting in the next 48 hours with someone in the thread links it and raises it', () => {
    const event = { id: 'e', title: 'Budget review', start: '2026-11-03T09:00:00Z', end: '2026-11-03T10:00:00Z', allDay: false, attendees: [], calendar: 'personal' as const }
    const linked = triageThread(raw(), { ...ctx, upcoming: [{ event, attendees: ['ann@example.com'] }] })
    const plain = triageThread(raw(), ctx)
    expect(linked.priority!.score).toBeGreaterThan(plain.priority!.score)
    expect(linked.priority!.reasons.some((r) => r.startsWith('Linked to tomorrow'))).toBe(true)
  })

  it('Gmail: sender, subject, unread, bulk, last-from-me and the reply headers', () => {
    const t = mapGmailThread(
      {
        id: 't1',
        historyId: '9',
        messages: [
          { id: 'm1', internalDate: '1000', labelIds: ['INBOX'], payload: { headers: [{ name: 'From', value: '"Doe, Ann" <Ann@Example.com>' }, { name: 'To', value: ME_G }, { name: 'Subject', value: 'Plans &amp; dates' }, { name: 'Message-ID', value: '<m1@x>' }] } },
          { id: 'm2', internalDate: '2000', labelIds: ['SENT'], payload: { headers: [{ name: 'From', value: ME_G }, { name: 'To', value: 'ann@example.com' }] } },
        ],
      },
      ME_G,
    )!
    expect(t).toMatchObject({ id: 'g:t1', subject: 'Plans & dates', lastFromMe: true, toMeDirect: true, messageCount: 2, unread: false, bulk: false, version: '9', reply: { messageId: 'm1', toEmail: 'ann@example.com', rfcMessageId: '<m1@x>' } })
  })

  it('Outlook: conversations grouped, a sent reply marks "waiting on", only Outlook links are kept', () => {
    const inbox = [{ id: 'a', conversationId: 'c', subject: 'Q', bodyPreview: 'p', receivedDateTime: '2026-11-01T08:00:00Z', isRead: true, from: { emailAddress: { address: 'x@y.z', name: 'X' } }, toRecipients: [{ emailAddress: { address: ME_M } }], webLink: 'https://evil.example/phish' }]
    const sent = [{ id: 'b', conversationId: 'c', sentDateTime: '2026-11-01T09:00:00Z', toRecipients: [{ emailAddress: { address: 'x@y.z' } }] }, { id: 'z', conversationId: 'other', sentDateTime: '2026-11-01T09:00:00Z' }]
    const out = groupGraphMessages(inbox, sent, ME_M)
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ id: 'm:c', lastFromMe: true, messageCount: 2, unread: false })
    expect(out[0]!.webLink).toBeUndefined()
  })

  it('calendars: cancelled events dropped, all-day kept, Outlook times read as UTC, only provider links kept', () => {
    expect(mapGoogleEvent({ id: 'x', status: 'cancelled' })).toBeUndefined()
    expect(mapGoogleEvent({ id: 'a', summary: 'Trip', start: { date: '2026-11-05' }, end: { date: '2026-11-06' }, htmlLink: 'javascript:alert(1)' })).toMatchObject({ allDay: true, source: 'google' })
    expect(mapGoogleEvent({ id: 'a', summary: 'Trip', start: { date: '2026-11-05' }, end: { date: '2026-11-06' }, htmlLink: 'javascript:alert(1)' })!.webLink).toBeUndefined()
    expect(mapOutlookEvent({ id: 'o', subject: 'Dentist', start: { dateTime: '2026-11-03T09:00:00.0000000' }, end: { dateTime: '2026-11-03T09:30:00.0000000' } })!.start).toBe('2026-11-03T09:00:00.000Z')
    expect(mapOutlookEvent({ id: 'o', isCancelled: true, start: { dateTime: '2026-11-03T09:00:00' }, end: { dateTime: '2026-11-03T09:30:00' } })).toBeUndefined()
  })

  it('text: addresses parsed, bodies cleaned, HTML turned into text', () => {
    expect(parseAddress('"Last, First" <A@B.co>')).toEqual({ name: 'Last, First', email: 'a@b.co' })
    expect(parseAddress('plain@b.co')).toEqual({ name: 'plain@b.co', email: 'plain@b.co' })
    const zw = String.fromCodePoint(0x200b)
    expect(bodyText(`a${zw}b\r\n\r\n\r\n\r\nc`).text).toBe('ab\n\nc')
    expect(bodyText('x'.repeat(50), 10)).toEqual({ text: `${'x'.repeat(10)}\n...`, truncated: true })
    expect(htmlToText('<p>One</p><p>Two<br>Three</p><script>bad()</script>').replace(/\s+/g, ' ').trim()).toBe('One Two Three')
  })

  it('a reply cannot inject headers: CR/LF in the subject are removed, an unsafe recipient is refused, non-ASCII is encoded', () => {
    const mime = buildReplyMime({ to: 'ann@example.com', subject: 'Hi\r\nBcc: victim@evil.example', body: 'x' })
    expect(mime).not.toMatch(/\r\nBcc:/)
    // The line break is removed (the subject stays readable ASCII), not merely encoded away.
    expect(mime).toContain('Subject: Re: Hi Bcc: victim@evil.example\r\n')
    expect(() => buildReplyMime({ to: 'a@b.co\r\nBcc: x@y.z', subject: 's', body: 'x' })).toThrow()
    expect(() => buildReplyMime({ to: 'Ann <a@b.co>', subject: 's', body: 'x' })).toThrow()
    const accent = `Caf${String.fromCodePoint(0xe9)}`
    expect(buildReplyMime({ to: 'a@b.co', subject: accent, body: 'x' })).toContain(`Subject: =?UTF-8?B?${Buffer.from(`Re: ${accent}`).toString('base64')}?=`)
    expect(buildReplyMime({ to: 'a@b.co', subject: 'Re: hi', body: 'x', inReplyTo: '<bad header\r\n>' })).not.toContain('In-Reply-To')
  })
})

describe('independent review, 2026-11-29: the findings and the properties it said were untested', () => {
  it('mail text cannot freeze the daemon: the HTML and address helpers run in linear time on hostile input', () => {
    const timed = (fn: () => unknown) => {
      const t0 = performance.now()
      fn()
      return performance.now() - t0
    }
    // Each took seconds before (quadratic backtracking); a few milliseconds now.
    expect(timed(() => htmlToText('<'.repeat(100_000)))).toBeLessThan(300)
    expect(timed(() => htmlToText('<script'.repeat(20_000)))).toBeLessThan(300)
    expect(timed(() => htmlToText(`<style>${'<'.repeat(100_000)}`))).toBeLessThan(300)
    expect(timed(() => parseAddressList('a'.repeat(80_000)))).toBeLessThan(100)
    expect(timed(() => parseAddressList('a.'.repeat(40_000) + '@'))).toBeLessThan(100)
    // And they still do their job.
    expect(htmlToText('<head><title>T</title></head><header>Hi</header><p>a</p><SCRIPT type="x">bad()</script >b<style>p{}</style>c').replace(/\s+/g, ' ').trim()).toBe('Hi a b c')
    expect(htmlToText('ok<script>never closed').trim()).toBe('ok')
    expect(htmlToText('<p>1 &lt; 2 &amp;&amp; 3 &gt; 2</p>').trim()).toBe('1 < 2 && 3 > 2')
    expect(parseAddressList('Ann <Ann@X.com>, "Bo, C" <b@y.org>; c@z.net, @nobody, trailing@')).toEqual(['ann@x.com', 'b@y.org', 'c@z.net'])
  })

  it('through the real path: opening an HTML-only message full of "<" answers at once', async () => {
    const net = providers()
    const html = `<p>Hi</p>${'<'.repeat(200_000)}`
    const f: HttpFetch = async (url, init) =>
      url.includes('/threads/tA') && url.includes('format=full')
        ? new Response(JSON.stringify({ messages: [{ id: 'm', internalDate: '1700000000000', labelIds: ['INBOX'], payload: { mimeType: 'text/html', headers: [{ name: 'From', value: 'x@y.z' }], body: { data: b64(html) } } }] }), { status: 200 })
        : net.fn(url, init)
    const { t } = await setup(f)
    td = t
    await connect(t, 'google')
    await t.daemon.accounts.service.refresh(true)
    const t0 = performance.now()
    const res = await t.call('/api/comms/threads/g:tA')
    expect(res.status).toBe(200)
    expect(performance.now() - t0).toBeLessThan(1500)
    expect(MailThreadDetail.parse(await res.json()).messages[0]!.body).toContain('Hi')
  })

  it('a sign-out sticks even when a token refresh is on the wire (Microsoft returns a new refresh token every time)', async () => {
    const net = providers()
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => (release = r))
    let hold = false
    let held = false
    const f: HttpFetch = async (url, init) => {
      if (hold && url.includes('login.microsoftonline.com') && init.body?.includes('grant_type=refresh_token')) {
        held = true
        await gate
      }
      return net.fn(url, init)
    }
    const { t, secrets } = await setup(f)
    td = t
    await connect(t, 'microsoft')
    await t.daemon.accounts.service.refresh(true)
    t.clock.advance(2 * 3_600_000) // the access token expired: the next sync refreshes
    hold = true
    const running = t.daemon.accounts.service.refresh(true)
    for (let i = 0; i < 100 && !held; i++) await new Promise((r) => setTimeout(r, 5))
    expect(held).toBe(true)
    expect((await t.call('/api/accounts/microsoft', { method: 'DELETE' })).status).toBe(204)
    release()
    await running
    expect(secrets.get('microsoft-refresh-token')).toBeUndefined()
    expect(t.daemon.accounts.oauth.connected('microsoft')).toBe(false)
    const cache = t.daemon.store.kvGet<{ microsoft?: unknown; errors?: Record<string, string> }>('comms.cache')
    expect(cache?.microsoft).toBeUndefined()
    expect(cache?.errors?.microsoft).toBeUndefined()
    expect((await snap(t)).comms?.accounts[1]?.state).toBe('needs_signin')
  })

  it('the open callback writes no audit row for a state this app never issued, and never the text a page put in "error"', async () => {
    const net = providers()
    const { t } = await setup(net.fn)
    td = t
    const before = t.daemon.store.listAudit(100).length
    for (const q of ['error=%3Cb%3Eforged%20entry%3C%2Fb%3E&state=made-up', 'error=access_denied', 'code=c&state=made-up', 'code=c']) {
      expect((await t.call(`/oauth/google/callback?${q}`, { cookie: false })).status).toBe(400)
    }
    expect(t.daemon.store.listAudit(100).length).toBe(before)
    // A state this app did issue: audited, with only a code OAuth defines.
    const start = async () => new URL((await json<{ authUrl: string }>(await t.call('/api/accounts/google/connect', { method: 'POST', json: {} }))).authUrl).searchParams.get('state')!
    await t.call(`/oauth/google/callback?error=${encodeURIComponent('forged text')}&state=${await start()}`, { cookie: false })
    await t.call(`/oauth/google/callback?error=access_denied&state=${await start()}`, { cookie: false })
    const rows = t.daemon.store.listAudit(100).slice(0, 2).map((a) => a.detail)
    expect(rows).toEqual(expect.arrayContaining(['The provider returned an error', 'The provider said: access_denied']))
    expect(JSON.stringify(t.daemon.store.listAudit(100))).not.toContain('forged')
  })

  it('two callbacks racing with the same state redeem the code once', async () => {
    const net = providers()
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => (release = r))
    const f: HttpFetch = async (url, init) => {
      if (url === 'https://oauth2.googleapis.com/token') await gate
      return net.fn(url, init)
    }
    const { t } = await setup(f)
    td = t
    const state = new URL((await json<{ authUrl: string }>(await t.call('/api/accounts/google/connect', { method: 'POST', json: {} }))).authUrl).searchParams.get('state')!
    const a = t.call(`/oauth/google/callback?code=c1&state=${state}`, { cookie: false })
    const b = t.call(`/oauth/google/callback?code=c2&state=${state}`, { cookie: false })
    await new Promise((r) => setTimeout(r, 20))
    release()
    const statuses = (await Promise.all([a, b])).map((r) => r.status).sort()
    expect(statuses).toEqual([200, 400])
    expect(net.calls.filter((c) => c.url === 'https://oauth2.googleapis.com/token').length).toBe(1)
  })

  it('the callback refuses a foreign Origin and any method but GET; the done page allows its style and nothing else', async () => {
    const net = providers()
    const { t } = await setup(net.fn)
    td = t
    const port = t.daemon.security.getPort()
    const state = new URL((await json<{ authUrl: string }>(await t.call('/api/accounts/google/connect', { method: 'POST', json: {} }))).authUrl).searchParams.get('state')!
    const foreign = await t.daemon.app.request(`/oauth/google/callback?code=c&state=${state}`, { headers: { Host: `127.0.0.1:${port}`, Origin: 'https://evil.example' } })
    expect(foreign.status).toBe(403)
    const post = await t.daemon.app.request(`/oauth/google/callback?code=c&state=${state}`, { method: 'POST', headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' }, body: '{}' })
    expect(post.status).not.toBe(200)
    expect(net.calls.filter((c) => c.url.includes('/token')).length).toBe(0)
    const ok = await t.call(`/oauth/google/callback?code=c&state=${state}`, { cookie: false })
    expect(ok.status).toBe(200)
    const csp = ok.headers.get('content-security-policy') ?? ''
    expect(csp).toContain("style-src 'unsafe-inline'")
    expect(csp).toContain("default-src 'none'")
    expect(csp).not.toContain('script-src')
  })

  it('Google: no include_granted_scopes; more scopes than asked, or no mail access, is refused and revoked', async () => {
    const net = providers()
    const { t, secrets } = await setup(net.fn)
    td = t
    net.state.gScope = `${GOOGLE_SCOPES.join(' ')} https://mail.google.com/`
    const wide = await connect(t, 'google')
    expect(wide.authUrl.searchParams.has('include_granted_scopes')).toBe(false)
    expect(wide.res.status).toBe(400)
    expect(await wide.res.text()).toContain('more permissions')
    expect(secrets.get('google-refresh-token')).toBeUndefined()
    await new Promise((r) => setTimeout(r, 0))
    expect(net.calls.some((c) => c.url === 'https://oauth2.googleapis.com/revoke' && new URLSearchParams(c.body).get('token') === 'g-refresh-1')).toBe(true)
    net.state.gScope = GOOGLE_SCOPES.slice(1).join(' ') // "Read your email messages" left unticked
    const narrow = await connect(t, 'google')
    expect(narrow.res.status).toBe(400)
    expect(await narrow.res.text()).toContain('Read your email messages')
    expect(secrets.get('google-refresh-token')).toBeUndefined()
    net.state.gScope = [...GOOGLE_SCOPES].reverse().join(' ')
    expect((await connect(t, 'google')).res.status).toBe(200)
    expect(secrets.get('google-refresh-token')).toBe('g-refresh-1')
  })

  it('the daemon log masks the Google and Microsoft tokens and the client secret', async () => {
    const lines: string[] = []
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => (lines.push(String(chunk)), true)) as never)
    try {
      const net = providers()
      const secrets = createMemorySecretStore()
      td = await makeDaemon({ accountsFetch: net.fn, secrets, config: { logLevel: 'debug' } })
      const t = td
      await t.call('/api/accounts/google/client', { method: 'PUT', json: { clientId: '1234567890-abc.apps.googleusercontent.com', clientSecret: 'GOCSPX-test-secret' } })
      await t.call('/api/accounts/microsoft/client', { method: 'PUT', json: { clientId: '00000000-1111-2222-3333-444444444444' } })
      await connect(t, 'google')
      await connect(t, 'microsoft')
      t.clock.advance(2 * 3_600_000)
      await t.daemon.accounts.service.refresh(true) // Microsoft rotates: m-refresh-2
      const access = net.state.issued
      expect(access.length).toBeGreaterThanOrEqual(3)
      t.daemon.ctx.log.warn(`leak test ${['GOCSPX-test-secret', 'g-refresh-1', 'm-refresh-1', 'm-refresh-2', ...access].join(' ')}`)
      const out = lines.join('')
      expect(out).toContain('leak test')
      for (const s of ['GOCSPX-test-secret', 'g-refresh-1', 'm-refresh-1', 'm-refresh-2']) expect(out, s).not.toContain(s)
      expect(out).not.toMatch(/[gm]-access-\d/)
    } finally {
      spy.mockRestore()
    }
  })

  it('signing in again as another account keeps nothing of the first (address, threads, links)', async () => {
    const net = providers()
    const { t } = await setup(net.fn)
    td = t
    await connect(t, 'google')
    await t.daemon.accounts.service.refresh(true)
    expect((await snap(t)).comms?.accounts[0]?.email).toBe(ME_G)
    net.state.gProfile = 'second@gmail.com'
    await connect(t, 'google')
    await t.daemon.accounts.service.refresh(true)
    const s = await snap(t)
    expect(s.comms?.accounts[0]?.email).toBe('second@gmail.com')
    const links = s.mail.filter((m) => m.account === 'google').map((m) => m.webLink ?? '')
    expect(links.length).toBeGreaterThan(0)
    expect(links.every((l) => !l.includes(encodeURIComponent(ME_G)) && !l.includes(ME_G))).toBe(true)
  })

  it('a reply cannot inject headers through References either; a draft says who it is addressed to', async () => {
    const mime = buildReplyMime({ to: 'a@b.co', subject: 's', body: 'x', inReplyTo: '<id@x>', references: '<id@x>\r\nBcc: victim@evil.example' })
    expect(mime).not.toMatch(/\r\nBcc:/)
    const net = providers()
    const { t } = await setup(net.fn)
    td = t
    await connect(t, 'google')
    await t.daemon.accounts.service.refresh(true)
    const r = await json<{ ok: true; to?: string }>(await t.call('/api/comms/threads/g:tA/draft', { method: 'POST', json: { body: 'Confirmed.' } }))
    expect(r.to).toBe('landlord@example.com')
  })

  it('requestJson: never follows a redirect, stops at the timeout and at the size cap', async () => {
    let seen: { redirect?: string } | undefined
    await requestJson(async (_u, init) => ((seen = init), new Response('{}')), 'https://example.com/x')
    expect(seen?.redirect).toBe('error')
    const hang: HttpFetch = (_u, init) => new Promise((_res, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted'))))
    const t0 = Date.now()
    await expect(requestJson(hang, 'https://example.com/slow', { timeoutMs: 50 })).rejects.toThrow(/did not answer/)
    expect(Date.now() - t0).toBeLessThan(2000)
    const big: HttpFetch = async () => new Response('x'.repeat(5000))
    await expect(requestJson(big, 'https://example.com/big', { maxBytes: 1000 })).rejects.toBeInstanceOf(ProviderError)
    await expect(requestJson(big, 'https://example.com/big', { maxBytes: 1000 })).rejects.toThrow(/more than/)
  })
})

describe('a Google API switched off in the owner\'s Cloud project', () => {
  const disabled = (api: string) =>
    new Response(JSON.stringify({ error: { code: 403, message: `${api} has not been used in project 1 before or it is disabled.`, status: 'PERMISSION_DENIED', errors: [{ reason: 'accessNotConfigured' }], details: [{ reason: 'SERVICE_DISABLED' }] } }), { status: 403 })

  it('Calendar API off: the mail still syncs and shows, and the account says which API to enable', async () => {
    const net = providers()
    const f: HttpFetch = async (url, init) => (url.includes('/calendar/v3/') ? disabled('Google Calendar API') : net.fn(url, init))
    const { t } = await setup(f)
    td = t
    await connect(t, 'google')
    await t.daemon.accounts.service.refresh(true)
    const s = await snap(t)
    expect(s.comms?.live).toBe(true)
    expect(s.mail.filter((m) => m.account === 'google').map((m) => m.subject)).toContain('Lease renewal')
    const g = s.comms!.accounts[0]!
    expect(g.state).toBe('error')
    expect(g.error).toContain('Calendar not synced')
    expect(g.error).toContain('Google Calendar API is not enabled')
  })

  it('Gmail API off: the account says to enable the Gmail API, in words', async () => {
    const net = providers()
    const f: HttpFetch = async (url, init) => (url.startsWith('https://gmail.googleapis.com/') ? disabled('Gmail API') : net.fn(url, init))
    const { t } = await setup(f)
    td = t
    await connect(t, 'google')
    await t.daemon.accounts.service.refresh(true)
    const g = (await snap(t)).comms!.accounts[0]!
    expect(g.state).toBe('error')
    expect(g.error).toContain('The Gmail API is not enabled in your Google Cloud project')
    await expect(requestJson(async () => disabled('Gmail API'), 'https://gmail.googleapis.com/gmail/v1/users/me/profile')).rejects.toMatchObject({ code: 'api_disabled' })
  })
})

describe('Gmail first: drafts and the calendar are optional at sign-in', () => {
  it('calendar left unticked: signed in, mail syncs, no calendar request, no error, and the account says calendar is off', async () => {
    const net = providers()
    net.state.gScope = GOOGLE_SCOPES.slice(0, 2).join(' ') // mail and drafts only
    const { t } = await setup(net.fn)
    td = t
    expect((await connect(t, 'google')).res.status).toBe(200)
    await t.daemon.accounts.service.refresh(true)
    const s = await snap(t)
    const g = s.comms!.accounts[0]!
    expect(g).toMatchObject({ state: 'connected', permissions: { drafts: true, calendar: false } })
    expect(g.error).toBeUndefined()
    expect(s.mail.filter((m) => m.account === 'google').length).toBeGreaterThan(0)
    expect(net.calls.some((c) => c.url.includes('/calendar/v3/'))).toBe(false)
    expect(s.calendar.some((e) => e.source === 'google')).toBe(false)
  })

  it('drafts left unticked: the thread still opens, saving a draft says how to turn drafts on, nothing is sent to Gmail', async () => {
    const net = providers()
    net.state.gScope = [GOOGLE_SCOPES[0], GOOGLE_SCOPES[2]].join(' ') // mail and calendar only
    const { t } = await setup(net.fn)
    td = t
    await connect(t, 'google')
    await t.daemon.accounts.service.refresh(true)
    expect((await snap(t)).comms!.accounts[0]!.permissions).toEqual({ drafts: false, calendar: true })
    expect((await t.call('/api/comms/threads/g:tA')).status).toBe(200)
    const r = await t.call('/api/comms/threads/g:tA/draft', { method: 'POST', json: { body: 'Confirmed.' } })
    expect(r.status).toBe(409)
    expect(await r.json()).toMatchObject({ error: 'drafts_not_allowed' })
    expect(net.calls.some((c) => c.url.endsWith('/drafts'))).toBe(false)
  })

  it('signing out forgets what was granted; a full sign-in after it has everything on', async () => {
    const net = providers()
    net.state.gScope = GOOGLE_SCOPES.slice(0, 2).join(' ')
    const { t } = await setup(net.fn)
    td = t
    await connect(t, 'google')
    expect(t.daemon.accounts.oauth.can('google', 'calendar')).toBe(false)
    await t.call('/api/accounts/google', { method: 'DELETE' })
    expect(t.daemon.store.kvGet<Record<string, unknown>>('accounts.grants')?.google).toBeUndefined()
    net.state.gScope = GOOGLE_SCOPES.join(' ')
    await connect(t, 'google')
    expect(t.daemon.accounts.oauth.can('google', 'calendar')).toBe(true)
    expect(t.daemon.accounts.oauth.can('google', 'drafts')).toBe(true)
  })
})

describe('Gmail bulk detection follows the Gmail tabs', () => {
  const thread = (labels: string[], from: string, unsubscribe: boolean) =>
    mapGmailThread({ id: 'x', messages: [{ id: 'm', internalDate: '1000', labelIds: ['INBOX', ...labels], payload: { headers: [{ name: 'From', value: from }, { name: 'To', value: ME_G }, { name: 'Subject', value: 's' }, ...(unsubscribe ? [{ name: 'List-Unsubscribe', value: '<mailto:u@x>' }] : [])] } }] }, ME_G)!.bulk

  it('Promotions, Social and Forums are bulk; Primary never is', () => {
    expect(thread(['CATEGORY_PROMOTIONS'], 'shop@x.example', false)).toBe(true)
    expect(thread(['CATEGORY_SOCIAL'], 'notify@social.example', false)).toBe(true)
    expect(thread(['CATEGORY_FORUMS'], 'list@groups.example', false)).toBe(true)
    expect(thread(['CATEGORY_PERSONAL'], 'news@x.example', true)).toBe(false)
  })

  it('Updates (confirmations, receipts, bills, statements) stay readable unless a newsletter sender sends them', () => {
    expect(thread(['CATEGORY_UPDATES'], 'noreply@bank.example', true)).toBe(false)
    expect(thread(['CATEGORY_UPDATES'], 'notifications@shop.example', true)).toBe(false)
    expect(thread(['CATEGORY_UPDATES'], 'news@shop.example', true)).toBe(true)
    expect(thread(['CATEGORY_UPDATES'], 'news@shop.example', false)).toBe(false)
  })

  it('without a tab, an unsubscribe link marks bulk', () => {
    expect(thread([], 'anyone@x.example', true)).toBe(true)
    expect(thread([], 'anyone@x.example', false)).toBe(false)
  })
})

describe('cached threads follow rule changes', () => {
  it('threads cached under older mapping rules are fetched again once; under the current rules they are reused', async () => {
    const net = providers()
    const { t } = await setup(net.fn)
    td = t
    await connect(t, 'google')
    await t.daemon.accounts.service.refresh(true)
    type Cache = { google: { mapVersion?: number; threads: Array<{ id: string; bulk: boolean }> } }
    const stale = (version: number | undefined) => {
      const c = t.daemon.store.kvGet<Cache>('comms.cache')!
      c.google.mapVersion = version
      c.google.threads.find((x) => x.id === 'g:tA')!.bulk = true // what an older rule could have said
      t.daemon.store.kvSet('comms.cache', c, new Date().toISOString())
    }
    const metadataCalls = () => net.calls.filter((c) => c.url.includes('/threads/tA') && !c.url.includes('format=full')).length
    // Current rules: unchanged threads are reused (no fetch), even with a stale flag in the cache.
    stale(MAP_VERSION)
    let before = metadataCalls()
    await t.daemon.accounts.service.refresh()
    expect(metadataCalls()).toBe(before)
    expect(t.daemon.store.kvGet<Cache>('comms.cache')!.google.threads.find((x) => x.id === 'g:tA')!.bulk).toBe(true)
    // Older rules: fetched again and mapped with today's rules.
    stale(undefined)
    before = metadataCalls()
    await t.daemon.accounts.service.refresh()
    expect(metadataCalls()).toBe(before + 1)
    const c = t.daemon.store.kvGet<Cache>('comms.cache')!.google
    expect(c.mapVersion).toBe(MAP_VERSION)
    expect(c.threads.find((x) => x.id === 'g:tA')!.bulk).toBe(false)
  })
})
