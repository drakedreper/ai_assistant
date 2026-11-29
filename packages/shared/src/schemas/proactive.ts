import { z } from 'zod'
import { Id, IsoDateTime } from './common'

/**
 * Proactive features (plan phase 6): background jobs and notifications. Both are OFF by default. Background jobs that
 * would call Claude stay off under the subscription login unless the user allows them (rule-based jobs still run).
 */

/** P0 interrupts (even in quiet hours, only for urgent senders), P1 shows a toast, P2 only lands in the list. */
export const NotificationPriority = z.enum(['P0', 'P1', 'P2'])
export type NotificationPriority = z.infer<typeof NotificationPriority>

/**
 * One notification. Its title and body may be derived from mail: they live only in the notification list (kv) and the
 * live event, never in logs, the audit trail or job records.
 */
export const AppNotification = z.object({
  id: Id,
  priority: NotificationPriority,
  title: z.string().min(1).max(140),
  body: z.string().max(500).optional(),
  /** Which module it belongs to (chip colour and click-through). */
  area: z.enum(['work', 'brain', 'life', 'money', 'world', 'comms', 'system']),
  at: IsoDateTime,
  /** The view to open on click (a web view id such as "comms" or "today"). */
  view: z.string().max(64).optional(),
  /** What raised it. */
  source: z.enum(['mail', 'calendar', 'job', 'agent', 'system']).optional(),
  acknowledged: z.boolean().optional(),
})
export type AppNotification = z.infer<typeof AppNotification>

export const JobOutcome = z.enum(['ok', 'skipped', 'failed', 'refused'])
export type JobOutcome = z.infer<typeof JobOutcome>

/** One scheduled job as Settings lists it. */
export const JobListItem = z.object({
  id: z.string().min(1).max(64),
  label: z.string().max(80).optional(),
  /** Human-readable schedule ("daily 07:30", "hourly", "Sun 18:00"). */
  schedule: z.string().min(1).max(64),
  enabled: z.boolean().optional(),
  /** The job may call Claude (only when JobsSettings.claudeAllowed is true). */
  usesClaude: z.boolean().optional(),
  lastRun: IsoDateTime.optional(),
  nextRun: IsoDateTime.optional(),
  outcome: JobOutcome.optional(),
})
export type JobListItem = z.infer<typeof JobListItem>

/** SettingsSnapshot.jobs. Both switches default to false. */
export const JobsSettings = z.object({
  enabled: z.boolean(),
  /** Jobs may call Claude. Never switched on by the daemon itself; under the subscription login it stays off by default. */
  claudeAllowed: z.boolean(),
  list: z.array(JobListItem).max(50),
})
export type JobsSettings = z.infer<typeof JobsSettings>

/** Category switches (category id -> on). String keys: Zod 4 z.record(enum, ...) would be exhaustive. At most 32. */
export const NotificationCategories = z
  .record(z.string().min(1).max(40), z.boolean())
  .refine((r) => Object.keys(r).length <= 32, { message: 'at most 32 categories' })

/** SettingsSnapshot.notifications. Off by default. */
export const NotificationsSettings = z.object({
  enabled: z.boolean(),
  /** Senders whose mail may raise a P0 (addresses or domains, matched on this PC). */
  urgentSenders: z.array(z.string().min(3).max(120)).max(100),
  categories: NotificationCategories,
})
export type NotificationsSettings = z.infer<typeof NotificationsSettings>

/**
 * The default for both switches (jobs and their Claude use): off. The daemon starts from this and only the user turns
 * them on. Exported so the daemon, the web client and the tests share one value.
 */
export const DEFAULT_JOBS_SWITCHES: Readonly<Pick<JobsSettings, 'enabled' | 'claudeAllowed'>> = Object.freeze({ enabled: false, claudeAllowed: false })
