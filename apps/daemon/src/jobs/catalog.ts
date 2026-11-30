/**
 * The job catalog (plan phase 6): which JobHandlers the daemon registers in the jobs feature's registry. Registering
 * schedules nothing by itself: jobs are off until the owner switches them on in Settings (src/jobs/feature.ts).
 *
 *   briefing.morning  the morning briefing. Rule-based by default; it asks JobContext.beforeClaude('reader') and only
 *                     with an ok (the owner allowed Claude for jobs, jobMayUseClaude, and the Reader's budget holds) lets
 *                     the tool-less Reader rewrite it. It is registered with usesClaude: false on purpose: a job marked
 *                     usesClaude is refused outright while Claude is not allowed, and the rule briefing must still run.
 *   nightly, weekly   hook-up points for the brain's consolidation jobs (phase 5): passed in, registered as given.
 *
 * Stats are counts only (never mail text, titles or note bodies).
 */
import type { JobHandler } from '@ai-assistant/shared'
import type { BriefingFeature } from '../briefing/feature'
import type { NotificationService } from '../notify/service'
import { briefingNotifications } from '../notify/rules'
import type { JobRegistry } from '../ports/brain'

export const BRIEFING_JOB_ID = 'briefing.morning'
export const DEFAULT_BRIEFING_SCHEDULE = 'daily 07:00'

export interface BriefingJobOptions {
  /** When it runs ("daily 07:00"). The owner can override it in Settings. */
  schedule?: string
  /** The notification service (the jobs feature's): the briefing raises its notifications there. */
  notifications?: () => NotificationService | undefined
}

export function createBriefingJob(briefing: BriefingFeature, opts: BriefingJobOptions = {}): JobHandler {
  return {
    id: BRIEFING_JOB_ID,
    label: 'Morning briefing',
    schedule: opts.schedule ?? DEFAULT_BRIEFING_SCHEDULE,
    usesClaude: false,
    async run(ctx) {
      // Claude only when the runner says so (jobs on, Claude allowed by the owner, the Reader's budget holds).
      const mayUseClaude = ctx.beforeClaude('reader').ok
      const run = await briefing.refresh({ mayUseClaude })
      if (ctx.signal.aborted) return { outcome: 'failed', errorCode: 'aborted' }
      let raised = 0
      const notify = opts.notifications?.()
      if (notify?.enabled()) {
        for (const n of briefingNotifications(run.briefing, run.facts, notify.settings().urgentSenders)) if (notify.raise(n)) raised++
      }
      return {
        outcome: 'ok',
        stats: {
          threads: run.briefing.threads.length,
          needsReply: run.facts.needsReply.length,
          reader: run.origin === 'reader' ? 1 : 0,
          readerFailed: run.readerError ? 1 : 0,
          notifications: raised,
        },
        ...(run.costUsd > 0 ? { costUsd: run.costUsd } : {}),
      }
    },
  }
}

export interface CatalogOptions {
  briefing?: { feature: BriefingFeature } & BriefingJobOptions
  /** The brain's nightly consolidation (phase 5), when it exists. */
  nightly?: JobHandler
  /** The weekly review (phase 5), when it exists. */
  weekly?: JobHandler
}

/** Register the catalog's jobs (each once). Returns the ids registered, in order. */
export function registerJobCatalog(registry: JobRegistry, opts: CatalogOptions): string[] {
  const handlers: JobHandler[] = []
  if (opts.briefing) handlers.push(createBriefingJob(opts.briefing.feature, opts.briefing))
  if (opts.nightly) handlers.push(opts.nightly)
  if (opts.weekly) handlers.push(opts.weekly)
  const ids: string[] = []
  for (const h of handlers) {
    if (registry.has(h.id)) continue
    registry.register(h)
    ids.push(h.id)
  }
  return ids
}
