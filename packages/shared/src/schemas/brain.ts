import { z } from 'zod'
import { Id, IsoDate, IsoDateTime, Provenance, Sensitivity } from './common'

/** Folder = layer. Layer 1 (core) is always in context; the rest is retrieved. */
export const BrainLayer = z.enum(['core', 'strategy', 'episodic', 'semantic', 'project', 'inbox'])
export type BrainLayer = z.infer<typeof BrainLayer>

export const NoteType = z.enum([
  'core',
  'strategy',
  'decision',
  'journal',
  'concept',
  'person',
  'org',
  'project',
  'source',
  'review',
  'reflection',
])
export type NoteType = z.infer<typeof NoteType>

/** Flat, Obsidian-Properties-safe frontmatter plus the markdown body. */
export const Note = z.object({
  id: Id,
  /** Vault-relative path, e.g. 10-strategy/q4-positioning.md */
  path: z.string(),
  title: z.string(),
  layer: BrainLayer,
  type: NoteType,
  status: z.enum(['draft', 'active', 'superseded', 'archived']),
  importance: z.number().int().min(1).max(5),
  confidence: z.enum(['low', 'medium', 'high']),
  provenance: Provenance,
  sensitivity: Sensitivity.default('normal'),
  tags: z.array(z.string()),
  created: IsoDateTime,
  updated: IsoDateTime,
  /** Where the note physically lives: our vault, or the federated Secondbrain app (read-only). */
  source: z.enum(['vault', 'secondbrain']).default('vault'),
  reviewAfter: IsoDate.optional(),
  /** Estimated tokens when this note is loaded into context (shown for the always-loaded core layer). */
  contextTokens: z.number().int().positive().optional(),
  /** Path of the note that replaced this one (set when status is superseded). */
  supersededBy: z.string().optional(),
  /** Markdown with [[wikilinks]]. */
  body: z.string(),
  // --- phase 5 (live vault), all optional: the fixtures and today's daemon leave them out ---
  /** Resolved outgoing links (vault-relative paths). */
  links: z.array(z.string()).optional(),
  /** A short plain-text excerpt, for lists that do not carry the whole body. */
  excerpt: z.string().max(600).optional(),
  /** `body` holds only the start of the note (the snapshot stops carrying full bodies); fetch NoteDetail for the rest. */
  bodyTruncated: z.boolean().optional(),
  /** Content hash of the file as read (sha256 hex): the baseHash for a save or a proposal. */
  hash: z.string().max(128).optional(),
  /** Frontmatter aliases, so [[Alias]] resolves to this note. */
  aliases: z.array(z.string().max(200)).max(50).optional(),
  /** Written from untrusted input (mail) into the quarantine: never in Claude context until you file it. */
  quarantined: z.boolean().optional(),
})
export type Note = z.infer<typeof Note>

/** A requested change to a protected note (core/strategy). The assistant can only propose; you approve. */
export const Proposal = z.object({
  id: Id,
  targetPath: z.string(),
  title: z.string(),
  rationale: z.string(),
  /** Unified-diff-ish lines: prefix '+', '-' or ' '. */
  diff: z.array(z.string()),
  status: z.enum(['pending', 'approved', 'rejected']),
  createdAt: IsoDateTime,
  provenance: Provenance,
  evidence: z.array(z.object({ path: z.string(), title: z.string() })),
  /** When you approved or rejected it. */
  decidedAt: IsoDateTime.optional(),
  /** git commit created by an approved proposal (reversible). */
  commit: z.string().optional(),
  // --- phase 5, optional ---
  /** Hash of the target note the proposal was written against. */
  baseHash: z.string().max(128).optional(),
  /** The target changed since the proposal was written: approving it needs a fresh look. */
  stale: z.boolean().optional(),
  /** Where it came from: a chat turn, a background job, or a mail (quarantined input). */
  source: z.enum(['chat', 'job', 'mail']).optional(),
})
export type Proposal = z.infer<typeof Proposal>

/** One note touched by a memory job, shown in the expandable "what changed" list. */
export const MemoryChange = z.object({
  path: z.string(),
  title: z.string(),
  kind: z.enum(['created', 'updated', 'merged', 'proposed', 'filed', 'archived', 'indexed']),
  /** One short line on what exactly happened. */
  note: z.string().optional(),
})
export type MemoryChange = z.infer<typeof MemoryChange>

/** One entry on the memory timeline: a nightly "dream", a weekly review, a triage run... */
export const MemoryEntry = z.object({
  id: Id,
  kind: z.enum(['dream', 'weekly_review', 'triage', 'capture', 'lint']),
  at: IsoDateTime,
  title: z.string(),
  summary: z.string(),
  /** Counts shown as chips, e.g. { created: 3, updated: 5, proposals: 1 } */
  stats: z.record(z.string(), z.number()),
  costUsd: z.number(),
  /** git commit that makes the job reversible. */
  commit: z.string().optional(),
  /** Notes this job touched. */
  changes: z.array(MemoryChange).optional(),
  /** How long the job ran. */
  durationSec: z.number().int().nonnegative().optional(),
  /** For a job started with "Run now": still running, done or failed. Absent: done (every entry today). */
  state: z.enum(['running', 'done', 'failed']).optional(),
})
export type MemoryEntry = z.infer<typeof MemoryEntry>

// ---------------------------------------------------------------------------------------------------------------
// Live vault (plan phase 5). The vault is a git repository of markdown files on this PC; it is off until a folder is picked.
// ---------------------------------------------------------------------------------------------------------------

