import type { JobsSettings, NotificationsSettings } from '@ai-assistant/shared'
import { BellRing, CalendarClock, Sparkles } from 'lucide-react'
import { Badge, Panel } from '../../../components/ui'
import { useSnap } from '../../../state/store'
import { SectionHeader } from './Atoms'
import { NotBuiltBadge, NotBuiltCallout, PlannedSwitchRow, ReadoutRow } from './Planned'

export interface ProactiveSectionData {
  /** SettingsSnapshot.jobs: absent until the daemon reports it. */
  jobs?: JobsSettings | undefined
  /** SettingsSnapshot.notifications: absent until the daemon reports it. */
  notifications?: NotificationsSettings | undefined
  /** Snapshot.notifications, if any (unacknowledged ones). */
  unread?: number | undefined
}

/**
 * PROACTIVE (plan phase 6), a placeholder: background jobs and notifications are not built yet. It shows what the
 * daemon reports, with every control disabled. Phase 6 replaces this file.
 */
export function ProactiveSectionView({ jobs, notifications, unread }: ProactiveSectionData) {
  const categories = notifications ? Object.entries(notifications.categories).filter(([, on]) => on).map(([id]) => id) : []
  return (
    <div className="grid gap-3" data-testid="settings-proactive">
      <SectionHeader icon={Sparkles} title="Proactive" actions={<NotBuiltBadge />}>
        Background jobs (a morning briefing, inbox triage, a nightly memory pass) and notifications that reach you when
        something needs you.
      </SectionHeader>

      <NotBuiltCallout phase={6}>
        No job runs in the background and nothing raises a notification yet. When they are built, both stay off until you
        switch them on here, and jobs that would call Claude stay off unless you allow them.
      </NotBuiltCallout>

      <div className="grid gap-3 @3xl:grid-cols-2">
        <Panel title="Background jobs" subtitle="Off" icon={CalendarClock} area="work">
          <div className="divide-y divide-line">
            <PlannedSwitchRow label="Background jobs" hint="Scheduled work on this PC." saved={jobs?.enabled} switchLabel="Background jobs" />
            <PlannedSwitchRow
              label="Jobs may call Claude"
              hint="Off by default. Rule-based jobs never need it."
              saved={jobs?.claudeAllowed}
              switchLabel="Jobs may call Claude"
            />
          </div>
          {jobs && jobs.list.length > 0 && (
            <ul className="mt-2 grid gap-1.5" aria-label="Planned jobs">
              {jobs.list.map((j) => (
                <li key={j.id} className="flex flex-wrap items-center gap-2 text-[12.5px] text-muted">
                  <span className="font-medium text-fg">{j.label ?? j.id}</span>
                  <span className="text-faint">{j.schedule}</span>
                  {j.usesClaude && <Badge tone="neutral">uses Claude</Badge>}
                  <Badge tone="neutral">not running</Badge>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel title="Notifications" subtitle="Off" icon={BellRing} area="life">
          <div className="divide-y divide-line">
            <PlannedSwitchRow label="Notifications" hint="Toasts, and urgent ones even in quiet hours." saved={notifications?.enabled} switchLabel="Notifications" />
            <ReadoutRow label="Urgent senders" hint="Matched on this PC.">
              {notifications ? String(notifications.urgentSenders.length) : 'Not reported'}
            </ReadoutRow>
            <ReadoutRow label="Saved categories">{notifications ? (categories.length > 0 ? categories.join(', ') : 'None') : 'Not reported'}</ReadoutRow>
            <ReadoutRow label="Waiting for you">{unread === undefined ? 'None' : String(unread)}</ReadoutRow>
          </div>
        </Panel>
      </div>
    </div>
  )
}

export function ProactiveSection() {
  const jobs = useSnap((d) => d.settings.jobs)
  const notifications = useSnap((d) => d.settings.notifications)
  const unread = useSnap((d) => d.notifications?.length)
  return <ProactiveSectionView jobs={jobs} notifications={notifications} unread={unread} />
}
