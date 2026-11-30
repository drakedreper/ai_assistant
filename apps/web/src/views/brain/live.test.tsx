import { ApiError } from '../../api/http'
import { NoteConflictError } from '../../api/brainClient'
import { NoteDetail, type BrainCommit, type VaultStatus } from '@ai-assistant/shared'
import { buildSnapshot } from '@ai-assistant/shared/fixtures'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  attemptCapture,
  attemptSave,
  CaptureBarView,
  NoteHistoryView,
  NoteLoadState,
  QuarantineListView,
  SearchResultsView,
  VaultBannerView,
} from './components/LiveParts'
import { isLive, mergeDetail, touches, vaultView } from './lib/live'

/** The live-vault parts of the Brain screen on fixtures: which state is shown, and the rules that protect your notes. */

const now = new Date('2026-11-30T10:00:00.000Z')
const snap = buildSnapshot(now)
const sample = snap.notes[0]!
const status = (over: Partial<VaultStatus> = {}): VaultStatus => ({
  enabled: true,
  path: 'D:/vault',
  state: 'ready',
  notes: 3,
  commits: 4,
  lastCommitAt: now.toISOString(),
  index: { notes: 3, updatedAt: now.toISOString() },
  ...over,
})

describe('which vault state the screen shows', () => {
  it('mockup mode is always the mockup, whatever the status says', () => {
    expect(vaultView('fixtures', status())).toBe('mockup')
  })
  it('a daemon without a live vault shows samples (no status, disabled, or state off)', () => {
    expect(vaultView('daemon', undefined)).toBe('samples')
    expect(vaultView('daemon', status({ enabled: false }))).toBe('samples')
    expect(vaultView('daemon', status({ state: 'off' }))).toBe('samples')
  })
  it('only a ready or indexing vault is live: starting and error keep the samples and never write', () => {
    expect(vaultView('daemon', status())).toBe('ready')
    expect(isLive('ready')).toBe(true)
    expect(isLive('indexing')).toBe(true)
    for (const v of ['mockup', 'samples', 'starting', 'error'] as const) expect(isLive(v), v).toBe(false)
    expect(vaultView('daemon', status({ state: 'error' }))).toBe('error')
  })
})

describe('banner', () => {
  it('says plainly when the notes are not yours (mockup, samples) and renders nothing when ready', () => {
    expect(renderToStaticMarkup(<VaultBannerView view="mockup" />)).toContain('nothing you change is saved')
    const samples = renderToStaticMarkup(<VaultBannerView view="samples" onSettings={() => undefined} />)
    expect(samples).toContain('not your data')
    expect(samples).toContain('Open Settings')
    expect(renderToStaticMarkup(<VaultBannerView view="ready" />)).toBe('')
  })
  it('shows the daemon error text as an alert, and a fallback when it gave none', () => {
    const withText = renderToStaticMarkup(<VaultBannerView view="error" status={status({ state: 'error', error: 'The folder is gone.' })} />)
    expect(withText).toContain('role="alert"')
    expect(withText).toContain('The folder is gone.')
    expect(renderToStaticMarkup(<VaultBannerView view="error" status={status({ state: 'error' })} />)).toContain('gave no detail')
  })
  it('warns that search may be incomplete while indexing', () => {
    expect(renderToStaticMarkup(<VaultBannerView view="indexing" />)).toContain('Search may miss recent notes')
  })
})

describe('the whole note from the daemon', () => {
  const detail = NoteDetail.parse({ note: { ...sample, body: 'FULL BODY', bodyTruncated: false }, hash: 'h-2', backlinks: [] })
  it('replaces the truncated snapshot copy and carries the hash to save against', () => {
    const merged = mergeDetail({ ...sample, body: 'start', bodyTruncated: true }, detail)
    expect(merged.body).toBe('FULL BODY')
    expect(merged.hash).toBe('h-2')
    expect(merged.bodyTruncated).toBe(false)
  })
  it('a brain.update refetches the open note when it names it, or names nothing', () => {
    expect(touches([], 'a.md')).toBe(true)
    expect(touches(['b.md', 'a.md'], 'a.md')).toBe(true)
    expect(touches(['b.md'], 'a.md')).toBe(false)
  })
  it('says when a note failed to load and that what is shown may be cut short', () => {
    const html = renderToStaticMarkup(<NoteLoadState state="error" error="Not found" onRetry={() => undefined} />)
    expect(html).toContain('Not found')
    expect(html).toContain('cut short')
    expect(renderToStaticMarkup(<NoteLoadState state="ready" onRetry={() => undefined} />)).toBe('')
  })
})

describe('saving an edit', () => {
  it('a hash conflict is its own outcome: nothing is reported as saved', async () => {
    const save = vi.fn().mockRejectedValue(new NoteConflictError())
    expect(await attemptSave({ save }, 'a.md', 'text', 'old')).toEqual({ kind: 'conflict' })
    expect(save).toHaveBeenCalledWith('a.md', 'text', 'old')
  })
  it('a raw 409 from the transport counts as a conflict too; other failures carry their message', async () => {
    expect(await attemptSave({ save: () => Promise.reject(new ApiError(409, 'conflict', 'x')) }, 'a.md', 't', 'h')).toEqual({ kind: 'conflict' })
    expect(await attemptSave({ save: () => Promise.reject(new ApiError(403, 'forbidden', 'Core notes need a proposal.')) }, 'a.md', 't', 'h')).toEqual({
      kind: 'error',
      message: 'Core notes need a proposal.',
    })
  })
  it('success returns the new hash to save the next edit against', async () => {
    expect(await attemptSave({ save: async () => ({ hash: 'new' }) }, 'a.md', 't', 'h')).toEqual({ kind: 'saved', hash: 'new' })
  })
})

