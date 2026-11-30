import type { AppNotification, NotificationPriority } from '@ai-assistant/shared'
import { BellRing, Check, X } from 'lucide-react'
import { useState } from 'react'
import { acknowledgeNotification, describeProactiveError } from '../api/proactiveClient'
import { VIEWS, type View } from '../lib/areas'
import { cn } from '../lib/cn'
import { timeAgo } from '../lib/format'
import { useStore } from '../state/store'
import { Badge, Button, IconButton, type Tone } from './ui'

/**
 * Notifications (plan phase 6): the toast stack and the list of what is waiting. Titles and bodies may be derived from
 * mail, so they are shown as plain text only (React escapes them) and marked data-sensitive for the privacy blur.
 * Nothing renders unless the daemon raised a notification, so with notifications off the screen is unchanged.
 * The shell mounts <Notifications /> once; Settings, Proactive shows <NotificationList />.
 */

const AREA_VIEW: Record<AppNotification['area'], View> = {
  work: 'work',
  brain: 'brain',
  life: 'life',
  money: 'money',
  world: 'world',
  comms: 'communication',
  system: 'settings',
}
const AREA_TONE: Record<AppNotification['area'], Tone> = {
  work: 'work',
  brain: 'brain',
  life: 'life',
  money: 'money',
  world: 'world',
  comms: 'info',
  system: 'neutral',
}
const AREA_LABEL: Record<AppNotification['area'], string> = {
  work: 'Work',
  brain: 'Brain',
  life: 'Life',
  money: 'Money',
  world: 'World',
  comms: 'Mail',
  system: 'System',
}
const PRIORITY_LABEL: Record<NotificationPriority, string> = { P0: 'Urgent', P1: 'Important', P2: 'FYI' }

/** The screen a click opens: the notification's own view when it is a real one, else its area's. */
export function targetView(n: Pick<AppNotification, 'view' | 'area'>): View {
  const own = n.view !== undefined ? VIEWS.find((v) => v.id === n.view) : undefined
  return own ? own.id : AREA_VIEW[n.area]
}

/** One shared empty list: a selector that built `[]` each time would never be stable. */
const NONE: AppNotification[] = []

function PriorityBadge({ priority }: { priority: NotificationPriority }) {
  return <Badge tone={priority === 'P0' ? 'bad' : priority === 'P1' ? 'warn' : 'neutral'}>{PRIORITY_LABEL[priority]}</Badge>
}

/** Takes the notification off the daemon's list and off the screen. A failure keeps it and says why. */
export async function acknowledge(id: string): Promise<string | null> {
  try {
    await acknowledgeNotification(id)
  } catch (err) {
    return describeProactiveError(err)
  }
  useStore.setState((s) => ({
    toasts: s.toasts.filter((t) => t.id !== id),
    data: s.data ? { ...s.data, notifications: (s.data.notifications ?? []).filter((n) => n.id !== id) } : s.data,
  }))
  return null
}

