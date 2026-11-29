import { createHash } from 'node:crypto'
import type { BrainSearchHit, JobHandler, Note, NoteDetail, VaultStatus } from '@ai-assistant/shared'
import { buildSnapshot } from '@ai-assistant/shared/fixtures'
import type { GraphNoteInput } from '@ai-assistant/stage-core'

/**
 * The second brain as the rest of the daemon sees it (plan Wave 0). Today there is one implementation, FixtureBrainPort,
 * over the sample notes the Brain screen shows; phase 5 adds the live vault behind the same interface (src/brain), so the
 * snapshot, the stage's knowledge graph and the tools can switch without changing their callers.
 */
export interface BrainPort {
  /** 'fixture': the sample notes; 'vault': the live vault (phase 5). */
  readonly kind: 'fixture' | 'vault'
  /** Every note, as the Brain screen lists them. */
  notes(): Note[]
  /** One note with its hash and backlinks, or undefined when there is no note at that path. */
  note(path: string): NoteDetail | undefined
  /** Cited snippets for a query, best first (never whole notes). */
  search(query: string, limit?: number): BrainSearchHit[]
  /** The notes for the stage's knowledge graph. */
  graphNotes(): GraphNoteInput[]
  /** The live vault's state; undefined for the fixtures (the Brain screen then shows samples). */
  status(): VaultStatus | undefined
}

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex')

/** The [[wikilink]] targets in a markdown body (the part before any | or #). */
export function wikilinkTargets(body: string): string[] {
  const out: string[] = []
  for (const m of body.matchAll(/\[\[([^\]\n]{1,300})\]\]/g)) {
    const target = (m[1] ?? '').split('|')[0]?.split('#')[0]?.trim()
    if (target) out.push(target)
  }
  return out
}

function noteKeys(n: Note): string[] {
  const base = n.path.split('/').pop() ?? n.path
  return [n.path, n.path.replace(/\.md$/i, ''), base.replace(/\.md$/i, ''), n.title].map((s) => s.toLowerCase())
}

/** The sample notes (the fixtures of @ai-assistant/shared), read-only. */
export class FixtureBrainPort implements BrainPort {
  readonly kind = 'fixture' as const

  constructor(private readonly now: () => Date) {}

  notes(): Note[] {
    return buildSnapshot(this.now()).notes
  }

  note(path: string): NoteDetail | undefined {
    const all = this.notes()
    const note = all.find((n) => n.path === path)
    if (!note) return undefined
    const keys = new Set(noteKeys(note))
    const backlinks = all
      .filter((n) => n.path !== note.path && wikilinkTargets(n.body).some((t) => keys.has(t.toLowerCase())))
      .slice(0, 500)
      .map((n) => {
        // The line that holds the first link to this note, as context.
        const line = n.body.split('\n').find((l) => wikilinkTargets(l).some((t) => keys.has(t.toLowerCase()))) ?? ''
        return { path: n.path, title: n.title, context: line.trim().slice(0, 400) }
      })
    return { note, hash: sha256(note.body), backlinks }
  }

  search(query: string, limit = 10): BrainSearchHit[] {
    const q = query.trim().toLowerCase()
    if (!q) return []
    const max = Math.max(1, Math.min(50, Math.floor(limit)))
    const hits: BrainSearchHit[] = []
    for (const n of this.notes()) {
      const title = n.title.toLowerCase()
      const body = n.body.toLowerCase()
      const inTitle = title.includes(q)
      const at = body.indexOf(q)
      if (!inTitle && at < 0) continue
      const start = Math.max(0, (at < 0 ? 0 : at) - 80)
      const snippet = n.body.slice(start, start + 240).replace(/\s+/g, ' ').trim()
      let count = 0
      for (let i = body.indexOf(q); i >= 0 && count < 100; i = body.indexOf(q, i + q.length)) count++
      hits.push({ path: n.path, title: n.title, layer: n.layer, snippet: snippet.slice(0, 600), score: (inTitle ? 10 : 0) + count })
    }
    return hits.sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : 1)).slice(0, max)
  }

  graphNotes(): GraphNoteInput[] {
    // The same mapping the stage uses today (src/stage/constructs.ts), so switching its source changes nothing.
    return this.notes().map((n) => ({ id: n.path, title: n.title, layer: n.layer, importance: n.importance, body: n.body }))
  }

  status(): VaultStatus | undefined {
    return undefined
  }
}

// ---------------------------------------------------------------- job handlers

/**
 * Where job handlers are registered (the brain's memory jobs, the proactive jobs). The jobs feature's runner reads it;
 * registering a handler never schedules anything by itself (jobs are off by default).
 */
export interface JobRegistry {
  register(handler: JobHandler): void
  get(id: string): JobHandler | undefined
  has(id: string): boolean
  /** In registration order. */
  list(): JobHandler[]
}

const JOB_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/

export function createJobRegistry(): JobRegistry {
  const handlers = new Map<string, JobHandler>()
  return {
    register(handler) {
      if (!JOB_ID.test(handler.id)) throw new Error(`job id ${JSON.stringify(handler.id).slice(0, 80)} is not allowed (a-z, 0-9, . _ -, at most 64)`)
      if (handlers.has(handler.id)) throw new Error(`job ${handler.id} is registered twice`)
      handlers.set(handler.id, handler)
    },
    get: (id) => handlers.get(id),
    has: (id) => handlers.has(id),
    list: () => [...handlers.values()],
  }
}
