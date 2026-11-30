import { buildSnapshot } from '@ai-assistant/shared/fixtures'
import type { VoiceDownlink } from '@ai-assistant/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useStore } from '../state/store'
import { voiceHandlers } from '../state/handlers/voice'
import type { MicCapture } from '../voice/mic'
import { installPushToTalkKey, isTypingTarget, liveVoiceOn, pressTalk, pushToTalkHandlers, releaseTalk, setPushToTalkDeps, talkPhase, type PttDeps, type PttVoice } from './voice'

/**
 * Push-to-talk through the real store with a fake voice stack and mic: the order on the socket (listen.start, mic chunks,
 * listen.stop), the mic open only while held, the fast tap, the visible states, and the demo while voice is off.
 */

const ts = new Date('2026-11-29T10:00:00.000Z')
const initial = useStore.getState()

interface Rig {
  sent: Array<string>
  micOpen: () => boolean
  micStarts: () => number
  downlink: (m: VoiceDownlink) => void
  close: () => void
  stops: () => number
  chunk: (n: number) => void
  gate: { voice?: Promise<void>; mic?: Promise<void> }
  fail: { voice?: Error; mic?: Error }
}

let restore: (() => void) | undefined

function rig(): Rig {
  const sent: string[] = []
  let open = false
  let starts = 0
  let stops = 0
  let state = 'ready'
  let onChunk: ((pcm: Uint8Array) => void) | undefined
  let onDown: ((m: VoiceDownlink) => void) | undefined
  let onClosed: (() => void) | undefined
  const r: Rig = {
    sent,
    micOpen: () => open,
    micStarts: () => starts,
    downlink: (m) => onDown?.(m),
    close: () => {
      state = 'closed'
      onClosed?.()
    },
    stops: () => stops,
    chunk: (n) => onChunk?.(new Uint8Array(n)),
    gate: {},
    fail: {},
  }
  const deps: PttDeps = {
    async startVoice(o) {
      state = 'ready'
      onDown = o.onDownlink
      onClosed = o.onClosed
      if (r.gate.voice) await r.gate.voice
      if (r.fail.voice) throw r.fail.voice
      const v: PttVoice = {
        client: {
          get state() {
            return state
          },
          send: (m) => (sent.push(m.type), state === 'ready'),
          sendMic: (pcm) => (sent.push(`pcm:${pcm.byteLength}`), true),
        },
        audio: { ctx: {} as AudioContext },
        stop: () => void stops++,
      }
      return v
    },
    async startMic(_ctx, cb): Promise<MicCapture> {
      starts++
      if (r.gate.mic) await r.gate.mic
      if (r.fail.mic) throw r.fail.mic
      open = true
      onChunk = cb
      return {
        async stop() {
          // the last partial chunk goes up before the mic reports it is closed
          cb(new Uint8Array(100))
          open = false
          onChunk = undefined
        },
      }
    },
  }
  restore = setPushToTalkDeps(deps)
  return r
}

const voiceOn = (on: boolean): void => {
  const d = buildSnapshot(ts)
  useStore.setState({ data: { ...d, settings: { ...d.settings, voice: { enabled: on, tts: 'zonos', stt: 'whisper' } } } })
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

beforeEach(() => {
  useStore.setState({ ...initial, data: buildSnapshot(ts), ready: true }, true)
})
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c() // uninstallers are idempotent
  restore?.()
  restore = undefined
  vi.useRealTimers()
})

