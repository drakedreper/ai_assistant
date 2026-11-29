import { useEffect } from 'react'
import { useApiUi } from './api'
import { LoginScreen } from './layout/LoginScreen'
import { Shell } from './layout/Shell'
import { useStore } from './state/store'

export default function App() {
  const ready = useStore((s) => s.ready)
  const init = useStore((s) => s.init)
  const { loginRequired } = useApiUi()
  useEffect(() => { void init() }, [init])
  // A daemon is running but this browser is not signed in: the login screen, not the mockup.
  if (loginRequired) return <LoginScreen />
  if (!ready) {
    return <div className="grid h-full place-items-center text-sm text-muted">Waking Mira up…</div>
  }
  return <Shell />
}
