import { migration0001 } from './0001-core-tables'
import { migration0002 } from './0002-agent-events-usage-lane-sessions'
import { migration0003 } from './0003-stage'
import { migration0004 } from './0004-approvals-sensitive'
import { migration0005 } from './0005-job-runs'
import type { Migration } from './types'

/**
 * Every schema migration, in order, keyed on PRAGMA user_version. Append only: add the next `NNNN-name.ts` file and one line
 * here. test/store.migrations.test.ts fails on a gap, a duplicate, a file that is not listed, or a file whose number does not
 * match its version (a lower number merged after a higher one would never run on a database that already upgraded).
 */
export const MIGRATIONS: readonly Migration[] = [migration0001, migration0002, migration0003, migration0004, migration0005]
