import { z } from 'zod'
import { IsoDateTime } from './common'

/**
 * Voice (plan phase 4): the live voice loop with a local text-to-speech server (ZONOS3) and local speech-to-text (Whisper).
 * Everything here is OFF until the user switches voice on in Settings. Audio and transcripts are never stored or logged:
 * a transcript reaches the lane as an ordinary chat message with modality 'voice'.
 */

/** What the voice loop is doing now. `off`: voice is switched off in Settings. */
export const VoiceState = z.enum(['off', 'idle', 'listening', 'transcribing', 'error'])
export type VoiceState = z.infer<typeof VoiceState>

export const TtsProviderId = z.enum(['zonos', 'kokoro', 'off'])
export type TtsProviderId = z.infer<typeof TtsProviderId>

export const SttProviderId = z.enum(['whisper', 'off'])
export type SttProviderId = z.infer<typeof SttProviderId>

/** Health of one local model server (it listens on a loopback address only). Never carries its URL. */
export const VoiceServiceHealth = z.object({
  state: z.enum(['off', 'starting', 'ok', 'down']),
  /** One short line, for Settings ("no answer from the speech server"). */
  detail: z.string().max(200).optional(),
  checkedAt: IsoDateTime.optional(),
})
export type VoiceServiceHealth = z.infer<typeof VoiceServiceHealth>

/** GET /api/voice, and Snapshot.voice. */
export const VoiceStatus = z.object({
  enabled: z.boolean(),
  state: VoiceState,
  tts: VoiceServiceHealth.extend({
    provider: TtsProviderId,
    /**
     * True when ZONOS3's own voice panel can be opened through VoiceRoutes.voicePanel (ZONOS3 is the voice and an address
     * is set). Never the address itself: no voice status carries a model server's URL or port.
     */
    panel: z.boolean().optional(),
  }),
  stt: VoiceServiceHealth.extend({ provider: SttProviderId }),
  /** Hands-free listening (voice activity detection) is on. Off by default: push-to-talk is the default. */
  handsFree: z.boolean().optional(),
})
export type VoiceStatus = z.infer<typeof VoiceStatus>

/** SettingsSnapshot.voice: the voice service switch and providers. Her voice itself (name, fillers) is part of the Persona. */
export const VoiceSettings = z.object({
  enabled: z.boolean(),
  tts: TtsProviderId,
  stt: SttProviderId,
})
export type VoiceSettings = z.infer<typeof VoiceSettings>
