import { readFileSync } from 'node:fs'
import * as nodePath from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { BrainSearchHit, NoteDetail, VaultStatus } from '@ai-assistant/shared'
import { Vault } from '../src/brain/vaultFs'
import { IndexBrainPort, queryTokens, rankFactor, sanitizeQuery, searchIndex } from '../src/brain/search'
import { FIXTURE_NOW, removeDir, tempDir, writeFixtureVault } from './fixtures/brain-eval/vault'

const here = nodePath.dirname(fileURLToPath(import.meta.url))
const evalSet = JSON.parse(readFileSync(nodePath.join(here, 'fixtures', 'brain-eval', 'questions.json'), 'utf8')) as { questions: { q: string; expect: string[] }[] }

describe('FTS5 is compiled into the better-sqlite3 binary', () => {
  it('creates an fts5 table with the porter tokenizer and answers a MATCH', () => {
    const db = new Database(':memory:')
    try {
      db.exec("CREATE VIRTUAL TABLE t USING fts5(body, tokenize = 'porter unicode61 remove_diacritics 2')")
      db.prepare('INSERT INTO t (body) VALUES (?)').run('budgeting with envelopes')
      expect(db.prepare("SELECT count(*) AS n FROM t WHERE t MATCH '\"budget\"*'").get()).toEqual({ n: 1 })
    } finally {
      db.close()
    }
  })
})

describe('query sanitiser: no raw MATCH syntax reaches FTS5', () => {
  it('keeps letters and digits only, quotes every term, drops stopwords', () => {
    expect(sanitizeQuery('what is the trust ladder?')).toBe('"trust"* OR "ladder"*')
    expect(sanitizeQuery('title:secret OR body:x')).toBe('"title"* OR "secret"* OR "body"*')
    expect(sanitizeQuery('NEAR(a b) "unbalanced * ^col')).toBe('"near"* OR "unbalanced"* OR "col"*')
    expect(sanitizeQuery('T0 to T4')).toBe('"t0" OR "t4"')
    expect(sanitizeQuery('the of and')).toBeUndefined()
    expect(sanitizeQuery('')).toBeUndefined()
    expect(queryTokens('a '.repeat(50) + Array.from({ length: 40 }, (_, i) => `w${i}x`).join(' ')).length).toBe(16)
  })

  it('ranks importance up, superseded and archived down, and old journal days down', () => {
    const now = new Date('2026-11-30T00:00:00Z')
    const base = { layer: 'semantic' as const, status: 'active', importance: 3, updated: now.toISOString() }
    expect(rankFactor({ ...base, importance: 5 }, now)).toBeGreaterThan(rankFactor(base, now))
    expect(rankFactor({ ...base, status: 'superseded' }, now)).toBeLessThan(rankFactor(base, now))
    expect(rankFactor({ ...base, status: 'archived' }, now)).toBeLessThan(rankFactor(base, now))
    const old = { ...base, layer: 'episodic' as const, updated: '2026-06-01T00:00:00Z' }
    expect(rankFactor(old, now)).toBeLessThan(rankFactor({ ...old, updated: now.toISOString() }, now))
    // Recency is for the journal only: an old knowledge note keeps its weight.
    expect(rankFactor({ ...base, updated: '2026-06-01T00:00:00Z' }, now)).toBe(rankFactor(base, now))
  })
})

