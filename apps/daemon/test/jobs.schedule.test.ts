import { describe, expect, it } from 'vitest'
import { nextRun, parseSchedule, validTimeZone, wallToUtc, type Schedule } from '../src/jobs/schedule'

const OSLO = 'Europe/Oslo'
const z = (iso: string): number => Date.parse(iso)
const sched = (s: string): Schedule => {
  const p = parseSchedule(s)
  if (!p) throw new Error(`bad schedule ${s}`)
  return p
}
const iso = (ms: number): string => new Date(ms).toISOString()

describe('parseSchedule', () => {
  it('understands the four forms, in any case and spacing', () => {
    expect(parseSchedule('hourly')).toEqual({ kind: 'hourly' })
    expect(parseSchedule('  Every  15 Minutes ')).toEqual({ kind: 'every', minutes: 15 })
    expect(parseSchedule('daily 07:30')).toEqual({ kind: 'daily', hour: 7, minute: 30 })
    expect(parseSchedule('Sun 18:00')).toEqual({ kind: 'weekly', day: 0, hour: 18, minute: 0 })
    expect(parseSchedule('sat 6:05')).toEqual({ kind: 'weekly', day: 6, hour: 6, minute: 5 })
  })

  it('refuses anything else', () => {
    for (const bad of ['', 'daily 24:00', 'daily 07:60', 'Xyz 10:00', 'every 0 minutes', 'every 1441 minutes', 'weekly', 'daily', 'cron * * * * *', 'daily 7']) {
      expect([bad, parseSchedule(bad)]).toEqual([bad, undefined])
    }
  })

  it('knows a real time zone from a made-up one', () => {
    expect(validTimeZone('Europe/Oslo')).toBe(true)
    expect(validTimeZone('Mars/Olympus')).toBe(false)
  })
})

describe('nextRun in Europe/Oslo', () => {
  it('daily 07:30 is 06:30Z in winter and 05:30Z in summer, and the day of the change is 23 hours long', () => {
    const d = sched('daily 07:30')
    // Saturday 28 March 2026 07:30 CET (06:30Z); clocks go forward on Sunday 29 March at 02:00.
    const sat = z('2026-03-28T06:30:00Z')
    const sun = nextRun(d, sat, OSLO)
    expect(iso(sun)).toBe('2026-03-29T05:30:00.000Z')
    expect(sun - sat).toBe(23 * 3_600_000)
    // And back: Saturday 24 October 07:30 CEST (05:30Z); clocks go back on 25 October at 03:00.
    const sat2 = z('2026-10-24T05:30:00Z')
    const sun2 = nextRun(d, sat2, OSLO)
    expect(iso(sun2)).toBe('2026-10-25T06:30:00.000Z')
    expect(sun2 - sat2).toBe(25 * 3_600_000)
  })

  it('a time that does not exist (02:30 on the spring change) runs one hour later that day, once', () => {
    const d = sched('daily 02:30')
    const first = nextRun(d, z('2026-03-28T01:30:00Z'), OSLO)
    expect(iso(first)).toBe('2026-03-29T01:30:00.000Z') // 03:30 CEST
    // Not again the same day, and the next one is the normal 02:30 CEST on the 30th.
    expect(iso(nextRun(d, first, OSLO))).toBe('2026-03-30T00:30:00.000Z')
  })

  it('a time that happens twice (02:30 on the autumn change) runs once, the first time', () => {
    const d = sched('daily 02:30')
    const first = nextRun(d, z('2026-10-24T00:30:00Z'), OSLO)
    expect(iso(first)).toBe('2026-10-25T00:30:00.000Z') // 02:30 CEST
    // The repeated 02:30 CET (01:30Z) does not count: the next run is on the 26th.
    expect(iso(nextRun(d, first, OSLO))).toBe('2026-10-26T01:30:00.000Z')
  })

  it('weekly Sun 18:00 follows the clock change and always lands on a Sunday at 18:00 local', () => {
    const d = sched('Sun 18:00')
    const a = nextRun(d, z('2026-03-22T17:00:00Z'), OSLO) // Sunday 22 March 18:00 CET is 17:00Z
    expect(iso(a)).toBe('2026-03-29T16:00:00.000Z') // 18:00 CEST
    expect(iso(nextRun(d, a, OSLO))).toBe('2026-04-05T16:00:00.000Z')
  })

  it('hourly is the next full hour; every N minutes counts from the last check', () => {
    expect(iso(nextRun(sched('hourly'), z('2026-11-02T10:20:00Z'), OSLO))).toBe('2026-11-02T11:00:00.000Z')
    expect(iso(nextRun(sched('hourly'), z('2026-11-02T11:00:00Z'), OSLO))).toBe('2026-11-02T12:00:00.000Z')
    expect(iso(nextRun(sched('every 20 minutes'), z('2026-11-02T10:20:00Z'), OSLO))).toBe('2026-11-02T10:40:00.000Z')
  })

  it('wallToUtc maps wall-clock times to instants either side of the changes', () => {
    expect(iso(wallToUtc(2026, 1, 15, 12, 0, OSLO))).toBe('2026-01-15T11:00:00.000Z')
    expect(iso(wallToUtc(2026, 7, 15, 12, 0, OSLO))).toBe('2026-07-15T10:00:00.000Z')
    expect(iso(wallToUtc(2026, 7, 15, 12, 0, 'UTC'))).toBe('2026-07-15T12:00:00.000Z')
  })
})
