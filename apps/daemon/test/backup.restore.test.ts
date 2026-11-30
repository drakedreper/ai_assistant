import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import type { Approval } from '@ai-assistant/shared'
import { HISTORY_KV } from '../src/money/history'
import {
  DAILY_BACKUP_KEEP,
  backupTimestamp,
  createBackupService,
  dailyBackupFile,
  pruneDailyBackups,
  pruneMigrationBackups,
  restoreBackup,
  runDailyBackup,
} from '../src/store/backup'
import { LATEST_VERSION, StageStore, openStore, type Store } from '../src/store'
import { makeDaemon, makeTmp } from './helpers'

// Plan Wave 2 (platform-logging-backups): daily rotating backups (keep 7), the retention rule for pre-migration backups, and
// a restore. A backup is a copy Forget cannot reach, so every file here must be free of her memory, the mail cache, private
// previews and the Money history (BACKUP_EXCLUSIONS), exactly like the pre-migration one.

const MEMORY_SENTENCE = 'Zephyrine keeps the green notebook behind the radiator wq4r8t2y'
const MAIL_SUBJECT = 'Canary mail subject daily-k3j9d5s1a7'
const PREVIEW = 'daily-private-preview-canary-u6h2g8n4'
const MONEY = 'daily-money-history-canary-x1c5v9b3'
const CONTROL = 'daily-control-row-stays-e7y3q5w1'

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})
function tmpDir(): string {
  const t = makeTmp('backup-restore-')
  cleanups.push(t.cleanup)
  return t.dir
}
const D = (iso: string): Date => new Date(`${iso}T10:00:00.000Z`)

const privateApproval: Approval = {
  id: 'ap.private',
  kind: 'tool_permission',
  title: 'Remember something',
  detail: 'character_remember',
  requestedAt: '2026-11-29T09:00:00.000Z',
  status: 'pending',
  risk: 'low',
  tier: 'T2',
  area: 'life',
  preview: PREVIEW,
  sensitive: true,
}

function filledStore(dir: string): Store {
  const s = openStore({ file: join(dir, 'app.db') })
  cleanups.push(() => s.close())
  new StageStore(s).memoryRepo().insert({
    id: 'mem.canary', kind: 'episode', text: MEMORY_SENTENCE, importance: 4, sensitivity: 'normal', tags: [], createdAt: 1, updatedAt: 1, recallCount: 0,
  })
  s.kvSet('comms.cache', { threads: [{ subject: MAIL_SUBJECT }] })
  s.kvSet(HISTORY_KV, { days: [{ note: MONEY }] })
  s.kvSet('control', CONTROL)
  s.upsertApproval(privateApproval, 'lane')
  return s
}

function expectScrubbed(file: string): void {
  const bytes = readFileSync(file)
  expect(bytes.includes(CONTROL), 'control: an ordinary row is in the file, so the scan can see row text').toBe(true)
  for (const canary of [MEMORY_SENTENCE, MAIL_SUBJECT, PREVIEW, MONEY]) expect(bytes.includes(canary), `${canary} is in ${file}`).toBe(false)
}

describe('the daily backup', () => {
  it('writes <stem>-daily-<UTC day>.db once a day, scrubbed, and a second run the same day writes nothing', async () => {
    const dir = tmpDir()
    const s = filledStore(dir)
    const backups = join(dir, 'backups')
    const a = await runDailyBackup({ backup: (f) => s.backup(f), dir: backups, dbFile: join(dir, 'app.db'), now: D('2026-11-30') })
    expect(a.created).toBe(join(backups, 'app-daily-2026-11-30.db'))
    expectScrubbed(a.created!)
    const again = await runDailyBackup({ backup: (f) => s.backup(f), dir: backups, dbFile: join(dir, 'app.db'), now: new Date('2026-11-30T23:59:59.000Z') })
    expect(again.created, 'the same UTC day writes no second file').toBeUndefined()
    expect(readdirSync(backups)).toEqual(['app-daily-2026-11-30.db'])
    const next = await runDailyBackup({ backup: (f) => s.backup(f), dir: backups, dbFile: join(dir, 'app.db'), now: D('2026-12-01') })
    expect(next.created).toBe(join(backups, 'app-daily-2026-12-01.db'))
    // the live database kept everything
    expect(new StageStore(s).memoryRepo().get('mem.canary')?.text).toBe(MEMORY_SENTENCE)
  })

  it('keeps the newest 7 and deletes the older ones, across a month end', async () => {
    const dir = tmpDir()
    const s = filledStore(dir)
    const backups = join(dir, 'backups')
    const days = ['2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03']
    for (const day of days) await runDailyBackup({ backup: (f) => s.backup(f), dir: backups, dbFile: join(dir, 'app.db'), now: D(day) })
    const left = readdirSync(backups).sort()
    expect(left).toHaveLength(DAILY_BACKUP_KEEP)
    expect(left).toEqual(days.slice(3).map((d) => `app-daily-${d}.db`))
    for (const f of left) expectScrubbed(join(backups, f))
  })

  it('retention deletes only daily backups of its own database: pre-migration files, other names and other stems stay', () => {
    const dir = tmpDir()
    mkdirSync(dir, { recursive: true })
    const keepNames = ['app-v3-2026-01-01T10-00-00-000Z.db', 'demo-daily-2026-01-01.db', 'notes.txt', 'app-daily-2026-01-01.db.partial']
    for (const n of keepNames) writeFileSync(join(dir, n), 'x')
    for (let i = 1; i <= 9; i++) writeFileSync(join(dir, `app-daily-2026-11-0${i}.db`), 'x')
    const removed = pruneDailyBackups(dir, 'app')
    expect(removed.sort()).toEqual(['app-daily-2026-11-01.db', 'app-daily-2026-11-02.db'])
    for (const n of keepNames) expect(existsSync(join(dir, n)), n).toBe(true)
  })
})

