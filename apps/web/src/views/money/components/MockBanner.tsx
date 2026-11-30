import { AlertTriangle, CheckCircle2, EyeOff, ExternalLink, FlaskConical, Lock, Play, Power, Undo2 } from 'lucide-react'
import { useState } from 'react'
import { describeApiError } from '../../../api/http'
import type { MoneyRefreshResponse } from '@ai-assistant/shared'
import { handBackToAtlas, openAtlas, saveMoneySettings, startMoney } from '../../../api/moneyClient'
import { Badge, Button } from '../../../components/ui'
import { cn } from '../../../lib/cn'
import { useSnap } from '../../../state/store'
import { bannerModel, type BannerAction, type BannerModel, type BannerTone } from '../lib'
import { MoneySourceBadge } from './MoneySourceBadge'
import { Tip } from './Tip'

const TONE: Record<BannerTone, { box: string; icon: string }> = {
  ok: { box: 'border-ok/30 bg-ok/10', icon: 'bg-ok/15 text-ok' },
  warn: { box: 'border-warn/30 bg-warn/10', icon: 'bg-warn/15 text-warn' },
  bad: { box: 'border-bad/30 bg-bad/10', icon: 'bg-bad/15 text-bad' },
  neutral: { box: 'border-line bg-tint/[0.04]', icon: 'bg-tint/8 text-muted' },
}

const ICON = { ok: CheckCircle2, warn: FlaskConical, bad: AlertTriangle, neutral: FlaskConical } as const

const LABEL: Record<BannerAction, { text: string; icon: typeof Play }> = {
  start: { text: 'Start', icon: Play },
  off: { text: 'Off', icon: Power },
  handback: { text: 'Hand back to Atlas', icon: Undo2 },
  open: { text: 'Open Atlas in a new tab', icon: ExternalLink },
}

/** The banner itself (no store, no network): the model says what to show, `onAction` does it. */
export function MoneyStatusBanner({
  model,
  contractVersion,
  busy,
  error,
  onAction,
  updatedAt,
}: {
  model: BannerModel
  contractVersion: string
  busy: BannerAction | null
  error: string | null
  onAction: (a: BannerAction) => void
  updatedAt?: string | undefined
}) {
  const t = TONE[model.tone]
  const Icon = ICON[model.tone]
  return (
    <div role="status" data-testid="money-banner" data-banner={model.badge} className={cn('flex flex-wrap items-center gap-x-4 gap-y-3 rounded-2xl border px-4 py-3', t.box)}>
      <span className={cn('grid size-9 shrink-0 place-items-center rounded-xl', t.icon)}>
        <Icon className="size-[18px]" aria-hidden />
      </span>
      <div className="min-w-[220px] flex-1">
        <h2 className="flex flex-wrap items-center gap-2 text-[13px] font-semibold text-fg">
          {model.title}
          <MoneySourceBadge state={model.badge === 'Live (Atlas)' ? 'live' : model.badge === 'Stale' ? 'stale' : 'sample'} updatedAt={updatedAt} />
        </h2>
        <p className="mt-0.5 text-[12px] leading-snug text-muted">{model.body}</p>
        {error && (
          <p role="alert" className="mt-1 text-[12px] text-bad">
            {error}
          </p>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {model.actions.map((a) => {
          const { text, icon: I } = LABEL[a]
          return (
            <Button key={a} variant={a === 'start' ? 'primary' : 'outline'} size="md" disabled={busy !== null} onClick={() => onAction(a)} data-action={a}>
              <I className="size-4" aria-hidden /> {text}
            </Button>
          )
        })}
        <Tip focusable text="The contract Atlas maps onto. It has read methods only, so nothing here can move money." align="end">
          <Badge tone="neutral" className="cursor-help">
            <Lock className="size-3" aria-hidden /> v{contractVersion}, read-only
          </Badge>
        </Tip>
        <Tip focusable text="Athena reads totals and category sums. Raw transactions stay hidden until you reveal them, and every reveal is logged." align="end">
          <Badge tone="neutral" className="cursor-help">
            <EyeOff className="size-3" aria-hidden /> Athena sees aggregates only
          </Badge>
        </Tip>
      </div>
    </div>
  )
}

export interface BannerApi {
  openAtlas: () => Promise<void>
  saveMoneySettings: (enabled: boolean) => Promise<void>
  startMoney: () => Promise<MoneyRefreshResponse>
  handBackToAtlas: () => Promise<MoneyRefreshResponse>
}

/**
 * What a banner button does (daemon semantics, plan phase 3): Start switches Money on when it is off, and when it is already
 * on asks the daemon to start Atlas again (the only relaunch after Atlas.exe held it); Hand back stops Mira's Atlas but
 * leaves Money on with the last numbers; Off switches Money off. Answers the refusal text to show, or null.
 */
export async function runBannerAction(a: BannerAction, enabled: boolean, api: BannerApi): Promise<string | null> {
  if (a === 'open') {
    await api.openAtlas()
    return null
  }
  if (a === 'off') {
    await api.saveMoneySettings(false)
    return null
  }
  if (a === 'handback') {
    const r = await api.handBackToAtlas()
    return r.accepted ? null : (r.reason ?? 'Atlas could not be handed back.')
  }
  if (!enabled) {
    await api.saveMoneySettings(true)
    return null
  }
  const r = await api.startMoney()
  return r.accepted ? null : (r.reason ?? 'Atlas did not start.')
}

/** Where the Money numbers come from, and the controls (runBannerAction): Start, Hand back, Off, and Open for Atlas's own screens. */
export function MockBanner() {
  const f = useSnap((d) => d.finance)
  const settings = useSnap((d) => d.settings.money)
  const [busy, setBusy] = useState<BannerAction | null>(null)
  const [error, setError] = useState<string | null>(null)
  const model = bannerModel(f.source, settings, f.connected)

  const onAction = async (a: BannerAction) => {
    setBusy(a)
    setError(null)
    try {
      // the daemon answers with a new snapshot over the socket
      setError(await runBannerAction(a, settings?.enabled ?? false, { openAtlas, saveMoneySettings, startMoney, handBackToAtlas }))
    } catch (err) {
      setError(describeApiError(err))
    } finally {
      setBusy(null)
    }
  }

  return <MoneyStatusBanner model={model} contractVersion={f.contractVersion} busy={busy} error={error} onAction={(a) => void onAction(a)} updatedAt={f.source?.updatedAt} />
}