describe('push-to-talk with voice on', () => {
  it('press opens the window then the mic; release closes the mic, sends its last chunk, then listen.stop', async () => {
    voiceOn(true)
    const r = rig()
    await pressTalk()
    expect(useStore.getState().micOn).toBe(true)
    expect(r.micOpen()).toBe(true)
    r.chunk(3200)
    r.chunk(3200)
    await releaseTalk()
    expect(r.micOpen()).toBe(false)
    expect(useStore.getState().micOn).toBe(false)
    expect(r.sent).toEqual(['listen.start', 'pcm:3200', 'pcm:3200', 'pcm:100', 'listen.stop'])
  })

  it('a second press reuses the same socket; hands-free is never asked for', async () => {
    voiceOn(true)
    const r = rig()
    await pressTalk()
    await releaseTalk()
    await pressTalk()
    await releaseTalk()
    expect(r.sent.filter((s) => s === 'listen.start')).toHaveLength(2)
    expect(r.stops()).toBe(0)
    expect(r.sent.join(',')).not.toContain('handsFree')
  })

  it('released before the socket was ready: nothing is sent and the mic never opens', async () => {
    voiceOn(true)
    const r = rig()
    let open: () => void = () => undefined
    r.gate.voice = new Promise((res) => (open = res))
    const p = pressTalk()
    await flush()
    await releaseTalk()
    open()
    await p
    expect(r.sent).toEqual([])
    expect(r.micStarts()).toBe(0)
    expect(r.micOpen()).toBe(false)
  })

  it('released while the mic was opening: the mic is closed again and the window is closed', async () => {
    voiceOn(true)
    const r = rig()
    let open: () => void = () => undefined
    r.gate.mic = new Promise((res) => (open = res))
    const p = pressTalk()
    await flush()
    await releaseTalk()
    open()
    await p
    expect(r.micOpen()).toBe(false)
    expect(r.sent).toEqual(['listen.start', 'pcm:100', 'listen.stop'])
  })

  it('a blocked mic cancels the window and shows a plain error line', async () => {
    voiceOn(true)
    const r = rig()
    r.fail.mic = Object.assign(new Error('denied'), { name: 'NotAllowedError' })
    await pressTalk()
    expect(r.sent).toEqual(['listen.start', 'cancel'])
    expect(useStore.getState().micOn).toBe(false)
    expect(talkPhase(useStore.getState())).toEqual({ kind: 'error', detail: 'The microphone is blocked. Allow it for this page and try again.' })
  })

  it('shows the daemon states (listening, transcribing) and keeps an error line over the idle that follows, then clears it', async () => {
    vi.useFakeTimers()
    voiceOn(true)
    const r = rig()
    await pressTalk()
    await releaseTalk()
    r.downlink({ type: 'state', state: 'transcribing' })
    expect(talkPhase(useStore.getState())).toEqual({ kind: 'transcribing' })
    r.downlink({ type: 'error', code: 'stt_empty', message: 'I did not catch anything. Hold the key while you speak.' })
    r.downlink({ type: 'state', state: 'idle' })
    expect(talkPhase(useStore.getState()).kind).toBe('error')
    vi.advanceTimersByTime(6500)
    expect(talkPhase(useStore.getState())).toEqual({ kind: 'idle' })
  })

  it('a closed socket is dropped and the next press connects again', async () => {
    voiceOn(true)
    const r = rig()
    await pressTalk()
    await releaseTalk()
    r.close()
    expect(r.stops()).toBe(1)
    await pressTalk()
    expect(r.micOpen()).toBe(true)
    await releaseTalk()
  })

  it('switching voice off in Settings stops the voice stack', async () => {
    voiceOn(true)
    const r = rig()
    await pressTalk()
    await releaseTalk()
    await flush()
    voiceOn(false)
    expect(r.stops()).toBe(1)
  })
})

