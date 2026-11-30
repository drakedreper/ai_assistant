import type { JobListItem, JobOutcome, JobsSettings, JobsSettingsPatch, NotificationsSettings, NotificationsSettingsPatch } from '@ai-assistant/shared'
import { BellRing, CalendarClock, Play, Plus, Sparkles, X } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { useApiMode } from '../../../api'
import { describeProactiveError, runJob, saveJobsSettings, saveNotificationsSettings } from '../../../api/proactiveClient'
import { NotificationList } from '../../../components/Notifications'
import { Badge, Button, Panel, type Tone } from '../../../components/ui'
import { timeAgo } from '../../../lib/format'
import { useSnap, useStore } from '../../../state/store'
import { Callout, INPUT_CLS, SectionHeader, SettingRow } from './Atoms'
import { Switch } from './Switch'

export interface ProactiveActions {
  saveJobs: (patch: JobsSettingsPatch) => Promise<void>
  runJob: (id: string) => Promise<{ accepted: boolean; reason?: string }>
  saveNotifications: (patch: NotificationsSettingsPatch) => Promise<void>
}

export interface ProactiveSectionData {
  /** SettingsSnapshot.jobs: absent until the daemon reports it. */
  jobs?: JobsSettings | undefined
  /** SettingsSnapshot.notifications: absent until the daemon reports it. */
  notifications?: NotificationsSettings | undefined
  /** Snapshot.notifications count (unacknowledged ones). */
  unread?: number | undefined
  /** Daemon mode. False in the mockup, where nothing can be saved. */
  canEdit?: boolean | undefined
  now?: Date | undefined
  actions?: ProactiveActions | undefined
  /** The list of notifications waiting (the shell passes the store-wired list). */
  waiting?: ReactNode
}

const REAL_ACTIONS: ProactiveActions = { saveJobs: saveJobsSettings, runJob, saveNotifications: saveNotificationsSettings }

const OUTCOME: Record<JobOutcome, { text: string; tone: Tone }> = {
  ok: { text: 'ran fine', tone: 'ok' },
  skipped: { text: 'skipped', tone: 'neutral' },
  failed: { text: 'failed', tone: 'bad' },
  refused: { text: 'refused', tone: 'warn' },
}

const CATEGORY_LABEL: Record<string, string> = { mail: 'Mail', calendar: 'Calendar', jobs: 'Job results', brain: 'Brain', money: 'Money', world: 'World' }

/** What the Run now button does for one job, and why it is disabled when it is. */
export function runBlockedReason(job: JobListItem, jobs: JobsSettings): string | null {
  if (!jobs.enabled) return 'Switch background jobs on first.'
  if (job.usesClaude && !jobs.claudeAllowed) return 'This job calls Claude: allow that first.'
  return null
}

/**
 * PROACTIVE (plan phase 6): background jobs and notifications. Both are off until the user switches them on, and jobs
 * that would call Claude stay off unless they are allowed here separately. Daemon mode only: in the mockup every control
 * is disabled and says why. The daemon answers each save with a settings update, so nothing here patches the store.
 */
