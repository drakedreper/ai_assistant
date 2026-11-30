import type { Emotion, VoiceServiceHealth } from '@ai-assistant/shared'
import { TtsAbortError, resampleS16, type TtsProvider, type TtsRequest, type TtsResult } from '@ai-assistant/stage-core'
import { LoopbackHttpError, loopbackRequest, type LoopbackClientOptions } from './loopbackHttp'

/**
 * ZONOS3 text-to-speech (D:\Speechmodels, ZONOS3-Mini, `/v2/*`) as a stage-core TtsProvider, over the loopback client only.
 *
 *   voice     GET /v2/speakers, matched in the order of the companion's TtsClients.cs: the exact id, then a clip whose file
 *             name is the voice name or starts with "<name>_" ("Savannah_en-American_F_1.mp3"), then a label containing
 *             it. No name: the first voice. Cached; an "unknown speaker/voice" answer drops the cache (re-resolved next time).
 *   speech    POST /v2/generate {stream: true, format: 'pcm'}: float32 little-endian, mono, 44.1 kHz (X-Audio-* headers say
 *             so; a missing header means the documented default). Converted to s16 and resampled to the rate the pipeline
 *             asks for (24 kHz). A frame budget (max_tokens) and a byte cap stop a runaway take: what arrived up to the
 *             cap is kept, never more than about twice the time the text should take.
 *   emotion   controls {"emotions.<name>": strength x scale x the emotion's dose factor} (Emotion.cs Zonos3DoseFactor).
 *
 * Errors never quote the text, the server's answer or its address.
 */

export interface ZonosOptions extends LoopbackClientOptions {
  /** The server's base address (already checked by net/loopback.ts; checked again on every request). */
  baseUrl: string
  /** The voice name or id to use (Persona.voice.zonosVoice), read per sentence. Undefined: the server's first voice. */
  voice?: () => string | undefined
  /** Deadline for one sentence (connect to the last byte). Default 15 s. */
  timeoutMs?: number
  /** Deadline of the health probe. Default 1500 ms. */
  healthTimeoutMs?: number
  /** Emotion dose scale (the companion's zonos3EmotionScale x emotionStrength). Default 4. 0 sends no controls. */
  emotionScale?: number
  /** The clock for health timestamps. */
  now?: () => Date
}

export const ZONOS_SAMPLE_RATE = 44_100
/** The longest one sentence may run (seconds): 30 s of float32 at 44.1 kHz is about 5.3 MB. */
const MAX_SECONDS = 30
const MAX_SPEAKERS_BYTES = 512 * 1024

/** The longest a clean take of `text` should run, doubled (TtsClients.cs MaxSecondsFor). */
export function maxSecondsFor(text: string): number {
  return Math.min(MAX_SECONDS, 2 * (0.6 + 0.09 * text.length) + 1)
}

/** ZONOS3's emotion control names for our emotions, with the dose factors of Emotion.cs. Others go without controls. */
const EMOTION_DOSE: Partial<Record<Emotion, { name: string; dose: number }>> = {
  happy: { name: 'happy', dose: 0.6 },
  angry: { name: 'angry', dose: 0.6 },
  sad: { name: 'sad', dose: 1.25 },
  relaxed: { name: 'serene', dose: 1 },
  surprised: { name: 'surprised', dose: 0.75 },
}

/** The controls map for one sentence, or undefined when there is nothing to send. The emotion's own strength is 0.5. */
export function zonosControls(emotion: Emotion, scale: number): Record<string, number> | undefined {
  const e = EMOTION_DOSE[emotion]
  if (!e || !(scale > 0)) return undefined
  return { [`emotions.${e.name}`]: Math.round(0.5 * scale * e.dose * 1000) / 1000 }
}

/** float32 little-endian mono to s16 (NaN to 0, clipped to [-1, 1]). A trailing partial sample is ignored. */
export function float32leToS16(bytes: Uint8Array): Int16Array {
  const n = Math.floor(bytes.byteLength / 4)
  const view = new DataView(bytes.buffer, bytes.byteOffset, n * 4)
  const out = new Int16Array(n)
  for (let i = 0; i < n; i++) {
    const v = view.getFloat32(i * 4, true)
    const c = Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0
    out[i] = Math.round(c * 32767)
  }
  return out
}

