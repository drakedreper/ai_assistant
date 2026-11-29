import type { SttProviderId, VoiceServiceHealth } from '@ai-assistant/shared'

/**
 * Speech-to-text (plan phase 4): TYPES ONLY in Wave 0. The voice builder implements a provider (the local Whisper server,
 * reached through a loopbackUrl()-checked address) behind this interface. Audio and transcripts are never stored or
 * logged: a transcript reaches the lane as an ordinary chat message with modality 'voice'.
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

export type SttErrorKind = 'off' | 'unreachable' | 'timeout' | 'bad_audio' | 'aborted' | 'server'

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
