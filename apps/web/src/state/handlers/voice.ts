import type { EventHandlers } from './types'

/**
 * Live events of the voice domain (plan phase 4). Owned by the voice work: it fills these in and adds its own event
 * types here, without touching store.ts. The fields they may change live in ../slices/voice.ts.
 */
export const voiceHandlers: EventHandlers<'voice.state'> = {
  // Not built yet: voice is off, so nothing changes. Phase 4 sets `voiceLive` from the event.
  'voice.state': () => undefined,
}