describe('the retention rule for pre-migration backups', () => {
  const name = (iso: string, from = 3): string => `app-v${from}-${backupTimestamp(new Date(`${iso}T10:00:00.000Z`))}.db`
  it('keeps the newest 3 always, and an older one only while it is within 30 days', () => {
    const dir = tmpDir()
    const files = ['2026-11-29', '2026-11-25', '2026-11-20', '2026-11-10', '2026-10-31', '2026-10-01', '2026-03-01'].map((d) => name(d))
    for (const f of files) writeFileSync(join(dir, f), 'x')
    writeFileSync(join(dir, 'app-daily-2026-01-01.db'), 'x')
    writeFileSync(join(dir, 'app-vXX-garbage.db'), 'x')
    const removed = pruneMigrationBackups(dir, D('2026-11-30'))
    // 4th (11-10, 20 days) and 5th (10-31, 30 days and 0h) are inside the window; 10-01 and 03-01 are older than 30 days
    expect(removed.sort()).toEqual([name('2026-03-01'), name('2026-10-01')].sort())
    expect(readdirSync(dir).sort()).toEqual([...files.slice(0, 5), 'app-daily-2026-01-01.db', 'app-vXX-garbage.db'].sort())
  })

  it('keeps the newest 3 even when they are all old (a daemon not run for months still has its safety copies)', () => {
    const dir = tmpDir()
    const files = ['2025-01-01', '2025-01-02', '2025-01-03', '2025-01-04'].map((d) => name(d))
    for (const f of files) writeFileSync(join(dir, f), 'x')
    expect(pruneMigrationBackups(dir, D('2026-11-30'))).toEqual([name('2025-01-01')])
    expect(readdirSync(dir)).toHaveLength(3)
  })

  it('reads the age from the name, not the file time, and handles the -2 suffix and the demo stem', () => {
    const dir = tmpDir()
    const old = [name('2025-01-01'), name('2025-01-02'), name('2025-01-03'), 'demo-v2-2025-01-04T10-00-00-000Z-2.db']
    const fresh = name('2026-11-29')
    for (const f of [...old, fresh]) writeFileSync(join(dir, f), 'x')
    // a copy made today of the oldest file (fresh mtime) is still the oldest by its name
    utimesSync(join(dir, old[0]!), new Date(), new Date())
    const removed = pruneMigrationBackups(dir, D('2026-11-30'))
    expect(removed.sort()).toEqual([old[0], old[1]].sort())
  })

  it('runDailyBackup applies it after the daily backup', async () => {
    const dir = tmpDir()
    const s = filledStore(dir)
    const backups = join(dir, 'backups')
    mkdirSync(backups, { recursive: true })
    for (const d of ['2025-01-01', '2025-01-02', '2025-01-03', '2025-01-04']) writeFileSync(join(backups, name(d)), 'x')
    const r = await runDailyBackup({ backup: (f) => s.backup(f), dir: backups, dbFile: join(dir, 'app.db'), now: D('2026-11-30') })
    expect(r.removed).toEqual([name('2025-01-01')])
    expect(existsSync(join(backups, name('2025-01-01')))).toBe(false)
    expect(existsSync(join(backups, 'app-daily-2026-11-30.db'))).toBe(true)
  })
})

