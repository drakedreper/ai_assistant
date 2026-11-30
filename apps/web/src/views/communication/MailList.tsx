import type { MailThread } from '@ai-assistant/shared'
import { Inbox, Star } from 'lucide-react'
import { useMemo } from 'react'
import { Badge, EmptyState, Panel, Segmented, type Tone } from '../../components/ui'
import { cn } from '../../lib/cn'
import { timeAgo } from '../../lib/format'
import { useSnap, useStore } from '../../state/store'
import { AccountMark } from './parts'

export type MailFilter = 'priority' | 'needs_reply' | 'waiting_on' | 'all' | 'newsletter'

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

/** The threads a filter shows, in its order: by priority for the triaged views, newest first for All. */
export function filterMail(mail: MailThread[], filter: MailFilter): MailThread[] {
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
}

/**
 * The prioritised thread list with its filters, shared by the Communication tab and the Inbox on the Life tab. The
 * caller owns the filter and the selection (and shows the thread with ThreadPane).
 */
export function MailList({ filter, onFilter, selected, onSelect }: { filter: MailFilter; onFilter: (f: MailFilter) => void; selected: string | null; onSelect: (id: string) => void }) {
  const mail = useSnap((d) => d.mail)
  const now = useStore((s) => s.now)
  const visible = useMemo(() => filterMail(mail, filter), [mail, filter])

  return (
    <Panel flush className="overflow-hidden">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5">
        <Inbox className="size-3.5 text-comms" aria-hidden />
        <span className="mr-auto text-[13px] font-semibold text-fg">{filter === 'priority' ? 'Prioritised for you' : 'Inbox'}</span>
        <Segmented<MailFilter>
          ariaLabel="Filter threads"
          size="xs"
          value={filter}
          onChange={onFilter}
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
                onClick={() => onSelect(m.id)}
                aria-current={selected === m.id || undefined}
                className={cn('flex w-full cursor-pointer gap-3 px-4 py-2.5 text-left transition hover:bg-tint/[0.04]', selected === m.id && 'bg-comms/[0.07]')}
              >
                <AccountMark account={m.account} />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    {m.unread && <span className="size-1.5 shrink-0 rounded-full bg-comms" role="img" aria-label="Unread" />}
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
  )
}
