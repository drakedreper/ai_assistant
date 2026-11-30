import { Component, Suspense, lazy, useState } from 'react'
import type { ReactNode } from 'react'
import { useStore } from '../../state/store'
import { Character } from '../Character'
import type { CharacterProps } from '../Character'
import { useVrmModelUrl } from './modelSource'

/**
 * The avatar the Room draws: the VRM when there is one, the procedural diorama figure (the existing Character) otherwise.
 * Drop-in for <Character> (same props). Everything is off by default: until the avatar is switched on in Settings no request is
 * made, no chunk is fetched, and the diorama figure is drawn exactly as before. The VRM chunk (three-vrm) is loaded only
 * when the daemon's content folder actually lists a .vrm, and the diorama figure stays on screen until the model is loaded;
 * if loading or drawing fails it simply stays.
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

export function AvatarCharacter(props: CharacterProps) {
  const enabled = useAvatarEnabled()
  const url = useVrmModelUrl(enabled)
  const [ready, setReady] = useState<string | undefined>()
  const [failed, setFailed] = useState<string | undefined>()
  const usable = url !== undefined && failed !== url
  const showVrm = usable && ready === url
  return (
    <>
      {!showVrm && <Character {...props} />}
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
