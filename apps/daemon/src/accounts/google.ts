import type { CalendarEvent, MailMessage } from '@ai-assistant/shared'
import { safeHttpUrl } from '../world/fetch'
import { requestJson, type HttpFetch } from './http'
import { bodyText, htmlToText, isHeaderSafeAddress, oneLineText, parseAddress, parseAddressList } from './text'
import type { RawThread } from './types'

/**
 * Gmail and Google Calendar, read-only plus drafts. Mail sync: one threads.list (inbox, last 30 days, 40 threads) and a
 * threads.get (metadata only: headers and snippet, no bodies) for each thread whose historyId changed since last time.
 * Bodies are fetched only when a thread is opened. Calendar: the primary calendar from yesterday to two weeks ahead.
 */

const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me'
const CAL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events'
// Gmail's own tabs decide first: Promotions, Social and Forums are bulk; Primary (CATEGORY_PERSONAL) never is. Updates
// is "confirmations, receipts, bills and statements" (Gmail's words): there only a newsletter-style sender with an
// unsubscribe link counts as bulk, so a bank's or a shop's notice stays readable (treating all of Updates as bulk once
// filed 38 of 40 real threads). Mail without a tab falls back to the List-Unsubscribe header.
const BULK_LABELS = new Set(['CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_FORUMS'])
const NEWSLETTER_SENDER = /^(news|newsletters?|digest|marketing|hello|info|team|offers?|deals|promo(tions)?)([+._-].*)?$/i

function isBulk(labels: Set<string>, msgs: GMessage[], fromEmail: string): boolean {
  if ([...labels].some((l) => BULK_LABELS.has(l))) return true
  if (labels.has('CATEGORY_PERSONAL')) return false
  const unsubscribe = msgs.some((m) => header(m, 'List-Unsubscribe') !== undefined)
  if (labels.has('CATEGORY_UPDATES')) return unsubscribe && NEWSLETTER_SENDER.test(fromEmail.split('@')[0] ?? '')
  return unsubscribe
}

type Header = { name?: string; value?: string }
type GMessage = { id?: string; threadId?: string; labelIds?: string[]; snippet?: string; internalDate?: string; payload?: GPart }
type GPart = { mimeType?: string; headers?: Header[]; body?: { data?: string; size?: number }; parts?: GPart[] }

const header = (m: GMessage, name: string): string | undefined => m.payload?.headers?.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value

export async function googleProfile(f: HttpFetch, token: string): Promise<string> {
  const p = await requestJson<{ emailAddress?: string }>(f, `${GMAIL}/profile`, { bearer: token })
  return (p.emailAddress ?? '').toLowerCase()
}

export const gmailWebLink = (me: string, threadId: string): string => `https://mail.google.com/mail/?authuser=${encodeURIComponent(me)}#all/${encodeURIComponent(threadId)}`

/** Turn one threads.get (metadata) into a RawThread. */
export function mapGmailThread(t: { id?: string; historyId?: string; messages?: GMessage[] }, me: string, listSnippet?: string): RawThread | undefined {
  const msgs = (t.messages ?? []).filter((m) => m.id).sort((a, b) => Number(a.internalDate ?? 0) - Number(b.internalDate ?? 0))
  const last = msgs[msgs.length - 1]
  if (!t.id || !last) return undefined
  const fromMe = (m: GMessage) => (m.labelIds ?? []).includes('SENT') || parseAddress(header(m, 'From')).email === me
  const lastIncoming = [...msgs].reverse().find((m) => !fromMe(m))
  const from = parseAddress(header(last, 'From'))
  const participants = new Set<string>()
  for (const m of msgs) for (const h of ['From', 'To', 'Cc']) for (const a of parseAddressList(header(m, h))) if (a !== me) participants.add(a)
  const labels = new Set(msgs.flatMap((m) => m.labelIds ?? []))
  const replyTo = lastIncoming ? parseAddress(header(lastIncoming, 'Reply-To') ?? header(lastIncoming, 'From')).email : undefined
  return {
    id: `g:${t.id}`,
    provider: 'google',
    subject: oneLineText(header(msgs[0]!, 'Subject'), 200) || '(no subject)',
    snippet: oneLineText(listSnippet ?? last.snippet, 240),
    lastAt: new Date(Number(last.internalDate ?? Date.now())).toISOString(),
    unread: labels.has('UNREAD'),
    messageCount: msgs.length,
    lastFrom: from,
    lastFromMe: fromMe(last),
    toMeDirect: lastIncoming ? parseAddressList(header(lastIncoming, 'To')).includes(me) : false,
    participants: [...participants].slice(0, 30),
    bulk: isBulk(labels, msgs, from.email),
    important: labels.has('IMPORTANT') || labels.has('STARRED'),
    webLink: gmailWebLink(me, t.id),
    ...(lastIncoming && replyTo && isHeaderSafeAddress(replyTo)
      ? { reply: { messageId: lastIncoming.id!, toEmail: replyTo, ...(header(lastIncoming, 'Message-ID') ? { rfcMessageId: header(lastIncoming, 'Message-ID')! } : {}), ...(header(lastIncoming, 'References') ? { references: header(lastIncoming, 'References')! } : {}) } }
      : {}),
    ...(t.historyId ? { version: t.historyId } : {}),
  }
}

