import type { EventHandlers } from './types'

/**
 * Live events of the brain domain (plan phase 5). Owned by the live-vault work: it fills these in and adds its own event
 * types here, without touching store.ts. The fields they may change live in ../slices/brain.ts.
 */
export const brainHandlers: EventHandlers<'brain.update'> = {
  // Not built yet: there is no live vault, so nothing changes. Phase 5 stores the status and bumps `brainRev`.
  'brain.update': () => undefined,
}
