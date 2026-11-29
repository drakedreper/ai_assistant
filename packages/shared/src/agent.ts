/**
 * Contracts between the Claude "lanes" (packages/agent-core), the daemon (apps/daemon) and the tests.
 * Everything here is SDK-independent: a backend can be the real Claude Agent SDK, or a scripted fake
 * that costs zero tokens (used by tests, the e2e script and offline demos).
 */
import type { ServerEvent } from './schemas/api'
import type { ChatMessage } from './schemas/assistant'
import type { AuditEntry, ClaudeConnection, Persona } from './schemas/settings'
import type { Approval } from './schemas/work'
import type { ToolSpec } from './tools'

type Distribute<T> = T extends unknown ? Omit<T, 'seq' | 'ts'> : never
/** A ServerEvent before the daemon stamps it with seq and ts. Lanes emit drafts; the daemon owns sequencing. */
export type ServerEventDraft = Distribute<ServerEvent>

export type LaneId = 'secretary' | 'reader' | 'voice'

// ---------------------------------------------------------------- backend events

export interface TokenUsage {
  input: number
  output: number
  cacheRead?: number
  cacheCreate?: number
}

/** Why a backend failed. Lets the lane pick a friendly message and decide whether restarting can help. */
export type BackendErrorKind =
  | 'refusal'
  | 'auth'
  | 'billing'
  | 'budget'
  | 'rate_limit'
  | 'overloaded'
  | 'invalid_request'
  | 'process'
  | 'unknown'

/**
 * What a backend reports while a turn runs. The lane turns these into chat parts, avatar events and approvals.
 * Every turn ends with exactly ONE terminal event: `turn_end` or `error` (an `error` carries any cost it incurred).
 */
export type BackendEvent =
  /** The backend's own session id; persist it so the lane can resume after a restart. */
  | { type: 'session'; sessionId: string }
  /** A raw streamed text fragment, tags and all (e.g. "[happy] Good morning"). The lane parses it. */
  | { type: 'text_delta'; text: string }
  | { type: 'tool_start'; toolUseId: string; tool: string; input: unknown }
  | { type: 'tool_end'; toolUseId: string; ok: boolean; summary?: string }
  /** The backend needs a human decision before running a tool (SDK canUseTool). Answer with resolvePermission. */
  | { type: 'permission_request'; requestId: string; tool: string; input: unknown; title?: string; description?: string }
  | { type: 'turn_end'; costUsd?: number; usage?: TokenUsage; interrupted?: boolean }
  | { type: 'error'; message: string; retryable: boolean; kind?: BackendErrorKind; costUsd?: number; usage?: TokenUsage }

