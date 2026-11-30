import { VOICE_MAX_LISTEN_SEC, VOICE_MIC_FORMAT, type SttProviderId, type VoiceServiceHealth } from '@ai-assistant/shared'
import type { Logger } from '../log'
import { LoopbackHttpError, loopbackRequest, type LoopbackClientOptions } from './loopbackHttp'
import type { Utterance } from './session'

/**
 * Speech-to-text (plan phase 4). The provider is the local speaches server (spikes/voice/STT-SPIKE.md: faster-whisper in a
 * container bound to 127.0.0.1:8770, docker/stt/compose.yml), reached ONLY through the loopback client (loopbackHttp.ts:
 * a loopbackUrl()-checked base address, redirect: 'error', a deadline, a byte cap on the answer). Audio and transcripts are
 * never stored or logged here: one listening window's PCM lives in memory until the request is sent, and the transcript
 * goes straight to the lane as an ordinary chat message with modality 'voice' (which the chat history keeps, like typed text).
 *
 * Never call DELETE /api/ps/{model}: it hangs speaches until a restart (the spike). Its own TTL unloads the model.
 */

/** One listening window's audio: raw PCM in VOICE_MIC_FORMAT (16-bit little-endian, 16 kHz, mono). */
export interface SttRequest {
  pcm: Uint8Array
  sampleRate: 16_000
  /** English only (the owner's setting). */
  language: 'en'
  /** Aborted on cancel, barge-in, shutdown or the request timeout. */
  signal?: AbortSignal
}

export interface SttResult {
  /** What was heard, plain text. May be empty (silence). */
  text: string
  /** How long the audio was. */
  audioMs: number
  /** How long the provider took. */
  elapsedMs: number
}

/**
 * `empty`: nothing was heard (too short, or the server heard silence). `lane`: the transcript could not be handed to the
 * chat lane. The others are the provider's own.
 */
export type SttErrorKind = 'off' | 'unreachable' | 'timeout' | 'bad_audio' | 'aborted' | 'server' | 'empty' | 'lane'

/** A failed transcription. The message is one short line, never audio, a transcript or the server's URL. */
export class SttError extends Error {
  override name = 'SttError'
  constructor(
    readonly kind: SttErrorKind,
    message: string,
  ) {
    super(message)
  }
}

export interface SttProvider {
  readonly id: SttProviderId
  /** A cheap reachability check (for Settings and the snapshot). Never throws. */
  health(): Promise<VoiceServiceHealth>
  /** Throws SttError. */
  transcribe(req: SttRequest): Promise<SttResult>
}

// ---------------------------------------------------------------- audio

/** The most PCM one request may carry: one full listening window (30 s of 16 kHz s16 mono, 960 000 bytes). */
export const STT_MAX_PCM_BYTES = VOICE_MAX_LISTEN_SEC * VOICE_MIC_FORMAT.sampleRate * 2
/** Shorter than this is a tap of the key, not speech: refused as `empty` without asking the server. */
export const STT_MIN_AUDIO_MS = 250
/** The longest transcript handed on (the chat route takes 8000; one 30 s window is far below this). */
export const STT_MAX_TRANSCRIPT_CHARS = 4000

/** A canonical 44-byte RIFF/WAVE header in front of 16-bit mono PCM. */
export function pcmToWav(pcm: Uint8Array, sampleRate: number = VOICE_MIC_FORMAT.sampleRate): Uint8Array {
  const out = new Uint8Array(44 + pcm.byteLength)
  const v = new DataView(out.buffer)
  const ascii = (at: number, s: string): void => {
    for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i)
  }
  ascii(0, 'RIFF')
  v.setUint32(4, 36 + pcm.byteLength, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  v.setUint32(16, 16, true) // fmt chunk size
  v.setUint16(20, 1, true) // PCM
  v.setUint16(22, 1, true) // mono
  v.setUint32(24, sampleRate, true)
  v.setUint32(28, sampleRate * 2, true) // byte rate
  v.setUint16(32, 2, true) // block align
  v.setUint16(34, 16, true) // bits per sample
  ascii(36, 'data')
  v.setUint32(40, pcm.byteLength, true)
  out.set(pcm, 44)
  return out
}

/**
 * What the server heard, made safe to hand on: control and format characters out (a transcript is plain text), whitespace
 * collapsed, and cut at STT_MAX_TRANSCRIPT_CHARS.
 */