describe('capture', () => {
  it('a failed capture reports the error (the caller keeps the text); a saved one returns where it landed', async () => {
    expect(await attemptCapture(() => Promise.reject(new ApiError(0, 'unreachable', 'The daemon is not reachable.')), 'a thought')).toEqual({
      kind: 'error',
      message: 'The daemon is not reachable.',
    })
    const capture = vi.fn().mockResolvedValue('50-inbox/x.md')
    expect(await attemptCapture(capture, 'a thought')).toEqual({ kind: 'saved', path: '50-inbox/x.md' })
    expect(capture).toHaveBeenCalledWith('a thought', 'hotkey')
  })
  it('the button is off for empty text and while saving', () => {
    const base = { message: null, error: null, onText: () => undefined, onSubmit: () => undefined }
    expect(renderToStaticMarkup(<CaptureBarView {...base} text="  " busy={false} />)).toMatch(/<button[^>]*disabled=""[^>]*>Capture/)
    expect(renderToStaticMarkup(<CaptureBarView {...base} text="x" busy={true} />)).toContain('disabled=""')
    expect(renderToStaticMarkup(<CaptureBarView {...base} text="x" busy={false} />)).not.toMatch(/<button[^>]*disabled=""/)
  })
})

describe('history', () => {
  const commits: BrainCommit[] = [
    { sha: 'abcdef1', at: now.toISOString(), actor: 'external', message: 'Edited in Obsidian', paths: ['a.md'] },
    { sha: 'abcdef2', at: now.toISOString(), actor: 'mira', message: 'Approved proposal', paths: ['a.md'] },
  ]
  const base = { now, path: 'a.md', open: null, diff: null, busy: false, error: null, confirm: null, onOpen: () => undefined, onConfirm: () => undefined, onRevert: () => undefined }

  it('names who made each commit, including edits made outside the app', () => {
    const html = renderToStaticMarkup(<NoteHistoryView {...base} commits={commits} />)
    expect(html).toContain('Edited outside the app')
    expect(html).toContain('Athena (approved)')
  })
  it('asks before undoing, and explains it adds a commit instead of erasing history', () => {
    const html = renderToStaticMarkup(<NoteHistoryView {...base} commits={commits} confirm="abcdef2" />)
    expect(html).toContain('Undo it')
    expect(html).toContain('Keep it')
    expect(html).toContain('Nothing is erased from the history')
  })
  it('has honest empty and loading states', () => {
    expect(renderToStaticMarkup(<NoteHistoryView {...base} commits={null} />)).toContain('Loading the history')
    expect(renderToStaticMarkup(<NoteHistoryView {...base} commits={[]} />)).toContain('No commits touch this note yet')
  })
  it('shows a diff that failed to load as an error, and a cut-off diff as cut off', () => {
    expect(renderToStaticMarkup(<NoteHistoryView {...base} commits={commits} open="abcdef1" diff={{ error: 'gone' }} />)).toContain('Could not load the changes: gone')
    expect(renderToStaticMarkup(<NoteHistoryView {...base} commits={commits} open="abcdef1" diff={{ lines: ['+x'], truncated: true }} />)).toContain('only the start is shown')
  })
})

describe('server search', () => {
  const hit = { path: '30-knowledge/a.md', title: 'Focus', layer: 'semantic' as const, snippet: 'deep <b>work</b> time', score: 1, heading: 'Why' }
  it('renders hits as plain text (a snippet with markup is escaped), with the heading and layer', () => {
    const html = renderToStaticMarkup(<SearchResultsView hits={[hit]} query="focus" state="done" onOpen={() => undefined} onClear={() => undefined} />)
    expect(html).toContain('1 result')
    expect(html).toContain('deep &lt;b&gt;work&lt;/b&gt; time')
    expect(html).not.toContain('<b>work</b>')
    expect(html).toContain('Why')
  })
  it('says nothing matched, that it failed, or that it is searching', () => {
    const p = { query: 'zzz', onOpen: () => undefined, onClear: () => undefined }
    expect(renderToStaticMarkup(<SearchResultsView {...p} hits={[]} state="done" />)).toContain('Nothing matched')
    const failed = renderToStaticMarkup(<SearchResultsView {...p} hits={[]} state="error" error="Index is broken" />)
    expect(failed).toContain('Search failed')
    expect(failed).toContain('Index is broken')
    expect(renderToStaticMarkup(<SearchResultsView {...p} hits={[]} state="loading" />)).toContain('Searching your vault')
  })
})

describe('quarantine', () => {
  it('shows nothing when empty; otherwise only titles and paths, never the text of the untrusted note', () => {
    expect(renderToStaticMarkup(<QuarantineListView notes={[]} busy={null} error={null} onFile={() => undefined} onDiscard={() => undefined} />)).toBe('')
    const q = { ...sample, title: 'Invoice from mail', path: '_system/quarantine/invoice.md', body: 'SECRET UNTRUSTED BODY', quarantined: true }
    const html = renderToStaticMarkup(<QuarantineListView notes={[q]} busy={null} error={null} onFile={() => undefined} onDiscard={() => undefined} />)
    expect(html).toContain('Invoice from mail')
    expect(html).toContain('_system/quarantine/invoice.md')
    expect(html).not.toContain('SECRET UNTRUSTED BODY')
    expect(html).toContain('File it')
    expect(html).toContain('Discard')
  })
})
