import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { AgentBackend, Approval, BudgetGuard, ChatMessage, JobClock, LaneId, LaneState, LaneStatus, SecretaryLane, ServerEvent, UserTurn } from '@ai-assistant/shared'
import { createDaemon, type CreateDaemonOptions, type Daemon, type FeatureFactories, type LaneContext, type LaneExtras } from '../src/app'
import type { Logger } from '../src/log'
import type { BrainPort, JobRegistry } from '../src/ports/brain'
import type { SttProvider } from '../src/voice/stt'
import type { MoneySpawner } from '../src/money/feature'
import { loadConfig, type DaemonConfig } from '../src/config'
import type { FsLike } from '../src/hooks/projects'
import { createProjectResolver } from '../src/hooks/projects'
import type { Scheduler } from '../src/hooks/service'
import type { FetchLike } from '../src/world/fetch'
import type { HttpFetch } from '../src/accounts/http'
import { createMemorySecretStore, type SecretStore } from '../src/secrets/store'
import type { DiscoveredConnector } from '@ai-assistant/agent-core'

export const T0 = Date.parse('2026-11-02T10:00:00.000Z')

export interface TestClock {
  fn: () => number
  now(): number
  advance(ms: number): void
}

export function makeClock(start = T0): TestClock {
  let t = start
  return { fn: () => t, now: () => t, advance: (ms) => void (t += ms) }
}

export function makeTmp(prefix = 'daemon-test-'): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

export function testConfig(dataDir: string, overrides: Partial<DaemonConfig> = {}): DaemonConfig {
  // The REAL platform: dataDir is a real temporary folder, and resolving a Windows path (C:\Users\...\Temp\x) with the POSIX
  // rules glued it onto the working directory (D:\a\...\apps\daemon\C:\Users\...), which failed 506 tests on Windows.
  const base = loadConfig({ DATA_DIR: dataDir }, { platform: process.platform, homedir: dataDir, exists: () => false, moduleDir: '/nowhere' })
  return { ...base, port: 7421, dbFile: ':memory:', logLevel: 'silent', ...overrides }
}

/** A small in-test BudgetGuard (the real one lives in agent-core). */
export function createTestBudget(limits: Partial<Record<LaneId, number>> = {}, globalCap = 10): BudgetGuard {
  const spent: Record<LaneId, number> = { secretary: 0, reader: 0, voice: 0 }
  const daily: Record<LaneId, number> = { secretary: limits.secretary ?? 4, reader: limits.reader ?? 1, voice: limits.voice ?? 1 }
  return {
    check(lane) {
      return spent[lane] < daily[lane] ? { ok: true } : { ok: false, reason: `daily budget for ${lane} used up` }
    },
    record(lane, cost) {
      spent[lane] += cost
    },
    status() {
      const lanes = (Object.keys(daily) as LaneId[]).map((lane) => ({ lane, dailyBudgetUsd: daily[lane], spentTodayUsd: spent[lane] }))
      return { lanes, globalDailyCapUsd: globalCap, globalSpentTodayUsd: spent.secretary + spent.reader + spent.voice }
    },
  }
}

export interface FakeLaneOptions {
  /** Report a backend session id on start, like the real lane does once the SDK session exists. */
  backendSessionId?: string
  /** Whether the fake announces approval.resolved itself (the real lane normally does). */
  announceResolved?: boolean
  costPerTurn?: number
}

/**
 * A tiny SecretaryLane for the daemon tests. It behaves like the real one from the daemon's point of view:
 * persists chat through the LaneStore, emits chat events, and holds approvals until decideApproval.
 * "run: <cmd>" in a user message makes it ask for a tool permission.
 */
export class FakeLane implements SecretaryLane {
  state: LaneState = 'starting'
  error: string | undefined
  readonly sent: UserTurn[] = []
  interrupted = 0
  stopped = false
  failSend: Error | undefined
  readonly pending = new Map<string, Approval>()
  readonly decisions: Array<{ id: string; decision: 'approved' | 'denied' }> = []
  private readonly work: Promise<void>[] = []
  private n = 0

