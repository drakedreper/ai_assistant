/**
 * The briefing feature (plan phase 6): the morning briefing the job writes, the situation block, and the live worklog
 * tool. OFF by default (`enabled` is false unless the integrator wires it to a switch); while off it changes nothing
 * anyone can see (src/features.ts): the sample briefing stays, labelled sample.
 *
 *   briefing     held in memory only (never in the database: it carries event and story titles). The snapshot shows it
 *                while it is from today; after a restart the sample shows until the job runs again (it catches up).
 *   situation    situationText over the live calendar, mail, sessions and news (src/briefing/compose.ts)
 *   tools        worklog_status from the real Claude Code sessions (the store), in place of the sample tool
 *   job          src/jobs/catalog.ts builds the job handler that calls refresh() on the schedule
 */
import { createMockToolBindings } from '@ai-assistant/agent-core'
import type { Briefing, CalendarEvent, MailThread, ReaderLane, ToolBinding, ToolResult } from '@ai-assistant/shared'
import { buildSnapshot } from '@ai-assistant/shared/fixtures'
import type { DaemonFeature, FeatureDeps, SnapshotFragment } from '../features'
import type { BrainPort } from '../ports/brain'
import { liveNews, type LiveNewsSource } from '../tools/news'
import { composeReaderBriefing, composeRuleBriefing, gatherFacts, situationText, type BriefingFacts, type BriefingSources } from './compose'

export interface BriefingCommsSource {
  mail(): MailThread[] | null
  calendar(): CalendarEvent[] | null
  /**
   * The owner's "Claude reads mail and calendar" switch (CommsService.claudeReads). The situation line rides on every
   * Secretary turn, so it carries calendar and mail facts only while this is true; absent counts as off.
   */
  claudeReads?(): boolean
}

export interface BriefingFeatureOptions {
  /** The switch. Default OFF. */
  enabled?: () => boolean
  /** The accounts (app.ts: () => accounts?.service). Null lists mean "not connected". */
  comms?: () => BriefingCommsSource | undefined
  /** World (app.ts: () => world?.service). Only live news is used, never the samples. */
  world?: () => LiveNewsSource | undefined
  /** The second brain (app.ts: () => features.brain.port): the fixtures today, the live vault after phase 5. */
  brain: () => BrainPort
  /** The tool-less Reader (app.ts: () => liveReader). Only used by a run that may call Claude. */
  reader?: () => ReaderLane | undefined
  /** Money alerts once something counts them. Undefined: no line. */
  moneyAlerts?: () => number | undefined
}

/** How a refresh went, for the job's stats (counts and codes only). */
export interface BriefingRun {
  briefing: Briefing
  facts: BriefingFacts
  /** 'rules', or 'reader' when the Reader rewrote it. */
  origin: 'rules' | 'reader'
  costUsd: number
  /** Set when the Reader was tried and failed (the rule briefing was kept). */
  readerError?: string
}

export interface BriefingFeature extends DaemonFeature {
  readonly id: 'briefing'
  /** Today's briefing, if one was written today. */
  current(): Briefing | undefined
  /** The sources as they are now. */
  sources(): BriefingSources
  /**
   * Write the briefing now. `mayUseClaude` is the job's answer from JobContext.beforeClaude('reader'): without it, or
   * without a Reader that is on, the briefing is rule-based.
   */
  refresh(opts: { mayUseClaude: boolean }): Promise<BriefingRun>
}

const localDay = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

export function createBriefingFeature(deps: FeatureDeps, opts: BriefingFeatureOptions): BriefingFeature {
  const enabled = (): boolean => opts.enabled?.() ?? false
  let held: Briefing | undefined

  const safe = <T>(fn: () => T, fallback: T): T => {
    try {
      return fn()
    } catch {
      return fallback
    }
  }

  const sources = (): BriefingSources => {
    const now = deps.now()
    const c = safe(() => opts.comms?.(), undefined)
    const news = safe(() => liveNews(opts.world?.(), now), undefined)
    const money = safe(() => opts.moneyAlerts?.(), undefined)
    return {
      now,
      events: c ? safe(() => c.calendar(), null) : null,
      mail: c ? safe(() => c.mail(), null) : null,
      ...(news ? { news } : {}),
      sessions: safe(() => deps.store.listSessions(), []),
      brain: opts.brain(),
      ...(money !== undefined ? { moneyAlerts: money } : {}),
    }
  }

  const current = (): Briefing | undefined => (held && held.date === localDay(deps.now()) ? held : undefined)

  // worklog_status over the real sessions: the sample tool's own formatting, fed the store's sessions and projects.
  const worklog: ToolBinding = (() => {
    const base = createMockToolBindings({ now: deps.now }).find((b) => b.spec.name === 'worklog_status')!
    return {
      spec: base.spec,
      handler: async (input: unknown): Promise<ToolResult> => {
        const snap = { ...buildSnapshot(deps.now()), sessions: deps.store.listSessions(), projects: deps.store.listProjects() }
        const live = createMockToolBindings({ now: deps.now, snapshot: snap }).find((b) => b.spec.name === 'worklog_status')!
        return live.handler(input)
      },
    }
  })()

  return {
    id: 'briefing',
    enabled,
    current,
    sources,

    async refresh({ mayUseClaude }) {
      const src = sources()
      const facts = gatherFacts(src)
      const rules = composeRuleBriefing(src, deps.newId('brief'))
      let run: BriefingRun = { briefing: rules, facts, origin: 'rules', costUsd: 0 }
      const reader = mayUseClaude ? opts.reader?.() : undefined
      if (reader && reader.status().state !== 'off') {
        const r = await composeReaderBriefing(reader, src, rules)
        run = r.ok ? { briefing: r.briefing, facts, origin: 'reader', costUsd: r.costUsd } : { ...run, costUsd: r.costUsd, readerError: r.error }
      }
      held = run.briefing
      deps.announceReset()
      return run
    },

    tools: () => [worklog],

    situation() {
      const src = sources()
      // Every Secretary turn carries this line to Claude: no calendar or mail fact unless the owner let Claude read them.
      const c = safe(() => opts.comms?.(), undefined)
      const reads = c ? safe(() => c.claudeReads?.() === true, false) : false
      return situationText(gatherFacts(reads ? src : { ...src, events: null, mail: null }), src.now, src.moneyAlerts)
    },

    snapshotFragment: (): SnapshotFragment => {
      const b = current()
      return b ? { briefing: b } : {}
    },

    isLive: (section) => section === 'briefing' && current() !== undefined,

    start() {},
    async stop() {
      held = undefined
    },
  }
}
