/**
 * PlayerCore: the jitter buffer and utterance clock behind the AudioWorklet player (plan phase 4, audio out).
 *
 * Pure and DOM free on purpose: the worklet (player.worklet.ts) is a thin shell around it, and the tests drive the very same
 * class with a virtual clock, so what is tested is what plays. It takes PCM chunks per utterance, plays utterances one
 * after another on the STAGE clock (the clock the daemon agreed in `hello`), and reports `started` / `ended` (with
 * `interrupted`) / `underrun` events with stage-clock times, which the web stage turns into speak.started / speak.ended.
 *
 *  - An utterance starts at max(its first chunk's time, perform.speak's atMs) once about `jitterMs` of audio is buffered
 *    (or everything has arrived), and at the latest `maxWaitMs` after that time even if the buffer is short.
 *  - It ends when its audio has all played: totalMs known -> once totalMs of audio was received and drained; unknown ->
 *    after `tailMs` of silence at the end of the buffer.
 *  - A cancel while it plays fades the gain to 0 over `fadeMs` and then ends it as interrupted; a cancel before it started
 *    ends it at once as interrupted. Audio that arrives for an ended or cancelled utterance is dropped.
 *  - Sample rates differ (the daemon sends 24 kHz, the context usually runs at 44.1 or 48 kHz): linear resampling on read.
 */

/** The name the worklet registers its processor under (the main thread constructs an AudioWorkletNode with it). */
export const PLAYER_WORKLET_NAME = 'mira-player'

export interface PlayerBegin {
  id: string
  sampleRate: number
  /** The utterance's total length when the backend knows it (perform.speak audio.totalMs). */
  totalMs?: number
  /** perform.speak atMs: do not start before this stage time. */
  atMs?: number
}

export type PlayerEvent =
  | { type: 'started'; id: string; stageMs: number }
  | { type: 'ended'; id: string; stageMs: number; interrupted: boolean }
  | { type: 'underrun'; id: string; stageMs: number }

export interface PlayerOptions {
  /** The output (AudioContext) sample rate. */
  outRate: number
  onEvent: (e: PlayerEvent) => void
  /** Audio to have buffered before an utterance starts (ms). Default 60. */
  jitterMs?: number
  /** Start anyway this long after the planned start if the buffer is still short (ms). Default 400. */
  maxWaitMs?: number
  /** With no totalMs: silence at the end of the buffer that counts as the end (ms). Default 120. */
  tailMs?: number
  /** The most audio one utterance may hold (seconds). Default 180; more is dropped. */
  maxBufferSec?: number
}

type Phase = 'waiting' | 'playing' | 'done'

interface Utt {
  id: string
  rate: number
  totalMs: number | undefined
  atMs: number | undefined
  buf: Float32Array
  len: number
  /** Fractional read position in source samples. */
  pos: number
  received: number
  firstT: number | undefined
  phase: Phase
  /** Stage time the cancel was asked, and its fade; undefined while not cancelling. */
  cancelAt: number | undefined
  fadeMs: number
  silentMs: number
  underrun: boolean
}

const INT16 = 32768

export class PlayerCore {
  private readonly queue: Utt[] = []
  private readonly jitterMs: number
  private readonly maxWaitMs: number
  private readonly tailMs: number
  private readonly maxSamples: (rate: number) => number
  private lastStage = 0
  private rms = 0
  private zcr = 0

  constructor(private readonly o: PlayerOptions) {
    this.jitterMs = o.jitterMs ?? 60
    this.maxWaitMs = o.maxWaitMs ?? 400
    this.tailMs = o.tailMs ?? 120
    const sec = o.maxBufferSec ?? 180
    this.maxSamples = (rate) => Math.floor(rate * sec)
  }

  /** True when an utterance with this id is queued, waiting or playing. */
  has(id: string): boolean {
    return this.queue.some((u) => u.id === id && u.phase !== 'done')
  }

  /** The id of the utterance now audible, if any. */
  playingId(): string | undefined {
    const u = this.queue[0]
    return u && u.phase === 'playing' ? u.id : undefined
  }

  /** Announce an utterance. False (and nothing changes) when one with this id is still active or the rate is not usable. */
  begin(b: PlayerBegin): boolean {
    if (this.has(b.id)) return false
    if (!Number.isFinite(b.sampleRate) || b.sampleRate < 8000 || b.sampleRate > 192_000) return false
    this.queue.push({
      id: b.id,
      rate: b.sampleRate,
      totalMs: b.totalMs !== undefined && Number.isFinite(b.totalMs) && b.totalMs >= 0 ? b.totalMs : undefined,
      atMs: b.atMs,
      buf: new Float32Array(Math.min(this.maxSamples(b.sampleRate), b.sampleRate)),
      len: 0,
      pos: 0,
      received: 0,
      firstT: undefined,
      phase: 'waiting',
      cancelAt: undefined,
      fadeMs: 0,
      silentMs: 0,
      underrun: false,
    })
    return true
  }