  constructor(
    readonly ctx: LaneContext,
    readonly opts: FakeLaneOptions = {},
  ) {}

  async start(): Promise<void> {
    this.state = 'ready'
    if (this.opts.backendSessionId) this.ctx.store.saveBackendSessionId('secretary', this.opts.backendSessionId)
  }

  async send(turn: UserTurn): Promise<void> {
    if (this.failSend) throw this.failSend
    this.sent.push(turn)
    const now = () => this.ctx.now().toISOString()
    const user: ChatMessage = { id: this.ctx.newId('u'), role: 'user', createdAt: now(), modality: turn.modality, parts: [{ type: 'text', text: turn.text }] }
    this.ctx.store.upsertChat(user)
    this.ctx.emit({ type: 'chat.message', message: user })
    this.work.push(this.reply(turn))
  }

  private async reply(turn: UserTurn): Promise<void> {
    await Promise.resolve()
    const id = this.ctx.newId('a')
    const msg: ChatMessage = { id, role: 'assistant', createdAt: this.ctx.now().toISOString(), modality: 'text', parts: [{ type: 'text', text: '', emotion: 'happy' }] }
    this.ctx.emit({ type: 'chat.message', message: structuredClone(msg) })
    const words = `You said: ${turn.text.slice(0, 40)}`.split(' ')
    let text = ''
    for (const w of words) {
      const chunk = `${w} `
      text += chunk
      this.ctx.emit({ type: 'chat.delta', messageId: id, text: chunk })
    }
    msg.parts = [{ type: 'text', text: text.trim(), emotion: 'happy' }]
    this.ctx.store.upsertChat(msg)
    if (turn.text.startsWith('run:')) {
      const approval: Approval = {
        id: `ap-lane-${++this.n}`,
        kind: 'tool_permission',
        title: 'Mira wants to run a command',
        detail: 'The Secretary lane asks to use a tool.',
        requestedAt: this.ctx.now().toISOString(),
        status: 'pending',
        risk: 'medium',
        tier: 'T4',
        preview: turn.text.slice(4).trim(),
        area: 'work',
      }
      this.pending.set(approval.id, approval)
      this.ctx.store.saveApproval(approval)
      this.ctx.emit({ type: 'approval.new', approval: structuredClone(approval) })
    }
    this.ctx.budget.record('secretary', this.opts.costPerTurn ?? 0.02)
    this.ctx.emit({ type: 'chat.done', messageId: id })
  }

  async interrupt(): Promise<void> {
    this.interrupted++
  }

  decideApproval(id: string, decision: 'approved' | 'denied'): boolean {
    const a = this.pending.get(id)
    if (!a) return false
    this.pending.delete(id)
    this.decisions.push({ id, decision })
    this.ctx.store.setApprovalStatus(id, decision)
    if (this.opts.announceResolved !== false) this.ctx.emit({ type: 'approval.resolved', id, status: decision })
    return true
  }

  status(): LaneStatus {
    return { state: this.state, backend: 'sdk', ...(this.error ? { error: this.error } : {}) }
  }

  freshStarts = 0
  async startFresh(): Promise<void> {
    this.freshStarts++
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.state = 'stopped'
  }

  async settle(): Promise<void> {
    await Promise.all(this.work)
  }
}

