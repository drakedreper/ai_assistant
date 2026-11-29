import { z } from 'zod'
import { BrainCommit, BrainLayer, BrainSearchHit, CaptureRequest, CommitSha, NoteDetail, NoteSaveRequest, VaultPath } from '../schemas/brain'

/**
 * Live vault routes (plan phase 5). Reserved in Wave 0: the daemon registers them when the brain feature lands. Every
 * route needs the session cookie (none is an open route). Note paths travel in the query or the body, never as a path
 * segment, so a "../" can never reach the router.
 */
export const BrainRoutes = {
  /** PUT a BrainSettingsPatch: pick the vault folder, or switch the vault on or off. */
  brainSettings: '/api/settings/brain',
  /** GET ?path=: NoteDetail. PUT a NoteSaveRequest: save an edit (409 when the file changed since baseHash). */
  brainNote: '/api/brain/note',
  /** GET ?q=&limit=&layer=: BrainSearchResponse. */
  brainSearch: '/api/brain/search',
  /** GET ?path=&limit=: BrainHistoryResponse (the whole vault without a path). */
  brainHistory: '/api/brain/history',
  /** GET ?sha=&path=: BrainDiffResponse. */
  brainDiff: '/api/brain/diff',
  /** POST a BrainRevertRequest: undo one commit with a new commit. */
  brainRevert: '/api/brain/revert',
  /** POST a CaptureRequest: a raw capture into the inbox layer. */
  brainCapture: '/api/brain/capture',
  /** POST: rebuild the search index. */
  brainReindex: '/api/brain/reindex',
  /** POST: run a memory job now (BrainJobKind). */
  brainJobRun: (kind: string) => `/api/brain/jobs/${encodeURIComponent(kind)}/run`,
  /** POST a BrainQuarantineRequest: file a quarantined note into the vault, or discard it. */
  brainQuarantine: '/api/brain/quarantine',
} as const

export const BrainSettingsPatch = z
  .object({
    enabled: z.boolean().optional(),
    /** An absolute folder on this PC. The daemon checks it exists and is not inside the app's data folder. */
    folder: z.string().min(1).max(400).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'send at least one field' })
export type BrainSettingsPatch = z.infer<typeof BrainSettingsPatch>

const QueryInt = (min: number, max: number, dflt: number) => z.coerce.number().int().min(min).max(max).default(dflt)

/** GET /api/brain/note query. */
export const BrainNoteQuery = z.object({ path: VaultPath })
export const BrainNoteResponse = NoteDetail
export const BrainNoteSaveRequest = NoteSaveRequest
export const BrainNoteSaveResponse = z.object({ ok: z.literal(true), hash: z.string().min(1).max(128), commit: CommitSha.optional() })
export type BrainNoteSaveResponse = z.infer<typeof BrainNoteSaveResponse>

/** GET /api/brain/search query. */
export const BrainSearchQuery = z.object({ q: z.string().min(1).max(200), limit: QueryInt(1, 50, 10), layer: BrainLayer.optional() })
export const BrainSearchResponse = z.object({ hits: z.array(BrainSearchHit).max(50) })
export type BrainSearchResponse = z.infer<typeof BrainSearchResponse>

/** GET /api/brain/history query. */
export const BrainHistoryQuery = z.object({ path: VaultPath.optional(), limit: QueryInt(1, 200, 50) })
export const BrainHistoryResponse = z.object({ commits: z.array(BrainCommit).max(200) })
export type BrainHistoryResponse = z.infer<typeof BrainHistoryResponse>

/** GET /api/brain/diff query. */
export const BrainDiffQuery = z.object({ sha: CommitSha, path: VaultPath.optional() })
/** Unified-diff lines (prefix '+', '-' or ' '), capped; `truncated` when the cap cut it. */
export const BrainDiffResponse = z.object({ sha: CommitSha, diff: z.array(z.string()).max(5000), truncated: z.boolean().optional() })
export type BrainDiffResponse = z.infer<typeof BrainDiffResponse>

export const BrainRevertRequest = z.object({ sha: CommitSha }).strict()
export const BrainRevertResponse = z.object({ ok: z.literal(true), commit: CommitSha })
export type BrainRevertResponse = z.infer<typeof BrainRevertResponse>

export const BrainCaptureRequest = CaptureRequest
/** Where the capture landed. */
export const BrainCaptureResponse = z.object({ ok: z.literal(true), path: z.string() })
export type BrainCaptureResponse = z.infer<typeof BrainCaptureResponse>

export const BrainReindexResponse = z.object({ ok: z.literal(true), notes: z.number().int().nonnegative() })
export type BrainReindexResponse = z.infer<typeof BrainReindexResponse>

/** Memory jobs that can be started by hand (the brain_jobs timeline kinds that are jobs). */
export const BrainJobKind = z.enum(['daily', 'dream', 'weekly_review', 'triage', 'lint'])
export type BrainJobKind = z.infer<typeof BrainJobKind>
/** Accepted: the job started (its MemoryEntry has state 'running'). Refused: `reason` says why (off, running, budget). */
export const BrainJobRunResponse = z.object({ accepted: z.boolean(), entryId: z.string().optional(), reason: z.string().max(200).optional() })
export type BrainJobRunResponse = z.infer<typeof BrainJobRunResponse>

/** File a quarantined note (optionally to another path) or discard it. */
export const BrainQuarantineRequest = z
  .object({
    path: VaultPath,
    action: z.enum(['file', 'discard']),
    targetPath: VaultPath.optional(),
  })
  .strict()
export type BrainQuarantineRequest = z.infer<typeof BrainQuarantineRequest>
export const BrainQuarantineResponse = z.object({ ok: z.literal(true), path: z.string().optional(), commit: CommitSha.optional() })
export type BrainQuarantineResponse = z.infer<typeof BrainQuarantineResponse>
