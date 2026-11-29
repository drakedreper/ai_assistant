import type { EventHandlers } from './types'

/**
 * Live events of the proactive domain (plan phase 6: notifications, and later the briefing and situation events).
 * Owned by that work: it fills these in and adds its own event types here, without touching store.ts. The fields they
 * may change live in ../slices/proactive.ts.
 */
export const proactiveHandlers: EventHandlers<'notification'> = {
  // Not built yet: nothing raises a notification, so nothing changes. Phase 6 adds it to the list and shows a toast.
  notification: () => undefined,
}
