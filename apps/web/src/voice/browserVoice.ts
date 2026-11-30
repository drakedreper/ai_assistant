import { VoiceRoutes, VoiceTicketResponse } from '@ai-assistant/shared'
import type { VoiceDownlink } from '@ai-assistant/shared'
import { apiCall } from '../api/http'
import { resetBus, setBusFace, setBusMouth, setBusSpeaking } from '../room/vrm/avatarBus'
import { MouthSmoother, visemesFromEnergy } from '../room/vrm/visemes'
import { createAudioOut } from './audioOut'
import type { AudioOut } from './audioOut'
import { createVoiceClient } from './voiceClient'
import type { VoiceClient, VoiceClientState } from './voiceClient'
import { WebStage } from './webStage'
import type { StageView } from './webStage'

/**
 * The browser voice stack, assembled: AudioContext + worklet player, the /ws/voice client, the web stage on top of it, and
 * the hand-over to the avatar (the visemes from the speech energy, the backend's face frames when they come).
 *
 * NOTHING calls this until the voice feature is switched on: it does not run at import, and the chat and Settings code that
 * starts it (phase 4 mic-in stream, RoomHud) owns the user gesture that lets the AudioContext start.
 */
export interface BrowserVoice {
  readonly client: VoiceClient
  readonly stage: WebStage
  readonly audio: AudioOut
  stop(): void
}

export interface BrowserVoiceOptions {
  /** Extra things the Room should hear about (outfit changes, camera shots ...). The speaking flag is handled here. */
  view?: StageView
  /** Barge-in fade, ms. Default 120. */
  fadeMs?: number
  /** Every voice control frame (ready, state, error): the push-to-talk controller (chat/voice.ts) shows them. */
  onDownlink?: (m: VoiceDownlink) => void
  /** The socket's own state (closed when the daemon drops it or voice is switched off). */
  onClientState?: (s: VoiceClientState) => void
}

async function fetchTicket(): Promise<string> {
  const parsed = VoiceTicketResponse.safeParse(await apiCall('POST', VoiceRoutes.voiceTicket, {}))
  if (!parsed.success) throw new Error('The daemon returned a voice ticket this app does not understand.')
  return parsed.data.ticket
}

function wsUrl(): string {
  const u = new URL(VoiceRoutes.voiceWs, location.href)
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'
  return u.toString()
}

export async function startBrowserVoice(opts: BrowserVoiceOptions = {}): Promise<BrowserVoice> {
  const audio = await createAudioOut()
  const fadeMs = opts.fadeMs ?? 120
  let stage: WebStage | undefined
  const client = createVoiceClient({
    fetchTicket,
    openSocket: () => new WebSocket(wsUrl()),
    onCancel: () => stage?.cancelAll(fadeMs),
    ...(opts.onDownlink ? { onDownlink: opts.onDownlink } : {}),
    ...(opts.onClientState ? { onState: opts.onClientState } : {}),
  })

  // the face loop runs only while she speaks: backend face frames (when they come) are handed to the avatar on their time
  let raf = 0
  const faceLoop = (): void => {
    if (!stage) return
    setBusFace(stage.faceAt(Date.now()))
    raf = requestAnimationFrame(faceLoop)
  }

  const view: StageView = {
    ...opts.view,
    speaking(id) {
      setBusSpeaking(id !== null)
      if (id !== null && !raf) raf = requestAnimationFrame(faceLoop)
      if (id === null && raf) {
        cancelAnimationFrame(raf)
        raf = 0
      }
      opts.view?.speaking?.(id)
    },
  }
  stage = new WebStage({ transport: client.transport, clock: { now: () => Date.now() }, sink: audio.sink, view })

  const smoother = new MouthSmoother()
  let lastLevelAt = performance.now()
  const offEvent = audio.onEvent((e) => stage?.sinkEvent(e))
  const offLevel = audio.onLevel((rms, freqHz) => {
    const t = performance.now()
    setBusMouth(smoother.step(visemesFromEnergy(rms, freqHz), t - lastLevelAt))
    lastLevelAt = t
  })

  await client.connect()
  stage.start() // hello goes out on a ready socket
  return {
    client,
    stage,
    audio,
    stop() {
      offEvent()
      offLevel()
      if (raf) cancelAnimationFrame(raf)
      raf = 0
      stage?.stop()
      client.close()
      audio.dispose()
      resetBus()
    },
  }
}
