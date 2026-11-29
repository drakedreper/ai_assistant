import { parseEnvBool, parseEnvInteger } from '../configError'
import { loopbackUrlFromEnv } from '../net/loopback'

/**
 * The voice feature's configuration (plan phase 4). OFF by default: nothing here starts, listens or connects unless
 * MIRA_VOICE=1 is set (the Settings switch comes with the feature itself). The model servers' addresses must be loopback
 * (net/loopback.ts): host.docker.internal is accepted only in container mode.
 */
export interface VoiceConfig {
  /** The switch until the user sets it in Settings: MIRA_VOICE=1 turns it on. Default false (never named "enabled": no environment variable enables a feature by that name). */
  defaultOn: boolean
  /** VOICE_TTS_URL: the local text-to-speech server (ZONOS3). Unset: none configured. */
  ttsUrl?: string
  /** VOICE_STT_URL: the local speech-to-text server (Whisper). Unset: none configured. */
  sttUrl?: string
  /** VOICE_TIMEOUT_MS: a request to a model server gives up after this long. */
  requestTimeoutMs: number
}

/** Pure function of the environment. `platform` is unused today; every feature parser takes the same two arguments. */
export function parseVoiceConfig(env: NodeJS.ProcessEnv, _platform: NodeJS.Platform): VoiceConfig {
  const containerMode = parseEnvBool(env.MIRA_CONTAINER)
  const ttsUrl = loopbackUrlFromEnv('VOICE_TTS_URL', env.VOICE_TTS_URL, containerMode)
  const sttUrl = loopbackUrlFromEnv('VOICE_STT_URL', env.VOICE_STT_URL, containerMode)
  return {
    defaultOn: parseEnvBool(env.MIRA_VOICE),
    ...(ttsUrl ? { ttsUrl } : {}),
    ...(sttUrl ? { sttUrl } : {}),
    requestTimeoutMs: parseEnvInteger('VOICE_TIMEOUT_MS', env.VOICE_TIMEOUT_MS, 15_000, 500, 120_000),
  }
}
