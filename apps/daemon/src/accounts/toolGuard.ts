import type { ToolBinding, ToolResult } from '@ai-assistant/shared'

/** The tool servers whose bindings are still samples (createMockToolBindings) while the real accounts are connected. */
const GUARDED_SERVERS = new Set(['mail', 'calendar', 'contacts'])

export const NOT_WIRED_YET =
  "Not available yet: in this version the assistant cannot read or change the user's real mail, calendar or contacts. " +
  'Their live inbox is on the Communication tab and their calendar on the Life tab. Say so plainly; never answer from sample data.'

/**
 * Once a real Gmail or Outlook.com account is connected, the sample mail, calendar and contacts tools must not answer with
 * sample people and threads as if they were the user's: they say that the real ones are not wired to the assistant yet
 * (plan phase 6, where mail text goes to a tool-less Reader lane). With no account connected nothing changes: the whole
 * app is on sample data and says so.
 */
export function guardSampleAccountTools(bindings: ToolBinding[], accountsLive: () => boolean): ToolBinding[] {
  return bindings.map((b) =>
    GUARDED_SERVERS.has(b.spec.server)
      ? {
          spec: b.spec,
          handler: async (input: unknown): Promise<ToolResult> => (accountsLive() ? { text: NOT_WIRED_YET, isError: true } : b.handler(input)),
        }
      : b,
  )
}
