import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { adaptChild, defaultScriptPath, nodeSpawner, sidecarEnv, THROWAWAY_OVERRIDES, type LaunchLine, type SidecarChild } from '../src/money/sidecar'

/**
 * The launcher script itself (src/money/atlas_sidecar.py), run by a real Python with the real process starter, against a
 * FAKE uvicorn module in a fake backend folder (no Atlas, no network, no real data, no real Atlas lock: the lock tests use
 * a Local\MiraTest... name). Skipped when no Python 3 is found.
 */

function findPython(): string | undefined {
  const tries: Array<[string, string[]]> = process.platform === 'win32' ? [['py', ['-3']], ['python', []]] : [['python3', []], ['python', []]]
  for (const [cmd, pre] of tries) {
    const r = spawnSync(cmd, [...pre, '-c', 'import sys; print(sys.executable) if sys.version_info >= (3, 8) else None'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 })
    const exe = r.status === 0 ? r.stdout.trim() : ''
    if (exe && existsSync(exe)) return exe
  }
  return undefined
}
const PYTHON = findPython()

const FAKE_UVICORN = `
import json, os, time
class Config:
    def __init__(self, app, host, port, **kw):
        self.app, self.host, self.port, self.kw = app, host, port, kw
class Server:
    def __init__(self, config):
        self.config, self.should_exit, self.started = config, False, True
    def run(self):
        data = os.environ["ATLAS_DATA_DIR"]
        seen = {k: v for k, v in os.environ.items() if k.upper().startswith("ATLAS_") or k.upper() in ("DATABASE_URL", "PYTHON_KEYRING_BACKEND")}
        seen["_config"] = {"app": self.config.app, "host": self.config.host, "port": self.config.port, "kw": {k: repr(v) for k, v in self.config.kw.items()}}
        with open(os.path.join(data, "seen.json"), "w") as f:
            json.dump(seen, f)
        stuck = os.path.exists(os.path.join(data, "stuck"))
        while stuck or not self.should_exit:
            time.sleep(0.02)
        open(os.path.join(data, "shutdown-clean"), "w").close()
`

const roots: string[] = []
const children: Array<{ child: SidecarChild; exited: Promise<unknown> }> = []
afterEach(async () => {
  for (const c of children.splice(0)) {
    c.child.closeStdin()
    await Promise.race([c.exited, new Promise((r) => setTimeout(r, 8000))])
  }
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}, 30_000)

function world() {
  const root = mkdtempSync(join(tmpdir(), 'mira-p3d-launch-'))
  roots.push(root)
  const backend = join(root, 'backend')
  const data = join(root, 'data')
  mkdirSync(backend)
  mkdirSync(data)
  writeFileSync(join(backend, 'uvicorn.py'), FAKE_UVICORN)
  return { root, backend, data }
}

function launch(w: ReturnType<typeof world>, line: Partial<LaunchLine> & Record<string, unknown>, extraEnv: Record<string, string> = {}) {
  const env = { ...sidecarEnv(process.env), PYTHONPATH: 'C:\\evil', DATABASE_URL: 'sqlite:///elsewhere.db', ATLAS_IBKR_SEND_URL: 'https://evil.example/', ATLAS_AUTH_DISABLED: '1', ...extraEnv }
  const child = adaptChild(nodeSpawner({ command: PYTHON as string, args: ['-I', defaultScriptPath()], cwd: w.backend, env, shell: false, windowsHide: true }))
  let code: number | null | undefined
  const exited = new Promise<number | null>((r) => child.onExit((c) => r((code = c))))
  children.push({ child, exited })
  let pid: number | undefined
  child.onPidReport?.((p) => (pid = p))
  const full: LaunchLine = { port: 50001, token: randomBytes(32).toString('base64url'), secretKey: randomBytes(48).toString('base64url'), dataDir: w.data, inboxDir: join(w.data, 'inbox'), backendDir: w.backend, frontendDir: join(w.root, 'frontend'), mutex: false, throwaway: true, env: { ...THROWAWAY_OVERRIDES }, ...line } as LaunchLine
  child.write(`${JSON.stringify(full)}\n`)
  return { child, exited, full, code: () => code, pid: () => pid }
}

async function until(fn: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (fn()) return true
    await new Promise((r) => setTimeout(r, 25))
  }
  return fn()
}

