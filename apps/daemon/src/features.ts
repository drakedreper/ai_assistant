import type { IncomingMessage } from 'node:http'
import type { Context, Hono } from 'hono'
import type { WebSocket } from 'ws'
import type { LaneOptions } from '@ai-assistant/agent-core'
import type { AgentBackend, BudgetGuard, IntegrationStatus, SettingsSnapshot, Snapshot, ToolBinding, ToolResult } from '@ai-assistant/shared'
import { guardSampleAccountTools } from './accounts/toolGuard'
import type { EventBus } from './bus'
import type { DaemonConfig } from './config'
import { classify } from './http/guards'
import type { IdGen } from './ids'
import type { Logger } from './log'
import type { Security } from './security'
import type { Store } from './store'

/**
 * The feature seam (plan Wave 0). A feature (voice, brain, jobs, and whatever comes later) lives in its own folder and
 * plugs into every lifecycle point of the daemon through this ONE interface, so its builder never edits app.ts, main.ts,
 * snapshot.ts, config.ts or test/helpers.ts:
 *
 *   construction   createXFeature(deps: FeatureDeps, options)   app.ts builds every feature before the lane
 *   HTTP           registerRoutes({ always, whenOn })            routes under /api only, cookie-guarded like every route
 *   WebSocket      sockets()                                     feature-owned upgrade hooks (src/featureSockets.ts)
 *   lane           tools(), situation()                          merged into the Secretary lane's tools and prompt
 *   snapshot       snapshotFragment(), settingsFragment(),       the optional Snapshot and Settings fields it owns
 *                  integrations(), isLive(section)
 *   process        start(), stop()                               called by daemon.start() and daemon.stop()
 *
 * Every feature is OFF by default (`enabled()` false) and an off feature changes nothing anyone can see: its `whenOn`
 * routes answer 404 exactly like a route that does not exist, its sockets are not claimed (the main /ws handler answers
 * 404), its tools are not offered (or fall back to the sample tool they replace), and its snapshot fragments are not read.
 * A feature's own errors stay inside it: the daemon logs them and carries on without that fragment.
 */

/** The Snapshot.mockSections values: the screens that still show sample data. */
export type MockSection = NonNullable<Snapshot['mockSections']>[number]
export const MOCK_SECTIONS: readonly MockSection[] = ['briefing', 'brain', 'life', 'money', 'world']

/**
 * The Snapshot fields a feature may supply (it replaces the sample value). Everything else (chat, tasks, approvals, the
 * sessions, the stage, the settings object itself) stays owned by the core: a fragment key outside this list is ignored.
 */
export const FEATURE_SNAPSHOT_KEYS = ['briefing', 'learned', 'notes', 'proposals', 'memory', 'contacts', 'brain', 'notifications', 'voice', 'finance'] as const
export type FeatureSnapshotKey = (typeof FEATURE_SNAPSHOT_KEYS)[number]
export type SnapshotFragment = Partial<Pick<Snapshot, FeatureSnapshotKey>>

/** The SettingsSnapshot fields a feature may supply. */
export const FEATURE_SETTINGS_KEYS = ['voice', 'brain', 'jobs', 'notifications', 'vault', 'money', 'avatar'] as const
export type FeatureSettingsKey = (typeof FEATURE_SETTINGS_KEYS)[number]
export type SettingsFragment = Partial<Pick<SettingsSnapshot, FeatureSettingsKey>>

/** What every feature receives when app.ts builds it. Lazily bound seams are functions. */
export interface FeatureDeps {
  config: DaemonConfig
  store: Store
  bus: EventBus
  security: Security
  log: Logger
  now: () => Date
  /** Epoch milliseconds. */
  clock: () => number
  newId: IdGen
  /** The daemon's recording budget (spend is persisted). Check it before any Claude call. */
  budget: BudgetGuard
  /** Push a fresh snapshot to every dashboard. */
  announceReset: () => void
  /** Push the Settings snapshot to every dashboard. */
  publishSettings: () => void
  /** The Claude auth mode now (Settings first, then the environment). */
  claudeMode: () => 'api-key' | 'local-login'
  /**
   * The ONE Claude backend main.ts built (the same object the Secretary lane opens its sessions on: the stand-in or real
   * Claude, chosen per session by Settings). A feature that needs its own tool-less session (the phase 6 Reader) opens it
   * here, with tools: [] and no external servers, after checking `budget`. Undefined when the daemon was built without one
   * (most tests): such a feature must then refuse its Claude work, never build a backend of its own.
   */
  backend?: AgentBackend
}

/** A route handler: what Hono hands a feature route. */
export type FeatureHandler = (c: Context) => Response | Promise<Response>

/** The registration verbs a feature gets. Every path must be a cookie-guarded /api route (see assertFeaturePath). */
export interface FeatureRouter {
  get(path: string, handler: FeatureHandler): void
  post(path: string, handler: FeatureHandler): void
  put(path: string, handler: FeatureHandler): void
  patch(path: string, handler: FeatureHandler): void
  delete(path: string, handler: FeatureHandler): void
}

