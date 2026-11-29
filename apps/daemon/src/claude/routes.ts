import type { Hono } from 'hono'
import { ClaudeBackendRequest, ClaudeKeyRequest, DaemonRoutes, type AuditEntry } from '@ai-assistant/shared'
import { HttpError } from '../context'
import { parseBody } from '../routes'
import { SecretStoreError, isPlausibleApiKey } from '../secrets/store'
import type { Store } from '../store'
import type { ClaudeSettings } from './settings'

export interface ClaudeRouteDeps {
  claude: ClaudeSettings
  store: Store
  now: () => Date
  newId: (prefix: string) => string
  /** Is the API key the connection mode in use (a new key then applies to the next conversation at once)? */
  apiKeyMode: () => boolean
  /** End the conversation after the turn in flight; the next message opens a new one with the new settings. */
  renewConversation: () => void
  publishSettings: () => void
}

/**
 * Settings, Claude: the backend switch and the API key. The key is write-only: it goes to the OS credential store and
 * never comes back in any response, snapshot, log line or audit entry (the audit says only that a key was saved).
 */
export function registerClaudeRoutes(app: Hono, d: ClaudeRouteDeps): void {
  const audit = (action: string, detail?: string): void => {
    const entry: AuditEntry = { id: d.newId('au'), at: d.now().toISOString(), actor: 'you', action, target: 'Claude connection', outcome: 'auto', ...(detail ? { detail } : {}) }
    d.store.insertAudit(entry)
  }

  app.on(['PUT', 'POST'], DaemonRoutes.claudeBackend, async (c) => {
    const { backend } = await parseBody(c, ClaudeBackendRequest)
    if (d.claude.backendLocked()) throw new HttpError(409, 'backend_locked', 'CLAUDE_BACKEND is set in the environment, so the backend cannot be changed here.')
    const before = d.claude.backend()
    d.claude.setBackend(backend)
    if (before !== backend) {
      audit(backend === 'sdk' ? 'Switched her to real Claude' : 'Switched her to the zero-token stand-in', 'Applies from the next message')
      d.renewConversation()
    }
    d.publishSettings()
    return c.json({ ok: true, backend })
  })

  app.on(['PUT', 'POST'], DaemonRoutes.claudeKey, async (c) => {
    const { key } = await parseBody(c, ClaudeKeyRequest)
    const trimmed = key.trim()
    if (!isPlausibleApiKey(trimmed)) throw new HttpError(400, 'invalid_key', 'That does not look like an Anthropic API key (it starts with sk-ant-).')
    try {
      d.claude.saveApiKey(trimmed)
    } catch (err) {
      throw new HttpError(503, 'store_unavailable', err instanceof SecretStoreError ? err.message : 'The credential store refused the key.')
    }
    audit('Saved an Anthropic API key', 'Kept in the credential store; never shown again')
    if (d.apiKeyMode()) d.renewConversation()
    d.publishSettings()
    return c.json({ ok: true })
  })

  app.delete(DaemonRoutes.claudeKey, (c) => {
    d.claude.deleteApiKey()
    audit('Removed the stored Anthropic API key')
    if (d.apiKeyMode()) d.renewConversation()
    d.publishSettings()
    return c.body(null, 204)
  })
}