describe('the backup service keeps its failures to itself', () => {
  function logs() {
    const lines: string[] = []
    return { lines, log: { info: (m: string, x?: Record<string, unknown>) => lines.push(`info ${m} ${JSON.stringify(x ?? {})}`), warn: (m: string, x?: Record<string, unknown>) => lines.push(`warn ${m} ${JSON.stringify(x ?? {})}`) } }
  }

  it('runNow: writes today once, logs the file name and a count, never a row', async () => {
    const dir = tmpDir()
    const s = filledStore(dir)
    const { lines, log } = logs()
    const svc = createBackupService({ backup: (f) => s.backup(f), dir: join(dir, 'backups'), dbFile: join(dir, 'app.db'), now: () => D('2026-11-30'), log })
    expect(await svc.runNow()).toMatchObject({ ok: true, created: join(dir, 'backups', 'app-daily-2026-11-30.db') })
    expect(await svc.runNow()).toMatchObject({ ok: true, created: undefined })
    expect(lines).toEqual(['info daily backup written {"file":"app-daily-2026-11-30.db","pruned":0}'])
    for (const canary of [MEMORY_SENTENCE, MAIL_SUBJECT, PREVIEW, MONEY]) expect(lines.join('\n')).not.toContain(canary)
  })

  it('a failing backup is one warning and ok=false: it never throws, and the next check tries again', async () => {
    const { lines, log } = logs()
    let calls = 0
    const dir = tmpDir()
    const svc = createBackupService({
      backup: async () => {
        calls++
        throw new Error('disk full')
      },
      dir: join(dir, 'backups'),
      dbFile: join(dir, 'app.db'),
      now: () => D('2026-11-30'),
      log,
    })
    await expect(svc.runNow()).resolves.toEqual({ ok: false, removed: [] })
    await svc.runNow()
    expect(calls).toBe(2)
    expect(lines).toEqual(['warn daily backup failed {"error":"disk full"}', 'warn daily backup failed {"error":"disk full"}'])
  })

  it('stop() during a run in flight schedules nothing afterwards', async () => {
    const { log } = logs()
    const dir = tmpDir()
    let calls = 0
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const svc = createBackupService({
      backup: async () => {
        calls++
        await gate
        throw new Error('stopped meanwhile')
      },
      dir: join(dir, 'backups'),
      dbFile: join(dir, 'app.db'),
      now: () => D('2026-11-30'),
      log,
      firstAfterMs: 1,
      checkEveryMs: 5,
    })
    svc.start()
    await waitFor(() => calls === 1)
    svc.stop()
    release()
    await new Promise((r) => setTimeout(r, 60))
    expect(calls, 'no further check after stop').toBe(1)
  })

  it('start() runs after the first delay and keeps checking; stop() ends it', async () => {
    const dir = tmpDir()
    const s = filledStore(dir)
    const { log } = logs()
    let day = '2026-11-30'
    let calls = 0
    const svc = createBackupService({
      backup: async (f) => {
        calls++
        await s.backup(f)
      },
      dir: join(dir, 'backups'),
      dbFile: join(dir, 'app.db'),
      now: () => D(day),
      log,
      firstAfterMs: 5,
      checkEveryMs: 10,
    })
    svc.start()
    svc.start() // a second start is a no-op
    await waitFor(() => existsSync(join(dir, 'backups', 'app-daily-2026-11-30.db')))
    day = '2026-12-01' // midnight passes: the next check writes the new day
    await waitFor(() => existsSync(join(dir, 'backups', 'app-daily-2026-12-01.db')))
    svc.stop()
    await new Promise((r) => setTimeout(r, 40))
    day = '2026-12-02'
    await new Promise((r) => setTimeout(r, 60))
    expect(existsSync(join(dir, 'backups', 'app-daily-2026-12-02.db')), 'a stopped service writes nothing').toBe(false)
    expect(calls).toBe(2)
  })
})

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 5))
  }
}

