import type { BrainLayer, BrainSearchHit, Note, NoteDetail, VaultStatus } from '@ai-assistant/shared'
import type { GraphNoteInput } from '@ai-assistant/stage-core'
import type { BrainPort } from '../ports/brain'
import { plainExcerpt } from './frontmatter'
import type { VaultIndex } from './indexer'

/**
 * Search over the vault index (plan phase 5, ADR 0004 point 6): FTS5 with BM25, re-scored by importance, status and
 * (for the journal) recency. The model never writes MATCH syntax: sanitizeQuery keeps letters and digits only and builds
 * the expression itself. Tools search with audience 'tool', which leaves out private and sensitive notes and the
 * quarantine (a private note is returned only by an explicit read of its path); the Brain screen searches with 'user'.
 */

const STOPWORDS = new Set(
  'a an and are as at be but by can did do does for from had has have how i if in into is it its me my of on or our so than that the their them then there these they this to was we were what when where which who whom why will with would you your about after before did does done get got just more most much not now only over same some such too very'.split(' '),
)

const MAX_TOKENS = 16
const CANDIDATES = 200
/** Column weights for bm25(): title, aliases, tags, headings, body. */
const WEIGHTS = [8, 6, 4, 3, 1] as const
const DAY_MS = 86_400_000

/** The query's search terms: NFKC, lower case, letters and digits only, stopwords dropped, at most 16, in order. */
export function queryTokens(query: string): string[] {
  const raw = query.normalize('NFKC').toLowerCase().slice(0, 1000).match(/[\p{L}\p{N}]+/gu) ?? []
  const out: string[] = []
  for (const t of raw) {
    if (t.length > 64) continue
    if (STOPWORDS.has(t) || (t.length < 2 && !/\d/.test(t))) continue
    if (!out.includes(t)) out.push(t)
    if (out.length >= MAX_TOKENS) break
  }
  return out
}

/**
 * A safe FTS5 MATCH expression for `query`, or undefined when nothing searchable is left. Every term is a quoted string
 * of letters and digits (so no operator, column filter or NEAR can come through) with a prefix star when it is 3+ long.
 */
export function sanitizeQuery(query: string): string | undefined {
  const tokens = queryTokens(query)
  if (tokens.length === 0) return undefined
  return tokens.map((t) => (t.length >= 3 ? `"${t}"*` : `"${t}"`)).join(' OR ')
}

export interface SearchOptions {
  /** 'tool': no private, sensitive or quarantined notes. 'user': everything. Default 'tool' (the safe one). */
  audience?: 'tool' | 'user'
  limit?: number
  layers?: readonly BrainLayer[]
  /** For recency (tests pin it). */
  now?: Date
}

interface Candidate {
  rowid: number
  path: string
  title: string
  layer: BrainLayer
  status: string
  importance: number
  updated: string
  body: string
  rank: number
}

/** The ranking multiplier for a note (exported for tests). */
export function rankFactor(n: { layer: BrainLayer; status: string; importance: number; updated: string }, now: Date): number {
  let f = 1 + 0.08 * (Math.min(5, Math.max(1, n.importance)) - 3)
  if (n.status === 'superseded') f *= 0.6
  else if (n.status === 'archived') f *= 0.5
  if (n.layer === 'episodic') {
    const age = Math.max(0, (now.getTime() - Date.parse(n.updated)) / DAY_MS)
    if (Number.isFinite(age)) f *= 0.6 + 0.4 * Math.pow(0.5, age / 30)
  }
  return f
}

/** The heading a position in the body sits under. */
function headingBefore(body: string, at: number): string | undefined {
  let found: string | undefined
  const re = /^#{1,6}[ \t]+(.+)$/gm
  for (let m = re.exec(body); m && m.index <= at; m = re.exec(body)) found = m[1]?.trim()
  return found?.slice(0, 200)
}

