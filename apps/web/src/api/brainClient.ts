import {
  BrainCaptureResponse,
  BrainDiffResponse,
  BrainHistoryResponse,
  BrainJobRunResponse,
  BrainNoteResponse,
  BrainNoteSaveResponse,
  BrainQuarantineResponse,
  BrainReindexResponse,
  BrainRevertResponse,
  BrainSearchResponse,
  BrainSettingsPatch,
  DaemonRoutes,
  NoteSaveRequest,
  type BrainCommit,
  type BrainJobKind,
  type BrainLayer,
  type BrainQuarantineRequest,
  type BrainSearchHit,
  type CaptureRequest,
  type NoteDetail,
} from '@ai-assistant/shared'
import { ApiError, apiCall, describeApiError } from './http'

/**
 * The live vault (plan phase 5, daemon mode only). The Brain screen calls these only when the snapshot says the vault is
 * on and ready; in the mockup it keeps showing the sample notes. Note paths travel in the query or the body, never as a
 * path segment. Every answer is parsed with the shared contract, so a daemon that disagrees is a protocol error, not data.
 */

function protocolError(what: string): ApiError {
  return new ApiError(0, 'protocol', `The daemon sent ${what} this app does not understand. Rebuild the web app.`)
}

function parse<T>(schema: { safeParse: (v: unknown) => { success: true; data: T } | { success: false } }, data: unknown, what: string): T {
  const r = schema.safeParse(data)
  if (!r.success) throw protocolError(what)
  return r.data
}

const q = (params: Record<string, string | number | undefined>): string => {
  const u = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.set(k, String(v))
  return u.toString()
}

/** The note as it is on disk, who links to it and the hash to save against. */
export async function loadNoteDetail(path: string): Promise<NoteDetail> {
  return parse(BrainNoteResponse, await apiCall('GET', `${DaemonRoutes.brainNote}?${q({ path })}`), 'a note')
}

/** The file changed on disk since it was opened (HTTP 409): reload before saving again. */
export class NoteConflictError extends Error {
  constructor() {
    super('This note changed on disk since you opened it. Reload it, then make your edit again.')
    this.name = 'NoteConflictError'
  }
}

export function isConflict(err: unknown): boolean {
  return err instanceof NoteConflictError || (err instanceof ApiError && err.status === 409)
}

/** Saves an edit with the hash it was made against. Throws NoteConflictError on 409. */
export async function saveNote(path: string, body: string, baseHash: string): Promise<BrainNoteSaveResponse> {
  const req = NoteSaveRequest.parse({ path, body, baseHash })
  try {
    return parse(BrainNoteSaveResponse, await apiCall('PUT', DaemonRoutes.brainNote, req), 'a save answer')
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) throw new NoteConflictError()
    throw err
  }
}

export async function searchBrain(query: string, opts: { limit?: number; layer?: BrainLayer } = {}): Promise<BrainSearchHit[]> {
  const text = query.trim()
  if (!text) return []
  const data = await apiCall('GET', `${DaemonRoutes.brainSearch}?${q({ q: text.slice(0, 200), limit: opts.limit, layer: opts.layer })}`)
  return parse(BrainSearchResponse, data, 'search results').hits
}

export async function loadHistory(path?: string, limit = 20): Promise<BrainCommit[]> {
  return parse(BrainHistoryResponse, await apiCall('GET', `${DaemonRoutes.brainHistory}?${q({ path, limit })}`), 'a history').commits
}

export async function loadDiff(sha: string, path?: string): Promise<{ lines: string[]; truncated: boolean }> {
  const r = parse(BrainDiffResponse, await apiCall('GET', `${DaemonRoutes.brainDiff}?${q({ sha, path })}`), 'a diff')
  return { lines: r.diff, truncated: r.truncated === true }
}

/** Undoes one commit with a new commit. Returns the new commit's id. */
export async function revertCommit(sha: string): Promise<string> {
  return parse(BrainRevertResponse, await apiCall('POST', DaemonRoutes.brainRevert, { sha }), 'a revert answer').commit
}

/** A raw capture into the inbox. The text is personal: it is sent once and never kept by this client. */
export async function captureText(text: string, source: CaptureRequest['source'] = 'hotkey'): Promise<string> {
  const body: CaptureRequest = { text, source }
  return parse(BrainCaptureResponse, await apiCall('POST', DaemonRoutes.brainCapture, body), 'a capture answer').path
}

export async function reindexBrain(): Promise<number> {
  return parse(BrainReindexResponse, await apiCall('POST', DaemonRoutes.brainReindex, {}, 120_000), 'a reindex answer').notes
}

/** Starts a memory job by hand. A refusal is a normal answer (`accepted: false` with a reason), not an error. */
export async function runBrainJob(kind: BrainJobKind): Promise<{ accepted: boolean; reason?: string }> {
  const r = parse(BrainJobRunResponse, await apiCall('POST', DaemonRoutes.brainJobRun(kind), {}), 'a job answer')
  return { accepted: r.accepted, ...(r.reason ? { reason: r.reason } : {}) }
}

export async function resolveQuarantine(req: BrainQuarantineRequest): Promise<void> {
  parse(BrainQuarantineResponse, await apiCall('POST', DaemonRoutes.brainQuarantine, req), 'a quarantine answer')
}

/** Pick the vault folder and/or switch it on or off. The daemon checks the folder and answers with a settings update. */
export async function saveBrainSettings(patch: { enabled?: boolean; folder?: string }): Promise<void> {
  await apiCall('PUT', DaemonRoutes.brainSettings, BrainSettingsPatch.parse(patch))
}

export const describeBrainError = describeApiError
