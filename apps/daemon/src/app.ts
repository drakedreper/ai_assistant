import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { createAdaptorServer } from '@hono/node-server'
import { Hono } from 'hono'
import type { AgentBackend, BudgetGuard, ChatMessage, LaneDeps, LaneId, SecretaryLane, ToolBinding } from '@ai-assistant/shared'
import { EventBus } from './bus'
import { Commands } from './commands'
import type { DaemonConfig } from './config'
import type { DaemonContext } from './context'
import { resetDemoDb, seedDemo } from './demo'
import { HookProjection, DEFAULT_PROJECTION_CONFIG } from './hooks/projection'
import { createProjectResolver, type ProjectResolver } from './hooks/projects'
import { HookService, type Scheduler } from './hooks/service'
import { guards, securityHeaders } from './http/guards'
import { createIdGen, type IdGen } from './ids'
import { createLogger, createRotatingFileSink, type Logger } from './log'
import { requestLog } from './http/requestLog'
import { hideTerminals, registerRoutes } from './routes'
import { createSecurity, ensurePrivateDir, ensurePrivateFile, hardenDbFiles, type Security } from './security'
import { LANE_DEFAULTS, SnapshotBuilder } from './snapshot'
import { createStageFeature, type StageFeature, type StageOverrides } from './stage/feature'
import { createStaticHandler } from './static'
import { createServiceWorkerHandler, SW_PATH } from './pwa/serviceWorker'
import { createTerminalFeature, type TerminalFeature, type TerminalOverrides } from './terminal/mount'
import { createBackupService, createLaneStore, createRecordingBudget, hydrateBudget, openStore, type BackupService, type Store } from './store'
import { attachWebSocket, type WsHub } from './ws'
import type { FetchLike } from './world/fetch'
import { probeClaudeConnectors, type DiscoveredConnector } from '@ai-assistant/agent-core'
import { ClaudeSettings } from './claude/settings'
import { registerClaudeRoutes } from './claude/routes'
import { registerAuthRoutes } from './auth/routes'
import { createConnectorsFeature, type ConnectorsFeature } from './connectors/feature'
import { createDaemonSecretStore, type SecretStore } from './secrets/store'
import { createWorldFeature, type WorldFeature } from './world/feature'
import { createAccountsFeature, type AccountsFeature } from './accounts/feature'
import type { HttpFetch } from './accounts/http'
import { collectFeatureTools, featureSituation, mountFeatureRoutes, type DaemonFeature, type FeatureDeps, type FeatureToolBinding } from './features'
import { createFeatureUpgrades, type FeatureUpgrades } from './featureSockets'
import { createAvatarFeature, type AvatarFeature, type AvatarFeatureOptions } from './avatar/feature'
import { createVoiceFeature, type VoiceFeature, type VoiceFeatureOptions } from './voice/feature'
import { createBrainFeature, type BrainFeature, type BrainFeatureOptions } from './brain/feature'
import { createJobsFeature, type JobsFeature, type JobsFeatureOptions } from './jobs/feature'
import { registerJobCatalog } from './jobs/catalog'
import { createBriefingFeature, type BriefingFeature, type BriefingFeatureOptions } from './briefing/feature'
import { createMoneyFeature, type MoneyFeature, type MoneyFeatureOptions } from './money/feature'
import { createDaemonReader, createLiveToolsFeature, type LiveToolsFeature } from './tools/live'

/** What a lane needs from the daemon: LaneDeps minus the parts the composition root chooses (backend, tools). */
export type LaneContext = Omit<LaneDeps, 'backend' | 'tools'>

/** Extra things the lane factory may use that are not part of LaneDeps: the stage tools (STAGE_TOOL_SURFACE) to merge into the lane's tools. */
export interface LaneExtras {
  stageTools: ToolBinding[]
  /**
   * What she remembers about the two of them, for the persona prompt (`LaneOptions.digest`). CLOUD audience: private and
   * sensitive memories are left out (docs/PRIVACY.md). Undefined while the stage backend is off or nothing is remembered.
   */
  memoryDigest: () => string | undefined
  /** True while a real Gmail or Outlook.com account is connected: the sample mail, calendar and contacts tools must step aside (`guardSampleAccountTools`). */
  accountsLive: () => boolean
  /**
   * The features' tools (src/features.ts), read once when the lane is built. main.ts merges ONE list with
   * mergeToolBindings(base, featureTools): a feature tool replaces the sample tool of the same name while its feature is on.
   * Empty while every feature is off.
   */
  featureTools: FeatureToolBinding[]
  /** What the features that are on are doing right now, for her prompt (one line each), or undefined. */
  situation?: () => string | undefined
  /**
   * The Claude backend main.ts built ONCE (CreateDaemonOptions.backend), when it passed one: the lane opens its sessions on
   * it, and the features get the same object through FeatureDeps.backend (the phase 6 Reader's own tool-less session).
   */
  backend?: AgentBackend
}

