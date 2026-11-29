/**
 * The one canonical [[wikilink]] parser and resolver, the vault layout, and the journal path (plan phase 5). Today the
 * same parsing lives in apps/web/src/views/brain/lib/vault.ts and packages/stage-core/src/constructs/graph.ts; the live
 * vault uses this one, and moving those two onto it is optional polish.
 *
 * WAVE 0 STUB: the types and constants are final; the function bodies are filled in by the phase 5 builder. Until then
 * they throw, so nothing can use a half-built parser silently.
 */
import type { BrainLayer } from '../schemas/brain'

/** One [[target#heading|alias]] occurrence in a note body. */
export interface WikiLink {
  /** The whole match, brackets included. */
  raw: string
  /** The link target as written, trimmed, without a trailing .md. */
  target: string
  heading?: string
  alias?: string
  /** Offset of `raw` in the body. */
  index: number
  /** An embed: ![[...]]. */
  embed: boolean
}

/** Layer -> top-level vault folder (the layout the fixtures and the vault use). */
export const VAULT_LAYER_FOLDERS: Readonly<Record<BrainLayer, string>> = Object.freeze({
  core: '00-core',
  strategy: '10-strategy',
  episodic: '20-journal',
  semantic: '30-knowledge',
  project: '40-projects',
  inbox: '50-inbox',
})

/** Folders the app keeps for itself inside the vault (proposals, quarantine, templates). Never shown as notes. */
export const VAULT_SYSTEM_FOLDER = '_system'

const notImplemented = (what: string): never => {
  throw new Error(`brain/links.${what}: not implemented yet (phase 5 fills it in)`)
}

/** Every wikilink in a note body, in order. Links inside code spans and fenced code are not links. */
export function parseWikiLinks(body: string): WikiLink[] {
  void body
  return notImplemented('parseWikiLinks')
}

/**
 * The vault path a link target points to, or undefined when nothing matches. `paths` are the vault's note paths;
 * `aliases` maps a lower-cased alias to a path; `fromPath` breaks ties (the nearest note wins, like Obsidian).
 */
export function resolveLink(target: string, paths: Iterable<string>, opts: { fromPath?: string; aliases?: ReadonlyMap<string, string> } = {}): string | undefined {
  void target
  void paths
  void opts
  return notImplemented('resolveLink')
}

/** The vault path of the journal note for a local calendar day: 20-journal/YYYY/YYYY-MM-DD.md. */
export function journalNotePath(day: Date): string {
  void day
  return notImplemented('journalNotePath')
}
