import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import Database from 'better-sqlite3'

/**
 * What no backup the app makes may contain (CLAUDE.md invariant: what she writes with character_remember exists nowhere but
 * the memory table, and Forget must reach it; docs/PRIVACY.md section 10).
 *
 * - `stage_memory`: every row. A backup is a copy Forget cannot reach, so the memory never goes into one.
 * - kv `comms.cache` (apps/daemon/src/accounts/service.ts COMMS_KV.cache): mail subjects and snippets. Re-synced from the
 *   account, so nothing is lost by leaving it out.
 * - kv `money.history.v1` (apps/daemon/src/money/history.ts HISTORY_KV): the daily Money history from Atlas (net worth,
 *   holdings value, ticker prices). Atlas keeps the real records; the app's backups carry no copy of the owner's finances.
 * - `approvals.preview` of a sensitive approval: a pending card for a private tool input (what she wants to remember) holds
 *   that text until it is decided, and only then drops it. A database from before schema 0004 (no `sensitive` column)
 *   cannot tell those apart, so there every preview is left out.
 */
export const BACKUP_EXCLUSIONS = {
  tables: ['stage_memory'],
  kvKeys: ['comms.cache', 'money.history.v1'],
} as const

/** The suffix of a backup that is still being built. A leftover one (a crash mid-build) is removed by the next backup. */
const PARTIAL = '.partial'

function hasTable(db: Database.Database, name: string): boolean {
  return db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined
}

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  if (!hasTable(db, table)) return false
  // the table name comes from the constant list above, never from input
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  return cols.some((c) => c.name === column)
}

/** Remove the private rows from a copy (never call this on the live database; the backup calls it on an in-memory copy). Exported for the tests. */
export function scrubBackupCopy(copy: Database.Database): void {
  // Rollback journal in memory: the old pages, memory text included, are never written to a journal file next to the copy.
  copy.pragma('journal_mode = MEMORY')
  copy.pragma('secure_delete = ON')
  copy.transaction(() => {
    for (const t of BACKUP_EXCLUSIONS.tables) {
      if (hasTable(copy, t)) copy.prepare(`DELETE FROM ${t}`).run()
    }
    if (hasTable(copy, 'kv')) {
      const del = copy.prepare('DELETE FROM kv WHERE key = ?')
      for (const k of BACKUP_EXCLUSIONS.kvKeys) del.run(k)
      // A Claude conversation id (CLAUDE_CONVERSATION=resume) points at a transcript that holds what she was told to remember:
      // a restore must start a fresh conversation, never resume one that Forget already ended.
      copy.prepare(`DELETE FROM kv WHERE key LIKE 'lane.%.backendSessionId'`).run()
    }
    if (hasColumn(copy, 'approvals', 'sensitive')) {
      copy.prepare('UPDATE approvals SET preview = NULL WHERE sensitive = 1').run()
    } else if (hasColumn(copy, 'approvals', 'preview')) {
      // A database from before schema 0004 has no sensitive flag, and an approval row does not name its tool, so a private
      // preview (an undecided card for a private-input tool such as character_remember) cannot be told apart from any other:
      // every preview is dropped. A preview is display text only; nothing a restore needs.
      copy.prepare('UPDATE approvals SET preview = NULL').run()
    }
  })()
  // Rebuild the file so no free page keeps a deleted row (secure_delete already zeroes them; VACUUM also drops the pages).
  copy.exec('VACUUM')
}

function sweepPartials(dir: string): void {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const n of names) {
    // Only leftovers of this module (<name>.db.partial): Store.backup can be pointed at any folder.
    if (n.endsWith(`.db${PARTIAL}`)) rmSync(join(dir, n), { force: true })
  }
}

/**
 * Test hook: called once, right after the (already scrubbed) temporary file is written and before the rename.
 * A test reads every file on disk there, which is what a crash at that moment would leave behind.
 */
export interface ScrubbedBackupHooks {
  beforeRename?: (tmpFile: string) => void
}

/**
 * Bytes 18 and 19 of the SQLite header are the read and write format versions: 2 is WAL. An in-memory database cannot use
 * WAL (no shared memory), so a serialized WAL database is marked as a rollback-journal one before it is opened in memory.
 */
function openInMemory(image: Buffer): Database.Database {
  if (image.length >= 100 && image[18] === 2 && image[19] === 2) {
    image[18] = 1
    image[19] = 1
  }
  return new Database(image)
}

/**
 * Write a consistent copy of `db` to `destFile` without the private rows (BACKUP_EXCLUSIONS). Nothing unscrubbed ever reaches
 * the disk: the live database is serialized into memory (a consistent snapshot that includes what is still in the WAL),
 * opened there as an in-memory database, scrubbed there, and only then written with `VACUUM INTO` to a `.partial` file next
 * to the destination, which is renamed into place. A crash at any point leaves at most a scrubbed `.partial` file, and the
 * next backup sweeps those. Must not be called inside a transaction. Synchronous (better-sqlite3 is).
 */
