import { afterEach, describe, expect, it } from 'vitest'
import type { BudgetGuard, JobClock, JobContext, JobHandler, JobRunnerDeps, JobRunRecord } from '@ai-assistant/shared'
import { createJobRunner, type JobRunnerOptions } from '../src/jobs/runner'

const z = (iso: string): number => Date.parse(iso)
const OSLO = 'Europe/Oslo'

/** A clock with two ways to move: advance fires every timer on the way, sleep jumps like a PC that slept (due timers fire once, late). */
function fakeClock(startIso: string): JobClock & { set(ms: number): void; advance(ms: number): void; sleep(ms: number): void; pending(): number; t(): number } {
  let t = z(startIso)
  let next = 1
  const timers = new Map<number, { at: number; fn: () => void }>()
  const fireDue = (): void => {
    for (;;) {
      const due = [...timers.entries()].filter(([, x]) => x.at <= t).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0]
      if (!due) return
      timers.delete(due[0])
      due[1].fn()
    }
  }
  return {
    now: () => new Date(t),
    setTimeout(fn, ms) {
      const id = next++
      timers.set(id, { at: t + Math.max(0, ms), fn })
      return id
    },
    clearTimeout: (h) => void timers.delete(h as number),
    set: (ms) => void (t = ms),
    t: () => t,
    pending: () => timers.size,
    sleep(ms) {
      t += ms
      fireDue()
    },
    advance(ms) {
      const end = t + ms
      for (;;) {
        const due = [...timers.entries()].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0]
        if (!due) break
        timers.delete(due[0])
        t = Math.max(t, due[1].at)
        due[1].fn()
      }
      t = end
    },
  }
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r))
}

const okBudget: BudgetGuard = { check: () => ({ ok: true }), record: () => undefined, status: () => ({ lanes: [], globalDailyCapUsd: 1, globalSpentTodayUsd: 0 }) }

/** Advance in half-hour steps and let each run finish before the next slot, as a real process would. */
async function stepThrough(r: { clock: { advance(ms: number): void } }, ms: number): Promise<void> {
  for (let done = 0; done < ms; done += 1_800_000) {
    r.clock.advance(Math.min(1_800_000, ms - done))
    await settle()
  }
}

interface Rig {
  clock: ReturnType<typeof fakeClock>
  records: JobRunRecord[]
  switches: { enabled: boolean; claudeAllowed: boolean }
  mode: { v: 'api-key' | 'local-login' }
  budget: { ok: boolean }
  last: Record<string, string>
  overrides: Record<string, { enabled?: boolean; schedule?: string }>
  runner: ReturnType<typeof createJobRunner>
}

const open: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const c of open.splice(0)) await c()
})

function rig(startIso: string, handlers: JobHandler[], over: Partial<JobRunnerOptions> = {}, on = true): Rig {
  const clock = fakeClock(startIso)
  const records: JobRunRecord[] = []
  const switches = { enabled: on, claudeAllowed: false }
  const mode = { v: 'local-login' as 'api-key' | 'local-login' }
  const budget = { ok: true }
  const last: Record<string, string> = {}
  const overrides: Rig['overrides'] = {}
  let n = 0
  const deps: JobRunnerDeps = {
    clock,
    budget: { ...okBudget, check: () => (budget.ok ? { ok: true } : { ok: false, reason: 'daily budget used up' }) },
    switches: () => switches,
    authMode: () => mode.v,
    record: (r) => void records.push(r),
  }
  const runner = createJobRunner(deps, {
    handlers: () => handlers,
    timeZone: OSLO,
    tickMs: 60_000,
    maxRunMs: 10 * 60_000,
    override: (id) => overrides[id],
    lastStarted: (id) => last[id],
    newId: (p) => `${p}-${++n}`,
    ...over,
  })
  open.push(() => runner.stop())
  return { clock, records, switches, mode, budget, last, overrides, runner }
}

const job = (id: string, schedule: string, run: JobHandler['run'] = async () => ({ outcome: 'ok' }), usesClaude = false): JobHandler => ({ id, label: id, schedule, usesClaude, run })

describe('off by default', () => {
  it('schedules nothing and runs nothing while the jobs switch is off', async () => {
    const calls: string[] = []
    const r = rig('2026-11-02T10:00:00Z', [job('a', 'every 1 minutes', async () => (calls.push('a'), { outcome: 'ok' }))], {}, false)
    r.runner.start()
    expect(r.clock.pending()).toBe(0)
    r.clock.advance(3 * 86_400_000)
    await settle()
    expect(calls).toEqual([])
    expect(r.records).toEqual([])
  })

  it('switching on later (and telling the runner) starts the schedule; a manual run while off is refused and recorded', async () => {
    const calls: string[] = []
    const r = rig('2026-11-02T10:00:00Z', [job('a', 'every 10 minutes', async () => (calls.push('a'), { outcome: 'ok' }))], {}, false)
    r.runner.start()
    const refused = await r.runner.runNow('a')
    expect(refused).toMatchObject({ outcome: 'refused', errorCode: 'off' })
    expect(calls).toEqual([])
    r.switches.enabled = true
    r.runner.refresh()
    r.clock.advance(10 * 60_000)
    await settle()
    expect(calls).toEqual(['a'])
  })
})

