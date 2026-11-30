import type { AppNotification, NotificationPriority, NotificationsSettings } from '@ai-assistant/shared'
import type { EventBus } from '../bus'
import type { IdGen } from '../ids'
import type { Store } from '../store'
import { localParts } from '../jobs/schedule'

export const KV_NOTIFY_SETTINGS = 'notify.settings'
export const KV_NOTIFY_LIST = 'notify.list'

/** The list keeps this many, and nothing older than RETENTION_MS. */
export const MAX_NOTIFICATIONS = 100
export const RETENTION_MS = 7 * 86_400_000
/** The same title in the same area inside this window is one notification, not two. */
export const DEDUPE_MS = 10 * 60_000

export const DEFAULT_NOTIFICATION_CATEGORIES: Readonly<Record<string, boolean>> = Object.freeze({ mail: true, calendar: true, jobs: false })

/** What a sender of a notification gives (the sender itself is used to decide and then forgotten). */
export interface RaiseInput {
  priority: NotificationPriority
  title: string
  body?: string
  area: AppNotification['area']
  view?: string
  source?: AppNotification['source']
  /** The mail sender, for the P0 rule. Never stored. */
  sender?: string
}

export interface NotifyDeps {
  store: Store
  bus: EventBus
  newId: IdGen
  now: () => Date
  /** The persona's quiet hours ({ from: "22:30", to: "07:00" }), read on every decision. */
  quietHours: () => { from: string; to: string } | undefined
  /** The user's time zone: quiet hours are wall-clock. */
  timeZone: string
  /** Called after the list changed through an acknowledgement (so every dashboard drops it). */
  onListChanged?: () => void
}

export interface NotificationService {
  settings(): NotificationsSettings
  /** Merge a patch into the settings and keep it. */
  updateSettings(patch: { enabled?: boolean; urgentSenders?: string[]; categories?: Record<string, boolean> }): NotificationsSettings
  enabled(): boolean
  /** The unacknowledged notifications, newest first. */
  list(): AppNotification[]
  /** Raise one. Undefined when it was dropped (off, a switched-off category, a duplicate, an empty title). */
  raise(input: RaiseInput): AppNotification | undefined
  /** Acknowledge one: it leaves the list. False for an unknown id. */
  ack(id: string): boolean
}

const MAIL_ADDRESS = /<([^<>\s]+)>\s*$/

/** The lower-case address of a "Name <a@b.c>" or bare sender. */
export function senderAddress(sender: string): string {
  const s = sender.trim()
  const m = MAIL_ADDRESS.exec(s)
  return (m?.[1] ?? s).toLowerCase()
}

/** An urgent-sender entry is a full address (exact match) or a domain ("acme.com" or "@acme.com": that domain and its subdomains). */
export function isUrgentSender(sender: string | undefined, urgent: readonly string[]): boolean {
  if (!sender) return false
  const addr = senderAddress(sender)
  const at = addr.lastIndexOf('@')
  if (at <= 0) return false
  const domain = addr.slice(at + 1)
  for (const raw of urgent) {
    const e = raw.trim().toLowerCase()
    if (!e) continue
    if (e.startsWith('@') || !e.includes('@')) {
      const d = e.replace(/^@/, '')
      if (d && (domain === d || domain.endsWith(`.${d}`))) return true
    } else if (addr === e) {
      return true
    }
  }
  return false
}

const hhmm = (s: string): number | undefined => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim())
  if (!m) return undefined
  const h = Number(m[1])
  const mi = Number(m[2])
  return h < 24 && mi < 60 ? h * 60 + mi : undefined
}

/** True when the wall clock of `zone` at `at` is inside the quiet hours (a range may cross midnight). */
export function inQuietHours(quiet: { from: string; to: string } | undefined, at: Date, zone: string): boolean {
  if (!quiet) return false
  const from = hhmm(quiet.from)
  const to = hhmm(quiet.to)
  if (from === undefined || to === undefined || from === to) return false
  const l = localParts(at.getTime(), zone)
  const t = l.hour * 60 + l.minute
  return from < to ? t >= from && t < to : t >= from || t < to
}

