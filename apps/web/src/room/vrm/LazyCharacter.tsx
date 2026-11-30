import { Component, Suspense, lazy, useState } from 'react'
import type { ReactNode } from 'react'
import { useStore } from '../../state/store'
import { Character } from '../Character'
import type { CharacterProps } from '../Character'
import { useVrmModelUrl, useVrmUrlKnown } from './modelSource'

/**
 * The avatar the Room draws: the VRM when there is one, the procedural diorama figure (the existing Character) otherwise.
 * Drop-in for <Character> (same props). Everything is off by default: until the avatar is switched on in Settings no request is
 * made, no chunk is fetched, and the diorama figure is drawn exactly as before. While the avatar is on the placeholder figure
 * is never drawn during loading: Athena appears once her model is in (cached for the page, so a remounted room shows her at
 * once). The placeholder comes back only when the content folder has no .vrm or her model cannot be loaded.
 */
const VrmCharacter = lazy(() => import('./VrmCharacter'))

class Boundary extends Component<{ children: ReactNode; onError: () => void }, { failed: boolean }> {
  override state = { failed: false }
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }
  override componentDidCatch(): void {
    this.props.onError()
  }
  override render(): ReactNode {
    return this.state.failed ? null : this.props.children
  }
}

/** True when the avatar machinery may run at all: the Settings switch "Show Athena in her room" (settings.avatar), independent of voice. */
export const avatarEnabled = (s: { data: { settings: { avatar?: { enabled?: boolean } } } | null }): boolean => s.data?.settings.avatar?.enabled === true
export const useAvatarEnabled = (): boolean => useStore(avatarEnabled)

/**
 * Whether the placeholder figure is drawn: only while the avatar is off, or when it is on but there is definitely no usable
 * model (no .vrm, or hers failed). While Athena loads nothing stands on the rug: the old fallback drew the placeholder until
 * her model was in, and every remount of the room made her blink between the two.
 */
export function showPlaceholder(s: { enabled: boolean; known: boolean; usable: boolean; showVrm: boolean }): boolean {
  if (s.showVrm) return false
  return !s.enabled || (s.known && !s.usable)
}

export function AvatarCharacter(props: CharacterProps) {
  const enabled = useAvatarEnabled()
  const url = useVrmModelUrl(enabled)
  const [ready, setReady] = useState<string | undefined>()
  const [failed, setFailed] = useState<string | undefined>()
  const known = useVrmUrlKnown(enabled)
  const usable = url !== undefined && failed !== url
  const showVrm = usable && ready === url
  return (
    <>
      {showPlaceholder({ enabled, known, usable, showVrm }) && <Character {...props} />}
      {usable && (
        <Boundary key={url} onError={() => setFailed(url)}>
          <Suspense fallback={null}>
            <VrmCharacter {...props} url={url} onReady={() => setReady(url)} onFail={() => setFailed(url)} />
          </Suspense>
        </Boundary>
      )}
    </>
  )
}