export interface TestDaemonOptions {
  demo?: boolean
  config?: Partial<DaemonConfig>
  laneOptions?: FakeLaneOptions
  dataDir?: string
  budget?: BudgetGuard
  clock?: TestClock
  fs?: FsLike
  scheduler?: Scheduler
  projection?: CreateDaemonOptions['projection']
  /** Sign the test browser in (default true). */
  signIn?: boolean
  /** Keep the data dir on cleanup (used by restart tests that build a second daemon on the same files). */
  keepDir?: boolean
  /** The World feature's outbound fetch. Default: one that refuses, so no test ever reaches the internet. */
  worldFetch?: FetchLike
  /** Where the API key is kept. Default: a fresh memory store (tests never touch the real Credential Manager). */
  /**
   * null: pass none, so the daemon builds its own store from the environment, exactly as main.ts does. Only with
   * MIRA_SECRETS=memory set (the test must set it itself), so no test ever reaches the real Credential Manager.
   */
  secrets?: SecretStore | null
  /** Google and Microsoft requests. Default: one that refuses (no test ever reaches the network). */
  accountsFetch?: HttpFetch
  /** The connector discovery. Default: one that refuses (no test ever spawns claude). */
  connectorsProbe?: () => Promise<DiscoveredConnector[]>
  // --- feature bags (plan phases 4 to 6). Each does NOTHING unless set; none switches its feature on unless `enabled`. ---
  /** Voice: fake text-to-speech and speech-to-text servers on 127.0.0.1 (true for a default answer, or a handler). */
  voice?: { enabled?: boolean; fakeTts?: boolean | FakeServerHandler; fakeStt?: boolean | FakeServerHandler; stt?: SttProvider }
  /** The room and Athena's 3D body: the switch and a content folder (default off, the daemon's own content folder). */
  avatar?: { enabled?: boolean; contentDir?: string }
  /** The live vault: a temporary vault folder (true for an empty one, or files by vault-relative path), the brain port. */
  brain?: { enabled?: boolean; vault?: boolean | Record<string, string>; port?: BrainPort }
  /** Background jobs: a fake job clock (driven by the test clock, timers run on advance()), the registry. */
  jobs?: { enabled?: boolean; fakeClock?: boolean; registry?: JobRegistry }
  /**
   * Money from Atlas (plan phase 3): a fake process starter, and a fake Atlas on 127.0.0.1 (port 0; true for a default
   * answer, or a handler). Nothing is spawned and nothing is started unless asked; Money stays off unless `enabled`.
   */
  money?: { enabled?: boolean; spawner?: MoneySpawner; fakeAtlas?: boolean | FakeServerHandler }
  /** The ONE Claude backend handed to the lane factory and the features (CreateDaemonOptions.backend). Default: none. */
  backend?: AgentBackend
  /** The morning briefing's sources (comms, brain, Reader); it is on while the jobs switch is on. */
  briefing?: CreateDaemonOptions['briefing']
  /** Replace a feature's factory (tests of the feature seams). */
  featureFactories?: FeatureFactories
  /** The daemon's logger (default: its own, silent in tests). */
  log?: Logger
}

// ---------------------------------------------------------------- feature fakes

export interface FakeServerRequest {
  method: string
  path: string
  headers: IncomingMessage['headers']
  body: Buffer
}

/** What a fake model server answers. Default: 200 with {"ok":true}. */
export type FakeServerHandler = (req: FakeServerRequest) => { status?: number; body?: string | Buffer; contentType?: string } | Promise<{ status?: number; body?: string | Buffer; contentType?: string }>

/** A tiny HTTP server on 127.0.0.1 (an ephemeral port) that records every request. Never reachable from outside. */
export interface FakeServer {
  url: string
  readonly requests: FakeServerRequest[]
  close(): Promise<void>
}

export async function startFakeServer(handler: FakeServerHandler = () => ({ body: '{"ok":true}' })): Promise<FakeServer> {
  const requests: FakeServerRequest[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const r: FakeServerRequest = { method: req.method ?? 'GET', path: req.url ?? '/', headers: req.headers, body: Buffer.concat(chunks) }
      requests.push(r)
      Promise.resolve(handler(r)).then(
        (out) => {
          const body = out.body ?? ''
          res.writeHead(out.status ?? 200, { 'Content-Type': out.contentType ?? 'application/json', 'Content-Length': Buffer.byteLength(body) })
          res.end(body)
        },
        () => {
          res.writeHead(500)
          res.end()
        },
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}

/** A JobClock on the test clock: setTimeout only queues; advance(ms) moves the test clock and runs what fell due, in order. */
export interface FakeJobClock extends JobClock {
  advance(ms: number): void
  pending(): number
}

export function makeFakeJobClock(clock: TestClock): FakeJobClock {
  let nextId = 1
  const timers = new Map<number, { at: number; fn: () => void }>()
  return {
    now: () => new Date(clock.now()),
    setTimeout(fn, ms) {
      const id = nextId++
      timers.set(id, { at: clock.now() + Math.max(0, ms), fn })
      return id
    },
    clearTimeout(handle) {
      timers.delete(handle as number)
    },
    advance(ms) {
      const end = clock.now() + ms
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0]
        if (!due) break
        timers.delete(due[0])
        if (due[1].at > clock.now()) clock.advance(due[1].at - clock.now())
        due[1].fn()
      }
      if (end > clock.now()) clock.advance(end - clock.now())
    },
    pending: () => timers.size,
  }
}

