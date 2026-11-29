import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { LATEST_VERSION, MIGRATIONS, MigrationError, migrate, openStore, type Migration } from '../src/store'
import { makeTmp } from './helpers'

const cleanups: Array<() => void> = []
afterEach(() => {
  // last in, first out: close a database before removing the folder it lives in (Windows cannot delete an open file)
  for (const c of cleanups.splice(0).reverse()) c()
})

const MIGRATIONS_DIR = fileURLToPath(new URL('../src/store/migrations/', import.meta.url))
const FILE_RE = /^(\d{4})-[a-z0-9-]+\.ts$/

function schemaOf(db: Database.Database): Array<{ type: string; name: string; sql: string | null }> {
  return db
    .prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
    .all() as Array<{ type: string; name: string; sql: string | null }>
}

/** A database file as a daemon of schema version `v` would have left it. */
function oldDatabase(file: string, v: number): void {
  const db = new Database(file)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  expect(migrate(db, MIGRATIONS.slice(0, v))).toEqual({ from: 0, to: v })
  db.prepare("INSERT INTO kv (key, value_json, updated_at) VALUES ('keep', '\"me\"', 'now')").run()
  db.close()
}

describe('the migration registry', () => {
  it('versions are exactly 1..N in order, with unique names', () => {
    expect(MIGRATIONS.length).toBeGreaterThanOrEqual(5)
    expect(MIGRATIONS.map((m) => m.version)).toEqual(MIGRATIONS.map((_, i) => i + 1))
    expect(LATEST_VERSION).toBe(MIGRATIONS.length)
    const names = MIGRATIONS.map((m) => m.name)
    expect(new Set(names).size).toBe(names.length)
    for (const n of names) expect(n.trim().length).toBeGreaterThan(0)
  })

  it('has one NNNN-name.ts file per migration, each listed once, its number equal to its version', async () => {
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d/.test(f))
    for (const f of files) expect(f, `migration file name ${f}`).toMatch(FILE_RE)
    expect(files.length, 'a migration file that is not in registry.ts, or a registry entry without a file').toBe(MIGRATIONS.length)
    const seen = new Set<Migration>()
    for (const f of files) {
      const num = Number(FILE_RE.exec(f)![1])
      const mod = (await import(pathToFileURL(join(MIGRATIONS_DIR, f)).href)) as Record<string, unknown>
      const exported = Object.values(mod).filter((v): v is Migration => typeof v === 'object' && v !== null && 'version' in v && 'up' in v)
      expect(exported, `${f} exports exactly one migration`).toHaveLength(1)
      const m = exported[0]!
      expect(m.version, `${f}: the file number and the version differ`).toBe(num)
      expect(MIGRATIONS[num - 1], `${f} is not the registry entry for version ${num}`).toBe(m)
      seen.add(m)
    }
    expect(seen.size).toBe(MIGRATIONS.length)
  })

  it('from empty and from every older version, migrating reaches the latest schema, identical to a fresh one', () => {
    const fresh = new Database(':memory:')
    cleanups.push(() => fresh.close())
    expect(migrate(fresh)).toEqual({ from: 0, to: LATEST_VERSION })
    const want = schemaOf(fresh)
    expect(want.length).toBeGreaterThan(0)
    for (let v = 0; v < LATEST_VERSION; v++) {
      const db = new Database(':memory:')
      try {
        migrate(db, MIGRATIONS.slice(0, v))
        expect(Number(db.pragma('user_version', { simple: true }))).toBe(v)
        expect(migrate(db), `from v${v}`).toEqual({ from: v, to: LATEST_VERSION })
        expect(schemaOf(db), `schema after upgrading from v${v}`).toEqual(want)
      } finally {
        db.close()
      }
    }
  })

  it('migration 0005 creates job_runs with its columns and the (job, started) index', () => {
    const s = openStore({ file: ':memory:' })
    cleanups.push(() => s.close())
    const cols = (s.db.prepare('PRAGMA table_info(job_runs)').all() as Array<{ name: string; type: string; pk: number }>).map((c) => [c.name, c.type, c.pk])
    expect(cols).toEqual([
      ['id', 'INTEGER', 1],
      ['job', 'TEXT', 0],
      ['kind', 'TEXT', 0],
      ['started', 'TEXT', 0],
      ['finished', 'TEXT', 0],
      ['outcome', 'TEXT', 0],
      ['error_code', 'TEXT', 0],
      ['stats_json', 'TEXT', 0],
      ['cost_usd', 'REAL', 0],
      ['commit_sha', 'TEXT', 0],
    ])
    const idx = s.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'job_runs' AND name = 'job_runs_job_started'").get()
    expect(idx).toBeDefined()
    expect((s.db.prepare('PRAGMA index_info(job_runs_job_started)').all() as Array<{ name: string }>).map((c) => c.name)).toEqual(['job', 'started'])
  })
})

