import * as nodePath from 'node:path'
import { ConfigError, parseEnvBool } from '../configError'

/**
 * The live vault's configuration (plan phase 5). OFF by default: no folder is read, watched or written unless MIRA_BRAIN=1
 * is set (the Settings switch and folder picker come with the feature itself).
 */
export interface BrainConfig {
  /** The switch until the user sets it in Settings: MIRA_BRAIN=1 turns it on. Default false. */
  defaultOn: boolean
  /** MIRA_VAULT_DIR: a preset vault folder (absolute). Unset: none until the user picks one. */
  vaultDir?: string
}

/** Pure function of the environment; paths follow the rules of `platform` (never the machine the test runs on). */
export function parseBrainConfig(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): BrainConfig {
  const p = platform === 'win32' ? nodePath.win32 : nodePath.posix
  const raw = env.MIRA_VAULT_DIR?.trim()
  let vaultDir: string | undefined
  if (raw) {
    if (!p.isAbsolute(raw)) throw new ConfigError('MIRA_VAULT_DIR must be an absolute folder path')
    vaultDir = p.resolve(raw)
  }
  return { defaultOn: parseEnvBool(env.MIRA_BRAIN), ...(vaultDir ? { vaultDir } : {}) }
}