/** Inbox threads of the last 30 days. `known` maps thread id to the version already held, so unchanged ones are reused. */
export async function syncGmail(f: HttpFetch, token: string, me: string, known: Map<string, RawThread>): Promise<RawThread[]> {
  const list = await requestJson<{ threads?: Array<{ id?: string; snippet?: string; historyId?: string }> }>(f, `${GMAIL}/threads?${new URLSearchParams({ q: 'in:inbox newer_than:30d', maxResults: '40' })}`, { bearer: token })
  const out: RawThread[] = []
  const todo: Array<{ id: string; snippet?: string }> = []
  for (const t of list.threads ?? []) {
    if (!t.id || !/^[A-Za-z0-9]{1,64}$/.test(t.id)) continue
    const held = known.get(`g:${t.id}`)
    if (held && held.version && held.version === t.historyId) out.push(held)
    else todo.push({ id: t.id, ...(t.snippet ? { snippet: t.snippet } : {}) })
  }
  // A few at a time: Gmail's per-user quota is generous, but there is no reason to burst.
  for (let i = 0; i < todo.length; i += 5) {
    const batch = await Promise.all(
      todo.slice(i, i + 5).map(async ({ id, snippet }) => {
        const q = new URLSearchParams({ format: 'metadata' })
        for (const h of ['From', 'To', 'Cc', 'Subject', 'Date', 'List-Unsubscribe', 'Message-ID', 'References', 'Reply-To']) q.append('metadataHeaders', h)
        const t = await requestJson<{ id?: string; historyId?: string; messages?: GMessage[] }>(f, `${GMAIL}/threads/${id}?${q}`, { bearer: token })
        return mapGmailThread(t, me, snippet)
      }),
    )
    for (const t of batch) if (t) out.push(t)
  }
  return out.sort((a, b) => b.lastAt.localeCompare(a.lastAt))
}

function partText(p: GPart | undefined): { plain?: string; html?: string } {
  if (!p) return {}
  const decode = (d?: string) => (d ? Buffer.from(d, 'base64url').toString('utf8') : '')
  if (p.mimeType === 'text/plain' && p.body?.data) return { plain: decode(p.body.data) }
  if (p.mimeType === 'text/html' && p.body?.data) return { html: decode(p.body.data) }
  const out: { plain?: string; html?: string } = {}
  for (const c of p.parts ?? []) {
    const r = partText(c)
    if (r.plain && !out.plain) out.plain = r.plain
    if (r.html && !out.html) out.html = r.html
  }
  return out
}

/** The messages of a thread, bodies as plain text (an HTML-only message is converted). */
export async function gmailThreadMessages(f: HttpFetch, token: string, me: string, threadId: string): Promise<MailMessage[]> {
  const t = await requestJson<{ messages?: GMessage[] }>(f, `${GMAIL}/threads/${encodeURIComponent(threadId)}?format=full`, { bearer: token, maxBytes: 8 * 1024 * 1024 })
  return (t.messages ?? [])
    .filter((m) => m.id && !(m.labelIds ?? []).includes('DRAFT'))
    .sort((a, b) => Number(a.internalDate ?? 0) - Number(b.internalDate ?? 0))
    .slice(-25)
    .map((m) => {
      const from = parseAddress(header(m, 'From'))
      const { plain, html } = partText(m.payload)
      const body = bodyText(plain ?? (html ? htmlToText(html) : (m.snippet ?? '')))
      return { id: m.id!, from: from.name, fromEmail: from.email, to: parseAddressList(header(m, 'To')), sentAt: new Date(Number(m.internalDate ?? 0)).toISOString(), body: body.text, ...(body.truncated ? { truncated: true } : {}), fromMe: (m.labelIds ?? []).includes('SENT') || from.email === me }
    })
}