describe('push-to-talk with voice off (the demo)', () => {
  it('a press is the old canned-question toggle: no socket, no mic', async () => {
    voiceOn(false)
    const r = rig()
    await pressTalk()
    expect(useStore.getState().micOn).toBe(true)
    await pressTalk() // second press cancels
    expect(useStore.getState().micOn).toBe(false)
    expect(r.sent).toEqual([])
    expect(r.micStarts()).toBe(0)
  })

  it('the mic button is a click in the demo and a hold while live', () => {
    expect(Object.keys(pushToTalkHandlers(false))).toEqual(['onClick'])
    expect(Object.keys(pushToTalkHandlers(true)).sort()).toEqual(['onBlur', 'onContextMenu', 'onKeyDown', 'onKeyUp', 'onLostPointerCapture', 'onPointerCancel', 'onPointerDown', 'onPointerUp'])
  })

  // WCAG 2.1.1: with voice live the focused mic button had no keyboard handler for Enter (Space worked only through the
  // window listener), so Enter did nothing.
  it('live: Enter on the focused button holds and releases, other keys do nothing', async () => {
    voiceOn(true)
    const r = rig()
    const h = pushToTalkHandlers(true) as Record<string, (e: unknown) => void>
    const key = (k: string, repeat = false) => ({ key: k, repeat, preventDefault: () => undefined })
    h.onKeyDown!(key('a'))
    await Promise.resolve()
    expect(useStore.getState().micOn).toBe(false)
    h.onKeyDown!(key('Enter'))
    await vi.waitFor(() => expect(useStore.getState().micOn).toBe(true))
    await flush()
    expect(r.micOpen()).toBe(true)
    h.onKeyDown!(key('Enter', true)) // key repeat is not a second press
    h.onKeyUp!(key('Enter'))
    await vi.waitFor(() => expect(useStore.getState().micOn).toBe(false))
    await vi.waitFor(() => expect(r.sent).toContain('listen.stop'))
    expect(r.sent.filter((x) => x === 'listen.start')).toHaveLength(1)
  })

  it('liveVoiceOn follows the Settings switch first, then the snapshot status', () => {
    const d = buildSnapshot(ts)
    expect(liveVoiceOn({ data: null })).toBe(false)
    expect(liveVoiceOn({ data: d })).toBe(false)
    const { voice: _settingsVoice, ...noVoice } = d.settings
    expect(liveVoiceOn({ data: { ...d, settings: noVoice, voice: { enabled: true, state: 'idle', tts: { provider: 'zonos', state: 'ok' }, stt: { provider: 'whisper', state: 'ok' } } } })).toBe(true)
    expect(liveVoiceOn({ data: { ...d, settings: { ...d.settings, voice: { enabled: false, tts: 'zonos', stt: 'whisper' } }, voice: { enabled: true, state: 'idle', tts: { provider: 'zonos', state: 'ok' }, stt: { provider: 'whisper', state: 'ok' } } } })).toBe(false)
  })
})

