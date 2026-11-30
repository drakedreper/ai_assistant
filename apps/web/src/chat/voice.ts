import { useEffect } from 'react'
import { VOICE_MIC_FORMAT, type VoiceDownlink, type VoiceState } from '@ai-assistant/shared'
import { nextVoiceLive } from '../state/handlers/voice'
import { useStore, type AppState } from '../state/store'
import type { MicCapture } from '../voice/mic'
import { sendMessage } from './send'

/**
 * Push-to-talk, shared by the composer, the Mini dock and the Room's presence bar.
 *
 * LIVE (voice switched on in Settings, so the snapshot reports `voice.enabled`): HOLD the mic button, or hold Space while no
 * text field has the focus. On press the browser voice stack starts once (startBrowserVoice: /ws/voice, ticket, the web
 * stage; the press is the user gesture the AudioContext needs), a listening window opens (`listen.start`, mode 'push'),
 * the mic opens and its 16 kHz chunks stream up. On release the mic closes first, its last chunk goes up, then
 * `listen.stop`: the daemon transcribes and her answer arrives as an ordinary chat reply. The mic is open ONLY while held.
 * Hands-free listening is never started here (it stays off).
 *
 * DEMO (voice off, or the mockup): a press toggles the old canned-question demo, exactly as before.
 *
 * Visible states: `micOn` while held (Listening), then the daemon's own state in `voiceLive` (Transcribing), and a short
 * error line when something failed (mic refused, STT off or down, nothing heard). No audio or transcript is kept here.
 */

/** The canned transcript the voice demo "hears". */
export const VOICE_TRANSCRIPT = 'What do I need to look at first?'
export const VOICE_LISTEN_MS = 2400
/** How long an error line stays up. */
export const VOICE_ERROR_MS = 6000

// ---------------------------------------------------------------- the seams (tests replace them)

/** The slice of BrowserVoice push-to-talk uses. */
export interface PttVoice {
  readonly client: { readonly state: string; send(msg: { type: 'listen.start'; mode: 'push'; sampleRate: 16_000 } | { type: 'listen.stop' } | { type: 'cancel' }): boolean; sendMic(pcm: Uint8Array): boolean }
  readonly audio: { readonly ctx: AudioContext }
  stop(): void
}

export interface PttDeps {
  startVoice(o: { onDownlink: (m: VoiceDownlink) => void; onClosed: () => void }): Promise<PttVoice>
  startMic(ctx: AudioContext, onChunk: (pcm: Uint8Array) => void): Promise<MicCapture>
}

// Loaded on the first live press only: the voice stack (three.js-free, but audio and worklets) stays out of the start-up path.
const realDeps: PttDeps = {
  async startVoice({ onDownlink, onClosed }) {
    const { startBrowserVoice } = await import('../voice/browserVoice')
    return startBrowserVoice({ onDownlink, onClientState: (s) => s === 'closed' && onClosed() })
  },
  async startMic(ctx, onChunk) {
    const { startMic } = await import('../voice/mic')
    return startMic(ctx, onChunk)
  },
}
let deps: PttDeps = realDeps

/** Tests: replace the voice stack and the mic. Returns a function that restores the real ones and resets everything. */
export function setPushToTalkDeps(d: PttDeps): () => void {
  deps = d
  return () => {
    resetPushToTalk()
    deps = realDeps
  }
}

// ---------------------------------------------------------------- state

/**
 * Push-to-talk talks to the daemon only while voice is switched on there: the Settings switch (it follows every change
 * through settings.update), else the snapshot's voice status.
 */
export const liveVoiceOn = (s: Pick<AppState, 'data'>): boolean => (s.data?.settings.voice?.enabled ?? s.data?.voice?.enabled) === true

let demoTimer: ReturnType<typeof setTimeout> | undefined
let voice: Promise<PttVoice> | undefined
let current: PttVoice | undefined
let mic: MicCapture | undefined
let held = false
let press = 0
let errorTimer: ReturnType<typeof setTimeout> | undefined
let offWatch: (() => void) | undefined