export function ProactiveSectionView({ jobs, notifications, unread, canEdit = false, now = new Date(), actions = REAL_ACTIONS, waiting }: ProactiveSectionData) {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [sender, setSender] = useState('')

  const run = async (label: string, fn: () => Promise<string | void>): Promise<boolean> => {
    setBusy(label)
    setError(null)
    setMessage(null)
    try {
      const done = await fn()
      if (typeof done === 'string') setMessage(done)
      return true
    } catch (err) {
      setError(describeProactiveError(err))
      return false
    } finally {
      setBusy(null)
    }
  }

  const jobsOk = canEdit && jobs !== undefined
  const notifOk = canEdit && notifications !== undefined
  const senderText = sender.trim()
  const senderValid = senderText.length >= 3 && senderText.length <= 120
  const senderKnown = notifications?.urgentSenders.some((s) => s.toLowerCase() === senderText.toLowerCase()) === true

  return (
    <div className="@container grid gap-3" data-testid="settings-proactive">
      <SectionHeader icon={Sparkles} title="Proactive">
        Background jobs (a morning briefing, inbox triage, a nightly memory pass) and notifications that reach you when
        something needs you. Both stay off until you switch them on, and jobs that call Claude need their own permission.
      </SectionHeader>

      {!canEdit && (
        <Callout tone="info" icon={Sparkles} title="Mockup">
          You are looking at sample data, so nothing here can be saved. Start the daemon and sign in to use jobs and notifications.
        </Callout>
      )}
      {canEdit && (jobs === undefined || notifications === undefined) && (
        <Callout tone="warn" icon={Sparkles} title="This daemon does not report all of this">
          {jobs === undefined && notifications === undefined
            ? 'It sent no job or notification settings, so it is probably an older version.'
            : jobs === undefined
              ? 'It sent no job settings.'
              : 'It sent no notification settings.'}{' '}
          Update and restart it. Controls for what it did not report stay disabled.
        </Callout>
      )}
      {error && (
        <p role="alert" className="rounded-lg border border-bad/30 bg-bad/10 px-3 py-2 text-[12px] text-bad">
          {error}
        </p>
      )}
      {message && (
        <p role="status" className="px-1 text-[12px] text-muted">
          {message}
        </p>
      )}

      <div className="grid items-start gap-3 @3xl:grid-cols-2">
        <Panel title="Background jobs" subtitle={jobs?.enabled ? 'On' : 'Off'} icon={CalendarClock} area="work">
          <div className="divide-y divide-line">
            <SettingRow label="Background jobs" hint="Scheduled work on this PC, only while the daemon runs.">
              <Switch
                checked={jobs?.enabled === true}
                label="Background jobs"
                disabled={!jobsOk || busy !== null}
                onChange={(next) => void run('jobs', () => actions.saveJobs({ enabled: next }))}
              />
            </SettingRow>
            <SettingRow label="Jobs may call Claude" hint="Off by default. Rule-based jobs never need it. When on, jobs can use your Claude login or API key.">
              <Switch
                checked={jobs?.claudeAllowed === true}
                label="Jobs may call Claude"
                disabled={!jobsOk || busy !== null}
                onChange={(next) => void run('claude', () => actions.saveJobs({ claudeAllowed: next }))}
              />
            </SettingRow>
          </div>
          {jobs && jobs.list.length === 0 && <p className="mt-2 text-[12px] text-muted">The daemon lists no jobs.</p>}
          {jobs && jobs.list.length > 0 && (
            <ul className="mt-2 grid gap-2.5" aria-label="Jobs">
              {jobs.list.map((j) => {
                const blocked = runBlockedReason(j, jobs)
                const outcome = j.outcome ? OUTCOME[j.outcome] : undefined
                return (
                  <li key={j.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-line px-3 py-2">
                    <div className="min-w-[180px] flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[13px] font-medium text-fg">{j.label ?? j.id}</span>
                        {j.usesClaude && <Badge tone="neutral">uses Claude</Badge>}
                        {outcome && <Badge tone={outcome.tone}>{outcome.text}</Badge>}
                      </div>
                      <div className="mt-0.5 text-[11.5px] text-faint">
                        {j.schedule}
                        {j.lastRun ? `, last ${timeAgo(j.lastRun, now)}` : ', never run'}
                        {j.enabled !== false && j.nextRun ? `, next ${timeAgo(j.nextRun, now)}` : ''}
                      </div>
                    </div>
                    <Switch
                      checked={j.enabled !== false}
                      label={`Job ${j.label ?? j.id}`}
                      disabled={!jobsOk || busy !== null}
                      onChange={(next) => void run(`job-${j.id}`, () => actions.saveJobs({ jobs: { [j.id]: { enabled: next } } }))}
                    />
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!jobsOk || busy !== null || blocked !== null}
                      title={blocked ?? undefined}
                      aria-label={`Run ${j.label ?? j.id} now`}
                      onClick={() =>
                        void run(`run-${j.id}`, async () => {
                          const r = await actions.runJob(j.id)
                          return r.accepted ? `${j.label ?? j.id} started.` : `${j.label ?? j.id} was not started: ${r.reason ?? 'the daemon gave no reason'}.`
                        })
                      }
                    >
                      <Play className="size-3" aria-hidden /> Run now
                    </Button>
                  </li>
                )
              })}
            </ul>
          )}
        </Panel>

        <Panel title="Notifications" subtitle={notifications?.enabled ? 'On' : 'Off'} icon={BellRing} area="life">
          <div className="divide-y divide-line">
            <SettingRow label="Notifications" hint="Toasts, and urgent ones even in quiet hours (only for senders you list below).">
              <Switch
                checked={notifications?.enabled === true}
                label="Notifications"
                disabled={!notifOk || busy !== null}
                onChange={(next) => void run('notif', () => actions.saveNotifications({ enabled: next }))}
              />
            </SettingRow>
          </div>

          <div className="mt-3">
            <h3 className="text-[12px] font-semibold text-muted">Urgent senders</h3>
            <p className="text-[11.5px] text-faint">Mail from these addresses or domains can interrupt you. Matched on this PC.</p>
            {notifications && notifications.urgentSenders.length === 0 && <p className="mt-1.5 text-[12px] text-muted">None yet: no mail can interrupt you.</p>}
            {notifications && notifications.urgentSenders.length > 0 && (
              <ul className="mt-1.5 flex flex-wrap gap-1.5" aria-label="Urgent senders">
                {notifications.urgentSenders.map((s) => (
                  <li key={s} className="inline-flex items-center gap-1 rounded-md bg-tint/6 py-0.5 pr-0.5 pl-2 text-[12px] text-fg" data-sensitive>
                    {s}
                    <button
                      type="button"
                      aria-label={`Remove urgent sender ${s}`}
                      disabled={!notifOk || busy !== null}
                      className="grid size-5 cursor-pointer place-items-center rounded text-faint hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
                      onClick={() => void run('senders', () => actions.saveNotifications({ urgentSenders: notifications.urgentSenders.filter((x) => x !== s) }))}
                    >
                      <X className="size-3" aria-hidden />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <form
              className="mt-2 flex flex-wrap items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault()
                if (!notifications || !senderValid || senderKnown) return
                void run('senders', async () => {
                  await actions.saveNotifications({ urgentSenders: [...notifications.urgentSenders, senderText] })
                  setSender('')
                })
              }}
            >
              <input
                className={`${INPUT_CLS} max-w-[260px] flex-1`}
                value={sender}
                onChange={(e) => setSender(e.target.value)}
                disabled={!notifOk || busy !== null}
                aria-label="Add an urgent sender"
                placeholder="boss@example.com or example.com"
                data-sensitive
              />
              <Button type="submit" size="sm" disabled={!notifOk || busy !== null || !senderValid || senderKnown}>
                <Plus className="size-3.5" aria-hidden /> Add
              </Button>
            </form>
          </div>

          <div className="mt-3">
            <h3 className="text-[12px] font-semibold text-muted">What may notify you</h3>
            {notifications && Object.keys(notifications.categories).length === 0 && <p className="mt-1.5 text-[12px] text-muted">The daemon lists no categories.</p>}
            <div className="mt-1 divide-y divide-line">
              {Object.entries(notifications?.categories ?? {}).map(([id, on]) => (
                <SettingRow key={id} label={CATEGORY_LABEL[id] ?? id} className="py-1.5">
                  <Switch
                    checked={on}
                    label={`Notify about ${CATEGORY_LABEL[id] ?? id}`}
                    disabled={!notifOk || busy !== null}
                    onChange={(next) => void run('cat', () => actions.saveNotifications({ categories: { ...(notifications?.categories ?? {}), [id]: next } }))}
                  />
                </SettingRow>
              ))}
            </div>
          </div>
        </Panel>
      </div>

      <Panel title="Waiting for you" subtitle={unread ? `${unread} unacknowledged` : 'Nothing'} icon={BellRing} area="life">
        {waiting ?? <p className="text-[12.5px] text-muted">Nothing is waiting for you.</p>}
      </Panel>
    </div>
  )
}

export function ProactiveSection() {
  const jobs = useSnap((d) => d.settings.jobs)
  const notifications = useSnap((d) => d.settings.notifications)
  const unread = useSnap((d) => d.notifications?.length)
  const now = useStore((s) => s.now)
  const mode = useApiMode()
  return <ProactiveSectionView jobs={jobs} notifications={notifications} unread={unread} canEdit={mode === 'daemon'} now={now} waiting={<NotificationList />} />
}
