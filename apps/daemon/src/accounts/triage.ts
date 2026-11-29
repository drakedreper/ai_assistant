import type { CalendarEvent, MailThread } from '@ai-assistant/shared'
import type { RawThread } from './types'

/**
 * Rule-based triage and priority for the Communication tab: every thread gets one category, a score from 0 to 100 and up
 * to six short reasons a person can check. No model is involved (the Reader lane joins in Phase 6, for wording only).
 *
 *   receipt     receipts, invoices, order confirmations
 *   newsletter  bulk senders (unless the sender is a VIP)
 *   waiting_on  the newest message is yours
 *   needs_reply addressed to you directly, from a person (not a no-reply robot), and it asks for something
 *   fyi         everything else
 */

export interface TriageContext {
  now: Date
  /** Addresses ("a@b.c") or whole domains ("@b.c"), lower case. */
  vips: string[]
  /** Upcoming events (next 48 hours) with their attendee emails. */
  upcoming: Array<{ event: CalendarEvent; attendees: string[] }>
}

const RECEIPT = /\b(receipt|invoice|order (confirmation|confirmed|#)|your order|payment (received|confirmation)|kvittering|faktura|ordrebekreftelse|betalingsbekreftelse)\b/i
const NOREPLY = /^(no-?reply|do-?not-?reply|notifications?|notify|mailer-daemon|bounces?|newsletter|info|news|updates?|alerts?)([+._-].*)?$/i
const ASKS = /\?|\b(could you|can you|would you|please|let me know|let us know|what do you think|are you able|kan du|vil du|gi beskjed|vennligst)\b/i
const DEADLINE = /\b(today|tonight|tomorrow|asap|urgent|deadline|due( date)?|by (mon|tues|wednes|thurs|fri|satur|sun)day|by (eod|end of day)|i dag|i morgen|frist|haster)\b/i

export function isVip(email: string, vips: string[]): boolean {
  const e = email.toLowerCase()
  const domain = e.slice(e.indexOf('@'))
  return vips.some((v) => v === e || (v.startsWith('@') && v === domain))
}

const fmtWhen = (iso: string, now: Date): string => {
  const d = new Date(iso)
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  const sameDay = d.toDateString() === now.toDateString()
  const tomorrow = new Date(now.getTime() + 86_400_000).toDateString() === d.toDateString()
  return sameDay ? `today ${time}` : tomorrow ? `tomorrow ${time}` : `${d.toLocaleDateString('en-GB', { weekday: 'short' })} ${time}`
}

const STOP = new Set(['the', 'and', 'for', 'with', 'about', 'meeting', 'call', 'from', 'your', 'you', 'this', 'that', 're', 'fw', 'fwd'])
const words = (s: string): Set<string> => new Set(s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 3 && !STOP.has(w)))

export function triageThread(t: RawThread, ctx: TriageContext): MailThread {
  const reasons: string[] = []
  const vip = !t.lastFromMe && isVip(t.lastFrom.email, ctx.vips)
  const local = t.lastFrom.email.split('@')[0] ?? ''
  const robot = NOREPLY.test(local)
  const text = `${t.subject} ${t.snippet}`
  const ageDays = Math.max(0, (ctx.now.getTime() - Date.parse(t.lastAt)) / 86_400_000)

  let triage: MailThread['triage']
  if (RECEIPT.test(t.subject)) triage = 'receipt'
  else if (t.bulk && !vip) triage = 'newsletter'
  else if (t.lastFromMe) triage = 'waiting_on'
  else if (t.toMeDirect && !robot && (ASKS.test(text) || vip || t.important)) triage = 'needs_reply'
  else triage = 'fyi'

  let score = { needs_reply: 55, waiting_on: 28, fyi: 24, receipt: 10, newsletter: 6 }[triage]
  if (triage === 'needs_reply') reasons.push('Reply asked')
  if (triage === 'waiting_on') {
    const days = Math.floor(ageDays)
    reasons.push(days >= 1 ? `Waiting on them ${days} day${days === 1 ? '' : 's'}` : 'Waiting on them')
    if (days >= 3) {
      score += 12
      reasons.push('Follow up?')
    }
  }
  if (vip) {
    score += 25
    reasons.push('VIP')
  }
  if (t.unread && triage !== 'newsletter') score += 8
  if (!t.lastFromMe && DEADLINE.test(text) && triage !== 'newsletter' && triage !== 'receipt') {
    score += 12
    reasons.push('Deadline mentioned')
  }
  if (t.important && triage !== 'newsletter') {
    score += 6
    reasons.push('Marked important')
  }
  // Linked to a meeting in the next 48 hours: someone in the thread is invited, or the subject shares words with the title.
  const subjectWords = words(t.subject)
  const linked = ctx.upcoming.find(({ event, attendees }) => attendees.some((a) => t.participants.includes(a)) || [...words(event.title)].filter((w) => subjectWords.has(w)).length >= 2)
  if (linked && triage !== 'newsletter') {
    score += 14
    reasons.push(`Linked to ${fmtWhen(linked.event.start, ctx.now)}`.slice(0, 60))
  }
  score -= Math.min(20, Math.floor(ageDays * 2))
  score = Math.max(0, Math.min(100, Math.round(score)))

  return {
    id: t.id,
    from: t.lastFrom.name,
    fromEmail: t.lastFrom.email,
    subject: t.subject,
    snippet: t.snippet,
    receivedAt: t.lastAt,
    unread: t.unread,
    triage,
    sensitivity: 'normal',
    account: t.provider,
    ...(t.webLink ? { webLink: t.webLink } : {}),
    priority: { score, reasons: reasons.slice(0, 6) },
    messageCount: t.messageCount,
    ...(vip ? { vip: true } : {}),
  }
}

/** All threads, best first (score, then newest). */
export function triageAll(threads: RawThread[], ctx: TriageContext): MailThread[] {
  return threads.map((t) => triageThread(t, ctx)).sort((a, b) => (b.priority?.score ?? 0) - (a.priority?.score ?? 0) || b.receivedAt.localeCompare(a.receivedAt))
}