export function cleanTranscript(raw: string): string {
  let s = ''
  for (const ch of raw) {
    const c = ch.codePointAt(0) ?? 0
    // C0 and C1 controls, and the Unicode format and line/paragraph separators, become a space
    if (c < 0x20 || (c >= 0x7f && c < 0xa0) || c === 0x2028 || c === 0x2029 || (c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069) || c === 0xfeff) s += ' '
    else s += ch
  }
  s = s.replace(/\s+/g, ' ').trim()
  return s.length > STT_MAX_TRANSCRIPT_CHARS ? s.slice(0, STT_MAX_TRANSCRIPT_CHARS).trimEnd() : s
}

// ---------------------------------------------------------------- the speaches provider

export const SPEACHES_TRANSCRIBE_PATH = '/v1/audio/transcriptions'
export const SPEACHES_HEALTH_PATH = '/health'
/** The model the spike measured (about 0.5 s warm on the RTX 5070 Ti, +0.74 GB of GPU memory). */
export const SPEACHES_DEFAULT_MODEL = 'Systran/faster-distil-whisper-small.en'
/** A JSON answer {text} for 30 s of speech is a few kB; anything past this is not one. */
const MAX_ANSWER_BYTES = 64 * 1024
const MODEL_NAME = /^[A-Za-z0-9._/-]{1,120}$/

export interface SpeachesOptions extends LoopbackClientOptions {
  /** The server's base address (VOICE_STT_URL, already checked by net/loopback.ts; checked again on every request). */
  baseUrl: string
  /** The model to ask for. Default SPEACHES_DEFAULT_MODEL. */
  model?: string
  /** Deadline for one transcription (connect to the last byte). Default 15 s. */
  timeoutMs?: number
  /** Deadline of the health probe. Default 1500 ms. */
  healthTimeoutMs?: number
  /** The clock for health timestamps. */
  now?: () => Date
}

export class SpeachesSttProvider implements SttProvider {
  readonly id = 'whisper' as const
  private lastHealth: VoiceServiceHealth = { state: 'starting' }
  /** Counters only (tests, diagnostics): never audio or text. */
  readonly stats = { requests: 0, failures: 0 }
  private readonly model: string

  constructor(private readonly o: SpeachesOptions) {
    const m = o.model ?? SPEACHES_DEFAULT_MODEL
    if (!MODEL_NAME.test(m)) throw new Error('voice: the speech-to-text model name is not allowed')
    this.model = m
  }

  private client(extra?: Pick<LoopbackClientOptions, 'fetch'>): LoopbackClientOptions {
    const f = extra?.fetch ?? this.o.fetch
    return { ...(this.o.containerMode !== undefined ? { containerMode: this.o.containerMode } : {}), ...(f ? { fetch: f } : {}) }
  }

  /** The last health probe's result (without probing). */
  cachedHealth(): VoiceServiceHealth {
    return this.lastHealth
  }

  /** GET /health. Never throws. */
  async health(): Promise<VoiceServiceHealth> {
    const checkedAt = (this.o.now ?? (() => new Date()))().toISOString()
    try {
      const r = await loopbackRequest(this.o.baseUrl, { method: 'GET', path: SPEACHES_HEALTH_PATH, timeoutMs: this.o.healthTimeoutMs ?? 1500, maxBytes: 4096, truncate: true }, this.client())
      this.lastHealth = r.status === 200 ? { state: 'ok', checkedAt } : { state: 'down', detail: 'the speech-to-text server answered with an error', checkedAt }
    } catch (err) {
      const kind = err instanceof LoopbackHttpError ? err.kind : 'unreachable'
      this.lastHealth = { state: 'down', detail: kind === 'timeout' ? 'the speech-to-text server did not answer in time' : 'no answer from the speech-to-text server', checkedAt }
    }
    return this.lastHealth
  }

