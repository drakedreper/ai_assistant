import type Database from 'better-sqlite3'
import { MIGRATIONS } from './registry'
import type { Migration } from './types'

export type { Migration } from './types'
export { MIGRATIONS } from './registry'

/**
 * Schema migrations, keyed on PRAGMA user_version. One file per migration (`NNNN-name.ts`), listed in `registry.ts`.
 * Append only: never edit a shipped migration. Each migration runs once, inside a transaction, together with the
 * user_version bump.
 */
export const LATEST_VERSION = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0

export class MigrationError extends Error {
  override name = 'MigrationError'
}

/** Where `db` stands: its version, the latest one, and whether a migration would run. Throws for a newer database. */
export function pendingMigrations(db: Database.Database, migrations: readonly Migration[] = MIGRATIONS): { from: number; latest: number; pending: boolean } {
  const from = Number(db.pragma('user_version', { simple: true }))
  const latest = migrations[migrations.length - 1]?.version ?? 0
  if (from > latest) {
    throw new MigrationError(`database schema version ${from} is newer than this daemon supports (${latest}); upgrade the daemon`)
  }
  return { from, latest, pending: from < latest }
}

/**
 * Bring `db` up to the latest schema. Safe to call repeatedly. Refuses a database written by a newer daemon,
 * because running old code against a newer schema silently corrupts data. The pre-migration backup is openStore's job.
 */
export function migrate(db: Database.Database, migrations: readonly Migration[] = MIGRATIONS): { from: number; to: number } {
  const { from } = pendingMigrations(db, migrations)
  let current = from
  for (const m of migrations) {
    if (m.version <= current) continue
    const run = db.transaction(() => {
      m.up(db)
      // user_version cannot be a bound parameter; the value is a trusted integer from the migration list.
      db.pragma(`user_version = ${Math.trunc(m.version)}`)
    })
    run()
    current = m.version
  }
  return { from, to: current }
}
