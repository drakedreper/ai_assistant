import type { BrainCommit, BrainSearchHit, Note, VaultStatus } from '@ai-assistant/shared'
import { AlertTriangle, FlaskConical, FolderGit2, History, Inbox, Loader2, RotateCcw, Save, Search, ShieldAlert, Undo2 } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import {
  captureText,
  describeBrainError,
  isConflict,
  loadDiff,
  loadHistory,
  resolveQuarantine,
  revertCommit,
  saveNote,
  searchBrain,
} from '../../../api/brainClient'
import { Badge, Button, EmptyState } from '../../../components/ui'
import { cn } from '../../../lib/cn'
import { timeAgo } from '../../../lib/format'
import { ACTOR_LABEL, type VaultView } from '../lib/live'
import { LAYERS, type LayerKey } from '../lib/layers'
import { CommitChip, LayerDot } from './atoms'
import { DiffViewer } from './DiffViewer'

/**
 * The live-vault parts of the Brain screen (plan phase 5), each a pure view plus a small stateful wrapper that talks to
 * brainClient. Note text, search words and capture text are personal: they are shown as plain text, marked
 * data-sensitive for the privacy blur, and never stored by these components beyond what is on screen.
 */

/* ---------------------------------------------------------------------------------- status banner */

export function VaultBannerView({ view, status, onSettings }: { view: VaultView; status?: VaultStatus | undefined; onSettings?: (() => void) | undefined }) {
  if (view === 'ready') return null
  const cfg: Record<Exclude<VaultView, 'ready'>, { icon: ReactNode; tone: string; title: string; text: string }> = {
    mockup: {
      icon: <FlaskConical className="size-4" aria-hidden />,
      tone: 'border-line-strong bg-tint/4',
      title: 'Mockup.',
      text: 'These are sample notes and nothing you change is saved. Start the daemon and switch the live vault on to use your own notes.',
    },
    samples: {
      icon: <FolderGit2 className="size-4" aria-hidden />,
      tone: 'border-line-strong bg-tint/4',
      title: 'Sample notes.',
      text: 'The live vault is off, so this is not your data. Pick a folder and switch it on in Settings, Second brain.',
    },
    starting: {
      icon: <Loader2 className="size-4 animate-spin" aria-hidden />,
      tone: 'border-world/30 bg-world/8',
      title: 'Opening the vault.',
      text: 'Reading your notes. The sample notes stay on screen until it is ready.',
    },
    indexing: {
      icon: <Loader2 className="size-4 animate-spin" aria-hidden />,
      tone: 'border-world/30 bg-world/8',
      title: 'Rebuilding the search index.',
      text: 'Your notes are live. Search may miss recent notes until this finishes.',
    },
    error: {
      icon: <AlertTriangle className="size-4" aria-hidden />,
      tone: 'border-bad/35 bg-bad/8',
      title: 'The vault has a problem.',
      text: status?.error ?? 'The daemon reported a problem but gave no detail.',
    },
  }
  const c = cfg[view]
  return (
    <div role={view === 'error' ? 'alert' : 'status'} className={cn('flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl border px-3.5 py-2.5', c.tone)} data-testid="vault-banner" data-view={view}>
      <span className="shrink-0 text-muted">{c.icon}</span>
      <p className="min-w-0 flex-1 text-[12.5px] leading-snug text-fg/90">
        <strong className="font-semibold text-fg">{c.title}</strong> {c.text}
      </p>
      {onSettings && view !== 'mockup' && (
        <Button size="xs" variant="outline" onClick={onSettings}>
          Open Settings
        </Button>
      )}
    </div>
  )
}

/* ---------------------------------------------------------------------------------- note loading state */

export function NoteLoadState({ state, error, onRetry }: { state: 'off' | 'loading' | 'ready' | 'error'; error?: string | undefined; onRetry: () => void }) {
  if (state === 'loading')
    return (
      <p role="status" className="flex items-center gap-2 text-[12px] text-faint">
        <Loader2 className="size-3.5 animate-spin" aria-hidden /> Loading the whole note from your vault.
      </p>
    )
  if (state === 'error')
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 rounded-xl border border-bad/30 bg-bad/8 px-3.5 py-2.5">
        <p className="min-w-0 flex-1 text-[12.5px] text-bad">Could not load this note: {error}. What you see may be cut short.</p>
        <Button size="xs" variant="outline" onClick={onRetry}>
          <RotateCcw className="size-3" aria-hidden /> Try again
        </Button>
      </div>
    )
  return null
}

