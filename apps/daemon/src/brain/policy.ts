import { areaOf, type VaultArea } from './paths'

/**
 * The vault's write policy (ADR 0004 point 5 and point 7): a layer by actor matrix. Pure, so every cell has a test.
 *
 *   area                user              assistant (chat tools)          job (background)
 *   core, strategy      everything        proposal only                   proposal only
 *   journal (episodic)  everything        create, append                  create, append
 *   inbox               everything        create                          create
 *   knowledge, project  everything        create, append, replace         create, append, replace
 *   quarantine          read, delete      create (mail source only)       create (mail source only)
 *   _system/proposals   read              create                          create
 *   _system (rest)      everything        nothing                         nothing
 *   raw, secondbrain    read only         read only                       read only
 *
 * Untrusted input (source 'mail') may only land in the quarantine or in a proposal, whoever the actor is.
 * Reads: the assistant and jobs never read the quarantine (untrusted text stays out of Claude's context until you file
 * it); everything else is readable (sensitivity filters live in search.ts and the tools).
 * "replace" is str_replace (one exact, unique match); "overwrite" is a whole-file save and only the user does that.
 */

export type VaultActor = 'user' | 'assistant' | 'job'
export type VaultOp = 'read' | 'create' | 'append' | 'replace' | 'overwrite' | 'delete'
/** Where the text being written came from. 'mail' (and anything quoted from mail) is untrusted. */
export type ContentSource = 'trusted' | 'mail'

export type PolicyDecision = { allow: true } | { allow: false; reason: string; /** The way it can still happen. */ via?: 'proposal' | 'quarantine' }

const ALLOW: PolicyDecision = { allow: true }
const deny = (reason: string, via?: 'proposal' | 'quarantine'): PolicyDecision => ({ allow: false, reason, ...(via ? { via } : {}) })

const WRITE_OPS: ReadonlySet<VaultOp> = new Set(['create', 'append', 'replace', 'overwrite', 'delete'])

function areaName(a: VaultArea): string {
  return a.kind === 'layer' ? a.layer : a.kind
}

/** May `actor` do `op` on the note at `rel` (a canonical path from checkVaultPath)? */
export function decide(actor: VaultActor, op: VaultOp, rel: string, opts: { source?: ContentSource } = {}): PolicyDecision {
  const area = areaOf(rel)
  const source = opts.source ?? 'trusted'

  if (op === 'read') {
    if (area.kind === 'quarantine' && actor !== 'user') return deny('quarantined notes are untrusted and stay out of her context until you file them')
    return ALLOW
  }
  if (!WRITE_OPS.has(op)) return deny('unknown operation')

  if (area.kind === 'raw') return deny('raw/ holds immutable sources: nothing writes there')
  if (area.kind === 'secondbrain') return deny('secondbrain/ is a read-only copy from Secondbrain')
  if (area.kind === 'other') return deny('notes live inside the layer folders')

  // Untrusted text: quarantine or proposal, for everyone.
  if (source === 'mail') {
    if (area.kind === 'quarantine' && op === 'create') return ALLOW
    if (area.kind === 'proposals' && op === 'create' && actor !== 'user') return ALLOW
    return deny('text from mail goes to the quarantine or into a proposal', 'quarantine')
  }

  if (area.kind === 'quarantine') {
    if (actor === 'user' && op === 'delete') return ALLOW
    return deny(op === 'create' ? 'the quarantine is only for text from mail' : 'only you can file or discard a quarantined note')
  }
  if (area.kind === 'proposals') {
    if (actor !== 'user' && op === 'create') return ALLOW
    return deny('proposals are decided in the proposals queue, not edited')
  }
  if (area.kind === 'system') {
    return actor === 'user' ? ALLOW : deny('_system/ is yours to edit')
  }

  // The six layers.
  if (actor === 'user') return ALLOW
  switch (area.layer) {
    case 'core':
    case 'strategy':
      return deny(`${areaName(area)} notes change only through a proposal you approve`, 'proposal')
    case 'episodic':
      return op === 'create' || op === 'append' ? ALLOW : deny('the journal is append-only')
    case 'inbox':
      return op === 'create' ? ALLOW : deny('the inbox takes new captures only')
    case 'semantic':
    case 'project':
      return op === 'create' || op === 'append' || op === 'replace' ? ALLOW : deny('knowledge and project notes change by exact replacements, never a whole-file overwrite or a delete')
  }
}

/** Throws a PolicyError when `decide` refuses. */
export function assertAllowed(actor: VaultActor, op: VaultOp, rel: string, opts: { source?: ContentSource } = {}): void {
  const d = decide(actor, op, rel, opts)
  if (!d.allow) throw new PolicyError(d.reason, d.via)
}

export class PolicyError extends Error {
  readonly via?: 'proposal' | 'quarantine'
  constructor(message: string, via?: 'proposal' | 'quarantine') {
    super(message)
    this.name = 'PolicyError'
    if (via) this.via = via
  }
}
