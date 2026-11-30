import type { BrainSettings, JobsSettings, NotificationsSettings, VaultStatus } from '@ai-assistant/shared'
import { buildSnapshot } from '@ai-assistant/shared/fixtures'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { NotificationListView, targetView, ToastStackView } from '../../components/Notifications'
import { BrainSectionView, JOBS } from './components/BrainSection'
import { VaultCardView } from './components/MemorySection'
import { ProactiveSectionView, runBlockedReason } from './components/ProactiveSection'

/** Plan phases 5 and 6, Settings: the vault and proactive sections, the vault card, and the notification views. */

const now = new Date('2026-11-30T10:00:00.000Z')
const snap = buildSnapshot(now)

const switches = (html: string): string[] => html.match(/<button[^>]*role="switch"[^>]*>/g) ?? []
const disabled = (tag: string): boolean => tag.includes('disabled=""')
const buttonTag = (html: string, label: string): string => html.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`))?.[0] ?? ''

const status = (over: Partial<VaultStatus> = {}): VaultStatus => ({
  enabled: true,
  path: 'D:/vault',
  state: 'ready',
  notes: 12,
  commits: 40,
  lastCommitAt: now.toISOString(),
  index: { notes: 12, updatedAt: now.toISOString(), state: 'ready' },
  ...over,
})
const brainOn: BrainSettings = { enabled: true, folder: 'D:/vault' }
const brainOff: BrainSettings = { enabled: false, folder: null, defaultFolder: 'D:/Mira/brain' }

describe('BrainSectionView', () => {
  it('in the mockup everything is disabled and it says the data is a sample', () => {
    const html = renderToStaticMarkup(<BrainSectionView settings={brainOn} status={status()} canEdit={false} now={now} />)
    expect(html).toContain('sample data')
    for (const s of switches(html)) expect(disabled(s)).toBe(true)
    expect(disabled(buttonTag(html, 'Run Dream now'))).toBe(true)
    expect(html).not.toContain('Not built yet')
  })

  it('a daemon that reports no vault settings is called out, with nothing enabled', () => {
    const html = renderToStaticMarkup(<BrainSectionView canEdit now={now} />)
    expect(html).toContain('does not report a vault')
    for (const s of switches(html)) expect(disabled(s)).toBe(true)
  })

  it('off with no folder: the switch cannot be turned on until a folder is saved, and the suggested folder is offered', () => {
    const html = renderToStaticMarkup(<BrainSectionView settings={brainOff} canEdit now={now} />)
    expect(html).toContain('value="D:/Mira/brain"')
    expect(html).toContain('Pick a folder first')
    expect(switches(html).map(disabled)).toEqual([true])
    // The folder form itself is usable.
    expect(html).toMatch(/aria-label="Vault folder"(?![^>]*disabled)/)
  })

  it('on and ready: the switch is usable, counts show, and jobs and reindex are enabled', () => {
    const html = renderToStaticMarkup(<BrainSectionView settings={brainOn} status={status()} canEdit now={now} />)
    expect(switches(html).map(disabled)).toEqual([false])
    expect(html).toContain('aria-checked="true"')
    expect(html).toContain('12')
    for (const j of JOBS) expect(disabled(buttonTag(html, `Run ${j.label} now`)), j.kind).toBe(false)
    expect(html).toContain('Rebuild search index')
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>[^<]*(<svg.*?<\/svg>)? ?Rebuild/)
  })

  it('maintenance is off while the vault is starting or in error, and the error text is shown', () => {
    const starting = renderToStaticMarkup(<BrainSectionView settings={brainOn} status={status({ state: 'starting' })} canEdit now={now} />)
    expect(disabled(buttonTag(starting, 'Run Dream now'))).toBe(true)
    expect(starting).toContain('Available while the vault is on and ready')
    const broken = renderToStaticMarkup(<BrainSectionView settings={brainOn} status={status({ state: 'error', error: 'Folder not found' })} canEdit now={now} />)
    expect(broken).toContain('Folder not found')
    expect(disabled(buttonTag(broken, 'Run Dream now'))).toBe(true)
  })
})

describe('ProactiveSectionView', () => {
  const jobs: JobsSettings = {
    enabled: true,
    claudeAllowed: false,
    list: [
      { id: 'brief', label: 'Morning briefing', schedule: 'daily 07:30', enabled: true, outcome: 'ok', lastRun: now.toISOString() },
      { id: 'dream', label: 'Nightly dream', schedule: 'daily 03:00', enabled: false, usesClaude: true, outcome: 'refused' },
    ],
  }
  const notifications: NotificationsSettings = { enabled: true, urgentSenders: ['boss@example.com'], categories: { mail: true, calendar: false } }

  it('in the mockup everything is disabled and says so', () => {
    const html = renderToStaticMarkup(<ProactiveSectionView jobs={jobs} notifications={notifications} canEdit={false} now={now} />)
    expect(html).toContain('sample data')
    for (const s of switches(html)) expect(disabled(s)).toBe(true)
    expect(disabled(buttonTag(html, 'Run Morning briefing now'))).toBe(true)
    expect(html).not.toContain('Not built yet')
  })

  it('with a daemon, the switches work and a job that calls Claude cannot run until Claude use is allowed', () => {
    const html = renderToStaticMarkup(<ProactiveSectionView jobs={jobs} notifications={notifications} canEdit now={now} />)
    expect(switches(html).filter(disabled)).toHaveLength(0)
    expect(disabled(buttonTag(html, 'Run Morning briefing now'))).toBe(false)
    expect(disabled(buttonTag(html, 'Run Nightly dream now'))).toBe(true)
    expect(html).toContain('This job calls Claude: allow that first.')
    expect(html).toContain('uses Claude')
    expect(html).toContain('refused')
  })

  it('runBlockedReason: jobs off first, then Claude permission', () => {
    const [brief, dream] = jobs.list as [JobsSettings['list'][number], JobsSettings['list'][number]]
    expect(runBlockedReason(brief, { ...jobs, enabled: false })).toBe('Switch background jobs on first.')
    expect(runBlockedReason(dream, jobs)).toBe('This job calls Claude: allow that first.')
    expect(runBlockedReason(dream, { ...jobs, claudeAllowed: true })).toBeNull()
    expect(runBlockedReason(brief, jobs)).toBeNull()
  })

  it('lists urgent senders with a remove button each, and the categories as switches', () => {
    const html = renderToStaticMarkup(<ProactiveSectionView jobs={jobs} notifications={notifications} canEdit now={now} />)
    expect(html).toContain('boss@example.com')
    expect(html).toContain('Remove urgent sender boss@example.com')
    expect(html).toContain('Notify about Mail')
    expect(html).toContain('Notify about Calendar')
  })

  it('says so when the daemon reports neither, and disables everything', () => {
    const html = renderToStaticMarkup(<ProactiveSectionView canEdit now={now} />)
    expect(html).toContain('does not report all of this')
    for (const s of switches(html)) expect(disabled(s)).toBe(true)
  })

  it('the fixture settings render without a Not built yet notice', () => {
    const html = renderToStaticMarkup(<ProactiveSectionView jobs={snap.settings.jobs} notifications={snap.settings.notifications} canEdit now={now} />)
    expect(html).not.toContain('Not built yet')
    expect(html).toContain('Morning briefing')
  })
})

describe('VaultCardView', () => {
  const sample = { path: 'C:/sample', commits: 9, lastCommitAt: now.toISOString() }
  it('shows the live vault numbers only when it is live', () => {
    const html = renderToStaticMarkup(<VaultCardView status={status()} sample={sample} sampleNotes={5} now={now} daemon />)
    expect(html).toContain('D:/vault')
    expect(html).toContain('>12<')
    expect(html).toContain('>40<')
    expect(html).not.toContain('C:/sample')
  })
  it('a daemon with the vault off shows no made-up path or counts, and points to Settings', () => {
    const html = renderToStaticMarkup(<VaultCardView status={status({ enabled: false, state: 'off', path: null })} sample={sample} sampleNotes={5} now={now} daemon />)
    expect(html).toContain('No folder picked')
    expect(html).toContain('Settings, Second brain')
    expect(html).not.toContain('C:/sample')
    expect(html).not.toContain('>5<')
  })
  it('the mockup labels its numbers as a sample', () => {
    const html = renderToStaticMarkup(<VaultCardView sample={sample} sampleNotes={5} now={now} daemon={false} />)
    expect(html).toContain('Sample vault (mockup)')
    expect(html).toContain('C:/sample')
  })
})

describe('notification views', () => {
  const n = (over = {}) => ({ id: 'n-1', priority: 'P1' as const, title: 'Mail from <b>Boss</b>', body: 'Please call', area: 'comms' as const, at: now.toISOString(), ...over })

  it('a click opens the notification view when it is a real one, else the area view', () => {
    expect(targetView({ area: 'comms', view: 'communication' })).toBe('communication')
    expect(targetView({ area: 'comms' })).toBe('communication')
    expect(targetView({ area: 'comms', view: 'nope' })).toBe('communication')
    expect(targetView({ area: 'system' })).toBe('settings')
    expect(targetView({ area: 'money', view: 'today' })).toBe('today')
  })

  it('titles derived from mail are plain text and marked sensitive; P0 is an alert', () => {
    const html = renderToStaticMarkup(<ToastStackView toasts={[n(), n({ id: 'n-2', priority: 'P0' })]} onOpen={() => undefined} onDismiss={() => undefined} onAck={() => undefined} />)
    expect(html).toContain('Mail from &lt;b&gt;Boss&lt;/b&gt;')
    expect(html).not.toContain('<b>Boss</b>')
    expect(html).toContain('data-sensitive')
    expect(html).toContain('role="alert"')
    expect(html).toContain('role="status"')
    expect(html).toContain('Urgent')
  })

  it('renders nothing with no toasts, and an honest empty list', () => {
    expect(renderToStaticMarkup(<ToastStackView toasts={[]} onOpen={() => undefined} onDismiss={() => undefined} onAck={() => undefined} />)).toBe('')
    expect(renderToStaticMarkup(<NotificationListView items={[]} now={now} onOpen={() => undefined} onAck={() => undefined} />)).toContain('Nothing is waiting for you')
  })

  it('the list shows each item with a way to mark it done, and an ack error', () => {
    const html = renderToStaticMarkup(<NotificationListView items={[n()]} now={now} error="The daemon is not reachable." onOpen={() => undefined} onAck={() => undefined} />)
    expect(html).toContain('Mark as done')
    expect(html).toContain('The daemon is not reachable.')
  })
})
