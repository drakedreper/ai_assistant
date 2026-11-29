import { parseEnvBool, parseEnvInteger } from '../configError'

/**
 * Background jobs (plan phase 6). OFF by default: no job is scheduled unless MIRA_JOBS=1 is set, and even then a job that
 * calls Claude needs the user's own permission in Settings (jobMayUseClaude in @ai-assistant/shared).
 */
export interface JobsConfig {
  /** The switch until the user sets it in Settings: MIRA_JOBS=1 turns it on. Default false. */
  defaultOn: boolean
  /** JOBS_TICK_SECONDS: how often the scheduler looks for due jobs. */
  tickMs: number
  /** JOBS_MAX_RUN_MINUTES: a run is aborted after this long. */
  maxRunMs: number
}

/** Pure function of the environment. `platform` is unused today; every feature parser takes the same two arguments. */
export function parseJobsConfig(env: NodeJS.ProcessEnv, _platform: NodeJS.Platform): JobsConfig {
  return {
    defaultOn: parseEnvBool(env.MIRA_JOBS),
    tickMs: parseEnvInteger('JOBS_TICK_SECONDS', env.JOBS_TICK_SECONDS, 60, 5, 3600) * 1000,
    maxRunMs: parseEnvInteger('JOBS_MAX_RUN_MINUTES', env.JOBS_MAX_RUN_MINUTES, 10, 1, 120) * 60_000,
  }
}
