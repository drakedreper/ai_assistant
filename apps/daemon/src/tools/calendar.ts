/**
 * The live calendar tools (plan phase 6). calendar_agenda reads the synced window (yesterday to 14 days ahead) and says so
 * for a range outside it; titles and locations come from other people's invitations, so they are cleaned, quoted and
 * labelled untrusted. calendar_propose_event: the app has read-only calendar scopes, so it never writes; it offers a
 * prefilled Google Calendar link the user can open and save themselves (no new OAuth scope).
 */
import type { CalendarEvent, ToolResult } from '@ai-assistant/shared'
import { UNTRUSTED, cleanLine, fail, ok, quoted, when, ymd } from './text'

export interface LiveCalendarSource {
  calendar(): CalendarEvent[] | null
}

export interface CalendarToolDeps {
  source: () => LiveCalendarSource | undefined
  now: () => Date
}

const DAY = 86_400_000

/** "2026-11-30" (local day start) or a full ISO time. Undefined when it is neither. */
function parseDay(raw: string, endOfDay: boolean): number | undefined {
  const s = String(raw ?? '').trim()
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (m) {
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
    return endOfDay ? d.getTime() + DAY - 1 : d.getTime()
  }
  const t = Date.parse(s)
  return Number.isNaN(t) ? undefined : t
}

export function createCalendarHandlers(deps: CalendarToolDeps) {
  return {
    async calendar_agenda(input: unknown): Promise<ToolResult> {
      const events = deps.source()?.calendar()
      if (!events) return fail('The calendar is not connected.')
      const { from, to } = input as { from: string; to: string }
      const a = parseDay(from, false)
      const b = parseDay(to, true)
      if (a === undefined || b === undefined || b < a) return fail('Give the range as two dates, YYYY-MM-DD, the first not after the second.')
      if (b - a > 31 * DAY) return fail('Ask for at most 31 days at a time.')
      const now = deps.now().getTime()
      const winFrom = now - DAY
      const winTo = now + 14 * DAY
      const outside = a < winFrom - DAY || b > winTo + DAY
      const hits = events.filter((e) => Date.parse(e.end) >= a && Date.parse(e.start) <= b).slice(0, 40)
      const lines = hits.map((e) => {
        const time = e.allDay ? `${ymd(new Date(e.start))} all day` : `${when(e.start)} to ${when(e.end).slice(11)}`
        const loc = e.location ? ` | at ${quoted(e.location, 80)}` : ''
        const who = e.attendees.length ? ` | ${e.attendees.length} attendee(s)` : ''
        return `- ${time} | ${quoted(e.title, 100)}${loc}${who} | ${e.source ?? 'calendar'}`
      })
      return ok(
        [
          UNTRUSTED,
          `${hits.length} event(s) from the user's real calendar between ${ymd(new Date(a))} and ${ymd(new Date(b))}:`,
          ...(lines.length ? lines : ['(nothing scheduled)']),
          ...(outside ? [`Note: only yesterday to 14 days ahead (${ymd(new Date(winFrom))} to ${ymd(new Date(winTo))}) is synced; outside that this list is incomplete.`] : []),
        ].join('\n'),
      )
    },

    async calendar_propose_event(input: unknown): Promise<ToolResult> {
      const { title, start, end } = input as { title: string; start: string; end: string }
      const s = Date.parse(String(start ?? ''))
      const e = Date.parse(String(end ?? ''))
      if (Number.isNaN(s) || Number.isNaN(e) || e <= s) return fail('Give the start and end as ISO times, the end after the start.')
      const stamp = (t: number) => new Date(t).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
      const url = new URL('https://calendar.google.com/calendar/render')
      url.searchParams.set('action', 'TEMPLATE')
      url.searchParams.set('text', cleanLine(title, 120))
      url.searchParams.set('dates', `${stamp(s)}/${stamp(e)}`)
      return ok(`The app can only read the calendar, so nothing was created. The user can add it with this prefilled link: ${url.toString()}`)
    },
  }
}
