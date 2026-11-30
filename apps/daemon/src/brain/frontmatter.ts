import { Document, isAlias, isMap, isScalar, isSeq, parseDocument, visit } from 'yaml'
import { BrainLayer, NoteType, Provenance, Sensitivity, type Note } from '@ai-assistant/shared'
import { areaOf, layerOf } from './paths'

/**
 * Flat, Obsidian-Properties-safe frontmatter (ADR 0004 point 4). Strict on the way in: no anchors or aliases, no explicit
 * tags, no nested objects (a list of plain values is the only collection), unique keys, a size cap. A note whose
 * frontmatter breaks a rule is still a note: it is read as body-only with `error` set, so one bad file never hides the rest
 * of the vault and is never rewritten by accident. Unknown keys and their order round-trip, and so do the file's line
 * endings (CRLF or LF).
 */

export type FmScalar = string | number | boolean | null
export type FmValue = FmScalar | FmScalar[]

export const FRONTMATTER_LIMITS = Object.freeze({ bytes: 16_384, keys: 64, keyLength: 64, valueLength: 4_000, listItems: 200 })

export interface ParsedNote {
  /** The frontmatter entries in file order. Empty when there was none (or it was refused). */
  data: Map<string, FmValue>
  /** Everything after the closing fence (or the whole file). */
  body: string
  eol: '\n' | '\r\n'
  /** The file started with a frontmatter block. */
  hasFrontmatter: boolean
  /** Why the frontmatter was refused (the note is then read as body-only). Never contains file content. */
  error?: string
}

export class FrontmatterError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FrontmatterError'
  }
}

const BOM = String.fromCharCode(0xfeff)
const ELLIPSIS = String.fromCharCode(0x2026)

function detectEol(text: string): '\n' | '\r\n' {
  const nl = text.indexOf('\n')
  return nl > 0 && text[nl - 1] === '\r' ? '\r\n' : '\n'
}

/** Splits "---\n<yaml>\n---\n<body>". Undefined when the text does not open with a fence or never closes it. */
function split(text: string): { yaml: string; body: string } | undefined {
  const t = text.startsWith(BOM) ? text.slice(1) : text
  const first = /^---[ \t]*\r?\n/.exec(t)
  if (!first) return undefined
  const rest = t.slice(first[0].length)
  const close = /^(---|\.\.\.)[ \t]*(\r?\n|$)/m.exec(rest)
  if (!close) return undefined
  return { yaml: rest.slice(0, close.index), body: rest.slice(close.index + close[0].length) }
}

function checkScalar(v: unknown): FmScalar {
  if (v === null || typeof v === 'boolean') return v
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new FrontmatterError('numbers must be finite')
    return v
  }
  if (typeof v === 'string') {
    if (v.length > FRONTMATTER_LIMITS.valueLength) throw new FrontmatterError('a value is too long')
    return v
  }
  throw new FrontmatterError('values must be text, numbers, true/false or lists of those')
}

/** Parse the YAML of a frontmatter block strictly. Throws FrontmatterError. */
export function parseFrontmatterYaml(yaml: string): Map<string, FmValue> {
  if (Buffer.byteLength(yaml, 'utf8') > FRONTMATTER_LIMITS.bytes) throw new FrontmatterError('frontmatter is too large')
  const data = new Map<string, FmValue>()
  if (yaml.trim() === '') return data
  const doc = parseDocument(yaml, { uniqueKeys: true, prettyErrors: false, strict: true, merge: false })
  if (doc.errors.length > 0) throw new FrontmatterError('frontmatter is not valid YAML')
  let bad: string | undefined
  visit(doc, {
    Node(_key, node) {
      if (isAlias(node)) bad = 'anchors and aliases are not allowed'
      else if ((node as { anchor?: string }).anchor) bad = 'anchors and aliases are not allowed'
      else if ((node as { tag?: string }).tag) bad = 'explicit tags are not allowed'
      if (bad) return visit.BREAK
      return undefined
    },
  })
  if (bad) throw new FrontmatterError(bad)
  const root = doc.contents
  if (root === null) return data
  if (!isMap(root)) throw new FrontmatterError('frontmatter must be a list of key: value lines')
  if (root.items.length > FRONTMATTER_LIMITS.keys) throw new FrontmatterError('frontmatter has too many keys')
  for (const pair of root.items) {
    if (!isScalar(pair.key) || typeof pair.key.value !== 'string') throw new FrontmatterError('keys must be plain text')
    const key = pair.key.value
    if (key.length === 0 || key.length > FRONTMATTER_LIMITS.keyLength) throw new FrontmatterError('a key is empty or too long')
    const v = pair.value
    if (v === null || v === undefined) data.set(key, null)
    else if (isScalar(v)) data.set(key, checkScalar(v.value))
    else if (isSeq(v)) {
      if (v.items.length > FRONTMATTER_LIMITS.listItems) throw new FrontmatterError('a list is too long')
      data.set(
        key,
        v.items.map((item) => {
          if (!isScalar(item)) throw new FrontmatterError('nested lists and objects are not allowed')
          return checkScalar(item.value)
        }),
      )
    } else throw new FrontmatterError('nested objects are not allowed')
  }
  return data
}

