import { afterEach, describe, expect, it } from 'vitest'
import { ServerEvent, Snapshot } from '@ai-assistant/shared'
import { createJobsFeature } from '../src/jobs/feature'
import { createLogger } from '../src/log'
import { inQuietHours, isUrgentSender, senderAddress, MAX_NOTIFICATIONS } from '../src/notify/service'
import { json, makeClock, makeDaemon, type TestDaemon } from './helpers'

const open: TestDaemon[] = []
afterEach(async () => {
  for (const d of open.splice(0)) await d.cleanup()
})

const OSLO = 'Europe/Oslo'

async function daemon(opts: Parameters<typeof makeDaemon>[0] = {}, on = true): Promise<TestDaemon> {
  const d = await makeDaemon({
    ...opts,
    featureFactories: { jobs: (deps, o) => createJobsFeature(deps, { ...o, timeZone: OSLO }) },
  })
  open.push(d)
  if (on) {
    const res = await d.call('/api/settings/notifications', { method: 'PUT', json: { enabled: true } })
    expect(res.status).toBe(200)
  }
  return d
}

const notify = (d: TestDaemon) => d.daemon.features.jobs.notifications
const events = (d: TestDaemon) => d.events.filter((e) => e.type === 'notification')

describe('notifications are off by default', () => {
  it('drop everything, publish nothing and leave the snapshot without a list', async () => {
    const d = await daemon({}, false)
    expect(notify(d).raise({ priority: 'P1', title: 'Hello', area: 'system' })).toBeUndefined()
    expect(events(d)).toEqual([])
    expect('notifications' in d.daemon.ctx.snapshots.build()).toBe(false)
    expect(d.daemon.features.jobs.enabled()).toBe(false)
  })

  it('the Settings route switches them on, and then the snapshot carries the list and passes the contract', async () => {
    const d = await daemon({}, false)
    expect(d.daemon.ctx.snapshots.settings().notifications).toEqual({ enabled: false, urgentSenders: [], categories: { mail: true, calendar: true, jobs: false } })
    const res = await d.call('/api/settings/notifications', { method: 'PUT', json: { enabled: true, urgentSenders: ['boss@acme.com'] } })
    expect(await json(res)).toEqual({ enabled: true, urgentSenders: ['boss@acme.com'], categories: { mail: true, calendar: true, jobs: false } })
    notify(d).raise({ priority: 'P1', title: 'Hello', area: 'system' })
    const snap = d.daemon.ctx.snapshots.build()
    expect(snap.notifications?.map((n) => n.title)).toEqual(['Hello'])
    expect(Snapshot.safeParse(snap).success).toBe(true)
    expect(d.daemon.ctx.snapshots.settings().notifications?.enabled).toBe(true)
  })

  it('the Settings route checks its body and needs the session cookie', async () => {
    const d = await daemon({}, false)
    for (const bad of [{}, { enabled: 'yes' }, { urgentSenders: ['ab'] }, { surprise: 1 }]) {
      const r = await d.call('/api/settings/notifications', { method: 'PUT', json: bad })
      expect([JSON.stringify(bad), r.status]).toEqual([JSON.stringify(bad), 400])
    }
    const anon = await d.call('/api/settings/notifications', { method: 'PUT', json: { enabled: true }, cookie: false })
    expect(anon.status).toBeGreaterThanOrEqual(401)
    expect(notify(d).enabled()).toBe(false)
  })
})