/**
 * True for a vault-relative markdown path as the client sends it: forward slashes, no leading slash, no drive letter or
 * other colon, no backslash, no "." or ".." segment, no empty segment, no control character, ending in .md. A first filter
 * only: the daemon still jails every path (realpath inside the vault, no symlink escape).
 */
export function isVaultRelativePath(p: string): boolean {
  if (p.length < 4 || p.length > 400 || !p.endsWith('.md')) return false
  if (p.startsWith('/') || p.includes('\\') || p.includes(':') || WINDOWS_FORBIDDEN.test(p)) return false
  for (let i = 0; i < p.length; i++) {
    const c = p.charCodeAt(i)
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) return false
  }
  return p.split('/').every((s) => s.length > 0 && s !== '.' && s !== '..' && s.trim() === s && !s.endsWith('.') && !isWindowsDeviceName(s))
}

/** Characters Windows refuses in a file name (the colon and the backslash are refused above). */
const WINDOWS_FORBIDDEN = /[<>"|?*]/
/** Windows reserved device names, matched on the part before the first dot, case-insensitive (digits include superscript 1, 2, 3). */
const WINDOWS_DEVICE = new RegExp('^(con|prn|aux|nul|conin[$]|conout[$]|clock[$]|(com|lpt)[0-9' + String.fromCharCode(0xb9, 0xb2, 0xb3) + '])$', 'i')
/** True when a path segment names a Windows device (CON, nul, COM1, LPT1.txt.md, ...): Windows opens the device, not a file. */
function isWindowsDeviceName(segment: string): boolean {
  return WINDOWS_DEVICE.test((segment.split('.')[0] ?? segment).trimEnd())
}

/** A vault-relative note path (see isVaultRelativePath). Paths travel in the query or the body, never as a path segment. */
export const VaultPath = z.string().refine(isVaultRelativePath, { message: 'must be a vault-relative path like 30-knowledge/note.md' })

/** A git commit id (abbreviated or full, lowercase hex). */
export const CommitSha = z.string().regex(/^[0-9a-f]{7,64}$/, 'must be a git commit id')

/** One commit in the vault's history. */
export const BrainCommit = z.object({
  sha: CommitSha,
  at: IsoDateTime,
  /** you: the app on your behalf; mira: a tool call you approved; job: a background job; external: edited outside the app. */
  actor: z.enum(['you', 'mira', 'job', 'external']),
  message: z.string().max(500),
  paths: z.array(z.string()).max(500),
})
export type BrainCommit = z.infer<typeof BrainCommit>

/** A note that links here, with the line around the link. */
export const NoteBacklink = z.object({
  path: z.string(),
  title: z.string(),
  context: z.string().max(400),
})
export type NoteBacklink = z.infer<typeof NoteBacklink>

/** GET /api/brain/note?path=: the whole note, who links to it, and the hash to save against. */
export const NoteDetail = z.object({
  note: Note,
  hash: z.string().min(1).max(128),
  backlinks: z.array(NoteBacklink).max(500),
  /** The last few commits that touched it, newest first. */
  history: z.array(BrainCommit).max(50).optional(),
})
export type NoteDetail = z.infer<typeof NoteDetail>

/** One search result: a cited snippet, never a whole note. */
export const BrainSearchHit = z.object({
  path: z.string(),
  title: z.string(),
  layer: BrainLayer,
  snippet: z.string().max(600),
  score: z.number(),
  /** The heading the snippet sits under, if any. */
  heading: z.string().max(200).optional(),
})
export type BrainSearchHit = z.infer<typeof BrainSearchHit>

/** Snapshot.brain: the live vault's state. Absent: no live vault (the Brain screen shows samples). */
export const VaultStatus = z.object({
  enabled: z.boolean(),
  /** The vault folder on this PC (display only), or null when none is picked. */
  path: z.string().max(400).nullable(),
  state: z.enum(['off', 'starting', 'ready', 'indexing', 'error']),
  notes: z.number().int().nonnegative(),
  commits: z.number().int().nonnegative(),
  lastCommitAt: IsoDateTime.nullable(),
  index: z.object({
    notes: z.number().int().nonnegative(),
    updatedAt: IsoDateTime.nullable(),
    state: z.enum(['empty', 'building', 'ready', 'stale']).optional(),
  }),
  /** One short line when state is error. Never a stack trace or file content. */
  error: z.string().max(300).optional(),
})
export type VaultStatus = z.infer<typeof VaultStatus>

/** SettingsSnapshot.brain: the vault switch and folder. Off until a folder is picked. */
export const BrainSettings = z.object({
  enabled: z.boolean(),
  folder: z.string().max(400).nullable(),
  /** The suggested folder (Mira\brain in the user's profile), shown in the picker. */
  defaultFolder: z.string().max(400).optional(),
})
export type BrainSettings = z.infer<typeof BrainSettings>

/** POST /api/brain/capture: a raw capture into the inbox layer. The text is personal: never logged or audited. */
export const CaptureRequest = z
  .object({
    text: z.string().min(1).max(20_000),
    source: z.enum(['chat', 'mail', 'hotkey', 'voice']),
    /** What it came from (a chat message id, a mail thread id), so the capture can link back. */
    ref: z.string().min(1).max(200).optional(),
  })
  .strict()
export type CaptureRequest = z.infer<typeof CaptureRequest>

/** PUT /api/brain/note: save a note you edited. Refused (409) when the file's hash is no longer baseHash. */
export const NoteSaveRequest = z
  .object({
    path: VaultPath,
    body: z.string().max(1_000_000),
    baseHash: z.string().min(1).max(128),
  })
  .strict()
export type NoteSaveRequest = z.infer<typeof NoteSaveRequest>
