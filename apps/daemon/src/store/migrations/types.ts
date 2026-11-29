import type Database from 'better-sqlite3'

/**
 * One schema migration. It lives in its own file, `NNNN-short-name.ts`, where NNNN is `version` padded to four digits, and
 * it is listed once in `registry.ts`. Append only: never edit a shipped migration, add the next number instead.
 */
export interface Migration {
  version: number
  name: string
  up(db: Database.Database): void
}