/** A temporary vault folder with the given files (vault-relative paths, forward slashes). */
export function makeVault(files: Record<string, string> = {}): { dir: string; cleanup: () => void } {
  const tmp = makeTmp('vault-test-')
  for (const [rel, text] of Object.entries(files)) {
    const file = join(tmp.dir, ...rel.split('/'))
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text, 'utf8')
  }
  return tmp
}

/** The default World fetch in tests: any call is a test bug (the feature is off unless a test turns it on). */
export const refuseFetch: FetchLike = async (url) => {
  throw new Error(`network disabled in tests (${url})`)
}

export interface CallInit {
  method?: string
  json?: unknown
  body?: string
  headers?: Record<string, string>
  /** Cookie header: default is the signed-in session; false sends none. */
  cookie?: string | false
  /** Origin header: default is the daemon's own origin for non-GET requests, none for GET; false sends none. */
  origin?: string | false
  /** Host header: default 127.0.0.1:PORT; false sends none. */
  host?: string | false
  contentType?: string | false
}

export interface TestDaemon {
  daemon: Daemon
  lane: FakeLane
  /** What the lane factory received besides its context (stage tools, feature tools, situation, ...). */
  laneExtras: LaneExtras
  clock: TestClock
  dataDir: string
  port: number
  events: ServerEvent[]
  call(path: string, init?: CallInit): Promise<Response>
  hook(event: string, payload: unknown, opts?: { token?: string | false; raw?: string; headers?: Record<string, string> }): Promise<Response>
  /** Send a hook and wait until it has been projected. */
  hookAndDrain(event: string, payload: unknown): Promise<void>
  signIn(): Promise<string>
  cookie: string | undefined
  /** Set only when the matching feature bag asked for it. */
  fakeTts?: FakeServer
  fakeStt?: FakeServer
  vaultDir?: string
  jobClock?: FakeJobClock
  fakeAtlas?: FakeServer
  cleanup(): Promise<void>
}