export function ToastStackView({
  toasts,
  onOpen,
  onDismiss,
  onAck,
  error,
}: {
  toasts: AppNotification[]
  onOpen: (n: AppNotification) => void
  onDismiss: (id: string) => void
  onAck: (id: string) => void
  error?: string | null
}) {
  if (toasts.length === 0) return null
  return (
    <div className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-[min(360px,calc(100vw-32px))] flex-col gap-2" data-testid="toasts">
      {toasts.map((n) => (
        <div
          key={n.id}
          role={n.priority === 'P0' ? 'alert' : 'status'}
          className={cn('pointer-events-auto rounded-xl border bg-canvas p-3 shadow-lg', n.priority === 'P0' ? 'border-bad/50' : 'border-line-strong')}
        >
          <div className="flex items-start gap-2">
            <BellRing className={cn('mt-0.5 size-4 shrink-0', n.priority === 'P0' ? 'text-bad' : 'text-muted')} aria-hidden />
            <button type="button" onClick={() => onOpen(n)} className="min-w-0 flex-1 cursor-pointer text-left">
              <span className="flex flex-wrap items-center gap-1.5">
                <PriorityBadge priority={n.priority} />
                <Badge tone={AREA_TONE[n.area]}>{AREA_LABEL[n.area]}</Badge>
              </span>
              <span className="mt-1 block text-[13px] font-medium text-fg" data-sensitive>
                {n.title}
              </span>
              {n.body && (
                <span className="mt-0.5 block text-[12px] leading-snug text-muted" data-sensitive>
                  {n.body}
                </span>
              )}
            </button>
            <IconButton aria-label="Dismiss notification" className="size-6" onClick={() => onDismiss(n.id)}>
              <X className="size-3.5" />
            </IconButton>
          </div>
          <div className="mt-2 flex justify-end">
            <Button size="xs" variant="ghost" onClick={() => onAck(n.id)}>
              <Check className="size-3" aria-hidden /> Mark as done
            </Button>
          </div>
        </div>
      ))}
      {error && (
        <p role="alert" className="pointer-events-auto rounded-lg border border-bad/30 bg-bad/10 px-3 py-2 text-[12px] text-bad">
          {error}
        </p>
      )}
    </div>
  )
}

/** The toast stack, wired to the store. Mount once in the shell. */
export function Notifications() {
  const toasts = useStore((s) => s.toasts)
  const dismissToast = useStore((s) => s.dismissToast)
  const navigate = useStore((s) => s.navigate)
  const [error, setError] = useState<string | null>(null)
  return (
    <ToastStackView
      toasts={toasts}
      error={error}
      onDismiss={dismissToast}
      onOpen={(n) => {
        dismissToast(n.id)
        navigate(targetView(n))
      }}
      onAck={(id) => void acknowledge(id).then(setError)}
    />
  )
}

export function NotificationListView({
  items,
  now,
  onOpen,
  onAck,
  error,
}: {
  items: AppNotification[]
  now: Date
  onOpen: (n: AppNotification) => void
  onAck: (id: string) => void
  error?: string | null
}) {
  if (items.length === 0) return <p className="text-[12.5px] text-muted">Nothing is waiting for you.</p>
  return (
    <div>
      <ul className="divide-y divide-line" aria-label="Notifications waiting for you">
        {items.map((n) => (
          <li key={n.id} className="flex flex-wrap items-start gap-x-3 gap-y-1.5 py-2.5">
            <div className="min-w-[200px] flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <PriorityBadge priority={n.priority} />
                <Badge tone={AREA_TONE[n.area]}>{AREA_LABEL[n.area]}</Badge>
                <span className="text-[11px] text-faint">{timeAgo(n.at, now)}</span>
              </div>
              <button type="button" onClick={() => onOpen(n)} className="mt-1 block cursor-pointer text-left text-[13px] font-medium text-fg hover:underline" data-sensitive>
                {n.title}
              </button>
              {n.body && (
                <p className="mt-0.5 text-[12px] leading-snug text-muted" data-sensitive>
                  {n.body}
                </p>
              )}
            </div>
            <Button size="xs" variant="outline" onClick={() => onAck(n.id)}>
              <Check className="size-3" aria-hidden /> Mark as done
            </Button>
          </li>
        ))}
      </ul>
      {error && (
        <p role="alert" className="mt-2 rounded-lg border border-bad/30 bg-bad/10 px-3 py-2 text-[12px] text-bad">
          {error}
        </p>
      )}
    </div>
  )
}

/** What is waiting (the snapshot's unacknowledged notifications), wired to the store. */
export function NotificationList() {
  const items = useStore((s) => s.data?.notifications) ?? NONE
  const now = useStore((s) => s.now)
  const navigate = useStore((s) => s.navigate)
  const [error, setError] = useState<string | null>(null)
  return <NotificationListView items={items} now={now} error={error} onOpen={(n) => navigate(targetView(n))} onAck={(id) => void acknowledge(id).then(setError)} />
}
