import type { ClaudeConnection } from '@ai-assistant/shared'

/**
 * Which Claude backend a session opens on: the Settings choice, else the configured one. `read` must return ONLY the backend
 * setting (snapshots.backend()), never the whole connection: snapshots.claude() asks the lane for its status, which asks the
 * backend for its kind, which calls this chooser again (an endless loop that once crashed silently on every snapshot).
 * `read` returns undefined until createDaemon has returned; no session opens before that.
 */
export function claudeBackendChooser(read: () => Pick<ClaudeConnection, 'backend'> | undefined, fallback: 'fake' | 'sdk'): () => 'fake' | 'sdk' {
  return () => read()?.backend ?? fallback
}
