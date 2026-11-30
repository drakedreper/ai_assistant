import { jobMayUseClaude, type JobContext, type JobHandler, type JobOutcome, type JobRunner, type JobRunnerDeps, type JobRunRecord, type LaneId } from '@ai-assistant/shared'
import { nextRun, parseSchedule, type Schedule } from './schedule'

/** What the feature adds on top of the shared JobRunnerDeps. */
export interface JobRunnerOptions {
  /** The handlers (read on every decision, so a job registered later is picked up). */
  handlers: () => Iterable<JobHandler>
  /** The user's time zone for wall-clock schedules. */
  timeZone: string
  /** The longest the scheduler sleeps between looks (it also bounds the lateness after the PC slept). */
  tickMs: number
  /** A run is aborted after this long. */
  maxRunMs: number
  /** Per job: the user's switch and schedule override. */
  override?: (jobId: string) => { enabled?: boolean; schedule?: string } | undefined
  /** When the job last started (ISO), from the job_runs log: the baseline for catching up after a restart or a sleep. */
  lastStarted?: (jobId: string) => string | undefined
  newId: (prefix: string) => string
}

export interface JobTrigger {
  accepted: boolean
  runId?: string
  reason?: string
  /** Settles when the run is over (a refusal settles at once). Never rejects. */
  done: Promise<JobRunRecord>
}

export interface ScheduledJobRunner extends JobRunner {
  has(jobId: string): boolean
  /** Start a run now without waiting for it (Settings "Run now"). */
  trigger(jobId: string): JobTrigger
  /** Switches or schedules changed: look again at once. */
  refresh(): void
}

interface JobState {
  schedule: string
  parsed: Schedule
  nextAt: number
  last?: JobRunRecord
}

const cleanStats = (stats: Record<string, number> | undefined): Record<string, number> | undefined => {
  if (!stats) return undefined
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(stats).slice(0, 40)) if (typeof v === 'number' && Number.isFinite(v)) out[k.slice(0, 40)] = v
  return out
}

/**
 * The job runner (plan phase 6). One timer, re-armed after every look: it sleeps until the earliest due job but never
 * longer than tickMs, so a PC that slept still catches up within one tick. Every rule of the JobRunner interface holds:
 * off until switched on, one run per job at a time, Claude only when jobMayUseClaude, the budget before any Claude call,
 * and time only from the injected clock.
 *
 * Catch-up: the baseline of a job is when it last started (from the log) or, for a new job, now. Every slot missed since
 * (asleep, the daemon down, a long run) counts as ONE run, never a burst. A clock that moves backwards pulls a far-off
 * next run back to the real next slot.
 */
