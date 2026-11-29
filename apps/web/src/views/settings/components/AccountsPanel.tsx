import type { CommsAccount } from '@ai-assistant/shared'
import { Check, Copy, LogIn, LogOut, Mail } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { connectAccount, disconnectAccount, saveAccountClient, type Provider } from '../../../api/commsClient'
import { describeApiError } from '../../../api/http'
import { Badge, Button, Panel, type Tone } from '../../../components/ui'
import { timeAgo } from '../../../lib/format'
import { useSnap, useStore } from '../../../state/store'
import { INPUT_CLS } from './Atoms'

const FIELD = INPUT_CLS.replace('w-full ', '')

const STATE: Record<CommsAccount['state'], { text: string; tone: Tone }> = {
  not_configured: { text: 'Not set up', tone: 'neutral' },
  needs_signin: { text: 'Ready to sign in', tone: 'info' },
  connected: { text: 'Connected', tone: 'ok' },
  error: { text: 'Sync problem', tone: 'warn' },
}

const INFO: Record<Provider, { name: string; what: string; steps: string[] }> = {
  google: {
    name: 'Google (Gmail and Calendar)',
    what: 'Reads your inbox and calendar, and saves reply drafts. Never sends.',
    steps: [
      'Google Cloud console: create a project, enable the Gmail API and the Google Calendar API.',
      'OAuth consent screen: External, add yourself as a test user, then "Publish app" if Google allows it (in Testing you sign in again every 7 days).',
      'Credentials: Create OAuth client ID, type "Desktop app". Copy the client ID and the client secret here.',
      'At sign-in, "Read your email messages" is required; drafts and calendar are optional.',
    ],
  },
  microsoft: {
    name: 'Microsoft (Outlook.com mail and calendar)',
    what: 'Reads your inbox and calendar, and saves reply drafts. Never sends.',
    steps: [
      'Azure portal: App registrations, New registration, "Personal Microsoft accounts only".',
      'Authentication: add platform "Mobile and desktop applications", custom redirect URI http://localhost/oauth/microsoft/callback (no port).',
      'API permissions: Microsoft Graph delegated User.Read, Mail.ReadWrite, Calendars.Read, offline_access. Copy the Application (client) ID here.',
    ],
  },
}

/** Settings, Integrations: connect Gmail and Outlook.com with your own app registrations (docs/ACCOUNTS-SETUP.md). */
export function AccountsPanel() {
  const accounts = useSnap((d) => d.comms?.accounts)
  if (!accounts) return null
  return (
    <Panel title="Mail and calendar accounts" subtitle="Your own app registrations; tokens stay in Windows Credential Manager" icon={Mail} area="life">
      <div className="flex flex-col gap-4">
        {accounts.map((a) => (
          <AccountRow key={a.provider} a={a} />
        ))}
      </div>
    </Panel>
  )
}