/** Split a note file into frontmatter and body. Never throws for content; a refused block lands in `error`. */
export function parseNote(text: string): ParsedNote {
  const eol = detectEol(text)
  const parts = split(text)
  if (!parts) return { data: new Map(), body: text.startsWith(BOM) ? text.slice(1) : text, eol, hasFrontmatter: false }
  try {
    return { data: parseFrontmatterYaml(parts.yaml), body: parts.body, eol, hasFrontmatter: true }
  } catch (err) {
    const message = err instanceof FrontmatterError ? err.message : 'frontmatter could not be read'
    return { data: new Map(), body: parts.body, eol, hasFrontmatter: true, error: message }
  }
}

/** The YAML text for a flat map, keys in map order. Throws FrontmatterError on a value the parser would refuse. */
export function stringifyFrontmatter(data: ReadonlyMap<string, FmValue>, eol: '\n' | '\r\n' = '\n'): string {
  if (data.size > FRONTMATTER_LIMITS.keys) throw new FrontmatterError('frontmatter has too many keys')
  for (const [k, v] of data) {
    if (k.length === 0 || k.length > FRONTMATTER_LIMITS.keyLength) throw new FrontmatterError('a key is empty or too long')
    if (Array.isArray(v)) {
      if (v.length > FRONTMATTER_LIMITS.listItems) throw new FrontmatterError('a list is too long')
      v.forEach(checkScalar)
    } else checkScalar(v)
  }
  const doc = new Document(new Map(data))
  const yaml = doc.toString({ lineWidth: 0, minContentWidth: 0, nullStr: '' })
  return eol === '\n' ? yaml : yaml.replace(/\r?\n/g, eol)
}

/** A whole note file from frontmatter and body (no frontmatter block when `data` is empty). */
export function serializeNote(note: { data: ReadonlyMap<string, FmValue>; body: string; eol?: '\n' | '\r\n' }): string {
  const eol = note.eol ?? '\n'
  if (note.data.size === 0) return note.body
  const yaml = stringifyFrontmatter(note.data, eol)
  return `---${eol}${yaml}---${eol}${note.body}`
}

/**
 * Set or remove frontmatter keys and keep everything else byte for byte (the body, the line endings, the other keys and
 * their order). `undefined` removes a key. Refuses to touch a file whose frontmatter it could not read.
 */
export function updateFrontmatter(text: string, patch: Readonly<Record<string, FmValue | undefined>>): string {
  const parsed = parseNote(text)
  if (parsed.error) throw new FrontmatterError(`cannot update this note's properties: ${parsed.error}`)
  const data = new Map(parsed.data)
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) data.delete(k)
    else data.set(k, v)
  }
  return serializeNote({ data, body: parsed.body, eol: parsed.eol })
}

// ---------------------------------------------------------------- mapping to the shared Note

const DEFAULT_TYPE: Record<BrainLayer, NoteType> = {
  core: 'core',
  strategy: 'strategy',
  episodic: 'journal',
  semantic: 'concept',
  project: 'project',
  inbox: 'source',
}