  /** Add PCM (signed 16 bit samples) to an announced utterance. Unknown, ended or cancelling utterances ignore it. */
  push(id: string, pcm: Int16Array, tStartMs: number): void {
    const u = this.queue.find((x) => x.id === id && x.phase !== 'done')
    if (!u || u.cancelAt !== undefined || pcm.length === 0) return
    const room = this.maxSamples(u.rate) - u.len
    const n = Math.min(pcm.length, Math.max(0, room))
    if (n === 0) return
    if (u.len + n > u.buf.length) {
      const grown = new Float32Array(Math.min(this.maxSamples(u.rate), Math.max(u.buf.length * 2, u.len + n)))
      grown.set(u.buf.subarray(0, u.len))
      u.buf = grown
    }
    for (let i = 0; i < n; i++) u.buf[u.len + i] = pcm[i]! / INT16
    u.len += n
    u.received += n
    if (u.firstT === undefined || tStartMs < u.firstT) u.firstT = Math.max(0, tStartMs)
  }

  /** Stop one utterance: before it starts it ends at once, while it plays it fades over fadeMs. */
  cancel(id: string, fadeMs: number): void {
    const u = this.queue.find((x) => x.id === id && x.phase !== 'done')
    if (u) this.cancelUtt(u, fadeMs)
  }

  /** Barge-in: stop everything. */
  cancelAll(fadeMs: number): void {
    for (const u of [...this.queue]) if (u.phase !== 'done') this.cancelUtt(u, fadeMs)
  }

  /** RMS and zero-crossing rate (per sample) of the last block rendered: the speech energy the visemes follow. */
  level(): { rms: number; zcr: number } {
    return { rms: this.rms, zcr: this.zcr }
  }

  /** Render one block of mono output; `stageNowMs` is the stage time of its first frame. */
  render(out: Float32Array, stageNowMs: number): void {
    const n = out.length
    const dt = 1000 / this.o.outRate
    this.lastStage = stageNowMs
    let sumSq = 0
    let cross = 0
    let prev = 0
    for (let i = 0; i < n; i++) {
      const t = stageNowMs + i * dt
      const s = this.frame(t, dt)
      out[i] = s
      sumSq += s * s
      if ((s > 0 && prev < 0) || (s < 0 && prev > 0)) cross++
      if (s !== 0) prev = s
    }
    this.rms = n > 0 ? Math.sqrt(sumSq / n) : 0
    this.zcr = n > 1 ? cross / n : 0
    this.lastStage = stageNowMs + n * dt
  }

  // ------------------------------------------------------------------------------------------------ internals

  private cancelUtt(u: Utt, fadeMs: number): void {
    if (u.cancelAt !== undefined) return
    const fade = Number.isFinite(fadeMs) && fadeMs > 0 ? fadeMs : 0
    if (u.phase === 'waiting' || fade === 0) return this.finish(u, true, this.lastStage)
    u.cancelAt = this.lastStage
    u.fadeMs = fade
  }

  private finish(u: Utt, interrupted: boolean, stageMs: number): void {
    if (u.phase === 'done') return
    u.phase = 'done'
    u.buf = new Float32Array(0)
    u.len = 0
    const at = this.queue.indexOf(u)
    if (at >= 0) this.queue.splice(at, 1)
    this.o.onEvent({ type: 'ended', id: u.id, stageMs, interrupted })
  }

  private buffered(u: Utt): number {
    return Math.max(0, u.len - u.pos)
  }

  private complete(u: Utt): boolean {
    if (u.totalMs !== undefined) return (u.received / u.rate) * 1000 + 1 >= u.totalMs
    return u.silentMs >= this.tailMs
  }

  /** One output frame at stage time t (ms), dt ms long. */
  private frame(t: number, dt: number): number {
    const u = this.queue[0]
    if (!u) return 0
    if (u.phase === 'waiting') {
      if (u.firstT === undefined) return 0 // announced, no audio yet
      const planned = Math.max(u.firstT, u.atMs ?? 0)
      if (t < planned) return 0
      const haveMs = (this.buffered(u) / u.rate) * 1000
      const enough = haveMs >= this.jitterMs || (u.totalMs !== undefined && this.complete(u))
      if (!enough && t < planned + this.maxWaitMs) return 0
      u.phase = 'playing'
      this.o.onEvent({ type: 'started', id: u.id, stageMs: t })
    }
    // playing
    let gain = 1
    if (u.cancelAt !== undefined) {
      gain = 1 - (t - u.cancelAt) / u.fadeMs
      if (gain <= 0) {
        this.finish(u, true, t)
        return 0
      }
    }
    const idx = Math.floor(u.pos)
    const have = u.len
    if (idx >= have) {
      // nothing buffered: the utterance is over (all audio played), or she is waiting for the next chunk (an underrun)
      u.silentMs += dt
      if (u.cancelAt === undefined && this.complete(u)) {
        this.finish(u, false, t)
        return 0
      }
      if (!u.underrun && u.totalMs !== undefined && !this.complete(u)) {
        u.underrun = true
        this.o.onEvent({ type: 'underrun', id: u.id, stageMs: t })
      }
      return 0
    }
    u.underrun = false
    u.silentMs = 0
    const frac = u.pos - idx
    const a = u.buf[idx]!
    const b = idx + 1 < have ? u.buf[idx + 1]! : a
    const s = (a + (b - a) * frac) * gain
    u.pos += u.rate / this.o.outRate
    // drop what was played once a lot has piled up behind the read position
    if (u.pos > 96_000) {
      const drop = Math.floor(u.pos) - 1
      u.buf.copyWithin(0, drop, u.len)
      u.len -= drop
      u.pos -= drop
    }
    return s
  }
}
