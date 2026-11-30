import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { homedir, userInfo } from 'node:os'
import * as nodePath from 'node:path'
import { resolveDataDir } from '../config'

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
 * Isolation for throwaway daemons (e2e scripts, the C# live tests, builder worktrees), so they never read, overwrite or
 * delete the owner's real entries under SECRET_SERVICE:
 *
 *  - MIRA_SECRET_SERVICE=<suffix>  files the entries under "Athena local assistant (<suffix>)" instead. The suffix is 1 to
 *                                  32 characters: letters, digits, '.', '_' and '-', starting with a letter or digit.
 *  - MIRA_SECRETS=memory           keeps them in memory only (no keyring is loaded at all). Refused in container mode
 *                                  (MIRA_CONTAINER=1): the Docker image must keep the user's secrets, not forget them.
 *
 * Anything else in either variable is refused with an error at start, never silently ignored: a typo must not fall back to
 * the real entries. Neither the values nor the suffix are secret; nothing here is logged.
 *
 * Isolation is also the DEFAULT for a daemon whose data folder is not the default one (a throwaway daemon started by hand
 * with DATA_DIR=<somewhere>, and neither variable set): its entries go under "Athena local assistant (data-<8 hex>)", where
 * the hex is the start of sha256(the resolved DATA_DIR, lower case), so each data folder keeps its own entries across runs.
 * The real install (the default data folder, or DATA_DIR set to that same folder) keeps the real name exactly. Container mode
 * (MIRA_CONTAINER=1) is unchanged: the image sets its own DATA_DIR and must keep the real name.
 */
export const SECRET_SERVICE_SUFFIX_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/

export interface SecretStoreOverrides {
  /** 'memory' for MIRA_SECRETS=memory, else 'os'. */
  mode: 'os' | 'memory'
  /** The service name the OS store files entries under (SECRET_SERVICE or SECRET_SERVICE with the suffix). */
  service: string
  /** True when either variable is set, or the data folder is not the default one: the real service name must not be opened. */
  isolated: boolean
}

/** The same switch rule as config.ts (MIRA_CONTAINER=1, true, yes or on). */
const isOn = (raw: string | undefined): boolean => !!raw && ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase())

/** Where this daemon's data lives, and where the real install keeps it (for the data-folder isolation above). */
export interface SecretStoreDataDirs {
  /** The daemon's resolved DATA_DIR (config.dataDir). */
  dataDir: string
  /** The default data folder of this machine (resolveDataDir with DATA_DIR unset). */
  defaultDataDir: string
  /** The path rules to compare with: win32 compares case-insensitively. Default process.platform. */
  platform?: NodeJS.Platform
  /** config.containerMode: no data-folder isolation in container mode (MIRA_CONTAINER in the env counts as well). */
  containerMode?: boolean
}

/**
 * The service suffix for a non-default data folder ("data-<first 8 hex of sha256(resolved dataDir, lower case)>"), or
 * undefined when `dataDir` IS the default folder (resolved, case-insensitive on Windows). Exported for the tests.
 */
export function dataDirServiceSuffix(dirs: SecretStoreDataDirs): string | undefined {
  const platform = dirs.platform ?? process.platform
  const p = platform === 'win32' ? nodePath.win32 : nodePath.posix
  const fold = (s: string): string => (platform === 'win32' ? s.toLowerCase() : s)
  const dataDir = p.resolve(dirs.dataDir)
  if (fold(dataDir) === fold(p.resolve(dirs.defaultDataDir))) return undefined
  return `data-${createHash('sha256').update(dataDir.toLowerCase(), 'utf8').digest('hex').slice(0, 8)}`
}

/**
 * Reads MIRA_SECRETS and MIRA_SECRET_SERVICE. Throws SecretStoreError on a value it does not accept. With `dirs`, a daemon
 * whose data folder is not the default one is isolated even when neither variable is set (see above).
 */
