import { AvatarRoutes, AvatarSettingsPatch, type AvatarSettings } from '@ai-assistant/shared'
import { createContentService, registerContentRoutes } from '../content'
import type { DaemonFeature, FeatureDeps } from '../features'

/**
 * The avatar feature (Wave 4), OFF by default (MIRA_AVATAR=1 or the Settings switch turns it on). It owns the content
 * routes the web room and Athena's VRM load from, independent of voice:
 *
 *   PUT /api/settings/avatar   (always)   the switch; persisted in kv `settings.avatar` (answers while off)
 *   GET /api/content, /api/content/manifest, /api/content/files/<path>   (whenOn)   src/content, unchanged
 *
 * While off the content routes answer 404 like absent routes, whatever voice is doing. Voice does not read this switch.
 */

export const AVATAR_KV = { settings: 'settings.avatar' } as const

export interface AvatarFeatureOptions {
  /** Force the switch (tests). Default: config.avatar.defaultOn. */
  enabled?: boolean
  /** The content folder (tests). Default: config.contentDir (MIRA_CONTENT_DIR or <home>/Mira/content). */
  contentDir?: string
}

export interface AvatarFeature extends DaemonFeature {
  readonly id: 'avatar'
}

export function createAvatarFeature(deps: FeatureDeps, opts: AvatarFeatureOptions = {}): AvatarFeature {
  const { store } = deps
  const defaultOn = opts.enabled ?? deps.config.avatar.defaultOn
  const content = createContentService({ contentDir: opts.contentDir ?? deps.config.contentDir })
  const stored = (): Partial<AvatarSettings> => {
    const v = store.kvGet<Partial<AvatarSettings>>(AVATAR_KV.settings)
    return v && typeof v === 'object' ? v : {}
  }
  const enabled = (): boolean => {
    const v = stored().enabled
    return typeof v === 'boolean' ? v : defaultOn
  }
  return {
    id: 'avatar',
    enabled,
    registerRoutes({ always, whenOn }) {
      always.put(AvatarRoutes.avatarSettings, async (c) => {
        let body: unknown
        try {
          body = await c.req.json()
        } catch {
          return c.json({ error: 'bad_request', message: 'Send a JSON body' }, 400)
        }
        const p = AvatarSettingsPatch.safeParse(body)
        if (!p.success) return c.json({ error: 'bad_request', message: p.error.issues[0]?.message ?? 'invalid avatar settings' }, 400)
        const next: AvatarSettings = { enabled: p.data.enabled }
        store.kvSet(AVATAR_KV.settings, next, deps.now().toISOString())
        deps.publishSettings()
        return c.json(next)
      })
      registerContentRoutes({ always, whenOn }, content)
    },
    // Present once the avatar is on or the user has set it: a fresh install's Settings are byte for byte the default ones.
    settingsFragment: () => (enabled() || store.kvGet(AVATAR_KV.settings) !== undefined ? { avatar: { enabled: enabled() } } : {}),
    start: () => undefined,
    stop: async () => undefined,
  }
}
