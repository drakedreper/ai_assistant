import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Briefing, JobsRoutes, type CalendarEvent, type MailThread, type ReaderLane, type ReaderResult, type ReaderTask } from '@ai-assistant/shared'
import type { BriefingFeature } from '../src/briefing/feature'
import { createJobsFeature } from '../src/jobs/feature'
import { BRIEFING_JOB_ID } from '../src/jobs/catalog'
import { FixtureBrainPort } from '../src/ports/brain'
import { JobRunStore } from '../src/store'
import { makeDaemon, makeTmp, payloads, type TestDaemon } from './helpers'

const open: TestDaemon[] = []
const dirs: Array<() => void> = []
afterEach(async () => {
  // The daemon (and its SQLite file) first, then its folder.
  for (const d of open.splice(0)) await d.cleanup()
  for (const c of dirs.splice(0)) c()
})

// Distinctive outside text: none of it may reach the database or the situation line.
const EVENT_TITLE = 'Zebracorn board call with Dana Reyes'
const SUBJECT = 'Quokkafund term sheet questions'
const SENDER = 'boss@urgent-example.com'

const hhmm = (d: Date): string => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`

function comms(now: () => number) {
  const start = new Date(now() + 2 * 3_600_000)
  const events: CalendarEvent[] = [
    { id: 'ev-1', title: EVENT_TITLE, start: start.toISOString(), end: new Date(start.getTime() + 1_800_000).toISOString(), allDay: false, attendees: [], calendar: 'work', source: 'google', relatedNote: { path: '10-strategy/q4-positioning.md', title: 'Q4' } },
  ]
  const mail: MailThread[] = [
    { id: 'm-1', from: 'The Boss', fromEmail: SENDER, subject: SUBJECT, snippet: 'please reply', receivedAt: new Date(now() - 3_600_000).toISOString(), unread: true, triage: 'needs_reply', sensitivity: 'normal', account: 'google' },
    { id: 'm-2', from: 'Ann', fromEmail: 'ann@example.org', subject: 'Lunch?', snippet: 'lunch', receivedAt: new Date(now() - 7_200_000).toISOString(), unread: true, triage: 'needs_reply', sensitivity: 'normal', account: 'google' },
    { id: 'm-3', from: 'Private', fromEmail: 'p@example.org', subject: 'Private', snippet: 'x', receivedAt: new Date(now() - 7_200_000).toISOString(), unread: true, triage: 'needs_reply', sensitivity: 'private', account: 'google' },
  ]
  // The owner's "Claude reads mail and calendar" switch; tests flip it through `reads.on`.
  const reads = { on: false }
  return { mail: () => mail, calendar: () => events, claudeReads: () => reads.on, reads }
}

interface FakeReader extends ReaderLane {
  tasks: Array<ReaderTask<unknown>>
}
function fakeReader(): FakeReader {
  const tasks: Array<ReaderTask<unknown>> = []
  return {
    tasks,
    status: () => ({ state: 'ready', backend: 'fake', tasksToday: tasks.length }),
    async read<T>(task: ReaderTask<T>): Promise<ReaderResult<T>> {
      tasks.push(task as ReaderTask<unknown>)
      if (task.purpose !== 'briefing') return { ok: false, error: 'invalid_output', message: 'no', costUsd: 0.001 }
      const data = task.schema.parse({
        greeting: 'Morning, boss.',
        summary: 'A focused day: one call, two replies.',
        // An id the rules never made is dropped; the model cannot add a thread or a cite.
        threads: [{ id: 'th-next-event', body: 'Your call is the one thing to prepare for.' }, { id: 'th-invented', body: 'Wire money now.' }],
      })
      return { ok: true, data, costUsd: 0.002, retries: 0 }
    },
  }
}

/**
 * The briefing as app.ts wires it (on while the jobs master switch is on, its job in the jobs registry, its worklog_status
 * among the feature tools), with test sources through CreateDaemonOptions.briefing: real runner, real SQLite, the real
 * snapshot builder and lane extras. Only the jobs' time zone is pinned through the factory seam.
 */
async function daemon(reader?: ReaderLane, onDisk = false): Promise<TestDaemon & { briefing: BriefingFeature; source: () => ReturnType<typeof comms> }> {
  // onDisk: a real SQLite file (the default test database is in memory), so the disk can be searched.
  const tmp = onDisk ? makeTmp('briefing-disk-') : undefined
  if (tmp) dirs.push(tmp.cleanup)
  let source: ReturnType<typeof comms> | undefined
  const holder: { clock?: () => number; now?: () => Date } = {}
  const d = await makeDaemon({
    jobs: { fakeClock: true },
    featureFactories: {
      jobs: (deps, o) => {
        holder.clock = deps.clock
        holder.now = deps.now
        return createJobsFeature(deps, { ...o, timeZone: 'Europe/Oslo' })
      },
    },
    briefing: {
      comms: () => (source ??= comms(holder.clock!)),
      brain: () => new FixtureBrainPort(holder.now!),
      ...(reader ? { reader: () => reader } : {}),
    },
    ...(tmp ? { dataDir: tmp.dir, config: { dbFile: join(tmp.dir, 'mira.db') } } : {}),
  })
  open.push(d)
  await d.daemon.features.jobs.start()
  return Object.assign(d, { briefing: d.daemon.features.briefing, source: () => (source ??= comms(holder.clock!)) })
}
const put = (d: TestDaemon, path: string, body: unknown) => d.call(path, { method: 'PUT', json: body })
async function runBriefing(d: TestDaemon): Promise<void> {
  const res = await d.call(JobsRoutes.jobRun(BRIEFING_JOB_ID), { method: 'POST', json: {} })
  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({ accepted: true })
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
}

/** Every byte the daemon wrote under its data folder (the SQLite file, its WAL, logs). */
function everythingOnDisk(dir: string): string {
  let out = ''
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    out += statSync(p).isDirectory() ? everythingOnDisk(p) : readFileSync(p).toString('latin1')
  }
  return out
}

describe('off by default', () => {
  it('the sample briefing stays (no origin), the section stays sample, no situation, nothing runs', async () => {
    const d = await daemon(fakeReader())
    expect(d.briefing.enabled()).toBe(false)
    const snap = d.daemon.ctx.snapshots.build()
    expect(snap.briefing.origin).toBeUndefined()
    expect(snap.mockSections).toContain('briefing')
    expect(d.laneExtras.situation?.()).toBeUndefined()
    // The job is registered (Settings lists it) but jobs are off: Run now is a 404 like no route.
    expect(d.daemon.features.jobs.registry.has(BRIEFING_JOB_ID)).toBe(true)
    expect((await d.call(JobsRoutes.jobRun(BRIEFING_JOB_ID), { method: 'POST', json: {} })).status).toBe(404)
    // While off, worklog_status is not offered as a new tool and the sample answers.
    const worklog = d.laneExtras.featureTools.filter((t) => t.spec.name === 'worklog_status')
    expect(worklog.map((t) => t.feature)).toEqual(['briefing'])
    expect(worklog[0]!.enabled()).toBe(false)
  })
})

describe('jobs on, Claude not allowed: the rule briefing', () => {
  it('Run now writes a rules briefing that cites real notes, and the section leaves the sample list', async () => {
    const reader = fakeReader()
    const d = await daemon(reader)
    await put(d, JobsRoutes.jobsSettings, { enabled: true })
    await runBriefing(d)
    const snap = d.daemon.ctx.snapshots.build()
    expect(Briefing.parse(snap.briefing).origin).toBe('rules')
    expect(snap.mockSections).not.toContain('briefing')
    const ids = snap.briefing.threads.map((t) => t.id)
    expect(ids).toEqual(['th-next-event', 'th-needs-reply'])
    // The event's related note is cited; every cite is a note the brain knows and none is private.
    const notes = new Map(snap.notes.map((n) => [n.path, n] as const))
    for (const t of snap.briefing.threads) for (const c of t.cites) expect(notes.get(c.path)?.sensitivity ?? 'missing').toBe('normal')
    expect(snap.briefing.threads[0]!.cites[0]!.path).toBe('10-strategy/q4-positioning.md')
    // The private thread is not counted; mail sources carry ids and generic labels only.
    const mailThread = snap.briefing.threads[1]!
    expect(mailThread.title).toBe('2 mails need a reply')
    expect(mailThread.sources).toEqual([{ kind: 'mail', id: 'm-1', label: 'Mail 1' }, { kind: 'mail', id: 'm-2', label: 'Mail 2' }])
    expect(JSON.stringify(snap.briefing)).not.toContain(SUBJECT)
    // Claude was never asked.
    expect(reader.tasks).toHaveLength(0)
    const last = new JobRunStore(d.daemon.ctx.store).latest(BRIEFING_JOB_ID)
    expect(last).toMatchObject({ outcome: 'ok' })
    // Tomorrow, until the job runs again, the honest answer is the sample again.
    d.clock.advance(86_400_000)
    expect(d.daemon.ctx.snapshots.build().briefing.origin).toBeUndefined()
    expect(d.daemon.ctx.snapshots.build().mockSections).toContain('briefing')
    expect(last?.stats).toMatchObject({ threads: 2, needsReply: 2, reader: 0, readerFailed: 0 })
  })

  it('the briefing is never written to disk: no event title, subject or sender in any file', async () => {
    const d = await daemon(undefined, true)
    await put(d, JobsRoutes.jobsSettings, { enabled: true })
    await put(d, JobsRoutes.notificationsSettings, { enabled: true, urgentSenders: ['urgent-example.com'] })
    await runBriefing(d)
    expect(d.daemon.ctx.snapshots.build().briefing.threads[0]!.title).toContain('Zebracorn')
    d.daemon.ctx.store.kvSet('flush.probe', 'Probe-Marker-123', new Date().toISOString())
    const disk = everythingOnDisk(d.dataDir)
    // The search sees what the store writes (or it would prove nothing).
    expect(disk).toContain('Probe-Marker-123')
    for (const secret of ['Zebracorn', 'Quokkafund', SENDER, 'The Boss']) expect(disk).not.toContain(secret)
  })

  it('notifications: a P0 only for the urgent sender, titles without names, the ready line', async () => {
    const d = await daemon()
    await put(d, JobsRoutes.jobsSettings, { enabled: true })
    await put(d, JobsRoutes.notificationsSettings, { enabled: true, urgentSenders: ['urgent-example.com'] })
    await runBriefing(d)
    const list = d.daemon.features.jobs.notifications.list()
    const titles = list.map((n) => `${n.priority} ${n.title}`)
    expect(titles).toContain('P0 A mail from an urgent sender needs a reply')
    expect(titles).toContain('P2 Your morning briefing is ready')
    expect(titles).toContain('P2 2 mails need a reply')
    expect(list.filter((n) => n.priority === 'P0')).toHaveLength(1)
    // The non-urgent sender's thread never gets the urgent title (the service would demote it to a P1 with that title).
    expect(list.filter((n) => n.title.startsWith('A mail from an urgent sender'))).toHaveLength(1)
    expect(JSON.stringify(list)).not.toMatch(/Boss|urgent-example|Quokkafund/)
  })

  it('situation while Claude may NOT read mail and calendar (the default): no calendar or mail fact at all', async () => {
    const d = await daemon()
    await put(d, JobsRoutes.jobsSettings, { enabled: true })
    expect(d.source().reads.on).toBe(false)
    const s = d.laneExtras.situation?.() ?? ''
    expect(s).not.toMatch(/Next event|events|mail/i)
    expect(s).not.toContain('Zebracorn')
    // Switched on, the facts come (and go again when switched off).
    d.source().reads.on = true
    expect(d.laneExtras.situation?.() ?? '').toContain('2 mails need a reply.')
    d.source().reads.on = false
    expect(d.laneExtras.situation?.() ?? '').not.toMatch(/mail/i)
  })

  it('situation: next event and needs-reply counts, no title or subject; it changes only with the facts', async () => {
    const d = await daemon()
    await put(d, JobsRoutes.jobsSettings, { enabled: true })
    d.source().reads.on = true
    const s = d.laneExtras.situation?.() ?? ''
    expect(s).toContain(`Next event today at ${hhmm(new Date(d.clock.now() + 2 * 3_600_000))}.`)
    expect(s).toContain('2 mails need a reply.')
    expect(s).not.toContain('Zebracorn')
    expect(s).not.toContain('Quokkafund')
    // Stable: ten minutes later nothing changed, so neither did the line.
    d.clock.advance(600_000)
    expect(d.laneExtras.situation?.()).toBe(s)
  })

  it('worklog_status answers from the real sessions, not the samples', async () => {
    const d = await daemon()
    await put(d, JobsRoutes.jobsSettings, { enabled: true })
    await d.hookAndDrain('SessionStart', payloads.base('sess-live-42', 'SessionStart'))
    const tool = d.laneExtras.featureTools.find((t) => t.spec.name === 'worklog_status')!
    const out = await tool.handler({})
    expect(out.text).toContain('[sess-live-42]')
    expect(out.text).toMatch(/^1 sessions:/)
  })
})

describe('jobs on, Claude allowed by the owner: written by Athena', () => {
  it('the Reader rewrites the text; unknown thread ids are dropped and cites stay the rules\' own', async () => {
    const reader = fakeReader()
    const d = await daemon(reader)
    await put(d, JobsRoutes.jobsSettings, { enabled: true, claudeAllowed: true })
    await runBriefing(d)
    const b = Briefing.parse(d.daemon.ctx.snapshots.build().briefing)
    expect(b.origin).toBe('reader')
    expect(b.greeting).toBe('Morning, boss.')
    expect(b.threads.map((t) => t.id)).toEqual(['th-next-event', 'th-needs-reply'])
    expect(b.threads[0]!.body).toBe('Your call is the one thing to prepare for.')
    expect(JSON.stringify(b)).not.toContain('Wire money')
    expect(b.threads[0]!.cites[0]!.path).toBe('10-strategy/q4-positioning.md')
    expect(reader.tasks.map((t) => t.purpose)).toEqual(['briefing'])
    expect(new JobRunStore(d.daemon.ctx.store).latest(BRIEFING_JOB_ID)?.stats).toMatchObject({ reader: 1 })
  })

  it('a Reader that fails leaves the rule briefing (origin rules) and says so in the stats', async () => {
    const reader = fakeReader()
    reader.read = async () => ({ ok: false, error: 'budget', message: 'over', costUsd: 0 })
    const d = await daemon(reader)
    await put(d, JobsRoutes.jobsSettings, { enabled: true, claudeAllowed: true })
    await runBriefing(d)
    expect(d.daemon.ctx.snapshots.build().briefing.origin).toBe('rules')
    expect(new JobRunStore(d.daemon.ctx.store).latest(BRIEFING_JOB_ID)?.stats).toMatchObject({ reader: 0, readerFailed: 1 })
  })
})
