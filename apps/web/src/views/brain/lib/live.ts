import type { BrainCommit, Note, NoteDetail, VaultStatus } from '@ai-assistant/shared'
import { useEffect, useRef, useState } from 'react'
import { useApiMode, type ApiMode } from '../../../api'
import { describeBrainError, loadNoteDetail } from '../../../api/brainClient'
import { useStore } from '../../../state/store'

/**
 * What the Brain screen is showing, from the API mode and the vault status in the snapshot:
 *   mockup    the in-memory mockup: sample notes, nothing can be saved
 *   samples   a daemon with no live vault (off, or it reports none): the sample notes are on screen
 *   starting  the vault is on and being read
 *   indexing  the vault is live, its search index is being rebuilt (search may be incomplete)
 *   ready     the vault is live
 *   error     the vault is on but has a problem
 */
export type VaultView = 'mockup' | 'samples' | 'starting' | 'indexing' | 'ready' | 'error'

export function vaultView(mode: ApiMode, status: VaultStatus | undefined): VaultView {
  if (mode !== 'daemon') return 'mockup'
  if (!status || !status.enabled || status.state === 'off') return 'samples'
  return status.state
}

/** Real notes can be read, searched and written only when the vault is live. */
export function isLive(view: VaultView): boolean {
  return view === 'ready' || view === 'indexing'
}

export function useVaultView(): { view: VaultView; live: boolean; status: VaultStatus | undefined } {
  const mode = useApiMode()
  const status = useStore((s) => s.data?.brain)
  const view = vaultView(mode, status)
  return { view, live: isLive(view), status }
}

/** The full note from the daemon in place of the snapshot's copy (whose body may be only the start of it). */
export function mergeDetail(note: Note, detail: NoteDetail): Note {
  return { ...note, ...detail.note, hash: detail.hash }
}

export interface LiveNote {
  state: 'off' | 'loading' | 'ready' | 'error'
  detail?: NoteDetail
  error?: string
  /** The note to show: the daemon's full copy once it is here, else the snapshot's. */
  note: Note
  reload: () => void
}

/** Does a 'brain.update' mean this note must be fetched again? An update that names no paths could be anything. */
export function touches(changed: string[], path: string): boolean {
  return changed.length === 0 || changed.includes(path)
}

/**
 * Loads one note's detail while the vault is live and refetches it when a 'brain.update' names it. A late answer for
 * a note you have already left is dropped.
 */
export function useLiveNote(note: Note, live: boolean): LiveNote {
  const rev = useStore((s) => s.brainRev)
  const changed = useStore((s) => s.brainChangedPaths)
  const [bump, setBump] = useState(0)
  const [result, setResult] = useState<{ path: string; detail?: NoteDetail; error?: string } | null>(null)
  const seenRev = useRef(rev)
  const fetchKey = useRef('')

  const needsFetch = live && note.source === 'vault'
  // A change event for this note invalidates what was fetched.
  useEffect(() => {
    if (seenRev.current === rev) return
    seenRev.current = rev
    if (touches(changed, note.path)) setBump((b) => b + 1)
  }, [rev, changed, note.path])

  useEffect(() => {
    if (!needsFetch) return
    const key = `${note.path}#${bump}`
    fetchKey.current = key
    loadNoteDetail(note.path).then(
      (detail) => {
        if (fetchKey.current === key) setResult({ path: note.path, detail })
      },
      (err: unknown) => {
        if (fetchKey.current === key) setResult({ path: note.path, error: describeBrainError(err) })
      },
    )
    return () => {
      if (fetchKey.current === key) fetchKey.current = ''
    }
  }, [needsFetch, note.path, bump])

  const reload = () => setBump((b) => b + 1)
  if (!needsFetch) return { state: 'off', note, reload }
  const mine = result && result.path === note.path ? result : null
  if (mine?.detail) return { state: 'ready', detail: mine.detail, note: mergeDetail(note, mine.detail), reload }
  if (mine?.error) return { state: 'error', error: mine.error, note, reload }
  return { state: 'loading', note, reload }
}

/** Who made a commit, in words. */
export const ACTOR_LABEL: Record<BrainCommit['actor'], string> = {
  you: 'You',
  mira: 'Athena (approved)',
  job: 'A background job',
  external: 'Edited outside the app',
}
