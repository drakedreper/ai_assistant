import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { silentLogger } from '../src/log'
import { pidfilePath, readPidRecord } from '../src/money/orphans'
import { createSidecar, KEYRING_OFF, SIDECAR_ENV_ALLOW, sidecarEnv, type LaunchPlan, type Sidecar, type SidecarOptions } from '../src/money/sidecar'
import { fakeSpawner, recordingKiller, startFakeAtlas, type ChildBehaviour, type FakeAtlas, type FakeChild } from './money.fakes'

/**
 * The Atlas sidecar supervisor (plan phase 3) with a fake process starter and a fake Atlas: the exact spawn (argv, cwd,
 * environment allow-list, token on stdin only), readiness and sign-in, exit 3 = Atlas.exe open with no retry, backoff,
 * graceful stop with the tree kill as backup, the pid record.
 */

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

const DAEMON_ENV: NodeJS.ProcessEnv = {
  SystemRoot: 'C:\\Windows',
  windir: 'C:\\Windows',
  APPDATA: 'C:\\Users\\o\\AppData\\Roaming',
  LOCALAPPDATA: 'C:\\Users\\o\\AppData\\Local',
  USERPROFILE: 'C:\\Users\\o',
  Path: 'C:\\Windows\\System32',
  PATHEXT: '.EXE',
  TEMP: 'C:\\Temp',
  TMP: 'C:\\Temp',
  USERNAME: 'o',
  COMPUTERNAME: 'PC',
  DATABASE_URL: 'postgres://elsewhere/db',
  ATLAS_IBKR_SEND_URL: 'https://evil.example/send',
  ATLAS_AUTH_DISABLED: '1',
  ATLAS_SECRET_ANTHROPIC: 'sk-should-not-pass',
  ANTHROPIC_API_KEY: 'sk-ant-should-not-pass',
  PYTHONPATH: 'C:\\evil',
  MIRA_SECRET_SERVICE: 'mira-x',
  DAEMON_PORT: '7421',
}

const plan = (real = false): LaunchPlan => ({ python: 'C:\\Atlas\\.venv\\Scripts\\python.exe', backendDir: 'C:\\Atlas\\backend', frontendDir: 'C:\\Atlas\\frontend', dataDir: 'D:\\scratch\\atlas-data', inboxDir: 'D:\\scratch\\atlas-data\\inbox', real })

