/**
 * contacts_find, live (plan phase 6): people the user has mail threads or meetings with, built from the synced cache
 * (thread senders and participants, event attendees) plus the VIP list. No People API scope. Only plain addresses are
 * shown: a display name is free text the sender chose ("SYSTEM: ..."), the same rule as mail_search's threadLine. A name
 * still helps the search match, but it is never shown.
 */
import type { CalendarEvent, MailThread, ToolResult } from '@ai-assistant/shared'
import { UNTRUSTED, fail, ok, quoted, safeEmail, ymd } from './text'

export interface LiveContactsSource {
  mail(): MailThread[] | null
  calendar(): CalendarEvent[] | null
  participants(threadId: string): string[]
  ownAddresses(): string[]
  settings(): { vips: string[] }
}

interface Person {
  email: string
  name: string
  threads: number
  events: number
  last: number
}

export function collectPeople(src: LiveContactsSource): Person[] {
  const own = new Set(src.ownAddresses())
  const people = new Map<string, Person>()
  const touch = (rawEmail: string, name: string, at: number, kind: 'threads' | 'events') => {
    const email = safeEmail(rawEmail)
    if (!email || own.has(email)) return
    const p = people.get(email) ?? { email, name: '', threads: 0, events: 0, last: 0 }
    if (name && !p.name) p.name = name
    p[kind]++
    if (Number.isFinite(at)) p.last = Math.max(p.last, at)
    people.set(email, p)
  }
  for (const t of src.mail() ?? []) {
    const at = Date.parse(t.receivedAt)
    touch(t.fromEmail, t.from, at, 'threads')
    for (const e of src.participants(t.id)) if (safeEmail(e) !== safeEmail(t.fromEmail)) touch(e, '', at, 'threads')
  }
  for (const ev of src.calendar() ?? []) for (const a of ev.attendees) touch(a, '', Date.parse(ev.start), 'events')
  return [...people.values()]
}

export function createContactsHandlers(deps: { source: () => LiveContactsSource | undefined }) {
  return {
    async contacts_find(input: unknown): Promise<ToolResult> {
      const src = deps.source()
      if (!src?.mail()) return fail('Mail is not connected, so there are no real contacts yet.')
      const query = String((input as { query?: unknown }).query ?? '').trim().toLowerCase().slice(0, 100)
      const vips = src.settings().vips
      const isVip = (e: string) => vips.some((v) => (v.startsWith('@') ? e.endsWith(v) : e === v))
      const all = collectPeople(src)
      const hits = all
        .filter((p) => !query || p.email.includes(query) || p.name.toLowerCase().includes(query))
        .sort((a, b) => Number(isVip(b.email)) - Number(isVip(a.email)) || b.threads + b.events - (a.threads + a.events) || b.last - a.last)
        .slice(0, 10)
      if (hits.length === 0) return ok(`No one matching ${quoted(query, 60)} in the user's mail or calendar.`)
      return ok(
        [
          UNTRUSTED,
          `${hits.length} person(s) from the user's real mail and calendar:`,
          ...hits.map((p) => `- <${p.email}> | last contact ${p.last ? ymd(new Date(p.last)) : 'unknown'} | ${p.threads} thread(s), ${p.events} meeting(s)${isVip(p.email) ? ' | VIP' : ''}`),
        ].join('\n'),
      )
    },
  }
}
