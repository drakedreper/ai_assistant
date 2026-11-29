import { z } from 'zod'
import { NotificationCategories } from '../schemas/proactive'

/**
 * Background jobs and notifications routes (plan phase 6). Reserved in Wave 0: the daemon registers them when the jobs
 * feature lands. Every route needs the session cookie (none is an open route). Both features are off by default.
 */
export const JobsRoutes = {
  /** PUT a JobsSettingsPatch. */
  jobsSettings: '/api/settings/jobs',
  /** POST: run one job now (JobRunResponse). Refused while jobs are off or the job is running. */
  jobRun: (id: string) => `/api/jobs/${encodeURIComponent(id)}/run`,
  /** PUT a NotificationsSettingsPatch. */
  notificationsSettings: '/api/settings/notifications',
  /** POST: acknowledge one notification (it leaves the snapshot's list). */
  notificationAck: (id: string) => `/api/notifications/${encodeURIComponent(id)}/ack`,
} as const

const JobId = z.string().min(1).max(64)

export const JobsSettingsPatch = z
  .object({
    enabled: z.boolean().optional(),
    /** Let jobs call Claude. Only the user sets this; it is never implied by the auth mode. */
    claudeAllowed: z.boolean().optional(),
    /** Per job: switch it, or change its schedule. String keys (job ids), at most 50. */
    jobs: z
      .record(JobId, z.object({ enabled: z.boolean().optional(), schedule: z.string().min(1).max(64).optional() }).strict())
      .refine((r) => Object.keys(r).length <= 50, { message: 'at most 50 jobs' })
      .optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'send at least one field' })
export type JobsSettingsPatch = z.infer<typeof JobsSettingsPatch>

/** POST /api/jobs/:id/run. Accepted: the run started. Refused: `reason` says why (off, running, budget, not allowed). */
export const JobRunResponse = z.object({ accepted: z.boolean(), runId: z.string().optional(), reason: z.string().max(200).optional() })
export type JobRunResponse = z.infer<typeof JobRunResponse>

export const NotificationsSettingsPatch = z
  .object({
    enabled: z.boolean().optional(),
    urgentSenders: z.array(z.string().min(3).max(120)).max(100).optional(),
    categories: NotificationCategories.optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'send at least one field' })
export type NotificationsSettingsPatch = z.infer<typeof NotificationsSettingsPatch>

export const NotificationAckResponse = z.object({ ok: z.literal(true) })
export type NotificationAckResponse = z.infer<typeof NotificationAckResponse>
