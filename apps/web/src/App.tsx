import { useEffect } from 'react'
import { useApiUi } from './api'
import { useVoiceOutputOnGesture } from './chat/voice'
import { LoginScreen } from './layout/LoginScreen'
import { Shell } from './layout/Shell'
import { useStore } from './state/store'

export default function App() {
  const ready = useStore((s) => s.ready)
  const init = useStore((s) => s.init)
  const { loginRequired } = useApiUi()
  useEffect(() => { void init() }, [init])
  // voice on: the first click or key press opens her voice, so typed replies are spoken too
  useVoiceOutputOnGesture()
  // A daemon is running but this browser is not signed in: the login screen, not the mockup.
  if (loginRequired) return <LoginScreen />
  if (!ready) {
    return <div className="grid h-full place-items-center text-sm text-muted">Waking Athena up…</div>
  }
  return <Shell />
}