export async function makeDaemon(opts: TestDaemonOptions = {}): Promise<TestDaemon> {
  if (opts.secrets === null && process.env.MIRA_SECRETS !== 'memory') throw new Error('makeDaemon({ secrets: null }) needs MIRA_SECRETS=memory (never the real credential store)')
  const tmp = opts.dataDir ? { dir: opts.dataDir, cleanup: () => {} } : makeTmp()
  const clock = opts.clock ?? makeClock()
  const config = testConfig(tmp.dir, { demo: opts.demo ?? false, ...opts.config })
  // Feature bags: each starts or creates something only when the test asked for it.
  const toCleanUp: Array<() => Promise<void> | void> = []
  const handlerOf = (v: boolean | FakeServerHandler | undefined): FakeServerHandler | undefined => (v === true ? () => ({ body: '{"ok":true}' }) : typeof v === 'function' ? v : undefined)
  const ttsHandler = handlerOf(opts.voice?.fakeTts)
  const sttHandler = handlerOf(opts.voice?.fakeStt)
  const fakeTts = ttsHandler ? await startFakeServer(ttsHandler) : undefined
  if (fakeTts) toCleanUp.push(() => fakeTts.close())
  const fakeStt = sttHandler ? await startFakeServer(sttHandler) : undefined
  if (fakeStt) toCleanUp.push(() => fakeStt.close())
  const vault = opts.brain?.vault ? makeVault(opts.brain.vault === true ? {} : opts.brain.vault) : undefined
  if (vault) toCleanUp.push(() => vault.cleanup())
  const jobClock = opts.jobs?.fakeClock ? makeFakeJobClock(clock) : undefined
  const atlasHandler = handlerOf(opts.money?.fakeAtlas)
  const fakeAtlas = atlasHandler ? await startFakeServer(atlasHandler) : undefined
  if (fakeAtlas) toCleanUp.push(() => fakeAtlas.close())
  const voiceOpts: CreateDaemonOptions['voice'] = opts.voice
    ? { ...(opts.voice.enabled !== undefined ? { enabled: opts.voice.enabled } : {}), ...(fakeTts ? { ttsUrl: fakeTts.url } : {}), ...(fakeStt ? { sttUrl: fakeStt.url } : {}), ...(opts.voice.stt ? { stt: opts.voice.stt } : {}) }
    : undefined
  const avatarOpts: CreateDaemonOptions['avatar'] = opts.avatar
    ? { ...(opts.avatar.enabled !== undefined ? { enabled: opts.avatar.enabled } : {}), ...(opts.avatar.contentDir ? { contentDir: opts.avatar.contentDir } : {}) }
    : undefined
  const brainOpts: CreateDaemonOptions['brain'] = opts.brain
    ? { ...(opts.brain.enabled !== undefined ? { enabled: opts.brain.enabled } : {}), ...(vault ? { vaultDir: vault.dir } : {}), ...(opts.brain.port ? { port: opts.brain.port } : {}) }
    : undefined
  const jobsOpts: CreateDaemonOptions['jobs'] = opts.jobs
    ? { ...(opts.jobs.enabled !== undefined ? { enabled: opts.jobs.enabled } : {}), ...(jobClock ? { clock: jobClock } : {}), ...(opts.jobs.registry ? { registry: opts.jobs.registry } : {}) }
    : undefined
  const moneyOpts: CreateDaemonOptions['money'] = opts.money
    ? { ...(opts.money.enabled !== undefined ? { enabled: opts.money.enabled } : {}), ...(opts.money.spawner ? { spawner: opts.money.spawner } : {}), ...(fakeAtlas ? { atlasBaseUrl: fakeAtlas.url } : {}) }
    : undefined
  let lane!: FakeLane
  let laneExtras!: LaneExtras
  const daemon = createDaemon({
    config,
    budget: opts.budget ?? createTestBudget(),
    clock: clock.fn,
    lane: (ctx, extras) => {
      laneExtras = extras
      return (lane = new FakeLane(ctx, opts.laneOptions))
    },
    ...(opts.log ? { log: opts.log } : {}),
    resolver: createProjectResolver(opts.fs ?? { existsSync: () => false, readFileSync: () => '', isDirectory: () => false }),
    ...(opts.scheduler ? { scheduler: opts.scheduler } : {}),
    ...(opts.projection ? { projection: opts.projection } : {}),
    world: { fetch: opts.worldFetch ?? refuseFetch },
    ...(opts.secrets === null ? {} : { secrets: opts.secrets ?? createMemorySecretStore() }),
    accounts: { fetch: opts.accountsFetch ?? (async (url) => { throw new Error(`network disabled in tests (${url})`) }) },
    connectorsProbe: opts.connectorsProbe ?? (async () => { throw new Error('connector discovery disabled in tests') }),
    ...(voiceOpts ? { voice: voiceOpts } : {}),
    ...(avatarOpts ? { avatar: avatarOpts } : {}),
    ...(brainOpts ? { brain: brainOpts } : {}),
    ...(jobsOpts ? { jobs: jobsOpts } : {}),
    ...(moneyOpts ? { money: moneyOpts } : {}),
    ...(opts.briefing ? { briefing: opts.briefing } : {}),
    ...(opts.backend ? { backend: opts.backend } : {}),
    ...(opts.featureFactories ? { featureFactories: opts.featureFactories } : {}),
  })
  const events: ServerEvent[] = []
  daemon.bus.subscribe((e) => void events.push(e))
  await lane.start()

  const port = config.port
  const td: TestDaemon = {
    daemon,
    lane,
    laneExtras,
    clock,
    dataDir: tmp.dir,
    port,
    events,
    cookie: undefined,
    ...(fakeTts ? { fakeTts } : {}),
    ...(fakeStt ? { fakeStt } : {}),
    ...(vault ? { vaultDir: vault.dir } : {}),
    ...(jobClock ? { jobClock } : {}),
    ...(fakeAtlas ? { fakeAtlas } : {}),

    async call(path, init = {}) {
      const method = (init.method ?? (init.json !== undefined || init.body !== undefined ? 'POST' : 'GET')).toUpperCase()
      const headers: Record<string, string> = { ...init.headers }
      const p = daemon.security.getPort()
      if (init.host !== false) headers.Host = init.host ?? `127.0.0.1:${p}`
      const cookie = init.cookie === undefined ? td.cookie : init.cookie
      if (cookie) headers.Cookie = cookie
      const safe = method === 'GET' || method === 'HEAD'
      if (init.origin !== false) {
        const origin = init.origin ?? (safe ? undefined : `http://127.0.0.1:${p}`)
        if (origin) headers.Origin = origin
      }
      let body: string | undefined = init.body
      if (init.json !== undefined) {
        body = JSON.stringify(init.json)
        if (init.contentType !== false) headers['Content-Type'] = init.contentType ?? 'application/json'
      } else if (body !== undefined && init.contentType !== false && init.contentType !== undefined) {
        headers['Content-Type'] = init.contentType
      }
      return daemon.app.request(path, { method, headers, ...(body !== undefined ? { body } : {}) })
    },

    async hook(event, payload, o = {}) {
      const headers: Record<string, string> = { Host: `127.0.0.1:${daemon.security.getPort()}`, 'Content-Type': 'application/json', ...o.headers }
      if (o.token !== false) headers.Authorization = `Bearer ${o.token ?? daemon.security.hookToken()}`
      return daemon.app.request(`/hooks/${event}`, { method: 'POST', headers, body: o.raw ?? JSON.stringify(payload) })
    },

    async hookAndDrain(event, payload) {
      const res = await td.hook(event, payload)
      if (res.status !== 200) throw new Error(`hook ${event} returned ${res.status}`)
      await daemon.ctx.hooks.drain()
    },

    async signIn() {
      const { code } = daemon.security.issueExchangeCode()
      const res = await td.call('/api/auth/exchange', { json: { code }, cookie: false })
      if (res.status !== 200) throw new Error(`sign-in failed: ${res.status}`)
      const set = res.headers.get('set-cookie') ?? ''
      td.cookie = set.split(';')[0]
      return td.cookie ?? ''
    },

    async cleanup() {
      await daemon.stop()
      // The feature fakes after the daemon (it may still talk to them while stopping), last created first.
      for (const done of toCleanUp.reverse()) await done()
      if (!opts.keepDir) tmp.cleanup()
    },
  }
  if (opts.signIn !== false) await td.signIn()
  return td
}

export async function json<T = Record<string, unknown>>(res: Response): Promise<T> {
  return (await res.json()) as T
}

/** Realistic Claude Code hook payloads (field names from docs/research; shapes not verified against a live client). */
export const payloads = {
  sid: 'sess-0001',
  base(sessionId: string, event: string, extra: Record<string, unknown> = {}) {
    return {
      session_id: sessionId,
      transcript_path: `C:\\Users\\you\\.claude\\projects\\C--dev-atlas\\${sessionId}.jsonl`,
      cwd: 'C:\\dev\\atlas',
      permission_mode: 'default',
      hook_event_name: event,
      ...extra,
    }
  },
}
