import type { EventHandlers } from './types'

/**
 * Live events of the brain domain (plan phase 5). 'brain.update' carries the vault's new status and, when it knows, the
 * notes that changed. The status replaces `data.brain` (the Brain screen and Settings read it from there), and
 * `brainRev` counts the updates so an open note refetches when its path is among `brainChangedPaths`.
 */
export const brainHandlers: EventHandlers<'brain.update'> = {
  'brain.update': (state, event) => {
    if (!state.data) return undefined
    return {
      data: { ...state.data, brain: event.status },
      brainRev: state.brainRev + 1,
      brainChangedPaths: event.paths ?? [],
    }
  },
}
