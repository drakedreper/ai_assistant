import { DaemonRoutes, JobRunResponse, JobsSettingsPatch, NotificationAckResponse, NotificationsSettingsPatch } from '@ai-assistant/shared'
import { ApiError, apiCall, describeApiError } from './http'

/**
 * Background jobs and notifications (plan phase 6, daemon mode only). Both are off by default and only the user switches
 * them on. A job run the daemon refuses is a normal answer (`accepted: false`, with the reason), not an error.
 */

export async function saveJobsSettings(patch: JobsSettingsPatch): Promise<void> {
  await apiCall('PUT', DaemonRoutes.jobsSettings, JobsSettingsPatch.parse(patch))
}

export async function runJob(id: string): Promise<{ accepted: boolean; reason?: string }> {
  const r = JobRunResponse.safeParse(await apiCall('POST', DaemonRoutes.jobRun(id), {}))
  if (!r.success) throw new ApiError(0, 'protocol', 'The daemon sent a job answer this app does not understand. Rebuild the web app.')
  return { accepted: r.data.accepted, ...(r.data.reason ? { reason: r.data.reason } : {}) }
}

export async function saveNotificationsSettings(patch: NotificationsSettingsPatch): Promise<void> {
  await apiCall('PUT', DaemonRoutes.notificationsSettings, NotificationsSettingsPatch.parse(patch))
}

/** Acknowledges one notification: it leaves the daemon's list. */
export async function acknowledgeNotification(id: string): Promise<void> {
  const r = NotificationAckResponse.safeParse(await apiCall('POST', DaemonRoutes.notificationAck(id), {}))
  if (!r.success) throw new ApiError(0, 'protocol', 'The daemon sent an answer this app does not understand. Rebuild the web app.')
}

export const describeProactiveError = describeApiError
