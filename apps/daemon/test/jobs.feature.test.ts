import { afterEach, describe, expect, it } from 'vitest'
import { JobsRoutes, SettingsSnapshot, type JobHandler } from '@ai-assistant/shared'
import { createJobsFeature } from '../src/jobs/feature'
import { createJobRegistry } from '../src/ports/brain'
import { situationLine, bucket } from '../src/situation'
import { JobRunStore } from '../src/store'
import { json, makeDaemon, T0, type TestDaemon } from './helpers'

const open: TestDaemon[] = []
afterEach(async () => {
  for (const d of open.splice(0)) await d.cleanup()
})

const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r))
}

interface Probe {
  calls: number
  release: () => void
  handler: JobHandler
}
function probe(id: string, schedule = 'daily 07:30', usesClaude = false, hold = false): Probe {
  const p: Probe = {
    calls: 0,
    release: () => undefined,
    handler: {
      id,
      label: `Job ${id}`,
      schedule,
      usesClaude,
      run: () => {
        p.calls++
        if (!hold) return Promise.resolve({ outcome: 'ok', stats: { items: 2 }, costUsd: 0.01 })
        return new Promise((resolve) => (p.release = () => resolve({ outcome: 'ok' })))
      },
    },
  }
  return p
}

async function daemon(probes: Probe[], opts: { enabled?: boolean } = {}): Promise<TestDaemon> {
  const registry = createJobRegistry()
  for (const p of probes) registry.register(p.handler)
  const d = await makeDaemon({
    jobs: { fakeClock: true, registry, ...(opts.enabled !== undefined ? { enabled: opts.enabled } : {}) },
    featureFactories: { jobs: (deps, o) => createJobsFeature(deps, { ...o, timeZone: 'Europe/Oslo' }) },
  })
  open.push(d)
  // makeDaemon does not listen, so daemon.start() never runs: start the feature as daemon.start() would.
  await d.daemon.features.jobs.start()
  return d
}
const put = (d: TestDaemon, path: string, body: unknown) => d.call(path, { method: 'PUT', json: body })
const run = (d: TestDaemon, id: string) => d.call(JobsRoutes.jobRun(id), { method: 'POST', json: {} })

describe('off by default', () => {
  it('nothing is scheduled, whenOn routes answer 404 like no route, and the sample screens stay samples', async () => {
    const p = probe('a', 'every 1 minutes')
    const d = await daemon([p])
    expect(d.daemon.features.jobs.enabled()).toBe(false)
    expect(d.jobClock?.pending()).toBe(0)
    d.jobClock?.advance(86_400_000)
    await settle()
    expect(p.calls).toBe(0)
    const nope = await d.call('/api/no-such-route-at-all', { method: 'POST', json: {} })
    const res = await run(d, 'a')
    expect(res.status).toBe(404)
    expect(await res.text()).toBe(await nope.text())
    const snap = d.daemon.ctx.snapshots.build()
    expect('notifications' in snap).toBe(false)
    expect(snap.mockSections).toEqual(['briefing', 'brain', 'life', 'money', 'world'])
    expect(d.laneExtras.situation?.()).toBeUndefined()
    expect(d.daemon.ctx.store.kvGet('jobs.settings')).toBeUndefined()
  })

  it('Settings shows both switches off and the registered jobs, and passes the contract', async () => {
    const d = await daemon([probe('a', 'daily 07:30'), probe('c', 'Sun 18:00', true)])
    const s = d.daemon.ctx.snapshots.settings()
    expect(s.jobs).toMatchObject({ enabled: false, claudeAllowed: false })
    expect(s.jobs?.list.map((j) => [j.id, j.schedule, j.enabled, j.usesClaude])).toEqual([
      ['a', 'daily 07:30', true, false],
      ['c', 'Sun 18:00', true, true],
      // app.ts registers the morning briefing in every daemon (rules only, so it does not use Claude).
      ['briefing.morning', 'daily 07:00', true, false],
    ])
    expect(s.notifications).toEqual({ enabled: false, urgentSenders: [], categories: { mail: true, calendar: true, jobs: false } })
    expect(SettingsSnapshot.safeParse(s).success).toBe(true)
  })
})

