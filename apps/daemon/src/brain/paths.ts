import { lstat, realpath } from 'node:fs/promises'
import * as nodePath from 'node:path'
import { VAULT_LAYER_FOLDERS, VAULT_SYSTEM_FOLDER, type BrainLayer } from '@ai-assistant/shared'

/**
 * The vault's path jail (plan phase 5, ADR 0004). Every path that reaches the vault, from a tool, a route or the watcher,
 * goes through checkVaultPath (the syntax) and then resolveInVault (the real filesystem) before anything is read or
 * written. Both refuse rather than repair: a path that needs fixing is a path someone is trying something with.
 */

export type VaultPathErrorCode =
  | 'invalid' // not a string, empty, a control or forbidden character
  | 'too_long'
  | 'absolute' // leading slash, drive letter, UNC
  | 'traversal' // "." or ".." segment, empty segment
  | 'encoded' // any percent sign: %2e%2e and friends never get decoded
  | 'stream' // a colon: NTFS alternate data streams, drive letters
  | 'device' // CON, NUL, COM1, LPT1...
  | 'trailing' // a segment ending in a dot or a space (Windows strips them)
  | 'hidden' // a segment starting with a dot (.git, .brain, temp files)
  | 'not_markdown'
  | 'symlink' // a symlink or junction anywhere on the way
  | 'outside' // resolves outside the vault
  | 'alias' // a Windows 8.3 short name (_QUARA~1) or any other name that is not the entry's real name

export class VaultPathError extends Error {
  readonly code: VaultPathErrorCode
  constructor(code: VaultPathErrorCode, message: string) {
    super(message)
    this.name = 'VaultPathError'
    this.code = code
  }
}

/** Longest vault-relative path accepted (characters). Windows MAX_PATH is 260 for the whole path; we stay well inside. */
export const MAX_VAULT_PATH = 240
const MAX_SEGMENT = 120

/** Windows reserved device names, compared on the part before the first dot, case-insensitive. Digits include the superscripts 1, 2 and 3. */
const SUPERSCRIPT_DIGITS = String.fromCharCode(0xb9, 0xb2, 0xb3)
const DEVICE = new RegExp('^(con|prn|aux|nul|conin[$]|conout[$]|clock[$]|(com|lpt)[0-9' + SUPERSCRIPT_DIGITS + '])$', 'i')
/** Characters Windows refuses in a file name (the colon has its own code). */
const FORBIDDEN = /[<>"|?*]/
/** The shape of a Windows 8.3 short name ("_QUARA~1", "2026-1~1.MD"): a tilde, digits, then a dot or the end. */
const SHORT_NAME = /~[0-9]+(\.|$)/

const fail = (code: VaultPathErrorCode, message: string): never => {
  throw new VaultPathError(code, message)
}

/**
 * The canonical vault-relative path (NFC, forward slashes) or a VaultPathError. Pure: no filesystem access.
 * `markdownOnly` (default true) requires a .md file; the watcher passes false to look at folders.
 */
export function checkVaultPath(raw: unknown, opts: { markdownOnly?: boolean } = {}): string {
  if (typeof raw !== 'string' || raw.length === 0) return fail('invalid', 'path must be a non-empty string')
  if (raw.length > MAX_VAULT_PATH * 4) return fail('too_long', 'path is too long')
  const p = raw.normalize('NFC')
  if (p.length > MAX_VAULT_PATH) return fail('too_long', `path is longer than ${MAX_VAULT_PATH} characters`)
  for (let i = 0; i < p.length; i++) {
    const c = p.charCodeAt(i)
    // C0, DEL, C1, line and paragraph separators, bidi controls and the BOM: never in a note path.
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029 || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069) || c === 0xfeff || c === 0x200e || c === 0x200f) {
      return fail('invalid', 'path contains a control character')
    }
  }
  if (p.includes('%')) return fail('encoded', 'path must not contain percent-encoding')
  if (p.includes('\\')) return fail('absolute', 'path must use forward slashes')
  if (p.startsWith('/')) return fail('absolute', 'path must be relative to the vault')
  if (p.includes(':')) return fail('stream', 'path must not contain a colon')
  if (FORBIDDEN.test(p)) return fail('invalid', 'path contains a character Windows refuses')
  const segments = p.split('/')
  for (const s of segments) {
    if (s.length === 0 || s === '.' || s === '..') return fail('traversal', 'path must not contain empty, "." or ".." segments')
    if (s.length > MAX_SEGMENT) return fail('too_long', 'a path segment is too long')
    if (s.startsWith('.')) return fail('hidden', 'path must not touch hidden files or folders')
    if (s.endsWith('.') || s.endsWith(' ') || s.startsWith(' ')) return fail('trailing', 'a path segment must not start with a space or end with a dot or space')
    const stem = s.split('.')[0] ?? s
    if (DEVICE.test(stem.trimEnd())) return fail('device', 'path names a reserved device')
    // A short name opens the same file as its long name but would be classified (layer, quarantine) by its own text.
    if (SHORT_NAME.test(s)) return fail('alias', 'path must not use a short (8.3) file name')
  }
  if ((opts.markdownOnly ?? true) && !p.endsWith('.md')) return fail('not_markdown', 'only .md notes are allowed')
  if ((opts.markdownOnly ?? true) && segments[segments.length - 1] === '.md') return fail('not_markdown', 'a note needs a name')
  return p
}

/** True when checkVaultPath accepts `raw` (for filters; use checkVaultPath when the reason matters). */
export function isAllowedVaultPath(raw: unknown): boolean {
  try {
    checkVaultPath(raw)
    return true
  } catch {
    return false
  }
}

