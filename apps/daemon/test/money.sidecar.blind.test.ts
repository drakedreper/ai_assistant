import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MoneyRoutes } from '@ai-assistant/shared'
import { createLogger } from '../src/log'
import { parseMoneyConfig } from '../src/money/config'
import { makeDaemon, makeTmp, type TestDaemon } from './helpers'
import { allStrings, findArgv, findProp, makeFakeAtlasHome, makeRecordingSpawner, stdinPayload, until, wait, type FakeChild, type SpawnRecord } from './money.blind.fakes'

/**
 * BLIND tests (contracts only: the phase 3 design, features.ts, the shared money schemas, CLAUDE.md invariants) for the
 * Atlas sidecar supervisor, through the public seams: makeDaemon with Money on, a fake spawner (nothing is spawned), real
 * HTTP, the snapshot, the logger sink and the SQLite file. Nothing here touches %APPDATA%\Atlas or the Credential Manager.
 *
 * Assumptions about the spawner seam (the design fixes the facts, not the call shape): the spawner is called with the
 * command, a fixed argv, and options holding env, cwd, shell and windowsHide somewhere in its arguments, and returns a
 * ChildProcess-like object (stdin, stdout, stderr, pid, kill, 'exit' and 'close' events). The one-line JSON
 * { port, token, secretKey, dataDir, inboxDir } goes to the child's stdin.
 */

const ENV_ALLOWLIST = ['SYSTEMROOT', 'WINDIR', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP', 'PATH', 'PATHEXT', 'USERNAME', 'COMPUTERNAME']
const CANARIES: Record<string, string> = {
  DATABASE_URL: 'postgres://canary-db/evil',
  ATLAS_IBKR_SEND_URL: 'http://canary.example/send',
  ATLAS_IBKR_STMT_URL: 'http://canary.example/stmt',
  ATLAS_SECRET_IBKR: 'canary-flex-token',
  ATLAS_ANTHROPIC_API_KEY: 'sk-ant-canary-0000000000000000',
  ATLAS_ENABLEBANKING_API: 'http://canary.example/bank',
  // Integrator (Wave 1, batch 2): these two were '1', which matched the digit in the repo path ('D:\Athena 12') inside the
  // script argument. Distinctive values keep the leak check meaningful; the key check below still refuses the names.
  ATLAS_AUTH_DISABLED: 'canary-auth-disabled-q7w3',
  ATLAS_HEADLESS: 'canary-headless-z5k8',
  PYTHONPATH: 'C:\\canary\\pythonpath',
  ANTHROPIC_API_KEY: 'sk-ant-canary-1111111111111111',
  CLAUDE_CODE_OAUTH_TOKEN: 'canary-oauth-token-2222',
}

const saved: Record<string, string | undefined> = {}
beforeEach(() => {
  for (const [k, v] of Object.entries(CANARIES)) {
    saved[k] = process.env[k]
    process.env[k] = v
  }
})

const open: TestDaemon[] = []
const cleanups: Array<() => void> = []
afterEach(async () => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  for (const d of open.splice(0)) await d.cleanup()
  for (const c of cleanups.splice(0)) c()
})

interface Rig {
  d: TestDaemon
  spawns: SpawnRecord[]
  home: string
  lines: string[]
  dbFile: string
  dataDir: string
}

async function rig(opts: { homeFolder?: string; distSame?: boolean; enabled?: boolean; container?: boolean; onSpawn?: (c: FakeChild, n: number) => void; atlasHome?: string | undefined } = {}): Promise<Rig> {
  const home = makeFakeAtlasHome(opts.distSame === undefined ? {} : { distSame: opts.distSame })
  cleanups.push(home.cleanup)
  const data = makeTmp('money-sidecar-data-')
  cleanups.push(data.cleanup)
  const { spawner, spawns } = makeRecordingSpawner(opts.onSpawn)
  const lines: string[] = []
  const atlasHome = 'atlasHome' in opts ? opts.atlasHome : (opts.homeFolder ?? home.dir)
  const dbFile = join(data.dir, 'app.db')
  const d = await makeDaemon({
    dataDir: data.dir,
    config: {
      dbFile,
      ...(opts.container ? { containerMode: true } : {}),
      money: { defaultOn: opts.container ? false : (opts.enabled ?? true), containerRefused: opts.container ?? false, ...(atlasHome ? { atlasHome } : {}) },
    },
    log: createLogger({ level: 'debug', sink: (l) => void lines.push(l) }),
    money: { enabled: opts.enabled ?? true, spawner: spawner as never },
  })
  open.push(d)
  return { d, spawns, home: home.dir, lines, dbFile, dataDir: data.dir }
}