export function writeScrubbedBackup(db: Database.Database, destFile: string, hooks: ScrubbedBackupHooks = {}): void {
  const dir = dirname(destFile)
  mkdirSync(dir, { recursive: true })
  sweepPartials(dir)
  if (existsSync(destFile)) throw new Error(`backup target already exists: ${basename(destFile)}`)
  const tmp = `${destFile}${PARTIAL}`
  try {
    const copy = openInMemory(db.serialize())
    try {
      scrubBackupCopy(copy)
      copy.prepare('VACUUM INTO ?').run(tmp)
    } finally {
      copy.close()
    }
    hooks.beforeRename?.(tmp)
    renameSync(tmp, destFile)
  } finally {
    rmSync(tmp, { force: true })
    rmSync(`${tmp}-journal`, { force: true })
  }
}

/** A timestamp that is safe in a Windows file name: 2026-11-29T21-05-03-123Z. */
export function backupTimestamp(d: Date): string {
  return d.toISOString().replace(/[:.]/g, '-')
}

/**
 * The file for the backup taken before migrating from schema version `from`: `<dir>/app-v{from}-{timestamp}.db` (the stem is
 * the database file's own name, so the demo database gives `demo-v...`). A second backup in the same millisecond gets `-2`.
 */
export function preMigrationBackupFile(dir: string, dbFile: string, from: number, now: Date): string {
  const stem = basename(dbFile, extname(dbFile)) || 'app'
  const base = `${stem}-v${Math.trunc(from)}-${backupTimestamp(now)}`
  let file = join(dir, `${base}.db`)
  for (let i = 2; existsSync(file); i++) file = join(dir, `${base}-${i}.db`)
  return file
}

// ------------------------------------------------------------------ daily backups, retention, restore (plan Wave 2)

/** How many daily backups are kept (the newest). */
export const DAILY_BACKUP_KEEP = 7
/** Pre-migration backups: the newest this many are always kept ... */
export const MIGRATION_BACKUP_KEEP = 3
/** ... and an older one is deleted once it is more than this many days old. */
export const MIGRATION_BACKUP_MAX_AGE_DAYS = 30

const DAILY_RE = /^([A-Za-z0-9_-]+)-daily-(\d{4}-\d{2}-\d{2})\.db$/
const MIGRATION_RE = /^[A-Za-z0-9_-]+-v\d+-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z(?:-\d+)?\.db$/

function dbStem(dbFile: string): string {
  return basename(dbFile, extname(dbFile)) || 'app'
}

/** `<dir>/<stem>-daily-YYYY-MM-DD.db`; the day is the UTC day of `now`. One file per day. */
export function dailyBackupFile(dir: string, dbFile: string, now: Date): string {
  return join(dir, `${dbStem(dbFile)}-daily-${now.toISOString().slice(0, 10)}.db`)
}