describe('the Settings route', () => {
  it('switches jobs on and the schedule starts; the choice is kept and the dashboards are told', async () => {
    const p = probe('a', 'every 10 minutes')
    const d = await daemon([p])
    const settingsEvents = () => d.events.filter((e) => e.type === 'settings.update' || e.type === 'snapshot.reset').length
    const before = settingsEvents()
    const res = await put(d, JobsRoutes.jobsSettings, { enabled: true })
    expect(res.status).toBe(200)
    expect(await json(res)).toMatchObject({ enabled: true, claudeAllowed: false })
    expect(settingsEvents()).toBeGreaterThan(before)
    expect(d.daemon.features.jobs.enabled()).toBe(true)
    d.jobClock?.advance(10 * 60_000)
    await settle()
    expect(p.calls).toBe(1)
    expect(d.daemon.ctx.store.kvGet('jobs.settings')).toEqual({ enabled: true })
    // Switching off again stops it.
    await put(d, JobsRoutes.jobsSettings, { enabled: false })
    d.jobClock?.advance(60 * 60_000)
    await settle()
    expect(p.calls).toBe(1)
  })

  it('a job can be switched off or given a new schedule; a bad schedule, an unknown job and an odd body are refused', async () => {
    const d = await daemon([probe('a', 'daily 07:30'), probe('b', 'daily 08:00')], { enabled: true })
    const ok = await put(d, JobsRoutes.jobsSettings, { jobs: { a: { enabled: false }, b: { schedule: 'every 5 minutes' } } })
    expect(ok.status).toBe(200)
    const list = (await json<{ list: Array<{ id: string; enabled: boolean; schedule: string }> }>(ok)).list
    expect(list.map((j) => [j.id, j.enabled, j.schedule])).toEqual([
      ['a', false, 'daily 07:30'],
      ['b', true, 'every 5 minutes'],
      ['briefing.morning', true, 'daily 07:00'],
    ])
    for (const bad of [{ jobs: { b: { schedule: 'whenever' } } }, { jobs: { nope: { enabled: true } } }, {}, { enabled: 'yes' }, { surprise: true }, { jobs: { b: { color: 'red' } } }]) {
      const r = await put(d, JobsRoutes.jobsSettings, bad)
      expect([JSON.stringify(bad), r.status]).toEqual([JSON.stringify(bad), 400])
    }
    // Nothing of the refused ones was kept.
    expect(d.daemon.ctx.snapshots.settings().jobs?.list.find((j) => j.id === 'b')?.schedule).toBe('every 5 minutes')
    const anon = await d.call(JobsRoutes.jobsSettings, { method: 'PUT', json: { enabled: false }, cookie: false })
    expect(anon.status).toBeGreaterThanOrEqual(401)
    expect(d.daemon.features.jobs.jobsEnabled()).toBe(true)
  })
})

describe('Run now', () => {
  it('starts the job, answers at once, logs the run (counts only) and refuses a second one while it runs', async () => {
    const p = probe('a', 'daily 07:30', false, true)
    const d = await daemon([p], { enabled: true })
    const first = await json<{ accepted: boolean; runId?: string }>(await run(d, 'a'))
    expect(first.accepted).toBe(true)
    expect(first.runId).toMatch(/^run-/)
    await settle()
    expect(p.calls).toBe(1)
    const second = await json<{ accepted: boolean; reason?: string }>(await run(d, 'a'))
    expect(second).toEqual({ accepted: false, reason: 'running' })
    p.release()
    await settle()
    const runs = new JobRunStore(d.daemon.ctx.store).list({ job: 'a' })
    expect(runs.map((r) => [r.kind, r.outcome, r.errorCode])).toEqual([
      ['manual', 'refused', 'running'],
      ['manual', 'ok', undefined],
    ].reverse())
    const ok = runs.find((r) => r.outcome === 'ok')
    expect(ok?.stats).toBeUndefined()
    expect(d.daemon.ctx.snapshots.settings().jobs?.list[0]).toMatchObject({ outcome: 'ok' })
  })

  it('records counts and cost of a finished run in job_runs', async () => {
    const p = probe('a')
    const d = await daemon([p], { enabled: true })
    await run(d, 'a')
    await settle()
    const [r] = new JobRunStore(d.daemon.ctx.store).list({ job: 'a' })
    expect(r).toMatchObject({ kind: 'manual', outcome: 'ok', stats: { items: 2 }, costUsd: 0.01 })
  })

  it('an unknown job is a 404; while only notifications are on, jobs refuse with "off"', async () => {
    const p = probe('a')
    const d = await daemon([p])
    await put(d, JobsRoutes.notificationsSettings, { enabled: true })
    expect((await run(d, 'nope')).status).toBe(404)
    expect(await json(await run(d, 'a'))).toEqual({ accepted: false, reason: 'off' })
    expect(p.calls).toBe(0)
  })

  it('needs the session cookie', async () => {
    const d = await daemon([probe('a')], { enabled: true })
    const r = await d.call(JobsRoutes.jobRun('a'), { method: 'POST', json: {}, cookie: false })
    expect(r.status).toBeGreaterThanOrEqual(401)
  })
})

