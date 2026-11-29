import type { ConnectorStatus } from '@ai-assistant/shared'
import { Bot, KeyRound, Lock, Plug, RefreshCw, ShieldCheck, Sparkles, Trash2 } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { deleteClaudeKey, discoverConnectors, saveClaudeKey, setClaudeBackend, setConnector } from '../../../api/claudeClient'
import { describeApiError } from '../../../api/http'
import { Badge, Button, Panel, type Tone } from '../../../components/ui'
import { timeAgo } from '../../../lib/format'
import { useSnap, useStore } from '../../../state/store'
import { INPUT_CLS } from './Atoms'
import { Switch } from './Switch'

const FIELD = INPUT_CLS.replace('w-full ', '')

function useAction() {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const run = async (label: string, fn: () => Promise<void>): Promise<boolean> => {
    setBusy(label)
    setError(null)
    try {
      await fn()
      return true
    } catch (err) {
      setError(describeApiError(err))
      return false
    } finally {
      setBusy(null)
    }
  }
  return { busy, error, run }
}

function ErrorLine({ error }: { error: string | null }) {
  if (!error) return null
  return (
    <p role="alert" className="mt-3 rounded-lg border border-bad/30 bg-bad/10 px-3 py-2 text-[12px] text-bad">
      {error}
    </p>
  )
}

/** Who answers: the zero-token stand-in or real Claude. Applies from the next message. */
export function BackendPanel() {
  const claude = useSnap((d) => d.settings.claude)
  const persona = useSnap((d) => d.settings.persona.name)
  const { busy, error, run } = useAction()
  if (!claude.backend) return null
  const real = claude.backend === 'sdk'
  return (
    <Panel title="Who answers" subtitle="Real Claude or the zero-token stand-in" icon={Bot}>
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1 basis-[260px]">
          <div className="flex items-center gap-2 text-[14px] font-semibold text-fg">
            {real ? 'Real Claude' : 'Zero-token stand-in'}
            <Badge tone={real ? 'ok' : 'info'}>{real ? (claude.mode === 'local-login' ? 'Your subscription' : 'API key') : 'Scripted, no network'}</Badge>
          </div>
          <p className="mt-0.5 text-[12.5px] text-muted">
            {real
              ? `${persona} thinks with Claude. Her tools and approval cards work the same as before.`
              : `${persona}'s replies are scripted. Nothing leaves this PC and nothing costs anything; good for trying the app.`}
          </p>
        </div>
        <Switch checked={real} disabled={busy !== null || claude.backendLocked === true} label="Use real Claude" onChange={(v) => void run('backend', () => setClaudeBackend(v ? 'sdk' : 'fake'))} />
      </div>
      {claude.backendLocked && (
        <p className="mt-2 flex items-center gap-1.5 text-[12px] text-faint">
          <Lock className="size-3.5" aria-hidden /> Fixed by CLAUDE_BACKEND in the environment.
        </p>
      )}
      {claude.claudeExecutable && claude.mode === 'local-login' && (
        <p className="mt-2 truncate text-[11.5px] text-faint" title={claude.claudeExecutable}>
          Uses your claude program: <span className="font-mono">{claude.claudeExecutable}</span>
        </p>
      )}
      <ErrorLine error={error} />
    </Panel>
  )
}

/** The API key: kept in the OS credential store, never shown again. Ready for when the connection moves to a key. */
export function ApiKeyPanel() {
  const info = useSnap((d) => d.settings.claude.apiKey)
  const mode = useSnap((d) => d.settings.claude.mode)
  const [key, setKey] = useState('')
  const { busy, error, run } = useAction()
  if (!info) return null
  const save = async (e: FormEvent) => {
    e.preventDefault()
    if (await run('save', () => saveClaudeKey(key.trim()))) setKey('')
  }
  const state: { text: string; tone: Tone } = info.set ? { text: info.source === 'environment' ? 'Set in the environment' : 'Saved', tone: 'ok' } : { text: 'Not set', tone: mode === 'api-key' ? 'warn' : 'neutral' }
  return (
    <Panel title="API key" subtitle={mode === 'api-key' ? 'In use: billed per token to your Anthropic account' : 'Not in use while you use your subscription; ready for later'} icon={KeyRound}>
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={state.tone}>{state.text}</Badge>
        <span className="text-[12px] text-faint">{info.store}</span>
        {info.set && info.source === 'credential-store' && (
          <Button size="xs" variant="ghost" className="ml-auto" disabled={busy !== null} onClick={() => void run('delete', deleteClaudeKey)}>
            <Trash2 className="size-3" aria-hidden /> Remove
          </Button>
        )}
      </div>
      {info.canStore && info.source !== 'environment' && (
        <form onSubmit={(e) => void save(e)} className="mt-3 flex flex-wrap gap-2">
          <input
            className={`${FIELD} min-w-[260px] flex-1 font-mono`}
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder={info.set ? 'Replace the key: sk-ant-...' : 'sk-ant-...'}
            value={key}
            onChange={(e) => setKey(e.target.value)}
            aria-label="Anthropic API key"
            maxLength={300}
          />
          <Button type="submit" variant="outline" disabled={busy !== null || key.trim().length < 20}>
            Save key
          </Button>
        </form>
      )}
      <p className="mt-2 flex items-start gap-1.5 text-[11.5px] leading-snug text-faint">
        <ShieldCheck className="mt-0.5 size-3.5 shrink-0" aria-hidden />
        The key goes to the daemon once, is kept in the credential store and never comes back to this page, the logs or the audit trail.
      </p>
      <ErrorLine error={error} />
    </Panel>
  )
}

