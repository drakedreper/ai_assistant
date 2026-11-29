import type { JobClock } from '@ai-assistant/shared'
import type { DaemonFeature, FeatureDeps } from '../features'
import { createJobRegistry, type JobRegistry } from '../ports/brain'
import type { JobsConfig } from './config'

/**
 * Background jobs and notifications (plan phase 6): WAVE 0 NO-OP. Wired into every lifecycle point of the daemon, OFF by
 * default, and today it only holds the job registry (nothing is scheduled). The phase 6 builder fills it in HERE: the
 * JobRunner over `registry` with `clock`, its routes (JobsRoutes), settings.jobs and settings.notifications, the
 * notifications and briefing Snapshot fragments, isLive('briefing'), and start/stop of the scheduler.
 */

export interface JobsFeatureOptions {
  /** Force the switch (tests). Default: config.jobs.defaultOn. */
  enabled?: boolean
  /** The runner's clock (test/helpers.ts passes a fake one). Default: the real timers and the daemon's clock. */
  clock?: JobClock
  /** Replace the registry. */
  registry?: JobRegistry
}

export interface JobsFeature extends DaemonFeature {
  readonly id: 'jobs'
  readonly config: JobsConfig
  readonly registry: JobRegistry
  readonly clock: JobClock
}

export function createJobsFeature(deps: FeatureDeps, opts: JobsFeatureOptions = {}): JobsFeature {
  const config: JobsConfig = { ...deps.config.jobs, ...(opts.enabled !== undefined ? { defaultOn: opts.enabled } : {}) }
  const clock: JobClock = opts.clock ?? {
    now: deps.now,
    setTimeout: (fn, ms) => {
      const t = setTimeout(fn, ms)
      t.unref?.()
      return t
    },
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  }
  return {
    id: 'jobs',
    config,
    registry: opts.registry ?? createJobRegistry(),
    clock,
    enabled: () => config.defaultOn,
    start: () => undefined,
    stop: async () => undefined,
  }
}