function setLive(state: VoiceState, detail?: string): void {
  clearTimeout(errorTimer)
  useStore.setState({ voiceLive: detail ? { state, detail } : { state } })
  if (state === 'error') {
    errorTimer = setTimeout(() => {
      if (useStore.getState().voiceLive?.state === 'error') useStore.setState({ voiceLive: { state: 'idle' } })
    }, VOICE_ERROR_MS)
  }
}

function onDownlink(m: VoiceDownlink): void {
  if (m.type === 'state') {
    const next = nextVoiceLive(useStore.getState().voiceLive, m.state)
    if (next) setLive(next.state)
  } else if (m.type === 'error') {
    setLive('error', m.message)
  }
}

function dropVoice(): void {
  const v = current
  current = undefined
  voice = undefined
  offWatch?.()
  offWatch = undefined
  if (held) {
    held = false
    useStore.getState().setMic(false)
  }
  const m = mic
  mic = undefined
  void m?.stop()
  try {
    v?.stop()
  } catch {
    /* already gone */
  }
}

async function ensureVoice(): Promise<PttVoice> {
  if (current && current.client.state === 'ready') return current
  if (current) dropVoice() // a socket that closed: start over
  if (!voice) {
    const p = deps.startVoice({ onDownlink, onClosed: () => current && dropVoice() })
    voice = p
    p.then(
      (v) => {
        if (voice !== p) return
        current = v
        // voice switched off in Settings (or signed out): the socket and the audio go with it
        offWatch ??= useStore.subscribe((s) => {
          if (!liveVoiceOn(s) && current) dropVoice()
        })
      },
      () => {
        if (voice === p) voice = undefined
      },
    )
  }
  return voice
}

function describe(err: unknown): string {
  const name = err instanceof Error ? err.name : ''
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'The microphone is blocked. Allow it for this page and try again.'
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No microphone was found.'
  return 'Voice could not start. Is the daemon running with voice on?'
}

// ---------------------------------------------------------------- press and release

/** Push-to-talk pressed (pointer down on the mic, or Space down). In the demo it toggles the canned question. */
export async function pressTalk(): Promise<void> {
  const s = useStore.getState()
  if (!liveVoiceOn(s)) {
    toggleVoice()
    return
  }
  if (held) return
  held = true
  const mine = ++press
  if (s.asleep) s.setAsleep(false)
  s.setMic(true)
  setLive('listening')
  const stillMine = (): boolean => held && mine === press
  let v: PttVoice
  try {
    v = await ensureVoice()
  } catch (err) {
    if (mine === press) {
      held = false
      useStore.getState().setMic(false)
      setLive('error', describe(err))
    }
    return
  }
  // released before the socket was ready: nothing was sent, nothing is heard
  if (!stillMine()) return
  if (!v.client.send({ type: 'listen.start', mode: 'push', sampleRate: VOICE_MIC_FORMAT.sampleRate })) {
    held = false
    useStore.getState().setMic(false)
    setLive('error', 'Voice is not connected. Try again.')
    return
  }
  let m: MicCapture
  try {
    m = await deps.startMic(v.audio.ctx, (pcm) => void v.client.sendMic(pcm))
  } catch (err) {
    v.client.send({ type: 'cancel' })
    if (mine === press) {
      held = false
      useStore.getState().setMic(false)
      setLive('error', describe(err))
    }
    return
  }
  if (!stillMine()) {
    // released while the mic was opening: close it, send what it heard, close the window
    await m.stop()
    v.client.send({ type: 'listen.stop' })
    return
  }
  mic = m
}

/** Push-to-talk released. Live: the mic closes, its last chunk goes up, then the window closes. */
export async function releaseTalk(): Promise<void> {
  if (!held) return
  held = false
  useStore.getState().setMic(false)
  const m = mic
  mic = undefined
  if (!m) return // still starting: pressTalk sees the release and finishes on its own
  await m.stop()
  current?.client.send({ type: 'listen.stop' })
}