/** The features (src/features.ts), each OFF by default. Replace a factory in tests to exercise the seams. */
export interface FeatureFactories {
  voice?: (deps: FeatureDeps, opts: VoiceFeatureOptions) => VoiceFeature
  avatar?: (deps: FeatureDeps, opts: AvatarFeatureOptions) => AvatarFeature
  brain?: (deps: FeatureDeps, opts: BrainFeatureOptions) => BrainFeature
  jobs?: (deps: FeatureDeps, opts: JobsFeatureOptions) => JobsFeature
  money?: (deps: FeatureDeps, opts: MoneyFeatureOptions) => MoneyFeature
}

export interface DaemonFeatures {
  readonly voice: VoiceFeature
  /** The room and Athena's 3D body in the web app, and the content routes (Wave 4, off by default, independent of voice). */
  readonly avatar: AvatarFeature
  readonly brain: BrainFeature
  readonly jobs: JobsFeature
  /** Money from Atlas (plan phase 3, off by default; a Wave 0b no-op). */
  readonly money: MoneyFeature
  /**
   * Live mail, calendar, contacts and news tools plus the tool-less Reader (plan phase 6). Off until the owner switches
   * on "Claude reads mail and calendar" (CommsSettingsPatch.claudeReads); while off the guarded sample tools answer.
   */
  readonly liveTools: LiveToolsFeature
  /**
   * The morning briefing, the situation block and the live worklog_status (plan phase 6). On only while the jobs master
   * switch is on; its job (briefing.morning) lives in the jobs registry.
   */
  readonly briefing: BriefingFeature
  /** Every feature, in lifecycle order. */
  readonly all: readonly DaemonFeature[]
  /** The feature WebSocket doors (claimed only while their feature is on). */
  readonly upgrades: FeatureUpgrades
}

export interface CreateDaemonOptions {
  config: DaemonConfig
  /** The lane, or a factory that receives the daemon-owned seams (emit, SQLite LaneStore, budget) and the stage tools to merge in. */
  lane: SecretaryLane | ((ctx: LaneContext, extras: LaneExtras) => SecretaryLane)
  /** The underlying BudgetGuard (agent-core's createBudgetGuard). The daemon wraps it to persist spend. */
  budget: BudgetGuard
  /** Inject an already-open store (tests). The daemon only closes stores it opened itself. */
  store?: Store
  log?: Logger
  /** Epoch milliseconds. Injected in tests. */
  clock?: () => number
  /** Timers for the staleness sweep. Injected in tests. */
  scheduler?: Scheduler
  resolver?: ProjectResolver
  newId?: IdGen
  /** Hook staleness thresholds etc. Defaults come from the config. */
  projection?: Partial<typeof DEFAULT_PROJECTION_CONFIG>
  /** Embedded terminals: replace the PTY factory, tree killer, platform or file system (tests). */
  terminals?: TerminalOverrides
  /** The stage backend: replace the TTS, the face provider, the timers, the RNG or the brain notes (tests, real engines later). */
  stage?: StageOverrides
  /** Live weather and news: replace the outbound fetch (tests never touch the network) or the refresh interval. */
  world?: { fetch?: FetchLike; intervalMs?: number }
  /** Google and Microsoft accounts: replace the outbound fetch (tests never touch the network) or the sync intervals. */
  accounts?: { fetch?: HttpFetch; mailIntervalMs?: number; calendarIntervalMs?: number }
  /** Where Settings keeps the API key. Default: the OS credential store. Tests pass a memory store (never the real one). */
  secrets?: SecretStore
  /** Lists the account's claude.ai connectors. Default: agent-core probeClaudeConnectors with the user's claude program. */
  connectorsProbe?: () => Promise<DiscoveredConnector[]>
  /** Voice (plan phase 4, off by default): fake model servers' addresses, the STT provider (tests). */
  voice?: VoiceFeatureOptions
  /** The room and Athena's 3D body (Wave 4, off by default): the content folder (tests). */
  avatar?: AvatarFeatureOptions
  /** The live vault (plan phase 5, off by default): a temporary vault folder, the brain port (tests). */
  brain?: BrainFeatureOptions
  /** Background jobs (plan phase 6, off by default): a fake clock, the registry (tests). */
  jobs?: JobsFeatureOptions
  /** Money from Atlas (plan phase 3, off by default): a fake spawner, a fake Atlas address (tests). */
  money?: MoneyFeatureOptions
  /** The morning briefing (plan phase 6, on with the jobs switch): replace its sources (tests). */
  briefing?: Partial<BriefingFeatureOptions>
  /** Replace a feature's factory (tests of the seams). */
  featureFactories?: FeatureFactories
  /**
   * The ONE Claude backend (main.ts: createSwitchableBackend over the stand-in and the SDK, built once). Handed to the lane
   * factory (LaneExtras.backend) and to every feature (FeatureDeps.backend). Absent (tests): the lane brings its own and
   * features get none.
   */
  backend?: AgentBackend
}

