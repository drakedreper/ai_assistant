import { NoteDetail } from '@ai-assistant/shared'
import { buildSnapshot } from '@ai-assistant/shared/fixtures'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { captureText, isConflict, loadNoteDetail, NoteConflictError, resolveQuarantine, runBrainJob, saveBrainSettings, saveNote, searchBrain } from './brainClient'
import { ApiError } from './http'
import { acknowledgeNotification, runJob, saveJobsSettings, saveNotificationsSettings } from './proactiveClient'

/** The two Wave 1 clients against fixture answers: what they send, what they refuse to send, what they refuse to believe. */

const snap = buildSnapshot(new Date('2026-11-30T10:00:00.000Z'))
const sample = snap.notes[0]!
const detail = NoteDetail.parse({ note: { ...sample, hash: 'abc123' }, hash: 'abc123', backlinks: [] })

interface Call {
  url: string
  method: string
  body: unknown
}
let calls: Call[]
let answer: { status: number; json: unknown }

beforeEach(() => {
  calls = []
  answer = { status: 200, json: {} }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: { method: string; body?: string }) => {
      calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : undefined })
      return { status: answer.status, text: async () => JSON.stringify(answer.json) }
    }),
  )
})
afterEach(() => vi.unstubAllGlobals())

describe('brainClient', () => {
  it('loads a note by query (the path is never a path segment) and parses it with the shared contract', async () => {
    answer.json = detail
    const d = await loadNoteDetail('10-strategy/a b.md')
    expect(d.hash).toBe('abc123')
    expect(calls[0]).toMatchObject({ method: 'GET', url: '/api/brain/note?path=10-strategy%2Fa+b.md' })
  })

  it('treats an answer that breaks the contract as a protocol error, not data', async () => {
    answer.json = { note: { title: 'x' } }
    await expect(loadNoteDetail('a.md')).rejects.toMatchObject({ code: 'protocol' })
  })

  it('saves with the base hash; a 409 becomes NoteConflictError', async () => {
    answer.json = { ok: true, hash: 'def456' }
    expect((await saveNote('a.md', 'new text', 'abc123')).hash).toBe('def456')
    expect(calls[0]).toMatchObject({ method: 'PUT', url: '/api/brain/note', body: { path: 'a.md', body: 'new text', baseHash: 'abc123' } })

    answer = { status: 409, json: { error: 'conflict', message: 'changed' } }
    const err = await saveNote('a.md', 'x', 'old').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(NoteConflictError)
    expect(isConflict(err)).toBe(true)
    expect(isConflict(new ApiError(500, 'error', 'x'))).toBe(false)
  })

  it('refuses to send an unsafe path or a missing hash (nothing goes over the network)', async () => {
    await expect(saveNote('../secret.md', 'x', 'h')).rejects.toThrow()
    await expect(saveNote('a.md', 'x', '')).rejects.toThrow()
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0)
  })

  it('does not call the daemon for an empty search, and trims the query', async () => {
    expect(await searchBrain('   ')).toEqual([])
    expect(calls).toHaveLength(0)
    answer.json = { hits: [{ path: 'a.md', title: 'A', layer: 'semantic', snippet: 's', score: 1 }] }
    expect(await searchBrain('  focus ', { limit: 5, layer: 'core' })).toHaveLength(1)
    expect(calls[0]?.url).toBe('/api/brain/search?q=focus&limit=5&layer=core')
  })

  it('a refused memory job is a normal answer with its reason', async () => {
    answer.json = { accepted: false, reason: 'budget' }
    expect(await runBrainJob('dream')).toEqual({ accepted: false, reason: 'budget' })
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/api/brain/jobs/dream/run' })
  })

  it('sends a capture as the contract says, and settings through the strict patch', async () => {
    answer.json = { ok: true, path: '50-inbox/x.md' }
    expect(await captureText('remember the milk')).toBe('50-inbox/x.md')
    expect(calls[0]?.body).toEqual({ text: 'remember the milk', source: 'hotkey' })
    answer.json = {}
    await saveBrainSettings({ enabled: true })
    expect(calls[1]).toMatchObject({ method: 'PUT', url: '/api/settings/brain', body: { enabled: true } })
    await expect(saveBrainSettings({})).rejects.toThrow()
    await expect(saveBrainSettings({ folder: 'D:/vault', extra: 1 } as never)).rejects.toThrow()
  })

  it('resolves a quarantined note by path and action only', async () => {
    answer.json = { ok: true }
    await resolveQuarantine({ path: '_system/quarantine/a.md', action: 'discard' })
    expect(calls[0]).toMatchObject({ url: '/api/brain/quarantine', body: { path: '_system/quarantine/a.md', action: 'discard' } })
  })
})

describe('proactiveClient', () => {
  it('saves strict patches and refuses an empty or unknown one before the network', async () => {
    await saveJobsSettings({ enabled: true })
    await saveNotificationsSettings({ urgentSenders: ['boss@example.com'] })
    expect(calls.map((c) => c.url)).toEqual(['/api/settings/jobs', '/api/settings/notifications'])
    await expect(saveJobsSettings({})).rejects.toThrow()
    await expect(saveNotificationsSettings({ urgentSenders: ['ab'] })).rejects.toThrow()
    expect(calls).toHaveLength(2)
  })

  it('a refused job run keeps its reason; a malformed answer is a protocol error', async () => {
    answer.json = { accepted: false, reason: 'not allowed' }
    expect(await runJob('nightly/dream')).toEqual({ accepted: false, reason: 'not allowed' })
    expect(calls[0]?.url).toBe('/api/jobs/nightly%2Fdream/run')
    answer.json = { nope: 1 }
    await expect(runJob('x')).rejects.toMatchObject({ code: 'protocol' })
  })

  it('acknowledges by id (encoded) and only believes {ok:true}', async () => {
    answer.json = { ok: true }
    await acknowledgeNotification('n/1')
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/api/notifications/n%2F1/ack' })
    answer.json = { ok: false }
    await expect(acknowledgeNotification('n-1')).rejects.toMatchObject({ code: 'protocol' })
  })
})
