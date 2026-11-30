import type { WebSocket } from 'ws'
import { VOICE_MAX_FRAME_BYTES, VOICE_MAX_LISTEN_SEC, VOICE_MIC_FORMAT, VoiceUplink, type VoiceDownlink, type VoiceState } from '@ai-assistant/shared'
import type { StageTransport, Unsubscribe } from '@ai-assistant/stage-core'
import type { FeatureSocketInfo } from '../features'
import type { Logger } from '../log'
import { wsTransport, type WsTransport } from '../stage/transport'
import type { TicketStore } from '../terminal/tickets'

/**
 * One browser on /ws/voice, after the door (src/featureSockets.ts) checked the path, the loopback peer, Host, Origin and
 * the session cookie. From here:
 *
 *   1. AUTH: the first frame must be a TEXT frame {type:'auth', ticket} within `authTimeoutMs`. The ticket is single use,
 *      short lived and bound to the session that asked for it (POST /api/voice/ticket). Anything else first (a binary
 *      frame, another message, a wrong, reused, expired or foreign ticket) closes the socket (4401 / 4403 / 4408).
 *   2. Then the socket carries two things, told apart by the message type:
 *        - VoiceUplink control frames (listen.start, listen.stop, cancel) and mic PCM as binary frames;
 *        - a mira-stage/1 session with engine 'web' (hello, speak.started/ended up; perform.speak and audio frames down),
 *          handed to the stage hub's voice slot: the browser is a stage over a different door.
 *   3. Mic audio is accepted ONLY inside a listening window (listen.start .. listen.stop), at most VOICE_MAX_LISTEN_SEC,
 *      each frame at most VOICE_MAX_FRAME_BYTES (bigger closes 1009) and a whole number of 16-bit samples. A frame outside
 *      the window is dropped and counted; too many of them close the socket. `cancel` drops the window's audio unheard and
 *      stops her reply (barge-in). The audio lives in memory only for the window, never in a log, the database or the audit.
 *   4. Limits: text messages are rate limited, a ping every `heartbeatMs` drops a dead peer, a client whose unsent buffer
 *      passes `maxBufferedBytes` is dropped (slow consumer).
 */

export const VOICE_CLOSE = { authTimeout: 4408, authFailed: 4403, unauthenticated: 4401, busy: 4409, policy: 1008, tooBig: 1009, off: 4404 } as const

const UPLINK_TYPES = new Set(['auth', 'listen.start', 'listen.stop', 'cancel'])
const MAX_LISTEN_BYTES = VOICE_MAX_LISTEN_SEC * VOICE_MIC_FORMAT.sampleRate * 2
/** Mic frames outside a listening window tolerated (a frame in flight when the window closes) before the socket is closed. */
const MAX_STRAY_FRAMES = 64

/** What the session hands on when a listening window closes with audio in it. */
export interface Utterance {
  pcm: Uint8Array
  mode: 'push' | 'handsFree'
  /** Aborted by cancel, a new window, a disconnect or shutdown. */
  signal: AbortSignal
}

export interface VoiceSessionDeps {
  tickets: TicketStore
  log: Logger
  /**
   * The ticket was good: claim the voice for this socket and hand its stage half to the hub's voice slot. A refusal
   * (another window holds the voice) closes the socket; `stage: false` means no slot right now (no hub, the stage is off):
   * the mic half still works and stage frames are dropped.
   */
  attachStage(transport: StageTransport & { terminate?(): void }): { ok: true; stage: boolean } | { ok: false; code: string; message: string }
  /** Barge-in: stop her reply now. */
  bargeIn(): void
  /** A window closed with audio: speech-to-text and the lane (the STT builder fills this in). Undefined: dropped unheard. */
  onUtterance?: (u: Utterance) => Promise<void>
  /** Voice state changes (for the dashboards). */
  onState?: (state: VoiceState) => void
  authTimeoutMs?: number
  /** How long a listening window may stay open (tests shorten it). Never more than VOICE_MAX_LISTEN_SEC. */
  maxListenMs?: number
  heartbeatMs?: number
  maxBufferedBytes?: number
  /** Text messages per second allowed from the browser (burst = this number). Default 120. */
  textPerSec?: number
}