describe('scheduled runs through the daemon', () => {
  it('a due job runs on the fake clock, is logged as scheduled, and Settings shows its last and next run', async () => {
    const p = probe('a', 'every 30 minutes')
    const d = await daemon([p], { enabled: true })
    d.jobClock?.advance(30 * 60_000)
    await settle()
    expect(p.calls).toBe(1)
    expect(new JobRunStore(d.daemon.ctx.store).latest('a')).toMatchObject({ kind: 'scheduled', outcome: 'ok' })
    const item = d.daemon.ctx.snapshots.settings().jobs?.list[0]
    expect(item?.lastRun).toBeDefined()
    expect(Date.parse(item?.nextRun ?? '')).toBe(T0 + 60 * 60_000)
  })

  it('after a restart a job that missed its slot while the daemon was down runs once, at the first look', async () => {
    const p = probe('a', 'daily 07:30')
    const d = await daemon([p]) // off
    const runs = new JobRunStore(d.daemon.ctx.store)
    runs.start({ job: 'a', kind: 'scheduled', started: new Date(T0 - 2 * 86_400_000).toISOString() })
    await put(d, JobsRoutes.jobsSettings, { enabled: true })
    d.jobClock?.advance(0)
    await settle()
    expect(p.calls).toBe(1)
    d.jobClock?.advance(30 * 60_000)
    await settle()
    expect(p.calls).toBe(1)
  })

  it('a job that uses Claude is refused (not started) until the owner allows it in Settings', async () => {
    const p = probe('c', 'daily 07:30', true)
    const d = await daemon([p], { enabled: true })
    expect(await json(await run(d, 'c'))).toEqual({ accepted: false, reason: 'claude_not_allowed' })
    expect(p.calls).toBe(0)
    expect(new JobRunStore(d.daemon.ctx.store).latest('c')).toMatchObject({ outcome: 'refused', errorCode: 'claude_not_allowed' })
    await put(d, JobsRoutes.jobsSettings, { claudeAllowed: true })
    expect((await json<{ accepted: boolean }>(await run(d, 'c'))).accepted).toBe(true)
    await settle()
    expect(p.calls).toBe(1)
  })

  it('a failed scheduled run adds a quiet line to the list only when notifications and the jobs category are on', async () => {
    const failing: JobHandler = { id: 'f', label: 'Nightly tidy', schedule: 'every 10 minutes', usesClaude: false, run: async () => { throw new Error('boom with mail text') } }
    const registry = createJobRegistry()
    registry.register(failing)
    const d = await makeDaemon({ jobs: { fakeClock: true, registry, enabled: true } })
    open.push(d)
    await d.daemon.features.jobs.start()
    await put(d, JobsRoutes.notificationsSettings, { enabled: true })
    d.jobClock?.advance(10 * 60_000)
    await settle()
    expect(d.daemon.features.jobs.notifications.list()).toEqual([]) // category "jobs" is off by default
    await put(d, JobsRoutes.notificationsSettings, { categories: { jobs: true } })
    d.jobClock?.advance(10 * 60_000)
    await settle()
    const list = d.daemon.features.jobs.notifications.list()
    expect(list.map((n) => [n.title, n.priority, n.area, n.source])).toEqual([['Nightly tidy failed', 'P2', 'system', 'job']])
    expect(JSON.stringify(list)).not.toContain('boom')
  })
})

