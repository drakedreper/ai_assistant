/**
 * The situation block for the Secretary's prompt (plan phase 6): what the background side of the app is doing, in one
 * short, STABLE line. Stable matters: the prompt prefix is cached, so the line holds no clock time, no ids and no text
 * from mail, only switches and bucketed counts ("3", never "3 minutes ago"). It changes only when a switch or a bucket does.
 */
export interface SituationInput {
  jobsOn: boolean
  claudeAllowed: boolean
  notificationsOn: boolean
  /** Unacknowledged notifications. */
  unread: number
  /** Of those, the P0 ones. */
  urgent: number
}

/** 0 to 9 as is, then "9+": a growing list does not rewrite the prompt on every new notification. */
export const bucket = (n: number): string => (n > 9 ? '9+' : String(Math.max(0, Math.trunc(n))))

export function situationLine(s: SituationInput): string | undefined {
  const parts: string[] = []
  if (s.jobsOn) parts.push(s.claudeAllowed ? 'Background jobs are on and may use Claude.' : 'Background jobs are on, rule-based only (Claude is not allowed for them).')
  if (s.notificationsOn) {
    if (s.unread <= 0) parts.push('No unread notifications.')
    else parts.push(`${bucket(s.unread)} unread notification${s.unread === 1 ? '' : 's'}${s.urgent > 0 ? `, ${bucket(s.urgent)} urgent` : ''}.`)
  }
  return parts.length ? parts.join(' ') : undefined
}
