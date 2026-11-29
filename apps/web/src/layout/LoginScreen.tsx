import type { AuthState } from '@ai-assistant/shared'
import { Fingerprint, KeyRound, LogIn, TerminalSquare } from 'lucide-react'
import { useEffect, useState, type FormEvent } from 'react'
import { useApiUi } from '../api'
import { getAuthState, loginWithPasskey, loginWithPassword, onPasskeyOrigin } from '../api/authClient'
import { describeApiError } from '../api/http'
import { Button } from '../components/ui'

/**
 * Shown when the daemon answers but this browser is not signed in. Password, or Windows Hello when a passkey exists and the
 * page is on http://localhost (a passkey cannot belong to an IP address). Before any password exists, the way in is the
 * one-time link the daemon prints when it starts.
 */
export function LoginScreen() {
  const [state, setState] = useState<AuthState | null>(null)
  const [password, setPw] = useState('')
  const [busy, setBusy] = useState<'password' | 'passkey' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const { loginNote } = useApiUi()

  useEffect(() => {
    getAuthState().then(setState, (err: unknown) => setError(describeApiError(err)))
  }, [])

  const enter = (): void => {
    // A clean start: the app picks the daemon again, now with the session cookie.
    location.replace(location.pathname)
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!password) return
    setBusy('password')
    setError(null)
    try {
      await loginWithPassword(password)
      enter()
    } catch (err) {
      setError(describeApiError(err))
      setPw('')
    } finally {
      setBusy(null)
    }
  }

  const passkey = async () => {
    setBusy('passkey')
    setError(null)
    try {
      await loginWithPasskey()
      enter()
    } catch (err) {
      setError(describeApiError(err))
    } finally {
      setBusy(null)
    }
  }

  const passkeyHere = state ? state.passkeys > 0 && onPasskeyOrigin(state) : false
  const passkeyElsewhere = state ? state.passkeys > 0 && !onPasskeyOrigin(state) : false

  return (
    <main className="grid h-full place-items-center bg-canvas p-6">
      <div className="glass w-full max-w-[400px] p-7">
        <div className="flex items-center gap-3">
          <span className="grid size-11 place-items-center rounded-2xl bg-mira text-[18px] font-bold text-canvas" aria-hidden>
            A
          </span>
          <div>
            <h1 className="text-[18px] leading-tight font-semibold text-fg">Welcome back</h1>
            <p className="text-[12.5px] text-muted">Sign in to your assistant on this PC.</p>
          </div>
        </div>

        {loginNote && (
          <p role="status" className="mt-5 rounded-lg border border-warn/30 bg-warn/10 px-3 py-2 text-[12.5px] text-warn">
            {loginNote}
          </p>
        )}

        {state && !state.passwordSet ? (
          <div className="mt-6 flex flex-col gap-3 text-[13px] leading-relaxed text-muted">
            <p className="flex items-start gap-2">
              <TerminalSquare className="mt-0.5 size-4 shrink-0 text-mira" aria-hidden />
              <span>
                First time here: open the sign-in link printed in the daemon&apos;s window (it starts with <span className="font-mono text-fg">http://127.0.0.1</span> and works once, for 15 minutes).
              </span>
            </p>
            <p>Then set a password in Settings, Privacy, so you can sign in here next time.</p>
          </div>
        ) : (
          <form onSubmit={(e) => void submit(e)} className="mt-6 flex flex-col gap-3">
            <label className="flex flex-col gap-1.5 text-[12px] font-medium text-muted">
              Password
              <input
                type="password"
                autoComplete="current-password"
                autoFocus
                value={password}
                onChange={(e) => setPw(e.target.value)}
                maxLength={256}
                className="h-10 rounded-lg border border-line-strong bg-sink/25 px-3 text-[14px] text-fg transition focus:border-mira/60 focus:outline-none"
              />
            </label>
            <Button type="submit" variant="primary" size="md" disabled={busy !== null || password.length === 0 || state === null}>
              <LogIn className="size-4" aria-hidden /> {busy === 'password' ? 'Signing in…' : 'Sign in'}
            </Button>
            {passkeyHere && (
              <Button variant="outline" size="md" disabled={busy !== null} onClick={() => void passkey()}>
                <Fingerprint className="size-4" aria-hidden /> {busy === 'passkey' ? 'Waiting for Windows Hello…' : 'Use Windows Hello'}
              </Button>
            )}
            {passkeyElsewhere && state && (
              <p className="flex items-start gap-1.5 text-[12px] text-faint">
                <KeyRound className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                <span>
                  Windows Hello works at{' '}
                  <a className="text-mira underline" href={state.passkeyOrigin}>
                    {state.passkeyOrigin}
                  </a>
                  .
                </span>
              </p>
            )}
          </form>
        )}

        {error && (
          <p role="alert" className="mt-4 rounded-lg border border-bad/30 bg-bad/10 px-3 py-2 text-[12.5px] text-bad">
            {error}
          </p>
        )}
        <p className="mt-6 text-[11px] leading-snug text-faint">Forgot the password? Run the reset command in the app folder (see the README), then restart the daemon.</p>
      </div>
    </main>
  )
}
