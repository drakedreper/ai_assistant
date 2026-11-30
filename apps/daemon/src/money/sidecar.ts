import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import * as nodePath from 'node:path'
import { fileURLToPath } from 'node:url'
import type { MoneyState } from '@ai-assistant/shared'
import type { Logger } from '../log'
import { createTreeKiller, type TreeKiller } from '../terminal/kill'
import { AtlasError, createAtlasClient, type AtlasClient, type FetchFn } from './atlasClient'
import { defaultCommandLine, removePidRecord, SIDECAR_MARKER, writePidRecord } from './orphans'

/**
 * The Atlas sidecar supervisor (plan phase 3, ADR 0013). It starts Atlas's backend from Atlas's own Python environment
 * through atlas_sidecar.py, on a private 127.0.0.1 port with a fresh token and session secret per launch, and stops it.
 *
 *   spawn      <ATLAS_HOME>\.venv\Scripts\python.exe -I <this folder>\atlas_sidecar.py, cwd <ATLAS_HOME>\backend,
 *              shell false, windowsHide, and an environment that is EXACTLY the allow-list (SIDECAR_ENV_ALLOW; nothing
 *              else from the daemon's env, so no DATABASE_URL, ATLAS_IBKR_*, PYTHONPATH or key can redirect Atlas).
 *              The token, the session secret and the throwaway guards (inbox off, sync off, the failing keyring backend,
 *              so a test or worktree Atlas never reads or overwrites the owner's Credential Manager entries) go in the
 *              one JSON line on stdin, never in argv (tasklist shows it) or the environment.
 *   ready      GET /healthz every 200 ms up to 30 s, then the one-time token exchange, then the version check (2.0.0).
 *   exit codes 3 = Atlas.exe holds the lock: state atlas_open, NO retry and no polling (the owner presses Start).
 *              2 = a bad launch line: failed, no retry. Anything else: restart after 2, 4, 8, 16, 32 s, then failed.
 *   stop       "stop" on stdin and the pipe closed (the launcher shuts uvicorn down cleanly and ends itself within 5 s),
 *              then a process-tree kill (taskkill /T /F) as the backup: the venv python.exe is a redirector that starts
 *              the real interpreter as a child, which a plain kill would orphan. A crashed daemon closes the pipe too.
 *              A pid is only tree-killed while it is our live child, or after its command line was checked to name
 *              atlas_sidecar.py (a recycled pid is never touched). A test's own spawner gets child.kill() only.
 *   output     Atlas's stdout and stderr are drained and dropped (tracebacks could hold descriptions or paths); only the
 *              launcher's "MIRA_SIDECAR pid=<n>" line is read, for the orphan record. Only exit codes reach the log.
 */

export const SIDECAR_SCRIPT = 'atlas_sidecar.py'
export const TESTED_ATLAS_VERSION = '2.0.0'
export const EXIT_BAD_LAUNCH = 2
export const EXIT_ATLAS_OPEN = 3

