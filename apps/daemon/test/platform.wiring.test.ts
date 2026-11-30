import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { makeDaemon, makeTmp, type TestDaemon } from './helpers'

// Wave 2 platform wiring in app.ts (integrator): the request log is the first middleware, LOG_FILE=1 adds the rotating file,
// BACKUPS=daily adds the daily backup service. The file and the backups are OFF by default.

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  // Last in, first out: each daemon (and its SQLite file) before its folder.
  for (const c of cleanups.splice(0).reverse()) await c()
})
function tmpDir(): string {
  const t = makeTmp('platform-wiring-')
  cleanups.push(t.cleanup)
  return t.dir
}
async function daemon(opts: Parameters<typeof makeDaemon>[0]): Promise<TestDaemon> {
  const d = await makeDaemon({ keepDir: true, ...opts })
  cleanups.push(() => d.cleanup())
  return d
}

describe('the log file (LOG_FILE)', () => {
  it('is off by default: no DATA_DIR/logs after requests', async () => {
    const dir = tmpDir()
    const d = await daemon({ dataDir: dir, config: { logLevel: 'info' } })
    expect((await d.call('/api/snapshot')).status).toBe(200)
    expect(existsSync(join(dir, 'logs'))).toBe(false)
  })

  it('LOG_FILE=1 writes the request log lines from app.ts itself (route template, never the concrete path)', async () => {
    const dir = tmpDir()
    const d = await daemon({ dataDir: dir, config: { logLevel: 'info', logFile: true, logFormat: 'json' } })
    expect((await d.call('/api/snapshot')).status).toBe(200)
    await d.call('/api/tasks/canary-id-q8w3e5?x=canary-query-z2x4')
    const rows = readFileSync(join(dir, 'logs', 'mira.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
    const http = rows.filter((r) => r.msg === 'http')
    expect(http.some((r) => r.route === '/api/snapshot' && r.method === 'GET' && r.status === 200)).toBe(true)
    const text = JSON.stringify(rows)
    expect(text).not.toContain('canary-id-q8w3e5')
    expect(text).not.toContain('canary-query-z2x4')
  })
})

describe('the daily backups (BACKUPS)', () => {
  it('are off by default (no service, nothing written)', async () => {
    const dir = tmpDir()
    const d = await daemon({ dataDir: dir, config: { dbFile: join(dir, 'app.db') } })
    expect(d.daemon.backups).toBeUndefined()
    expect(existsSync(join(dir, 'backups'))).toBe(false)
  })

  it('BACKUPS=daily writes today\'s scrubbed copy into DATA_DIR/backups through the daemon\'s own store', async () => {
    const dir = tmpDir()
    const d = await daemon({ dataDir: dir, config: { dbFile: join(dir, 'app.db'), backups: 'daily' } })
    expect(d.daemon.backups).toBeDefined()
    const r = await d.daemon.backups!.runNow()
    expect(r.ok).toBe(true)
    expect(readdirSync(join(dir, 'backups')).filter((n) => /^app-daily-\d{4}-\d{2}-\d{2}\.db$/.test(n))).toHaveLength(1)
  })

  it('never for the demo database', async () => {
    const dir = tmpDir()
    const d = await daemon({ dataDir: dir, demo: true, config: { dbFile: join(dir, 'demo.db'), backups: 'daily' } })
    expect(d.daemon.backups).toBeUndefined()
  })
})
