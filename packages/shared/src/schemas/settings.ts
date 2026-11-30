import { z } from 'zod'
import { BrainSettings } from './brain'
import { Id, IsoDateTime, Sensitivity } from './common'
import { MoneyState } from './money'
import { JobsSettings, NotificationsSettings } from './proactive'
import { AvatarSettings } from '../routes/avatar'
import { VoiceSettings } from './voice'
import { NewsTopic } from './world'

/** A place picked from the weather service's place search. Only these coordinates go to the forecast service. */
export const WorldLocation = z.object({
  name: z.string().min(1).max(120),
  /** Region or state, for telling places apart ("Paris, Texas"). */
  admin: z.string().max(120).optional(),
  country: z.string().max(80).optional(),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  /** IANA time zone, for sunrise and sunset in local time. */
  timezone: z.string().max(64).optional(),
})
export type WorldLocation = z.infer<typeof WorldLocation>

/** An RSS or Atom feed the daemon downloads (public URLs only; nothing about you goes with the request). */
export const WorldFeed = z.object({
  url: z
    .string()
    .max(500)
    .refine((u) => {
      try {
        const p = new URL(u)
        return p.protocol === 'https:' || p.protocol === 'http:'
      } catch {
        return false
      }
    }, 'must be an http or https address'),
  topic: NewsTopic,
  /** Shown as the source when the feed has no title of its own. */
  name: z.string().max(60).optional(),
})
export type WorldFeed = z.infer<typeof WorldFeed>

/** The live World screen: off until the user sets a city (weather) or turns news on. */
export const WorldSettings = z.object({
  location: WorldLocation.nullable(),
  newsEnabled: z.boolean(),
  hackerNews: z.boolean(),
  feeds: z.array(WorldFeed).max(20),
  /** Words that rank a story up ("local-first", "Unity"). Matched on this PC; never sent anywhere. */
  interests: z.array(z.string().min(1).max(40)).max(30),
})
export type WorldSettings = z.infer<typeof WorldSettings>

export const Persona = z.object({
  name: z.string(),
  /** Short tagline shown under her name. */
  tagline: z.string(),
  /** 0..100 sliders; they compile into the persona prompt (data, not code). */
  vibe: z.object({
    warmth: z.number().min(0).max(100),
    playfulness: z.number().min(0).max(100),
    directness: z.number().min(0).max(100),
    proactivity: z.number().min(0).max(100),
  }),
  /** Plain-language boundaries she must always respect. */
  boundaries: z.array(z.string()),
  quietHours: z.object({ from: z.string(), to: z.string() }),
  voice: z.object({
    /** zonos: the local ZONOS3 server (phase 4). */
    provider: z.enum(['kokoro', 'elevenlabs', 'zonos', 'off']),
    voiceName: z.string(),
    pushToTalk: z.boolean(),
    /** Listen without holding the key (voice activity detection). Absent: off. */
    handsFree: z.boolean().optional(),
    /** Short spoken fillers ("mm-hm", "let me look") while she thinks. Absent: off. */
    fillers: z.boolean().optional(),
    /** The ZONOS3 voice (one of the local voices, e.g. "Imogen"). */
    zonosVoice: z.string().min(1).max(40).optional(),
  }),
})
export type Persona = z.infer<typeof Persona>

export const ClaudeConnection = z.object({
  /** api-key = terms-safe default; local-login = drives your own logged-in binary (personal use, grey zone). */
  mode: z.enum(['api-key', 'local-login']),
  status: z.enum(['connected', 'degraded', 'disconnected']),
  daemon: z.enum(['online', 'offline']),
  sdkVersion: z.string(),
  lanes: z.array(
    z.object({
      id: z.enum(['secretary', 'reader', 'voice']),
      model: z.string(),
      effort: z.enum(['low', 'medium', 'high']),
      enabled: z.boolean(),
      dailyBudgetUsd: z.number(),
      spentTodayUsd: z.number(),
    }),
  ),
  globalDailyCapUsd: z.number(),
  /** Which backend answers: the zero-token stand-in or real Claude (daemon mode). */
  backend: z.enum(['fake', 'sdk']).optional(),
  /** CLAUDE_BACKEND is set in the environment, so Settings cannot change the backend. */
  backendLocked: z.boolean().optional(),
  /** Whether an API key is available and where it comes from. The key itself never leaves the daemon. */
  apiKey: z
    .object({
      set: z.boolean(),
      source: z.enum(['environment', 'credential-store', 'none']),
      /** Where a key typed into Settings is kept ("Windows Credential Manager ..."), or why it cannot be kept. */
      store: z.string(),
      canStore: z.boolean(),
    })
    .optional(),
  /** The claude program used with the subscription login (display only). */
  claudeExecutable: z.string().optional(),
})
export type ClaudeConnection = z.infer<typeof ClaudeConnection>

/** A claude.ai connector the app knows how to use safely (it has a tool policy), and its state on this account. */
export const ConnectorStatus = z.object({
  key: z.string(),
  displayName: z.string(),
  state: z.enum(['not_found', 'available', 'needs_auth', 'failed', 'enabled']),
  enabled: z.boolean(),
  /** Tool counts from the policy and the last discovery: unknown tools are treated as locked. */
  tools: z.object({ read: z.number().int(), approval: z.number().int(), locked: z.number().int(), unknown: z.number().int() }),
  note: z.string().optional(),
})
export type ConnectorStatus = z.infer<typeof ConnectorStatus>

