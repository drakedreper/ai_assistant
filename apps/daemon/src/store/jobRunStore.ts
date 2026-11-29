import type Database from 'better-sqlite3'
import type { Store } from './store'

/** A row of `job_runs` (migration 0005): one run of a background job. */
export interface JobRun {
  id: number
  job: string
  kind: string
  started: string
  finished?: string
  outcome?: string
  errorCode?: string
  /** Counts and ids only: never mail, note or memory text, secrets or tokens. */
  stats?: Record<string, unknown>
  costUsd?: number
  commitSha?: string
}

export interface JobRunStart {
  job: string
  kind: string
  started: string
}

export interface JobRunFinish {
  finished: string
  outcome: string
  errorCode?: string
  stats?: Record<string, unknown>
  costUsd?: number
  commitSha?: string
}

type Row = Record<string, unknown>

const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined)

function parseStats(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'string') return undefined
  try {
    const v = JSON.parse(raw) as unknown
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

function toRun(r: Row): JobRun {
  const finished = optStr(r.finished)
  const outcome = optStr(r.outcome)
  const errorCode = optStr(r.error_code)
  const stats = parseStats(r.stats_json)
  const commitSha = optStr(r.commit_sha)
  return {
    id: Number(r.id),
    job: String(r.job),
    kind: String(r.kind),
    started: String(r.started),
    ...(finished ? { finished } : {}),
    ...(outcome ? { outcome } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(stats ? { stats } : {}),
    ...(typeof r.cost_usd === 'number' ? { costUsd: r.cost_usd } : {}),
    ...(commitSha ? { commitSha } : {}),
  }
}

/**
 * The generic job-run log (one table for every background job, so features never add colliding migrations). A thin
 * repository like StageStore: the SQL for `job_runs` lives here and nowhere else.
 */
export class JobRunStore {
  private readonly db: Database.Database
  private readonly cache = new Map<string, Database.Statement>()

  constructor(store: Store) {
    this.db = store.db
  }

  private st(sql: string): Database.Statement {
    let s = this.cache.get(sql)
    if (!s) {
      s = this.db.prepare(sql)
      this.cache.set(sql, s)
    }
    return s
  }

  /** Record that a run started; returns its id for finish(). */
  start(r: JobRunStart): number {
    const res = this.st('INSERT INTO job_runs (job, kind, started) VALUES (?, ?, ?)').run(r.job, r.kind, r.started)
    return Number(res.lastInsertRowid)
  }

  /** Record how a run ended. Returns false for an unknown id. */
  finish(id: number, f: JobRunFinish): boolean {
    return (
      this.st(
        `UPDATE job_runs SET finished = ?, outcome = ?, error_code = ?, stats_json = ?, cost_usd = ?, commit_sha = ? WHERE id = ?`,
      ).run(f.finished, f.outcome, f.errorCode ?? null, f.stats ? JSON.stringify(f.stats) : null, f.costUsd ?? null, f.commitSha ?? null, id).changes > 0
    )
  }

  get(id: number): JobRun | undefined {
    const r = this.st('SELECT * FROM job_runs WHERE id = ?').get(id) as Row | undefined
    return r ? toRun(r) : undefined
  }

  /** Newest first; one job's runs when `job` is given. */
  list(opts: { job?: string; limit?: number } = {}): JobRun[] {
    const limit = Math.max(1, Math.min(1000, Math.trunc(opts.limit ?? 50)))
    const rows = (opts.job === undefined
      ? this.st('SELECT * FROM job_runs ORDER BY started DESC, id DESC LIMIT ?').all(limit)
      : this.st('SELECT * FROM job_runs WHERE job = ? ORDER BY started DESC, id DESC LIMIT ?').all(opts.job, limit)) as Row[]
    return rows.map(toRun)
  }

  /** The newest run of a job, finished or not. */
  latest(job: string): JobRun | undefined {
    return this.list({ job, limit: 1 })[0]
  }

  /** Keep only the newest `keep` runs of a job. Returns how many were removed. */
  prune(job: string, keep: number): number {
    return this.st(
      `DELETE FROM job_runs WHERE job = ? AND id NOT IN (SELECT id FROM job_runs WHERE job = ? ORDER BY started DESC, id DESC LIMIT ?)`,
    ).run(job, job, Math.max(0, Math.trunc(keep))).changes
  }
}
