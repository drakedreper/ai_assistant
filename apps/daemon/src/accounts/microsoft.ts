import type { CalendarEvent, MailMessage } from '@ai-assistant/shared'
import { safeHttpUrl } from '../world/fetch'
import { ProviderError, requestJson, type HttpFetch } from './http'
import { bodyText, oneLineText } from './text'
import type { RawThread } from './types'

/**
 * Outlook.com through Microsoft Graph, read-only plus drafts. Mail sync: the newest 50 inbox messages and 25 sent ones,
 * grouped by conversation (two requests per sync, no bodies). Calendar: calendarView from yesterday to two weeks ahead,
 * in UTC. Bodies are fetched as plain text (Prefer: outlook.body-content-type="text") only when a thread is opened.
 */

const GRAPH = 'https://graph.microsoft.com/v1.0'

type GAddr = { emailAddress?: { name?: string; address?: string } }
type GMsg = {
  id?: string
  conversationId?: string
  subject?: string
  bodyPreview?: string
  receivedDateTime?: string
  sentDateTime?: string
  isRead?: boolean
  isDraft?: boolean
  importance?: string
  flag?: { flagStatus?: string }
  webLink?: string
  inferenceClassification?: string
  from?: GAddr
  toRecipients?: GAddr[]
  ccRecipients?: GAddr[]
  replyTo?: GAddr[]
  body?: { contentType?: string; content?: string }
}

const addr = (a?: GAddr): { name: string; email: string } => {
  const email = (a?.emailAddress?.address ?? '').toLowerCase()
  return { name: oneLineText(a?.emailAddress?.name, 120) || email || 'Unknown sender', email }
}

export async function microsoftProfile(f: HttpFetch, token: string): Promise<string> {
  const me = await requestJson<{ mail?: string | null; userPrincipalName?: string }>(f, `${GRAPH}/me?$select=mail,userPrincipalName`, { bearer: token })
  return (me.mail ?? me.userPrincipalName ?? '').toLowerCase()
}

const SELECT = 'id,conversationId,subject,bodyPreview,receivedDateTime,sentDateTime,isRead,isDraft,importance,flag,webLink,inferenceClassification,from,toRecipients,ccRecipients,replyTo'

