/**
 * The one canonical [[wikilink]] parser and resolver, the vault layout, and the journal path (plan phase 5). Today the
 * same parsing lives in apps/web/src/views/brain/lib/vault.ts and packages/stage-core/src/constructs/graph.ts; the live
 * vault uses this one, and moving those two onto it is optional polish.
 *
 * Pure functions only (no node: imports): the web client imports this file too.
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

/** Most links read from one body (a pathological note cannot make the index explode). */
const MAX_LINKS = 2000

/**
 * The body with every fenced code block and inline code span replaced by spaces of the same length, so offsets stay
 * valid and nothing inside code counts as a link.
 */
function blankCode(body: string): string {
  const chars = body.split('')
  const blank = (from: number, to: number): void => {
    for (let i = from; i < to && i < chars.length; i++) if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' '
  }
  // Fenced blocks: a line starting with ``` or ~~~ (up to 3 spaces of indent) until a closing fence of the same kind.
  const fence = /^ {0,3}(`{3,}|~{3,})[^\n]*$/gm
  let open: { at: number; marker: string } | undefined
  for (let m = fence.exec(body); m; m = fence.exec(body)) {
    const marker = m[1] ?? ''
    if (!open) open = { at: m.index, marker }
    else if (marker[0] === open.marker[0] && marker.length >= open.marker.length && m[0].trim() === marker) {
      blank(open.at, m.index + m[0].length)
      open = undefined
    }
  }
  if (open) blank(open.at, body.length)
  // Inline code spans on what is left: a run of N backticks up to the next run of exactly N backticks.
  const masked = chars.join('')
  const tick = /`+/g
  for (let m = tick.exec(masked); m; m = tick.exec(masked)) {
    const run = m[0]
    let close = masked.indexOf(run, m.index + run.length)
    while (close >= 0 && (masked[close + run.length] === '`' || masked[close - 1] === '`')) close = masked.indexOf(run, close + 1)
    if (close < 0) continue
    blank(m.index, close + run.length)
    tick.lastIndex = close + run.length
  }
  return chars.join('')
}

/** Every wikilink in a note body, in order. Links inside code spans and fenced code are not links. */
export function parseWikiLinks(body: string): WikiLink[] {
  const out: WikiLink[] = []
  if (!body) return out
  const text = blankCode(body)
  const re = /(!?)\[\[([^[\]\n]{1,300})\]\]/g
  for (let m = re.exec(text); m && out.length < MAX_LINKS; m = re.exec(text)) {
    const inner = m[2] ?? ''
    const bar = inner.indexOf('|')
    const left = bar >= 0 ? inner.slice(0, bar) : inner
    const alias = bar >= 0 ? inner.slice(bar + 1).trim() : ''
    const hash = left.indexOf('#')
    let target = (hash >= 0 ? left.slice(0, hash) : left).trim()
    const heading = hash >= 0 ? left.slice(hash + 1).trim() : ''
    if (/\.md$/i.test(target)) target = target.slice(0, -3).trim()
    if (!target) continue // [[#heading]] points inside the same note: not a link to another note
    out.push({
      raw: m[0],
      target,
      ...(heading ? { heading } : {}),
      ...(alias ? { alias } : {}),
      index: m.index,
      embed: m[1] === '!',
    })
  }
  return out
}

const norm = (s: string): string => s.normalize('NFC').toLowerCase()
const stripMd = (s: string): string => (/\.md$/i.test(s) ? s.slice(0, -3) : s)
const baseName = (p: string): string => p.slice(p.lastIndexOf('/') + 1)
const dirSegments = (p: string): string[] => p.split('/').slice(0, -1)

/** Leading folder segments two paths share (case-insensitive). */
function sharedDepth(a: string, b: string): number {
  const x = dirSegments(norm(a))
  const y = dirSegments(norm(b))
  let i = 0
  while (i < x.length && i < y.length && x[i] === y[i]) i++
  return i
}

/**
 * The vault path a link target points to, or undefined when nothing matches. `paths` are the vault's note paths;
 * `aliases` maps a lower-cased alias to a path; `fromPath` breaks ties (the nearest note wins, like Obsidian).
 *
 * Order: an exact vault path (with or without .md, case-insensitive), then a path ending in the target ("people/dana"
 * matches 30-knowledge/people/dana.md), then an alias. Several candidates: the one sharing the most folders with
 * `fromPath`, then the shortest path, then alphabetical (stable whatever order `paths` came in).
 */
export function resolveLink(target: string, paths: Iterable<string>, opts: { fromPath?: string; aliases?: ReadonlyMap<string, string> } = {}): string | undefined {
  let t = norm(target.trim())
  if (t.startsWith('/')) t = t.slice(1)
  t = stripMd(t).trim()
  if (!t) return undefined
  const exact: string[] = []
  const suffix: string[] = []
  for (const p of paths) {
    const key = stripMd(norm(p))
    if (key === t) exact.push(p)
    else if (key.endsWith('/' + t) || (!t.includes('/') && stripMd(norm(baseName(p))) === t)) suffix.push(p)
  }
  const pick = (list: string[]): string | undefined => {
    if (list.length <= 1) return list[0]
    const from = opts.fromPath
    return [...list].sort((a, b) => {
      if (from) {
        const d = sharedDepth(b, from) - sharedDepth(a, from)
        if (d !== 0) return d
      }
      return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0)
    })[0]
  }
  const hit = pick(exact) ?? pick(suffix)
  if (hit) return hit
  return opts.aliases?.get(t) ?? opts.aliases?.get(norm(target.trim()))
}

const pad = (n: number): string => String(n).padStart(2, '0')

/** The vault path of the journal note for a local calendar day: 20-journal/YYYY/YYYY-MM-DD.md. */
export function journalNotePath(day: Date): string {
  if (Number.isNaN(day.getTime())) throw new Error('journalNotePath: invalid date')
  const y = String(day.getFullYear()).padStart(4, '0')
  return `${VAULT_LAYER_FOLDERS.episodic}/${y}/${y}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}.md`
}
