import type { DaemonFeature, FeatureDeps } from '../features'
import { loopbackUrl } from '../net/loopback'
import type { VoiceConfig } from './config'
import type { SttProvider } from './stt'

/**
 * The voice feature (plan phase 4): WAVE 0 NO-OP. It is wired into every lifecycle point of the daemon (app.ts builds it
 * with the other features and calls everything below), but it does nothing yet and is OFF by default. The phase 4
 * builder fills it in HERE: its routes (VoiceRoutes) through registerRoutes, the /ws/voice door through sockets() (a
 * session socket; the ticket check in the first frame is the feature's own), its Snapshot.voice and Settings.voice
 * fragments, and start/stop of its model-server health checks.
 */

/** What tests (and later the real engines) may set. Everything is optional; nothing happens unless the feature is on. */
export interface VoiceFeatureOptions {
  /** Force the switch (tests). Default: config.voice.defaultOn. */
  enabled?: boolean
  /**
   * A fake text-to-speech server's address (test/helpers.ts starts one on 127.0.0.1). Overrides config.voice.ttsUrl. Held to
   * the same loopback rule as VOICE_TTS_URL (net/loopback.ts): anything else throws when the feature is built.
   */
  ttsUrl?: string
  /** A fake speech-to-text server's address. Overrides config.voice.sttUrl. The same loopback rule as ttsUrl. */
  sttUrl?: string
  /** Replace the speech-to-text provider. */
  stt?: SttProvider
}

export interface VoiceFeature extends DaemonFeature {
  readonly id: 'voice'
  /** The effective configuration (config.voice with the options applied). */
  readonly config: VoiceConfig
}

/** An override address must pass the same SSRF boundary as the environment's (the message names the option, never the value). */
function loopbackOverride(name: 'ttsUrl' | 'sttUrl', raw: string | undefined, containerMode: boolean): string | undefined {
  if (raw === undefined) return undefined
  const r = loopbackUrl(raw, { containerMode })
  if (!r.ok) throw new Error(`voice: the ${name} option must be a local address like http://127.0.0.1:PORT (${r.reason})`)
  return r.url
}

export function createVoiceFeature(deps: FeatureDeps, opts: VoiceFeatureOptions = {}): VoiceFeature {
  const ttsUrl = loopbackOverride('ttsUrl', opts.ttsUrl, deps.config.containerMode)
  const sttUrl = loopbackOverride('sttUrl', opts.sttUrl, deps.config.containerMode)
  const config: VoiceConfig = {
    ...deps.config.voice,
    ...(opts.enabled !== undefined ? { defaultOn: opts.enabled } : {}),
    ...(ttsUrl ? { ttsUrl } : {}),
    ...(sttUrl ? { sttUrl } : {}),
  }
  return {
    id: 'voice',
    config,
    enabled: () => config.defaultOn,
    start: () => undefined,
    stop: async () => undefined,
  }
}