/* ---------------------------------------------------------------------------------- the source editor */

export interface EditorActions {
  save: (path: string, body: string, baseHash: string) => Promise<{ hash: string }>
}
const REAL_EDITOR: EditorActions = { save: saveNote }

export type SaveOutcome = { kind: 'saved'; hash: string } | { kind: 'conflict' } | { kind: 'error'; message: string }

/** One save. A 409 is an outcome of its own (the file changed on disk: nothing was written), never a generic error. */
export async function attemptSave(actions: EditorActions, path: string, body: string, baseHash: string): Promise<SaveOutcome> {
  try {
    const r = await actions.save(path, body, baseHash)
    return { kind: 'saved', hash: r.hash }
  } catch (err) {
    return isConflict(err) ? { kind: 'conflict' } : { kind: 'error', message: describeBrainError(err) }
  }
}

/**
 * Edits the text below the properties (frontmatter is kept by the daemon). Saves with the hash the text was read at:
 * if the file changed on disk meanwhile (HTTP 409) nothing is overwritten and you are told to reload.
 */
export function NoteEditor({ note, hash, onSaved, onReload, actions = REAL_EDITOR }: { note: Note; hash: string; onSaved: () => void; onReload: () => void; actions?: EditorActions }) {
  const [text, setText] = useState(note.body)
  const [baseHash, setBaseHash] = useState(hash)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [conflict, setConflict] = useState(false)
  const [saved, setSaved] = useState(false)
  const dirty = text !== note.body

  // The file changed under a clean editor (an approved proposal, a job, an edit in Obsidian): follow it.
  useEffect(() => {
    if (!dirty) {
      setText(note.body)
      setBaseHash(hash)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [note.body, hash])

  const save = async () => {
    setBusy(true)
    setError(null)
    setConflict(false)
    setSaved(false)
    const r = await attemptSave(actions, note.path, text, baseHash)
    if (r.kind === 'saved') {
      setBaseHash(r.hash)
      setSaved(true)
      onSaved()
    } else if (r.kind === 'conflict') setConflict(true)
    else setError(r.message)
    setBusy(false)
  }

  return (
    <div className="flex flex-col gap-2" data-testid="note-editor">
      <textarea
        value={text}
        onChange={(e) => {
          setText(e.target.value)
          setSaved(false)
        }}
        spellCheck={false}
        aria-label={`Edit ${note.title}`}
        className="min-h-[320px] w-full resize-y rounded-xl border border-line-strong bg-sink/30 p-3 font-mono text-[12.5px] leading-[1.7] text-fg outline-none focus:border-brain/60"
        data-sensitive
      />
      {conflict && (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-xl border border-warn/40 bg-warn/10 px-3.5 py-2.5">
          <p className="min-w-0 flex-1 text-[12.5px] text-fg">This note changed on disk since you opened it, so nothing was saved. Reload it, then make your edit again.</p>
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              setConflict(false)
              setText(note.body)
              onReload()
            }}
          >
            <RotateCcw className="size-3" aria-hidden /> Discard my edit and reload
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="rounded-lg border border-bad/30 bg-bad/10 px-3 py-2 text-[12px] text-bad">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="primary" disabled={!dirty || busy} onClick={() => void save()}>
          <Save className="size-3.5" aria-hidden /> {busy ? 'Saving' : 'Save'}
        </Button>
        {dirty && !busy && (
          <Button size="sm" variant="ghost" onClick={() => setText(note.body)}>
            Revert edits
          </Button>
        )}
        <span className="text-[11.5px] text-faint">{saved && !dirty ? 'Saved as one git commit.' : 'Saving makes one git commit you can undo from History.'}</span>
      </div>
    </div>
  )
}

/* ---------------------------------------------------------------------------------- history and revert */

export interface HistoryActions {
  history: (path: string) => Promise<BrainCommit[]>
  diff: (sha: string, path: string) => Promise<{ lines: string[]; truncated: boolean }>
  revert: (sha: string) => Promise<string>
}
const REAL_HISTORY: HistoryActions = {
  history: (path) => loadHistory(path, 10),
  diff: (sha, path) => loadDiff(sha, path),
  revert: revertCommit,
}

export function NoteHistoryView({
  commits,
  now,
  path,
  open,
  diff,
  busy,
  error,
  confirm,
  onOpen,
  onConfirm,
  onRevert,
}: {
  commits: BrainCommit[] | null
  now: Date
  path: string
  open: string | null
  diff: { lines: string[]; truncated: boolean } | 'loading' | { error: string } | null
  busy: boolean
  error: string | null
  confirm: string | null
  onOpen: (sha: string) => void
  onConfirm: (sha: string | null) => void
  onRevert: (sha: string) => void
}) {
  return (
    <section aria-label="History" className="flex flex-col gap-2 border-t border-line pt-4">
      <h2 className="flex items-center gap-1.5 text-[13px] font-semibold tracking-wide text-fg">
        <History className="size-3.5 text-faint" aria-hidden /> History
      </h2>
      {commits === null ? (
        <p role="status" className="text-[12px] text-faint">
          Loading the history.
        </p>
      ) : commits.length === 0 ? (
        <p className="text-[12px] text-muted">No commits touch this note yet.</p>
      ) : (
        <ul className="flex flex-col divide-y divide-line">
          {commits.map((c) => (
            <li key={c.sha} className="py-2">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <CommitChip sha={c.sha} />
                <Badge tone={c.actor === 'external' ? 'warn' : 'neutral'}>{ACTOR_LABEL[c.actor]}</Badge>
                <span className="text-[11px] text-faint">{timeAgo(c.at, now)}</span>
                <span className="ml-auto flex items-center gap-1">
                  <Button size="xs" variant="ghost" aria-expanded={open === c.sha} onClick={() => onOpen(c.sha)}>
                    {open === c.sha ? 'Hide changes' : 'View changes'}
                  </Button>
                  {confirm === c.sha ? (
                    <>
                      <Button size="xs" variant="danger" disabled={busy} onClick={() => onRevert(c.sha)}>
                        <Undo2 className="size-3" aria-hidden /> Undo it
                      </Button>
                      <Button size="xs" variant="ghost" onClick={() => onConfirm(null)}>
                        Keep it
                      </Button>
                    </>
                  ) : (
                    <Button size="xs" variant="outline" disabled={busy} aria-label={`Undo commit ${c.sha.slice(0, 7)}`} onClick={() => onConfirm(c.sha)}>
                      <Undo2 className="size-3" aria-hidden /> Undo
                    </Button>
                  )}
                </span>
              </div>
              <p className="mt-1 text-[12.5px] leading-snug text-muted" data-sensitive>
                {c.message}
              </p>
              {confirm === c.sha && <p className="mt-1 text-[11.5px] text-faint">Undoing adds a new commit that reverses this one. Nothing is erased from the history.</p>}
              {open === c.sha && (
                <div className="mt-2">
                  {diff === 'loading' || diff === null ? (
                    <p role="status" className="text-[12px] text-faint">
                      Loading the changes.
                    </p>
                  ) : 'error' in diff ? (
                    <p role="alert" className="text-[12px] text-bad">
                      Could not load the changes: {diff.error}
                    </p>
                  ) : (
                    <>
                      <DiffViewer diff={diff.lines} path={path} />
                      {diff.truncated && <p className="mt-1 text-[11.5px] text-faint">Long diff: only the start is shown.</p>}
                    </>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p role="alert" className="rounded-lg border border-bad/30 bg-bad/10 px-3 py-2 text-[12px] text-bad">
          {error}
        </p>
      )}
    </section>
  )
}

export function NoteHistory({ path, now, revision, onChanged, actions = REAL_HISTORY }: { path: string; now: Date; revision: number; onChanged: () => void; actions?: HistoryActions }) {
  const [commits, setCommits] = useState<BrainCommit[] | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const [diff, setDiff] = useState<'loading' | { lines: string[]; truncated: boolean } | { error: string } | null>(null)
  const [confirm, setConfirm] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    setCommits(null)
    setOpen(null)
    setConfirm(null)
    actions.history(path).then(
      (c) => live && setCommits(c),
      (err: unknown) => {
        if (!live) return
        setCommits([])
        setError(describeBrainError(err))
      },
    )
    return () => {
      live = false
    }
    // revision: reload after a save, a revert or a 'brain.update' for this note.
  }, [path, revision, actions])

  return (
    <NoteHistoryView
      commits={commits}
      now={now}
      path={path}
      open={open}
      diff={diff}
      busy={busy}
      error={error}
      confirm={confirm}
      onConfirm={setConfirm}
      onOpen={(sha) => {
        if (open === sha) return setOpen(null)
        setOpen(sha)
        setDiff('loading')
        actions.diff(sha, path).then(setDiff, (err: unknown) => setDiff({ error: describeBrainError(err) }))
      }}
      onRevert={(sha) => {
        setBusy(true)
        setError(null)
        actions
          .revert(sha)
          .then(() => {
            setConfirm(null)
            onChanged()
          })
          .catch((err: unknown) => setError(describeBrainError(err)))
          .finally(() => setBusy(false))
      }}
    />
  )
}

/* ---------------------------------------------------------------------------------- server search */

export function SearchResultsView({
  hits,
  query,
  state,
  error,
  onOpen,
  onClear,
}: {
  hits: BrainSearchHit[]
  query: string
  state: 'loading' | 'done' | 'error'
  error?: string | undefined
  onOpen: (path: string) => void
  onClear: () => void
}) {
  return (
    <section aria-label="Search results" className="glass flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b border-line px-4 py-2.5">
        <Search className="size-4 shrink-0 text-brain" aria-hidden />
        <h2 className="min-w-0 flex-1 truncate text-[13px] font-semibold text-fg" role="status">
          {state === 'loading' ? 'Searching' : state === 'error' ? 'Search failed' : `${hits.length} ${hits.length === 1 ? 'result' : 'results'}`} for <span className="text-brain">&ldquo;{query.trim()}&rdquo;</span>
        </h2>
        <Button size="sm" variant="outline" onClick={onClear}>
          Clear search
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {state === 'error' ? (
          <p role="alert" className="px-4 py-3 text-[12.5px] text-bad">
            {error ?? 'Search failed.'}
          </p>
        ) : state === 'loading' && hits.length === 0 ? (
          <p className="px-4 py-3 text-[12.5px] text-faint">Searching your vault.</p>
        ) : hits.length === 0 ? (
          <EmptyState title="Nothing matched" hint="Try a shorter word or a different spelling." />
        ) : (
          <ul className="flex flex-col divide-y divide-line">
            {hits.map((h) => (
              <li key={h.path}>
                <button type="button" onClick={() => onOpen(h.path)} className="flex w-full cursor-pointer flex-col gap-1 px-4 py-3 text-left transition hover:bg-tint/[0.04]">
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <LayerDot layer={h.layer as LayerKey} size={9} />
                    <span className="text-[14px] font-semibold text-fg" data-sensitive>
                      {h.title}
                    </span>
                    <span className="font-mono text-[11px] text-faint">{h.path}</span>
                  </span>
                  <span className="text-[13px] leading-relaxed text-muted" data-sensitive>
                    {h.heading && <span className="text-faint">{h.heading}: </span>}
                    {h.snippet}
                  </span>
                  <span className="text-[11px] text-faint">{LAYERS[h.layer].label}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  )
}

const DEBOUNCE_MS = 250

/** Searches the vault on the daemon (full-text index). Fires after you stop typing; an old answer never overwrites a newer one. */
export function LiveSearchResults({ query, onOpen, onClear, search = searchBrain }: { query: string; onOpen: (p: string) => void; onClear: () => void; search?: typeof searchBrain }) {
  const [hits, setHits] = useState<BrainSearchHit[]>([])
  const [state, setState] = useState<'loading' | 'done' | 'error'>('loading')
  const [error, setError] = useState<string | undefined>()

  useEffect(() => {
    let current = true
    setState('loading')
    const t = setTimeout(() => {
      search(query, { limit: 30 }).then(
        (h) => {
          if (!current) return
          setHits(h)
          setState('done')
        },
        (err: unknown) => {
          if (!current) return
          setError(describeBrainError(err))
          setState('error')
        },
      )
    }, DEBOUNCE_MS)
    return () => {
      current = false
      clearTimeout(t)
    }
  }, [query, search])

  return <SearchResultsView hits={hits} query={query} state={state} error={error} onOpen={onOpen} onClear={onClear} />
}

/* ---------------------------------------------------------------------------------- capture */

export type CaptureOutcome = { kind: 'saved'; path: string } | { kind: 'error'; message: string }

/** One capture. The caller clears the text only on 'saved': a failure keeps it so nothing you typed is lost. */
export async function attemptCapture(capture: typeof captureText, text: string): Promise<CaptureOutcome> {
  try {
    return { kind: 'saved', path: await capture(text, 'hotkey') }
  } catch (err) {
    return { kind: 'error', message: describeBrainError(err) }
  }
}

export function CaptureBarView({ text, busy, message, error, onText, onSubmit }: { text: string; busy: boolean; message: string | null; error: string | null; onText: (t: string) => void; onSubmit: () => void }) {
  return (
    <form
      className="flex flex-wrap items-start gap-2 rounded-xl border border-line bg-tint/[0.025] p-2.5"
      aria-label="Capture a thought"
      onSubmit={(e) => {
        e.preventDefault()
        onSubmit()
      }}
    >
      <Inbox className="mt-2 size-4 shrink-0 text-faint" aria-hidden />
      <textarea
        value={text}
        onChange={(e) => onText(e.target.value)}
        rows={1}
        maxLength={20_000}
        placeholder="Capture a thought. It lands in the inbox and gets filed later."
        aria-label="Capture a thought"
        disabled={busy}
        className="min-h-9 min-w-[220px] flex-1 resize-y rounded-lg border border-line-strong bg-sink/25 px-3 py-1.5 text-[13px] text-fg outline-none placeholder:text-faint focus:border-brain/60"
        data-sensitive
      />
      <Button type="submit" variant="primary" size="md" disabled={busy || text.trim() === ''}>
        {busy ? 'Saving' : 'Capture'}
      </Button>
      {message && (
        <p role="status" className="w-full text-[12px] text-muted">
          {message}
        </p>
      )}
      {error && (
        <p role="alert" className="w-full text-[12px] text-bad">
          {error}
        </p>
      )}
    </form>
  )
}

export function CaptureBar({ capture = captureText, onCaptured }: { capture?: typeof captureText; onCaptured?: () => void }) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  return (
    <CaptureBarView
      text={text}
      busy={busy}
      message={message}
      error={error}
      onText={(t) => {
        setText(t)
        setMessage(null)
      }}
      onSubmit={() => {
        const body = text.trim()
        if (!body || busy) return
        setBusy(true)
        setError(null)
        void attemptCapture(capture, body).then((r) => {
          if (r.kind === 'saved') {
            setText('')
            setMessage(`Saved to ${r.path}.`)
            onCaptured?.()
          } else setError(r.message)
          setBusy(false)
        })
      }}
    />
  )
}

/* ---------------------------------------------------------------------------------- quarantine */

export interface QuarantineActions {
  resolve: typeof resolveQuarantine
}

/**
 * Notes written from mail (untrusted input) wait here. They are never in Claude's context until you file them. Only the
 * title and path are shown: the text of an untrusted note is not rendered until you open it deliberately.
 */
export function QuarantineListView({ notes, busy, error, onFile, onDiscard }: { notes: Note[]; busy: string | null; error: string | null; onFile: (n: Note) => void; onDiscard: (n: Note) => void }) {
  if (notes.length === 0) return null
  return (
    <section aria-label="Quarantine" className="rounded-xl border border-warn/35 bg-warn/8 p-3">
      <h2 className="flex items-center gap-1.5 text-[13px] font-semibold text-fg">
        <ShieldAlert className="size-4 text-warn" aria-hidden /> Quarantine <Badge tone="warn">{notes.length}</Badge>
      </h2>
      <p className="mt-0.5 text-[12px] text-muted">Written from mail. Athena cannot read these until you file them into the vault.</p>
      <ul className="mt-2 flex flex-col divide-y divide-line">
        {notes.map((n) => (
          <li key={n.path} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-2">
            <div className="min-w-[200px] flex-1">
              <div className="text-[13px] font-medium text-fg" data-sensitive>
                {n.title}
              </div>
              <div className="font-mono text-[11px] text-faint">{n.path}</div>
            </div>
            <Button size="xs" variant="ok" disabled={busy !== null} aria-label={`File ${n.title} into the vault`} onClick={() => onFile(n)}>
              File it
            </Button>
            <Button size="xs" variant="danger" disabled={busy !== null} aria-label={`Discard ${n.title}`} onClick={() => onDiscard(n)}>
              Discard
            </Button>
          </li>
        ))}
      </ul>
      {error && (
        <p role="alert" className="mt-2 text-[12px] text-bad">
          {error}
        </p>
      )}
    </section>
  )
}

export function QuarantineList({ notes, actions = { resolve: resolveQuarantine } }: { notes: Note[]; actions?: QuarantineActions }) {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const act = (n: Note, action: 'file' | 'discard') => {
    setBusy(n.path)
    setError(null)
    actions.resolve({ path: n.path, action }).catch((err: unknown) => setError(describeBrainError(err))).finally(() => setBusy(null))
  }
  return <QuarantineListView notes={notes} busy={busy} error={error} onFile={(n) => act(n, 'file')} onDiscard={(n) => act(n, 'discard')} />
}
