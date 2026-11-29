import { createRequire } from 'node:module'

/**
 * Where the daemon keeps secrets the user types into Settings (the Anthropic API key today; OAuth refresh tokens later):
 * the operating system's credential store, never a file and never the database.
 *
 *  - Windows: Windows Credential Manager, through @napi-rs/keyring (prebuilt Node-API binary, MIT).
 *  - Elsewhere the same library uses the platform keychain (macOS Keychain, Secret Service on Linux). If the store cannot
 *    be opened (a container, a CI runner without a keyring daemon) the store is "unavailable": saving is refused with a
 *    message a person can read. There is deliberately no file fallback (CLAUDE.md invariant: no API key in a file).
 *
 * Values are cached in memory after the first read so the hot path (the logger's masking, opening a Claude session) never
 * touches the OS store, and they are never logged: callers add them to the logger's literal mask.
 */
export interface SecretStore {
  readonly kind: 'credential-manager' | 'memory' | 'unavailable'
  /** One line for Settings: where secrets are kept, or why they cannot be kept. */
  describe(): string
  get(name: SecretName): string | undefined
  /** Throws SecretStoreError when the store cannot keep it. */
  set(name: SecretName, value: string): void
  delete(name: SecretName): void
}

export type SecretName = 'anthropic-api-key' | 'google-refresh-token' | 'microsoft-refresh-token' | 'google-client-secret'

export class SecretStoreError extends Error {
  override name = 'SecretStoreError'
}

/** The service name the entries are filed under in Credential Manager ("Athena (local assistant)"). */
export const SECRET_SERVICE = 'Athena local assistant'

interface KeyringEntry {
  getPassword(): string | null
  setPassword(password: string): void
  deletePassword(): boolean
}
type KeyringModule = { Entry: new (service: string, account: string) => KeyringEntry }

/** For tests and as the store of last resort in tests only. */
export function createMemorySecretStore(initial: Partial<Record<SecretName, string>> = {}): SecretStore {
  const values = new Map<SecretName, string>(Object.entries(initial) as Array<[SecretName, string]>)
  return {
    kind: 'memory',
    describe: () => 'In memory (tests only): forgotten when the daemon stops',
    get: (name) => values.get(name),
    set: (name, value) => void values.set(name, value),
    delete: (name) => void values.delete(name),
  }
}

export function createUnavailableSecretStore(reason: string): SecretStore {
  return {
    kind: 'unavailable',
    describe: () => `Not available: ${reason}`,
    get: () => undefined,
    set: () => {
      throw new SecretStoreError(`Secrets cannot be stored on this machine (${reason}). Set ANTHROPIC_API_KEY in the environment instead.`)
    },
    delete: () => undefined,
  }
}

/**
 * The operating system's credential store. `load` replaces the module loader (tests); a loader or probe that fails gives
 * the unavailable store, so the daemon always starts.
 */
export function createOsSecretStore(opts: { load?: () => KeyringModule; platform?: NodeJS.Platform; service?: string } = {}): SecretStore {
  const platform = opts.platform ?? process.platform
  const service = opts.service ?? SECRET_SERVICE
  let mod: KeyringModule
  try {
    mod = opts.load ? opts.load() : (createRequire(import.meta.url)('@napi-rs/keyring') as KeyringModule)
    // A probe read: on Linux without a Secret Service this is where it fails.
    new mod.Entry(service, '__probe__').getPassword()
  } catch (err) {
    return createUnavailableSecretStore(err instanceof Error ? err.message.slice(0, 120) : 'the credential store could not be opened')
  }
  const cache = new Map<SecretName, string | undefined>()
  const entry = (name: SecretName) => new mod.Entry(service, name)
  const where = platform === 'win32' ? 'Windows Credential Manager' : platform === 'darwin' ? 'the macOS Keychain' : 'the system keyring'
  return {
    kind: 'credential-manager',
    describe: () => `${where} (entry "${service}")`,
    get(name) {
      if (cache.has(name)) return cache.get(name)
      let value: string | undefined
      try {
        value = entry(name).getPassword() ?? undefined
      } catch {
        value = undefined
      }
      cache.set(name, value)
      return value
    },
    set(name, value) {
      try {
        entry(name).setPassword(value)
      } catch (err) {
        throw new SecretStoreError(`${where} refused to store it: ${err instanceof Error ? err.message.slice(0, 120) : 'unknown error'}`)
      }
      cache.set(name, value)
    },
    delete(name) {
      try {
        entry(name).deletePassword()
      } catch {
        /* nothing stored, or already gone */
      }
      cache.set(name, undefined)
    },
  }
}

/** An Anthropic API key as the Console issues it (sk-ant-...). Checked before it is stored, so a typo is caught at once. */
export const isPlausibleApiKey = (key: string): boolean => /^sk-ant-[A-Za-z0-9_-]{20,200}$/.test(key)
