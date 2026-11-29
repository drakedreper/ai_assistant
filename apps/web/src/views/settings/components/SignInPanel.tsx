import { Fingerprint, KeyRound, LogOut, SquareTerminal, Trash2 } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { deletePasskey, onPasskeyOrigin, registerPasskey, setPassword, signOut, unlockTerminals } from '../../../api/authClient'
import { describeApiError } from '../../../api/http'
import { Badge, Button, Panel } from '../../../components/ui'
import { timeAgo } from '../../../lib/format'
import { useSnap, useStore } from '../../../state/store'
import { INPUT_CLS } from './Atoms'

const FIELD = INPUT_CLS.replace('w-full ', '')

/** Settings, Privacy: the app password, Windows Hello passkeys, unlocking terminals and signing out (daemon mode). */
export function SignInPanel() {
  const auth = useSnap((d) => d.settings.auth)
  const now = useStore((s) => s.now)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [ok, setOk] = useState<string | null>(null)
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [repeat, setRepeat] = useState('')
  const [label, setLabel] = useState('')
  const [unlockPw, setUnlockPw] = useState('')
  const [passkeyPw, setPasskeyPw] = useState('')
  if (!auth) return null

  const run = async (name: string, fn: () => Promise<void>, done?: string): Promise<boolean> => {
    setBusy(name)
    setError(null)
    setOk(null)
    try {
      await fn()
      if (done) setOk(done)
      return true
    } catch (err) {
      setError(describeApiError(err))
      return false
    } finally {
      setBusy(null)
    }
  }

  const savePassword = async (e: FormEvent) => {
    e.preventDefault()
    if (next !== repeat) {
      setError('The two new passwords are not the same.')
      return
    }
    if (await run('password', () => setPassword(next, auth.passwordSet ? current : undefined), auth.passwordSet ? 'Password changed.' : 'Password set. Next time, sign in with it.')) {
      setCurrent('')
      setNext('')
      setRepeat('')
    }
  }

  const unlock = async (e: FormEvent) => {
    e.preventDefault()
    if (await run('unlock', () => unlockTerminals(unlockPw), 'Terminals unlocked for this browser.')) setUnlockPw('')
  }

  const here = onPasskeyOrigin(auth)

  return (
    <Panel title="Sign-in" subtitle="Your password, Windows Hello, and this browser's session" icon={KeyRound}>
      <section aria-labelledby="pw-h" className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <h3 id="pw-h" className="text-[13px] font-semibold text-fg">
            Password
          </h3>
          <Badge tone={auth.passwordSet ? 'ok' : 'warn'}>{auth.passwordSet ? 'Set' : 'Not set: only the console link signs in'}</Badge>
        </div>
        <form onSubmit={(e) => void savePassword(e)} className="flex flex-wrap gap-2">
          {auth.passwordSet && (
            <input className={`${FIELD} min-w-[180px] flex-1`} type="password" autoComplete="current-password" placeholder="Current password" value={current} onChange={(e) => setCurrent(e.target.value)} aria-label="Current password" maxLength={256} />
          )}
          <input className={`${FIELD} min-w-[180px] flex-1`} type="password" autoComplete="new-password" placeholder="New password (8+ characters)" value={next} onChange={(e) => setNext(e.target.value)} aria-label="New password" maxLength={256} />
          <input className={`${FIELD} min-w-[180px] flex-1`} type="password" autoComplete="new-password" placeholder="Repeat it" value={repeat} onChange={(e) => setRepeat(e.target.value)} aria-label="Repeat the new password" maxLength={256} />
          <Button type="submit" variant="outline" disabled={busy !== null || next.length < 8 || repeat.length === 0 || (auth.passwordSet && current.length === 0)}>
            {auth.passwordSet ? 'Change' : 'Set password'}
          </Button>
        </form>
      </section>

      <section aria-labelledby="pk-h" className="mt-5 flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <h3 id="pk-h" className="text-[13px] font-semibold text-fg">
            Windows Hello
          </h3>
          <Badge tone={auth.passkeys.length ? 'ok' : 'neutral'}>{auth.passkeys.length ? `${auth.passkeys.length} passkey${auth.passkeys.length === 1 ? '' : 's'}` : 'None'}</Badge>
        </div>
        {auth.passkeys.length > 0 && (
          <ul className="flex flex-col gap-1">
            {auth.passkeys.map((k) => (
              <li key={k.id} className="flex items-center gap-2 rounded-lg border border-line bg-tint/[0.02] px-3 py-1.5 text-[12.5px]">
                <Fingerprint className="size-3.5 text-mira" aria-hidden />
                <span className="min-w-0 flex-1 truncate text-fg">{k.label}</span>
                <span className="text-[11px] text-faint">{k.lastUsedAt ? `used ${timeAgo(k.lastUsedAt, now)}` : `added ${timeAgo(k.createdAt, now)}`}</span>
                <Button size="xs" variant="ghost" aria-label={`Remove passkey ${k.label}`} disabled={busy !== null || passkeyPw.length === 0} title={passkeyPw ? undefined : 'Type your password below first'} onClick={() => void run('del', () => deletePasskey(k.id, passkeyPw), 'Passkey removed.').then((r) => r && setPasskeyPw(''))}>
                  <Trash2 className="size-3" aria-hidden />
                </Button>
              </li>
            ))}
          </ul>
        )}
        {here ? (
          <div className="flex flex-wrap gap-2">
            <input className={`${FIELD} min-w-[160px] flex-1`} placeholder="Name it, e.g. Desktop PC" value={label} onChange={(e) => setLabel(e.target.value)} aria-label="Passkey name" maxLength={60} />
            <Button variant="outline" disabled={busy !== null || !auth.passwordSet || passkeyPw.length === 0} onClick={() => void run('add', () => registerPasskey(label || 'Windows Hello', passkeyPw), 'Passkey added. Use Windows Hello on the sign-in screen.').then((r) => r && (setLabel(''), setPasskeyPw('')))}>
              <Fingerprint className="size-3.5" aria-hidden /> Add Windows Hello
            </Button>
          </div>
        ) : (
          <p className="text-[12px] text-faint">
            Passkeys work at{' '}
            <a className="text-mira underline" href={auth.passkeyOrigin}>
              {auth.passkeyOrigin}
            </a>{' '}
            (a passkey cannot belong to an IP address). Open it there to add one.
          </p>
        )}
        {auth.passwordSet && (here || auth.passkeys.length > 0) && (
          <input className={`${FIELD} min-w-[200px]`} type="password" autoComplete="current-password" placeholder="Your password (needed to add or remove a passkey)" value={passkeyPw} onChange={(e) => setPasskeyPw(e.target.value)} aria-label="Password to add or remove a passkey" maxLength={256} />
        )}
        {!auth.passwordSet && <p className="text-[12px] text-faint">Set a password first: it is the way back in if Windows Hello is not available.</p>}
      </section>

      <section aria-labelledby="tm-h" className="mt-5 flex flex-col gap-2">
        <h3 id="tm-h" className="flex items-center gap-1.5 text-[13px] font-semibold text-fg">
          <SquareTerminal className="size-3.5 text-muted" aria-hidden /> Terminals on this browser
        </h3>
        <p className="text-[12px] text-muted">After the daemon restarts, terminals need your password once more (they can run any command as you).</p>
        <form onSubmit={(e) => void unlock(e)} className="flex flex-wrap gap-2">
          <input className={`${FIELD} min-w-[200px] flex-1`} type="password" autoComplete="current-password" placeholder="Password" value={unlockPw} onChange={(e) => setUnlockPw(e.target.value)} aria-label="Password to unlock terminals" maxLength={256} />
          <Button type="submit" variant="outline" disabled={busy !== null || unlockPw.length === 0 || !auth.passwordSet}>
            Unlock terminals
          </Button>
        </form>
      </section>

      <section className="mt-5 flex flex-wrap gap-2 border-t border-line pt-4">
        <Button variant="outline" disabled={busy !== null} onClick={() => void run('out', async () => { await signOut(false); location.replace(location.pathname) })}>
          <LogOut className="size-3.5" aria-hidden /> Sign out
        </Button>
        <Button variant="ghost" disabled={busy !== null} onClick={() => void run('outall', async () => { await signOut(true); location.replace(location.pathname) })}>
          Sign out everywhere
        </Button>
      </section>

      {ok && <p className="mt-3 rounded-lg border border-ok/30 bg-ok/10 px-3 py-2 text-[12px] text-ok">{ok}</p>}
      {error && (
        <p role="alert" className="mt-3 rounded-lg border border-bad/30 bg-bad/10 px-3 py-2 text-[12px] text-bad">
          {error}
        </p>
      )}
    </Panel>
  )
}
