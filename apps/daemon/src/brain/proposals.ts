import { structuredPatch } from 'diff'
import type { Proposal } from '@ai-assistant/shared'
import type { Store } from '../store'
import { serializeNote, type FmValue } from './frontmatter'
import type { VaultIndex } from './indexer'
import { areaOf, PROPOSALS_FOLDER } from './paths'
import { VAULT_LIMITS, VaultError, type Vault } from './vaultFs'

/**
 * Proposals (plan phase 5, ADR 0004 point 5): the ONLY way the assistant (or a job) changes a core or strategy note. A
 * proposal is a set of exact replacements against the note as it was (its hash), stored as an app-owned file in
 * _system/proposals/<id>.md inside the vault (git-versioned, never in the app database: the proposed text is personal).
 * The app database keeps only the decision per id (status, time, commit): no text. Approving applies the replacements
 * through the user's own save path, refused (409) when the note changed since the proposal was written.
 */

/** kv key: Record<proposal id, ProposalDecision>. Ids, statuses, times and commit ids only (never text). */
export const KV_VAULT_PROPOSALS = 'brain.vaultProposalDecisions'

export interface ProposalDecision {
  status: 'approved' | 'rejected'
  decidedAt: string
  commit?: string
}

export interface Replacement {
  old: string
  new: string
}

/** What the proposal file holds (in a json block of its body). */
interface StoredProposal {
  v: 1
  id: string
  targetPath: string
  title: string
  rationale: string
  replacements: Replacement[]
  diff: string[]
  createdAt: string
  baseHash: string
  source: 'chat' | 'job' | 'mail'
}

const MAX_DIFF_LINES = 2_000
const ID = /^pr-[a-z0-9-]{4,60}$/

export const proposalPath = (id: string): string => `${PROPOSALS_FOLDER}/${id}.md`
export const isProposalPath = (rel: string): boolean => areaOf(rel).kind === 'proposals'

/** The one replacement a unified diff (one hunk, no line numbers needed) stands for: context and '-' lines become '+' lines. */
export function diffToReplacement(lines: readonly string[]): Replacement | undefined {
  const old: string[] = []
  const next: string[] = []
  for (const l of lines) {
    if (l.startsWith('---') || l.startsWith('+++') || l.startsWith('@@') || l.startsWith('\\')) continue
    const tag = l[0]
    const rest = l.slice(1)
    if (tag === ' ' || l === '') {
      old.push(rest)
      next.push(rest)
    } else if (tag === '-') old.push(rest)
    else if (tag === '+') next.push(rest)
    else return undefined
  }
  const o = old.join('\n')
  return o.trim() ? { old: o, new: next.join('\n') } : undefined
}

/** Apply the replacements in order: each `old` must occur exactly once in the text as it is at that step. */
export function applyReplacements(text: string, reps: readonly Replacement[]): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  let out = text
  for (const r of reps) {
    const find = r.old.replace(/\r?\n/g, eol)
    if (!find) throw new VaultError('no_match', 'a replacement has no text to replace')
    const at = out.indexOf(find)
    if (at < 0) throw new VaultError('no_match', 'a replacement does not match the note as it is now')
    if (out.indexOf(find, at + 1) >= 0) throw new VaultError('ambiguous_match', 'a replacement matches more than once')
    out = out.slice(0, at) + r.new.replace(/\r?\n/g, eol) + out.slice(at + find.length)
  }
  return out
}

/** Unified-diff lines (' ', '-', '+') between two texts, all of them (create refuses a diff longer than the review shows). */
export function diffLines(before: string, after: string): string[] {
  const patch = structuredPatch('a', 'b', before.replace(/\r\n/g, '\n'), after.replace(/\r\n/g, '\n'), '', '', { context: 3 })
  return patch.hunks.flatMap((h) => h.lines).filter((l) => !l.startsWith('\\'))
}

/** One answer for every way the replacements fail to apply, so a refusal never tells how often a text occurs in the note. */
const NOT_APPLICABLE = 'the replacements do not apply to the note as it is now (each old text must occur exactly once, and the result must differ)'

function parseStored(body: string): StoredProposal | undefined {
  const m = /```json\n([\s\S]*?)\n```/.exec(body.replace(/\r\n/g, '\n'))
  if (!m?.[1]) return undefined
  try {
    const s = JSON.parse(m[1]) as StoredProposal
    if (s.v !== 1 || typeof s.id !== 'string' || !ID.test(s.id) || typeof s.targetPath !== 'string' || !Array.isArray(s.replacements)) return undefined
    return s
  } catch {
    return undefined
  }
}

export class ProposalService {
  /** Proposal ids with a decision under way. */
  private readonly deciding = new Set<string>()

  constructor(private readonly deps: { store: Store; now: () => Date; newId: (prefix: string) => string }) {}

  private decisions(): Record<string, ProposalDecision> {
    return this.deps.store.kvGet<Record<string, ProposalDecision>>(KV_VAULT_PROPOSALS) ?? {}
  }

  private stored(index: VaultIndex): StoredProposal[] {
    const out: StoredProposal[] = []
    for (const p of index.paths()) {
      if (!isProposalPath(p)) continue
      const note = index.note(p)
      const s = note ? parseStored(note.body) : undefined
      if (s && proposalPath(s.id) === p) out.push(s)
    }
    return out
  }

