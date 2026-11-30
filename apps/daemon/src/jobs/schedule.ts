/**
 * Schedules for background jobs, in the user's own time zone. A schedule is one of:
 *   "hourly"            at every full UTC hour
 *   "every 15 minutes"  that long after the previous check
 *   "daily 07:30"       every day at that wall-clock time
 *   "Sun 18:00"         every week on that day (Mon, Tue, Wed, Thu, Fri, Sat, Sun) at that wall-clock time
 * Wall-clock times follow the time zone's daylight saving rules: a time that does not exist (the hour skipped in spring)
 * runs one hour later that day, and a time that happens twice (the hour repeated in autumn) runs once, the first time.
 */
export type Schedule =
  | { kind: 'hourly' }
  | { kind: 'every'; minutes: number }
  | { kind: 'daily'; hour: number; minute: number }
  | { kind: 'weekly'; day: number; hour: number; minute: number }

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000

/** The schedule a string describes, or undefined when it is not one of the forms above. */
export function parseSchedule(text: string): Schedule | undefined {
  const s = text.trim().toLowerCase().replace(/\s+/g, ' ')
  if (s === 'hourly') return { kind: 'hourly' }
  let m = /^every (\d{1,4}) minutes?$/.exec(s)
  if (m) {
    const minutes = Number(m[1])
    return minutes >= 1 && minutes <= 1440 ? { kind: 'every', minutes } : undefined
  }
  m = /^daily (\d{1,2}):(\d{2})$/.exec(s)
  if (m) return clockOf(Number(m[1]), Number(m[2]), (hour, minute) => ({ kind: 'daily', hour, minute }))
  m = /^([a-z]{3}) (\d{1,2}):(\d{2})$/.exec(s)
  if (m) {
    const day = DAYS.indexOf(m[1] as (typeof DAYS)[number])
    if (day < 0) return undefined
    return clockOf(Number(m[2]), Number(m[3]), (hour, minute) => ({ kind: 'weekly', day, hour, minute }))
  }
  return undefined
}

function clockOf(hour: number, minute: number, make: (h: number, m: number) => Schedule): Schedule | undefined {
  return hour < 24 && minute < 60 ? make(hour, minute) : undefined
}

/** True when `zone` is a time zone name the runtime knows. */
export function validTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

/** The time zone of this PC. */
export function systemTimeZone(): string {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}

const formatters = new Map<string, Intl.DateTimeFormat>()
function formatter(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
    formatters.set(zone, f)
  }
  return f
}

interface Local {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

/** The wall-clock fields of an instant in a zone. */
export function localParts(utcMs: number, zone: string): Local {
  const out: Record<string, number> = {}
  for (const p of formatter(zone).formatToParts(new Date(utcMs))) if (p.type !== 'literal') out[p.type] = Number(p.value)
  return { year: out.year ?? 1970, month: out.month ?? 1, day: out.day ?? 1, hour: (out.hour ?? 0) % 24, minute: out.minute ?? 0, second: out.second ?? 0 }
}

/** How far the zone's wall clock is ahead of UTC at an instant (milliseconds). */
export function offsetMs(utcMs: number, zone: string): number {
  const l = localParts(utcMs, zone)
  return Date.UTC(l.year, l.month - 1, l.day, l.hour, l.minute, l.second) - Math.floor(utcMs / 1000) * 1000
}

/** The instant a wall-clock time happens in a zone (see the daylight saving rules above). */
export function wallToUtc(year: number, month: number, day: number, hour: number, minute: number, zone: string): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute)
  const candidates = new Set<number>()
  const valid: number[] = []
  for (const o of [offsetMs(guess - DAY_MS, zone), offsetMs(guess + DAY_MS, zone)]) {
    const c = guess - o
    candidates.add(c)
    if (offsetMs(c, zone) === o) valid.push(c)
  }
  return valid.length > 0 ? Math.min(...valid) : Math.max(...candidates)
}

/** The first instant strictly after `afterMs` that matches the schedule. */
export function nextRun(schedule: Schedule, afterMs: number, zone: string): number {
  switch (schedule.kind) {
    case 'hourly':
      return Math.floor(afterMs / HOUR_MS) * HOUR_MS + HOUR_MS
    case 'every':
      return afterMs + schedule.minutes * 60_000
    case 'daily':
    case 'weekly': {
      const start = localParts(afterMs, zone)
      // Calendar days are counted on a UTC date so that adding one never meets a daylight saving change.
      const base = Date.UTC(start.year, start.month - 1, start.day)
      for (let i = -1; i <= 9; i++) {
        const d = new Date(base + i * DAY_MS)
        if (schedule.kind === 'weekly' && d.getUTCDay() !== schedule.day) continue
        const at = wallToUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), schedule.hour, schedule.minute, zone)
        if (at > afterMs) return at
      }
      return afterMs + 7 * DAY_MS
    }
  }
}
