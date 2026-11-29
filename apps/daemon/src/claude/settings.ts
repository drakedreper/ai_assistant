import type { DaemonConfig } from '../config'
import type { SecretStore } from '../secrets/store'
import type { Store } from '../store'

/** kv key of the backend chosen in Settings (absent: the configuration's default). */
export const KV_CLAUDE_BACKEND = 'settings.claudeBackend'

/**
 * The one place that answers "which backend answers" and "which API key": the environment wins (CLAUDE_BACKEND,
 * ANTHROPIC_API_KEY), then what the user chose in Settings (the backend in kv, the key in the OS credential store).
 */
export class ClaudeSettings {
  constructor(
    private readonly deps: {
      config: DaemonConfig
      store: Store
      secrets: SecretStore
      now: () => Date
    },
  ) {}

  backend(): 'fake' | 'sdk' {
    const { config, store } = this.deps
    if (config.backendFromEnv) return config.backend
    const stored = store.kvGet<string>(KV_CLAUDE_BACKEND)
    return stored === 'sdk' || stored === 'fake' ? stored : config.backend
  }

  backendLocked(): boolean {
    return this.deps.config.backendFromEnv
  }

  setBackend(backend: 'fake' | 'sdk'): void {
    this.deps.store.kvSet(KV_CLAUDE_BACKEND, backend, this.deps.now().toISOString())
  }

  /** The key a session would use: the environment first, then the credential store. Never logged. */
  apiKey(): string | undefined {
    return this.deps.config.apiKey ?? this.deps.secrets.get('anthropic-api-key')
  }

  apiKeyInfo(): { set: boolean; source: 'environment' | 'credential-store' | 'none'; store: string; canStore: boolean } {
    const fromEnv = Boolean(this.deps.config.apiKey)
    const stored = Boolean(this.deps.secrets.get('anthropic-api-key'))
    return {
      set: fromEnv || stored,
      source: fromEnv ? 'environment' : stored ? 'credential-store' : 'none',
      store: this.deps.secrets.describe(),
      canStore: this.deps.secrets.kind !== 'unavailable',
    }
  }

  saveApiKey(key: string): void {
    this.deps.secrets.set('anthropic-api-key', key)
  }

  deleteApiKey(): void {
    this.deps.secrets.delete('anthropic-api-key')
  }
}