const CATEGORY_OF: Partial<Record<NonNullable<AppNotification['source']>, string>> = { mail: 'mail', calendar: 'calendar', job: 'jobs' }

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/g
const clean = (s: string, max: number): string => s.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, max)

/**
 * Notifications (plan phase 6). OFF by default. The list lives in kv and nowhere else (titles and bodies may come from
 * mail); nothing about a notification is logged. Rules:
 *   - P0 interrupts, even in quiet hours; a P0 from mail needs an urgent sender, otherwise it is a P1;
 *   - a P1 in quiet hours becomes a P2 (it lands in the list, no toast);
 *   - a category the user switched off drops what belongs to it (mail, calendar, jobs);
 *   - one title per area per ten minutes; at most 100 kept, none older than a week.
 */
export function createNotificationService(deps: NotifyDeps): NotificationService {
  const settings = (): NotificationsSettings => {
    const s = deps.store.kvGet<Partial<NotificationsSettings>>(KV_NOTIFY_SETTINGS)
    return {
      enabled: s?.enabled === true,
      urgentSenders: Array.isArray(s?.urgentSenders) ? s.urgentSenders.filter((x): x is string => typeof x === 'string').slice(0, 100) : [],
      categories: { ...DEFAULT_NOTIFICATION_CATEGORIES, ...(s?.categories && typeof s.categories === 'object' ? s.categories : {}) },
    }
  }

  const read = (): AppNotification[] => {
    const raw = deps.store.kvGet<AppNotification[]>(KV_NOTIFY_LIST)
    return Array.isArray(raw) ? raw : []
  }
  const write = (list: AppNotification[]): void => deps.store.kvSet(KV_NOTIFY_LIST, list, deps.now().toISOString())

  const fresh = (list: AppNotification[]): AppNotification[] => {
    const cutoff = deps.now().getTime() - RETENTION_MS
    return list.filter((n) => Date.parse(n.at) >= cutoff).slice(0, MAX_NOTIFICATIONS)
  }

  return {
    settings,
    enabled: () => settings().enabled,
    updateSettings(patch) {
      const cur = settings()
      const next: NotificationsSettings = {
        enabled: patch.enabled ?? cur.enabled,
        urgentSenders: patch.urgentSenders ?? cur.urgentSenders,
        categories: patch.categories ? { ...cur.categories, ...patch.categories } : cur.categories,
      }
      deps.store.kvSet(KV_NOTIFY_SETTINGS, next, deps.now().toISOString())
      return next
    },
    list() {
      return fresh(read())
    },
    raise(input) {
      const s = settings()
      if (!s.enabled) return undefined
      const title = clean(input.title, 140)
      if (!title) return undefined
      const category = input.source ? CATEGORY_OF[input.source] : undefined
      if (category && s.categories[category] === false) return undefined
      let priority = input.priority
      if (priority === 'P0' && input.source === 'mail' && !isUrgentSender(input.sender, s.urgentSenders)) priority = 'P1'
      if (priority === 'P1' && inQuietHours(deps.quietHours(), deps.now(), deps.timeZone)) priority = 'P2'
      const list = fresh(read())
      const nowMs = deps.now().getTime()
      if (list.some((n) => n.area === input.area && n.title === title && nowMs - Date.parse(n.at) < DEDUPE_MS)) return undefined
      const body = input.body === undefined ? '' : clean(input.body, 500)
      const view = input.view === undefined ? '' : clean(input.view, 64)
      const n: AppNotification = {
        id: deps.newId('nt'),
        priority,
        title,
        ...(body ? { body } : {}),
        area: input.area,
        at: deps.now().toISOString(),
        ...(view ? { view } : {}),
        ...(input.source ? { source: input.source } : {}),
      }
      write([n, ...list].slice(0, MAX_NOTIFICATIONS))
      deps.bus.publish({ type: 'notification', notification: n })
      return n
    },
    ack(id) {
      const list = fresh(read())
      const next = list.filter((n) => n.id !== id)
      if (next.length === list.length) return false
      write(next)
      deps.onListChanged?.()
      return true
    },
  }
}
