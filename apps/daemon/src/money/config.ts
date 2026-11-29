import * as nodePath from 'node:path'
import { parseEnvBool } from '../configError'

/**
 * Money from Atlas (plan phase 3): WAVE 0B STUB. OFF by default: no Atlas process is started and no Atlas folder is read
 * unless MIRA_ATLAS=on is set (later also the Settings switch), and it is forced off in container mode (the sidecar is a
 * Windows process on the owner's PC; a container cannot run it). The e2e scripts and every worktree set MIRA_ATLAS=off.
 *
 * The Phase 3 builder fills in the body HERE (apps/daemon/src/money/config.ts): the ATLAS_HOME install check
 * (backend\atlas\app.py and .venv\Scripts\python.exe exist), ATLAS_DATA_DIR, and the throwaway-run overrides.
 * ATLAS_HOME comes from the environment only: no route can set it.
 */
export interface MoneyConfig {
  /** The switch until the user sets it in Settings: MIRA_ATLAS=on (or 1, true, yes) turns it on. Default false. */
  defaultOn: boolean
  /** MIRA_CONTAINER=1: Money is refused whatever MIRA_ATLAS says. */
  containerRefused: boolean
  /** ATLAS_HOME, when it is an absolute folder path for the platform. */
  atlasHome?: string
  /** Why ATLAS_HOME was not taken (one line, never the value itself). A bad ATLAS_HOME never stops the daemon. */
  atlasHomeProblem?: string
}

/** Pure function of the environment; paths follow the rules of `platform` (never the machine the test runs on). */
export function parseMoneyConfig(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): MoneyConfig {
  const p = platform === 'win32' ? nodePath.win32 : nodePath.posix
  const containerRefused = parseEnvBool(env.MIRA_CONTAINER)
  const raw = env.ATLAS_HOME?.trim()
  let atlasHome: string | undefined
  let atlasHomeProblem: string | undefined
  if (raw) {
    if (p.isAbsolute(raw)) atlasHome = p.resolve(raw)
    else atlasHomeProblem = 'ATLAS_HOME must be an absolute folder path'
  }
  return {
    defaultOn: containerRefused ? false : parseEnvBool(env.MIRA_ATLAS),
    containerRefused,
    ...(atlasHome ? { atlasHome } : {}),
    ...(atlasHomeProblem ? { atlasHomeProblem } : {}),
  }
}
