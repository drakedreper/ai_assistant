/**
 * Which notifications the morning briefing raises (plan phase 6). Pure: they turn facts into RaiseInputs, and the
 * notification service (src/notify/service.ts) still decides (off, quiet hours, categories, urgent senders, duplicates).
 *
 * The list is kept in kv, so a title or body here NEVER holds outside text: no subject, sender name, event title or
 * headline, only counts and fixed words. An urgent sender's address goes in `sender`, which the service uses to decide
 * P0 and then forgets.
 */
import type { Briefing } from '@ai-assistant/shared'
import type { BriefingFacts } from '../briefing/compose'
import { isUrgentSender, type RaiseInput } from './service'

/** At most this many urgent-sender notifications per briefing (the rest are in the count). */
export const MAX_URGENT_PER_RUN = 3

export function briefingNotifications(briefing: Briefing, facts: BriefingFacts, urgentSenders: readonly string[]): RaiseInput[] {
  const out: RaiseInput[] = []
  const threads = briefing.threads.length
  out.push({
    priority: 'P2',
    title: briefing.origin === 'reader' ? 'Your morning briefing is ready (written by Athena)' : 'Your morning briefing is ready',
    body: threads === 0 ? 'Nothing stands out today.' : `${threads} thing${threads === 1 ? '' : 's'} worth a look today.`,
    area: 'brain',
    view: 'today',
    // 'agent', not 'job': the "jobs" category (job failures) is off by default, and this line is the job's product.
    source: 'agent',
  })
  const n = facts.needsReply.length
  if (n > 0) {
    // A P0 only for a thread from an urgent sender (Settings, Notifications); the title never names the sender.
    const urgent = facts.needsReply.filter((t) => isUrgentSender(t.fromEmail || t.from, urgentSenders))
    for (const t of urgent.slice(0, MAX_URGENT_PER_RUN)) {
      out.push({ priority: 'P0', title: 'A mail from an urgent sender needs a reply', area: 'comms', view: 'comms', source: 'mail', sender: t.fromEmail || t.from })
    }
    out.push({ priority: 'P2', title: `${n > 9 ? '9+' : n} mail${n === 1 ? ' needs' : 's need'} a reply`, area: 'comms', view: 'comms', source: 'mail' })
  }
  return out
}
