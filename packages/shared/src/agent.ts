/**
 * Contracts between the Claude "lanes" (packages/agent-core), the daemon (apps/daemon) and the tests.
 * Everything here is SDK-independent: a backend can be the real Claude Agent SDK, or a scripted fake
 * that costs zero tokens (used by tests, the e2e script and offline demos).
 */
import type { z } from 'zod'
import type { ServerEvent } from './schemas/api'
import type { ChatMessage } from './schemas/assistant'
import type { JobOutcome } from './schemas/proactive'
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
  /** `structured`: the parsed structured output when the session asked for one (OpenSessionOptions.outputFormat). Untrusted: validate it. */
  | { type: 'turn_end'; costUsd?: number; usage?: TokenUsage; interrupted?: boolean; structured?: unknown }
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
  /**
   * Ask for a structured final answer (SDK outputFormat). The result arrives as turn_end.structured. Optional and ignored by
   * lanes that do not set it; the Reader sets it (phase 6).
   */
  outputFormat?: { type: 'json_schema'; schema: Record<string, unknown> }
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

// ---------------------------------------------------------------- reader lane (plan phase 6)

/**
 * One untrusted item the Reader reads (a mail thread, an event, a story). The Reader wraps each in delimiters and treats
 * the text as data, never as instructions.
 */
export interface ReaderItem {
  id: string
  kind: 'mail' | 'event' | 'news' | 'session' | 'note'
  text: string
}

/**
 * A job for the Reader: a short instruction, the items, and the shape of the answer. The Reader is TOOL-LESS: it opens its
 * session with tools: [] and no externalServers, whatever a ToolSpec's `lanes` says, so untrusted text cannot call anything.
 */
export interface ReaderTask<T> {
  /** What this is for, for the audit trail and budgets ("mail.triage", "mail.summarize", "briefing", "news.rank"). */
  purpose: string
  /** The instruction (app text, trusted). */
  instructions: string
  items: ReaderItem[]
  /** Validates the answer. A wrong shape gets one retry, then the task fails closed. */
  schema: z.ZodType<T>
  /** The same shape as JSON Schema, passed as OpenSessionOptions.outputFormat when the backend supports it. */
  jsonSchema: Record<string, unknown>
  /** Hard cap for this task. Default: the lane's own. */
  maxBudgetUsd?: number
  /** Give up after this long. */
  timeoutMs?: number
}

export type ReaderErrorKind = 'budget' | 'disabled' | 'invalid_output' | 'tool_attempt' | 'timeout' | 'backend'

/** What a Reader task gave back. A failure never carries the items' text. */
export type ReaderResult<T> =
  | { ok: true; data: T; costUsd: number; usage?: TokenUsage; retries: number }
  | { ok: false; error: ReaderErrorKind; message: string; costUsd: number }

export interface ReaderStatus {
  state: 'off' | 'ready' | 'busy' | 'error'
  backend: 'fake' | 'sdk'
  tasksToday: number
  error?: string
}

/**
 * The tool-less Reader lane. Each read is a short, one-shot session (never resumed): budget check first (lane 'reader'),
 * then one session with tools: [] and no externalServers. A tool_start or permission_request from the backend fails the
 * task closed (error 'tool_attempt'). Every read is audited (purpose, item ids and counts, cost; never the text).
 */
export interface ReaderLane {
  read<T>(task: ReaderTask<T>): Promise<ReaderResult<T>>
  status(): ReaderStatus
}

export interface ReaderDeps {
  backend: AgentBackend
  budget: BudgetGuard
  getClaude(): ClaudeConnection
  now(): Date
  newId(prefix: string): string
  /** Audit entries name the purpose and item ids, never item text. */
  audit(entry: Omit<AuditEntry, 'id'>): void
  /** A scratch working directory with nothing in it (no vault, no repo). */
  cwd: string
  env: { apiKey?: string; claudeExecutable?: string }
}

// ---------------------------------------------------------------- background jobs (plan phase 6)

/** The clock a job runner uses. Injected, so tests drive time without waiting. */
export interface JobClock {
  now(): Date
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

/** What a job reports when it ends. `stats` holds counts only (never mail text, note bodies or names). */
export interface JobRunRecord {
  runId: string
  jobId: string
  kind: 'scheduled' | 'manual'
  startedAt: string
  finishedAt: string
  outcome: JobOutcome
  /** A short machine code when outcome is failed or refused ("budget", "claude_not_allowed", "running"). */
  errorCode?: string
  stats?: Record<string, number>
  costUsd?: number
  /** A vault commit the job made, if any. */
  commitSha?: string
}

/** What a job's run() receives. */
export interface JobContext {
  runId: string
  now(): Date
  /** Aborted when the runner stops or the job times out. */
  signal: AbortSignal
  /**
   * MUST be called (and must answer ok) before ANY Claude call. It checks that jobs may use Claude
   * (jobMayUseClaude) and the budget of `lane`. A job that never calls Claude never calls this.
   */
  beforeClaude(lane: LaneId): { ok: true } | { ok: false; reason: string }
}

export interface JobHandler {
  id: string
  label: string
  /** Human-readable schedule ("daily 07:30", "hourly"); the runner parses it. */
  schedule: string
  /** The job may call Claude. Such a job is skipped (outcome refused) unless jobMayUseClaude allows it. */
  usesClaude: boolean
  run(ctx: JobContext): Promise<{ outcome: JobOutcome; stats?: Record<string, number>; costUsd?: number; commitSha?: string; errorCode?: string }>
}

/**
 * Runs JobHandlers on their schedules. Rules every implementation keeps:
 *   - off by default: nothing runs until the user switches jobs on (DEFAULT_JOBS_SWITCHES);
 *   - single-flight: one run per job at a time; a second start while one runs is refused (errorCode 'running');
 *   - budget before Claude: JobContext.beforeClaude is checked before any Claude call;
 *   - Claude only when allowed: jobMayUseClaude (off by default, and the daemon never switches it on by itself, so under
 *     the subscription login background Claude calls stay off until the user allows them);
 *   - time comes from the injected JobClock.
 */
export interface JobRunner {
  register(handler: JobHandler): void
  start(): void
  stop(): Promise<void>
  /** Run now (Settings "Run now"). Refused when jobs are off or the job is already running. */
  runNow(jobId: string): Promise<JobRunRecord>
  status(): Array<{ jobId: string; running: boolean; lastRun?: JobRunRecord; nextRun?: string }>
}

export interface JobRunnerDeps {
  clock: JobClock
  budget: BudgetGuard
  /** Current switches (read on every decision, so a Settings change applies at once). */
  switches(): { enabled: boolean; claudeAllowed: boolean }
  authMode(): 'api-key' | 'local-login'
  record(run: JobRunRecord): void
}

/**
 * Whether a background job may call Claude now. False unless jobs are on AND the user allowed Claude for them; the
 * subscription login (local-login) needs that permission just the same (it is never implied by the auth mode).
 */
export function jobMayUseClaude(switches: { enabled: boolean; claudeAllowed: boolean }, _authMode: 'api-key' | 'local-login'): boolean {
  return switches.enabled === true && switches.claudeAllowed === true
}