/** What part of the vault a path is in. Layers are the notes; the rest has its own rules (see policy.ts). */
export type VaultArea = { kind: 'layer'; layer: BrainLayer } | { kind: 'quarantine' } | { kind: 'proposals' } | { kind: 'system' } | { kind: 'raw' } | { kind: 'secondbrain' } | { kind: 'other' }

/** The quarantine folder for untrusted captures (mail). */
export const QUARANTINE_FOLDER = `${VAULT_LAYER_FOLDERS.inbox}/_quarantine`
export const PROPOSALS_FOLDER = `${VAULT_SYSTEM_FOLDER}/proposals`

const FOLDER_TO_LAYER = new Map<string, BrainLayer>(Object.entries(VAULT_LAYER_FOLDERS).map(([layer, folder]) => [folder.toLowerCase(), layer as BrainLayer]))

/** The area of a canonical path (case-insensitive on the folder names, like the Windows filesystem). */
export function areaOf(rel: string): VaultArea {
  const lower = rel.toLowerCase()
  const top = lower.split('/')[0] ?? ''
  if (lower.startsWith(QUARANTINE_FOLDER.toLowerCase() + '/')) return { kind: 'quarantine' }
  if (lower.startsWith(PROPOSALS_FOLDER.toLowerCase() + '/')) return { kind: 'proposals' }
  if (top === VAULT_SYSTEM_FOLDER) return { kind: 'system' }
  if (top === 'raw') return { kind: 'raw' }
  if (top === 'secondbrain') return { kind: 'secondbrain' }
  const layer = FOLDER_TO_LAYER.get(top)
  if (layer && rel.includes('/')) return { kind: 'layer', layer }
  return { kind: 'other' }
}

/** The note layer of a path; notes outside the layer folders count as inbox (they are unsorted). */
export function layerOf(rel: string): BrainLayer {
  const a = areaOf(rel)
  return a.kind === 'layer' ? a.layer : 'inbox'
}

/** An existing path that differs from `rel` only by case (two such files cannot coexist on Windows or macOS). */
export function findCaseCollision(rel: string, existing: Iterable<string>): string | undefined {
  const key = rel.normalize('NFC').toLowerCase()
  for (const e of existing) if (e !== rel && e.normalize('NFC').toLowerCase() === key) return e
  return undefined
}

function insideRoot(root: string, target: string, platform: NodeJS.Platform): boolean {
  const p = platform === 'win32' ? nodePath.win32 : nodePath.posix
  const fold = (s: string): string => (platform === 'win32' || platform === 'darwin' ? s.toLowerCase() : s)
  const rel = p.relative(fold(root), fold(target))
  return rel === '' || (!rel.startsWith('..') && !p.isAbsolute(rel))
}

/**
 * The absolute file path for a canonical relative path, after checking the real filesystem: no segment on the way may be
 * a symlink or a junction (lstat, so a link is seen as a link, never followed), and the deepest existing ancestor's
 * realpath must still be inside the vault's realpath. Missing segments are fine (a write creates them).
 * `rootReal` must be the vault folder's realpath (Vault.open takes it once).
 */
export async function resolveInVault(rootReal: string, rel: string, platform: NodeJS.Platform = process.platform): Promise<string> {
  return (await resolveCanonical(rootReal, rel, platform)).abs
}

/**
 * resolveInVault plus the path as the filesystem names it: the existing part of the path is taken from the realpath (the
 * real names and their real case, never an 8.3 alias), the missing part as given. The index and the policy use this one.
 */
export async function resolveCanonical(rootReal: string, rel: string, platform: NodeJS.Platform = process.platform): Promise<{ abs: string; rel: string }> {
  return resolveSegments(rootReal, checkVaultPath(rel, { markdownOnly: false }).split('/'), platform)
}

/**
 * The filesystem half of the jail, on segments checkVaultPath already accepted. Exported for tests (to reach the alias
 * check behind the syntax rule).
 */
export async function resolveSegments(rootReal: string, segments: readonly string[], platform: NodeJS.Platform = process.platform): Promise<{ abs: string; rel: string }> {
  let current = rootReal
  let existingDepth = 0
  for (const seg of segments) {
    const next = nodePath.join(current, seg)
    let st
    try {
      st = await lstat(next)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR') break
      throw err
    }
    if (st.isSymbolicLink()) return fail('symlink', 'path goes through a symlink or junction')
    current = next
    existingDepth++
  }
  const relParts = [...segments]
  if (existingDepth > 0) {
    const real = await realpath(current)
    if (!insideRoot(rootReal, real, platform)) return fail('outside', 'path resolves outside the vault')
    // realpath gives the real (long) names. Anything but a case difference means the caller used another name for the
    // entry (an 8.3 alias): refused, since layer and quarantine are decided on the path text.
    // Both come from this machine's realpath, so the native path module (not the injected platform's) splits them.
    const rootCanon = await realpath(rootReal)
    const realParts = nodePath.relative(rootCanon, real).split(nodePath.sep).filter((x) => x.length > 0)
    const given = segments.slice(0, existingDepth)
    const fold = (s: string): string => s.normalize('NFC').toLowerCase()
    if (realParts.length !== given.length || realParts.some((r, i) => fold(r) !== fold(given[i] ?? ''))) {
      return fail('alias', 'path must use the real names of its folders and file')
    }
    for (let i = 0; i < existingDepth; i++) relParts[i] = (realParts[i] ?? '').normalize('NFC')
  }
  const full = nodePath.join(rootReal, ...segments)
  if (!insideRoot(rootReal, full, platform)) return fail('outside', 'path resolves outside the vault')
  return { abs: full, rel: relParts.join('/') }
}