export function createJobRunner(deps: JobRunnerDeps, opts: JobRunnerOptions): ScheduledJobRunner {
  const states = new Map<string, JobState>()
  const extra = new Map<string, JobHandler>()
  const running = new Map<string, { abort: AbortController; done: Promise<JobRunRecord> }>()
  let timer: unknown
  let started = false
  let stopped = false

  const all = (): JobHandler[] => {
    const seen = new Map<string, JobHandler>()
    for (const h of opts.handlers()) seen.set(h.id, h)
    for (const h of extra.values()) if (!seen.has(h.id)) seen.set(h.id, h)
    return [...seen.values()]
  }
  const find = (id: string): JobHandler | undefined => all().find((h) => h.id === id)
  const now = (): number => deps.clock.now().getTime()
  const on = (): boolean => deps.switches().enabled === true
  const jobOn = (id: string): boolean => opts.override?.(id)?.enabled !== false

  /** The job's state, recomputed when its schedule string changed. Undefined for a schedule nobody can parse. */
  function stateOf(h: JobHandler): JobState | undefined {
    const wanted = opts.override?.(h.id)?.schedule
    const schedule = wanted !== undefined && parseSchedule(wanted) ? wanted : h.schedule
    const parsed = parseSchedule(schedule)
    if (!parsed) return undefined
    const t = now()
    let s = states.get(h.id)
    if (!s || s.schedule !== schedule) {
      const baseline = !s ? Date.parse(opts.lastStarted?.(h.id) ?? '') : NaN
      s = { schedule, parsed, nextAt: nextRun(parsed, Number.isFinite(baseline) ? baseline : t, opts.timeZone), ...(s?.last ? { last: s.last } : {}) }
      states.set(h.id, s)
    }
    // The clock went back (or was set back): never wait longer than the real next slot.
    const fresh = nextRun(s.parsed, t, opts.timeZone)
    if (s.nextAt > fresh) s.nextAt = fresh
    return s
  }

  function record(h: JobHandler, kind: 'scheduled' | 'manual', runId: string, startedAt: string, outcome: JobOutcome, more: Partial<JobRunRecord> = {}): JobRunRecord {
    const rec: JobRunRecord = { runId, jobId: h.id, kind, startedAt, finishedAt: deps.clock.now().toISOString(), outcome, ...more }
    const s = states.get(h.id)
    if (s) s.last = rec
    try {
      deps.record(rec)
    } catch {
      // A broken log must not stop the scheduler.
    }
    return rec
  }

  const refused = (h: JobHandler, kind: 'scheduled' | 'manual', reason: string): JobTrigger => {
    const rec = record(h, kind, opts.newId('run'), deps.clock.now().toISOString(), 'refused', { errorCode: reason })
    return { accepted: false, reason, done: Promise.resolve(rec) }
  }

  function begin(h: JobHandler, kind: 'scheduled' | 'manual'): JobTrigger {
    if (!on()) return refused(h, kind, 'off')
    if (running.has(h.id)) return refused(h, kind, 'running')
    if (h.usesClaude && !jobMayUseClaude(deps.switches(), deps.authMode())) return refused(h, kind, 'claude_not_allowed')
    const runId = opts.newId('run')
    const startedAt = deps.clock.now().toISOString()
    const abort = new AbortController()
    const ctx: JobContext = {
      runId,
      now: () => deps.clock.now(),
      signal: abort.signal,
      beforeClaude(lane: LaneId) {
        if (!jobMayUseClaude(deps.switches(), deps.authMode())) return { ok: false, reason: 'claude_not_allowed' }
        const b = deps.budget.check(lane)
        return b.ok ? { ok: true } : { ok: false, reason: b.reason }
      },
    }
    let timeout: unknown
    // Ends the wait on a job that ignores its signal: at the time limit, or when the runner stops.
    const limit = new Promise<'timeout' | 'aborted'>((resolve) => {
      timeout = deps.clock.setTimeout(() => {
        resolve('timeout')
        abort.abort()
      }, opts.maxRunMs)
      abort.signal.addEventListener('abort', () => resolve('aborted'), { once: true })
    })
    const work = (async (): Promise<JobRunRecord> => {
      try {
        const r = await Promise.race([h.run(ctx), limit])
        if (r === 'timeout') return record(h, kind, runId, startedAt, 'failed', { errorCode: 'timeout' })
        if (r === 'aborted' || abort.signal.aborted) return record(h, kind, runId, startedAt, 'failed', { errorCode: 'aborted' })
        const stats = cleanStats(r.stats)
        return record(h, kind, runId, startedAt, r.outcome, {
          ...(r.errorCode ? { errorCode: r.errorCode.slice(0, 40) } : {}),
          ...(stats ? { stats } : {}),
          ...(typeof r.costUsd === 'number' && Number.isFinite(r.costUsd) ? { costUsd: r.costUsd } : {}),
          ...(r.commitSha ? { commitSha: r.commitSha.slice(0, 64) } : {}),
        })
      } catch {
        // The error text may hold anything a job read: only a code is kept.
        return record(h, kind, runId, startedAt, 'failed', { errorCode: abort.signal.aborted ? 'aborted' : 'error' })
      } finally {
        deps.clock.clearTimeout(timeout)
        running.delete(h.id)
        if (started && !stopped) arm()
      }
    })()
    running.set(h.id, { abort, done: work })
    return { accepted: true, runId, done: work }
  }

  function tick(): void {
    timer = undefined
    if (stopped || !started) return
    if (on()) {
      for (const h of all()) {
        if (!jobOn(h.id)) continue
        const s = stateOf(h)
        if (!s || s.nextAt > now()) continue
        // Every slot missed so far is ONE run; the next slot counts from now.
        s.nextAt = nextRun(s.parsed, now(), opts.timeZone)
        if (running.has(h.id)) continue
        begin(h, 'scheduled')
      }
    }
    arm()
  }

  function arm(): void {
    if (timer !== undefined) deps.clock.clearTimeout(timer)
    timer = undefined
    if (stopped || !started || !on()) return
    let delay = opts.tickMs
    for (const h of all()) {
      if (!jobOn(h.id) || running.has(h.id)) continue
      const s = stateOf(h)
      if (s) delay = Math.min(delay, Math.max(0, s.nextAt - now()))
    }
    timer = deps.clock.setTimeout(tick, delay)
  }

  return {
    register(handler) {
      if (!parseSchedule(handler.schedule)) throw new Error(`job ${handler.id}: schedule ${JSON.stringify(handler.schedule).slice(0, 40)} is not understood`)
      extra.set(handler.id, handler)
    },
    start() {
      if (started) return
      started = true
      stopped = false
      arm()
    },
    async stop() {
      stopped = true
      if (timer !== undefined) deps.clock.clearTimeout(timer)
      timer = undefined
      const open = [...running.values()]
      for (const r of open) r.abort.abort()
      await Promise.allSettled(open.map((r) => r.done))
      started = false
    },
    has: (jobId) => find(jobId) !== undefined,
    trigger(jobId) {
      const h = find(jobId)
      if (!h) return { accepted: false, reason: 'unknown_job', done: Promise.resolve({ runId: '', jobId, kind: 'manual', startedAt: deps.clock.now().toISOString(), finishedAt: deps.clock.now().toISOString(), outcome: 'refused', errorCode: 'unknown_job' }) }
      return begin(h, 'manual')
    },
    runNow(jobId) {
      return this.trigger(jobId).done
    },
    refresh() {
      if (started && !stopped) arm()
    },
    status() {
      return all().map((h) => {
        const s = stateOf(h)
        return { jobId: h.id, running: running.has(h.id), ...(s?.last ? { lastRun: s.last } : {}), ...(s && on() && jobOn(h.id) ? { nextRun: new Date(s.nextAt).toISOString() } : {}) }
      })
    },
  }
}
