import type { AgentBackend, AgentSession, OpenSessionOptions } from '@ai-assistant/shared'

/**
 * A backend that picks the real one each time a session opens: the zero-token stand-in or the Agent SDK, from a setting the
 * user can change in Settings. A session already open keeps the backend it was opened on; the lane's startFresh() ends it
 * so the next message uses the new choice. `kind` always reports the current choice (the lane's status reads it).
 */
export function createSwitchableBackend(backends: { fake: AgentBackend; sdk: AgentBackend }, current: () => 'fake' | 'sdk'): AgentBackend {
  const pick = (): 'fake' | 'sdk' => {
    try {
      return current() === 'sdk' ? 'sdk' : 'fake'
    } catch {
      return 'fake' // a failing settings read never starts a paid session
    }
  }
  return {
    get kind() {
      return pick()
    },
    open(opts: OpenSessionOptions): Promise<AgentSession> {
      return backends[pick()].open(opts)
    },
  }
}
