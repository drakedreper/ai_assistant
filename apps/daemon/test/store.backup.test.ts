import { copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import type { Approval } from '@ai-assistant/shared'
import { createLaneStore } from '../src/store/laneStore'
import { restoreBackup } from '../src/store/backup'
import { BACKUP_EXCLUSIONS, LATEST_VERSION, MIGRATIONS, StageStore, migrate, openStore, writeScrubbedBackup } from '../src/store'
import { HISTORY_KV } from '../src/money/history'
import { makeTmp } from './helpers'

// CLAUDE.md invariant: what she writes with character_remember exists nowhere but the memory table. A backup is a copy Forget
// cannot reach, so no backup the app makes may hold a memory row, the mail cache, or a private approval preview.
const MEMORY_SENTENCE = 'Zephyrine keeps her grandmother violin under the stairs qx7m4k9w'
const MAIL_SUBJECT = 'Canary subject mail-cache-p3v8t2rj5n'
const PRIVATE_PREVIEW = 'remember-preview-canary-h6d1y0fs'
const CONTROL = 'control-row-that-stays-b4n7c2xe'

const cleanups: Array<() => void> = []
afterEach(() => {
  // last in, first out: close a database before removing the folder it lives in (Windows cannot delete an open file)
  for (const c of cleanups.splice(0).reverse()) c()
})

function tmpDir(): string {
  const tmp = makeTmp('store-backup-')
  cleanups.push(tmp.cleanup)
  return tmp.dir
}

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
  preview: PRIVATE_PREVIEW,
  sensitive: true,
}

function expectClean(file: string): void {
  const bytes = readFileSync(file)
  expect(bytes.includes(CONTROL), 'control: an ordinary row is in the backup, so the byte scan below can see row text').toBe(true)
  expect(bytes.includes(MEMORY_SENTENCE), 'a remembered sentence is in the backup file').toBe(false)
  expect(bytes.includes(MAIL_SUBJECT), 'the mail cache is in the backup file').toBe(false)
  expect(bytes.includes(PRIVATE_PREVIEW), 'a private approval preview is in the backup file').toBe(false)
  for (const side of ['-wal', '-journal', '.partial', '.partial-journal']) {
    expect(existsSync(`${file}${side}`), `${side} left next to the backup`).toBe(false)
  }
  // and it is a sound database whose other rows survived
  const copy = new Database(file, { readonly: true })
  try {
    expect(copy.pragma('integrity_check', { simple: true })).toBe('ok')
    expect((copy.prepare('SELECT COUNT(*) AS n FROM stage_memory').get() as { n: number }).n).toBe(0)
    expect(copy.prepare("SELECT 1 FROM kv WHERE key = 'comms.cache'").get()).toBeUndefined()
    expect((copy.prepare("SELECT value_json AS v FROM kv WHERE key = 'control'").get() as { v: string }).v).toContain(CONTROL)
    const ap = copy.prepare("SELECT preview, status FROM approvals WHERE id = 'ap.private'").get() as { preview: string | null; status: string }
    expect(ap).toEqual({ preview: null, status: 'pending' })
  } finally {
    copy.close()
  }
}