interface Speaker {
  id: string
  label?: string
  original_name?: string
}

function fileName(path: string | undefined): string {
  if (!path) return ''
  const base = path.split(/[\\/]/).pop() ?? ''
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(0, dot) : base
}

/** Exact id, then a clip whose file name is or starts with "<wanted>_", then a label containing it (case-insensitive). */
export function findVoice(speakers: readonly Speaker[], wanted: string | undefined): Speaker | undefined {
  if (speakers.length === 0) return undefined
  const w = (wanted ?? '').trim().toLowerCase()
  if (!w) return speakers[0]
  return (
    speakers.find((s) => s.id.toLowerCase() === w) ??
    speakers.find((s) => {
      const f = fileName(s.original_name).toLowerCase()
      return f === w || f.startsWith(`${w}_`)
    }) ??
    speakers.find((s) => (s.label ?? '').toLowerCase().includes(w))
  )
}

export class ZonosTtsProvider implements TtsProvider {
  private speakerCache: { wanted: string; id: string } | undefined
  private lastHealth: VoiceServiceHealth = { state: 'starting' }
  readonly stats = { requests: 0, truncated: 0, failures: 0, speakerLookups: 0 }

  constructor(private readonly o: ZonosOptions) {}

  private client(): LoopbackClientOptions {
    return { ...(this.o.containerMode !== undefined ? { containerMode: this.o.containerMode } : {}), ...(this.o.fetch ? { fetch: this.o.fetch } : {}) }
  }

  /** The last health probe's result (without probing). */
  cachedHealth(): VoiceServiceHealth {
    return this.lastHealth
  }

  /** GET /v2/health. Never throws. */
  async health(): Promise<VoiceServiceHealth> {
    const checkedAt = (this.o.now ?? (() => new Date()))().toISOString()
    try {
      const r = await loopbackRequest(this.o.baseUrl, { method: 'GET', path: '/v2/health', timeoutMs: this.o.healthTimeoutMs ?? 1500, maxBytes: 4096 }, this.client())
      const okBody = (() => {
        try {
          return (JSON.parse(new TextDecoder().decode(r.body)) as { status?: unknown }).status === 'ok'
        } catch {
          return false
        }
      })()
      this.lastHealth = r.status === 200 && okBody ? { state: 'ok', checkedAt } : { state: 'down', detail: 'the speech server answered with an error', checkedAt }
    } catch (err) {
      const kind = err instanceof LoopbackHttpError ? err.kind : 'unreachable'
      this.lastHealth = { state: 'down', detail: kind === 'timeout' ? 'the speech server did not answer in time' : 'no answer from the speech server', checkedAt }
    }
    return this.lastHealth
  }

  /** The voices on the server (ids and labels), fresh: Settings shows them, including voices made in ZONOS3's own panel. */
  async listSpeakers(signal?: AbortSignal): Promise<Speaker[]> {
    return this.fetchSpeakers(signal)
  }

  /** The speaker the current setting resolves to (undefined when the server has none or does not answer). */
  async currentSpeaker(signal?: AbortSignal): Promise<Speaker | undefined> {
    try {
      return findVoice(await this.fetchSpeakers(signal), (this.o.voice?.() ?? '').trim())
    } catch {
      return undefined
    }
  }

  /** Resolve the voice to a speaker id (cached per wanted name). Throws an Error with a short message. */
  async speakerId(signal?: AbortSignal): Promise<string> {
    const wanted = (this.o.voice?.() ?? '').trim()
    if (this.speakerCache && this.speakerCache.wanted === wanted) return this.speakerCache.id
    this.stats.speakerLookups++
    const list = await this.fetchSpeakers(signal)
    const match = findVoice(list, wanted)
    if (!match) throw new Error(list.length === 0 ? 'the speech server has no voices' : 'the chosen voice is not on the speech server')
    this.speakerCache = { wanted, id: match.id }
    return match.id
  }