describe('the hold key (Space)', () => {
  function keys() {
    const listeners: Record<string, Array<(e: unknown) => void>> = {}
    const target = {
      addEventListener: (t: string, fn: (e: never) => void) => void (listeners[t] ??= []).push(fn as (e: unknown) => void),
      removeEventListener: (t: string, fn: (e: never) => void) => void (listeners[t] = (listeners[t] ?? []).filter((f) => f !== (fn as unknown))),
    }
    const fire = (type: string, e: Record<string, unknown> = {}): { prevented: boolean } => {
      const ev = { code: 'Space', repeat: false, target: { tagName: 'DIV' }, prevented: false, preventDefault() {
        ev.prevented = true
      }, ...e }
      for (const fn of listeners[type] ?? []) fn(ev)
      return ev
    }
    return { target, fire, count: (t: string) => (listeners[t] ?? []).length }
  }

  it('hold Space to talk, release to send; key repeat does not press again', async () => {
    voiceOn(true)
    const r = rig()
    const k = keys()
    const off = installPushToTalkKey(k.target)
    cleanups.push(off)
    expect(k.fire('keydown').prevented).toBe(true)
    k.fire('keydown', { repeat: true })
    await flush()
    expect(r.micOpen()).toBe(true)
    k.fire('keyup')
    await flush()
    expect(r.sent).toEqual(['listen.start', 'pcm:100', 'listen.stop'])
    off()
    expect(k.count('keydown')).toBe(0)
  })

  it('Space in a text field types a space; with voice off Space does nothing', async () => {
    const k = keys()
    const off = installPushToTalkKey(k.target)
    cleanups.push(off)
    voiceOn(true)
    const r = rig()
    expect(k.fire('keydown', { target: { tagName: 'TEXTAREA' } }).prevented).toBe(false)
    voiceOn(false)
    expect(k.fire('keydown').prevented).toBe(false)
    await flush()
    expect(r.sent).toEqual([])
    expect(useStore.getState().micOn).toBe(false)
    off()
  })

  it('a lost key-up (window blur) releases', async () => {
    voiceOn(true)
    const r = rig()
    const k = keys()
    const off = installPushToTalkKey(k.target)
    cleanups.push(off)
    k.fire('keydown')
    await flush()
    k.fire('blur')
    await flush()
    expect(r.micOpen()).toBe(false)
    expect(r.sent.at(-1)).toBe('listen.stop')
    off()
  })

  it('is installed once however many buttons ask for it', () => {
    const k = keys()
    const a = installPushToTalkKey(k.target)
    const b = installPushToTalkKey(k.target)
    cleanups.push(a, b)
    expect(k.count('keydown')).toBe(1)
    a()
    a()
    expect(k.count('keydown')).toBe(1)
    b()
    expect(k.count('keydown')).toBe(0)
  })

  it('knows what typing looks like', () => {
    expect(isTypingTarget({ tagName: 'input' } as unknown as EventTarget)).toBe(true)
    expect(isTypingTarget({ tagName: 'DIV', isContentEditable: true } as unknown as EventTarget)).toBe(true)
    expect(isTypingTarget({ tagName: 'BUTTON' } as unknown as EventTarget)).toBe(false)
    expect(isTypingTarget(null)).toBe(false)
  })
})

describe('the voice.state event (every open window)', () => {
  const ev = (state: 'idle' | 'listening' | 'transcribing') => ({ type: 'voice.state' as const, seq: 1, ts: ts.toISOString(), state })
  const store = { get: () => useStore.getState(), set: () => undefined }

  it('shows transcribing, keeps an error over idle, and changes nothing for an idle with nothing reported', () => {
    const h = voiceHandlers['voice.state']
    expect(h({ ...useStore.getState(), voiceLive: null }, ev('idle'), store)).toBeUndefined()
    expect(h({ ...useStore.getState(), voiceLive: null }, ev('transcribing'), store)).toEqual({ voiceLive: { state: 'transcribing' } })
    expect(h({ ...useStore.getState(), voiceLive: { state: 'error', detail: 'x' } }, ev('idle'), store)).toBeUndefined()
    expect(h({ ...useStore.getState(), voiceLive: { state: 'transcribing' } }, ev('idle'), store)).toEqual({ voiceLive: { state: 'idle' } })
  })
})

describe('Space on a focused control', () => {
  it('is left to the control (a switch, tab, link or button), but still holds the mic button', async () => {
    const mk = () => {
      const listeners: Array<(e: unknown) => void> = []
      const target = {
        addEventListener: (t: string, fn: (e: never) => void) => void (t === 'keydown' && listeners.push(fn as (e: unknown) => void)),
        removeEventListener: () => undefined,
      }
      const down = (el: unknown): boolean => {
        const ev = { code: 'Space', repeat: false, target: el, prevented: false, preventDefault() { ev.prevented = true } }
        for (const fn of listeners) fn(ev)
        return ev.prevented
      }
      return { target, down }
    }
    const k = mk()
    const off = installPushToTalkKey(k.target)
    voiceOn(true)
    rig()
    const sw = { tagName: 'BUTTON', getAttribute: (n: string) => (n === 'role' ? 'switch' : null) }
    expect(k.down(sw)).toBe(false)
    expect(k.down({ tagName: 'A', getAttribute: () => null })).toBe(false)
    expect(k.down({ tagName: 'BUTTON', getAttribute: (n: string) => (n === 'data-ptt' ? 'true' : null) })).toBe(true)
    await flush()
    off()
  })
})
