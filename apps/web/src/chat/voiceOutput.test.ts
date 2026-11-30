import { buildSnapshot } from '@ai-assistant/shared/fixtures'
import type { Snapshot } from '@ai-assistant/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useStore } from '../state/store'
import { installVoiceOutputOnGesture, setPushToTalkDeps, type PttDeps } from './voice'

/**
 * Her voice out without pressing Talk: while voice is on, the first click or key press opens the voice connection and
 * resumes the audio, so replies to typed messages are heard. Before, only a Talk press opened it.
 */

const withVoice = (enabled: boolean): Snapshot => {
  const s = buildSnapshot(new Date('2026-11-30T10:00:00.000Z'))
  return { ...s, settings: { ...s.settings, voice: { enabled, tts: 'zonos', stt: 'whisper' } } } as unknown as Snapshot
}

function fakeTarget() {
  const handlers = new Map<string, (e: Event) => void>()
  return {
    addEventListener: (t: string, fn: (e: Event) => void) => void handlers.set(t, fn),
    removeEventListener: (t: string) => void handlers.delete(t),
    fire: (t: string) => handlers.get(t)?.(new Event(t)),
    count: () => handlers.size,
  }
}

function fakeVoice() {
  const ctx = { state: 'suspended' as AudioContextState, resume: vi.fn(async () => void (ctx.state = 'running')) }
  const startVoice = vi.fn(async () => ({
    client: { state: 'ready', send: () => true, sendMic: () => true },
    audio: { ctx: ctx as unknown as AudioContext },
    stop: () => undefined,
  }))
  const deps: PttDeps = { startVoice, startMic: async () => ({ stop: async () => undefined }) as never }
  return { ctx, startVoice, deps }
}

let restore: (() => void) | undefined
let uninstall: (() => void) | undefined
afterEach(() => {
  uninstall?.()
  restore?.()
  useStore.setState({ data: null })
})

const settle = () => new Promise((r) => setTimeout(r, 0))

describe('her voice out on the first gesture', () => {
  it('voice on: a click opens the voice connection and resumes the audio; later clicks do not open another', async () => {
    const f = fakeVoice()
    restore = setPushToTalkDeps(f.deps)
    useStore.setState({ data: withVoice(true) })
    const t = fakeTarget()
    uninstall = installVoiceOutputOnGesture(t as never)
    t.fire('pointerdown')
    await settle()
    expect(f.startVoice).toHaveBeenCalledTimes(1)
    expect(f.ctx.resume).toHaveBeenCalledTimes(1)
    expect(f.ctx.state).toBe('running')
    t.fire('keydown')
    await settle()
    expect(f.startVoice).toHaveBeenCalledTimes(1)
  })
  it('voice off: gestures do nothing', async () => {
    const f = fakeVoice()
    restore = setPushToTalkDeps(f.deps)
    useStore.setState({ data: withVoice(false) })
    const t = fakeTarget()
    uninstall = installVoiceOutputOnGesture(t as never)
    t.fire('pointerdown')
    t.fire('keydown')
    await settle()
    expect(f.startVoice).not.toHaveBeenCalled()
  })
  it('removes its listeners', () => {
    const t = fakeTarget()
    const off = installVoiceOutputOnGesture(t as never)
    expect(t.count()).toBe(2)
    off()
    expect(t.count()).toBe(0)
  })
})
