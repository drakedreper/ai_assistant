import type { MailThread } from '@ai-assistant/shared'
import { Inbox, MessagesSquare, RefreshCw, Settings2, Star } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { markCommsVisited, refreshComms } from '../../api/commsClient'
import { describeApiError } from '../../api/http'
import { Badge, Button, EmptyState, Panel, Segmented, type Tone } from '../../components/ui'
import { cn } from '../../lib/cn'
import { timeAgo } from '../../lib/format'
import { useSnap, useStore } from '../../state/store'
import { AccountMark } from './parts'
import { QuickLinksPanel, VipsPanel } from './SidePanels'
import { ThreadPane } from './ThreadPane'

type Filter = 'priority' | 'needs_reply' | 'waiting_on' | 'all' | 'newsletter'

const TRIAGE: Record<MailThread['triage'], { label: string; tone: Tone }> = {
  needs_reply: { label: 'Needs reply', tone: 'mira' },
  waiting_on: { label: 'Waiting on them', tone: 'warn' },
  fyi: { label: 'FYI', tone: 'neutral' },
  newsletter: { label: 'Newsletter', tone: 'neutral' },
  receipt: { label: 'Receipt', tone: 'info' },
}

/** Threads without a daemon score (the samples) rank by kind, with the daemon's base scores (accounts/triage.ts). */
const BASE_SCORE: Record<MailThread['triage'], number> = { needs_reply: 55, waiting_on: 28, fyi: 24, receipt: 10, newsletter: 6 }
const score = (m: MailThread) => m.priority?.score ?? BASE_SCORE[m.triage]

/**
 * COMMUNICATION: one prioritised inbox across Gmail and Outlook.com. Rule-based priority with reasons you can check, the
 * thread on demand as plain text, replies saved as drafts in your own mailbox (the app never sends), and quick links.
 */