describe('scheduling in the user time zone', () => {
  it('daily 07:30 Oslo runs at 06:30Z before the clock change and 05:30Z after it', async () => {
    const r = rig('2026-03-27T12:00:00Z', [job('d', 'daily 07:30')])
    r.runner.start()
    await stepThrough(r, 3 * 86_400_000)
    expect(r.records.map((x) => x.startedAt)).toEqual(['2026-03-28T06:30:00.000Z', '2026-03-29T05:30:00.000Z', '2026-03-30T05:30:00.000Z'])
    expect(r.records.every((x) => x.kind === 'scheduled' && x.outcome === 'ok')).toBe(true)
  })

  it('daily 02:30 on the night the clock goes back runs once', async () => {
    const r = rig('2026-10-24T12:00:00Z', [job('d', 'daily 02:30')])
    r.runner.start()
    await stepThrough(r, 2 * 86_400_000)
    expect(r.records.map((x) => x.startedAt)).toEqual(['2026-10-25T00:30:00.000Z', '2026-10-26T01:30:00.000Z'])
  })

  it('a schedule override from Settings replaces the job schedule at once', async () => {
    const r = rig('2026-11-02T10:00:00Z', [job('d', 'daily 07:30')])
    r.runner.start()
    r.overrides.d = { schedule: 'every 30 minutes' }
    r.runner.refresh()
    r.clock.advance(30 * 60_000)
    await settle()
    expect(r.records).toHaveLength(1)
    // A schedule nobody can parse is ignored: the job keeps its own.
    r.overrides.d = { schedule: 'whenever' }
    expect(r.runner.status()[0]?.nextRun).toBe('2026-11-03T06:30:00.000Z')
  })

  it('a job the user switched off does not run', async () => {
    const r = rig('2026-11-02T10:00:00Z', [job('d', 'every 5 minutes')])
    r.overrides.d = { enabled: false }
    r.runner.start()
    r.clock.advance(60 * 60_000)
    await settle()
    expect(r.records).toEqual([])
    expect(r.runner.status()[0]?.nextRun).toBeUndefined()
  })
})

describe('catch-up', () => {
  it('after a sleep of three days a daily job runs ONCE, late, and the next slot is in the future', async () => {
    const r = rig('2026-11-02T10:00:00Z', [job('d', 'daily 07:30')])
    r.runner.start()
    r.clock.sleep(3 * 86_400_000 + 3_600_000) // the PC slept; the timer wakes late
    await settle()
    expect(r.records).toHaveLength(1)
    expect(r.records[0]?.startedAt).toBe('2026-11-05T11:00:00.000Z')
    expect(Date.parse(r.runner.status()[0]?.nextRun ?? '')).toBeGreaterThan(r.clock.t())
    r.clock.advance(60_000)
    await settle()
    expect(r.records).toHaveLength(1)
  })

  it('after a restart a job whose slot passed while the daemon was down runs at once; one that did not is left alone', async () => {
    const r = rig('2026-11-02T10:00:00Z', [job('late', 'daily 07:30'), job('fresh', 'daily 07:30'), job('never', 'daily 07:30')])
    r.last.late = '2026-11-01T06:30:00.000Z' // last ran yesterday morning; today 07:30 Oslo passed hours ago
    r.last.fresh = '2026-11-02T08:00:00.000Z' // ran this morning after the slot
    r.runner.start()
    r.clock.advance(0)
    await settle()
    expect(r.records.map((x) => x.jobId)).toEqual(['late'])
  })

  it('a clock set backwards pulls a far-off next run back to the real next slot', () => {
    const r = rig('2026-11-02T10:00:00Z', [job('d', 'daily 07:30')])
    r.runner.start()
    expect(r.runner.status()[0]?.nextRun).toBe('2026-11-03T06:30:00.000Z')
    r.clock.set(z('2026-10-20T10:00:00Z')) // two weeks back
    expect(r.runner.status()[0]?.nextRun).toBe('2026-10-21T05:30:00.000Z')
  })
})

describe('single flight', () => {
  it('a second run while one is running is refused, and a slot that passes meanwhile does not start another', async () => {
    let release: () => void = () => undefined
    let started = 0
    const r = rig('2026-11-02T10:00:00Z', [
      job('slow', 'every 1 minutes', () => {
        started++
        return new Promise((resolve) => (release = () => resolve({ outcome: 'ok' })))
      }),
    ])
    r.runner.start()
    r.clock.advance(60_000)
    await settle()
    expect(started).toBe(1)
    const second = await r.runner.runNow('slow')
    expect(second).toMatchObject({ outcome: 'refused', errorCode: 'running' })
    r.clock.advance(5 * 60_000)
    await settle()
    expect(started).toBe(1)
    expect(r.runner.status()[0]?.running).toBe(true)
    release()
    await settle()
    expect(r.runner.status()[0]?.running).toBe(false)
    expect(r.records.map((x) => x.outcome)).toEqual(['refused', 'ok'])
    // Free again: a manual run now starts.
    const t = r.runner.trigger('slow')
    expect(t.accepted).toBe(true)
    release()
    await t.done
  })
})