export interface StartInfo {
  port: number
  url: string
  /** One-time sign-in link (printed once at startup). Its #fragment carries the terminal proof: never send it anywhere. */
  exchangeUrl: string
  code: string
}

export interface Daemon {
  readonly app: Hono
  readonly ctx: DaemonContext
  readonly bus: EventBus
  readonly store: Store
  readonly security: Security
  readonly lane: SecretaryLane
  readonly commands: Commands
  /** The embedded terminals (off until the user switches them on in Settings). */
  readonly terminals: TerminalFeature
  /** The live 3D assistant backend: characters, wardrobe, scene, mood, behaviour and the stage socket (on by default). */
  readonly stage: StageFeature
  /** Live weather and news for the World screen (off until the user turns them on in Settings). */
  readonly world: WorldFeature
  /** claude.ai connectors she may use in chat (off until switched on). */
  readonly connectors: ConnectorsFeature
  /** The backend choice and the API key. */
  readonly claude: ClaudeSettings
  /** Google and Microsoft accounts: mail, calendars, the Communication tab. */
  readonly accounts: AccountsFeature
  /** Voice, the live vault and background jobs (src/features.ts), each off by default. */
  readonly features: DaemonFeatures
  /** The daily backup service, present only with BACKUPS=daily (and never for the demo database). */
  readonly backups: BackupService | undefined
  /** Listen on 127.0.0.1 (config.port, 0 for an ephemeral port), attach the WebSocket hub, start the lane. */
  start(): Promise<StartInfo>
  /** Graceful shutdown: interrupt and stop the lane, stop timers, close sockets, drain hooks, close the DB. */
  stop(): Promise<void>
  address(): AddressInfo | undefined
}

const GREETING_ID = 'c-greeting'

/**
 * The composition root. Builds the store, bus, security, hook projection, snapshot builder and routes around an
 * injected Secretary lane, so the whole daemon can be exercised with a fake lane and zero tokens.
 */