  async transcribe(req: SttRequest): Promise<SttResult> {
    const { pcm } = req
    if (req.sampleRate !== VOICE_MIC_FORMAT.sampleRate || req.language !== 'en') throw new SttError('bad_audio', 'only 16 kHz English audio is accepted')
    if (pcm.byteLength % 2 !== 0 || pcm.byteLength > STT_MAX_PCM_BYTES) throw new SttError('bad_audio', 'the audio is not one listening window of 16-bit samples')
    const audioMs = Math.round((pcm.byteLength / 2 / VOICE_MIC_FORMAT.sampleRate) * 1000)
    if (audioMs < STT_MIN_AUDIO_MS) throw new SttError('empty', 'too short to be speech')
    if (req.signal?.aborted) throw new SttError('aborted', 'the transcription was cancelled')

    // multipart/form-data, built by the runtime (FormData sets the boundary): file, model, language, response_format
    const form = new FormData()
    form.append('file', new Blob([pcmToWav(pcm)], { type: 'audio/wav' }), 'speech.wav')
    form.append('model', this.model)
    form.append('language', 'en')
    form.append('response_format', 'json')
    // The loopback client owns the address check, redirect: 'error', the deadline and the byte cap; this only swaps its
    // (absent) JSON body for the form. Everything else it sent is kept, and the URL is never touched here.
    const base = this.o.fetch ?? fetch
    const withForm: typeof fetch = (input, init) => base(input, { ...init, body: form })

    const t0 = Date.now()
    this.stats.requests++
    let status: number
    let body: Uint8Array
    try {
      const r = await loopbackRequest(
        this.o.baseUrl,
        { method: 'POST', path: SPEACHES_TRANSCRIBE_PATH, timeoutMs: this.o.timeoutMs ?? 15_000, maxBytes: MAX_ANSWER_BYTES, ...(req.signal ? { signal: req.signal } : {}) },
        this.client({ fetch: withForm }),
      )
      status = r.status
      body = r.body
    } catch (err) {
      this.stats.failures++
      const kind = err instanceof LoopbackHttpError ? err.kind : 'unreachable'
      if (kind === 'timeout') throw new SttError('timeout', 'the speech-to-text server did not answer in time')
      if (kind === 'aborted') throw new SttError('aborted', 'the transcription was cancelled')
      if (kind === 'too_large') throw new SttError('server', 'the speech-to-text server answered with too much data')
      if (kind === 'bad_address') throw new SttError('off', 'the speech-to-text server address is not a local address')
      throw new SttError('unreachable', 'the speech-to-text server could not be reached')
    }
    if (status !== 200) {
      this.stats.failures++
      throw new SttError('server', `the speech-to-text server answered with an error (HTTP ${status})`)
    }
    let text: unknown
    try {
      text = (JSON.parse(new TextDecoder().decode(body)) as { text?: unknown } | null)?.text
    } catch {
      text = undefined
    }
    if (typeof text !== 'string') {
      this.stats.failures++
      throw new SttError('server', 'the speech-to-text server answered with something that is not a transcript')
    }
    return { text: cleanTranscript(text), audioMs, elapsedMs: Date.now() - t0 }
  }
}

// ---------------------------------------------------------------- the utterance handler

export interface UtteranceHandlerDeps {
  /** The provider to use now, or undefined when speech-to-text is off or not set up (asked per utterance). */
  stt: () => SttProvider | undefined
  /** Hand the transcript to the chat lane as a voice message (Commands.sendChat with modality 'voice'). Undefined: not wired. */
  deliver: () => ((text: string) => Promise<void>) | undefined
  log: Logger
}

/**
 * VoiceFeatureOptions.onUtterance, built: one closed listening window -> WAV -> the provider -> the lane. Throws SttError
 * (the session turns its kind into a short error for the browser). A window cancelled while it was being transcribed is
 * dropped: its transcript is never handed on. The log gets durations and the error kind only.
 */
export function createUtteranceHandler(deps: UtteranceHandlerDeps): (u: Utterance) => Promise<void> {
  return async (u) => {
    const stt = deps.stt()
    if (!stt) throw new SttError('off', 'speech-to-text is switched off or not set up')
    const deliver = deps.deliver()
    if (!deliver) throw new SttError('off', 'voice messages cannot reach the chat yet')
    let result: SttResult
    try {
      result = await stt.transcribe({ pcm: u.pcm, sampleRate: 16_000, language: 'en', signal: u.signal })
    } catch (err) {
      const e = err instanceof SttError ? err : new SttError('server', 'speech-to-text failed')
      if (e.kind !== 'aborted' && e.kind !== 'empty') deps.log.warn('speech-to-text failed', { kind: e.kind })
      throw e
    }
    if (u.signal.aborted) throw new SttError('aborted', 'the transcription was cancelled')
    deps.log.debug('speech-to-text done', { audioMs: result.audioMs, elapsedMs: result.elapsedMs })
    const text = cleanTranscript(result.text)
    if (!text) throw new SttError('empty', 'nothing was heard')
    try {
      await deliver(text)
    } catch {
      deps.log.warn('a voice message could not reach the chat lane')
      throw new SttError('lane', 'the chat lane could not take the voice message')
    }
  }
}