describe('Claude only when the owner allowed it', () => {
  it('a job that uses Claude is refused (and never started) until the owner allows it, whatever the auth mode', async () => {
    const calls: string[] = []
    const r = rig('2026-11-02T10:00:00Z', [job('c', 'every 1 minutes', async () => (calls.push('c'), { outcome: 'ok' }), true)])
    r.runner.start()
    for (const mode of ['local-login', 'api-key'] as const) {
      r.mode.v = mode
      const rec = await r.runner.runNow('c')
      expect(rec).toMatchObject({ outcome: 'refused', errorCode: 'claude_not_allowed' })
    }
    r.clock.advance(5 * 60_000)
    await settle()
    expect(calls).toEqual([])
    expect(r.records.every((x) => x.outcome === 'refused')).toBe(true)
    r.switches.claudeAllowed = true
    expect(await r.runner.runNow('c')).toMatchObject({ outcome: 'ok' })
    expect(calls).toEqual(['c'])
  })

  it('beforeClaude answers no when the budget is used up, and no when the owner takes the permission back mid-run', async () => {
    const answers: unknown[] = []
    let ctxSeen: JobContext | undefined
    const r = rig('2026-11-02T10:00:00Z', [
      job(
        'c',
        'daily 07:30',
        async (ctx) => {
          ctxSeen = ctx
          answers.push(ctx.beforeClaude('secretary'))
          r.budget.ok = false
          answers.push(ctx.beforeClaude('secretary'))
          r.budget.ok = true
          r.switches.claudeAllowed = false
          answers.push(ctx.beforeClaude('secretary'))
          return { outcome: 'ok' }
        },
        true,
      ),
    ])
    r.switches.claudeAllowed = true
    r.runner.start()
    await r.runner.runNow('c')
    expect(answers).toEqual([{ ok: true }, { ok: false, reason: 'daily budget used up' }, { ok: false, reason: 'claude_not_allowed' }])
    expect(ctxSeen?.runId).toMatch(/^run-/)
  })
})

describe('what a run records', () => {
  it('a throwing job is failed with a code and never its message; stats keep only finite numbers', async () => {
    const r = rig('2026-11-02T10:00:00Z', [
      job('boom', 'daily 07:30', async () => {
        throw new Error('secret mail subject: Re: salary')
      }),
      job('stats', 'daily 07:30', async () => ({ outcome: 'ok', stats: { n: 3, bad: Number.NaN, inf: Number.POSITIVE_INFINITY }, costUsd: 0.5 })),
    ])
    r.runner.start()
    const boom = await r.runner.runNow('boom')
    expect(boom).toMatchObject({ outcome: 'failed', errorCode: 'error' })
    expect(JSON.stringify(r.records)).not.toContain('salary')
    const st = await r.runner.runNow('stats')
    expect(st.stats).toEqual({ n: 3 })
    expect(st.costUsd).toBe(0.5)
  })

  it('a run that goes past the limit is aborted and recorded as a timeout, and the job can run again', async () => {
    let signal: AbortSignal | undefined
    const r = rig('2026-11-02T10:00:00Z', [
      job('hang', 'daily 07:30', (ctx) => {
        signal = ctx.signal
        return new Promise(() => undefined)
      }),
    ])
    r.runner.start()
    const t = r.runner.trigger('hang')
    expect(t.accepted).toBe(true)
    r.clock.advance(10 * 60_000)
    const rec = await t.done
    expect(rec).toMatchObject({ outcome: 'failed', errorCode: 'timeout' })
    expect(signal?.aborted).toBe(true)
    expect(r.runner.status()[0]?.running).toBe(false)
  })

  it('stop aborts a running job and leaves no timer behind', async () => {
    let signal: AbortSignal | undefined
    const r = rig('2026-11-02T10:00:00Z', [
      job('hang', 'daily 07:30', (ctx) => {
        signal = ctx.signal
        return new Promise(() => undefined)
      }),
    ])
    r.runner.start()
    const t = r.runner.trigger('hang')
    await r.runner.stop()
    expect(signal?.aborted).toBe(true)
    expect((await t.done).errorCode).toBe('aborted')
    expect(r.clock.pending()).toBe(0)
  })

  it('an unknown job id is refused without throwing', () => {
    const r = rig('2026-11-02T10:00:00Z', [])
    expect(r.runner.has('nope')).toBe(false)
    expect(r.runner.trigger('nope').accepted).toBe(false)
  })

  it('refuses to register a job whose schedule it cannot read', () => {
    const r = rig('2026-11-02T10:00:00Z', [])
    expect(() => r.runner.register(job('x', 'whenever'))).toThrow(/not understood/)
    r.runner.register(job('y', 'hourly'))
    expect(r.runner.has('y')).toBe(true)
  })
})