describe('raising a notification', () => {
  it('stores it, pushes a notification event the contract accepts, newest first', async () => {
    const d = await daemon()
    const a = notify(d).raise({ priority: 'P1', title: 'First', body: 'one', area: 'comms', view: 'comms', source: 'mail' })
    d.clock.advance(1000)
    const b = notify(d).raise({ priority: 'P2', title: 'Second', area: 'work', source: 'agent' })
    expect(notify(d).list().map((n) => n.title)).toEqual(['Second', 'First'])
    const ev = events(d)
    expect(ev).toHaveLength(2)
    for (const e of ev) expect(ServerEvent.safeParse(e).success).toBe(true)
    expect(ev[0]).toMatchObject({ type: 'notification', notification: { id: a?.id, priority: 'P1', title: 'First', body: 'one', area: 'comms', view: 'comms', source: 'mail' } })
    expect(b?.id).not.toBe(a?.id)
  })

  it('cleans the text: control characters and runs of spaces go, lengths are capped, an empty title is dropped', async () => {
    const d = await daemon()
    const n = notify(d).raise({ priority: 'P1', title: `  Hi${String.fromCharCode(7)}\n there   ${'x'.repeat(300)}`, body: 'b'.repeat(900), area: 'system' })
    expect(n?.title.length).toBe(140)
    expect(n?.title.startsWith('Hi there xxx')).toBe(true)
    expect(n?.body?.length).toBe(500)
    expect(notify(d).raise({ priority: 'P1', title: ' \n\t ', area: 'system' })).toBeUndefined()
  })

  it('one title per area per ten minutes', async () => {
    const d = await daemon()
    expect(notify(d).raise({ priority: 'P1', title: 'Backup done', area: 'system' })).toBeDefined()
    d.clock.advance(9 * 60_000)
    expect(notify(d).raise({ priority: 'P1', title: 'Backup done', area: 'system' })).toBeUndefined()
    expect(notify(d).raise({ priority: 'P1', title: 'Backup done', area: 'work' })).toBeDefined()
    d.clock.advance(2 * 60_000)
    expect(notify(d).raise({ priority: 'P1', title: 'Backup done', area: 'system' })).toBeDefined()
    expect(notify(d).list()).toHaveLength(3)
  })

  it('keeps at most 100, and nothing older than a week', async () => {
    const d = await daemon()
    for (let i = 0; i < MAX_NOTIFICATIONS + 5; i++) notify(d).raise({ priority: 'P2', title: `n${i}`, area: 'system' })
    const list = notify(d).list()
    expect(list).toHaveLength(MAX_NOTIFICATIONS)
    expect(list[0]?.title).toBe(`n${MAX_NOTIFICATIONS + 4}`)
    expect((d.daemon.ctx.store.kvGet<unknown[]>('notify.list') ?? []).length).toBeLessThanOrEqual(MAX_NOTIFICATIONS)
    d.clock.advance(8 * 86_400_000)
    expect(notify(d).list()).toEqual([])
    expect(d.daemon.ctx.snapshots.build().notifications).toEqual([])
  })

  it('a category the user switched off drops what belongs to it; the rest still arrives', async () => {
    const d = await daemon()
    expect(notify(d).raise({ priority: 'P1', title: 'job ran', area: 'system', source: 'job' })).toBeUndefined() // jobs is off by default
    expect(notify(d).raise({ priority: 'P1', title: 'mail', area: 'comms', source: 'mail' })).toBeDefined()
    await d.call('/api/settings/notifications', { method: 'PUT', json: { categories: { mail: false, jobs: true } } })
    d.clock.advance(11 * 60_000)
    expect(notify(d).raise({ priority: 'P1', title: 'mail 2', area: 'comms', source: 'mail' })).toBeUndefined()
    expect(notify(d).raise({ priority: 'P1', title: 'job ran', area: 'system', source: 'job' })).toBeDefined()
    expect(notify(d).raise({ priority: 'P1', title: 'agent note', area: 'work', source: 'agent' })).toBeDefined()
  })
})

describe('P0: urgent senders', () => {
  it('a P0 from mail keeps its priority only for an urgent sender; anyone else is a P1', async () => {
    const d = await daemon()
    await d.call('/api/settings/notifications', { method: 'PUT', json: { urgentSenders: ['boss@acme.com', '@vip.org'] } })
    const raise = (title: string, sender?: string) => notify(d).raise({ priority: 'P0', title, area: 'comms', source: 'mail', ...(sender ? { sender } : {}) })?.priority
    expect(raise('a', 'Big Boss <Boss@Acme.com>')).toBe('P0')
    expect(raise('b', 'ceo@team.vip.org')).toBe('P0')
    expect(raise('c', 'ceo@vip.org')).toBe('P0')
    expect(raise('d', 'stranger@acme.com')).toBe('P1')
    expect(raise('e', 'x@vip.org.evil.net')).toBe('P1')
    expect(raise('f', 'x@notvip.org')).toBe('P1')
    expect(raise('g')).toBe('P1')
  })

  it('a P0 that is not from mail (the daemon itself, a calendar alarm) is not held to the sender rule', async () => {
    const d = await daemon()
    expect(notify(d).raise({ priority: 'P0', title: 'Alarm', area: 'life', source: 'calendar' })?.priority).toBe('P0')
    expect(notify(d).raise({ priority: 'P0', title: 'Disk full', area: 'system', source: 'system' })?.priority).toBe('P0')
  })

  it('the sender is used to decide and never kept: not in the list, the event, the snapshot or the log', async () => {
    const lines: string[] = []
    const d = await daemon({ log: createLogger({ level: 'debug', sink: (l) => lines.push(l) }) })
    await d.call('/api/settings/notifications', { method: 'PUT', json: { urgentSenders: ['canary-sender@acme.com'] } })
    notify(d).raise({ priority: 'P0', title: 'CANARY-TITLE-4711', body: 'CANARY-BODY-4711', area: 'comms', source: 'mail', sender: 'canary-sender@acme.com' })
    const stored = JSON.stringify(d.daemon.ctx.store.kvGet('notify.list'))
    expect(stored).not.toContain('canary-sender')
    expect(JSON.stringify(events(d))).not.toContain('canary-sender')
    expect(JSON.stringify(d.daemon.ctx.snapshots.build().notifications)).not.toContain('canary-sender')
    expect(lines.join('\n')).not.toMatch(/CANARY/i)
  })
})