/** The ONLY variables the sidecar's environment holds, copied from the daemon's (case-insensitive, as Windows does). */
export const SIDECAR_ENV_ALLOW = ['SystemRoot', 'WINDIR', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP', 'PATH', 'PATHEXT', 'USERNAME', 'COMPUTERNAME'] as const
export const KEYRING_OFF = 'keyring.backends.fail.Keyring'

/** What a throwaway (not the owner's real data) launch sets inside the launcher, on top of Atlas's own variables. */
export const THROWAWAY_OVERRIDES = { ATLAS_INBOX_ENABLED: '0', ATLAS_SYNC_ENABLED: '0', PYTHON_KEYRING_BACKEND: KEYRING_OFF } as const

/** What is started (the fake spawner in tests records it). */
export interface SpawnRequest {
  command: string
  args: string[]
  cwd: string
  env: Record<string, string>
  shell: false
  windowsHide: true
}

/** A started sidecar process, as the supervisor sees it. */
export interface SidecarChild {
  readonly pid: number | undefined
  /** Write to its stdin (the launch line, "stop"). */
  write(text: string): void
  /** Close its stdin: the launcher stops itself on end of file. */
  closeStdin(): void
  /** Called once with the exit code (null when killed by a signal). */
  onExit(cb: (code: number | null) => void): void
  /** Called with the launcher's own pid report (the first stdout line, when it matches). */
  onPidReport?(cb: (pid: number) => void): void
  /** Kill this one process (the fallback when no tree killer is in use). */
  kill?(): void
}

/** What node's spawn returns, as far as the supervisor needs it (a test may hand back a fake with the same shape). */
export interface ChildProcessLike {
  pid?: number | undefined
  stdin?: { write(chunk: string): unknown; end(): unknown; on?(ev: 'error', cb: () => void): unknown } | null
  stdout?: { on(ev: 'data', cb: (b: Buffer | string) => void): unknown; resume?(): unknown } | null
  stderr?: { on?(ev: 'data', cb: (b: Buffer | string) => void): unknown; resume?(): unknown } | null
  on(ev: 'exit', cb: (code: number | null) => void): unknown
  kill?(signal?: NodeJS.Signals | number): unknown
}

/** A process starter: the real one (node's spawn) or a test fake. It may return a SidecarChild or a ChildProcess-like. */
export type MoneySpawner = (req: SpawnRequest) => SidecarChild | ChildProcessLike

/** The launch line on stdin. */
export interface LaunchLine {
  port: number
  token: string
  secretKey: string
  dataDir: string
  inboxDir: string
  backendDir: string
  frontendDir: string
  /** Take Atlas's single-instance lock (the owner's real data only). */
  mutex: boolean
  throwaway: boolean
  /** Extra variables the launcher sets (THROWAWAY_OVERRIDES for a throwaway launch; the launcher accepts only those keys). */
  env: Record<string, string>
}

/** Where this launch runs and what it opens (from config.ts; all checked before a spawn). */
export interface LaunchPlan {
  python: string
  backendDir: string
  frontendDir: string
  dataDir: string
  inboxDir: string
  /** The owner's real Atlas data: take the single-instance lock and keep the OS credential store, inbox and sync. */
  real: boolean
}

export interface SidecarStatus {
  state: MoneyState
  lastError?: string
  /** The Atlas version /healthz reported, when it is not the tested one. */
  versionWarning?: string
  port?: number
}

export interface SidecarOptions {
  log: Logger
  platform: NodeJS.Platform
  /** The daemon's DATA_DIR (the pid record). */
  dataDir: string
  /** The daemon's own environment (only SIDECAR_ENV_ALLOW is read). */
  env: NodeJS.ProcessEnv
  /** Build a launch, or say why not (install missing, data folder refused, rebuild needed). Called on every start. */
  plan: () => { ok: true; plan: LaunchPlan } | { ok: false; reason: string }
  /** A test's process starter. Without `killer`, its children are only ever ended with child.kill(), never by pid. */
  spawner?: MoneySpawner
  killer?: TreeKiller
  /** A pid's command line (the check before a tree kill of a pid that is not our live child). */
  commandLine?: (pid: number) => Promise<string | undefined>
  /** A free 127.0.0.1 port. Tests return the fake Atlas's port. */
  pickPort?: () => Promise<number>
  /** The client's fetch (tests: a fake Atlas). */
  fetch?: FetchFn
  scriptPath?: string
  now?: () => Date
  sleep?: (ms: number) => Promise<void>
  readyTimeoutMs?: number
  pollMs?: number
  stopGraceMs?: number
  backoffMs?: readonly number[]
  /** How long a process must stay up before its crashes stop counting against the restart budget (default 5 min). */
  stableMs?: number
  /** The least time between two session-loss restarts (restart(), default 5 min); a second one inside it settles in failed. */
  reauthGapMs?: number
  /** Something changed (state, client): push Settings and a snapshot. */
  onChange?: () => void
  /** A new signed-in client is ready (refresh now). */
  onReady?: (client: AtlasClient) => void
}

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms).unref?.())

/** The launcher script next to this file (src/money/atlas_sidecar.py). */
export function defaultScriptPath(): string {
  return nodePath.join(nodePath.dirname(fileURLToPath(import.meta.url)), SIDECAR_SCRIPT)
}

/** A free port on 127.0.0.1 (bind 0, read it, close). */
export function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      s.close(() => (port ? resolve(port) : reject(new Error('no port'))))
    })
  })
}

/** The sidecar's environment: the allow-list only, nothing else. */
export function sidecarEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  const byUpper = new Map<string, string>()
  for (const [k, v] of Object.entries(env)) if (typeof v === 'string') byUpper.set(k.toUpperCase(), v)
  for (const k of SIDECAR_ENV_ALLOW) {
    const v = byUpper.get(k.toUpperCase())
    if (v !== undefined) out[k] = v
  }
  return out
}

