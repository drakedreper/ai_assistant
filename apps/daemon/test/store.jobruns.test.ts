import { afterEach, describe, expect, it } from 'vitest'
import { JobRunStore, openStore } from '../src/store'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c()
})

function jobs(): JobRunStore {
  const s = openStore({ file: ':memory:' })
  cleanups.push(() => s.close())
  return new JobRunStore(s)
}

describe('JobRunStore (job_runs, migration 0005)', () => {
  it('records a run from start to finish', () => {
    const j = jobs()
    const id = j.start({ job: 'brain.reindex', kind: 'scheduled', started: '2026-11-29T10:00:00.000Z' })
    expect(j.get(id)).toEqual({ id, job: 'brain.reindex', kind: 'scheduled', started: '2026-11-29T10:00:00.000Z' })
    expect(
      j.finish(id, { finished: '2026-11-29T10:00:05.000Z', outcome: 'ok', stats: { notes: 12 }, costUsd: 0.02, commitSha: 'abc123' }),
    ).toBe(true)
    expect(j.get(id)).toEqual({
      id,
      job: 'brain.reindex',
      kind: 'scheduled',
      started: '2026-11-29T10:00:00.000Z',
      finished: '2026-11-29T10:00:05.000Z',
      outcome: 'ok',
      stats: { notes: 12 },
      costUsd: 0.02,
      commitSha: 'abc123',
    })
    expect(j.finish(9999, { finished: 'x', outcome: 'ok' })).toBe(false)
  })

  it('keeps a failed run with its error code, and a zero cost', () => {
    const j = jobs()
    const id = j.start({ job: 'mail.sync', kind: 'manual', started: '1' })
    j.finish(id, { finished: '2', outcome: 'failed', errorCode: 'timeout', costUsd: 0 })
    expect(j.get(id)).toMatchObject({ outcome: 'failed', errorCode: 'timeout', costUsd: 0 })
  })

  it('lists newest first, per job, and prunes to the newest N of one job', () => {
    const j = jobs()
    for (const t of ['1', '3', '2']) j.start({ job: 'a', kind: 'scheduled', started: t })
    j.start({ job: 'b', kind: 'scheduled', started: '9' })
    expect(j.list().map((r) => r.started)).toEqual(['9', '3', '2', '1'])
    expect(j.list({ job: 'a' }).map((r) => r.started)).toEqual(['3', '2', '1'])
    expect(j.latest('a')?.started).toBe('3')
    expect(j.latest('none')).toBeUndefined()
    expect(j.prune('a', 1)).toBe(2)
    expect(j.list().map((r) => `${r.job}${r.started}`)).toEqual(['b9', 'a3'])
  })
})
