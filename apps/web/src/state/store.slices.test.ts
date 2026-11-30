import { ServerEvent, type AppNotification } from '@ai-assistant/shared'
import { buildSnapshot } from '@ai-assistant/shared/fixtures'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { brainHandlers } from './handlers/brain'
import { domainEventTypes } from './handlers/index'
import { proactiveHandlers } from './handlers/proactive'
import { voiceHandlers } from './handlers/voice'
import { useStore } from './store'

/**
 * The Wave 0 store split: per-domain slices (voice, brain, proactive) and the handler maps that applyEvent sends their
 * live events to. Runs through the real zustand store (no browser: the api module falls back to the frozen mockup).
 */

const ts = new Date('2026-11-29T10:00:00.000Z').toISOString()
const notification: AppNotification = { id: 'n-1', priority: 'P1', title: 'Standup moved', area: 'life', at: ts }

// Parsed with the shared contract, so these are events the daemon could really send.
const voiceEvent = ServerEvent.parse({ type: 'voice.state', seq: 1, ts, state: 'idle' })
const brainEvent = ServerEvent.parse({
  type: 'brain.update',
  seq: 2,
  ts,
  status: { enabled: false, path: null, state: 'off', notes: 0, commits: 0, lastCommitAt: null, index: { notes: 0, updatedAt: null } },
  paths: ['inbox/a.md'],
})
const notificationEvent = ServerEvent.parse({ type: 'notification', seq: 3, ts, notification })
const chatDone = ServerEvent.parse({ type: 'chat.done', seq: 4, ts, messageId: 'm-1' })

const NEW_EVENTS = [
  { name: 'voice.state', event: voiceEvent, map: voiceHandlers as Record<string, unknown> },
  { name: 'brain.update', event: brainEvent, map: brainHandlers as Record<string, unknown> },
  { name: 'notification', event: notificationEvent, map: proactiveHandlers as Record<string, unknown> },
] as const

const initial = useStore.getState()

beforeEach(() => {
  useStore.setState({ ...initial, data: buildSnapshot(new Date(ts)), ready: true }, true)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('voice slice', () => {
  it('owns micOn and setMic, with the same behaviour as before the split', () => {
    expect(useStore.getState().micOn).toBe(false)
    useStore.getState().setMic(true)
    expect(useStore.getState().micOn).toBe(true)
    expect(useStore.getState().assistantState).toBe('listening')
    useStore.getState().setMic(false)
    expect(useStore.getState().micOn).toBe(false)
    expect(useStore.getState().assistantState).toBe('idle')
  })

  it('starts every new slice field empty (nothing is built yet)', () => {
    const s = useStore.getState()
    expect(s.voiceLive).toBeNull()
    expect(s.brainRev).toBe(0)
    expect(s.brainChangedPaths).toEqual([])
    expect(s.toasts).toEqual([])
  })
})

describe('proactive slice', () => {
  it('dismissToast removes only that toast, and leaves the state alone for an unknown id', () => {
    const other: AppNotification = { ...notification, id: 'n-2' }
    useStore.setState({ toasts: [notification, other] })
    useStore.getState().dismissToast('n-1')
    expect(useStore.getState().toasts.map((t) => t.id)).toEqual(['n-2'])
    const before = useStore.getState()
    useStore.getState().dismissToast('n-unknown')
    expect(useStore.getState()).toBe(before)
  })
})

describe('applyEvent sends the new event types to the domain handler maps', () => {
  for (const { name, event, map } of NEW_EVENTS) {
    it(`${name} reaches its handler, with the state and the event`, () => {
      const spy = vi.spyOn(map as Record<string, (...a: unknown[]) => unknown>, name)
      const dataBefore = useStore.getState().data
      useStore.getState().applyEvent(event)
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy.mock.calls[0]?.[1]).toBe(event)
      expect((spy.mock.calls[0]?.[0] as { data: unknown }).data).toBe(dataBefore)
    })

    // The voice domain is still a stub; brain and proactive are live (see handlers.brainProactive.test.ts).
    if (name === 'voice.state')
      it(`${name} changes nothing today: the store keeps the very same state object`, () => {
        const before = useStore.getState()
        useStore.getState().applyEvent(event)
        expect(useStore.getState()).toBe(before)
      })
  }

  it('applies what a handler returns', () => {
    vi.spyOn(brainHandlers, 'brain.update').mockReturnValue({ brainRev: 7, brainChangedPaths: ['inbox/a.md'] })
    useStore.getState().applyEvent(brainEvent)
    expect(useStore.getState().brainRev).toBe(7)
    expect(useStore.getState().brainChangedPaths).toEqual(['inbox/a.md'])
  })

  it('ignores domain events that arrive before the snapshot', () => {
    useStore.setState({ data: null })
    const spy = vi.spyOn(voiceHandlers, 'voice.state')
    useStore.getState().applyEvent(voiceEvent)
    expect(spy).not.toHaveBeenCalled()
  })

  it('never lets a domain take over a core event', () => {
    const intruder = vi.fn(() => ({ streaming: true }))
    const map = voiceHandlers as unknown as Record<string, unknown>
    map['chat.done'] = intruder
    try {
      useStore.setState({ streaming: true })
      useStore.getState().applyEvent(chatDone)
      expect(intruder).not.toHaveBeenCalled()
      expect(useStore.getState().streaming).toBe(false)
    } finally {
      delete map['chat.done']
    }
  })

  it('every domain event type is a real ServerEvent type, claimed by exactly one domain, and the three new ones are covered', () => {
    const types = domainEventTypes()
    expect(new Set(types).size).toBe(types.length)
    const known = new Set(ServerEvent.options.map((o) => o.shape.type.value))
    for (const t of types) expect(known.has(t as never), t).toBe(true)
    for (const t of ['voice.state', 'brain.update', 'notification']) expect(types).toContain(t)
  })
})
