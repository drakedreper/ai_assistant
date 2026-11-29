import type { StateCreator } from 'zustand'
import type { AppState } from '../store'

/**
 * BRAIN SLICE (plan phase 5). The live vault's fields of the one app store live here, so the brain work never edits
 * store.ts. Events for it ('brain.update') are handled in ../handlers/brain.ts. The vault status itself arrives in the
 * snapshot (`data.brain`).
 */
export interface BrainSlice {
  /**
   * Counts vault changes seen through 'brain.update' events, so a note view can refetch when it moves. 0 until the live
   * vault exists (it is not built yet, so it stays 0 today).
   */
  brainRev: number
  /** The notes the last 'brain.update' named, if it named any. Empty today. */
  brainChangedPaths: string[]
}

export const createBrainSlice: StateCreator<AppState, [], [], BrainSlice> = () => ({
  brainRev: 0,
  brainChangedPaths: [],
})
