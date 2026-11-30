import type { CalendarEvent, CommsAccount, CommsSnapshot, MailThread, MailThreadDetail, QuickLink } from '@ai-assistant/shared'
import type { Logger } from '../log'
import type { Store } from '../store'
import { buildReplyMime, gmailCreateDraft, gmailThreadMessages, googleProfile, syncGmail, syncGoogleCalendar } from './google'
import { ProviderError, type HttpFetch } from './http'
import { microsoftProfile, outlookCreateDraft, outlookThreadMessages, syncOutlookCalendar, syncOutlookMail } from './microsoft'
import { NeedsSignIn, type OAuthManager, type Provider } from './oauth'
import { triageAll } from './triage'
import type { RawThread } from './types'

/**
 * Mail and calendars from the connected Google and Microsoft accounts, for the Communication tab, Life and Today.
 *
 * Nothing is fetched until an account is signed in. The last good data lives in kv (`comms.cache`), so a restart shows it
 * at once and a failed sync keeps it on screen with the error. Mail every 5 minutes (only changed Gmail threads are
 * fetched again), calendars every 15. Bodies are never cached: a thread's messages are fetched when it is opened.
 */

export const COMMS_KV = { settings: 'comms.settings', cache: 'comms.cache' } as const
export const PROVIDER_LIST: Provider[] = ['google', 'microsoft']

export const DEFAULT_QUICK_LINKS: QuickLink[] = [
  { id: 'gmail', label: 'Gmail', url: 'https://mail.google.com/' },
  { id: 'outlook', label: 'Outlook', url: 'https://outlook.live.com/mail/' },
  { id: 'gcal', label: 'Google Calendar', url: 'https://calendar.google.com/' },
  { id: 'drive', label: 'Google Drive', url: 'https://drive.google.com/' },
  { id: 'ibkr', label: 'IBKR portal', url: 'https://www.interactivebrokers.com/portal/' },
]

interface CommsSettings {
  vips: string[]
  quickLinks: QuickLink[]
  lastVisitAt?: string
  /** Claude may read mail and calendar (live tools and the Reader lane). Only `true` counts: absent or anything else is off. */
  claudeReads?: boolean
}

interface ProviderCache {
  me: string
  threads: RawThread[]
  events: CalendarEvent[]
  attendeeEmails: Record<string, string[]>
  mailAt?: string
  calAt?: string
  /** The thread-mapping rules the cached threads were built with (MAP_VERSION). */
  mapVersion?: number
}

/**
 * Bump when the way provider data becomes a RawThread changes (bulk detection, for one). Unchanged Gmail threads are
 * reused from the cache by historyId, so without this a new rule would never reach threads already synced.
 */
export const MAP_VERSION = 2

interface CommsCache {
  google?: ProviderCache
  microsoft?: ProviderCache
  errors?: Partial<Record<Provider, string>>
}

export interface CommsServiceDeps {
  store: Store
  log: Logger
  now: () => Date
  oauth: OAuthManager
  fetch: HttpFetch
  /** A sync changed what the dashboards show. */
  onChange: () => void
  mailIntervalMs?: number
  calendarIntervalMs?: number
}

const providerName = (p: Provider): string => (p === 'google' ? 'Google' : 'Microsoft')

export class CommsService {
  private timer: ReturnType<typeof setInterval> | undefined
  private inflight: Promise<void> | undefined
  private readonly mailMs: number
  private readonly calMs: number

  constructor(private readonly d: CommsServiceDeps) {
    this.mailMs = d.mailIntervalMs ?? 5 * 60_000
    this.calMs = d.calendarIntervalMs ?? 15 * 60_000
  }

  // ---------------------------------------------------------------- settings and cache
  settings(): CommsSettings {
    const s = this.d.store.kvGet<Partial<CommsSettings>>(COMMS_KV.settings) ?? {}
    return { vips: Array.isArray(s.vips) ? s.vips : [], quickLinks: Array.isArray(s.quickLinks) ? s.quickLinks : DEFAULT_QUICK_LINKS, ...(s.lastVisitAt ? { lastVisitAt: s.lastVisitAt } : {}), ...(s.claudeReads === true ? { claudeReads: true } : {}) }
  }