describe('search over the fixture vault (real files, real git, real FTS5)', () => {
  let dir: string
  let vault: Vault

  beforeAll(async () => {
    dir = tempDir()
    writeFixtureVault(dir)
    vault = await Vault.open({ dir, now: () => FIXTURE_NOW })
  })

  afterAll(async () => {
    await vault?.close()
    removeDir(dir)
  })

  it(`recall@5 >= 0.8 on the ${evalSet.questions.length}-question eval set`, () => {
    expect(evalSet.questions.length).toBeGreaterThanOrEqual(30)
    expect(evalSet.questions.length).toBeLessThanOrEqual(50)
    const misses: string[] = []
    for (const { q, expect: want } of evalSet.questions) {
      const top = searchIndex(vault.index, q, { audience: 'user', limit: 5, now: FIXTURE_NOW }).map((h) => h.path)
      if (!want.some((w) => top.includes(w))) misses.push(`${q} -> ${top.join(', ')}`)
    }
    const recall = 1 - misses.length / evalSet.questions.length
    // Printed so a regression shows which questions it lost.
    if (misses.length) console.log(`brain eval: recall@5 ${recall.toFixed(3)}, misses:\n  ${misses.join('\n  ')}`)
    else console.log(`brain eval: recall@5 ${recall.toFixed(3)}`)
    expect(recall).toBeGreaterThanOrEqual(0.8)
  })

  it('hits are schema-valid cited snippets, never whole notes', () => {
    const hits = searchIndex(vault.index, 'sqlite wal checkpoint', { audience: 'user', now: FIXTURE_NOW })
    expect(hits.length).toBeGreaterThan(0)
    for (const h of hits) {
      expect(BrainSearchHit.safeParse(h).success).toBe(true)
      expect(h.snippet.length).toBeLessThanOrEqual(600)
    }
    expect(hits[0]!.path).toBe('30-knowledge/sqlite-wal.md')
    expect(hits[0]!.heading).toBeDefined()
  })

  it("tool searches leave out private and sensitive notes; the user's search finds them", () => {
    const q = 'runway savings rate eighteen months'
    const user = searchIndex(vault.index, q, { audience: 'user', now: FIXTURE_NOW }).map((h) => h.path)
    const tool = searchIndex(vault.index, q, { audience: 'tool', now: FIXTURE_NOW }).map((h) => h.path)
    expect(user).toContain('10-strategy/financial-independence.md')
    expect(tool).not.toContain('10-strategy/financial-independence.md')
    // The default audience is the safe one.
    expect(searchIndex(vault.index, q, { now: FIXTURE_NOW }).map((h) => h.path)).not.toContain('10-strategy/financial-independence.md')
    const reflection = searchIndex(vault.index, 'saying yes too fast', { audience: 'tool', now: FIXTURE_NOW }).map((h) => h.path)
    expect(reflection).not.toContain('20-journal/reflections/saying-yes-too-fast.md')
  })

  it('a superseded note ranks below the note that replaced it', () => {
    const hits = searchIndex(vault.index, 'positioning productivity toolmaker independent builders', { audience: 'user', now: FIXTURE_NOW }).map((h) => h.path)
    expect(hits.indexOf('10-strategy/q4-positioning.md')).toBeGreaterThanOrEqual(0)
    expect(hits.indexOf('10-strategy/q4-positioning.md')).toBeLessThan(hits.indexOf('10-strategy/q3-positioning.md'))
  })

  it('hostile query text is a miss, never an error', () => {
    for (const q of ['"', '*', 'AND OR NOT', 'col:"x"', ')(', 'x'.repeat(5000), '\u0000'.normalize()]) {
      expect(() => searchIndex(vault.index, q, { audience: 'user' })).not.toThrow()
    }
  })

  it('IndexBrainPort: notes, note detail with backlinks, search and the stage graph', () => {
    const port = new IndexBrainPort(vault.index, { status: () => vault.status(), now: () => FIXTURE_NOW })
    expect(port.kind).toBe('vault')
    const notes = port.notes()
    expect(notes.length).toBe(writeFixtureVault(tempDirOnce()).length)
    const detail = port.note('30-knowledge/sqlite-wal.md')!
    expect(NoteDetail.safeParse(detail).success).toBe(true)
    expect(detail.backlinks.map((b) => b.path)).toContain('40-projects/atlas/README.md')
    expect(detail.note.links).toContain('40-projects/atlas/README.md')
    expect(port.note('30-knowledge/nope.md')).toBeUndefined()
    expect(port.search('envelope budget')[0]?.path).toBe('30-knowledge/envelope-budgeting.md')
    expect(VaultStatus.safeParse(port.status()).success).toBe(true)
    const graph = port.graphNotes()
    const ids = graph.map((g) => g.id)
    expect(ids).not.toContain('10-strategy/financial-independence.md')
    expect(ids).not.toContain('20-journal/reflections/saying-yes-too-fast.md')
    // No bodies to the stage, and no link to a hidden note either.
    for (const g of graph) {
      expect(g.body).toBeUndefined()
      expect(g.links ?? []).not.toContain('10-strategy/financial-independence.md')
    }
  })
})

let extraDir: string | undefined
function tempDirOnce(): string {
  if (extraDir) removeDir(extraDir)
  extraDir = tempDir()
  return extraDir
}
afterAll(() => {
  if (extraDir) removeDir(extraDir)
})