export const ConnectorsSnapshot = z.object({
  /** Discovery needs the subscription login (it runs through your own claude program). */
  canDiscover: z.boolean(),
  discoveredAt: IsoDateTime.optional(),
  error: z.string().optional(),
  items: z.array(ConnectorStatus),
  /** Other connectors on the account the app has no policy for (names only; they can never be switched on here). */
  others: z.array(z.string()).optional(),
})
export type ConnectorsSnapshot = z.infer<typeof ConnectorsSnapshot>

export const IntegrationStatus = z.object({
  id: Id,
  name: z.string(),
  kind: z.enum(['claude', 'calendar', 'mail', 'contacts', 'news', 'weather', 'finance', 'brain', 'voice']),
  state: z.enum(['connected', 'mock', 'needs_auth', 'off']),
  detail: z.string(),
  /** What leaves the PC through this integration. */
  dataLeaves: z.string(),
})
export type IntegrationStatus = z.infer<typeof IntegrationStatus>

/** Autonomy tiers. T0 read freely .. T4 outward actions. Rules promote action types up the ladder over time. */
export const TrustRule = z.object({
  id: Id,
  action: z.string(),
  description: z.string(),
  tier: z.enum(['T0', 'T1', 'T2', 'T3', 'T4']),
  mode: z.enum(['ask', 'auto']),
  /** Hard limit: can never be promoted to auto. */
  locked: z.boolean(),
  /** Why it is locked, shown next to the lock. */
  lockReason: z.string().optional(),
  approvals: z.number().int(),
  rejections: z.number().int(),
  /** Offered when approvals pile up with zero rejections. */
  promotionSuggested: z.boolean(),
})
export type TrustRule = z.infer<typeof TrustRule>

export const AuditEntry = z.object({
  id: Id,
  at: IsoDateTime,
  actor: z.enum(['you', 'mira', 'agent', 'job']),
  action: z.string(),
  target: z.string(),
  outcome: z.enum(['approved', 'denied', 'auto', 'blocked']),
  /** What was sent to the cloud model, if anything. */
  sentToCloud: z.string().optional(),
  /** Why it was blocked, or any other one-line context. */
  detail: z.string().optional(),
  /** The target names private content (mail, money, intimate memory): blurred in Guest mode. */
  sensitive: z.boolean().optional(),
})
export type AuditEntry = z.infer<typeof AuditEntry>

export const PrivacyFlow = z.object({
  id: Id,
  source: z.string(),
  sensitivity: Sensitivity,
  leavesPc: z.boolean(),
  policy: z.string(),
})
export type PrivacyFlow = z.infer<typeof PrivacyFlow>

/**
 * Settings, Money (phase 3). The Settings, Integrations row int-atlas keeps the existing states: 'connected' while the
 * numbers are live, 'mock' while they are samples, 'off' while Money is off; errors go in its `detail` text (the state enum
 * is not widened). The richer state is here.
 */
export const MoneySettings = z.object({
  enabled: z.boolean(),
  state: MoneyState,
  /** ATLAS_HOME is set and looks like an Atlas install. It can only be set in the environment, never over HTTP. */
  atlasHomeOk: z.boolean(),
  lastError: z.string().max(300).optional(),
})
export type MoneySettings = z.infer<typeof MoneySettings>

export const SettingsSnapshot = z.object({
  persona: Persona,
  claude: ClaudeConnection,
  integrations: z.array(IntegrationStatus),
  trustRules: z.array(TrustRule),
  audit: z.array(AuditEntry),
  privacy: z.array(PrivacyFlow),
  guestMode: z.boolean(),
  webcam: z.object({ enabled: z.boolean(), retention: z.literal('none') }),
  /** Embedded terminals are off until the user turns them on (they can run any command as the user). */
  terminals: z.object({ enabled: z.boolean() }).optional(),
  /** The live World screen's settings (daemon mode only). */
  world: WorldSettings.optional(),
  /** claude.ai connectors she may use in chat (daemon mode only). */
  connectors: ConnectorsSnapshot.optional(),
  /** Sign-in: whether a password is set and the registered passkeys (labels only; never a secret). Daemon mode only. */
  auth: z
    .object({
      passwordSet: z.boolean(),
      passkeys: z.array(z.object({ id: z.string(), label: z.string(), createdAt: IsoDateTime, lastUsedAt: IsoDateTime.optional() })),
      passkeyOrigin: z.string(),
    })
    .optional(),
  /** The second brain on disk (display only). */
  vault: z
    .object({ path: z.string(), commits: z.number().int(), lastCommitAt: IsoDateTime })
    .optional(),
  // --- phases 4 to 6: each feature's own settings, absent until that feature exists (daemon mode) ---
  /** Voice service switch and providers (phase 4). */
  voice: VoiceSettings.optional(),
  /** The room and Athena's 3D body in the web app (Wave 4): the switch, independent of voice. */
  avatar: AvatarSettings.optional(),
  /** The live vault switch and folder (phase 5). */
  brain: BrainSettings.optional(),
  /** Background jobs (phase 6). */
  jobs: JobsSettings.optional(),
  /** Notifications (phase 6). */
  notifications: NotificationsSettings.optional(),
  /** Money from Atlas (phase 3): the switch and the sidecar state. Never a path, a port or a token. */
  money: MoneySettings.optional(),
})
export type SettingsSnapshot = z.infer<typeof SettingsSnapshot>