export function resolveSecretStoreOverrides(env: NodeJS.ProcessEnv, baseService: string = SECRET_SERVICE, dirs?: SecretStoreDataDirs): SecretStoreOverrides {
  const rawMode = env.MIRA_SECRETS?.trim() ?? ''
  const rawSuffix = env.MIRA_SECRET_SERVICE?.trim() ?? ''
  if (rawMode !== '' && rawMode !== 'memory') {
    throw new SecretStoreError('MIRA_SECRETS accepts only "memory" (or leave it unset for the operating system\'s credential store).')
  }
  if (rawSuffix !== '' && !SECRET_SERVICE_SUFFIX_RE.test(rawSuffix)) {
    throw new SecretStoreError('MIRA_SECRET_SERVICE must be 1 to 32 letters, digits, ".", "_" or "-", starting with a letter or digit.')
  }
  const mode = rawMode === 'memory' ? 'memory' : 'os'
  if (mode === 'memory' && isOn(env.MIRA_CONTAINER)) {
    throw new SecretStoreError('MIRA_SECRETS=memory is refused in container mode (MIRA_CONTAINER=1): the container must keep secrets, not forget them.')
  }
  if (mode === 'os' && rawSuffix === '' && dirs && dirs.containerMode !== true && !isOn(env.MIRA_CONTAINER)) {
    const auto = dataDirServiceSuffix(dirs)
    if (auto) return { mode, service: `${baseService} (${auto})`, isolated: true }
  }
  return { mode, service: rawSuffix ? `${baseService} (${rawSuffix})` : baseService, isolated: mode === 'memory' || rawSuffix !== '' }
}

/**
 * The operating system's credential store. `load` replaces the module loader (tests); a loader or probe that fails gives
 * the unavailable store, so the daemon always starts.
 *
 * `env` is where MIRA_SECRETS and MIRA_SECRET_SERVICE are read (see resolveSecretStoreOverrides). It defaults to
 * process.env for the real module; a test that injects `load` reads only the `env` it passes (so a builder's shell with
 * an override set does not change what an existing fake-keyring test sees). An unaccepted value throws SecretStoreError.
 * `dataDirs` turns on the data-folder isolation (createDaemonSecretStore passes it; without it the rule does not apply).
 */
export function createOsSecretStore(
  opts: { load?: () => KeyringModule; platform?: NodeJS.Platform; service?: string; env?: NodeJS.ProcessEnv; dataDirs?: SecretStoreDataDirs } = {},
): SecretStore {
  const platform = opts.platform ?? process.platform
  const overrides = resolveSecretStoreOverrides(opts.env ?? (opts.load ? {} : process.env), opts.service ?? SECRET_SERVICE, opts.dataDirs)
  if (overrides.mode === 'memory') {
    return { ...createMemorySecretStore(), describe: () => 'In memory (MIRA_SECRETS=memory): forgotten when the daemon stops' }
  }
  // With MIRA_SECRET_SERVICE set this is "<base> (<suffix>)", never the real SECRET_SERVICE: the probe below and every
  // entry are filed under it.
  const service = overrides.service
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

/** The account's home folder (the OS user database), not the HOME or USERPROFILE variable a process can redirect. */
function accountHomedir(): string {
  try {
    return userInfo().homedir || homedir()
  } catch {
    return homedir()
  }
}

/**
 * The daemon's own store (app.ts, when no store is injected): the OS store with the data-folder isolation on. The default
 * data folder is worked out here from the same environment (resolveDataDir with DATA_DIR unset), so a throwaway daemon
 * with its own DATA_DIR never opens the real entries. Never logs; app.ts logs `describe()` (it names the service).
 */
export function createDaemonSecretStore(opts: {
  dataDir: string
  containerMode: boolean
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  homedir?: string
  load?: () => KeyringModule
}): SecretStore {
  const env = opts.env ?? process.env
  const platform = opts.platform ?? process.platform
  // The default folder comes from the ACCOUNT's home, not from APPDATA, XDG_DATA_HOME or HOME: a throwaway daemon that redirects
  // those to keep its data apart must not look like the real install (Credential Manager is per user, not per APPDATA).
  const defaultDataDir = resolveDataDir({ DATA_DIR: '' }, platform, opts.homedir ?? accountHomedir())
  return createOsSecretStore({
    env,
    platform,
    ...(opts.load ? { load: opts.load } : {}),
    dataDirs: { dataDir: opts.dataDir, defaultDataDir, platform, containerMode: opts.containerMode },
  })
}

/** An Anthropic API key as the Console issues it (sk-ant-...). Checked before it is stored, so a typo is caught at once. */
export const isPlausibleApiKey = (key: string): boolean => /^sk-ant-[A-Za-z0-9_-]{20,200}$/.test(key)