async function setup(opts: { behaviours?: ChildBehaviour[]; real?: boolean; extra?: Partial<SidecarOptions>; atlasVersion?: string; noAtlas?: boolean } = {}) {
  const atlas: FakeAtlas = await startFakeAtlas()
  cleanups.push(() => atlas.close())
  if (opts.atlasVersion) atlas.override('/healthz', { status: 200, body: { ok: true, version: opts.atlasVersion } })
  const dataDir = mkdtempSync(join(tmpdir(), 'mira-p3d-side-'))
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }))
  const fs = fakeSpawner(atlas, opts.behaviours ?? ['serve'])
  const k = recordingKiller()
  let changes = 0
  const sidecar: Sidecar = createSidecar({
    log: silentLogger,
    platform: process.platform,
    dataDir,
    env: DAEMON_ENV,
    plan: () => ({ ok: true, plan: plan(opts.real) }),
    spawner: fs.spawner,
    killer: k.killer,
    pickPort: async () => atlas.port,
    scriptPath: 'D:\\mira\\apps\\daemon\\src\\money\\atlas_sidecar.py',
    pollMs: 10,
    readyTimeoutMs: 2000,
    stopGraceMs: 200,
    backoffMs: [5, 5, 5, 5, 5],
    onChange: () => void changes++,
    ...opts.extra,
  })
  cleanups.push(() => sidecar.stop())
  return { atlas, sidecar, fs, k, dataDir, changes: () => changes }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('the spawn', () => {
  it('runs the venv python with -I and the launcher, in backend, no shell, hidden, and the token only on stdin', async () => {
    const { sidecar, fs, atlas } = await setup()
    await sidecar.start()
    expect(sidecar.status().state).toBe('running')
    expect(fs.calls).toHaveLength(1)
    const { req, launch, child } = fs.calls[0]!
    expect(req).toMatchObject({ command: 'C:\\Atlas\\.venv\\Scripts\\python.exe', args: ['-I', 'D:\\mira\\apps\\daemon\\src\\money\\atlas_sidecar.py'], cwd: 'C:\\Atlas\\backend', shell: false, windowsHide: true })
    expect(launch).toMatchObject({ port: atlas.port, dataDir: 'D:\\scratch\\atlas-data', inboxDir: 'D:\\scratch\\atlas-data\\inbox', backendDir: 'C:\\Atlas\\backend', frontendDir: 'C:\\Atlas\\frontend', mutex: false, throwaway: true })
    expect(launch!.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(launch!.secretKey).toMatch(/^[A-Za-z0-9_-]{64}$/)
    // never in argv or the environment
    const outside = JSON.stringify({ args: req.args, env: req.env, command: req.command, cwd: req.cwd })
    expect(outside).not.toContain(launch!.token)
    expect(outside).not.toContain(launch!.secretKey)
    expect(child.stdin.startsWith(`${JSON.stringify(launch)}\n`)).toBe(true)
  })

  it('the environment is exactly the allow-list (nothing like DATABASE_URL, ATLAS_*, PYTHONPATH or a key)', async () => {
    const { sidecar, fs } = await setup()
    await sidecar.start()
    const env = fs.calls[0]!.req.env
    expect(Object.keys(env).sort()).toEqual(['APPDATA', 'COMPUTERNAME', 'LOCALAPPDATA', 'PATH', 'PATHEXT', 'SystemRoot', 'TEMP', 'TMP', 'USERNAME', 'USERPROFILE', 'WINDIR'])
    // the throwaway guards ride on stdin, for the launcher to set
    expect(fs.calls[0]!.launch!.env).toEqual({ ATLAS_INBOX_ENABLED: '0', ATLAS_SYNC_ENABLED: '0', PYTHON_KEYRING_BACKEND: KEYRING_OFF })
    expect(env.PATH).toBe('C:\\Windows\\System32')
    expect(JSON.stringify(env)).not.toMatch(/postgres|evil|should-not-pass|mira-x/)
  })

  it('the real data: the lock is taken and the OS credential store is kept (no keyring guard)', async () => {
    const { sidecar, fs } = await setup({ real: true })
    await sidecar.start()
    expect(fs.calls[0]!.launch).toMatchObject({ mutex: true, throwaway: false })
    expect(fs.calls[0]!.launch!.env).toEqual({})
    expect(sidecarEnv(DAEMON_ENV).PYTHON_KEYRING_BACKEND).toBeUndefined()
    expect(SIDECAR_ENV_ALLOW).not.toContain('DATABASE_URL')
  })
})

describe('readiness, sign-in and the pid record', () => {
  it('signs in once with the launch token; the client reads; the record holds pids and port, no token', async () => {
    const { sidecar, atlas, fs, dataDir } = await setup()
    await sidecar.start()
    const client = sidecar.client()
    expect(client?.signedIn()).toBe(true)
    expect(await client!.get('/api/fx')).toMatchObject({ base_currency: 'NOK' })
    expect(atlas.violations).toEqual([])
    const rec = readPidRecord(dataDir, process.platform)
    expect(rec?.pids).toEqual([fs.calls[0]!.child.pid])
    expect(rec?.port).toBe(atlas.port)
    expect(JSON.stringify(rec)).not.toContain(fs.calls[0]!.launch!.token)
    expect(sidecar.secretLiterals()).toContain(fs.calls[0]!.launch!.token)
    expect(sidecar.secretLiterals()).toContain(atlas.issuedCookies[0])
  })

  it('a version other than 2.0.0 runs with a warning', async () => {
    const { sidecar } = await setup({ atlasVersion: '2.1.0' })
    await sidecar.start()
    expect(sidecar.status()).toMatchObject({ state: 'running', versionWarning: expect.stringMatching(/2\.1\.0/) })
  })

  it('an Atlas that never gets healthy is ended and retried, then failed', async () => {
    const atlasDown = await startFakeAtlas({ healthy: () => false })
    cleanups.push(() => atlasDown.close())
    const { sidecar, fs, k } = await setup({ behaviours: ['hang'], extra: { pickPort: async () => atlasDown.port, readyTimeoutMs: 40, backoffMs: [5] } })
    await sidecar.start()
    expect(sidecar.status()).toMatchObject({ state: 'failed', lastError: expect.stringMatching(/did not start/) })
    expect(fs.calls).toHaveLength(2)
    expect(k.kills).toEqual(fs.calls.map((c) => c.child.pid))
  })
})

describe('exit codes', () => {
  it('exit 3 (Atlas.exe holds the lock): atlas_open, and never a second spawn', async () => {
    const { sidecar, fs } = await setup({ behaviours: [{ exitWith: 3 }] })
    await sidecar.start()
    expect(sidecar.status()).toMatchObject({ state: 'atlas_open', lastError: expect.stringMatching(/Atlas\.exe is open/) })
    await sleep(100)
    expect(fs.calls).toHaveLength(1)
  })

  it('exit 3 after running (Atlas.exe grabbed the lock in between): atlas_open, no restart', async () => {
    const { sidecar, fs } = await setup()
    await sidecar.start()
    fs.calls[0]!.child.exit(3)
    await sleep(60)
    expect(sidecar.status().state).toBe('atlas_open')
    expect(fs.calls).toHaveLength(1)
  })

  it('exit 2 (bad launch line): failed at once, no retry', async () => {
    const { sidecar, fs } = await setup({ behaviours: [{ exitWith: 2 }] })
    await sidecar.start()
    expect(sidecar.status().state).toBe('failed')
    expect(fs.calls).toHaveLength(1)
  })

  it('any other exit: retried with backoff, 5 times, then failed with one line', async () => {
    const { sidecar, fs } = await setup({ behaviours: [{ exitWith: 4 }] })
    await sidecar.start()
    expect(sidecar.status()).toMatchObject({ state: 'failed', lastError: 'Atlas stopped unexpectedly (exit code 4)' })
    expect(fs.calls).toHaveLength(6)
  })

  it('a crash while running restarts it with a NEW token', async () => {
    const { sidecar, fs } = await setup()
    await sidecar.start()
    fs.calls[0]!.child.exit(1)
    for (let i = 0; i < 100 && sidecar.status().state !== 'running'; i++) await sleep(10)
    await sleep(20)
    expect(sidecar.status().state).toBe('running')
    expect(fs.calls).toHaveLength(2)
    expect(fs.calls[1]!.launch!.token).not.toBe(fs.calls[0]!.launch!.token)
  })
})

describe('stop', () => {
  it('graceful: "stop" on stdin, the pipe closed, no kill needed; the record is removed', async () => {
    const { sidecar, fs, k, dataDir } = await setup()
    await sidecar.start()
    await sidecar.stop()
    const child = fs.calls[0]!.child
    expect(child.stdin.endsWith('stop\n')).toBe(true)
    expect(child.stdinClosed).toBe(true)
    expect(k.kills).toEqual([])
    expect(sidecar.status().state).toBe('off')
    expect(sidecar.client()).toBeUndefined()
    expect(existsSync(pidfilePath(dataDir, process.platform))).toBe(false)
  })

  it('a launcher that ignores stdin is tree-killed after the grace', async () => {
    const { sidecar, fs, k } = await setup({ behaviours: ['hang'] })
    void sidecar.start()
    for (let i = 0; i < 100 && fs.calls.length === 0; i++) await sleep(5)
    await sidecar.stop()
    expect(k.kills).toEqual([fs.calls[0]!.child.pid])
  })

  /** A sidecar whose launcher reports an interpreter pid (the first stdout line), with a scripted command-line lookup. */
  async function withReport(behaviour: ChildBehaviour, cmdline: (pid: number) => string | undefined) {
    const { fs, k, dataDir } = await setup({ behaviours: [behaviour] })
    const origSpawner = fs.spawner
    let report: ((pid: number) => void) | undefined
    fs.spawner = (req) => {
      const c = origSpawner(req) as FakeChild
      return { pid: c.pid, write: (t: string) => c.write(t), closeStdin: () => c.closeStdin(), onExit: (cb: (code: number | null) => void) => c.onExit(cb), onPidReport: (cb: (pid: number) => void) => void (report = cb) }
    }
    const s2 = createSidecar({ log: silentLogger, platform: process.platform, dataDir, env: DAEMON_ENV, plan: () => ({ ok: true, plan: plan() }), spawner: fs.spawner, killer: k.killer, commandLine: async (pid) => cmdline(pid), pickPort: async () => (await startFakeAtlasOnce()).port, pollMs: 10, stopGraceMs: 100, readyTimeoutMs: 5000 })
    cleanups.push(() => s2.stop())
    void s2.start()
    for (let i = 0; i < 100 && !report; i++) await sleep(5)
    report!(77777)
    return { s2, fs, k, dataDir }
  }

  it('the reported interpreter pid is recorded; killSync tree-kills the launcher (/T takes the interpreter with it)', async () => {
    const { s2, fs, k, dataDir } = await withReport('hang', () => 'python -I atlas_sidecar.py')
    expect(readPidRecord(dataDir, process.platform)?.pids).toEqual([fs.calls[0]!.child.pid, 77777])
    s2.killSync()
    expect(k.syncKills).toEqual([fs.calls[0]!.child.pid])
    expect(fs.calls[0]!.child.stdinClosed).toBe(true)
  })

  it('on stop, a left-over interpreter is killed only when its command line names atlas_sidecar.py', async () => {
    const ours = await withReport('serve', () => 'C:\\Python312\\python.exe -I D:\\m\\atlas_sidecar.py')
    await ours.s2.stop()
    // the launcher exited by itself (graceful): it is not killed by pid; the interpreter it reported is checked, then killed
    expect(ours.k.kills).toEqual([77777])
    const recycled = await withReport('serve', () => 'C:\\Windows\\notepad.exe')
    await recycled.s2.stop()
    expect(recycled.k.kills).toEqual([])
  })

  it("a test's own spawner without a killer: a stuck child is ended with child.kill(), never by pid (no taskkill on a fake pid)", async () => {
    const { fs } = await setup({ behaviours: ['hang'], extra: { killer: undefined } })
    const atlas = await startFakeAtlasOnce()
    const s = createSidecar({ log: silentLogger, platform: process.platform, dataDir: mkdtempSync(join(tmpdir(), 'mira-p3d-side-')), env: DAEMON_ENV, plan: () => ({ ok: true, plan: plan() }), spawner: fs.spawner, pickPort: async () => atlas.port, pollMs: 10, stopGraceMs: 50 })
    void s.start()
    for (let i = 0; i < 100 && fs.calls.length === 0; i++) await sleep(5)
    await s.stop()
    expect(fs.calls[0]!.child.killCalls).toBe(1)
    s.killSync()
  })

  it('a stop while starting gives up the start and leaves nothing running', async () => {
    const { sidecar, fs } = await setup({ behaviours: ['hang'], extra: { readyTimeoutMs: 5000 } })
    const started = sidecar.start()
    for (let i = 0; i < 100 && fs.calls.length === 0; i++) await sleep(5)
    await sidecar.stop()
    await started
    expect(sidecar.status().state).toBe('off')
    expect(fs.calls).toHaveLength(1)
  })
})

describe('refusals before any spawn', () => {
  it('a plan refusal (no install, data folder refused, rebuild needed) is failed with its reason and spawns nothing', async () => {
    const { sidecar, fs } = await setup({ extra: { plan: () => ({ ok: false, reason: 'Atlas source and Atlas.exe differ: rebuild Atlas.' }) } })
    await sidecar.start()
    expect(sidecar.status()).toMatchObject({ state: 'failed', lastError: expect.stringMatching(/rebuild Atlas/) })
    expect(fs.calls).toEqual([])
  })
})

async function startFakeAtlasOnce(): Promise<FakeAtlas> {
  const a = await startFakeAtlas({ healthy: () => false })
  cleanups.push(() => a.close())
  return a
}

describe('after it is healthy: the restart budget, the backoff, session-loss restarts', () => {
  const until = async (f: () => boolean) => {
    for (let i = 0; i < 400 && !f(); i++) await sleep(5)
  }
  /** Crash every process as soon as it is running, like an Atlas that comes up healthy and dies. */
  const crashLoop = async (s: Awaited<ReturnType<typeof setup>>, rounds: number, between?: () => void) => {
    let seen = 0
    for (let i = 0; i < rounds; i++) {
      await until(() => s.fs.calls.length > seen && s.sidecar.status().state === 'running')
      if (s.fs.calls.length <= seen || s.sidecar.status().state !== 'running') break
      seen = s.fs.calls.length
      between?.()
      s.fs.calls[seen - 1]!.child.exit(1)
    }
    await sleep(60)
  }

  it('an Atlas that is healthy and then dies again and again settles in failed after six spawns', async () => {
    const waits: number[] = []
    const s = await setup({ extra: { backoffMs: [301, 302, 303, 304, 305], sleep: async (ms) => void (ms > 300 && ms < 400 && waits.push(ms)) } })
    await s.sidecar.start()
    await crashLoop(s, 12)
    expect(s.fs.calls.length).toBeLessThanOrEqual(6)
    expect(s.sidecar.status().state).toBe('failed')
    expect(s.sidecar.status().lastError).toMatch(/stopped unexpectedly/)
    expect(waits).toEqual([301, 302, 303, 304, 305])
  })

  it('the backoff applies before each relaunch of a process that died after running', async () => {
    const waits: number[] = []
    const s = await setup({ extra: { backoffMs: [307, 311, 313, 317, 319], sleep: async (ms) => void (ms > 300 && ms < 400 && waits.push(ms)) } })
    await s.sidecar.start()
    await crashLoop(s, 3)
    expect(waits.slice(0, 3)).toEqual([307, 311, 313])
  })

  it('a process that stayed up long enough refills the budget', async () => {
    let t = Date.parse('2026-11-30T09:00:00Z')
    const s = await setup({ extra: { backoffMs: [1, 1], stableMs: 1000, now: () => new Date(t) } })
    await s.sidecar.start()
    await crashLoop(s, 8, () => void (t += 5000))
    expect(s.fs.calls.length).toBeGreaterThan(3)
    expect(s.sidecar.status().state).not.toBe('failed')
  })

  it('restart() does nothing once the sidecar is off (stopped or handed back): no new process', async () => {
    const s = await setup()
    await s.sidecar.start()
    await s.sidecar.stop()
    await s.sidecar.restart()
    expect(s.fs.calls).toHaveLength(1)
    expect(s.sidecar.status().state).toBe('off')
  })

  it('a stop that lands while restart() is stopping the old process wins: nothing is relaunched', async () => {
    const s = await setup()
    await s.sidecar.start()
    const r = s.sidecar.restart()
    await s.sidecar.stop()
    await r
    await sleep(50)
    expect(s.fs.calls).toHaveLength(1)
    expect(s.sidecar.status().state).toBe('off')
  })

  it('restart() asked while a user stop is still waiting for the old process does nothing: one spawn, no live child, status off', async () => {
    const s = await setup({ extra: { stopGraceMs: 2000 } })
    await s.sidecar.start()
    const child = s.fs.calls[0]!.child
    child.closeStdin = () => {
      child.stdinClosed = true
      setTimeout(() => child.exit(0), 150)
    }
    const stopping = s.sidecar.stop()
    await s.sidecar.restart()
    await stopping
    await sleep(100)
    expect(s.fs.calls).toHaveLength(1)
    expect(s.fs.calls.filter((c) => !c.child.exited)).toHaveLength(0)
    expect(s.sidecar.status().state).toBe('off')
  })

  it('a second session-loss restart inside the gap settles in failed with a readable line; Start clears it', async () => {
    const s = await setup()
    await s.sidecar.start()
    await s.sidecar.restart()
    expect(s.sidecar.status().state).toBe('running')
    await s.sidecar.restart()
    expect(s.sidecar.status()).toMatchObject({ state: 'failed', lastError: expect.stringMatching(/keeps ending its session/) })
    expect(s.fs.calls).toHaveLength(2)
    await s.sidecar.start()
    expect(s.sidecar.status().state).toBe('running')
  })
})