function AccountRow({ a }: { a: CommsAccount }) {
  const now = useStore((s) => s.now)
  const info = INFO[a.provider]
  const [clientId, setClientId] = useState('')
  const [secret, setSecret] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [showSteps, setShowSteps] = useState(a.state === 'not_configured')

  const run = async (name: string, fn: () => Promise<void>) => {
    setBusy(name)
    setError(null)
    try {
      await fn()
    } catch (err) {
      setError(describeApiError(err))
    } finally {
      setBusy(null)
    }
  }
  const saveClient = async (e: FormEvent) => {
    e.preventDefault()
    await run('client', async () => {
      await saveAccountClient(a.provider, clientId, a.provider === 'google' ? secret : undefined)
      setClientId('')
      setSecret('')
    })
  }
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(a.redirectUri)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      /* the address is visible to copy by hand */
    }
  }
  const st = STATE[a.state]

  return (
    <section aria-labelledby={`acct-${a.provider}`} className="rounded-xl border border-line bg-tint/[0.02] p-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={`acct-${a.provider}`} className="text-[13.5px] font-semibold text-fg">
          {info.name}
        </h3>
        <Badge tone={st.tone}>{st.text}</Badge>
        {a.email && <span className="text-[12px] text-muted">{a.email}</span>}
        <span className="ml-auto flex gap-1.5">
          {(a.state === 'needs_signin' || a.state === 'error') && (
            <Button variant="primary" size="sm" disabled={busy !== null} onClick={() => void run('connect', () => connectAccount(a.provider))}>
              <LogIn className="size-3.5" aria-hidden /> Sign in
            </Button>
          )}
          {(a.state === 'connected' || a.state === 'error') && (
            <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => void run('disconnect', () => disconnectAccount(a.provider))}>
              <LogOut className="size-3.5" aria-hidden /> Sign out
            </Button>
          )}
        </span>
      </div>
      <p className="mt-1 text-[12px] text-muted">{info.what}</p>
      {a.permissions && (!a.permissions.drafts || !a.permissions.calendar) && (
        <p className="mt-1 text-[12px] text-faint">
          {[!a.permissions.drafts && 'Drafts off', !a.permissions.calendar && 'Calendar off'].filter(Boolean).join(' · ')}: left unticked at sign-in. Sign in again and tick them to turn them on.
        </p>
      )}
      {a.lastSync && <p className="mt-0.5 text-[11.5px] text-faint">Last synced {timeAgo(a.lastSync, now)}.</p>}
      {a.error && <p className="mt-1 text-[12px] text-warn">{a.error}</p>}

      <div className="mt-2 flex flex-wrap items-center gap-2 text-[12px]">
        <span className="text-faint">{a.provider === 'google' ? 'Sign-in returns to (nothing to register for a Desktop app client):' : 'Sign-in returns to:'}</span>
        <code className="rounded bg-tint/6 px-1.5 py-0.5 font-mono text-[11.5px] text-fg">{a.redirectUri}</code>
        <Button size="xs" variant="ghost" onClick={() => void copy()} aria-label="Copy the redirect address">
          {copied ? <Check className="size-3" aria-hidden /> : <Copy className="size-3" aria-hidden />}
        </Button>
        {a.provider === 'microsoft' && <span className="text-[11.5px] text-faint">(register it in Azure without the port: http://localhost/oauth/microsoft/callback)</span>}
      </div>

      <form onSubmit={(e) => void saveClient(e)} className="mt-2 flex flex-wrap gap-2">
        <input className={`${FIELD} min-w-[220px] flex-[2] font-mono`} placeholder={a.clientIdSet ? 'Replace the client ID' : a.provider === 'google' ? 'Client ID' : 'Application (client) ID'} value={clientId} onChange={(e) => setClientId(e.target.value)} aria-label={`${info.name} client id`} maxLength={200} spellCheck={false} />
        {a.provider === 'google' && (
          <input className={`${FIELD} min-w-[160px] flex-1 font-mono`} type="password" autoComplete="off" placeholder={a.clientIdSet ? 'Client secret (kept)' : 'Client secret'} value={secret} onChange={(e) => setSecret(e.target.value)} aria-label="Google client secret" maxLength={200} />
        )}
        <Button type="submit" variant="outline" disabled={busy !== null || clientId.trim().length < 8 || (a.provider === 'google' && !a.clientIdSet && secret.trim().length < 8)}>
          Save
        </Button>
        <Button variant="ghost" onClick={() => setShowSteps((v) => !v)}>
          {showSteps ? 'Hide steps' : 'How to get these'}
        </Button>
      </form>
      {showSteps && (
        <ol className="mt-2 list-decimal space-y-1 pl-5 text-[12px] text-muted">
          {info.steps.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ol>
      )}
      {error && (
        <p role="alert" className="mt-2 rounded-lg border border-bad/30 bg-bad/10 px-3 py-2 text-[12px] text-bad">
          {error}
        </p>
      )}
    </section>
  )
}