describe('the backup before a pending migration', () => {
  const NOW = new Date('2026-11-29T10:00:00.000Z')

  it('from every older version: backs up to <dir>/backups/app-v{from}-{timestamp}.db, then migrates', () => {
    for (let v = 1; v < LATEST_VERSION; v++) {
      const tmp = makeTmp('store-mig-')
      cleanups.push(tmp.cleanup)
      const file = join(tmp.dir, 'app.db')
      oldDatabase(file, v)
      const s = openStore({ file, now: () => NOW })
      cleanups.push(() => s.close())
      expect(s.schemaVersion()).toBe(LATEST_VERSION)
      expect(s.kvGet('keep')).toBe('me')
      const backups = readdirSync(join(tmp.dir, 'backups'))
      expect(backups, `from v${v}`).toEqual([`app-v${v}-2026-11-29T10-00-00-000Z.db`])
      const copy = new Database(join(tmp.dir, 'backups', backups[0]!), { readonly: true })
      cleanups.push(() => copy.close())
      expect(Number(copy.pragma('user_version', { simple: true })), 'the backup holds the old schema').toBe(v)
      expect((copy.prepare("SELECT value_json AS v FROM kv WHERE key = 'keep'").get() as { v: string }).v).toBe('"me"')
    }
  })

  it('takes no backup for a new database, an in-memory one, or one that is already up to date', () => {
    const tmp = makeTmp('store-mig-')
    cleanups.push(tmp.cleanup)
    const file = join(tmp.dir, 'app.db')
    const first = openStore({ file })
    first.close()
    expect(existsSync(join(tmp.dir, 'backups')), 'a new database has nothing to back up').toBe(false)
    const again = openStore({ file })
    cleanups.push(() => again.close())
    expect(existsSync(join(tmp.dir, 'backups')), 'nothing was pending').toBe(false)
  })

  it('names the demo database backup after its own file, and a second one in the same millisecond does not overwrite the first', () => {
    const tmp = makeTmp('store-mig-')
    cleanups.push(tmp.cleanup)
    const a = join(tmp.dir, 'demo.db')
    oldDatabase(a, 2)
    openStore({ file: a, now: () => NOW }).close()
    mkdirSync(join(tmp.dir, 'other'))
    const b = join(tmp.dir, 'other', 'demo.db')
    oldDatabase(b, 2)
    openStore({ file: b, backupDir: join(tmp.dir, 'backups'), now: () => NOW }).close()
    expect(readdirSync(join(tmp.dir, 'backups')).sort()).toEqual(['demo-v2-2026-11-29T10-00-00-000Z-2.db', 'demo-v2-2026-11-29T10-00-00-000Z.db'])
  })

  it('refuses to migrate when the backup cannot be written, and leaves the database untouched', () => {
    const tmp = makeTmp('store-mig-')
    cleanups.push(tmp.cleanup)
    const file = join(tmp.dir, 'app.db')
    oldDatabase(file, 3)
    const blocker = join(tmp.dir, 'not-a-folder')
    writeFileSync(blocker, 'x')
    expect(() => openStore({ file, backupDir: blocker, now: () => NOW })).toThrow(MigrationError)
    const db = new Database(file, { readonly: true })
    cleanups.push(() => db.close())
    expect(Number(db.pragma('user_version', { simple: true })), 'no migration ran without a backup').toBe(3)
  })
})
