import {
  DEFAULT_JOBS_SWITCHES,
  JobOutcome,
  JobsRoutes,
  JobsSettingsPatch,
  NotificationsSettingsPatch,
  type JobClock,
  type JobListItem,
  type JobRunRecord,
  type JobsSettings,
  type NotificationsSettings,
} from '@ai-assistant/shared'
import { buildSnapshot } from '@ai-assistant/shared/fixtures'
import { HttpError } from '../context'
import type { DaemonFeature, FeatureDeps, SettingsFragment, SnapshotFragment } from '../features'
import { createNotificationService, type NotificationService } from '../notify/service'
import { createJobRegistry, type JobRegistry } from '../ports/brain'
import { parseBody } from '../routes'
import { situationLine } from '../situation'
import { JobRunStore } from '../store'
import type { JobsConfig } from './config'
import { createJobRunner, type ScheduledJobRunner } from './runner'
import { parseSchedule, systemTimeZone, validTimeZone } from './schedule'

/**
 * Background jobs and notifications (plan phase 6). OFF by default: while neither jobs nor notifications are switched on
 * the feature changes nothing anyone can see (src/features.ts). The jobs master switch and the notifications switch are
 * separate; the feature is "on" when either is, and each part checks its own switch.
 *
 *   runner         src/jobs/runner.ts, over `registry` with `clock`: schedules in the user's time zone, single-flight,
 *                  catch-up after sleep, Claude only when the owner allowed it (jobMayUseClaude)
 *   notifications  src/notify/service.ts: P0/P1/P2, quiet hours, urgent senders; Snapshot.notifications and the live event
 *   settings       settings.jobs and settings.notifications (kv `jobs.settings`, `notify.settings`), read on or off
 *   situation      one stable line for the prompt (src/situation.ts)
 */

export const KV_JOBS_SETTINGS = 'jobs.settings'

interface StoredJobsSettings {
  enabled?: boolean
  claudeAllowed?: boolean
  jobs?: Record<string, { enabled?: boolean; schedule?: string }>
}

export interface JobsFeatureOptions {
  /** Force the switch (tests). Default: config.jobs.defaultOn. A choice made in Settings wins over it. */
  enabled?: boolean
  /** The runner's clock (test/helpers.ts passes a fake one). Default: the real timers and the daemon's clock. */
  clock?: JobClock
  /** Replace the registry. */
  registry?: JobRegistry
  /** The user's time zone (an IANA name such as Europe/Oslo). Default: this PC's. */
  timeZone?: string
}

export interface JobsFeature extends DaemonFeature {
  readonly id: 'jobs'
  readonly config: JobsConfig
  readonly registry: JobRegistry
  readonly clock: JobClock
  readonly runner: ScheduledJobRunner
  readonly notifications: NotificationService
  readonly timeZone: string
  /** Is the jobs master switch on (the feature may also be on for notifications alone)? */
  jobsEnabled(): boolean
}