/** Group inbox and sent messages into threads. Exported for tests. */
export function groupGraphMessages(inbox: GMsg[], sent: GMsg[], me: string): RawThread[] {
  const byConv = new Map<string, Array<{ m: GMsg; mine: boolean }>>()
  for (const m of inbox) if (m.conversationId && m.id && !m.isDraft) byConv.set(m.conversationId, [...(byConv.get(m.conversationId) ?? []), { m, mine: false }])
  // A sent message only matters for a conversation that is in the inbox window (it marks "waiting on them").
  for (const m of sent) if (m.conversationId && m.id && byConv.has(m.conversationId)) byConv.get(m.conversationId)!.push({ m, mine: true })
  const out: RawThread[] = []
  for (const [conv, items] of byConv) {
    const at = (x: { m: GMsg }) => x.m.receivedDateTime ?? x.m.sentDateTime ?? ''
    items.sort((a, b) => at(a).localeCompare(at(b)))
    const last = items[items.length - 1]!
    const incoming = items.filter((x) => !x.mine)
    const lastIn = incoming[incoming.length - 1]
    if (!lastIn) continue
    const participants = new Set<string>()
    for (const { m } of items) for (const a of [m.from, ...(m.toRecipients ?? []), ...(m.ccRecipients ?? [])]) {
      const e = addr(a).email
      if (e && e !== me) participants.add(e)
    }
    const link = safeHttpUrl(lastIn.m.webLink)
    // The reply address is the message's first Reply-To when it has one, else its sender. outlookCreateDraft addresses the
    // draft to this one address explicitly (createReply alone would address every Reply-To address).
    const replyTo = addr(lastIn.m.replyTo?.find((a) => a.emailAddress?.address) ?? lastIn.m.from).email
    out.push({
      id: `m:${conv}`,
      provider: 'microsoft',
      subject: oneLineText(items[0]!.m.subject, 200) || '(no subject)',
      snippet: oneLineText(last.m.bodyPreview, 240),
      lastAt: new Date(at(last) || Date.now()).toISOString(),
      unread: incoming.some((x) => x.m.isRead === false),
      messageCount: items.length,
      lastFrom: last.mine ? { name: 'You', email: me } : addr(last.m.from),
      lastFromMe: last.mine,
      toMeDirect: (lastIn.m.toRecipients ?? []).some((a) => addr(a).email === me),
      participants: [...participants].slice(0, 30),
      bulk: incoming.every((x) => x.m.inferenceClassification === 'other'),
      important: incoming.some((x) => x.m.importance === 'high' || x.m.flag?.flagStatus === 'flagged'),
      ...(link && /^https:\/\/(outlook\.live\.com|outlook\.office\.com|outlook\.office365\.com)\//.test(link) ? { webLink: link } : {}),
      ...(lastIn.m.id && replyTo ? { reply: { messageId: lastIn.m.id, toEmail: replyTo } } : {}),
    })
  }
  return out.sort((a, b) => b.lastAt.localeCompare(a.lastAt))
}

export async function syncOutlookMail(f: HttpFetch, token: string, me: string): Promise<RawThread[]> {
  const [inbox, sent] = await Promise.all([
    requestJson<{ value?: GMsg[] }>(f, `${GRAPH}/me/mailFolders/inbox/messages?$top=50&$orderby=receivedDateTime desc&$select=${SELECT}`, { bearer: token }),
    requestJson<{ value?: GMsg[] }>(f, `${GRAPH}/me/mailFolders/sentitems/messages?$top=25&$orderby=sentDateTime desc&$select=${SELECT}`, { bearer: token }),
  ])
  return groupGraphMessages(inbox.value ?? [], sent.value ?? [], me)
}

export async function outlookThreadMessages(f: HttpFetch, token: string, me: string, conversationId: string): Promise<MailMessage[]> {
  const filter = `conversationId eq '${conversationId.replace(/'/g, "''")}'`
  const r = await requestJson<{ value?: GMsg[] }>(f, `${GRAPH}/me/messages?$filter=${encodeURIComponent(filter)}&$top=25&$select=id,from,toRecipients,receivedDateTime,sentDateTime,body,isDraft`, {
    bearer: token,
    headers: { Prefer: 'outlook.body-content-type="text"' },
    maxBytes: 8 * 1024 * 1024,
  })
  return (r.value ?? [])
    .filter((m) => m.id && !m.isDraft)
    .sort((a, b) => (a.receivedDateTime ?? a.sentDateTime ?? '').localeCompare(b.receivedDateTime ?? b.sentDateTime ?? ''))
    .map((m) => {
      const from = addr(m.from)
      const body = bodyText(m.body?.content ?? '')
      return { id: m.id!, from: from.name, fromEmail: from.email, to: (m.toRecipients ?? []).map((a) => addr(a).email).filter(Boolean), sentAt: new Date(m.receivedDateTime ?? m.sentDateTime ?? 0).toISOString(), body: body.text, ...(body.truncated ? { truncated: true } : {}), fromMe: from.email === me }
    })
}

/**
 * A reply draft in Outlook (createReply puts the text above the quoted message). Never sent. The draft is addressed to
 * `to` alone (the address the owner saw and approved), never to whatever Reply-To list the sender chose: createReply
 * would address every Reply-To address. If Outlook answers with any other recipients, the draft is deleted and this fails.
 */
export async function outlookCreateDraft(f: HttpFetch, token: string, messageId: string, text: string, to: string): Promise<{ webLink?: string; to: string }> {
  const d = await requestJson<{ id?: string; webLink?: string; toRecipients?: Array<{ emailAddress?: { address?: string } }> }>(f, `${GRAPH}/me/messages/${encodeURIComponent(messageId)}/createReply`, {
    bearer: token,
    json: { comment: text, message: { toRecipients: [{ emailAddress: { address: to } }] } },
  })
  const got = (d.toRecipients ?? []).map((r) => (r.emailAddress?.address ?? '').trim().toLowerCase())
  if (got.length !== 1 || got[0] !== to.trim().toLowerCase()) {
    if (d.id) await requestJson(f, `${GRAPH}/me/messages/${encodeURIComponent(d.id)}`, { bearer: token, method: 'DELETE' }).catch(() => undefined)
    throw new ProviderError('Outlook addressed the draft to someone other than the approved recipient; it was deleted and nothing was saved.', 409, 'recipient_changed')
  }
  const link = safeHttpUrl(d.webLink)
  return { ...(link && /^https:\/\/(outlook\.live\.com|outlook\.office\.com|outlook\.office365\.com)\//.test(link) ? { webLink: link } : {}), to }
}

type MEvent = { id?: string; subject?: string; isAllDay?: boolean; isCancelled?: boolean; webLink?: string; location?: { displayName?: string }; start?: { dateTime?: string }; end?: { dateTime?: string }; attendees?: Array<{ emailAddress?: { name?: string; address?: string } }> }

export function mapOutlookEvent(e: MEvent): CalendarEvent | undefined {
  if (!e.id || e.isCancelled) return undefined
  // With Prefer: outlook.timezone="UTC" the times come without an offset: they are UTC.
  const iso = (s?: string) => (s ? (/[zZ]|[+-]\d\d:\d\d$/.test(s) ? s : `${s}Z`) : undefined)
  const start = iso(e.start?.dateTime)
  const end = iso(e.end?.dateTime)
  if (!start || !end || Number.isNaN(Date.parse(start)) || Number.isNaN(Date.parse(end))) return undefined
  const link = safeHttpUrl(e.webLink)
  return {
    id: `mc:${e.id}`,
    title: oneLineText(e.subject, 200) || '(no title)',
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
    allDay: e.isAllDay === true,
    ...(e.location?.displayName ? { location: oneLineText(e.location.displayName, 120) } : {}),
    attendees: (e.attendees ?? []).map((a) => oneLineText(a.emailAddress?.name || a.emailAddress?.address, 80)).filter(Boolean).slice(0, 20),
    calendar: 'personal',
    source: 'microsoft',
    ...(link && /^https:\/\/(outlook\.live\.com|outlook\.office\.com|outlook\.office365\.com)\//.test(link) ? { webLink: link } : {}),
  }
}

export async function syncOutlookCalendar(f: HttpFetch, token: string, from: Date, to: Date): Promise<{ events: CalendarEvent[]; attendeeEmails: Record<string, string[]> }> {
  const q = new URLSearchParams({ startDateTime: from.toISOString(), endDateTime: to.toISOString(), $top: '150', $select: 'id,subject,isAllDay,isCancelled,webLink,location,start,end,attendees' })
  const r = await requestJson<{ value?: MEvent[] }>(f, `${GRAPH}/me/calendarView?${q}`, { bearer: token, headers: { Prefer: 'outlook.timezone="UTC"' } })
  const events: CalendarEvent[] = []
  const attendeeEmails: Record<string, string[]> = {}
  for (const e of r.value ?? []) {
    const ev = mapOutlookEvent(e)
    if (!ev) continue
    events.push(ev)
    attendeeEmails[ev.id] = (e.attendees ?? []).map((a) => (a.emailAddress?.address ?? '').toLowerCase()).filter(Boolean)
  }
  return { events, attendeeEmails }
}