const CONNECTOR_STATE: Record<ConnectorStatus['state'], { text: string; tone: Tone }> = {
  not_found: { text: 'Not found', tone: 'neutral' },
  available: { text: 'Available', tone: 'info' },
  needs_auth: { text: 'Needs sign-in at claude.ai', tone: 'warn' },
  failed: { text: 'Not working', tone: 'bad' },
  enabled: { text: 'On', tone: 'ok' },
}

/** claude.ai connectors she may use in chat, each with an explicit tool policy (IBKR first). */
export function ConnectorsPanel() {
  const c = useSnap((d) => d.settings.connectors)
  const now = useStore((s) => s.now)
  const { busy, error, run } = useAction()
  if (!c) return null
  return (
    <Panel
      title="claude.ai connectors"
      subtitle="Services on your claude.ai account she may use in chat"
      icon={Plug}
      actions={
        <Button size="xs" variant="ghost" disabled={busy !== null || !c.canDiscover} onClick={() => void run('discover', async () => void (await discoverConnectors()))}>
          <RefreshCw className={busy === 'discover' ? 'size-3 animate-spin' : 'size-3'} aria-hidden /> {c.discoveredAt ? 'Look again' : 'Find my connectors'}
        </Button>
      }
    >
      {!c.canDiscover && <p className="mb-3 text-[12.5px] text-muted">Connectors work only with the subscription login: they sign in through your claude.ai account.</p>}
      <ul className="flex flex-col gap-2">
        {c.items.map((item) => {
          const st = CONNECTOR_STATE[item.state]
          const canToggle = item.state === 'available' || item.state === 'enabled'
          return (
            <li key={item.key} className="rounded-xl border border-line bg-tint/[0.02] px-3 py-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[13.5px] font-semibold text-fg">{item.displayName}</span>
                <Badge tone={st.tone}>{st.text}</Badge>
                <Switch className="ml-auto" checked={item.enabled} disabled={busy !== null || !canToggle} label={`Let her use ${item.displayName}`} onChange={(v) => void run(`toggle-${item.key}`, () => setConnector(item.key, v))} />
              </div>
              <div className="mt-1.5 flex flex-wrap gap-1.5 text-[11.5px]">
                <Badge tone="ok">{item.tools.read} read freely</Badge>
                <Badge tone="warn">{item.tools.approval} need your approval</Badge>
                <Badge>
                  <Lock className="size-3" aria-hidden /> {item.tools.locked + item.tools.unknown} locked
                </Badge>
              </div>
              {item.key === 'ibkr' && <p className="mt-1.5 text-[12px] text-muted">Positions, prices and research without asking; alerts and watchlists only with your card; orders can never be placed.</p>}
              {item.note && <p className="mt-1 text-[12px] text-faint">{item.note}</p>}
            </li>
          )
        })}
      </ul>
      {c.others && c.others.length > 0 && (
        <p className="mt-3 text-[11.5px] leading-snug text-faint">
          Also on your account, not used by this app yet (no safety policy): {c.others.join(', ')}.
        </p>
      )}
      {c.discoveredAt && <p className="mt-2 text-[11px] text-faint">Last looked {timeAgo(c.discoveredAt, now)}. Changes apply from her next message.</p>}
      {c.error && <p className="mt-2 text-[12px] text-warn">Last attempt failed: {c.error}</p>}
      <p className="mt-2 flex items-start gap-1.5 text-[11.5px] leading-snug text-faint">
        <Sparkles className="mt-0.5 size-3.5 shrink-0" aria-hidden />
        Looking for connectors asks your own claude program for the list; no message is sent to the model.
      </p>
      <ErrorLine error={error} />
    </Panel>
  )
}