export interface FeatureRoutes {
  /** Routes that answer even while the feature is off. Meant for its Settings route only (so the user can switch it on). */
  always: FeatureRouter
  /** Routes that answer only while the feature is on. While it is off they answer 404 not_found, like no route at all. */
  whenOn: FeatureRouter
}

/** What a feature socket handler learns about the connection (the cookie itself is never handed over). */
export interface FeatureSocketInfo {
  /** The session the browser signed in with (a hash, never the cookie). Undefined for a bearer-token socket. */
  sessionKey: string | undefined
  /** The page is the daemon's own origin (false for the Vite dev server). */
  ownOrigin: boolean
  req: IncomingMessage
}

/**
 * A feature-owned WebSocket door (for example /ws/voice). The daemon checks everything below BEFORE the upgrade completes
 * and the feature only ever sees an authenticated socket (src/featureSockets.ts):
 *   - the path is exactly `path`, under /ws/, with no query string at all;
 *   - the peer is loopback (a private address only in container mode), HTTP/1.1, Host/Origin/Authorization each sent once;
 *   - auth 'session': Host, Origin (required) and the browser session cookie (security.checkUpgrade);
 *     auth { bearer }: Host, Origin absent or allowlisted, and the feature's own token check (the cookie is never read);
 *   - the feature is on. While it is off the path is not claimed at all and the main handler answers 404.
 */
export interface FeatureSocket {
  path: string
  auth: 'session' | { bearer: (authorization: string | undefined) => boolean }
  /** Largest message accepted from the client. Bigger ones close the socket (1009). */
  maxPayload: number
  /** Most connections at once on this path. Default 4. */
  maxClients?: number
  onConnection(ws: WebSocket, info: FeatureSocketInfo): void
}

export interface DaemonFeature {
  /** Stable id: 'voice', 'brain', 'jobs'. Also the label in logs. */
  readonly id: string
  /** Is the feature on right now? Read on every request, socket and snapshot, so a Settings change applies at once. */
  enabled(): boolean
  registerRoutes?(routes: FeatureRoutes): void
  sockets?(): FeatureSocket[]
  /**
   * The feature's Secretary tools, read ONCE when the lane is built. A tool with the name of an existing (sample) tool
   * replaces it while the feature is on and falls back to it while the feature is off; a new tool is offered only when
   * the feature is on at that moment, and refuses if the feature is switched off later (see mergeToolBindings).
   */
  tools?(): ToolBinding[]
  /** One short line for her prompt about what this feature is doing right now ("voice is on"), or undefined. */
  situation?(): string | undefined
  /** Snapshot fields this feature owns. `fx` is the sample snapshot (to fall back to or compose with). Only read while on. */
  snapshotFragment?(fx: Snapshot): SnapshotFragment
  /** Settings fields this feature owns. Read whether the feature is on or off (Settings must show the switch). */
  settingsFragment?(fx: SettingsSnapshot): SettingsFragment
  /** Adjust the Settings, Integrations rows (after the core's own). Only called while on. */
  integrations?(list: IntegrationStatus[]): IntegrationStatus[]
  /** True when this feature makes `section` real (it leaves Snapshot.mockSections). Only asked while on. */
  isLive?(section: MockSection): boolean
  /** Called by daemon.start(), after the server listens. An error is logged; the daemon stays up. */
  start(): void | Promise<void>
  /** Called by daemon.stop(), before the sockets and the database go. Must not throw. */
  stop(): Promise<void>
}

// ---------------------------------------------------------------- routes

/** A feature path must be a cookie-guarded browser route under /api (never an open sign-in route, /hooks, /oauth or /ws). */
export function assertFeaturePath(featureId: string, path: string): void {
  const ok = typeof path === 'string' && path.startsWith('/api/') && !path.startsWith('/api/auth') && classify(path) === 'browser' && !path.includes('..') && !path.includes('*')
  if (!ok) throw new Error(`feature ${featureId}: route ${String(path)} is not allowed (feature routes are cookie-guarded /api routes)`)
}

/** Answer exactly like a route that does not exist (src/routes.ts app.notFound). */
function notFound(c: Context): Response {
  return c.notFound() as Response
}

function router(app: Hono, featureId: string, gate: ((c: Context) => boolean) | undefined, onRegister: (method: string, path: string) => void): FeatureRouter {
  const add = (method: 'get' | 'post' | 'put' | 'patch' | 'delete') => (path: string, handler: FeatureHandler) => {
    assertFeaturePath(featureId, path)
    onRegister(method.toUpperCase(), path)
    app[method](path, async (c) => (gate && !gate(c) ? notFound(c) : handler(c)))
  }
  return { get: add('get'), post: add('post'), put: add('put'), patch: add('patch'), delete: add('delete') }
}