const isSidecarChild = (x: unknown): x is SidecarChild => typeof (x as SidecarChild | undefined)?.write === 'function' && typeof (x as SidecarChild).onExit === 'function'

/** Wrap a ChildProcess-like: stdout and stderr drained and dropped except the launcher's pid line. */
export function adaptChild(raw: SidecarChild | ChildProcessLike): SidecarChild {
  if (isSidecarChild(raw)) return raw
  const child = raw
  let pidCb: ((pid: number) => void) | undefined
  let head = ''
  let headDone = false
  child.stdout?.on('data', (b: Buffer | string) => {
    if (headDone) return
    head += typeof b === 'string' ? b : b.toString('latin1')
    const nl = head.indexOf('\n')
    if (nl >= 0 || head.length > 200) {
      headDone = true
      const m = /^MIRA_SIDECAR pid=(\d{1,10})\s*$/.exec(head.slice(0, nl >= 0 ? nl : 200))
      if (m && pidCb) pidCb(Number(m[1]))
      head = ''
    }
  })
  child.stdout?.resume?.()
  child.stderr?.on?.('data', () => undefined)
  child.stderr?.resume?.()
  child.stdin?.on?.('error', () => undefined)
  ;(child as { on(ev: string, cb: () => void): unknown }).on('error', () => undefined)
  let exitCb: ((code: number | null) => void) | undefined
  let exited: { code: number | null } | undefined
  child.on('exit', (code) => {
    if (exited) return
    exited = { code }
    exitCb?.(code)
  })
  return {
    pid: child.pid,
    write: (t) => {
      try {
        child.stdin?.write(t)
      } catch {
        /* gone */
      }
    },
    closeStdin: () => {
      try {
        child.stdin?.end()
      } catch {
        /* gone */
      }
    },
    onExit: (cb) => {
      exitCb = cb
      if (exited) cb(exited.code)
    },
    onPidReport: (cb) => {
      pidCb = cb
    },
    kill: () => {
      try {
        child.kill?.()
      } catch {
        /* gone */
      }
    },
  }
}

/** The real process starter. */
export const nodeSpawner: MoneySpawner = (req) => adaptChild(spawn(req.command, req.args, { cwd: req.cwd, env: req.env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }))

export interface Sidecar {
  status(): SidecarStatus
  /** The signed-in client while running, else undefined. */
  client(): AtlasClient | undefined
  /** Start (or nothing when already starting or running). Resolves when this attempt settled (running, atlas_open, failed). */
  start(): Promise<void>
  /** Stop and wait for the process to go (graceful, then the tree kill). State 'off'. */
  stop(): Promise<void>
  /** Stop and start again (a new token: the way back after the session ended). */
  restart(): Promise<void>
  /** The synchronous last resort from process.on('exit'). Never throws. */
  killSync(): void
  /** Exact secrets held now (launch token, session cookie). */
  secretLiterals(): string[]
}

type Proc = { child: SidecarChild; pids: number[]; port: number; token: string; exited: Promise<number | null>; exitCode?: number | null; ending?: Promise<void> }