  /** The switch for the live tools and the Reader lane (CommsSettingsPatch.claudeReads). Off unless the owner turned it on. */
  claudeReads(): boolean {
    return this.settings().claudeReads === true
  }

  private saveSettings(s: CommsSettings): void {
    this.d.store.kvSet(COMMS_KV.settings, s, this.d.now().toISOString())
  }

  /** VIPs are addresses or "@domain"; quick links are plain https only. Returns what changed (for the audit log). */
  updateSettings(patch: { vips?: string[]; quickLinks?: QuickLink[]; claudeReads?: boolean }): string[] {
    const s = this.settings()
    const changes: string[] = []
    const wasReading = s.claudeReads === true
    if (patch.claudeReads !== undefined) {
      if (patch.claudeReads) s.claudeReads = true
      else delete s.claudeReads
      changes.push(`Claude reads mail and calendar: ${patch.claudeReads ? 'on' : 'off'}`)
    }
    if (patch.vips) {
      const clean = [...new Set(patch.vips.map((v) => v.trim().toLowerCase()).filter((v) => /^([A-Za-z0-9._%+'-]+)?@[A-Za-z0-9.-]+\.[A-Za-z]{2,63}$/.test(v)))]
      if (clean.length !== patch.vips.length) throw new ProviderError('A VIP must be an address (name@example.com) or a whole domain (@example.com).', 400)
      s.vips = clean
      changes.push(`VIPs set (${clean.length})`)
    }
    if (patch.quickLinks) {
      for (const l of patch.quickLinks) {
        let u: URL
        try {
          u = new URL(l.url)
        } catch {
          throw new ProviderError(`"${l.label}" is not a web address.`, 400)
        }
        if (u.protocol !== 'https:' || u.username || u.password) throw new ProviderError(`"${l.label}" must be a plain https address.`, 400)
      }
      s.quickLinks = patch.quickLinks.map((l) => ({ id: l.id, label: l.label.trim(), url: new URL(l.url).toString() }))
      changes.push(`Quick links set (${s.quickLinks.length})`)
    }
    this.saveSettings(s)
    // Switched off: the Claude conversation may hold mail-derived text (gists, summaries) from while it was on.
    if (wasReading && s.claudeReads !== true) this.readsRevoked()
    return changes
  }

  markVisited(): void {
    this.saveSettings({ ...this.settings(), lastVisitAt: this.d.now().toISOString() })
  }

  private cache(): CommsCache {
    return this.d.store.kvGet<CommsCache>(COMMS_KV.cache) ?? {}
  }

  private saveCache(c: CommsCache): void {
    this.d.store.kvSet(COMMS_KV.cache, c, this.d.now().toISOString())
  }

  /** Forget a provider's data (signed out, or a new app registration). Derived caches (the Reader gists) go too. */
  drop(p: Provider): void {
    // While Claude may read mail, her conversation may quote this account's mail: it must not outlive the account.
    const wasReading = this.claudeReads()
    const c = this.cache()
    delete c[p]
    if (c.errors) delete c.errors[p]
    this.saveCache(c)
    for (const fn of [...this.dropListeners]) {
      try {
        fn(p)
      } catch {
        // a listener must never stop the sign-out
      }
    }
    if (wasReading) this.readsRevoked()
  }

  private readonly revokedListeners = new Set<() => void>()

  /**
   * Called when mail text Claude may have read must leave the Claude conversation: "Claude reads mail and calendar" was
   * switched off, or an account was dropped (signed out, a new registration, another account) while it was on. The
   * integrator ends the Secretary conversation (lane.startFresh). Returns the unsubscribe.
   */
  onReadsRevoked(fn: () => void): () => void {
    this.revokedListeners.add(fn)
    return () => this.revokedListeners.delete(fn)
  }

  private readsRevoked(): void {
    for (const fn of [...this.revokedListeners]) {
      try {
        fn()
      } catch {
        // a listener must never stop the change
      }
    }
  }

  // ---------------------------------------------------------------- read helpers (phase 6 live tools; no network)
  private readonly dropListeners = new Set<(p: Provider) => void>()

  /** Called after drop(p): caches built from this provider's mail must forget it. Returns the unsubscribe. */
  onDropped(fn: (p: Provider) => void): () => void {
    this.dropListeners.add(fn)
    return () => this.dropListeners.delete(fn)
  }

  /**
   * A key that changes whenever the thread changes (the Reader gist cache key): Gmail's history id when there is one,
   * else the newest message time and the message count. Undefined for a thread not in the cache.
   */
  threadVersion(id: string): string | undefined {
    const p: Provider | undefined = id.startsWith('g:') ? 'google' : id.startsWith('m:') ? 'microsoft' : undefined
    const raw = p ? this.cache()[p]?.threads.find((t) => t.id === id) : undefined
    if (!raw) return undefined
    return raw.version ? `v:${raw.version}` : `t:${raw.lastAt}:${raw.messageCount}`
  }

  /** Thread participants (lower-case emails) from the cache, for contacts. Empty for an unknown thread. */
  participants(id: string): string[] {
    const p: Provider | undefined = id.startsWith('g:') ? 'google' : id.startsWith('m:') ? 'microsoft' : undefined
    return (p ? this.cache()[p]?.threads.find((t) => t.id === id)?.participants : undefined) ?? []
  }

  /** The signed-in addresses of the connected providers (so contacts can leave the user out). */
  ownAddresses(): string[] {
    const c = this.cache()
    return this.connectedProviders().map((p) => c[p]?.me?.toLowerCase()).filter((m): m is string => Boolean(m))
  }

  // ---------------------------------------------------------------- sync
  connectedProviders(): Provider[] {
    return PROVIDER_LIST.filter((p) => this.d.oauth.connected(p))
  }

  /** Sync whatever is connected. Concurrent calls share one run; errors are kept per provider. `force` also syncs calendars. */
  refresh(force = false): Promise<void> {
    this.inflight ??= this.run(force).finally(() => {
      this.inflight = undefined
    })
    return this.inflight
  }

  private async run(force: boolean): Promise<void> {
    const providers = this.connectedProviders()
    if (providers.length === 0) return
    await Promise.all(providers.map((p) => this.syncProvider(p, force)))
    this.d.onChange()
  }

  /** One call with the access token; a 401 drops the cached token and tries once more with a fresh one. */
  private async withToken<T>(p: Provider, fn: (token: string) => Promise<T>): Promise<T> {
    try {
      return await fn(await this.d.oauth.accessToken(p))
    } catch (err) {
      if (err instanceof ProviderError && err.status === 401) {
        this.d.oauth.invalidate(p)
        return fn(await this.d.oauth.accessToken(p))
      }
      throw err
    }
  }

  private async syncProvider(p: Provider, force: boolean): Promise<void> {
    const now = this.d.now()
    const c = this.cache()
    const prev = c[p]
    // Signed out, signed in again or the client changed while this sync was on the wire: keep nothing, not even an error.
    const gen = this.d.oauth.generation(p)
    const superseded = () => this.d.oauth.generation(p) !== gen || !this.d.oauth.connected(p)
    try {
      const me = prev?.me || (await this.withToken(p, (t) => (p === 'google' ? googleProfile(this.d.fetch, t) : microsoftProfile(this.d.fetch, t))))
      // Threads mapped under older rules are fetched again once, not reused.
      const known = new Map(prev?.mapVersion === MAP_VERSION ? prev.threads.map((t) => [t.id, t]) : [])
      const threads = await this.withToken(p, (t) => (p === 'google' ? syncGmail(this.d.fetch, t, me, known) : syncOutlookMail(this.d.fetch, t, me)))
      let events = prev?.events ?? []
      let attendeeEmails = prev?.attendeeEmails ?? {}
      let calAt = prev?.calAt
      let calError: string | undefined
      const calAllowed = this.d.oauth.can(p, 'calendar')
      if (!calAllowed) {
        // The owner left the calendar box unticked at sign-in: no calendar, and no error for it.
        events = []
        attendeeEmails = {}
        calAt = undefined
      }
      const calDue = calAllowed && (force || !calAt || now.getTime() - Date.parse(calAt) >= this.calMs)
      if (calDue) {
        const from = new Date(now.getTime() - 86_400_000)
        const to = new Date(now.getTime() + 14 * 86_400_000)
        try {
          const cal = await this.withToken(p, (t) => (p === 'google' ? syncGoogleCalendar(this.d.fetch, t, from, to) : syncOutlookCalendar(this.d.fetch, t, from, to)))
          events = cal.events
          attendeeEmails = cal.attendeeEmails
          calAt = now.toISOString()
        } catch (err) {
          // The mail stays: a calendar that cannot be read (its API switched off, say) is reported, not fatal.
          if (err instanceof NeedsSignIn) throw err
          calError = `Calendar not synced: ${err instanceof Error ? err.message.slice(0, 200) : 'unknown error'}`
          this.d.log.warn('calendar sync failed', { provider: p, error: calError })
        }
      }
      if (superseded()) return
      const fresh = this.cache()
      fresh[p] = { me, threads, events, attendeeEmails, mailAt: now.toISOString(), mapVersion: MAP_VERSION, ...(calAt ? { calAt } : {}) }
      fresh.errors = { ...fresh.errors }
      if (calError) fresh.errors[p] = calError
      else delete fresh.errors[p]
      this.saveCache(fresh)
    } catch (err) {
      // A refresh the provider refused forgets the token itself (and bumps the generation): that is recorded below.
      const revokedNow = err instanceof NeedsSignIn && err.revoked && this.d.oauth.generation(p) === gen + 1
      if (this.d.oauth.generation(p) !== gen && !revokedNow) return
      const message = err instanceof NeedsSignIn ? err.message : err instanceof Error ? err.message.slice(0, 200) : 'unknown error'
      this.d.log.warn('mail sync failed', { provider: p, error: message })
      const fresh = this.cache()
      fresh.errors = { ...fresh.errors, [p]: message }
      if (err instanceof NeedsSignIn) delete fresh[p]
      this.saveCache(fresh)
    }
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.refresh(), this.mailMs)
    this.timer.unref?.()
    const c = this.cache()
    const stale = this.connectedProviders().some((p) => !c[p]?.mailAt || this.d.now().getTime() - Date.parse(c[p]!.mailAt!) > this.mailMs)
    if (stale) void this.refresh()
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    await this.inflight?.catch(() => undefined)
  }

  // ---------------------------------------------------------------- what the dashboards show
  private context(c: CommsCache, now: Date) {
    const horizon = now.getTime() + 48 * 3_600_000
    const upcoming = PROVIDER_LIST.flatMap((p) => (c[p]?.events ?? []).filter((e) => Date.parse(e.start) >= now.getTime() - 3_600_000 && Date.parse(e.start) <= horizon).map((event) => ({ event, attendees: c[p]?.attendeeEmails[event.id] ?? [] })))
    return { now, vips: this.settings().vips, upcoming }
  }

  /** Live mail when an account is connected (null: show the samples). */
  mail(): MailThread[] | null {
    const c = this.cache()
    const providers = this.connectedProviders().filter((p) => c[p])
    if (providers.length === 0) return null
    return triageAll(providers.flatMap((p) => c[p]!.threads), this.context(c, this.d.now())).slice(0, 80)
  }

  calendar(): CalendarEvent[] | null {
    const c = this.cache()
    const providers = this.connectedProviders().filter((p) => c[p])
    if (providers.length === 0) return null
    return providers.flatMap((p) => c[p]!.events).sort((a, b) => a.start.localeCompare(b.start))
  }

  accounts(redirectUri: (p: Provider) => string): CommsAccount[] {
    const c = this.cache()
    return PROVIDER_LIST.map((p) => {
      const ready = this.d.oauth.clientReady(p)
      const connected = this.d.oauth.connected(p)
      const err = c.errors?.[p]
      const state: CommsAccount['state'] = !ready ? 'not_configured' : !connected ? 'needs_signin' : err ? 'error' : 'connected'
      return {
        provider: p,
        state,
        ...(c[p]?.me ? { email: c[p]!.me } : {}),
        ...(c[p]?.mailAt ? { lastSync: c[p]!.mailAt } : {}),
        ...(err ? { error: err } : {}),
        clientIdSet: Boolean(this.d.oauth.clientId(p)),
        redirectUri: redirectUri(p),
        ...(connected ? { permissions: { drafts: this.d.oauth.can(p, 'drafts'), calendar: this.d.oauth.can(p, 'calendar') } } : {}),
      }
    })
  }

  snapshot(redirectUri: (p: Provider) => string): CommsSnapshot {
    const s = this.settings()
    const mail = this.mail()
    const threads = mail ?? []
    const since = s.lastVisitAt ? Date.parse(s.lastVisitAt) : 0
    const attention = (t: MailThread) => t.triage !== 'newsletter' && t.triage !== 'receipt'
    return {
      accounts: this.accounts(redirectUri),
      overview: {
        newSinceVisit: threads.filter((t) => Date.parse(t.receivedAt) > since && t.triage !== 'waiting_on' && attention(t)).length,
        needsReply: threads.filter((t) => t.triage === 'needs_reply').length,
        waitingOn: threads.filter((t) => t.triage === 'waiting_on').length,
        vip: threads.filter((t) => t.vip && attention(t)).length,
        unread: threads.filter((t) => t.unread && attention(t)).length,
      },
      ...(s.lastVisitAt ? { lastVisitAt: s.lastVisitAt } : {}),
      ...(s.claudeReads === true ? { claudeReads: true } : {}),
      vips: s.vips,
      quickLinks: s.quickLinks,
      live: mail !== null,
    }
  }

  // ---------------------------------------------------------------- one thread, and drafts
  private find(id: string): { p: Provider; raw: RawThread; me: string } {
    const p: Provider | undefined = id.startsWith('g:') ? 'google' : id.startsWith('m:') ? 'microsoft' : undefined
    const c = this.cache()
    const raw = p ? c[p]?.threads.find((t) => t.id === id) : undefined
    if (!p || !raw || !c[p]) throw new ProviderError('No such thread (it may have left the inbox since the last sync).', 404)
    return { p, raw, me: c[p]!.me }
  }

  async thread(id: string): Promise<MailThreadDetail> {
    const { p, raw, me } = this.find(id)
    const nativeId = id.slice(2)
    const messages = await this.withToken(p, (t) => (p === 'google' ? gmailThreadMessages(this.d.fetch, t, me, nativeId) : outlookThreadMessages(this.d.fetch, t, me, nativeId)))
    return { id, subject: raw.subject, account: p, ...(raw.webLink ? { webLink: raw.webLink } : {}), messages }
  }

  /** The address a reply draft for this thread goes to (the newest incoming message's Reply-To, else its From), if any. */
  replyAddress(id: string): string | undefined {
    try {
      return this.find(id).raw.reply?.toEmail
    } catch {
      return undefined
    }
  }

  /**
   * Save a reply as a DRAFT in the account's own drafts (never sent; you send it from Gmail or Outlook). `expectTo` is
   * the recipient the owner approved (the assistant's draft tool): any other recipient now refuses, nothing is saved.
   */
  async draft(id: string, body: string, expectTo?: string): Promise<{ webLink?: string; provider: Provider; to?: string }> {
    const { p, raw, me } = this.find(id)
    if (!raw.reply) throw new ProviderError('There is no message from someone else to reply to in this thread.', 409)
    if (expectTo !== undefined && expectTo.trim().toLowerCase() !== raw.reply.toEmail.toLowerCase()) throw new ProviderError('The reply address of this thread changed since it was approved; nothing was saved.', 409, 'recipient_changed')
    if (!this.d.oauth.can(p, 'drafts')) throw new ProviderError('Drafts were not allowed when you signed in to Google. Sign in again in Settings and tick "Manage drafts" to save replies there.', 409, 'drafts_not_allowed')
    const reply = raw.reply
    if (p === 'google') {
      const mime = buildReplyMime({ to: reply.toEmail, subject: raw.subject, body, ...(reply.rfcMessageId ? { inReplyTo: reply.rfcMessageId } : {}), ...(reply.references ? { references: reply.references } : {}) })
      const r = await this.withToken(p, (t) => gmailCreateDraft(this.d.fetch, t, me, id.slice(2), mime))
      // The draft goes to the sender's Reply-To when there is one (reply.toEmail): say so.
      return { provider: p, webLink: r.webLink, to: reply.toEmail }
    }
    const r = await this.withToken(p, (t) => outlookCreateDraft(this.d.fetch, t, reply.messageId, body))
    return { provider: p, ...(r.webLink ? { webLink: r.webLink } : {}), ...(r.to ? { to: r.to } : {}) }
  }

  providerLabel(p: Provider): string {
    return providerName(p)
  }
}
