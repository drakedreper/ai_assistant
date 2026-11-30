import { z } from 'zod'

/**
 * The room and Athena's 3D body in the web app (Wave 4). Their own switch, independent of voice: while it is off the web
 * room draws the diorama figure and the daemon's content routes (/api/content/*, VoiceRoutes.content*) answer 404.
 * The switch route needs the session cookie like every /api route and answers while the avatar is off, so it can be
 * switched back on from Settings.
 */
export const AvatarRoutes = {
  /** PUT an AvatarSettingsPatch. */
  avatarSettings: '/api/settings/avatar',
} as const

/** SettingsSnapshot.avatar: the switch. Reported only once the avatar is on or the user has set it. */
export const AvatarSettings = z.object({ enabled: z.boolean() })
export type AvatarSettings = z.infer<typeof AvatarSettings>

/** PUT /api/settings/avatar. */
export const AvatarSettingsPatch = z.object({ enabled: z.boolean() }).strict()
export type AvatarSettingsPatch = z.infer<typeof AvatarSettingsPatch>