describe('Claude permission is never implied', () => {
  it('under the subscription login and with an API key alike, the switch starts off and a Claude job is refused', async () => {
    for (const authMode of ['local-login', 'api-key'] as const) {
      const p = probe('c', 'daily 07:30', true)
      const registry = createJobRegistry()
      registry.register(p.handler)
      const d = await makeDaemon({ config: { authMode }, jobs: { fakeClock: true, registry, enabled: true } })
      open.push(d)
      expect(d.daemon.ctx.snapshots.claudeMode()).toBe(authMode)
      expect(d.daemon.ctx.snapshots.settings().jobs?.claudeAllowed).toBe(false)
      expect(await json(await run(d, 'c'))).toEqual({ accepted: false, reason: 'claude_not_allowed' })
      expect(p.calls).toBe(0)
    }
  })
})

describe('jobs on, notifications off', () => {
  it('the snapshot has no notifications list and the situation says nothing about them', async () => {
    const d = await daemon([probe('a')], { enabled: true })
    expect('notifications' in d.daemon.ctx.snapshots.build()).toBe(false)
    expect(d.laneExtras.situation?.()).not.toMatch(/notification/)
  })
})

describe('the situation block', () => {
  it('is empty while everything is off, and says what is on once it is', async () => {
    const d = await daemon([probe('a')])
    expect(d.laneExtras.situation?.()).toBeUndefined()
    await put(d, JobsRoutes.jobsSettings, { enabled: true })
    expect(d.laneExtras.situation?.()).toBe('Background jobs are on, rule-based only (Claude is not allowed for them).')
    await put(d, JobsRoutes.jobsSettings, { claudeAllowed: true })
    expect(d.laneExtras.situation?.()).toBe('Background jobs are on and may use Claude.')
    await put(d, JobsRoutes.notificationsSettings, { enabled: true })
    expect(d.laneExtras.situation?.()).toBe('Background jobs are on and may use Claude. No unread notifications.')
  })

  it('stays the same string as time passes, and only changes when a count bucket does', async () => {
    const d = await daemon([probe('a')])
    await put(d, JobsRoutes.notificationsSettings, { enabled: true })
    const n = d.daemon.features.jobs.notifications
    n.raise({ priority: 'P1', title: 'one', area: 'system' })
    const one = d.laneExtras.situation?.()
    expect(one).toBe('1 unread notification.')
    d.clock.advance(3 * 3_600_000)
    expect(d.laneExtras.situation?.()).toBe(one)
    for (let i = 2; i <= 12; i++) n.raise({ priority: 'P2', title: `n${i}`, area: 'system' })
    expect(d.laneExtras.situation?.()).toBe('9+ unread notifications.')
    n.raise({ priority: 'P0', title: 'now', area: 'system', source: 'system' })
    expect(d.laneExtras.situation?.()).toBe('9+ unread notifications, 1 urgent.')
  })

  it('holds no mail text, whatever the notifications say', async () => {
    const d = await daemon([probe('a')])
    await put(d, JobsRoutes.notificationsSettings, { enabled: true })
    d.daemon.features.jobs.notifications.raise({ priority: 'P1', title: 'CANARY-SUBJECT-9', body: 'CANARY-BODY-9', area: 'comms', source: 'mail' })
    expect(d.laneExtras.situation?.()).not.toMatch(/CANARY/)
  })

  it('situationLine is pure: same input, same line; buckets cap at 9+', () => {
    const base = { jobsOn: false, claudeAllowed: false, notificationsOn: true, unread: 3, urgent: 0 }
    expect(situationLine(base)).toBe('3 unread notifications.')
    expect(situationLine(base)).toBe(situationLine({ ...base }))
    expect(situationLine({ ...base, jobsOn: false, notificationsOn: false })).toBeUndefined()
    expect([bucket(0), bucket(9), bucket(10), bucket(400), bucket(-2)]).toEqual(['0', '9', '9+', '9+', '0'])
  })
})