export interface VoiceSessionStats {
  micFrames: number
  micBytes: number
  strayFrames: number
  utterances: number
  dropped: number
}

export interface VoiceSession {
  readonly stats: VoiceSessionStats
  state(): VoiceState
  close(code: number, reason: string): void
}

/**
 * What the browser is told when an utterance fails: a fixed code and line per error kind (SttError.kind from ./stt, read by
 * shape so this file stays free of the provider). Never the error's own message, which could carry server details.
 */
export function utteranceError(err: unknown): { code: string; message: string } {
  const kind = err && typeof err === 'object' && typeof (err as { kind?: unknown }).kind === 'string' ? (err as { kind: string }).kind : undefined
  switch (kind) {
    case 'empty':
      return { code: 'stt_empty', message: 'I did not catch anything. Hold the key while you speak.' }
    case 'off':
      return { code: 'stt_unavailable', message: 'Speech-to-text is switched off or not set up.' }
    case 'unreachable':
      return { code: 'stt_unavailable', message: 'The speech-to-text server is not running.' }
    case 'timeout':
      return { code: 'stt_timeout', message: 'Speech-to-text took too long. Try again.' }
    case 'lane':
      return { code: 'chat_unavailable', message: 'I heard you, but the chat could not take the message.' }
    default:
      return { code: 'stt_failed', message: 'I could not make out what was said.' }
  }
}

function send(ws: WebSocket, msg: VoiceDownlink): void {
  if (ws.readyState !== 1) return
  try {
    ws.send(JSON.stringify(msg))
  } catch {
    /* closing */
  }
}

/** A StageTransport that sees only the stage half of the socket: uplink control frames and mic audio are taken out. */
interface SplitTransport extends StageTransport {
  terminate(): void
  dispatchText(data: string): void
}

function splitTransport(base: WsTransport): SplitTransport {
  const text = new Set<(d: string) => void>()
  return {
    sendText: (d) => base.sendText(d),
    sendBinary: (d) => base.sendBinary(d),
    onText(h): Unsubscribe {
      text.add(h)
      return () => text.delete(h)
    },
    // Binary frames from the browser are mic audio, never stage frames: the stage session never sees them.
    onBinary: (): Unsubscribe => () => undefined,
    onClose: (h) => base.onClose?.(h) ?? (() => undefined),
    close: (code, reason) => base.close(code, reason),
    terminate: () => base.terminate(),
    bufferedAmount: () => base.bufferedAmount?.() ?? 0,
    dispatchText(d) {
      for (const h of [...text]) h(d)
    },
  }
}

