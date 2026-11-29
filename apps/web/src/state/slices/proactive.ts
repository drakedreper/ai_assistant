import type { AppNotification } from '@ai-assistant/shared'
import type { StateCreator } from 'zustand'
import type { AppState } from '../store'

/**
 * PROACTIVE SLICE (plan phase 6): notification toasts. Its fields live here, so the notifications work never edits
 * store.ts. Events for it ('notification') are handled in ../handlers/proactive.ts. The list of unacknowledged
 * notifications arrives in the snapshot (`data.notifications`).
 */
export interface ProactiveSlice {
  /** Toasts on screen now, newest last. Nothing raises one yet, so it is always empty today. */
  toasts: AppNotification[]
  /** Take a toast off the screen (it stays in the notification list). */
  dismissToast: (id: string) => void
}

export const createProactiveSlice: StateCreator<AppState, [], [], ProactiveSlice> = (set) => ({
  toasts: [],
  dismissToast: (id) => set((s) => (s.toasts.some((t) => t.id === id) ? { toasts: s.toasts.filter((t) => t.id !== id) } : s)),
})