describe('backups never hold her memory, the mail cache or a private preview', () => {
  it('lists what it leaves out', () => {
    expect(BACKUP_EXCLUSIONS.tables).toContain('stage_memory')
    expect(BACKUP_EXCLUSIONS.kvKeys).toContain('comms.cache')
  })

  it('Store.backup(): the copy is scrubbed, the live database keeps everything (control: a raw SQLite copy holds the sentence)', async () => {
    const dir = tmpDir()
    const s = openStore({ file: join(dir, 'app.db') })
    cleanups.push(() => s.close())
    new StageStore(s).memoryRepo().insert({
      id: 'mem.canary', kind: 'episode', text: MEMORY_SENTENCE, importance: 4, sensitivity: 'normal', tags: [], createdAt: 1, updatedAt: 1, recallCount: 0,
    })
    s.kvSet('comms.cache', { threads: [{ subject: MAIL_SUBJECT, snippet: 'hello' }] })
    s.kvSet('control', CONTROL)
    s.upsertApproval(privateApproval, 'lane')

    // control: SQLite's own backup API copies the memory sentence into the file, so the scan in expectClean is meaningful
    const raw = join(dir, 'raw-copy.db')
    await s.db.backup(raw)
    expect(readFileSync(raw).includes(MEMORY_SENTENCE), 'control: a plain copy should contain the sentence').toBe(true)

    const dest = join(dir, 'backups', 'manual.db')
    await s.backup(dest)
    expectClean(dest)

    // the live database is untouched
    expect(new StageStore(s).memoryRepo().get('mem.canary')?.text).toBe(MEMORY_SENTENCE)
    expect(JSON.stringify(s.kvGet('comms.cache'))).toContain(MAIL_SUBJECT)
    expect(s.getApproval('ap.private')?.approval.preview).toBe(PRIVATE_PREVIEW)
  })

  it('a backup carries no Claude conversation id, so a restore never resumes a conversation Forget ended (Wave 3)', async () => {
    const dir = tmpDir()
    const s = openStore({ file: join(dir, 'app.db') })
    cleanups.push(() => s.close())
    // the real write path: saveBackendSessionId also writes lane_sessions
    const lanes = createLaneStore(s, { now: () => new Date('2026-11-30T10:00:00.000Z'), newId: () => 'id' as never })
    lanes.saveBackendSessionId('secretary', 'session-canary-7f3k9q2m')
    lanes.saveBackendSessionId('reader', 'session-canary-b1x8c4n6')
    s.kvSet('control', CONTROL)
    const dest = join(dir, 'backups', 'sess.db')
    await s.backup(dest)
    const copy = new Database(dest, { readonly: true })
    try {
      expect(copy.prepare("SELECT COUNT(*) AS n FROM kv WHERE key LIKE 'lane.%.backendSessionId'").get()).toEqual({ n: 0 })
      expect(copy.prepare("SELECT 1 FROM kv WHERE key = 'control'").get()).toBeDefined()
    } finally {
      copy.close()
    }
    expect(lanes.loadBackendSessionId('secretary')).toBe('session-canary-7f3k9q2m')
    const restored = join(dir, 'restored', 'app.db')
    restoreBackup(dest, restored)
    const rdb = new Database(restored, { readonly: true })
    try {
      expect(rdb.prepare("SELECT COUNT(*) AS n FROM kv WHERE key LIKE 'lane.%.backendSessionId'").get()).toEqual({ n: 0 })
    } finally {
      rdb.close()
    }
    expect(s.kvGet('lane.secretary.backendSessionId')).toBe('session-canary-7f3k9q2m') // the live database keeps it
  })

  it('restoring a backup made before the scrub existed drops the conversation id too (Wave 3)', () => {
    const dir = tmpDir()
    const file = join(dir, 'old.db')
    const old = new Database(file)
    migrate(old, MIGRATIONS)
    old.prepare("INSERT INTO kv (key, value_json, updated_at) VALUES ('lane.secretary.backendSessionId', ?, 'now')").run(JSON.stringify('legacy-session-canary-q9w2e7'))
    old.prepare("INSERT INTO kv (key, value_json, updated_at) VALUES ('control', ?, 'now')").run(JSON.stringify(CONTROL))
    old.close()
    const dest = join(dir, 'restored', 'app.db')
    restoreBackup(file, dest)
    const r = new Database(dest, { readonly: true })
    try {
      expect(r.prepare("SELECT COUNT(*) AS n FROM kv WHERE key LIKE 'lane.%.backendSessionId'").get()).toEqual({ n: 0 })
      expect(r.prepare("SELECT 1 FROM kv WHERE key = 'control'").get()).toBeDefined()
    } finally {
      r.close()
    }
    expect(readFileSync(dest).includes('legacy-session-canary-q9w2e7')).toBe(false)
  })

  it('the pre-migration backup is scrubbed the same way', () => {
    const dir = tmpDir()
    const file = join(dir, 'app.db')
    const from = LATEST_VERSION - 1
    const old = new Database(file)
    old.pragma('journal_mode = WAL')
    migrate(old, MIGRATIONS.slice(0, from))
    old.prepare(
      `INSERT INTO stage_memory (id, kind, text, importance, sensitivity, created_at, updated_at) VALUES ('mem.canary', 'episode', ?, 4, 'normal', 1, 1)`,
    ).run(MEMORY_SENTENCE)
    old.prepare("INSERT INTO kv (key, value_json, updated_at) VALUES ('comms.cache', ?, 'now')").run(JSON.stringify({ subject: MAIL_SUBJECT }))
    old.prepare("INSERT INTO kv (key, value_json, updated_at) VALUES ('control', ?, 'now')").run(JSON.stringify(CONTROL))
    old.prepare(
      `INSERT INTO approvals (id, ord, kind, title, detail, requested_at, status, risk, tier, preview, sensitive, area)
       VALUES ('ap.private', 1, 'tool_permission', 't', 'd', 'r', 'pending', 'low', 'T2', ?, 1, 'life')`,
    ).run(PRIVATE_PREVIEW)
    old.close()

    const s = openStore({ file, now: () => new Date('2026-11-29T10:00:00.000Z') })
    cleanups.push(() => s.close())
    expect(s.schemaVersion()).toBe(LATEST_VERSION)
    const backups = readdirSync(join(dir, 'backups'))
    expect(backups).toEqual([`app-v${from}-2026-11-29T10-00-00-000Z.db`])
    expectClean(join(dir, 'backups', backups[0]!))
    // the live, migrated database still has her memory
    expect(new StageStore(s).memoryRepo().get('mem.canary')?.text).toBe(MEMORY_SENTENCE)
  })

  it('removes a leftover half-built backup and refuses to overwrite an existing one', async () => {
    const dir = tmpDir()
    const s = openStore({ file: join(dir, 'app.db') })
    cleanups.push(() => s.close())
    s.kvSet('control', CONTROL)
    s.upsertApproval(privateApproval, 'lane')
    const backups = join(dir, 'backups')
    const dest = join(backups, 'b.db')
    await s.backup(dest)
    const stale = join(backups, 'crashed.db.partial')
    writeFileSync(stale, MEMORY_SENTENCE)
    await expect(s.backup(dest)).rejects.toThrow(/already exists/)
    expect(existsSync(stale), 'a crashed half-built backup (which may hold private rows) is swept').toBe(false)
    await s.backup(join(backups, 'c.db'))
    expect(readdirSync(backups).sort()).toEqual(['b.db', 'c.db'])
  })

  it('the sweep removes only its own leftovers (<name>.db.partial), never other .partial files in the folder', async () => {
    const dir = tmpDir()
    const s = openStore({ file: join(dir, 'app.db') })
    cleanups.push(() => s.close())
    const foreign = join(dir, 'download.zip.partial')
    writeFileSync(foreign, 'someone else')
    await s.backup(join(dir, 'b.db'))
    expect(existsSync(foreign)).toBe(true)
  })

  it('nothing unscrubbed ever reaches the disk: a crash right after the first write leaves no memory sentence and no mail canary', () => {
    const dir = tmpDir()
    const s = openStore({ file: join(dir, 'app.db') })
    cleanups.push(() => s.close())
    // still in the write-ahead log (not checkpointed): the copy must see it all the same (the control row proves it does)
    new StageStore(s).memoryRepo().insert({
      id: 'mem.canary', kind: 'episode', text: MEMORY_SENTENCE, importance: 4, sensitivity: 'normal', tags: [], createdAt: 1, updatedAt: 1, recallCount: 0,
    })
    s.kvSet('comms.cache', { threads: [{ subject: MAIL_SUBJECT, snippet: 'hello' }] })
    s.kvSet('control', CONTROL)
    s.upsertApproval(privateApproval, 'lane')
    const backups = join(dir, 'backups')
    const dest = join(backups, 'crash.db')
    const leftover = join(dir, 'what-a-crash-leaves.db')
    const seen: string[] = []
    expect(() =>
      writeScrubbedBackup(s.db, dest, {
        beforeRename: (tmp) => {
          // the moment a crash would freeze: every file in the backups folder, byte for byte
          for (const n of readdirSync(backups)) {
            seen.push(n)
            const bytes = readFileSync(join(backups, n))
            expect(bytes.includes(MEMORY_SENTENCE), `${n} holds the memory sentence on disk`).toBe(false)
            expect(bytes.includes(MAIL_SUBJECT), `${n} holds the mail cache on disk`).toBe(false)
            expect(bytes.includes(PRIVATE_PREVIEW), `${n} holds a private preview on disk`).toBe(false)
          }
          copyFileSync(tmp, leftover)
          throw new Error('simulated crash before the rename')
        },
      }),
    ).toThrow(/simulated crash/)
    expect(seen).toEqual(['crash.db.partial'])
    const bytes = readFileSync(leftover)
    expect(bytes.includes(CONTROL), 'control: the leftover file holds ordinary rows, so the scan can see row text').toBe(true)
    expect(bytes.includes(MEMORY_SENTENCE)).toBe(false)
    expect(bytes.includes(MAIL_SUBJECT)).toBe(false)
    expect(bytes.includes(PRIVATE_PREVIEW)).toBe(false)
    // the failed backup left nothing under its final name, and the live database keeps everything
    expect(existsSync(dest)).toBe(false)
    expect(new StageStore(s).memoryRepo().get('mem.canary')?.text).toBe(MEMORY_SENTENCE)
  })

  it('a database from before schema 0004 (no approvals.sensitive) keeps no approval preview in its backup', () => {
    const dir = tmpDir()
    const file = join(dir, 'app.db')
    const old = new Database(file)
    old.pragma('journal_mode = WAL')
    migrate(old, MIGRATIONS.slice(0, 3))
    expect(old.prepare('PRAGMA table_info(approvals)').all().some((c) => (c as { name: string }).name === 'sensitive'), 'a v3-shaped approvals table').toBe(false)
    const insert = old.prepare(
      `INSERT INTO approvals (id, ord, kind, title, detail, requested_at, status, risk, tier, preview, area)
       VALUES (?, ?, 'tool_permission', 'Remember something about you', 'd', 'r', ?, 'low', 'T2', ?, 'life')`,
    )
    insert.run('ap.pending', 1, 'pending', PRIVATE_PREVIEW)
    insert.run('ap.decided', 2, 'approved', `decided-${PRIVATE_PREVIEW}`)
    old.prepare("INSERT INTO kv (key, value_json, updated_at) VALUES ('control', ?, 'now')").run(JSON.stringify(CONTROL))
    old.close()

    const s = openStore({ file, now: () => new Date('2026-11-29T11:00:00.000Z') })
    cleanups.push(() => s.close())
    const backup = join(dir, 'backups', 'app-v3-2026-11-29T11-00-00-000Z.db')
    const bytes = readFileSync(backup)
    expect(bytes.includes(CONTROL)).toBe(true)
    expect(bytes.includes(PRIVATE_PREVIEW), 'an approval preview from a v3 database is in its backup').toBe(false)
    const copy = new Database(backup, { readonly: true })
    try {
      expect(copy.prepare('SELECT id, preview, status FROM approvals ORDER BY ord').all()).toEqual([
        { id: 'ap.pending', preview: null, status: 'pending' },
        { id: 'ap.decided', preview: null, status: 'approved' },
      ])
    } finally {
      copy.close()
    }
    // the live database is untouched
    expect(s.getApproval('ap.pending')?.approval.preview).toBe(PRIVATE_PREVIEW)
  })
})

describe('backups never hold the Money history (integrator, Wave 1 batch 2)', () => {
  it('kv money.history.v1 is left out; the live database keeps it', async () => {
    const MONEY_CANARY = 'money-history-canary-r8k2v5'
    expect(BACKUP_EXCLUSIONS.kvKeys).toContain(HISTORY_KV)
    const dir = tmpDir()
    const s = openStore({ file: join(dir, 'app.db') })
    cleanups.push(() => s.close())
    s.kvSet(HISTORY_KV, { points: [{ date: '2026-11-29', net: 123456.78, symbol: MONEY_CANARY }] })
    s.kvSet('control', CONTROL)
    const dest = join(dir, 'backups', 'money.db')
    await s.backup(dest)
    const bytes = readFileSync(dest)
    expect(bytes.includes(CONTROL)).toBe(true)
    expect(bytes.includes(MONEY_CANARY)).toBe(false)
    expect(JSON.stringify(s.kvGet(HISTORY_KV))).toContain(MONEY_CANARY)
  })
})