export function createSidecar(o: SidecarOptions): Sidecar {
  const spawner = o.spawner ?? nodeSpawner
  // A test's spawner hands back fake pids: they are never given to taskkill (it could hit a real process).
  const killer: TreeKiller | undefined = o.killer ?? (o.spawner ? undefined : createTreeKiller({ platform: o.platform, systemRoot: o.env.SystemRoot ?? o.env.SYSTEMROOT }))
  const commandLine = o.commandLine ?? defaultCommandLine(o.platform)
  const pickPort = o.pickPort ?? pickFreePort
  const now = o.now ?? (() => new Date())
  const sleep = o.sleep ?? realSleep
  const readyTimeoutMs = o.readyTimeoutMs ?? 30_000
  const pollMs = o.pollMs ?? 200
  const stopGraceMs = o.stopGraceMs ?? 6_000
  const backoff = o.backoffMs ?? [2_000, 4_000, 8_000, 16_000, 32_000]
  const stableMs = o.stableMs ?? 300_000
  const reauthGapMs = o.reauthGapMs ?? 300_000
  const script = o.scriptPath ?? defaultScriptPath()

  let state: MoneyState = 'off'
  let lastError: string | undefined
  let versionWarning: string | undefined
  let proc: Proc | undefined
  let client: AtlasClient | undefined
  let attempt: Promise<void> | undefined
  /** Bumped by stop(): a start that is still waiting sees it and gives up. */
  let generation = 0
  let restarts = 0
  /** Set synchronously by a user or shutdown stop(), cleared by start(): a session-loss restart that races it must not revive Atlas. */
  let stopRequested = false
  /** When the current process became healthy (ms), and when the last session-loss restart began. */
  let runningSince = 0
  let lastReauthAt: number | undefined

  const set = (s: MoneyState, err?: string): void => {
    state = s
    lastError = err
    o.onChange?.()
  }

  const recordPids = (p: Proc): void => {
    try {
      writePidRecord(o.dataDir, o.platform, { pids: p.pids, port: p.port, startedAt: now().toISOString() })
    } catch {
      o.log.warn('money: could not write the sidecar pid record')
    }
  }

  /**
   * End what is left of a launch. The launcher pid is tree-killed only while it is still our running child (its pid cannot
   * be reused then); the interpreter pid it reported only after its command line names atlas_sidecar.py.
   */
  const killTree = async (p: Proc): Promise<void> => {
    if (!killer) {
      p.child.kill?.()
      return
    }
    const [launcher, ...others] = p.pids
    if (launcher !== undefined && p.exitCode === undefined) await killer.forceKill(launcher).catch(() => undefined)
    for (const pid of others) {
      const cmd = await commandLine(pid).catch(() => undefined)
      if (cmd?.includes(SIDECAR_MARKER)) await killer.forceKill(pid).catch(() => undefined)
    }
  }

  /** Graceful stop, then the tree kill if it is still there after the grace. Once per process. */
  const endProc = (p: Proc): Promise<void> => {
    p.ending ??= (async () => {
      p.child.write('stop\n')
      p.child.closeStdin()
      const gone = await Promise.race([p.exited.then(() => true), sleep(stopGraceMs).then(() => false)])
      if (!gone) o.log.warn('money: the Atlas sidecar did not stop in time; ending its process tree')
      // Also when the launcher exited: make sure the interpreter it started went with it.
      if (!gone || p.pids.length > 1) await killTree(p)
      removePidRecord(o.dataDir, o.platform)
    })()
    return p.ending
  }

  const exitReason = (code: number | null): string => (code === null ? 'Atlas stopped unexpectedly' : `Atlas stopped unexpectedly (exit code ${code})`)

  /** One launch: spawn, wait for health, sign in. Resolves to the outcome. */
  const launch = async (gen: number): Promise<'running' | 'atlas_open' | 'bad_launch' | { failed: string; retry: boolean }> => {
    const planned = o.plan()
    if (!planned.ok) return { failed: planned.reason, retry: false }
    const plan = planned.plan
    let port: number
    try {
      port = await pickPort()
    } catch {
      return { failed: 'No free local port for Atlas', retry: true }
    }
    const token = randomBytes(32).toString('base64url')
    const line: LaunchLine = {
      port,
      token,
      secretKey: randomBytes(48).toString('base64url'),
      dataDir: plan.dataDir,
      inboxDir: plan.inboxDir,
      backendDir: plan.backendDir,
      frontendDir: plan.frontendDir,
      mutex: plan.real,
      throwaway: !plan.real,
      env: plan.real ? {} : { ...THROWAWAY_OVERRIDES },
    }
    let child: SidecarChild
    try {
      child = adaptChild(spawner({ command: plan.python, args: ['-I', script], cwd: plan.backendDir, env: sidecarEnv(o.env), shell: false, windowsHide: true }))
    } catch {
      return { failed: 'Atlas could not be started (its Python environment did not run)', retry: false }
    }
    let resolveExit!: (c: number | null) => void
    const exited = new Promise<number | null>((r) => (resolveExit = r))
    const p: Proc = { child, pids: typeof child.pid === 'number' ? [child.pid] : [], port, token, exited }
    child.onExit((code) => {
      if (p.exitCode !== undefined) return
      p.exitCode = code
      resolveExit(code)
    })
    child.onPidReport?.((pid) => {
      if (Number.isSafeInteger(pid) && pid > 1 && !p.pids.includes(pid)) {
        p.pids.push(pid)
        recordPids(p)
      }
    })
    proc = p
    recordPids(p)
    child.write(`${JSON.stringify(line)}\n`)

    const c = createAtlasClient({ baseUrl: `http://127.0.0.1:${port}`, ...(o.fetch ? { fetch: o.fetch } : {}) })
    const deadline = Date.now() + readyTimeoutMs
    let version: string | undefined
    for (;;) {
      if (gen !== generation) return { failed: 'stopped', retry: false }
      if (p.exitCode !== undefined) {
        if (p.exitCode === EXIT_ATLAS_OPEN) return 'atlas_open'
        if (p.exitCode === EXIT_BAD_LAUNCH) return 'bad_launch'
        return { failed: exitReason(p.exitCode), retry: true }
      }
      try {
        const h = await c.health()
        if (h.ok) version = h.version
      } catch {
        /* not up yet */
      }
      if (version !== undefined) break
      if (Date.now() > deadline) {
        await endProc(p)
        return { failed: 'Atlas did not start within 30 seconds', retry: true }
      }
      await sleep(pollMs)
    }
    if (gen !== generation) return { failed: 'stopped', retry: false }
    try {
      await c.exchange(token)
    } catch (err) {
      if (gen !== generation) return { failed: 'stopped', retry: false }
      await endProc(p)
      return { failed: err instanceof AtlasError ? err.message : 'Atlas refused the sign-in', retry: true }
    }
    versionWarning = version === TESTED_ATLAS_VERSION ? undefined : `Atlas version ${version} is not the tested one (${TESTED_ATLAS_VERSION}).`
    client = c
    return 'running'
  }

  /** Watch a running process: an unexpected exit restarts with backoff (or settles in atlas_open / failed). */
  const watch = (p: Proc, gen: number): void => {
    void p.exited.then((code) => {
      if (gen !== generation || proc !== p) return
      proc = undefined
      client?.forget()
      client = undefined
      void endProc(p)
      o.log.warn('money: the Atlas sidecar exited', { code: code ?? -1 })
      if (code === EXIT_ATLAS_OPEN) return set('atlas_open', 'Atlas.exe is open. Close it, then press Start.')
      // The budget refills only after the process stayed up for a while; a flapping Atlas settles in failed.
      if (now().getTime() - runningSince >= stableMs) restarts = 0
      const reason = exitReason(code)
      if (restarts >= backoff.length) {
        o.log.warn('money: the Atlas sidecar keeps stopping', { reason })
        return set('failed', reason)
      }
      const wait = backoff[restarts] ?? 30_000
      restarts++
      set('starting', `${reason}; trying again in ${Math.round(wait / 1000)} s`)
      attempt = (async () => {
        await sleep(wait)
        if (gen !== generation) return
        await run(gen, reason)
      })().catch((err: unknown) => {
        set('failed', err instanceof Error ? err.message.slice(0, 200) : 'Atlas could not be started')
      })
    })
  }

  /** Launch, with backoff on retryable failures. */
  const run = async (gen: number, previousError?: string): Promise<void> => {
    set('starting', previousError)
    for (;;) {
      if (gen !== generation) return
      const out = await launch(gen)
      if (gen !== generation) {
        const p = proc
        proc = undefined
        if (p) await endProc(p)
        return
      }
      if (out === 'running') {
        runningSince = now().getTime()
        set('running', undefined)
        o.log.info('money: Atlas sidecar running')
        if (proc) watch(proc, gen)
        if (client) o.onReady?.(client)
        return
      }
      const p = proc
      proc = undefined
      if (p) void endProc(p)
      if (out === 'atlas_open') {
        o.log.info('money: Atlas.exe is open; the sidecar will not start')
        return set('atlas_open', 'Atlas.exe is open. Close it, then press Start.')
      }
      if (out === 'bad_launch') return set('failed', 'The Atlas launcher refused its start line (a Mira bug).')
      if (!out.retry || restarts >= backoff.length) {
        o.log.warn('money: the Atlas sidecar failed', { reason: out.failed })
        return set('failed', out.failed)
      }
      const wait = backoff[restarts] ?? 30_000
      restarts++
      set('starting', `${out.failed}; trying again in ${Math.round(wait / 1000)} s`)
      await sleep(wait)
    }
  }

  const stopProc = async (): Promise<void> => {
      generation++
      const p = proc
      proc = undefined
      client?.forget()
      client = undefined
      if (p) await endProc(p)
      attempt = undefined
      versionWarning = undefined
      if (state !== 'off') set('off', undefined)
  }

  const sidecar: Sidecar = {
    status: () => ({ state, ...(lastError ? { lastError } : {}), ...(versionWarning ? { versionWarning } : {}), ...(proc ? { port: proc.port } : {}) }),
    client: () => (state === 'running' ? client : undefined),
    start() {
      if (attempt && (state === 'starting' || state === 'running')) return attempt
      restarts = 0
      stopRequested = false
      lastReauthAt = undefined
      const gen = generation
      attempt = run(gen).catch((err: unknown) => {
        set('failed', err instanceof Error ? err.message.slice(0, 200) : 'Atlas could not be started')
      })
      return attempt
    },
    async stop() {
      stopRequested = true
      return stopProc()
    },
    async restart() {
      // A session-loss restart never revives a sidecar the user stopped or handed back (state off, or a stop still in flight).
      if (state === 'off' || stopRequested) return
      const gen = generation
      const t = now().getTime()
      if (lastReauthAt !== undefined && t - lastReauthAt < reauthGapMs) {
        await stopProc()
        if (stopRequested || generation !== gen + 1) return
        return set('failed', 'Atlas keeps ending its session. Press Start to try again.')
      }
      await stopProc()
      if (stopRequested || generation !== gen + 1) return // stopped again meanwhile
      const p = sidecar.start()
      lastReauthAt = t
      await p
    },
    killSync() {
      const p = proc
      if (!p) return
      try {
        p.child.write('stop\n')
        p.child.closeStdin()
      } catch {
        /* exiting anyway */
      }
      try {
        // The launcher is still our child here: /T takes the interpreter it started with it.
        if (killer && p.pids[0] !== undefined && p.exitCode === undefined) killer.forceKillSync(p.pids[0])
        else p.child.kill?.()
      } catch {
        /* exiting anyway */
      }
      removePidRecord(o.dataDir, o.platform)
    },
    secretLiterals: () => [...(client?.secretLiterals() ?? []), ...(proc ? [proc.token] : [])],
  }
  return sidecar
}