describe('quiet hours (the persona hours, on the wall clock of the user time zone)', () => {
  it('a P1 becomes a P2 at night and stays a P1 by day; a P0 interrupts at any hour', async () => {
    // 2026-03-28 05:30Z is 06:30 CET (quiet until 07:00); a day later 05:30Z is 07:30 CEST, after the clock change.
    const d = await daemon({ clock: makeClock(Date.parse('2026-03-28T05:30:00Z')) })
    const p = (title: string, priority: 'P0' | 'P1') => notify(d).raise({ priority, title, area: 'system', source: 'system' })?.priority
    expect(p('early', 'P1')).toBe('P2')
    expect(p('urgent early', 'P0')).toBe('P0')
    d.clock.advance(24 * 3_600_000)
    expect(p('morning', 'P1')).toBe('P1')
  })

  it('follows the persona the user set, and a range may cross midnight', () => {
    const quiet = { from: '22:30', to: '07:00' }
    const at = (iso: string): Date => new Date(iso)
    expect(inQuietHours(quiet, at('2026-11-02T21:30:00Z'), OSLO)).toBe(true) // 22:30 CET
    expect(inQuietHours(quiet, at('2026-11-02T21:29:00Z'), OSLO)).toBe(false)
    expect(inQuietHours(quiet, at('2026-11-03T05:59:00Z'), OSLO)).toBe(true) // 06:59 CET
    expect(inQuietHours(quiet, at('2026-11-03T06:00:00Z'), OSLO)).toBe(false)
    expect(inQuietHours({ from: '13:00', to: '14:00' }, at('2026-07-01T11:30:00Z'), OSLO)).toBe(true) // 13:30 CEST
    expect(inQuietHours({ from: '08:00', to: '08:00' }, at('2026-07-01T06:00:00Z'), OSLO)).toBe(false)
    expect(inQuietHours({ from: 'bad', to: '07:00' }, at('2026-07-01T06:00:00Z'), OSLO)).toBe(false)
    expect(inQuietHours(undefined, at('2026-07-01T06:00:00Z'), OSLO)).toBe(false)
  })

  it('reads the persona from the store on every decision', async () => {
    const d = await daemon({ clock: makeClock(Date.parse('2026-11-02T10:00:00Z')) }) // 11:00 CET
    expect(notify(d).raise({ priority: 'P1', title: 'noon', area: 'system', source: 'system' })?.priority).toBe('P1')
    const persona = d.daemon.ctx.snapshots.persona()
    d.daemon.ctx.store.kvSet('settings.persona', { ...persona, quietHours: { from: '10:00', to: '12:00' } })
    expect(notify(d).raise({ priority: 'P1', title: 'noon again', area: 'system', source: 'system' })?.priority).toBe('P2')
  })
})

describe('sender matching', () => {
  it('reads the address out of a display name, and matches addresses exactly and domains with their subdomains', () => {
    expect(senderAddress('Ann <Ann@Example.com>')).toBe('ann@example.com')
    expect(senderAddress(' bob@x.org ')).toBe('bob@x.org')
    expect(isUrgentSender('ann@example.com', ['ann@example.com'])).toBe(true)
    expect(isUrgentSender('ann@example.com', ['bob@example.com'])).toBe(false)
    expect(isUrgentSender('ann@mail.example.com', ['example.com'])).toBe(true)
    expect(isUrgentSender('ann@badexample.com', ['example.com'])).toBe(false)
    expect(isUrgentSender('not an address', ['example.com'])).toBe(false)
    expect(isUrgentSender(undefined, ['example.com'])).toBe(false)
  })
})

describe('acknowledging', () => {
  it('removes the notification from the list and from the next snapshot; an unknown id is a 404', async () => {
    const d = await daemon()
    const n = notify(d).raise({ priority: 'P1', title: 'Look', area: 'system' })
    const resets = d.events.filter((e) => e.type === 'snapshot.reset').length
    const res = await d.call(`/api/notifications/${n?.id}/ack`, { method: 'POST', json: {} })
    expect(res.status).toBe(200)
    expect(await json(res)).toEqual({ ok: true })
    expect(d.daemon.ctx.snapshots.build().notifications).toEqual([])
    expect(d.events.filter((e) => e.type === 'snapshot.reset').length).toBeGreaterThan(resets)
    const again = await d.call(`/api/notifications/${n?.id}/ack`, { method: 'POST', json: {} })
    expect(again.status).toBe(404)
  })

  it('needs the session cookie, and answers 404 like no route while notifications and jobs are both off', async () => {
    const d = await daemon()
    const n = notify(d).raise({ priority: 'P1', title: 'Look', area: 'system' })
    const anon = await d.call(`/api/notifications/${n?.id}/ack`, { method: 'POST', json: {}, cookie: false })
    expect(anon.status).toBeGreaterThanOrEqual(401)
    expect(notify(d).list()).toHaveLength(1)
    await d.call('/api/settings/notifications', { method: 'PUT', json: { enabled: false } })
    const off = await d.call(`/api/notifications/${n?.id}/ack`, { method: 'POST', json: {} })
    expect(off.status).toBe(404)
  })
})