/** Register one feature's routes on the app: `whenOn` ones behind the feature's on/off gate. Returns what was registered. */
export function mountFeatureRoutes(app: Hono, feature: DaemonFeature): Array<{ method: string; path: string; whenOn: boolean }> {
  const out: Array<{ method: string; path: string; whenOn: boolean }> = []
  if (!feature.registerRoutes) return out
  feature.registerRoutes({
    always: router(app, feature.id, undefined, (method, path) => out.push({ method, path, whenOn: false })),
    whenOn: router(app, feature.id, () => feature.enabled(), (method, path) => out.push({ method, path, whenOn: true })),
  })
  return out
}

// ---------------------------------------------------------------- tools

/** A feature tool with its on/off switch; it is a ToolBinding (the lane sees only spec and handler). */
export interface FeatureToolBinding extends ToolBinding {
  readonly feature: string
  enabled(): boolean
}

/** Collect the features' tools (read once, at lane build). Two features offering the same tool name is a bug: it throws. */
export function collectFeatureTools(features: readonly DaemonFeature[]): FeatureToolBinding[] {
  const out: FeatureToolBinding[] = []
  const owner = new Map<string, string>()
  for (const f of features) {
    for (const b of f.tools?.() ?? []) {
      const prev = owner.get(b.spec.name)
      if (prev !== undefined) throw new Error(`tool ${b.spec.name} is offered by both ${prev} and ${f.id}`)
      owner.set(b.spec.name, f.id)
      out.push({ spec: b.spec, handler: b.handler, feature: f.id, enabled: () => f.enabled() })
    }
  }
  return out
}

/** What a feature tool answers when its feature was switched off after the lane was built and nothing replaces it. */
export function featureOffResult(featureId: string): ToolResult {
  return { text: `Not available: ${featureId} is switched off in Settings. Say so plainly.`, isError: true }
}

/**
 * The ONE tool list the lane gets (main.ts). `base` is the sample tools (already behind guardSampleAccountTools) plus the
 * stage tools. A feature tool with a base tool's name takes its place: it answers while its feature is on and hands the
 * call to the base tool while it is off. A feature tool with a new name is added only if its feature is on now, and
 * refuses (featureOffResult) if the feature is switched off later. With no feature on, the result is `base` itself.
 */
export function mergeToolBindings(base: readonly ToolBinding[], featureTools: readonly FeatureToolBinding[]): ToolBinding[] {
  const byName = new Map(featureTools.map((t) => [t.spec.name, t] as const))
  const used = new Set<string>()
  const out: ToolBinding[] = base.map((b) => {
    const f = byName.get(b.spec.name)
    if (!f) return b
    used.add(f.spec.name)
    return { spec: f.spec, handler: (input: unknown) => (f.enabled() ? f.handler(input) : b.handler(input)) }
  })
  for (const f of featureTools) {
    if (used.has(f.spec.name) || !f.enabled()) continue
    out.push({ spec: f.spec, handler: (input: unknown) => (f.enabled() ? f.handler(input) : Promise.resolve(featureOffResult(f.feature))) })
  }
  return out
}

/**
 * The Secretary lane's tools, as main.ts builds them: the sample tools behind guardSampleAccountTools (they step aside
 * while a real mail account is connected), the stage tools, and the features' tools merged in by name. A feature tool that
 * replaces a guarded sample tool falls back to the GUARDED one while its feature is off, so the accountsLive rule holds.
 */
export function composeLaneTools(sample: readonly ToolBinding[], extras: { stageTools: readonly ToolBinding[]; accountsLive: () => boolean; featureTools: readonly FeatureToolBinding[] }): ToolBinding[] {
  return mergeToolBindings([...guardSampleAccountTools([...sample], extras.accountsLive), ...extras.stageTools], extras.featureTools)
}

// ---------------------------------------------------------------- prompt

/** The features' situation lines (only those that are on), one per line, or undefined when none has anything to say. */
export function featureSituation(features: readonly DaemonFeature[], onError?: (featureId: string, err: unknown) => void): string | undefined {
  const lines: string[] = []
  for (const f of features) {
    if (!f.situation) continue
    try {
      if (!f.enabled()) continue
      const s = f.situation()?.replace(/\s+/g, ' ').trim()
      if (s) lines.push(s.slice(0, 300))
    } catch (err) {
      onError?.(f.id, err)
    }
  }
  return lines.length ? lines.join('\n') : undefined
}

/**
 * The Secretary lane's prompt sources (main.ts). The persona digest (her memory) stays in the stable system prompt; the
 * features' situation goes to LaneOptions.situation, which agent-core renders per turn in the dynamic context block and
 * sends only when it changed. So a situation that changes (a new mail count, the next event) never invalidates the stable
 * prompt or its cache, and while every feature is off nothing is added anywhere.
 */
export function secretaryLaneOptions(
  memoryDigest: () => string | undefined,
  situation: (() => string | undefined) | undefined,
  conversation: LaneOptions['conversation'],
): Pick<LaneOptions, 'digest' | 'situation' | 'conversation'> {
  return { digest: memoryDigest, ...(situation ? { situation } : {}), ...(conversation ? { conversation } : {}) }
}
