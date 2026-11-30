import type { AppNotification } from '@ai-assistant/shared'
import type { EventHandlers } from './types'

/**
 * Live events of the proactive domain (plan phase 6). A notification joins the list in the snapshot (newest first, at
 * most 100, one entry per id so a replay changes nothing). P0 and P1 also raise a toast; P2 only lands in the list. A P1
 * toast goes away on its own; a P0 stays until it is dismissed, because it asked to interrupt.
 */

/** Toasts on screen at once; the oldest goes first. */
export const MAX_TOASTS = 4
/** How long a P1 toast stays. */
export const TOAST_MS = 8000
const MAX_LIST = 100

export function wantsToast(n: AppNotification): boolean {
  return (n.priority === 'P0' || n.priority === 'P1') && n.acknowledged !== true
}

export const proactiveHandlers: EventHandlers<'notification'> = {
  notification: (state, event, store) => {
    if (!state.data) return undefined
    const n = event.notification
    const list = state.data.notifications ?? []
    // Already known (a replay after a reconnect): nothing changes, no second toast.
    if (list.some((x) => x.id === n.id)) return undefined
    const patch: { data: typeof state.data; toasts?: AppNotification[] } = {
      data: { ...state.data, notifications: [n, ...list].slice(0, MAX_LIST) },
    }
    if (wantsToast(n)) {
      patch.toasts = [...state.toasts.filter((t) => t.id !== n.id), n].slice(-MAX_TOASTS)
      if (n.priority === 'P1') {
        setTimeout(() => {
          const cur = store.get().toasts
          if (cur.some((t) => t.id === n.id)) store.set({ toasts: cur.filter((t) => t.id !== n.id) })
        }, TOAST_MS)
      }
    }
    return patch
  },
}
