/**
 * Live tool bindings (plan phase 6): the Secretary's mail, calendar, contacts and news tools answer from the user's real
 * data while that data is live, and from the samples otherwise. Built as a feature (src/features.ts), so it plugs into the
 * lane through mergeToolBindings without touching main.ts:
 *
 *   - while the feature is OFF (the default) nothing changes: the sample tools, behind guardSampleAccountTools, answer;
 *   - while it is ON, each tool checks its own source on every call: mail, contacts and drafts need a connected mail
 *     account, the agenda a synced calendar, news live World news. A tool whose source is not live hands the call to the
 *     same guarded sample binding as before (so the "never answer from samples while an account is live" rule holds);
 *   - raw mail goes only to the tool-less Reader (src/tools/mail.ts); without a Reader the mail tools still work, with
 *     sender, date and triage only, and mail_summarize_thread refuses.
 */
import { createMockToolBindings, createReaderLane, type MailGist } from '@ai-assistant/agent-core'
import type { ClaudeConnection, ReaderLane, ToolBinding, ToolResult } from '@ai-assistant/shared'
import { guardSampleAccountTools } from '../accounts/toolGuard'
import type { DaemonFeature, FeatureDeps } from '../features'
import { ReaderGistCache } from '../reader/cache'
import { ensurePrivateDir } from '../security'
import { createCalendarHandlers, type LiveCalendarSource } from './calendar'
import { createContactsHandlers, type LiveContactsSource } from './contacts'
import { createMailHandlers, type LiveMailSource } from './mail'
import { createNewsHandlers, liveNews, type LiveNewsSource } from './news'

/** Everything the live tools read from the accounts (CommsService implements it). */
export type LiveCommsSource = LiveMailSource &
  LiveCalendarSource &
  LiveContactsSource & {
    onDropped?(fn: (p: 'google' | 'microsoft') => void): () => void
  }

export interface LiveToolsOptions {
  /** The accounts (app.ts: () => accounts?.service). Lazy: it may be built after this feature. */
  comms: () => LiveCommsSource | undefined
  /** World (app.ts: () => world?.service). */
  world: () => LiveNewsSource | undefined
  /** The tool-less Reader (createDaemonReader), or undefined: mail then has no gists and no thread summaries. */
  reader?: () => ReaderLane | undefined
  /** The switch. Default OFF: the integrator wires it to a setting. */
  enabled?: () => boolean
  /**
   * What a tool falls back to while its source is not live. Default: the sample tools behind guardSampleAccountTools
   * with "accounts live" read from `comms` (exactly what main.ts gives the lane).
   */
  fallback?: ToolBinding[]
}

export const LIVE_TOOL_NAMES = ['mail_search', 'mail_summarize_thread', 'mail_draft_reply', 'mail_send', 'calendar_agenda', 'calendar_propose_event', 'contacts_find', 'news_briefing'] as const
export type LiveToolName = (typeof LIVE_TOOL_NAMES)[number]

export interface LiveToolsFeature extends DaemonFeature {
  readonly gistCache: ReaderGistCache<MailGist>
  /** Which tools answer live right now (for tests and the integrator's Settings row). */
  liveNow(): LiveToolName[]
}

/**
 * The Reader the daemon uses: the ONE backend main.ts built (FeatureDeps.backend), lane 'reader', budget 'reader', an empty
 * scratch cwd, audited into the store's audit table (purpose and ids only). Undefined without a backend (most tests).
 */
export function createDaemonReader(deps: FeatureDeps, opts: { getClaude: () => ClaudeConnection; cwd: string; env: { apiKey?: string; claudeExecutable?: string } }): ReaderLane | undefined {
  if (!deps.backend) return undefined
  // The Reader runs Claude in this empty scratch folder; a folder that does not exist makes every Reader session fail at
  // start (seen on the owner's PC: every mail summary blocked as "backend"). Create it, private, before the first task.
  try {
    ensurePrivateDir(opts.cwd)
  } catch (err) {
    deps.log.warn('the Reader scratch folder could not be created', { error: err instanceof Error ? err.message.slice(0, 120) : 'unknown' })
  }
  return createReaderLane({
    backend: deps.backend,
    budget: deps.budget,
    getClaude: opts.getClaude,
    now: deps.now,
    newId: deps.newId,
    audit: (e) => deps.store.insertAudit({ id: deps.newId('audit'), ...e }),
    cwd: opts.cwd,
    env: opts.env,
  })
}

export function createLiveToolsFeature(deps: FeatureDeps, opts: LiveToolsOptions): LiveToolsFeature {
  const gistCache = new ReaderGistCache<MailGist>(deps.clock)
  const reader = opts.reader ?? (() => undefined)
  const accountsLive = (): boolean => {
    try {
      return opts.comms()?.mail() != null
    } catch {
      return false
    }
  }
  const fallback = opts.fallback ?? guardSampleAccountTools(createMockToolBindings({ now: deps.now }), accountsLive)
  const byName = new Map(fallback.map((b) => [b.spec.name, b] as const))

  const mail = createMailHandlers({ source: opts.comms, reader, cache: gistCache, budget: deps.budget })
  const calendar = createCalendarHandlers({ source: opts.comms, now: deps.now })
  const contacts = createContactsHandlers({ source: opts.comms })
  const news = createNewsHandlers({ source: opts.world, now: deps.now })

  const live: Record<LiveToolName, () => boolean> = {
    mail_search: accountsLive,
    mail_summarize_thread: accountsLive,
    mail_draft_reply: accountsLive,
    // Refuses whether or not an account is live: the app never sends mail.
    mail_send: () => true,
    contacts_find: accountsLive,
    calendar_agenda: () => opts.comms()?.calendar() != null,
    calendar_propose_event: () => opts.comms()?.calendar() != null,
    news_briefing: () => liveNews(opts.world(), deps.now()) !== undefined,
  }
  const handlers: Record<LiveToolName, (input: unknown) => Promise<ToolResult>> = { ...mail, ...calendar, ...contacts, ...news }

  // A sign-out forgets that provider's gists.
  let unsubscribe: (() => void) | undefined
  const subscribe = (): void => {
    if (unsubscribe) return
    const c = opts.comms()
    if (c?.onDropped) unsubscribe = c.onDropped((p) => gistCache.clear(p))
  }

  return {
    id: 'live-tools',
    gistCache,
    enabled: () => opts.enabled?.() ?? false,
    liveNow: () => LIVE_TOOL_NAMES.filter((n) => n !== 'mail_send' && live[n]()),
    tools(): ToolBinding[] {
      subscribe()
      return LIVE_TOOL_NAMES.flatMap((name) => {
        const base = byName.get(name)
        if (!base) return []
        return [
          {
            spec: base.spec,
            handler: async (input: unknown): Promise<ToolResult> => {
              subscribe()
              if (!live[name]()) return base.handler(input)
              try {
                return await handlers[name](input)
              } catch (err) {
                deps.log.warn('live tool failed', { tool: name, error: err instanceof Error ? err.name : 'unknown' })
                return { text: 'The tool failed.', isError: true }
              }
            },
          },
        ]
      })
    },
    situation: () => undefined,
    start() {
      subscribe()
    },
    async stop() {
      unsubscribe?.()
      unsubscribe = undefined
      gistCache.clear()
    },
  }
}
