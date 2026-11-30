import type { VoiceState } from '@ai-assistant/shared'
import type { AppState } from '../store'
import type { EventHandlers } from './types'

/**
 * Live events of the voice domain (plan phase 4). Owned by the voice work: it fills these in and adds its own event
 * types here, without touching store.ts. The fields they may change live in ../slices/voice.ts.
 */

/** A daemon voice state, as a store change. An error line is not replaced by the `idle` that follows it. */
export function nextVoiceLive(prev: AppState['voiceLive'], state: VoiceState): AppState['voiceLive'] | undefined {
  if (prev?.state === 'error' && state === 'idle') return undefined
  // nothing reported yet reads as idle: an idle report changes nothing
  if (prev === null && state === 'idle') return undefined
  return { state }
}

export const voiceHandlers: EventHandlers<'voice.state'> = {
  // The daemon's voice loop (listening, transcribing, idle) for every open window; the error line shown by the window that
  // talked is not replaced by the idle that follows it. The same state also arrives on that window's own /ws/voice.
  'voice.state': (state, event) => {
    const next = nextVoiceLive(state.voiceLive, event.state)
    if (!next) return undefined
    if (state.voiceLive?.state === next.state && state.voiceLive.detail === undefined) return undefined
    return { voiceLive: next }
  },
}