describe('restore', () => {
  it('restoreBackup: a daily backup comes back as a working database without her memory, the mail cache or the money history', async () => {
    const dir = tmpDir()
    const s = filledStore(dir)
    s.upsertChat({ id: 'm1', role: 'user', createdAt: '2026-11-30T09:00:00.000Z', modality: 'text', parts: [{ type: 'text', text: 'restore-me-chat-line-r5t9' }] })
    const backups = join(dir, 'backups')
    const r = await runDailyBackup({ backup: (f) => s.backup(f), dir: backups, dbFile: join(dir, 'app.db'), now: D('2026-11-30') })

    const target = join(tmpDir(), 'restored', 'app.db')
    restoreBackup(r.created!, target)
    expectScrubbed(target)
    expect(readdirSync(join(target, '..'))).toEqual(['app.db'])

    const restored = openStore({ file: target })
    cleanups.push(() => restored.close())
    expect(restored.schemaVersion()).toBe(LATEST_VERSION)
    expect(existsSync(join(target, '..', 'backups')), 'an up-to-date restore needs no pre-migration backup').toBe(false)
    expect(restored.kvGet('control')).toBe(CONTROL)
    expect(restored.kvGet('comms.cache')).toBeUndefined()
    expect(restored.kvGet(HISTORY_KV)).toBeUndefined()
    expect(new StageStore(restored).memoryRepo().get('mem.canary')).toBeUndefined()
    expect(restored.getApproval('ap.private')?.approval.preview ?? null).toBeNull()
    expect(JSON.stringify(restored.recentChat(10))).toContain('restore-me-chat-line-r5t9')
  })

  it('a daemon starts on the restored file (the whole path: backup, restore, makeDaemon, snapshot)', async () => {
    const dir = tmpDir()
    const s = filledStore(dir)
    const r = await runDailyBackup({ backup: (f) => s.backup(f), dir: join(dir, 'backups'), dbFile: join(dir, 'app.db'), now: D('2026-11-30') })
    const home = tmpDir()
    restoreBackup(r.created!, join(home, 'app.db'))
    const d = await makeDaemon({ dataDir: home, keepDir: true, config: { dbFile: join(home, 'app.db') } })
    cleanups.push(() => d.cleanup())
    const res = await d.call('/api/snapshot')
    expect(res.status).toBe(200)
    const text = JSON.stringify(await res.json())
    for (const canary of [MEMORY_SENTENCE, MAIL_SUBJECT, PREVIEW, MONEY]) expect(text).not.toContain(canary)
  })

  it('refuses to overwrite, refuses a missing or damaged backup, and leaves no half-written file', async () => {
    const dir = tmpDir()
    const s = filledStore(dir)
    const r = await runDailyBackup({ backup: (f) => s.backup(f), dir: join(dir, 'backups'), dbFile: join(dir, 'app.db'), now: D('2026-11-30') })
    const out = tmpDir()
    const target = join(out, 'app.db')
    writeFileSync(target, 'precious')
    expect(() => restoreBackup(r.created!, target)).toThrow(/already exists/)
    expect(readFileSync(target, 'utf8'), 'the existing file is untouched').toBe('precious')

    expect(() => restoreBackup(join(dir, 'nope.db'), join(out, 'x.db'))).toThrow(/no such backup/)

    const damaged = join(out, 'damaged.db')
    const bytes = readFileSync(r.created!)
    writeFileSync(damaged, Buffer.concat([bytes.subarray(0, 4096), Buffer.alloc(bytes.length - 4096, 0x41)]))
    expect(() => restoreBackup(damaged, join(out, 'from-damaged.db'))).toThrow()
    expect(readdirSync(out).sort()).toEqual(['app.db', 'damaged.db'])
  })

  it('refuses a backup that opens and copies fine but fails integrity_check (a damaged index page)', () => {
    const dir = tmpDir()
    const bad = join(dir, 'bad.db')
    const db = new Database(bad)
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT); CREATE INDEX t_a ON t (a)')
    const ins = db.prepare('INSERT INTO t (a) VALUES (?)')
    for (let i = 0; i < 20; i++) ins.run(`row-${i}-${'q'.repeat(20)}`)
    const root = (db.prepare("SELECT rootpage AS r FROM sqlite_master WHERE name = 't_a'").get() as { r: number }).r
    const pageSize = Number(db.pragma('page_size', { simple: true }))
    db.close()
    const bytes = readFileSync(bad)
    bytes.fill(0xff, (root - 1) * pageSize + pageSize - 120, (root - 1) * pageSize + pageSize)
    writeFileSync(bad, bytes)
    // control: the file still opens and VACUUM INTO alone would succeed, only integrity_check sees the damage
    const probe = new Database(bad, { readonly: true })
    expect(probe.pragma('integrity_check', { simple: true })).not.toBe('ok')
    probe.close()
    const out = join(tmpDir(), 'restored.db')
    expect(() => restoreBackup(bad, out)).toThrow(/integrity check/)
    expect(existsSync(out)).toBe(false)
  })

  it('dailyBackupFile names a demo database after its own file', () => {
    expect(dailyBackupFile('/x', '/y/demo.db', D('2026-11-30'))).toMatch(/demo-daily-2026-11-30\.db$/)
  })
})