/** Ranked, cited hits for `query`. */
export function searchIndex(index: VaultIndex, query: string, opts: SearchOptions = {}): BrainSearchHit[] {
  const match = sanitizeQuery(query)
  if (!match) return []
  const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 10)))
  const audience = opts.audience ?? 'tool'
  const now = opts.now ?? new Date()
  const where: string[] = ['fts MATCH @match']
  if (audience === 'tool') where.push("n.sensitivity = 'normal'", 'n.quarantined = 0')
  const params: Record<string, string | number> = { match, cap: CANDIDATES }
  if (opts.layers && opts.layers.length > 0) {
    where.push(`n.layer IN (${opts.layers.map((_, i) => `@layer${i}`).join(', ')})`)
    opts.layers.forEach((l, i) => (params[`layer${i}`] = l))
  }
  let rows: Candidate[]
  try {
    rows = index.db
      .prepare(
        `SELECT n.rowid AS rowid, n.path, n.title, n.layer, n.status, n.importance, n.updated, n.body,
                bm25(fts, ${WEIGHTS.join(', ')}) AS rank
         FROM fts JOIN notes n ON n.rowid = fts.rowid
         WHERE ${where.join(' AND ')}
         ORDER BY rank LIMIT @cap`,
      )
      .all(params) as Candidate[]
  } catch {
    return [] // a query FTS5 still refuses is a miss, never an error the model can probe
  }
  const tokens = queryTokens(query)
  const scored = rows
    .map((r) => ({ r, score: -r.rank * rankFactor(r, now) }))
    .sort((a, b) => b.score - a.score || (a.r.path < b.r.path ? -1 : 1))
    .slice(0, limit)
  const snip = index.db.prepare(`SELECT snippet(fts, 4, '', '', ' ... ', 40) AS s FROM fts WHERE fts MATCH ? AND rowid = ?`)
  return scored.map(({ r, score }) => {
    let snippet = ((snip.get(match, r.rowid) as { s: string } | undefined)?.s ?? '').replace(/\s+/g, ' ').trim()
    if (!snippet || snippet === '...') snippet = plainExcerpt(r.body, 300)
    const lower = r.body.toLowerCase()
    let at = -1
    for (const t of tokens) {
      const i = lower.indexOf(t)
      if (i >= 0 && (at < 0 || i < at)) at = i
    }
    const heading = at >= 0 ? headingBefore(r.body, at) : undefined
    return {
      path: r.path,
      title: r.title,
      layer: r.layer,
      snippet: snippet.slice(0, 600),
      score: Math.round(score * 1000) / 1000,
      ...(heading ? { heading } : {}),
    }
  })
}

// ---------------------------------------------------------------- the BrainPort over the live vault

export interface IndexBrainPortOptions {
  /** The live vault's state for the Snapshot. */
  status: () => VaultStatus
  /** Which audience search() serves. Default 'user' (the port feeds the Brain screen; the tools search with 'tool'). */
  audience?: 'tool' | 'user'
  now?: () => Date
}

/**
 * BrainPort over the vault index: what replaces FixtureBrainPort while the brain feature is on (wiring: feature.ts).
 * Synchronous like the interface (better-sqlite3 is). notes() carry a cut body (bodyTruncated); note() the whole one.
 * graphNotes() leaves out private, sensitive and quarantined notes and sends links, never bodies, to the stage
 * (PRIVACY open item 6).
 */
export class IndexBrainPort implements BrainPort {
  readonly kind = 'vault' as const

  constructor(
    private readonly index: VaultIndex,
    private readonly opts: IndexBrainPortOptions,
  ) {}

  notes(): Note[] {
    return this.index.notes()
  }

  note(path: string): NoteDetail | undefined {
    const note = this.index.note(path)
    if (!note || !note.hash) return undefined
    return { note, hash: note.hash, backlinks: this.index.backlinks(path) }
  }

  search(query: string, limit = 10): BrainSearchHit[] {
    return searchIndex(this.index, query, { audience: this.opts.audience ?? 'user', limit, now: this.opts.now?.() ?? new Date() })
  }

  graphNotes(): GraphNoteInput[] {
    const shown = this.index.notes().filter((n) => n.sensitivity === 'normal' && !n.quarantined)
    const ids = new Set(shown.map((n) => n.path))
    // Links to a hidden note are dropped too: its path alone can say too much.
    return shown.map((n) => ({ id: n.path, title: n.title, layer: n.layer, importance: n.importance, links: (n.links ?? []).filter((l) => ids.has(l)) }))
  }

  status(): VaultStatus | undefined {
    return this.opts.status()
  }
}
