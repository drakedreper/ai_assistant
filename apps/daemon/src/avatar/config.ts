import { parseEnvBool } from '../configError'

/** The avatar feature's configuration (Wave 4). OFF by default: MIRA_AVATAR=1 turns it on until the Settings switch is used. */
export interface AvatarConfig {
  /** The switch until the user sets it in Settings. Default false. */
  defaultOn: boolean
}

export function parseAvatarConfig(env: NodeJS.ProcessEnv): AvatarConfig {
  return { defaultOn: parseEnvBool(env.MIRA_AVATAR) }
}
