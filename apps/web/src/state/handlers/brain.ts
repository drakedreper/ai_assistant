import type { Snapshot } from '@ai-assistant/shared'
import { api } from '../../api'
import type { EventHandlers, HandlerStore } from './types'

/**
 * The vault's notes and proposals are not pushed one by one: a new proposal carries its diff text, which no live event may
 * carry, and the vault opens lazily after the switch. So a 'brain.update' asks for the snapshot again (once per burst of
 * updates) and takes the brain-owned parts from it: the notes (metadata only), the proposals, the status and which sections
 * are still samples. A test replaces `fetch`.
 */
export const brainRefresh: { fetch: () => Promise<Snapshot>; delayMs: number } = {
  fetch: () => api.getSnapshot(),
  delayMs: 250,
}

let refreshTimer: ReturnType<typeof setTimeout> | undefined

function scheduleRefresh(store: HandlerStore): void {
  if (refreshTimer) clearTimeout(refreshTimer)
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined
    brainRefresh.fetch().then(
      (snap) => {
        const cur = store.get().data
        if (!cur) return
        store.set({ data: { ...cur, notes: snap.notes, proposals: snap.proposals, mockSections: snap.mockSections, ...(snap.brain ? { brain: snap.brain } : {}) } })
      },
      () => undefined, // the next update, or a resync, tries again
    )
  }, brainRefresh.delayMs)
}

/**
 * Live events of the brain domain (plan phase 5). 'brain.update' carries the vault's new status and, when it knows, the
 * notes that changed. The status replaces `data.brain` (the Brain screen and Settings read it from there), and
 * `brainRev` counts the updates so an open note refetches when its path is among `brainChangedPaths`. The notes and
 * proposals follow from a snapshot fetched shortly after (scheduleRefresh).
 */
export const brainHandlers: EventHandlers<'brain.update'> = {
  'brain.update': (state, event, store) => {
    if (!state.data) return undefined
    scheduleRefresh(store)
    return {
      data: { ...state.data, brain: event.status },
      brainRev: state.brainRev + 1,
      brainChangedPaths: event.paths ?? [],
    }
  },
}