export function createDaemon(opts: CreateDaemonOptions): Daemon {
  const { config } = opts
  const clock = opts.clock ?? Date.now
  const now = () => new Date(clock())
  const newId = opts.newId ?? createIdGen(clock)

  const ownsStore = !opts.store
  if (!opts.store && config.demo) resetDemoDb(config.dbFile)
  // The data folder is private (POSIX: 0700) and the database files 0600: chat text, tasks and the audit log live there.
  // The empty database file is created first with the right mode, so SQLite gives its -wal and -shm files the same one.
  if (!opts.store && config.dbFile !== ':memory:') {
    ensurePrivateDir(config.dataDir)
    ensurePrivateFile(config.dbFile)
  }
  const store = opts.store ?? openStore({ file: config.dbFile })
  if (!opts.store) hardenDbFiles(config.dbFile)
  // Nothing is mid-turn when a daemon starts, so a pending approval that holds private text (what she wanted to remember) belongs
  // to a turn that died with the previous process. It can never be answered: close it and drop the sentence. (The boot-time loop
  // further down closes every other pending lane approval, but only flips its status, and only looks at the newest 500.)
  store.closeOrphanedPrivateApprovals(new Date(clock()).toISOString())

  const security = createSecurity({
    dataDir: config.dataDir,
    port: config.port,
    devOrigins: config.allowedDevOrigins,
    exchangeCodeTtlMs: config.exchangeCodeTtlMs,
    sessionTtlMs: config.sessionTtlMs,
    now: clock,
  })
  // Exact secrets the daemon holds; every log line and stored summary is masked against them: the hook and stage tokens,
  // the pending sign-in code, the session tokens issued by this run and the API key. main.ts does NOT inject its own
  // logger any more (the one it used knew only the API key): this is the logger of the daemon.
  // A daemon whose DATA_DIR is not the default data folder files its entries under its own service name (never the real one).
  const secrets = opts.secrets ?? createDaemonSecretStore({ dataDir: config.dataDir, containerMode: config.containerMode })
  const claude = new ClaudeSettings({ config, store, secrets, now })
  // `accounts` is created further down; until then it has no tokens to mask.
  let accounts: AccountsFeature | undefined
  // The money feature is built with the other features further down; World asks it for markets lazily (phase 3 seam).
  // Declared here, before `literals`, which reads it on every log line (also the first one, before the features exist).
  let money: MoneyFeature | undefined
  const literals = () => {
    const key = claude.apiKey()
    // Plus every Google and Microsoft token and the Google client secret this run has handled, and the Atlas launch token
    // and session cookie of the money sidecar (src/money).
    return [...security.secretLiterals(), ...(key ? [key] : []), ...(accounts?.oauth.secretLiterals() ?? []), ...(money?.secretLiterals() ?? [])]
  }
  // LOG_FILE=1 adds DATA_DIR/logs/mira.log (rotated, the SAME redacted line as stderr, so the literals cover it too).
  const log =
    opts.log ??
    createLogger({
      level: config.logLevel,
      literals,
      format: config.logFormat,
      ...(config.logFile ? { fileSink: createRotatingFileSink({ dir: join(config.dataDir, 'logs') }).write } : {}),
    })
  // One line naming where secrets are kept (the service name; never a secret).
  if (!opts.secrets) log.info('secret store', { store: secrets.describe() })

  const bus = new EventBus({ bufferSize: config.busBufferSize, now })

  const protectedIds = config.demo ? seedDemo(store, now()) : undefined

  // Spend: replay today's persisted usage into the guard, then wrap it so new spend is persisted.
  hydrateBudget(opts.budget, store, now())
  const budget = createRecordingBudget(opts.budget, store, {
    now,
    laneModels: Object.fromEntries((Object.keys(LANE_DEFAULTS) as LaneId[]).map((id) => [id, LANE_DEFAULTS[id].model])) as Record<LaneId, string>,
  })

  let lane: SecretaryLane | undefined
  let commands: Commands | undefined
  let wsHub: WsHub | undefined
  let server: Server | undefined
  let terminals: TerminalFeature | undefined
  let stage: StageFeature | undefined
  let world: WorldFeature | undefined
  let connectors: ConnectorsFeature | undefined
  let unsubscribeRevoked: (() => void) | undefined
  let exitHook: (() => void) | undefined
  // ---------------------------------------------------------------- features: the list (filled in below, before the lane)
  let featureList: readonly DaemonFeature[] = []
  const featureError = (featureId: string, where: string, err: unknown): void =>
    log.warn('feature callback failed', { feature: featureId, where, error: err instanceof Error ? err.message.slice(0, 200) : 'unknown' })

  const snapshots = new SnapshotBuilder({ config, store, bus, budget, lane: () => lane, now, terminals: () => terminals, stage: () => stage, world: () => world?.service, claude, connectors: () => connectors, features: () => featureList, onFeatureError: featureError, claudeReads: () => accounts?.service.claudeReads() ?? false, comms: () => (accounts ? { mail: () => accounts!.service.mail(), calendar: () => accounts!.service.calendar(), snapshot: () => accounts!.service.snapshot((p) => accounts!.oauth.redirectUri(p)) } : undefined), auth: () => ({ passwordSet: Boolean(security.passwordHash()), passkeys: security.passkeys().map((k) => ({ id: k.id, label: k.label, createdAt: new Date(k.createdAt).toISOString(), ...(k.lastUsedAt ? { lastUsedAt: new Date(k.lastUsedAt).toISOString() } : {}) })), passkeyOrigin: `http://localhost:${security.getPort()}` }) })

  const announceReset = (): void => {
    bus.publishLazy((seq) => ({ type: 'snapshot.reset', snapshot: { ...snapshots.build(), seq } }))
  }

  world = createWorldFeature({
    store,
    log,
    now,
    newId,
    announceReset,
    ...(opts.world?.fetch ? { fetch: opts.world.fetch } : {}),
    ...(opts.world?.intervalMs !== undefined ? { intervalMs: opts.world.intervalMs } : {}),
    // Phase 3 seam: the user's Atlas holdings as World markets while Money is on (symbol, price, change only).
    marketsSource: () => {
      const m = money
      if (!m) return undefined
      try {
        return m.enabled() ? m.marketsFeed() : undefined
      } catch (err) {
        featureError(m.id, 'marketsFeed', err)
        return undefined
      }
    },
  })

  const projection = new HookProjection({
    store,
    publish: (d) => void bus.publish(d),
    announceProjectsChanged: announceReset,
    resolver: opts.resolver ?? createProjectResolver(),
    clock,
    newId,
    config: {
      ...DEFAULT_PROJECTION_CONFIG,
      staleRunningMs: config.staleRunningMs,
      staleIdleMs: config.staleIdleMs,
      retentionMs: config.retentionDays * 24 * 3_600_000,
      ...opts.projection,
    },
    literals,
    log,
    ...(protectedIds ? { protectedIds } : {}),
  })

  const hooks = new HookService({
    store,
    projection,
    clock,
    log,
    literals,
    sweepIntervalMs: config.sweepIntervalMs,
    ...(opts.scheduler ? { scheduler: opts.scheduler } : {}),
  })

  // The lane reports its backend session id; hook events of that session are then dropped, and a session that was
  // projected a moment too early (SessionStart can beat the lane's own report) is removed again.
  const onOwnedSession = (sessionId: string): void => {
    if (projection.dropSession(sessionId)) announceReset()
  }

  accounts = createAccountsFeature({
    store,
    log,
    now,
    newId,
    security,
    secrets,
    announceReset,
    publishSettings: () => commands?.publishSettings(),
    // No seed: her recent replies may quote mail gists, which must not reach the next conversation (like Forget).
    renewConversation: () => void lane?.startFresh().catch(() => undefined),
    ...(opts.accounts?.fetch ? { fetch: opts.accounts.fetch } : {}),
    ...(opts.accounts?.mailIntervalMs !== undefined ? { mailIntervalMs: opts.accounts.mailIntervalMs } : {}),
    ...(opts.accounts?.calendarIntervalMs !== undefined ? { calendarIntervalMs: opts.accounts.calendarIntervalMs } : {}),
  })
  const theAccounts = accounts

  connectors = createConnectorsFeature({
    store,
    log,
    now,
    newId,
    probe: opts.connectorsProbe ?? (() => probeClaudeConnectors({ ...(config.claudeExecutable ? { claudeExecutable: config.claudeExecutable } : {}), cwd: join(config.dataDir, 'agent') })),
    subscription: () => snapshots.claudeMode() === 'local-login',
    renewConversation: () => void lane?.startFresh({ keepSeed: true }).catch(() => undefined),
    publishSettings: () => commands?.publishSettings(),
  })
  const theConnectors = connectors

  // ---------------------------------------------------------------- features: construction (voice, brain, jobs)
  // Each lives in its own folder and is OFF by default; while off it changes nothing anyone can see (src/features.ts).
  // They are built before the lane, because their tools are merged into the lane's tools.
  const featureDeps: FeatureDeps = {
    config,
    store,
    bus,
    security,
    log,
    now,
    clock,
    newId,
    budget,
    announceReset,
    publishSettings: () => commands?.publishSettings(),
    claudeMode: () => snapshots.claudeMode(),
    ...(opts.backend ? { backend: opts.backend } : {}),
  }
  const factories = opts.featureFactories ?? {}
  // Phase 6: ONE switch (Communication settings, claudeReads, default off) turns on both the live tools and the Reader.
  // While it is off the Reader lane is disabled (snapshots.claude()), so no Claude call ever carries mail or calendar text.
  const claudeReads = (): boolean => theAccounts.service.claudeReads()
  const liveReader = createDaemonReader(featureDeps, {
    getClaude: () => snapshots.claude(),
    cwd: join(config.dataDir, 'reader'),
    env: {
      get apiKey() {
        return claude.apiKey()
      },
      ...(config.claudeExecutable ? { claudeExecutable: config.claudeExecutable } : {}),
    },
  })
  const features: Omit<DaemonFeatures, 'upgrades' | 'all'> = {
    voice: (factories.voice ?? createVoiceFeature)(featureDeps, opts.voice ?? {}),
    avatar: (factories.avatar ?? createAvatarFeature)(featureDeps, opts.avatar ?? {}),
    brain: (factories.brain ?? createBrainFeature)(featureDeps, opts.brain ?? {}),
    jobs: (factories.jobs ?? createJobsFeature)(featureDeps, opts.jobs ?? {}),
    money: (factories.money ?? createMoneyFeature)(featureDeps, opts.money ?? {}),
    liveTools: createLiveToolsFeature(featureDeps, { comms: () => theAccounts.service, world: () => world?.service, reader: () => liveReader, enabled: claudeReads }),
    // Briefing (phase 6): on while the jobs switch is on. The Reader rewrites the rule briefing only when Claude may read.
    briefing: createBriefingFeature(featureDeps, {
      enabled: () => features.jobs.jobsEnabled(),
      comms: () => theAccounts.service,
      world: () => world?.service,
      brain: () => features.brain.port,
      reader: () => liveReader,
      ...(opts.briefing ?? {}),
    }),
  }
  money = features.money
  registerJobCatalog(features.jobs.registry, { briefing: { feature: features.briefing, notifications: () => features.jobs.notifications } })
  featureList = [features.voice, features.avatar, features.brain, features.jobs, features.briefing, features.money, features.liveTools]
  // Their WebSocket doors: validated now, attached when the server listens, claimed only while their feature is on.
  const featureUpgrades = createFeatureUpgrades({ security, log, features: featureList, containerMode: config.containerMode, heartbeatMs: config.wsHeartbeatMs })

  const laneStore = createLaneStore(store, { now, newId, onOwnedSession })
  const laneCtx: LaneContext = {
    store: laneStore,
    budget,
    getPersona: () => snapshots.persona(),
    getClaude: () => snapshots.claude(),
    emit(draft) {
      bus.publish(draft)
      // Spend changes when a turn ends: refresh the Settings chip.
      if (draft.type === 'chat.done') queueMicrotask(() => commands?.publishSettings())
    },
    now,
    newId,
    cwd: join(config.dataDir, 'agent'),
    // A getter: a key saved in Settings applies to the next session without a restart.
    env: {
      get apiKey() {
        return claude.apiKey()
      },
      ...(config.claudeExecutable ? { claudeExecutable: config.claudeExecutable } : {}),
    },
    externalServers: () => theConnectors.externalServers(),
  }
  // The stage backend exists before the lane: its tools are merged into the lane's tools by the lane factory, and it
  // listens to the same bus the lane publishes on (chat, avatar, approvals).
  stage = createStageFeature({
    config,
    store,
    bus,
    security,
    log,
    now,
    clock,
    newId,
    persona: () => snapshots.persona(),
    containerMode: config.containerMode,
    // Forgetting something she remembered also ends the old Claude conversation (it holds what she wrote down).
    onMemoryForgotten: () => void lane?.startFresh().catch(() => undefined),
    // features: the knowledge graph draws the brain port's notes (the sample notes until the live vault lands, the same
    // mapping the stage used before). An explicit `stage.notes` override (tests) still wins.
    overrides: { notes: () => features.brain.port.graphNotes(), ...(opts.stage ?? {}) },
  })
  // Voice (phase 4): the hub's web voice slot and ZONOS3 as the per-sentence TTS source. While voice is off the hub keeps
  // its own provider and the /ws/voice door stays shut, so this changes nothing anyone can see.
  features.voice.attachStage?.(stage.hub)
  const theLane: SecretaryLane = typeof opts.lane === 'function' ? opts.lane(laneCtx, {
          stageTools: stage.toolBindings(),
          memoryDigest: () => stage?.hub.memoryDigest(),
          accountsLive: () => (accounts?.service.connectedProviders().length ?? 0) > 0,
          // ------------------------------------------------ features: tools and situation
          featureTools: collectFeatureTools(featureList),
          situation: () => featureSituation(featureList, (id, err) => featureError(id, 'situation', err)),
          ...(opts.backend ? { backend: opts.backend } : {}),
        }) : opts.lane
  lane = theLane

  const ctx: DaemonContext = {
    config,
    store,
    bus,
    security,
    log,
    now,
    clock,
    newId,
    lane: theLane,
    budget,
    projection,
    hooks,
    snapshots,
    ws: () => wsHub,
    startedAt: clock(),
    announceReset,
  }
  commands = new Commands(ctx)
  commands.onInterrupt = () => void stage?.hub.bargeIn()
  // Brain (phase 5): proposal decisions go to the live vault while it is open, the fixture proposals otherwise.
  commands.brainProposals = () => features.brain.proposalDecider()
  // Voice (phase 4): a transcript becomes a chat message with modality 'voice', stored like typed text. Voice is off by default.
  features.voice.attachChat?.((text) => commands!.sendChat({ text, modality: 'voice' }))
  terminals = createTerminalFeature({
    config,
    store,
    security,
    bus,
    log,
    now,
    clock,
    newId,
    settings: () => snapshots.settings(),
    announceReset,
    ...(opts.terminals ? { overrides: opts.terminals } : {}),
  })

  // ---------------------------------------------------------------- boot-time state
  // A pending approval from a previous run belongs to a Claude turn that no longer exists: close it.
  for (const a of store.listApprovals(500)) {
    if (a.status === 'pending' && store.getApproval(a.id)?.origin === 'lane') store.setApprovalStatus(a.id, 'denied', now().toISOString())
  }
  if (store.countChat() === 0) {
    const persona = snapshots.persona()
    const greeting: ChatMessage = {
      id: GREETING_ID,
      role: 'assistant',
      createdAt: now().toISOString(),
      modality: 'text',
      parts: [
        {
          type: 'text',
          emotion: 'happy',
          text:
            claude.backend() === 'fake'
              ? `Hi, I'm ${persona.name}. I'm running on the zero-token stand-in right now, so my replies are scripted. Everything else you see here is wired up for real.`
              : `Hi, I'm ${persona.name}. I'm up and running on your PC. What shall we work on?`,
        },
      ],
    }
    store.upsertChat(greeting)
  }

  // ---------------------------------------------------------------- HTTP
  const app = new Hono()
  // First, before the guards, so a refused request is logged too: id, method, route template, status, ms (nothing else).
  app.use('*', requestLog(log))
  app.use('*', securityHeaders())
  app.use('*', guards(security, log))
  registerRoutes(app, ctx, commands)
  registerAuthRoutes(app, { security, store, log, now: clock, newId, port: () => security.getPort(), publishSettings: () => commands?.publishSettings() })
  terminals.registerRoutes(app)
  stage.registerRoutes(app)
  world.registerRoutes(app)
  theConnectors.registerRoutes(app)
  theAccounts.registerRoutes(app)
  registerClaudeRoutes(app, {
    claude,
    store,
    now,
    newId,
    apiKeyMode: () => snapshots.claudeMode() === 'api-key',
    renewConversation: () => void theLane.startFresh({ keepSeed: true }).catch(() => undefined),
    publishSettings: () => commands?.publishSettings(),
  })
  // ---------------------------------------------------------------- features: routes
  // Cookie-guarded /api routes only; a feature's `whenOn` routes answer 404 (as if absent) while it is off.
  for (const f of featureList) mountFeatureRoutes(app, f)
  // The installable app (PWA): its service worker, generated per build. Registered before the catch-all static route.
  app.get(SW_PATH, createServiceWorkerHandler({ root: config.webDist }))
  const serveStatic = createStaticHandler({ root: config.webDist, security })
  app.get('*', serveStatic)

  let stopped = false
  // BACKUPS=daily (off by default; never for the demo or a store handed in): a scrubbed copy once a UTC day.
  const backups: BackupService | undefined =
    config.backups === 'daily' && !config.demo && ownsStore
      ? createBackupService({ backup: (file) => store.backup(file), dir: join(config.dataDir, 'backups'), dbFile: config.dbFile, now, log })
      : undefined

  const daemon: Daemon = {
    app,
    ctx,
    bus,
    store,
    security,
    lane: theLane,
    commands,
    terminals,
    stage,
    world,
    connectors: theConnectors,
    claude,
    accounts: theAccounts,
    features: { ...features, all: featureList, upgrades: featureUpgrades },
    backups,

    address: () => (server?.address() as AddressInfo | null) ?? undefined,

    async start() {
      if (server) throw new Error('daemon already started')
      ensurePrivateDir(join(config.dataDir, 'agent'))

      const s = createAdaptorServer({ fetch: app.fetch, overrideGlobalObjects: false }) as Server
      // Loopback only, but still: do not let a stalled local client hold a connection open for minutes.
      s.headersTimeout = 15_000
      s.requestTimeout = 60_000
      s.maxHeadersCount = 100
      await new Promise<void>((resolve, reject) => {
        s.once('error', (err: NodeJS.ErrnoException) => {
          reject(err.code === 'EADDRINUSE' ? new Error(`Port ${config.port} is already in use. Is another daemon running? Set DAEMON_PORT to use a different one.`) : err)
        })
        s.listen(config.port, config.host, () => resolve())
      })
      server = s
      const port = (s.address() as AddressInfo).port
      security.setPort(port)

      wsHub = attachWebSocket({
        server: s,
        bus,
        security,
        hello: () => ({ backend: claude.backend(), version: config.version }),
        options: { maxClients: config.wsMaxClients, heartbeatMs: config.wsHeartbeatMs, maxBufferedBytes: config.wsMaxBufferedBytes },
        log,
        // A dev-origin page (Vite) may read the feed but not the details of the embedded terminals.
        transform: (event, ownOrigin) => hideTerminals(event, ownOrigin, config.terminals.allowDevOrigins),
        // A feature socket path is left to the feature hook only while its feature is on; otherwise /ws answers 404.
        otherPath: (pathname) => featureUpgrades.claims(pathname),
      })
      // Signing out (this browser or every browser, or `revoke` on the command line) also closes what that session had open.
      unsubscribeRevoked = security.onSessionsRevoked(() => {
        wsHub?.dropRevoked()
        terminals?.upgrade.dropRevoked()
        featureUpgrades.dropRevoked()
      })
      terminals?.attach(s)
      stage?.attach(s)
      featureUpgrades.attach(s)
      stage?.start()
      world?.start()
      accounts?.start()
      // A daemon process that exits without a clean stop (a crash after this point, process.exit) must still not leave the
      // Atlas sidecar running: it holds Atlas's single-instance lock and its database. 'exit' handlers run synchronously.
      const theMoney = features.money
      exitHook = () => {
        try {
          theMoney.onProcessExit()
        } catch {
          /* exiting anyway */
        }
      }
      process.on('exit', exitHook)
      // ------------------------------------------------ features: start (an error is logged; the daemon stays up)
      for (const f of featureList) {
        try {
          await f.start()
        } catch (err) {
          featureError(f.id, 'start', err)
        }
      }
      hooks.start()
      backups?.start()

      try {
        await theLane.start()
      } catch (err) {
        // The daemon stays up with the lane in `error`; health and Settings show why.
        log.error('lane failed to start', { error: err instanceof Error ? err.message : 'unknown' })
      }

      const { code } = security.issueExchangeCode()
      // The terminal proof rides in the FRAGMENT of the sign-in link: a fragment is never sent to any server (not in the
      // request, not in Referer), so only the page that opens the link ever has it. The page stores it for its own origin.
      return { port, url: `http://127.0.0.1:${port}`, exchangeUrl: `http://127.0.0.1:${port}/?code=${code}#tp=${security.terminalProof()}`, code }
    },

    async stop() {
      if (stopped) return
      stopped = true
      unsubscribeRevoked?.()
      hooks.stop()
      await world?.stop().catch(() => undefined)
      await accounts?.stop().catch(() => undefined)
      // ------------------------------------------------ features: stop (their sockets first, then each feature, newest first)
      await featureUpgrades.close().catch(() => undefined)
      for (const f of [...featureList].reverse()) {
        try {
          await f.stop()
        } catch (err) {
          featureError(f.id, 'stop', err)
        }
      }
      if (exitHook) process.off('exit', exitHook)
      exitHook = undefined
      // Terminals first: every PTY and its whole process tree is killed before the sockets and the database go away.
      await terminals?.shutdown().catch((err: unknown) => log.warn('terminal shutdown failed', { error: err instanceof Error ? err.message : 'unknown' }))
      // The stage next: its socket is closed (going away) and the mood is saved before the database goes.
      await stage?.shutdown().catch((err: unknown) => log.warn('stage shutdown failed', { error: err instanceof Error ? err.message : 'unknown' }))
      await wsHub?.close().catch(() => {})
      if (server) {
        const s = server
        await new Promise<void>((resolve) => {
          s.close(() => resolve())
          s.closeAllConnections()
        })
      }
      try {
        await theLane.interrupt()
      } catch {
        /* nothing in flight */
      }
      try {
        await theLane.stop()
      } catch (err) {
        log.warn('lane stop failed', { error: err instanceof Error ? err.message : 'unknown' })
      }
      await hooks.drain()
      backups?.stop()
      if (ownsStore) store.close()
    },
  }
  return daemon
}