export interface UserTurn {
  text: string
  modality: 'text' | 'voice'
  /**
   * App-generated context for THIS turn (today's date, time of day, a digest of earlier chat when the backend
   * session could not be resumed). Backends deliver it before the user's text as a clearly labelled block that is
   * not part of what the user said. Kept out of the system prompt so that prompt stays byte-stable for caching.
   */
  context?: string
  /** Webcam snapshots etc. Only sent when the user explicitly shares one. */
  images?: Array<{ mediaType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif'; dataBase64: string }>
}

export type PermissionDecision = { behavior: 'allow' } | { behavior: 'deny'; message: string }

export interface ToolResult {
  text: string
  isError?: boolean
}

/** A tool the assistant may call, with the code that runs it. The spec carries lane/tier/readOnly metadata. */
export interface ToolBinding {
  spec: ToolSpec
  handler: (input: unknown) => Promise<ToolResult>
}

/**
 * One tool of a remote MCP server (a claude.ai connector) and what the assistant may do with it. Only tools listed in a
 * server's policy can ever run: anything else the server offers is denied and audited by the permission broker.
 */
export interface ExternalToolPolicy {
  /** The tool's name on the remote server ([a-z0-9_]). */
  name: string
  tier: 'T0' | 'T1' | 'T2' | 'T3' | 'T4'
  readOnly: boolean
  /** Never callable and hidden from the model (for example placing a trade). */
  locked?: boolean
  /** Short description for the approval card. */
  description: string
  /** Chip text while it runs and when it is done ("checking your positions", "checked your positions"). */
  label: readonly [running: string, done: string]
  /** The area its approval cards belong to. */
  area: Approval['area']
  /** Its inputs or results are private (money, mail): audit entries are marked sensitive and blurred in Guest mode. */
  sensitive?: boolean
}

/** A claude.ai connector the lane may use, with an explicit allowlist of its tools. Works only with the subscription login. */
export interface ExternalMcpServer {
  /** [a-z][a-z0-9]{1,15}. The SDK names its tools mcp__<key>__<tool>; the app calls them <key>_<tool>. */
  key: string
  displayName: string
  config: { type: 'claudeai-proxy'; url: string; id: string }
  tools: ExternalToolPolicy[]
}

/** The app's name for a connector tool: <key>_<tool> (what chips, audit entries and approval cards show). */
export const externalToolName = (key: string, tool: string): string => `${key}_${tool}`

/** Server keys that belong to the app's own in-process tools and can never name a connector. */
export const RESERVED_SERVER_KEYS: ReadonlySet<string> = new Set(['brain', 'calendar', 'mail', 'contacts', 'finance', 'worklog', 'news', 'stage'])

export const isValidConnectorKey = (key: string): boolean => /^[a-z][a-z0-9]{1,15}$/.test(key) && !RESERVED_SERVER_KEYS.has(key)

export interface OpenSessionOptions {
  lane: LaneId
  /** Persona + digest. Kept stable so the prompt cache holds. */
  systemPrompt: string
  model: string
  effort: 'low' | 'medium' | 'high'
  /** Working directory (an agent directory inside the vault, or a scratch dir). */
  cwd: string
  /** Resume a previous backend session. */
  resumeSessionId?: string
  tools: ToolBinding[]
  /**
   * Names (ToolSpec.name) of the `tools` that run WITHOUT asking (pre-approved). Every other tool in `tools` goes
   * through permission_request/resolvePermission. When omitted, backends pre-approve tier T0 and T1 only.
   */
  autoAllow?: string[]
  /** Hard cap for this session, enforced by the backend when it can. */
  maxBudgetUsd?: number
  authMode: 'api-key' | 'local-login'
  /** Only used when authMode is api-key. Never logged. */
  apiKey?: string
  /** Path to the user's own installed claude binary (local-login), or undefined for the SDK-bundled one. */
  claudeExecutable?: string
  /** claude.ai connectors this session may use (local-login only), each with its tool allowlist. */
  externalServers?: ExternalMcpServer[]
  /** Cap on tool round trips within ONE user message (the SDK counts per message, verified 2026-11-29). */
  maxTurnsPerMessage?: number
}

/** A long-lived streaming conversation. One user turn in, a stream of BackendEvents out. */
export interface AgentSession {
  readonly id: string
  send(turn: UserTurn): void
  /** Stop the current turn (barge-in). The turn ends with turn_end{interrupted:true}. */
  interrupt(): Promise<void>
  resolvePermission(requestId: string, decision: PermissionDecision): void
  /** One iterator for the life of the session; completes when the session closes. */
  readonly events: AsyncIterable<BackendEvent>
  close(): Promise<void>
}

export interface AgentBackend {
  readonly kind: 'fake' | 'sdk'
  open(opts: OpenSessionOptions): Promise<AgentSession>
}

// ---------------------------------------------------------------- budgets

export interface BudgetStatus {
  lane: LaneId
  dailyBudgetUsd: number
  spentTodayUsd: number
}

/** Daemon-level spend control: per-lane daily budgets plus a global cap. Estimates, not a bill. */
export interface BudgetGuard {
  check(lane: LaneId): { ok: true } | { ok: false; reason: string }
  record(lane: LaneId, costUsd: number): void
  status(): { lanes: BudgetStatus[]; globalDailyCapUsd: number; globalSpentTodayUsd: number }
}

// ---------------------------------------------------------------- lane

/** Persistence seam implemented by the daemon (SQLite). The lane never touches a database itself. */
export interface LaneStore {
  loadBackendSessionId(lane: LaneId): string | undefined
  saveBackendSessionId(lane: LaneId, id: string): void
  /** Forget the stored conversation id, so even a lane that resumes starts a new conversation next time. */
  clearBackendSessionId?(lane: LaneId): void
  /** Insert or replace by message id. */
  upsertChat(message: ChatMessage): void
  recentChat(limit: number): ChatMessage[]
  saveApproval(approval: Approval): void
  setApprovalStatus(id: string, status: 'approved' | 'denied'): void
  audit(entry: Omit<AuditEntry, 'id'>): void
}

export interface LaneDeps {
  backend: AgentBackend
  store: LaneStore
  budget: BudgetGuard
  getPersona(): Persona
  getClaude(): ClaudeConnection
  tools: ToolBinding[]
  /** Push a live event to the UI. The daemon stamps seq/ts and fans out. */
  emit(draft: ServerEventDraft): void
  now(): Date
  newId(prefix: string): string
  cwd: string
  /** Read when a session opens, so a key saved in Settings applies to the next session (the object may use getters). */
  env: { apiKey?: string; claudeExecutable?: string }
  /** claude.ai connectors switched on in Settings. Read when a session opens. */
  externalServers?: () => ExternalMcpServer[]
}

export type LaneState = 'starting' | 'ready' | 'busy' | 'error' | 'stopped'

export interface LaneStatus {
  state: LaneState
  backend: 'fake' | 'sdk'
  error?: string
  backendSessionId?: string
}

/**
 * The Secretary lane: one long-lived streaming session with the persona, the brain/calendar/mail/finance/worklog
 * tools, tool permissions routed to approval cards, emotion tags parsed into avatar events, and budget checks.
 */
export interface SecretaryLane {
  start(): Promise<void>
  /** Resolves when the turn has been accepted; the reply streams through deps.emit. */
  send(turn: UserTurn): Promise<void>
  interrupt(): Promise<void>
  /** True when the approval belonged to this lane (so the daemon knows it was handled). */
  decideApproval(id: string, decision: 'approved' | 'denied'): boolean
  status(): LaneStatus
  /**
   * Start the next conversation from the stored memory and a short seed of recent chat, not from the old thread: the live
   * Claude session ends (after the turn in flight, if any) and the stored conversation id is forgotten. Used when she is
   * made to forget something, so the old thread, which holds what she wrote down, is no longer re-read. Without options the
   * first new conversation gets no recent-chat seed; `keepSeed` (settings changes: connectors, backend) keeps it.
   */
  startFresh(opts?: { keepSeed?: boolean }): Promise<void>
  stop(): Promise<void>
}