async function started(r: Rig, n = 1): Promise<SpawnRecord> {
  await r.d.daemon.features.money.start()
  expect(await until(() => r.spawns.length >= n)).toBe(true)
  return r.spawns[n - 1] as SpawnRecord
}

function moneyState(r: Rig): string | undefined {
  return r.d.daemon.ctx.snapshots.settings().money?.state
}

/** Everything a database file (and its -wal / -shm) holds, as text. */
function dbText(r: Rig): string {
  let out = ''
  for (const f of readdirSync(r.dataDir)) if (/\.db(-wal|-shm)?$/.test(f)) out += readFileSync(join(r.dataDir, f)).toString('latin1')
  return out
}

describe('sidecar spawn: fixed argv, no shell, no inherited environment', () => {
  it('Money on with a valid ATLAS_HOME spawns exactly one sidecar at start', async () => {
    const r = await rig()
    await started(r)
    await wait(100)
    expect(r.spawns.length).toBe(1)
  })

  it('runs the venv python of ATLAS_HOME with -I and the daemon-owned launcher script', async () => {
    const r = await rig()
    const s = await started(r)
    const strings = allStrings(s.args)
    expect(strings.some((x) => x.replace(/\//g, '\\').toLowerCase().endsWith('.venv\\scripts\\python.exe'))).toBe(true)
    expect(findArgv(s.args)).toContain('-I')
    expect(findArgv(s.args).some((a) => a.endsWith('atlas_sidecar.py'))).toBe(true)
  })

  it('never uses a shell', async () => {
    const r = await rig()
    const s = await started(r)
    const shell = findProp(s.args, 'shell')
    expect(shell === undefined || shell === false).toBe(true)
  })

  it('hides the console window', async () => {
    const r = await rig()
    const s = await started(r)
    expect(findProp(s.args, 'windowsHide')).toBe(true)
  })

  it('starts in ATLAS_HOME\\backend', async () => {
    const r = await rig()
    const s = await started(r)
    const cwd = String(findProp(s.args, 'cwd') ?? '').replace(/\//g, '\\').toLowerCase()
    expect(cwd.endsWith('\\backend')).toBe(true)
    expect(cwd.startsWith(r.home.replace(/\//g, '\\').toLowerCase())).toBe(true)
  })

  it('the argv is fixed: no token, no secret key, no port, no data path and nothing from the environment in it', async () => {
    const r = await rig()
    const s = await started(r)
    const argv = findArgv(s.args).join('\u0001')
    const p = stdinPayload(s.child)
    expect(argv.length).toBeGreaterThan(0)
    for (const v of Object.values(CANARIES)) expect(argv).not.toContain(v)
    if (p) for (const k of ['token', 'secretKey']) expect(argv).not.toContain(String(p[k]))
    expect(argv).not.toMatch(/token|secret/i)
  })

  it('hands the spawner an explicit environment (not the daemon\'s own)', async () => {
    const r = await rig()
    const s = await started(r)
    const env = findProp(s.args, 'env')
    expect(env && typeof env === 'object').toBe(true)
  })

  it('the environment holds only the Windows allowlist keys', async () => {
    const r = await rig()
    const s = await started(r)
    const env = (findProp(s.args, 'env') ?? {}) as Record<string, unknown>
    const extra = Object.keys(env).filter((k) => !ENV_ALLOWLIST.includes(k.toUpperCase()))
    expect(extra).toEqual([])
  })

  it('no inherited ATLAS_*, DATABASE_URL, PYTHONPATH, API key or OAuth token reaches the child', async () => {
    const r = await rig()
    const s = await started(r)
    const text = JSON.stringify(allStrings(s.args))
    for (const [k, v] of Object.entries(CANARIES)) {
      expect([k, text.includes(v)]).toEqual([k, false])
    }
    const env = (findProp(s.args, 'env') ?? {}) as Record<string, unknown>
    expect(Object.keys(env).filter((k) => /^ATLAS_|^DATABASE_URL$|^PYTHON|^ANTHROPIC|^CLAUDE/i.test(k))).toEqual([])
  })

  it('no secret is passed in the environment at all (the token and key are not env values)', async () => {
    const r = await rig()
    const s = await started(r)
    const p = stdinPayload(s.child)
    const env = JSON.stringify(findProp(s.args, 'env') ?? {})
    expect(p).toBeDefined()
    expect(env).not.toContain(String(p?.token))
    expect(env).not.toContain(String(p?.secretKey))
  })
})

describe('sidecar token: 32 random bytes per launch, on stdin only, never stored or logged', () => {
  it('the first line on stdin is JSON with port, token, secretKey, dataDir and inboxDir', async () => {
    const r = await rig()
    const s = await started(r)
    expect(await until(() => stdinPayload(s.child) !== undefined)).toBe(true)
    const p = stdinPayload(s.child) as Record<string, unknown>
    expect(typeof p.port).toBe('number')
    expect(p.port).not.toBe(7421)
    expect(typeof p.token).toBe('string')
    expect(typeof p.secretKey).toBe('string')
    expect(typeof p.dataDir).toBe('string')
    expect(typeof p.inboxDir).toBe('string')
  })

  it('the token carries at least 32 bytes of randomness', async () => {
    const r = await rig()
    const s = await started(r)
    await until(() => stdinPayload(s.child) !== undefined)
    const token = String(stdinPayload(s.child)?.token)
    expect(token.length).toBeGreaterThanOrEqual(43)
    expect(new Set(token).size).toBeGreaterThan(10)
  })

  it('a second launch gets a new token and a new secret key', async () => {
    const r = await rig()
    const s1 = await started(r)
    await until(() => stdinPayload(s1.child) !== undefined)
    await r.d.call(MoneyRoutes.moneySettings, { method: 'PUT', json: { enabled: false } })
    await wait(50)
    await r.d.call(MoneyRoutes.moneySettings, { method: 'PUT', json: { enabled: true } })
    await r.d.daemon.features.money.start()
    expect(await until(() => r.spawns.length >= 2)).toBe(true)
    const s2 = r.spawns[1] as SpawnRecord
    await until(() => stdinPayload(s2.child) !== undefined)
    const a = stdinPayload(s1.child) as Record<string, unknown>
    const b = stdinPayload(s2.child) as Record<string, unknown>
    expect(b.token).not.toBe(a.token)
    expect(b.secretKey).not.toBe(a.secretKey)
  })

  it('the token and secret key are in no log line, snapshot, settings, status or audit trail', async () => {
    const r = await rig()
    const s = await started(r)
    await until(() => stdinPayload(s.child) !== undefined)
    const p = stdinPayload(s.child) as Record<string, unknown>
    const secrets = [String(p.token), String(p.secretKey)]
    const status = await r.d.call(MoneyRoutes.moneyStatus)
    const surfaces = [r.lines.join('\n'), JSON.stringify(r.d.daemon.ctx.snapshots.build()), JSON.stringify(r.d.daemon.ctx.snapshots.settings()), await status.text(), JSON.stringify(r.d.daemon.ctx.snapshots.build().settings.audit)]
    for (const sec of secrets) for (const t of surfaces) expect(t).not.toContain(sec)
  })

  it('the token and secret key are in no database row or file (kv, audit, replay)', async () => {
    const r = await rig()
    const s = await started(r)
    await until(() => stdinPayload(s.child) !== undefined)
    const p = stdinPayload(s.child) as Record<string, unknown>
    await r.d.call(MoneyRoutes.moneyRefresh, { method: 'POST', json: {} })
    await wait(100)
    const text = dbText(r)
    expect(text.length).toBeGreaterThan(0)
    expect(text).not.toContain(String(p.token))
    expect(text).not.toContain(String(p.secretKey))
  })
})

describe('sidecar isolation: tests never touch the owner\'s Atlas folders, inbox, sync or keyring', () => {
  it('the data and inbox folders handed to the sidecar are not %APPDATA%\\Atlas or %USERPROFILE%\\Atlas\\Inbox', async () => {
    const r = await rig()
    const s = await started(r)
    await until(() => stdinPayload(s.child) !== undefined)
    const p = stdinPayload(s.child) as Record<string, string>
    const norm = (x: string) => x.replace(/\//g, '\\').toLowerCase()
    const realData = process.env.APPDATA ? norm(join(process.env.APPDATA, 'Atlas')) : undefined
    const realInbox = process.env.USERPROFILE ? norm(join(process.env.USERPROFILE, 'Atlas')) : undefined
    if (realData) expect(norm(p.dataDir ?? '').startsWith(realData)).toBe(false)
    if (realInbox) expect(norm(p.inboxDir ?? '').startsWith(realInbox)).toBe(false)
    expect(norm(p.dataDir ?? '')).not.toMatch(/\\appdata\\roaming\\atlas/)
  })

  it('a non-production launch turns inbox and sync off and the keyring backend to the failing one (stdin or env)', async () => {
    const r = await rig()
    const s = await started(r)
    await until(() => stdinPayload(s.child) !== undefined)
    const both = JSON.stringify(stdinPayload(s.child)) + JSON.stringify(findProp(s.args, 'env') ?? {})
    expect(both).toMatch(/ATLAS_INBOX_ENABLED["']?\s*:\s*["']?(0|false)/i)
    expect(both).toMatch(/ATLAS_SYNC_ENABLED["']?\s*:\s*["']?(0|false)/i)
    expect(both).toMatch(/PYTHON_KEYRING_BACKEND["']?\s*:\s*["']keyring\.backends\.fail\.Keyring/)
  })

  it('never uses the exe headless mode (no ATLAS_HEADLESS, no Atlas.exe)', async () => {
    const r = await rig()
    const s = await started(r)
    const text = JSON.stringify(allStrings(s.args)).toLowerCase()
    expect(text).not.toContain('atlas_headless')
    expect(text).not.toContain('atlas.exe')
    expect(text).not.toContain('headless.json')
  })
})

describe('sidecar output: stdout and stderr are drained and dropped', () => {
  it('text the child prints (a trace with a path and a description) reaches no log, snapshot or status', async () => {
    const r = await rig()
    const s = await started(r)
    s.child.stdout.write('INFO Traceback C:\\Users\\drake\\AppData\\Roaming\\Atlas\\atlas.db description=SECRET-GROCERY-123\n')
    s.child.stderr.write('ERROR boom SECRET-GROCERY-456 token=abcdefabcdefabcdefabcdef\n')
    await wait(150)
    const text = [r.lines.join('\n'), JSON.stringify(r.d.daemon.ctx.snapshots.build()), JSON.stringify(r.d.daemon.ctx.snapshots.settings())].join('\n')
    expect(text).not.toContain('SECRET-GROCERY')
    expect(text).not.toContain('atlas.db')
  })

  it('a flood on stdout does not stall the daemon (the pipe is drained)', async () => {
    const r = await rig()
    const s = await started(r)
    for (let i = 0; i < 2000; i++) s.child.stdout.write('x'.repeat(1000))
    await wait(100)
    expect((await r.d.call(MoneyRoutes.moneyStatus)).status).toBe(200)
  })

  it('the exit code, not the output, is what the log may carry', async () => {
    const r = await rig({ onSpawn: (c) => c.exit(3) })
    await started(r)
    await wait(150)
    expect(r.lines.join('\n')).not.toMatch(/Traceback/)
  })
})

describe('mutex: exit 3 means Atlas.exe is open', () => {
  it('maps to the atlas_open state', async () => {
    const r = await rig({ onSpawn: (c) => c.exit(3) })
    await started(r)
    expect(await until(() => moneyState(r) === 'atlas_open')).toBe(true)
  })

  it('causes no restart and no second spawn, even after time passes', async () => {
    const r = await rig({ onSpawn: (c) => c.exit(3) })
    await started(r)
    await until(() => moneyState(r) === 'atlas_open')
    r.d.clock.advance(5 * 60_000)
    await wait(400)
    expect(r.spawns.length).toBe(1)
  })

  it('a refresh while atlas_open does not spawn again and does not read from a stale address', async () => {
    const r = await rig({ onSpawn: (c) => c.exit(3) })
    await started(r)
    await until(() => moneyState(r) === 'atlas_open')
    await r.d.call(MoneyRoutes.moneyRefresh, { method: 'POST', json: {} })
    await wait(150)
    expect(r.spawns.length).toBe(1)
  })

  it('the status says atlas_open (the user is told to close Atlas.exe) and the sample finance stays', async () => {
    const r = await rig({ onSpawn: (c) => c.exit(3) })
    await started(r)
    await until(() => moneyState(r) === 'atlas_open')
    const res = await r.d.call(MoneyRoutes.moneyStatus)
    expect(((await res.json()) as { state: string }).state).toBe('atlas_open')
    expect(r.d.daemon.ctx.snapshots.build().finance.connected).toBe(false)
  })

  it('another crash (exit 1) is retried at most with a backoff, never in a tight loop', async () => {
    const r = await rig({ onSpawn: (c) => c.exit(1) })
    await started(r)
    await wait(500)
    expect(r.spawns.length).toBeLessThanOrEqual(2)
    expect(moneyState(r)).not.toBe('running')
  })

  it('never spawns more than six times however long it keeps crashing', async () => {
    const r = await rig({ onSpawn: (c) => c.exit(1) })
    await started(r)
    for (let i = 0; i < 8; i++) {
      r.d.clock.advance(60_000)
      await wait(60)
    }
    expect(r.spawns.length).toBeLessThanOrEqual(6)
  })
})

describe('shutdown: no orphan sidecar', () => {
  it('stopping the daemon asks the child to stop (a stop line or the end of stdin) or kills it', async () => {
    const r = await rig()
    const s = await started(r)
    await until(() => stdinPayload(s.child) !== undefined)
    await r.d.daemon.features.money.stop()
    const asked = s.child.stdinEnded() || /(^|\n)stop(\n|$)/.test(s.child.stdinText()) || s.child.killCalls > 0
    expect(asked).toBe(true)
  })

  it('stop is bounded: it returns even when the child ignores the request', async () => {
    const r = await rig()
    await started(r)
    const t0 = Date.now()
    await r.d.daemon.features.money.stop()
    expect(Date.now() - t0).toBeLessThan(15_000)
  })

  it('switching Money off over HTTP stops the child the same way', async () => {
    const r = await rig()
    const s = await started(r)
    await until(() => stdinPayload(s.child) !== undefined)
    const res = await r.d.call(MoneyRoutes.moneySettings, { method: 'PUT', json: { enabled: false } })
    expect(res.status).toBe(200)
    expect(await until(() => s.child.stdinEnded() || /(^|\n)stop(\n|$)/.test(s.child.stdinText()) || s.child.killCalls > 0)).toBe(true)
    expect(r.d.daemon.features.money.enabled()).toBe(false)
  })

  it('the synchronous process-exit hook never throws, with or without a running child', async () => {
    const off = await rig({ enabled: false })
    expect(() => off.d.daemon.features.money.onProcessExit()).not.toThrow()
    const r = await rig()
    await started(r)
    expect(() => r.d.daemon.features.money.onProcessExit()).not.toThrow()
  })

  it('the process-exit hook leaves nothing to run: the child is killed or told to stop', async () => {
    const r = await rig()
    const s = await started(r)
    await until(() => stdinPayload(s.child) !== undefined)
    r.d.daemon.features.money.onProcessExit()
    const asked = s.child.killCalls > 0 || s.child.stdinEnded() || /(^|\n)stop(\n|$)/.test(s.child.stdinText())
    expect(asked).toBe(true)
  })

  it('no further spawn happens after stop (no restart of a stopped sidecar)', async () => {
    const r = await rig()
    const s = await started(r)
    await r.d.daemon.features.money.stop()
    s.child.exit(1)
    r.d.clock.advance(120_000)
    await wait(300)
    expect(r.spawns.length).toBe(1)
  })
})

describe('refusals: nothing is spawned', () => {
  it('Money off: a valid ATLAS_HOME alone starts nothing', async () => {
    const r = await rig({ enabled: false })
    await r.d.daemon.features.money.start()
    await wait(100)
    expect(r.spawns).toEqual([])
  })

  it('container mode: nothing is spawned even with a valid ATLAS_HOME and the option forced on', async () => {
    const r = await rig({ container: true })
    await r.d.daemon.features.money.start()
    await wait(100)
    expect(r.spawns).toEqual([])
  })

  it('no ATLAS_HOME: nothing is spawned and the settings say so without inventing a path', async () => {
    const r = await rig({ atlasHome: undefined })
    await r.d.daemon.features.money.start()
    await wait(100)
    expect(r.spawns).toEqual([])
    expect(r.d.daemon.ctx.snapshots.settings().money?.atlasHomeOk).toBe(false)
  })

  it('an ATLAS_HOME that does not exist: nothing is spawned, atlasHomeOk is false, the path is never echoed', async () => {
    const r = await rig({ homeFolder: 'C:\\no\\such\\atlas-secret-home' })
    await r.d.daemon.features.money.start()
    await wait(100)
    expect(r.spawns).toEqual([])
    const m = r.d.daemon.ctx.snapshots.settings().money
    expect(m?.atlasHomeOk).toBe(false)
    expect(JSON.stringify(r.d.daemon.ctx.snapshots.build().settings)).not.toContain('atlas-secret-home')
    expect(r.lines.join('\n')).not.toContain('atlas-secret-home')
  })

  it('a folder that is not an Atlas install (an empty folder) is refused', async () => {
    const empty = makeTmp('not-atlas-')
    cleanups.push(empty.cleanup)
    const r = await rig({ homeFolder: empty.dir })
    await r.d.daemon.features.money.start()
    await wait(100)
    expect(r.spawns).toEqual([])
    expect(r.d.daemon.ctx.snapshots.settings().money?.atlasHomeOk).toBe(false)
  })

  it('a good install reports atlasHomeOk true', async () => {
    const r = await rig()
    await r.d.daemon.features.money.start()
    expect(r.d.daemon.ctx.snapshots.settings().money?.atlasHomeOk).toBe(true)
  })

  it('Atlas source and the bundled Atlas.exe backend differ: refused with a visible failed state, nothing spawned', async () => {
    const r = await rig({ distSame: false })
    await r.d.daemon.features.money.start()
    await wait(150)
    expect(r.spawns).toEqual([])
    expect(moneyState(r)).toBe('failed')
    const err = r.d.daemon.ctx.snapshots.settings().money?.lastError ?? ''
    expect(err.length).toBeGreaterThan(0)
    expect(err.length).toBeLessThanOrEqual(300)
  })

  it('identical source and bundled backend are accepted', async () => {
    const r = await rig({ distSame: true })
    await started(r)
    expect(moneyState(r)).not.toBe('failed')
  })

  it('a spawner that throws is a failed state with a short message, never a daemon crash', async () => {
    const home = makeFakeAtlasHome()
    cleanups.push(home.cleanup)
    const lines: string[] = []
    const d = await makeDaemon({
      config: { money: { defaultOn: true, containerRefused: false, atlasHome: home.dir } },
      log: createLogger({ level: 'debug', sink: (l) => void lines.push(l) }),
      money: {
        enabled: true,
        spawner: (() => {
          throw new Error('spawn EPERM C:\\secret\\place')
        }) as never,
      },
    })
    open.push(d)
    await expect(Promise.resolve(d.daemon.features.money.start())).resolves.toBeUndefined()
    await wait(100)
    expect(d.daemon.ctx.snapshots.settings().money?.state).toBe('failed')
    expect((d.daemon.ctx.snapshots.settings().money?.lastError ?? '').length).toBeLessThanOrEqual(300)
    expect((await d.call(MoneyRoutes.moneyStatus)).status).toBe(200)
  })

  it('a relative ATLAS_HOME in the environment is refused by the parser, never echoed, and never reaches a spawner', () => {
    const bads = ['rel-secret-1', './rel-secret-2', '..' + String.fromCharCode(92) + 'rel-secret-3']
    for (const bad of bads) {
      const c = parseMoneyConfig({ ATLAS_HOME: bad }, 'win32')
      expect(c.atlasHome).toBeUndefined()
      expect(JSON.stringify(c)).not.toContain(JSON.stringify(bad).slice(1, -1))
    }
  })
})