  private toProposal(s: StoredProposal, index: VaultIndex, d: ProposalDecision | undefined): Proposal {
    const pending = !d
    const stale = pending && index.hashOf(s.targetPath) !== s.baseHash
    return {
      id: s.id,
      targetPath: s.targetPath,
      title: s.title,
      rationale: s.rationale,
      diff: s.diff,
      status: d ? d.status : 'pending',
      createdAt: s.createdAt,
      provenance: s.source === 'job' ? 'dream' : 'assistant',
      evidence: [],
      ...(d ? { decidedAt: d.decidedAt } : {}),
      ...(d?.commit ? { commit: d.commit } : {}),
      baseHash: s.baseHash,
      ...(stale ? { stale: true } : {}),
      source: s.source,
    }
  }

  /** Every proposal in the vault, newest first, with its decision. */
  list(index: VaultIndex): Proposal[] {
    const d = this.decisions()
    return this.stored(index)
      .map((s) => this.toProposal(s, index, d[s.id]))
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
  }

  get(index: VaultIndex, id: string): Proposal | undefined {
    if (!ID.test(id)) return undefined
    return this.list(index).find((p) => p.id === id)
  }

  /**
   * Store a proposal for a core or strategy note. The replacements must apply to the note as it is now (so the diff the
   * user reviews is real); nothing but the proposal file is written.
   */
  async create(vault: Vault, input: { targetPath: string; rationale: string; replacements: Replacement[]; actor: 'assistant' | 'job'; source: 'chat' | 'job' | 'mail' }): Promise<Proposal> {
    const area = areaOf(input.targetPath)
    if (area.kind !== 'layer' || (area.layer !== 'core' && area.layer !== 'strategy')) {
      throw new VaultError('denied', 'proposals are for core and strategy notes; other notes are changed with brain_upsert_note')
    }
    const current = await vault.read(input.targetPath, input.actor)
    // A sensitive note answers exactly like a missing one: the replacements would otherwise be a substring oracle on a
    // note brain_read refuses (does not match / matches more than once / changes nothing).
    if (!current || current.note.sensitivity === 'sensitive') throw new VaultError('not_found', 'no note at that path')
    for (const r of input.replacements) {
      if (Buffer.byteLength(r.new, 'utf8') > VAULT_LIMITS.writeBytes || Buffer.byteLength(r.old, 'utf8') > VAULT_LIMITS.writeBytes) throw new VaultError('too_large', 'a replacement is too long')
    }
    let next: string
    try {
      next = applyReplacements(current.text, input.replacements)
    } catch {
      throw new VaultError('no_match', NOT_APPLICABLE)
    }
    if (next === current.text) throw new VaultError('no_match', NOT_APPLICABLE)
    // The user must see every line approving would change: a diff longer than the review shows is refused, not cut.
    const diff = diffLines(current.text, next)
    if (diff.length > MAX_DIFF_LINES) throw new VaultError('too_large', `the change is longer than ${MAX_DIFF_LINES} diff lines; split it into smaller proposals`)
    const id = this.deps.newId('pr').toLowerCase()
    const s: StoredProposal = {
      v: 1,
      id,
      targetPath: current.note.path,
      title: current.note.title.slice(0, 200),
      rationale: input.rationale.slice(0, 2_000),
      replacements: input.replacements,
      diff,
      createdAt: this.deps.now().toISOString(),
      baseHash: current.hash,
      source: input.source,
    }
    const data = new Map<string, FmValue>([
      ['type', 'proposal'],
      ['id', id],
      ['created', s.createdAt],
      ['provenance', input.actor === 'job' ? 'dream' : 'assistant'],
    ])
    const text = serializeNote({ data, body: `Proposed change, decided in the app's proposals queue.\n\n\`\`\`json\n${JSON.stringify(s)}\n\`\`\`\n` })
    await vault.create(proposalPath(id), text, { actor: input.actor, tool: 'brain_propose', source: input.source === 'mail' ? 'mail' : 'trusted' })
    return this.toProposal(s, vault.index, undefined)
  }

  /**
   * Approve (apply the replacements as the user, one commit) or reject. A decided proposal cannot be decided again; an
   * approval against a note that changed since is refused (409) and the proposal stays pending (marked stale).
   */
  async decide(vault: Vault, id: string, status: 'approved' | 'rejected'): Promise<Proposal> {
    const s = ID.test(id) ? this.stored(vault.index).find((x) => x.id === id) : undefined
    if (!s) throw new VaultError('not_found', 'no such proposal')
    if (this.decisions()[id]) throw new VaultError('exists', 'this proposal is already decided')
    // One decision at a time per proposal: a reject that lands while an approval is saving must not answer "rejected"
    // and then be overwritten by the approval.
    if (this.deciding.has(id)) throw new VaultError('exists', 'this proposal is being decided')
    this.deciding.add(id)
    try {
      let commit: string | undefined
      if (status === 'approved') {
        const current = await vault.read(s.targetPath, 'user')
        if (!current) throw new VaultError('not_found', 'the note the proposal changes is gone')
        if (current.hash !== s.baseHash) throw new VaultError('conflict', 'the note changed since the proposal was written; ask for a fresh one')
        const next = applyReplacements(current.text, s.replacements)
        const res = await vault.save(s.targetPath, next, current.hash, { actor: 'user', tool: 'approve proposal' })
        commit = res.sha
      }
      const decidedAt = this.deps.now().toISOString()
      const all = this.decisions()
      all[id] = { status, decidedAt, ...(commit ? { commit } : {}) }
      this.deps.store.kvSet(KV_VAULT_PROPOSALS, all, decidedAt)
      return this.toProposal(s, vault.index, all[id])
    } finally {
      this.deciding.delete(id)
    }
  }
}
