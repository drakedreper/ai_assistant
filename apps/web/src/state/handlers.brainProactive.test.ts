import { ServerEvent, type AppNotification, type VaultStatus } from '@ai-assistant/shared'
import { buildSnapshot } from '@ai-assistant/shared/fixtures'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { brainRefresh } from './handlers/brain'
import { MAX_TOASTS, TOAST_MS, wantsToast } from './handlers/proactive'
import { useStore } from './store'

/** Plan phases 5 and 6, web side: what 'brain.update' and 'notification' do to the real zustand store. */

const ts = new Date('2026-11-30T10:00:00.000Z').toISOString()
const initial = useStore.getState()
let seq = 0

const status = (over: Partial<VaultStatus> = {}): VaultStatus => ({
  enabled: true,
  path: 'C:\Users\you\Mira\brain',
  state: 'ready',
  notes: 12,
  commits: 40,
  lastCommitAt: ts,
  index: { notes: 12, updatedAt: ts },
  ...over,
})
const brainEvent = (st: VaultStatus, paths?: string[]) => ServerEvent.parse({ type: 'brain.update', seq: ++seq, ts, status: st, ...(paths ? { paths } : {}) })
const note = (id: string, priority: AppNotification['priority'] = 'P1', over: Partial<AppNotification> = {}): AppNotification => ({ id, priority, title: `Title ${id}`, area: 'comms', at: ts, ...over })
const noteEvent = (n: AppNotification) => ServerEvent.parse({ type: 'notification', seq: ++seq, ts, notification: n })

beforeEach(() => {
  vi.useFakeTimers()
  useStore.setState({ ...initial, data: buildSnapshot(new Date(ts)), ready: true }, true)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('brain.update', () => {
  it('stores the vault status in the snapshot, bumps brainRev and names the changed notes', () => {
    expect(useStore.getState().data?.brain).toBeUndefined()
    useStore.getState().applyEvent(brainEvent(status(), ['30-knowledge/a.md']))
    const s = useStore.getState()
    expect(s.data?.brain?.state).toBe('ready')
    expect(s.data?.brain?.notes).toBe(12)
    expect(s.brainRev).toBe(1)
    expect(s.brainChangedPaths).toEqual(['30-knowledge/a.md'])
  })

  it('an update that names no paths clears the old list (so open notes refetch) and bumps again', () => {
    useStore.getState().applyEvent(brainEvent(status(), ['a.md']))
    useStore.getState().applyEvent(brainEvent(status({ state: 'indexing' })))
    const s = useStore.getState()
    expect(s.brainRev).toBe(2)
    expect(s.brainChangedPaths).toEqual([])
    expect(s.data?.brain?.state).toBe('indexing')
  })

  it('does not touch the rest of the snapshot', () => {
    const before = useStore.getState().data
    useStore.getState().applyEvent(brainEvent(status()))
    const after = useStore.getState().data
    expect(after?.notes).toBe(before?.notes)
    expect(after?.proposals).toBe(before?.proposals)
  })

  // A new proposal is announced only as a brain.update (its diff text may not ride in an event) and the vault opens lazily,
  // so without a refetch the Brain screen kept 0 notes and never showed a proposal (found by e2e-brain).
  it('fetches the snapshot once per burst and takes the notes, proposals, status and sample sections from it', async () => {
    const fresh = buildSnapshot(new Date(ts))
    const live = { ...fresh, notes: fresh.notes.slice(0, 2), proposals: fresh.proposals.slice(0, 1), mockSections: [] as typeof fresh.mockSections, brain: status({ notes: 2 }) }
    const fetch = vi.fn(async () => live)
    const saved = brainRefresh.fetch
    brainRefresh.fetch = fetch
    try {
      useStore.getState().applyEvent(brainEvent(status()))
      useStore.getState().applyEvent(brainEvent(status(), ['10-strategy/x.md']))
      expect(fetch).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(brainRefresh.delayMs + 1)
      expect(fetch).toHaveBeenCalledTimes(1)
      const d = useStore.getState().data!
      expect(d.notes.map((n) => n.path)).toEqual(live.notes.map((n) => n.path))
      expect(d.proposals.map((p) => p.id)).toEqual(live.proposals.map((p) => p.id))
      expect(d.mockSections).toEqual([])
      expect(d.brain?.notes).toBe(2)
    } finally {
      brainRefresh.fetch = saved
    }
  })
})

describe('notification', () => {
  it('joins the list newest first', () => {
    useStore.getState().applyEvent(noteEvent(note('n-1')))
    useStore.getState().applyEvent(noteEvent(note('n-2')))
    expect(useStore.getState().data?.notifications?.map((n) => n.id)).toEqual(['n-2', 'n-1'])
  })

  it('P1 raises a toast that goes away by itself; P0 stays until dismissed; P2 only lands in the list', () => {
    useStore.getState().applyEvent(noteEvent(note('p1', 'P1')))
    useStore.getState().applyEvent(noteEvent(note('p0', 'P0')))
    useStore.getState().applyEvent(noteEvent(note('p2', 'P2')))
    expect(useStore.getState().toasts.map((t) => t.id)).toEqual(['p1', 'p0'])
    expect(useStore.getState().data?.notifications).toHaveLength(3)
    vi.advanceTimersByTime(TOAST_MS + 1)
    expect(useStore.getState().toasts.map((t) => t.id)).toEqual(['p0'])
    // The list keeps it: a toast going away is not an acknowledgement.
    expect(useStore.getState().data?.notifications).toHaveLength(3)
  })

  it('a replayed event (same id) changes nothing: the very same state object and one toast', () => {
    const e = noteEvent(note('n-1'))
    useStore.getState().applyEvent(e)
    const before = useStore.getState()
    useStore.getState().applyEvent(noteEvent(note('n-1')))
    expect(useStore.getState()).toBe(before)
    expect(useStore.getState().toasts).toHaveLength(1)
  })

  it('shows at most MAX_TOASTS toasts, dropping the oldest, and keeps at most 100 in the list', () => {
    for (let i = 0; i < MAX_TOASTS + 2; i++) useStore.getState().applyEvent(noteEvent(note(`t-${i}`, 'P0')))
    expect(useStore.getState().toasts.map((t) => t.id)).toEqual(['t-2', 't-3', 't-4', 't-5'])
    for (let i = 0; i < 110; i++) useStore.getState().applyEvent(noteEvent(note(`l-${i}`, 'P2')))
    expect(useStore.getState().data?.notifications).toHaveLength(100)
    expect(useStore.getState().data?.notifications?.[0]?.id).toBe('l-109')
  })

  it('the auto-dismiss timer of one toast does not remove a newer one', () => {
    useStore.getState().applyEvent(noteEvent(note('a', 'P1')))
    vi.advanceTimersByTime(TOAST_MS - 1000)
    useStore.getState().applyEvent(noteEvent(note('b', 'P1')))
    vi.advanceTimersByTime(1500)
    expect(useStore.getState().toasts.map((t) => t.id)).toEqual(['b'])
  })

  it('an acknowledged notification never toasts', () => {
    expect(wantsToast(note('x', 'P0', { acknowledged: true }))).toBe(false)
    useStore.getState().applyEvent(noteEvent(note('x', 'P0', { acknowledged: true })))
    expect(useStore.getState().toasts).toEqual([])
  })
})
