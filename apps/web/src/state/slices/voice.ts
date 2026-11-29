import type { VoiceState } from '@ai-assistant/shared'
import type { StateCreator } from 'zustand'
import type { AppState } from '../store'

/**
 * VOICE SLICE (plan phase 4). The voice fields of the one app store live here, so the voice work never edits store.ts.
 * Events for it are handled in ../handlers/voice.ts. Components keep reading `useStore((s) => s.micOn)` as before.
 */
export interface VoiceSlice {
  /** The push-to-talk button is held (today: the canned-question demo in chat/voice.ts). */
  micOn: boolean
  /**
   * What the daemon's voice loop last reported through a 'voice.state' event, or null when it has reported nothing
   * (voice is not built yet, so it is always null today). The snapshot's `voice` holds the full status.
   */
  voiceLive: { state: VoiceState; detail?: string } | null

  /** Turning the mic on shows her listening; turning it off returns her to idle. */
  setMic: (on: boolean) => void
}

export const createVoiceSlice: StateCreator<AppState, [], [], VoiceSlice> = (set) => ({
  micOn: false,
  voiceLive: null,
  setMic: (micOn) => set({ micOn, assistantState: micOn ? 'listening' : 'idle' }),
})