/** Everything back to rest (tests, sign-out). */
export function resetPushToTalk(): void {
  clearTimeout(demoTimer)
  demoTimer = undefined
  clearTimeout(errorTimer)
  dropVoice()
  held = false
  press++
}

// ---------------------------------------------------------------- the demo (voice off)

/** Stop listening without sending (second press on the mic). */
export function cancelVoice(): void {
  clearTimeout(demoTimer)
  demoTimer = undefined
  if (useStore.getState().micOn) useStore.getState().setMic(false)
}

/**
 * The push-to-talk demo while voice is off: turn the mic on, "listen" for about 2.4 s, then send the canned transcript as a
 * voice message and turn the mic off.
 */
export function toggleVoice(): void {
  const s = useStore.getState()
  if (s.micOn) {
    cancelVoice()
    return
  }
  if (s.asleep) s.setAsleep(false)
  s.setMic(true)
  demoTimer = setTimeout(() => {
    demoTimer = undefined
    useStore.getState().setMic(false)
    void sendMessage(VOICE_TRANSCRIPT, 'voice')
  }, VOICE_LISTEN_MS)
}

// ---------------------------------------------------------------- the hold key

/** Space is push-to-talk only when the user is not typing. */
export function isTypingTarget(t: EventTarget | null): boolean {
  const el = t as { tagName?: string; isContentEditable?: boolean } | null
  if (!el || typeof el !== 'object') return false
  if (el.isContentEditable) return true
  const tag = (el.tagName ?? '').toUpperCase()
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

/**
 * Space must keep activating what has focus (a switch, a tab, a link, a button): the shortcut leaves those alone. The mic
 * button itself is the exception (Space holds it, as the shortcut does), marked by data-ptt.
 */
export function isActivatable(t: EventTarget | null): boolean {
  const el = t as { tagName?: string; getAttribute?: (n: string) => string | null } | null
  if (!el || typeof el !== 'object') return false
  const tag = (el.tagName ?? '').toUpperCase()
  const role = el.getAttribute?.('role') ?? ''
  if (!['BUTTON', 'A', 'SUMMARY'].includes(tag) && !/^(tab|switch|checkbox|radio|button|link|menuitem|option)$/.test(role)) return false
  return el.getAttribute?.('data-ptt') !== 'true'
}

interface KeyLike {
  code: string
  repeat?: boolean
  target: EventTarget | null
  preventDefault(): void
}
interface KeyTarget {
  addEventListener(type: string, fn: (e: never) => void): void
  removeEventListener(type: string, fn: (e: never) => void): void
}

let keyUsers = 0
let keyHeld = false
let uninstallKeys: (() => void) | undefined

/**
 * Hold Space (outside a text field) to talk, while voice is on. Reference counted: every mic button asks for it, the first
 * installs the listeners and the last removes them. A lost key-up (the window loses focus) releases.
 */
export function installPushToTalkKey(target: KeyTarget = window as unknown as KeyTarget): () => void {
  keyUsers++
  if (keyUsers === 1) {
    const down = (e: KeyLike): void => {
      if (e.code !== 'Space' || isTypingTarget(e.target) || isActivatable(e.target) || !liveVoiceOn(useStore.getState())) return
      e.preventDefault()
      if (e.repeat || keyHeld) return
      keyHeld = true
      void pressTalk()
    }
    const up = (e: KeyLike): void => {
      if (e.code !== 'Space' || !keyHeld) return
      e.preventDefault()
      keyHeld = false
      void releaseTalk()
    }
    const blur = (): void => {
      if (!keyHeld) return
      keyHeld = false
      void releaseTalk()
    }
    target.addEventListener('keydown', down as (e: never) => void)
    target.addEventListener('keyup', up as (e: never) => void)
    target.addEventListener('blur', blur as (e: never) => void)
    uninstallKeys = () => {
      target.removeEventListener('keydown', down as (e: never) => void)
      target.removeEventListener('keyup', up as (e: never) => void)
      target.removeEventListener('blur', blur as (e: never) => void)
      keyHeld = false
    }
  }
  let done = false
  return () => {
    if (done) return
    done = true
    keyUsers--
    if (keyUsers === 0) {
      uninstallKeys?.()
      uninstallKeys = undefined
    }
  }
}

export function usePushToTalkKey(): void {
  useEffect(() => installPushToTalkKey(), [])
}

/**
 * Her voice out, without pressing Talk: while voice is on, the first click or key press on the page opens the voice
 * connection and starts the audio (browsers only allow sound after a gesture). Before this, the connection opened on the
 * first Talk press only, so replies to typed messages were spoken to nobody. Later gestures reconnect a dropped socket.
 */
export async function connectVoiceOutput(): Promise<boolean> {
  if (!liveVoiceOn(useStore.getState())) return false
  try {
    const v = await ensureVoice()
    if (v.audio.ctx.state === 'suspended') await v.audio.ctx.resume()
    return true
  } catch {
    return false // the Talk button shows the reason when pressed
  }
}

export function installVoiceOutputOnGesture(target: Pick<Window, 'addEventListener' | 'removeEventListener'> = window): () => void {
  const onGesture = (): void => {
    const s = useStore.getState()
    if (!liveVoiceOn(s)) return
    if (current && current.client.state === 'ready' && current.audio.ctx.state === 'running') return
    void connectVoiceOutput()
  }
  target.addEventListener('pointerdown', onGesture, true)
  target.addEventListener('keydown', onGesture, true)
  return () => {
    target.removeEventListener('pointerdown', onGesture, true)
    target.removeEventListener('keydown', onGesture, true)
  }
}

export function useVoiceOutputOnGesture(): void {
  useEffect(() => installVoiceOutputOnGesture(), [])
}

/** What the mic controls show: held, transcribing, or the last error line. */
export type TalkPhase = { kind: 'idle' } | { kind: 'listening' } | { kind: 'transcribing' } | { kind: 'error'; detail: string }

export function talkPhase(s: Pick<AppState, 'micOn' | 'voiceLive'>): TalkPhase {
  if (s.micOn) return { kind: 'listening' }
  if (s.voiceLive?.state === 'transcribing') return { kind: 'transcribing' }
  if (s.voiceLive?.state === 'error') return { kind: 'error', detail: s.voiceLive.detail ?? 'Voice had a problem.' }
  return { kind: 'idle' }
}

interface PointerLike {
  button: number
  pointerId: number
  currentTarget: { setPointerCapture?(id: number): void }
  preventDefault(): void
}

/**
 * The mic button's handlers. Live: press on pointer down, release on pointer up, cancel or a lost capture (the pointer is
 * captured, so sliding off the button does not drop the window; a long press does not open the context menu). Demo: click.
 */
export function pushToTalkHandlers(live: boolean): Record<string, (e: never) => void> {
  if (!live) return { onClick: () => toggleVoice() }
  const release = (): void => void releaseTalk()
  return {
    onPointerDown: ((e: PointerLike) => {
      if (e.button !== 0) return
      e.preventDefault()
      try {
        e.currentTarget.setPointerCapture?.(e.pointerId)
      } catch {
        /* not capturable: up still arrives on the button */
      }
      void pressTalk()
    }) as (e: never) => void,
    onPointerUp: release,
    onPointerCancel: release,
    onLostPointerCapture: release,
    // Keyboard: Space is handled by the window listener (installPushToTalkKey); Enter on the focused button holds too, so
    // the button works with either key and does nothing silently (WCAG 2.1.1).
    onKeyDown: ((e: { key: string; repeat?: boolean; preventDefault(): void }) => {
      if (e.key !== 'Enter') return
      e.preventDefault()
      if (!e.repeat) void pressTalk()
    }) as (e: never) => void,
    onKeyUp: ((e: { key: string; preventDefault(): void }) => {
      if (e.key !== 'Enter') return
      e.preventDefault()
      release()
    }) as (e: never) => void,
    onBlur: release,
    onContextMenu: ((e: PointerLike) => e.preventDefault()) as (e: never) => void,
  }
}