export function startVoiceSession(ws: WebSocket, info: FeatureSocketInfo, deps: VoiceSessionDeps): VoiceSession {
  const stats: VoiceSessionStats = { micFrames: 0, micBytes: 0, strayFrames: 0, utterances: 0, dropped: 0 }
  const base = wsTransport(ws)
  let authed = false
  let closed = false
  let state: VoiceState = 'idle'
  let stage: SplitTransport | undefined
  let window: { mode: 'push' | 'handsFree'; chunks: Uint8Array[]; bytes: number } | undefined
  let inflight: AbortController | undefined
  let alive = true
  let windowTimer: ReturnType<typeof setTimeout> | undefined

  const setState = (s: VoiceState): void => {
    if (s === state) return
    state = s
    send(ws, { type: 'state', state: s })
    try {
      deps.onState?.(s)
    } catch {
      /* a listener must not break the socket */
    }
  }

  const close = (code: number, reason: string): void => {
    if (closed) return
    closed = true
    window = undefined
    inflight?.abort()
    try {
      ws.close(code, reason.slice(0, 120))
    } catch {
      ws.terminate()
    }
    const t = setTimeout(() => ws.terminate(), 1000)
    t.unref?.()
  }

  const authTimer = setTimeout(() => {
    if (!authed) close(VOICE_CLOSE.authTimeout, 'auth timeout')
  }, deps.authTimeoutMs ?? 5000)
  authTimer.unref?.()

  // rate limit on text frames: a bucket of `rate`, refilled `rate` per second
  const rate = Math.max(1, deps.textPerSec ?? 120)
  let tokens = rate
  let lastRefill = Date.now()
  const takeToken = (): boolean => {
    const now = Date.now()
    tokens = Math.min(rate, tokens + ((now - lastRefill) / 1000) * rate)
    lastRefill = now
    if (tokens < 1) return false
    tokens -= 1
    return true
  }

  const heartbeat = setInterval(() => {
    if (closed) return
    if (!alive) {
      close(VOICE_CLOSE.policy, 'no pong')
      ws.terminate()
      return
    }
    if (ws.bufferedAmount > (deps.maxBufferedBytes ?? 4 * 1024 * 1024)) {
      deps.log.warn('dropped the voice socket: slow consumer')
      close(VOICE_CLOSE.policy, 'slow consumer')
      ws.terminate()
      return
    }
    alive = false
    try {
      ws.ping()
    } catch {
      ws.terminate()
    }
  }, Math.max(50, deps.heartbeatMs ?? 15_000))
  heartbeat.unref?.()
  ws.on('pong', () => (alive = true))

  const finishWindow = (): void => {
    clearTimeout(windowTimer)
    const w = window
    window = undefined
    if (!w || w.bytes === 0) {
      setState('idle')
      return
    }
    const pcm = new Uint8Array(w.bytes)
    let at = 0
    for (const c of w.chunks) {
      pcm.set(c, at)
      at += c.byteLength
    }
    w.chunks.length = 0
    if (!deps.onUtterance) {
      stats.dropped++
      send(ws, { type: 'error', code: 'stt_unavailable', message: 'Speech-to-text is not available yet.' })
      setState('idle')
      return
    }
    stats.utterances++
    inflight?.abort()
    const ctl = new AbortController()
    inflight = ctl
    setState('transcribing')
    deps.onUtterance({ pcm, mode: w.mode, signal: ctl.signal }).then(
      () => {
        if (inflight === ctl) setState('idle')
      },
      (err: unknown) => {
        if (inflight !== ctl || ctl.signal.aborted) return
        send(ws, { type: 'error', ...utteranceError(err) })
        setState('idle')
      },
    )
  }

  const onUplink = (msg: VoiceUplink): void => {
    switch (msg.type) {
      case 'auth':
        // a second auth after a successful one is a protocol error
        close(VOICE_CLOSE.policy, 'already authenticated')
        return
      case 'listen.start':
        inflight?.abort()
        inflight = undefined
        window = { mode: msg.mode, chunks: [], bytes: 0 }
        // the cap holds in time too: a window the browser never closes (a lost key-up, a crashed tab) is stopped here
        clearTimeout(windowTimer)
        windowTimer = setTimeout(() => {
          if (window && !closed) finishWindow()
        }, Math.min(VOICE_MAX_LISTEN_SEC * 1000, deps.maxListenMs ?? VOICE_MAX_LISTEN_SEC * 1000))
        windowTimer.unref?.()
        // the user speaking is a barge-in: she stops
        deps.bargeIn()
        setState('listening')
        return
      case 'listen.stop':
        if (window) finishWindow()
        return
      case 'cancel':
        if (window) stats.dropped++
        window = undefined
        inflight?.abort()
        inflight = undefined
        deps.bargeIn()
        setState('idle')
        return
    }
  }

  const onAuth = (raw: string): void => {
    let parsed: VoiceUplink | undefined
    try {
      const r = VoiceUplink.safeParse(JSON.parse(raw))
      parsed = r.success ? r.data : undefined
    } catch {
      parsed = undefined
    }
    if (!parsed || parsed.type !== 'auth') {
      close(VOICE_CLOSE.unauthenticated, 'auth first')
      return
    }
    if (!info.sessionKey) {
      close(VOICE_CLOSE.unauthenticated, 'no session')
      return
    }
    const r = deps.tickets.redeem(parsed.ticket, { terminalId: 'voice', sessionKey: info.sessionKey })
    if (!r.ok) {
      deps.log.warn('refused a voice ticket', { reason: r.reason })
      send(ws, { type: 'error', code: r.reason === 'rate_limited' ? 'rate_limited' : 'bad_ticket', message: 'The voice ticket was not accepted.' })
      close(VOICE_CLOSE.authFailed, 'bad ticket')
      return
    }
    authed = true
    clearTimeout(authTimer)
    const split = splitTransport(base)
    const attached = deps.attachStage(split)
    if (!attached.ok) {
      send(ws, { type: 'error', code: attached.code.slice(0, 40), message: attached.message.slice(0, 200) })
      close(VOICE_CLOSE.busy, attached.code)
      return
    }
    if (attached.stage) stage = split
    send(ws, { type: 'ready' })
  }

  base.onText((raw) => {
    if (closed) return
    if (!takeToken()) {
      close(VOICE_CLOSE.policy, 'too many messages')
      return
    }
    if (!authed) return onAuth(raw)
    // Tell the two halves apart by the type alone; a frame that is not JSON goes to the stage session (it refuses it).
    let type: unknown
    let obj: unknown
    try {
      obj = JSON.parse(raw)
      type = (obj as { type?: unknown } | null)?.type
    } catch {
      type = undefined
    }
    if (typeof type === 'string' && UPLINK_TYPES.has(type)) {
      const r = VoiceUplink.safeParse(obj)
      if (!r.success) {
        close(VOICE_CLOSE.policy, 'bad control message')
        return
      }
      onUplink(r.data)
      return
    }
    stage?.dispatchText(raw)
  })

  base.onBinary((bytes) => {
    if (closed) return
    if (!authed) {
      close(VOICE_CLOSE.unauthenticated, 'auth first')
      return
    }
    if (bytes.byteLength > VOICE_MAX_FRAME_BYTES) {
      close(VOICE_CLOSE.tooBig, 'mic frame too large')
      return
    }
    if (!window || bytes.byteLength % 2 !== 0) {
      stats.strayFrames++
      if (stats.strayFrames > MAX_STRAY_FRAMES) close(VOICE_CLOSE.policy, 'mic audio outside a listening window')
      // say so (once in a while, not per frame): the browser is sending audio nobody listens to
      else if (stats.strayFrames % 16 === 1) send(ws, { type: 'error', code: 'not_listening', message: 'Mic audio arrived outside a listening window and was dropped.' })
      return
    }
    stats.micFrames++
    stats.micBytes += bytes.byteLength
    const room = MAX_LISTEN_BYTES - window.bytes
    const take = bytes.byteLength <= room ? bytes : bytes.subarray(0, room - (room % 2))
    // copy: the frame's buffer belongs to ws
    window.chunks.push(new Uint8Array(take))
    window.bytes += take.byteLength
    if (window.bytes >= MAX_LISTEN_BYTES) finishWindow() // the cap: the window stops by itself
  })

  base.onClose?.(() => {
    closed = true
    clearTimeout(windowTimer)
    clearTimeout(authTimer)
    clearInterval(heartbeat)
    window = undefined
    inflight?.abort()
    if (state === 'listening' || state === 'transcribing') {
      state = 'idle'
      try {
        deps.onState?.('idle')
      } catch {
        /* ignore */
      }
    }
  })

  return {
    stats,
    state: () => state,
    close,
  }
}