  private async fetchSpeakers(signal?: AbortSignal): Promise<Speaker[]> {
    const r = await loopbackRequest(this.o.baseUrl, { method: 'GET', path: '/v2/speakers', timeoutMs: Math.min(5000, this.o.timeoutMs ?? 15_000), maxBytes: MAX_SPEAKERS_BYTES, ...(signal ? { signal } : {}) }, this.client())
    if (r.status !== 200) throw new Error(`the speech server could not list its voices (HTTP ${r.status})`)
    let list: Speaker[] = []
    try {
      const parsed = JSON.parse(new TextDecoder().decode(r.body)) as { speakers?: unknown }
      if (Array.isArray(parsed.speakers)) {
        list = parsed.speakers
          .filter((s): s is Record<string, unknown> => typeof s === 'object' && s !== null && typeof (s as { id?: unknown }).id === 'string')
          .map((s) => ({ id: String(s.id).slice(0, 200), ...(typeof s.label === 'string' ? { label: s.label.slice(0, 200) } : {}), ...(typeof s.original_name === 'string' ? { original_name: s.original_name.slice(0, 300) } : {}) }))
      }
    } catch {
      throw new Error('the speech server sent an unreadable voice list')
    }
    return list
  }

  async synthesize(req: TtsRequest): Promise<TtsResult> {
    if (req.signal?.aborted) throw new TtsAbortError()
    this.stats.requests++
    try {
      const speaker = await this.speakerId(req.signal)
      const maxSeconds = maxSecondsFor(req.text)
      const controls = zonosControls(req.emotion, this.o.emotionScale ?? 4)
      const body = {
        text: req.text,
        language: 'en_us',
        stream: true,
        format: 'pcm',
        speaker_embedding_id: speaker,
        // ZONOS3 makes about 15 frames a second: the server's own budget for a runaway take
        max_tokens: Math.ceil(maxSeconds * 15) + 20,
        ...(controls ? { controls } : {}),
      }
      const r = await loopbackRequest(
        this.o.baseUrl,
        { method: 'POST', path: '/v2/generate', json: body, timeoutMs: this.o.timeoutMs ?? 15_000, maxBytes: Math.ceil(maxSeconds * ZONOS_SAMPLE_RATE) * 4, truncate: true, ...(req.signal ? { signal: req.signal } : {}) },
        this.client(),
      )
      if (r.status !== 200) {
        const text = new TextDecoder().decode(r.body.subarray(0, 2048)).toLowerCase()
        if (r.status === 400 && /unknown (speaker|voice)/.test(text)) this.speakerCache = undefined // re-resolve next sentence
        throw new Error(`the speech server refused the sentence (HTTP ${r.status})`)
      }
      const format = (r.headers.get('x-audio-format') ?? 'float32').trim().toLowerCase()
      const channels = Number(r.headers.get('x-audio-channels') ?? '1')
      const rate = Number(r.headers.get('x-audio-sample-rate') ?? String(ZONOS_SAMPLE_RATE))
      if (format !== 'float32' || channels !== 1 || !Number.isInteger(rate) || rate < 8000 || rate > 192_000) throw new Error('the speech server sent audio in an unexpected format')
      if (r.truncated) this.stats.truncated++
      const pcm = float32leToS16(r.body)
      if (pcm.length === 0) throw new Error('the speech server returned no audio')
      const target = Number.isInteger(req.sampleRate) && req.sampleRate >= 8000 ? req.sampleRate : rate
      return { pcm: resampleS16(pcm, rate, target), sampleRate: target }
    } catch (err) {
      if (req.signal?.aborted || (err instanceof LoopbackHttpError && err.kind === 'aborted')) throw new TtsAbortError()
      this.stats.failures++
      if (err instanceof LoopbackHttpError) throw new Error(err.kind === 'timeout' ? 'the speech server did not answer in time' : 'the speech server could not be reached')
      throw err
    }
  }
}