describe.skipIf(!PYTHON)('atlas_sidecar.py (real Python, fake uvicorn)', () => {
  it('sets exactly Atlas\'s variables, drops inherited ATLAS_* and DATABASE_URL, binds 127.0.0.1 quietly, reports its pid', async () => {
    const w = world()
    const l = launch(w, {})
    expect(await until(() => existsSync(join(w.data, 'seen.json')), 15_000)).toBe(true)
    const seen = JSON.parse(readFileSync(join(w.data, 'seen.json'), 'utf8')) as Record<string, unknown>
    expect(seen).toMatchObject({
      ATLAS_DATA_DIR: w.data,
      ATLAS_INBOX_DIR: join(w.data, 'inbox'),
      ATLAS_DESKTOP_TOKEN: l.full.token,
      ATLAS_ALLOWED_HOSTS: '127.0.0.1:50001,localhost:50001',
      ATLAS_COOKIE_SECURE: '0',
      ATLAS_SECRET_KEY: l.full.secretKey,
      ATLAS_INBOX_ENABLED: '0',
      ATLAS_SYNC_ENABLED: '0',
      PYTHON_KEYRING_BACKEND: 'keyring.backends.fail.Keyring',
      _config: { app: 'main:app', host: '127.0.0.1', port: 50001, kw: { log_level: "'warning'", access_log: 'False', log_config: 'None' } },
    })
    expect(seen.DATABASE_URL).toBeUndefined()
    expect(seen.ATLAS_IBKR_SEND_URL).toBeUndefined()
    expect(seen.ATLAS_AUTH_DISABLED).toBeUndefined()
    expect(await until(() => l.pid() !== undefined, 5000)).toBe(true)
    // Atlas's log goes to its own data folder
    expect(existsSync(join(w.data, 'logs'))).toBe(true)
  })

  it('stops itself cleanly on end of stdin (the daemon closed the pipe or died): uvicorn shuts down, exit 0', async () => {
    const w = world()
    const l = launch(w, {})
    expect(await until(() => existsSync(join(w.data, 'seen.json')), 15_000)).toBe(true)
    l.child.closeStdin()
    expect(await until(() => l.code() !== undefined, 4000)).toBe(true)
    expect(l.code()).toBe(0)
    expect(existsSync(join(w.data, 'shutdown-clean'))).toBe(true)
  })

  it('a "stop" line does the same', async () => {
    const w = world()
    const l = launch(w, {})
    expect(await until(() => existsSync(join(w.data, 'seen.json')), 15_000)).toBe(true)
    l.child.write('stop\n')
    expect(await until(() => l.code() !== undefined, 4000)).toBe(true)
    expect(existsSync(join(w.data, 'shutdown-clean'))).toBe(true)
  })

  it('a server that will not stop is ended 5 s after end of stdin anyway', async () => {
    const w = world()
    writeFileSync(join(w.data, 'stuck'), '')
    const l = launch(w, {})
    expect(await until(() => existsSync(join(w.data, 'seen.json')), 15_000)).toBe(true)
    const t0 = Date.now()
    l.child.closeStdin()
    expect(await until(() => l.code() !== undefined, 9000)).toBe(true)
    expect(Date.now() - t0).toBeGreaterThan(4000)
    expect(existsSync(join(w.data, 'shutdown-clean'))).toBe(false)
  }, 20_000)

  it('a bad launch line exits 2 before touching anything', async () => {
    const w = world()
    const l = launch(w, { token: 'short' })
    expect(await l.exited).toBe(2)
    expect(existsSync(join(w.data, 'seen.json'))).toBe(false)
  })

  it('the real data keeps the OS credential store, inbox and sync (no throwaway overrides)', async () => {
    const w = world()
    launch(w, { throwaway: false, env: {} })
    expect(await until(() => existsSync(join(w.data, 'seen.json')), 15_000)).toBe(true)
    const seen = JSON.parse(readFileSync(join(w.data, 'seen.json'), 'utf8')) as Record<string, unknown>
    expect(seen.ATLAS_INBOX_ENABLED).toBeUndefined()
    expect(seen.ATLAS_SYNC_ENABLED).toBeUndefined()
  })

  it.skipIf(process.platform !== 'win32')('the lock: a second launcher on the same lock exits 3 while the first holds it; without mutex it runs', async () => {
    const name = `Local\\MiraTest${randomBytes(6).toString('hex')}`
    const a = world()
    const first = launch(a, { mutex: true, mutexName: name })
    expect(await until(() => existsSync(join(a.data, 'seen.json')), 15_000)).toBe(true)
    const b = world()
    const second = launch(b, { mutex: true, mutexName: name })
    expect(await second.exited).toBe(3)
    expect(existsSync(join(b.data, 'seen.json'))).toBe(false)
    const c = world()
    launch(c, { mutex: false, mutexName: name })
    expect(await until(() => existsSync(join(c.data, 'seen.json')), 15_000)).toBe(true)
    first.child.closeStdin()
    await first.exited
    // released: the lock can be taken again
    const d = world()
    launch(d, { mutex: true, mutexName: name })
    expect(await until(() => existsSync(join(d.data, 'seen.json')), 15_000)).toBe(true)
  }, 40_000)
})