export interface DailyBackupResult {
  /** The file written, or undefined when today's already existed. */
  created?: string
  /** The file names deleted by the retention rules (daily beyond the newest 7, pre-migration past the rule). */
  removed: string[]
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

/** Delete the daily backups of `stem` beyond the newest `keep`. Only files that match the daily pattern are ever touched. */
export function pruneDailyBackups(dir: string, stem: string, keep: number = DAILY_BACKUP_KEEP): string[] {
  const days = listDir(dir)
    .map((n) => ({ n, m: DAILY_RE.exec(n) }))
    .filter((x): x is { n: string; m: RegExpExecArray } => x.m !== null && x.m[1] === stem)
    .sort((a, b) => (a.m[2]! < b.m[2]! ? 1 : a.m[2]! > b.m[2]! ? -1 : 0))
  const removed: string[] = []
  for (const x of days.slice(Math.max(1, Math.trunc(keep)))) {
    rmSync(join(dir, x.n), { force: true })
    removed.push(x.n)
  }
  return removed
}

/**
 * The retention rule for the backups taken before a migration (`app-v<from>-<timestamp>.db`): the newest
 * MIGRATION_BACKUP_KEEP are always kept (a bad migration is usually noticed within a few runs), and any older one is deleted
 * once it is more than MIGRATION_BACKUP_MAX_AGE_DAYS old. The age is read from the timestamp in the name (the file's mtime
 * changes when a person copies it); a name that does not parse is never deleted. Daily backups and any other file are never touched.
 */
export function pruneMigrationBackups(dir: string, now: Date, opts: { keep?: number; maxAgeDays?: number } = {}): string[] {
  const keep = Math.max(1, Math.trunc(opts.keep ?? MIGRATION_BACKUP_KEEP))
  const maxAgeMs = (opts.maxAgeDays ?? MIGRATION_BACKUP_MAX_AGE_DAYS) * 86_400_000
  const files = listDir(dir)
    .map((n) => {
      const m = MIGRATION_RE.exec(n)
      return m ? { n, at: Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`) } : undefined
    })
    .filter((x): x is { n: string; at: number } => x !== undefined && Number.isFinite(x.at))
    .sort((a, b) => b.at - a.at)
  const removed: string[] = []
  for (const x of files.slice(keep)) {
    if (now.getTime() - x.at > maxAgeMs) {
      rmSync(join(dir, x.n), { force: true })
      removed.push(x.n)
    }
  }
  return removed
}

/**
 * Take today's backup if there is none yet, then apply both retention rules. `backup` is Store.backup (it goes through
 * writeScrubbedBackup, so the copy has no memory, mail cache, private preview or money history). Throws what the backup threw;
 * the service below keeps that inside the feature.
 */
export async function runDailyBackup(opts: {
  backup: (destFile: string) => Promise<void>
  dir: string
  dbFile: string
  now: Date
  keep?: number
}): Promise<DailyBackupResult> {
  const dest = dailyBackupFile(opts.dir, opts.dbFile, opts.now)
  const result: DailyBackupResult = { removed: [] }
  if (!existsSync(dest)) {
    await opts.backup(dest)
    result.created = dest
  }
  result.removed.push(...pruneDailyBackups(opts.dir, dbStem(opts.dbFile), opts.keep), ...pruneMigrationBackups(opts.dir, opts.now))
  return result
}

export interface BackupServiceDeps {
  backup: (destFile: string) => Promise<void>
  /** DATA_DIR/backups */
  dir: string
  dbFile: string
  now: () => Date
  /** Only the file name and counts are logged: never a row. */
  log: { info(msg: string, meta?: Record<string, unknown>): void; warn(msg: string, meta?: Record<string, unknown>): void }
  /** How often to check whether today's backup exists (default one hour). The check is a file-exists test. */
  checkEveryMs?: number
  /** The first check after start (default 30 seconds, so start-up is not slowed). */
  firstAfterMs?: number
}

export interface BackupService {
  /** Take today's backup now if it is missing. Never throws: a failure is logged and `ok` is false. */
  runNow(): Promise<{ ok: boolean; created?: string; removed: string[] }>
  start(): void
  stop(): void
}

/**
 * The daily backup service (a feature's start/stop pair; the integrator wires it in app.ts). A failure of any kind stays
 * here: it is logged as one warning with the message and the daemon carries on (no process-wide crash policy).
 */
export function createBackupService(deps: BackupServiceDeps): BackupService {
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = true
  const runNow: BackupService['runNow'] = async () => {
    try {
      const r = await runDailyBackup({ backup: deps.backup, dir: deps.dir, dbFile: deps.dbFile, now: deps.now() })
      if (r.created) deps.log.info('daily backup written', { file: basename(r.created), pruned: r.removed.length })
      return { ok: true, created: r.created, removed: r.removed }
    } catch (err) {
      deps.log.warn('daily backup failed', { error: err instanceof Error ? err.message.slice(0, 200) : 'unknown' })
      return { ok: false, removed: [] }
    }
  }
  const schedule = (ms: number): void => {
    timer = setTimeout(() => {
      void runNow().finally(() => {
        if (!stopped) schedule(deps.checkEveryMs ?? 3_600_000)
      })
    }, ms)
    timer.unref?.()
  }
  return {
    runNow,
    start() {
      if (!stopped) return
      stopped = false
      schedule(deps.firstAfterMs ?? 30_000)
    },
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      timer = undefined
    },
  }
}

/**
 * Restore a backup to `destFile` (a path that does not exist yet; refuses to overwrite). The source is opened read-only,
 * must pass `integrity_check`, and is written with VACUUM INTO (a consistent, compact copy; no -wal file travels with it).
 * The restored file holds no memory, mail cache or money history (the backup never had them): the daemon re-syncs those.
 * Start the daemon with DATA_DIR pointing at a folder holding the restored file as app.db; its migrations run as usual.
 */
export function restoreBackup(backupFile: string, destFile: string): void {
  if (!existsSync(backupFile) || !statSync(backupFile).isFile()) throw new Error(`no such backup: ${basename(backupFile)}`)
  if (existsSync(destFile)) throw new Error(`restore target already exists: ${basename(destFile)}`)
  mkdirSync(dirname(destFile), { recursive: true })
  const src = new Database(backupFile, { readonly: true })
  try {
    if (src.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error(`backup failed its integrity check: ${basename(backupFile)}`)
    const tmp = `${destFile}${PARTIAL}`
    rmSync(tmp, { force: true })
    try {
      src.prepare('VACUUM INTO ?').run(tmp)
      // Backups made before the scrub existed still hold a Claude conversation id: drop it here too, before the rename.
      const out = new Database(tmp)
      try {
        out.pragma('secure_delete = ON')
        if (hasTable(out, 'kv')) out.prepare(`DELETE FROM kv WHERE key LIKE 'lane.%.backendSessionId'`).run()
        out.exec('VACUUM')
      } finally {
        out.close()
      }
      renameSync(tmp, destFile)
    } finally {
      rmSync(tmp, { force: true })
    }
  } finally {
    src.close()
  }
}