export function createJobsFeature(deps: FeatureDeps, opts: JobsFeatureOptions = {}): JobsFeature {
  const config: JobsConfig = { ...deps.config.jobs, ...(opts.enabled !== undefined ? { defaultOn: opts.enabled } : {}) }
  const timeZone = opts.timeZone ?? systemTimeZone()
  if (!validTimeZone(timeZone)) throw new Error(`jobs: ${JSON.stringify(timeZone).slice(0, 60)} is not a time zone`)
  const clock: JobClock = opts.clock ?? {
    now: deps.now,
    setTimeout: (fn, ms) => {
      // A single timer never waits longer than the platform allows (about 24 days).
      const t = setTimeout(fn, Math.min(ms, 2_000_000_000))
      t.unref?.()
      return t
    },
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  }
  const registry = opts.registry ?? createJobRegistry()
  const runs = new JobRunStore(deps.store)

  const stored = (): StoredJobsSettings => deps.store.kvGet<StoredJobsSettings>(KV_JOBS_SETTINGS) ?? {}
  const saveStored = (s: StoredJobsSettings): void => deps.store.kvSet(KV_JOBS_SETTINGS, s, deps.now().toISOString())
  const jobsEnabled = (): boolean => stored().enabled ?? config.defaultOn
  const claudeAllowed = (): boolean => stored().claudeAllowed ?? DEFAULT_JOBS_SWITCHES.claudeAllowed

  const notifications = createNotificationService({
    store: deps.store,
    bus: deps.bus,
    newId: deps.newId,
    now: deps.now,
    timeZone,
    quietHours: () => {
      const p = deps.store.kvGet<{ quietHours?: { from: string; to: string } }>('settings.persona')
      return p?.quietHours ?? buildSnapshot(deps.now()).settings.persona.quietHours
    },
    onListChanged: () => deps.announceReset(),
  })

  const labelOf = (id: string): string => registry.get(id)?.label ?? id

  function record(run: JobRunRecord): void {
    const id = runs.start({ job: run.jobId, kind: run.kind, started: run.startedAt })
    runs.finish(id, {
      finished: run.finishedAt,
      outcome: run.outcome,
      ...(run.errorCode ? { errorCode: run.errorCode } : {}),
      ...(run.stats ? { stats: run.stats } : {}),
      ...(run.costUsd !== undefined ? { costUsd: run.costUsd } : {}),
      ...(run.commitSha ? { commitSha: run.commitSha } : {}),
    })
    runs.prune(run.jobId, 200)
    // A failed scheduled run is worth a quiet line in the list (category "jobs", which is off until the user wants it).
    if (run.outcome === 'failed' && run.kind === 'scheduled') {
      notifications.raise({ priority: 'P2', title: `${labelOf(run.jobId)} failed`, area: 'system', source: 'job', view: 'settings' })
    }
  }

  const runner = createJobRunner(
    {
      clock,
      budget: deps.budget,
      switches: () => ({ enabled: jobsEnabled(), claudeAllowed: claudeAllowed() }),
      authMode: () => deps.claudeMode(),
      record,
    },
    {
      handlers: () => registry.list(),
      timeZone,
      tickMs: config.tickMs,
      maxRunMs: config.maxRunMs,
      override: (id) => stored().jobs?.[id],
      lastStarted: (id) => runs.latest(id)?.started,
      newId: deps.newId,
    },
  )

  const jobsSettings = (): JobsSettings => {
    const st = runner.status()
    const items: JobListItem[] = registry.list().slice(0, 50).map((h) => {
      const ov = stored().jobs?.[h.id]
      const s = st.find((x) => x.jobId === h.id)
      const last = runs.latest(h.id)
      const outcome = JobOutcome.safeParse(last?.outcome)
      return {
        id: h.id,
        label: h.label.slice(0, 80),
        schedule: ov?.schedule && parseSchedule(ov.schedule) ? ov.schedule : h.schedule,
        enabled: ov?.enabled !== false,
        usesClaude: h.usesClaude,
        ...(last ? { lastRun: last.finished ?? last.started } : {}),
        ...(s?.nextRun ? { nextRun: s.nextRun } : {}),
        ...(outcome.success ? { outcome: outcome.data } : {}),
      }
    })
    return { enabled: jobsEnabled(), claudeAllowed: claudeAllowed(), list: items }
  }

  const enabled = (): boolean => jobsEnabled() || notifications.enabled()

  return {
    id: 'jobs',
    config,
    registry,
    clock,
    runner,
    notifications,
    timeZone,
    jobsEnabled,
    enabled,

    registerRoutes({ always, whenOn }) {
      // The Settings routes answer even while everything is off (the user switches it on there).
      always.put(JobsRoutes.jobsSettings, async (c) => {
        const patch = await parseBody(c, JobsSettingsPatch)
        for (const [id, o] of Object.entries(patch.jobs ?? {})) {
          if (!registry.has(id)) throw new HttpError(400, 'invalid_request', `Unknown job ${id.slice(0, 64)}`)
          if (o.schedule !== undefined && !parseSchedule(o.schedule)) throw new HttpError(400, 'invalid_request', `The schedule for ${id.slice(0, 64)} is not understood`)
        }
        const cur = stored()
        const jobs = { ...(cur.jobs ?? {}) }
        for (const [id, o] of Object.entries(patch.jobs ?? {})) jobs[id] = { ...(jobs[id] ?? {}), ...o }
        saveStored({
          ...cur,
          ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          ...(patch.claudeAllowed !== undefined ? { claudeAllowed: patch.claudeAllowed } : {}),
          ...(patch.jobs ? { jobs } : {}),
        })
        runner.refresh()
        deps.publishSettings()
        return c.json(jobsSettings())
      })
      always.put(JobsRoutes.notificationsSettings, async (c) => {
        const patch = await parseBody(c, NotificationsSettingsPatch)
        const next = notifications.updateSettings(patch)
        deps.publishSettings()
        return c.json(next)
      })

      whenOn.post('/api/jobs/:id/run', (c) => {
        const id = c.req.param('id') ?? ''
        if (!runner.has(id)) throw new HttpError(404, 'not_found', 'No such job')
        const t = runner.trigger(id)
        return c.json(t.accepted ? { accepted: true, ...(t.runId ? { runId: t.runId } : {}) } : { accepted: false, reason: t.reason ?? 'refused' })
      })
      whenOn.post('/api/notifications/:id/ack', (c) => {
        if (!notifications.ack(c.req.param('id') ?? '')) throw new HttpError(404, 'not_found', 'No such notification')
        return c.json({ ok: true })
      })
    },

    situation() {
      const list = notifications.enabled() ? notifications.list() : []
      return situationLine({
        jobsOn: jobsEnabled(),
        claudeAllowed: claudeAllowed(),
        notificationsOn: notifications.enabled(),
        unread: list.length,
        urgent: list.filter((n) => n.priority === 'P0').length,
      })
    },

    // Only read while on. The notifications list is a field of its own; nothing else is replaced.
    snapshotFragment: (): SnapshotFragment => (notifications.enabled() ? { notifications: notifications.list() } : {}),

    // Read on or off: Settings must show the switches.
    settingsFragment: (): SettingsFragment => {
      const n: NotificationsSettings = notifications.settings()
      return { jobs: jobsSettings(), notifications: n }
    },

    start: () => runner.start(),
    stop: () => runner.stop(),
  }
}