/**
 * Attached mode, for tests only (MoneyFeatureOptions.atlasBaseUrl without a spawner): no process; the daemon reads the given
 * loopback Atlas (a fake) as if the sidecar ran there, signing in with a fresh random token. A lost session signs in again
 * (bounded by the caller: one restart per lost session). Never reachable from a route or the environment.
 */
export function createAttachedAtlas(o: { baseUrl: string; fetch?: FetchFn; log: Logger; onChange?: () => void; onReady?: (c: AtlasClient) => void }): Sidecar {
  let state: MoneyState = 'off'
  let lastError: string | undefined
  let client: AtlasClient | undefined
  let attempt: Promise<void> | undefined
  let token: string | undefined
  const set = (s: MoneyState, err?: string): void => {
    state = s
    lastError = err
    o.onChange?.()
  }
  const run = async (): Promise<void> => {
    set('starting')
    const c = createAtlasClient({ baseUrl: o.baseUrl, ...(o.fetch ? { fetch: o.fetch } : {}) })
    try {
      const h = await c.health()
      if (!h.ok) throw new AtlasError('http', 'Atlas is not healthy')
      token = randomBytes(32).toString('base64url')
      await c.exchange(token)
      client = c
      set('running')
      o.onReady?.(c)
    } catch (err) {
      set('failed', err instanceof AtlasError ? err.message : 'Atlas could not be reached')
    }
  }
  const self: Sidecar = {
    status: () => ({ state, ...(lastError ? { lastError } : {}) }),
    client: () => (state === 'running' ? client : undefined),
    start() {
      if (attempt && (state === 'starting' || state === 'running')) return attempt
      attempt = run()
      return attempt
    },
    async stop() {
      client?.forget()
      client = undefined
      token = undefined
      attempt = undefined
      if (state !== 'off') set('off')
    },
    async restart() {
      await self.stop()
      await self.start()
    },
    killSync: () => undefined,
    secretLiterals: () => [...(client?.secretLiterals() ?? []), ...(token ? [token] : [])],
  }
  return self
}
