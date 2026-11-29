import { create } from 'zustand'

/**
 * View-local UI state for Settings. It lives in a module-level store because the shell re-mounts a view whenever you
 * leave and come back, and the chosen section, lane switches and snoozed promotions should survive that.
 * Domain data (persona, trust rules, privacy switches) stays in the snapshot and changes through the ApiClient.
 */
export type SettingsSection =
  | 'persona'
  | 'claude'
  | 'integrations'
  | 'money'
  | 'trust'
  | 'privacy'
  | 'stage'
  | 'voice'
  | 'brain'
  | 'proactive'
  | 'audit'
  | 'memory'

/**
 * The order of the sub-navigation. money, voice, brain and proactive are placeholders until plan phases 3 to 6 build them
 * (money sits next to Integrations: it is the Atlas integration's own page).
 */
export const SECTIONS: SettingsSection[] = ['persona', 'claude', 'integrations', 'money', 'trust', 'privacy', 'stage', 'voice', 'brain', 'proactive', 'audit', 'memory']

/** Deep links from other screens may use friendlier names. */
const ALIASES: Record<string, SettingsSection> = {
  persona: 'persona',
  claude: 'claude',
  'claude-connection': 'claude',
  connection: 'claude',
  lanes: 'claude',
  integrations: 'integrations',
  money: 'money',
  atlas: 'money',
  finance: 'money',
  trust: 'trust',
  'trust-ladder': 'trust',
  approvals: 'trust',
  privacy: 'privacy',
  stage: 'stage',
  room: 'stage',
  character: 'stage',
  wardrobe: 'stage',
  voice: 'voice',
  mic: 'voice',
  speech: 'voice',
  brain: 'brain',
  vault: 'brain',
  'second-brain': 'brain',
  proactive: 'proactive',
  jobs: 'proactive',
  notifications: 'proactive',
  audit: 'audit',
  'audit-log': 'audit',
  memory: 'memory',
}
export const toSection = (v: string | undefined): SettingsSection | undefined => (v ? ALIASES[v] : undefined)

interface SettingsUi {
  section: SettingsSection
  setSection: (s: SettingsSection) => void

  /** Lane enable switches are local in the mockup (the schema has no lane toggle call). */
  laneEnabled: Record<string, boolean>
  setLane: (id: string, on: boolean) => void

  /** Promotion banners the user answered "Not yet" to. */
  snoozedPromos: string[]
  snoozePromo: (ruleId: string) => void
}

export const useSettingsUi = create<SettingsUi>((set) => ({
  section: 'persona',
  setSection: (section) => set({ section }),

  laneEnabled: {},
  setLane: (id, on) => set((s) => ({ laneEnabled: { ...s.laneEnabled, [id]: on } })),

  snoozedPromos: [],
  snoozePromo: (ruleId) => set((s) => (s.snoozedPromos.includes(ruleId) ? s : { snoozedPromos: [...s.snoozedPromos, ruleId] })),
}))