/** RFC 2047 for a header value that is not plain ASCII. CR and LF are removed first (no header injection). */
function encodeHeader(v: string): string {
  const clean = v.replace(/[\r\n]+/g, ' ').trim()
  // eslint-disable-next-line no-control-regex
  return /^[\x20-\x7e]*$/.test(clean) ? clean : `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`
}

/** The raw RFC 2822 reply (plain text, base64 body), as Gmail's drafts.create wants it. Exported for tests. */
export function buildReplyMime(o: { to: string; subject: string; body: string; inReplyTo?: string; references?: string }): string {
  if (!isHeaderSafeAddress(o.to)) throw new Error('unsafe recipient')
  const subject = /^re:/i.test(o.subject.trim()) ? o.subject : `Re: ${o.subject}`
  const msgId = (s?: string) => (s && /^<[^<>\s]{3,300}>$/.test(s.trim()) ? s.trim() : undefined)
  const inReplyTo = msgId(o.inReplyTo)
  const refs = (o.references ?? '').split(/\s+/).filter((r) => msgId(r)).slice(-20)
  if (inReplyTo && !refs.includes(inReplyTo)) refs.push(inReplyTo)
  const lines = [`To: ${o.to}`, `Subject: ${encodeHeader(subject)}`, ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`] : []), ...(refs.length ? [`References: ${refs.join(' ')}`] : []), 'MIME-Version: 1.0', 'Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: base64', '']
  const b64 = Buffer.from(o.body, 'utf8').toString('base64').replace(/.{76}(?=.)/g, '$&\r\n')
  return `${lines.join('\r\n')}\r\n${b64}\r\n`
}

export async function gmailCreateDraft(f: HttpFetch, token: string, me: string, threadId: string, mime: string): Promise<{ webLink: string }> {
  await requestJson(f, `${GMAIL}/drafts`, { bearer: token, json: { message: { threadId, raw: Buffer.from(mime, 'utf8').toString('base64url') } } })
  return { webLink: `https://mail.google.com/mail/?authuser=${encodeURIComponent(me)}#drafts` }
}

type GEvent = { id?: string; status?: string; summary?: string; location?: string; htmlLink?: string; start?: { dateTime?: string; date?: string }; end?: { dateTime?: string; date?: string }; attendees?: Array<{ email?: string; displayName?: string; self?: boolean }> }

export function mapGoogleEvent(e: GEvent): CalendarEvent | undefined {
  if (!e.id || e.status === 'cancelled') return undefined
  const allDay = Boolean(e.start?.date && !e.start?.dateTime)
  const start = e.start?.dateTime ?? (e.start?.date ? `${e.start.date}T00:00:00` : undefined)
  const end = e.end?.dateTime ?? (e.end?.date ? `${e.end.date}T00:00:00` : start)
  if (!start || !end || Number.isNaN(Date.parse(start)) || Number.isNaN(Date.parse(end))) return undefined
  const link = safeHttpUrl(e.htmlLink)
  return {
    id: `gc:${e.id}`,
    title: oneLineText(e.summary, 200) || '(no title)',
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
    allDay,
    ...(e.location ? { location: oneLineText(e.location, 120) } : {}),
    attendees: (e.attendees ?? []).filter((a) => !a.self).map((a) => oneLineText(a.displayName || a.email, 80)).filter(Boolean).slice(0, 20),
    calendar: 'personal',
    source: 'google',
    ...(link && /^https:\/\/(www\.)?(google\.com|calendar\.google\.com)\//.test(link) ? { webLink: link } : {}),
  }
}

/** Attendee emails per event (for linking mail to meetings), kept apart from the display names. */
export async function syncGoogleCalendar(f: HttpFetch, token: string, from: Date, to: Date): Promise<{ events: CalendarEvent[]; attendeeEmails: Record<string, string[]> }> {
  const q = new URLSearchParams({ timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '150' })
  const r = await requestJson<{ items?: GEvent[] }>(f, `${CAL}?${q}`, { bearer: token })
  const events: CalendarEvent[] = []
  const attendeeEmails: Record<string, string[]> = {}
  for (const e of r.items ?? []) {
    const ev = mapGoogleEvent(e)
    if (!ev) continue
    events.push(ev)
    attendeeEmails[ev.id] = (e.attendees ?? []).filter((a) => !a.self && a.email).map((a) => a.email!.toLowerCase())
  }
  return { events, attendeeEmails }
}
