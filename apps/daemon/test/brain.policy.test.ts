import { describe, expect, it } from 'vitest'
import { assertAllowed, decide, PolicyError, type VaultActor, type VaultOp } from '../src/brain/policy'

const OPS: VaultOp[] = ['create', 'append', 'replace', 'overwrite', 'delete']
const ACTORS: VaultActor[] = ['user', 'assistant', 'job']

/** Expected allowed write ops per area and actor (the table in policy.ts). */
const MATRIX: Record<string, Record<VaultActor, VaultOp[]>> = {
  '00-core/persona.md': { user: OPS, assistant: [], job: [] },
  '10-strategy/q4.md': { user: OPS, assistant: [], job: [] },
  '20-journal/2026/2026-11-30.md': { user: OPS, assistant: ['create', 'append'], job: ['create', 'append'] },
  '50-inbox/idea.md': { user: OPS, assistant: ['create'], job: ['create'] },
  '30-knowledge/sqlite-wal.md': { user: OPS, assistant: ['create', 'append', 'replace'], job: ['create', 'append', 'replace'] },
  '40-projects/atlas/README.md': { user: OPS, assistant: ['create', 'append', 'replace'], job: ['create', 'append', 'replace'] },
  '50-inbox/_quarantine/mail.md': { user: ['delete'], assistant: [], job: [] },
  '_system/proposals/p1.md': { user: [], assistant: ['create'], job: ['create'] },
  '_system/index.md': { user: OPS, assistant: [], job: [] },
  'raw/source.md': { user: [], assistant: [], job: [] },
  'secondbrain/tasks.md': { user: [], assistant: [], job: [] },
  'loose-note.md': { user: [], assistant: [], job: [] },
}

describe('write policy matrix (trusted input)', () => {
  for (const [path, byActor] of Object.entries(MATRIX)) {
    for (const actor of ACTORS) {
      for (const op of OPS) {
        const want = byActor[actor].includes(op)
        it(`${actor} ${op} ${path}: ${want ? 'allowed' : 'refused'}`, () => {
          expect(decide(actor, op, path).allow).toBe(want)
        })
      }
    }
  }

  it('core and strategy refusals point at the proposal route', () => {
    expect(decide('assistant', 'replace', '00-core/values.md')).toMatchObject({ allow: false, via: 'proposal' })
    expect(decide('job', 'create', '10-strategy/new.md')).toMatchObject({ allow: false, via: 'proposal' })
  })
})

describe('untrusted input (mail) goes to the quarantine or a proposal only', () => {
  it.each(ACTORS)('%s', (actor) => {
    expect(decide(actor, 'create', '50-inbox/_quarantine/m.md', { source: 'mail' }).allow).toBe(true)
    expect(decide(actor, 'create', '_system/proposals/p.md', { source: 'mail' }).allow).toBe(actor !== 'user')
    for (const path of ['50-inbox/m.md', '30-knowledge/x.md', '20-journal/2026/2026-11-30.md', '40-projects/a/README.md', '00-core/persona.md']) {
      for (const op of OPS) expect(decide(actor, op, path, { source: 'mail' })).toMatchObject({ allow: false, via: 'quarantine' })
    }
    expect(decide(actor, 'append', '50-inbox/_quarantine/m.md', { source: 'mail' }).allow).toBe(false)
  })

  it('trusted text cannot be written into the quarantine (it would be mislabelled untrusted)', () => {
    expect(decide('assistant', 'create', '50-inbox/_quarantine/m.md').allow).toBe(false)
  })
})

describe('reads', () => {
  it('only you read the quarantine; everything else is readable', () => {
    expect(decide('user', 'read', '50-inbox/_quarantine/m.md').allow).toBe(true)
    expect(decide('assistant', 'read', '50-inbox/_quarantine/m.md').allow).toBe(false)
    expect(decide('job', 'read', '50-inbox/_quarantine/m.md').allow).toBe(false)
    expect(decide('assistant', 'read', '00-core/persona.md').allow).toBe(true)
    expect(decide('assistant', 'read', 'raw/x.md').allow).toBe(true)
  })

  it('an unknown op is refused', () => {
    expect(decide('user', 'chmod' as VaultOp, '30-knowledge/x.md').allow).toBe(false)
  })
})

describe('assertAllowed', () => {
  it('throws a PolicyError with the reason and the way round', () => {
    try {
      assertAllowed('assistant', 'overwrite', '00-core/persona.md')
      expect.unreachable()
    } catch (err) {
      expect(err).toBeInstanceOf(PolicyError)
      expect((err as PolicyError).via).toBe('proposal')
    }
    expect(() => assertAllowed('user', 'overwrite', '00-core/persona.md')).not.toThrow()
  })
})