export function CommunicationView() {
  const mail = useSnap((d) => d.mail)
  const comms = useSnap((d) => d.comms)
  const now = useStore((s) => s.now)
  const params = useStore((s) => s.viewParams)
  const clearParams = useStore((s) => s.clearParams)
  const navigate = useStore((s) => s.navigate)
  const [filter, setFilter] = useState<Filter>('priority')
  const [selected, setSelected] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const live = comms?.live === true
  const liveRef = useRef(live)
  liveRef.current = live

  // A deep link from another screen (a thread id): open it once.
  useEffect(() => {
    if (params?.mail) {
      setFilter('all')
      setSelected(params.mail)
      clearParams()
    }
  }, [params, clearParams])

  // "New since your last visit" counts from the moment you LEAVE the tab, so the number is still there when you arrive.
  useEffect(
    () => () => {
      if (liveRef.current) void markCommsVisited().catch(() => undefined)
    },
    [],
  )

  const visible = useMemo(() => {
    const list = mail.slice()
    const byScore = (a: MailThread, b: MailThread) => score(b) - score(a) || b.receivedAt.localeCompare(a.receivedAt)
    switch (filter) {
      case 'priority':
        return list.filter((m) => m.triage !== 'newsletter' && m.triage !== 'receipt').sort(byScore)
      case 'needs_reply':
      case 'waiting_on':
      case 'newsletter':
        return list.filter((m) => m.triage === filter).sort(byScore)
      default:
        return list.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))
    }
  }, [mail, filter])

  const current = selected ? mail.find((m) => m.id === selected) : undefined
  const connected = comms?.accounts.filter((a) => a.state === 'connected' || a.state === 'error') ?? []
  const lastSync = connected
    .map((a) => a.lastSync)
    .filter((x): x is string => !!x)
    .sort()
    .pop()
  // The daemon's counts cover only live mail; with no account connected the list shows samples, so count those.
  const ov = live ? comms?.overview : undefined

  const refresh = async () => {
    setBusy(true)
    setError(null)
    try {
      await refreshComms()
    } catch (err) {
      setError(describeApiError(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="@container/comms flex flex-col gap-3 pb-4">
      <header className="flex flex-wrap items-end gap-x-4 gap-y-2">
        <div className="mr-auto min-w-0">
          <div className="text-[11px] font-bold tracking-wider text-faint uppercase">
            {live ? `${connected.map((a) => (a.provider === 'google' ? 'Gmail' : 'Outlook.com')).join(' + ')} · ${lastSync ? `synced ${timeAgo(lastSync, now)}` : 'syncing'}` : 'Sample data'}
          </div>
          <h1 className="flex items-center gap-2 text-[17px] leading-tight font-semibold text-fg">
            <MessagesSquare className="size-4 text-comms" aria-hidden /> Communication
          </h1>
        </div>
        {comms && !live && (
          <Button variant="primary" onClick={() => navigate('settings', { tab: 'integrations' })}>
            <Settings2 className="size-3.5" aria-hidden /> Connect Gmail or Outlook
          </Button>
        )}
        {live && (
          <Button variant="outline" disabled={busy} onClick={() => void refresh()}>
            <RefreshCw className={cn('size-3.5', busy && 'animate-spin')} aria-hidden /> Sync now
          </Button>
        )}
      </header>
      {comms?.accounts.some((a) => a.state === 'error') && (
        <p className="rounded-lg border border-warn/30 bg-warn/10 px-3 py-2 text-[12px] text-warn">
          {comms.accounts
            .filter((a) => a.state === 'error')
            .map((a) => `${a.provider === 'google' ? 'Gmail' : 'Outlook'}: ${a.error ?? 'the last sync failed'}`)
            .join(' · ')}
        </p>
      )}
      {error && (
        <p role="alert" className="rounded-lg border border-bad/30 bg-bad/10 px-3 py-2 text-[12px] text-bad">
          {error}
        </p>
      )}

      <div className="grid grid-cols-2 gap-2.5 @3xl/comms:grid-cols-4">
        <Tile n={ov?.newSinceVisit ?? mail.filter((m) => m.unread).length} label="New since last visit" testId="new" />
        <Tile n={ov?.needsReply ?? mail.filter((m) => m.triage === 'needs_reply').length} label="Need your reply" tone="text-mira" onClick={() => setFilter('needs_reply')} testId="needs-reply" />
        <Tile n={ov?.waitingOn ?? mail.filter((m) => m.triage === 'waiting_on').length} label="Waiting on others" tone="text-warn" onClick={() => setFilter('waiting_on')} testId="waiting-on" />
        <Tile n={ov?.vip ?? mail.filter((m) => m.vip).length} label="From your VIPs" tone="text-comms" testId="vip" />
      </div>

      <div className="grid items-start gap-3 @5xl/comms:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
        <Panel flush className="overflow-hidden">
          <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5">
            <Inbox className="size-3.5 text-comms" aria-hidden />
            <span className="mr-auto text-[13px] font-semibold text-fg">{filter === 'priority' ? 'Prioritised for you' : 'Inbox'}</span>
            <Segmented<Filter>
              ariaLabel="Filter threads"
              size="xs"
              value={filter}
              onChange={setFilter}
              options={[
                { value: 'priority', label: 'Priority' },
                { value: 'needs_reply', label: 'Reply' },
                { value: 'waiting_on', label: 'Waiting' },
                { value: 'all', label: 'All' },
                { value: 'newsletter', label: 'Bulk' },
              ]}
            />
          </div>
          {visible.length === 0 ? (
            <EmptyState title="Nothing here." hint={filter === 'needs_reply' ? 'Nothing is waiting for your reply.' : 'Try another filter.'} />
          ) : (
            <ol className="divide-y divide-line" aria-label="Threads">
              {visible.map((m) => (
                <li key={m.id}>
                  <button
                    type="button"
                    onClick={() => setSelected(m.id)}
                    aria-current={selected === m.id || undefined}
                    className={cn('flex w-full cursor-pointer gap-3 px-4 py-2.5 text-left transition hover:bg-tint/[0.04]', selected === m.id && 'bg-comms/[0.07]')}
                  >
                    <AccountMark account={m.account} />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        {m.unread && <span className="size-1.5 shrink-0 rounded-full bg-comms" aria-label="Unread" />}
                        <span className={cn('truncate text-[12.5px] text-fg', m.unread ? 'font-semibold' : 'font-medium')}>{m.from}</span>
                        {m.vip && <Star className="size-3 shrink-0 fill-current text-comms" aria-label="VIP" />}
                        {m.messageCount && m.messageCount > 1 && <span className="text-[11px] text-faint tabular-nums">{m.messageCount}</span>}
                        <span className="ml-auto shrink-0 text-[11px] text-faint">{timeAgo(m.receivedAt, now)}</span>
                      </span>
                      <span className="block truncate text-[12.5px] text-fg">{m.subject}</span>
                      <span className="block truncate text-[12px] text-muted" data-sensitive>
                        {m.snippet}
                      </span>
                      <span className="mt-1 flex flex-wrap items-center gap-1">
                        <Badge tone={TRIAGE[m.triage].tone}>{TRIAGE[m.triage].label}</Badge>
                        {(m.priority?.reasons ?? []).filter((r) => r !== 'Reply asked' && r !== 'VIP').map((r) => (
                          <span key={r} className="text-[11px] font-semibold text-comms">
                            {r}
                          </span>
                        ))}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          )}
        </Panel>

        <aside className="flex flex-col gap-3" aria-label="Thread and links">
          {current ? (
            <ThreadPane key={current.id} thread={current} live={live} onClose={() => setSelected(null)} />
          ) : (
            <Panel title="Pick a thread" subtitle="Its messages open here as plain text" icon={MessagesSquare} area="life">
              <p className="text-[12.5px] text-muted">
                Replies are saved as drafts in your own Gmail or Outlook. Nothing is ever sent from this app; you send from your mailbox when you are ready.
              </p>
              {current === undefined && selected && <p className="mt-2 text-[12px] text-faint">That thread is no longer in the inbox window.</p>}
            </Panel>
          )}
          <QuickLinksPanel />
          {comms && <VipsPanel />}
        </aside>
      </div>
      {!comms && <p className="text-[11px] text-faint">Mockup: sample mail. In the app, connect Gmail or Outlook.com in Settings, Integrations.</p>}
    </div>
  )
}

function Tile({ n, label, tone, onClick, testId }: { n: number; label: string; tone?: string; onClick?: () => void; testId: string }) {
  const body = (
    <>
      <span data-testid={`comms-tile-${testId}`} className={cn('block text-[22px] leading-tight font-semibold tabular-nums', tone ?? 'text-fg')}>
        {n}
      </span>
      <span className="text-[11.5px] text-muted">{label}</span>
    </>
  )
  return onClick ? (
    <button type="button" onClick={onClick} className="glass cursor-pointer px-3 py-2.5 text-left transition hover:bg-tint/[0.04]">
      {body}
    </button>
  ) : (
    <div className="glass px-3 py-2.5">{body}</div>
  )
}
