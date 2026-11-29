import type { Migration } from './types'

export const migration0005: Migration = {
  version: 5,
  name: 'job runs',
  up(db) {
    // One generic log of background job runs (the brain jobs, the scheduler, the reader). One table for every job, so no two
    // features add colliding migrations. stats_json holds counts and ids only: never mail text, note text, memory text,
    // secrets or tokens (the same rule as logs and audit). error_code is a short code, not an exception message.
    db.exec(`
      CREATE TABLE job_runs (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        job         TEXT NOT NULL,
        kind        TEXT NOT NULL,
        started     TEXT NOT NULL,
        finished    TEXT,
        outcome     TEXT,
        error_code  TEXT,
        stats_json  TEXT,
        cost_usd    REAL,
        commit_sha  TEXT
      );
      CREATE INDEX job_runs_job_started ON job_runs(job, started);
    `)
  },
}