const str = (v: FmValue | undefined): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : undefined)
const list = (v: FmValue | undefined): string[] => {
  if (Array.isArray(v)) return v.filter((x): x is string | number => typeof x === 'string' || typeof x === 'number').map((x) => String(x).trim()).filter(Boolean)
  const s = str(v)
  return s ? s.split(',').map((x) => x.trim()).filter(Boolean) : []
}
const isoDate = (v: FmValue | undefined): string | undefined => {
  const s = str(v)
  if (!s) return undefined
  const t = Date.parse(s)
  return Number.isNaN(t) ? undefined : new Date(t).toISOString()
}

/** The note's title: frontmatter title, else the first "# " heading, else the file name. */
export function noteTitle(rel: string, parsed: Pick<ParsedNote, 'data' | 'body'>): string {
  const fm = str(parsed.data.get('title'))
  if (fm) return fm.slice(0, 300)
  const h = /^#[ \t]+(.+?)[ \t#]*$/m.exec(parsed.body)
  if (h?.[1]) return h[1].trim().slice(0, 300)
  const base = rel.slice(rel.lastIndexOf('/') + 1).replace(/\.md$/i, '')
  return base.slice(0, 300)
}

/** A short plain-text excerpt: headings, callout markers, emphasis and link brackets removed. */
export function plainExcerpt(body: string, max = 280): string {
  const text = body
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}[ \t]+/gm, '')
    .replace(/^>\s*\[![^\]]*\][^\n]*$/gm, ' ')
    .replace(/^>\s?/gm, '')
    .replace(/!?\[\[([^\]|]*\|)?([^\]]*)\]\]/g, '$2')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return text.length <= max ? text : text.slice(0, max - 1).trimEnd() + ELLIPSIS
}

export interface NoteFileInfo {
  /** sha256 hex of the file's bytes. */
  hash: string
  /** Last modified (fallback for created/updated). */
  mtime: Date
}

/** The shared Note for a parsed file. Values that do not fit the schema fall back to defaults (never throw). */
export function toNote(rel: string, parsed: ParsedNote, info: NoteFileInfo): Note {
  const d = parsed.data
  const folderLayer = layerOf(rel)
  const area = areaOf(rel)
  const type = NoteType.safeParse(d.get('type'))
  const status = ['draft', 'active', 'superseded', 'archived'].includes(String(d.get('status'))) ? (d.get('status') as Note['status']) : 'active'
  const imp = Number(d.get('importance'))
  const confidence = ['low', 'medium', 'high'].includes(String(d.get('confidence'))) ? (d.get('confidence') as Note['confidence']) : 'medium'
  const provenance = Provenance.safeParse(d.get('provenance'))
  const sensitivity = Sensitivity.safeParse(d.get('sensitivity'))
  const mtimeIso = info.mtime.toISOString()
  const reviewAfter = str(d.get('reviewAfter') ?? d.get('review_after'))
  const supersededBy = str(d.get('supersededBy') ?? d.get('superseded_by'))
  const aliases = list(d.get('aliases')).slice(0, 50).map((a) => a.slice(0, 200))
  const tags = list(d.get('tags')).slice(0, 100).map((t) => t.replace(/^#/, '').slice(0, 100))
  const id = str(d.get('id'))
  // BrainLayer from the folder is authoritative: a note cannot move itself into core by editing its frontmatter.
  void BrainLayer
  return {
    id: id ? id.slice(0, 100) : `path:${rel}`,
    path: rel,
    title: noteTitle(rel, parsed),
    layer: folderLayer,
    type: type.success ? type.data : DEFAULT_TYPE[folderLayer],
    status,
    importance: Number.isInteger(imp) && imp >= 1 && imp <= 5 ? imp : 3,
    confidence,
    provenance: provenance.success ? provenance.data : 'user',
    sensitivity: sensitivity.success ? sensitivity.data : 'normal',
    tags,
    created: isoDate(d.get('created')) ?? mtimeIso,
    updated: isoDate(d.get('updated')) ?? mtimeIso,
    source: 'vault',
    ...(reviewAfter && /^\d{4}-\d{2}-\d{2}$/.test(reviewAfter) ? { reviewAfter } : {}),
    ...(supersededBy ? { supersededBy: supersededBy.slice(0, 400) } : {}),
    body: parsed.body,
    hash: info.hash,
    excerpt: plainExcerpt(parsed.body),
    ...(aliases.length ? { aliases } : {}),
    ...(area.kind === 'quarantine' ? { quarantined: true } : {}),
  }
}
