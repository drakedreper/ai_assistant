import type { FinanceSnapshot } from '@ai-assistant/shared'
import { ExternalLink, Landmark, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { describeApiError } from '../../../api/http'
import { openAtlas, refreshMoney } from '../../../api/moneyClient'
import { Button, Panel } from '../../../components/ui'
import { timeAgo } from '../../../lib/format'
import { useSnap, useStore } from '../../../state/store'

/** What the Atlas side is doing, in words, and what Atlas does not provide. Shown only once Atlas has been read. */
export function AtlasSectionView({
  f,
  now,
  busy,
  error,
  onOpen,
  onRefresh,
}: {
  f: Pick<FinanceSnapshot, 'source' | 'ibkr' | 'capabilities'>
  now: Date
  busy: 'open' | 'refresh' | null
  error: string | null
  onOpen: () => void
  onRefresh: () => void
}) {
  const running = f.source?.atlasState === 'running'
  const missing = [f.capabilities?.bills === false ? 'bills' : null, f.capabilities?.holdings === false ? 'positions' : null, f.capabilities?.budget === false ? 'a budget' : null].filter((x): x is string => !!x)
  return (
    <Panel
      title="Atlas"
      subtitle="Your own finance app, read by Athena and never written to"
      icon={Landmark}
      area="money"
      actions={
        <div className="flex items-center gap-2">
          <Button size="xs" variant="ghost" disabled={busy !== null || !running} onClick={onRefresh}>
            <RefreshCw className={busy === 'refresh' ? 'size-3 animate-spin' : 'size-3'} aria-hidden /> Refresh now
          </Button>
          <Button size="xs" variant="outline" disabled={busy !== null || !running} onClick={onOpen}>
            <ExternalLink className="size-3" aria-hidden /> Open Atlas in a new tab
          </Button>
        </div>
      }
    >
      <dl className="grid gap-x-6 gap-y-2 text-[12.5px] sm:grid-cols-2">
        <div>
          <dt className="text-[11px] tracking-wide text-faint uppercase">Last read from Atlas</dt>
          <dd className="text-fg">{f.source?.updatedAt ? timeAgo(f.source.updatedAt, now) : 'Not yet'}</dd>
        </div>
        <div>
          <dt className="text-[11px] tracking-wide text-faint uppercase">IBKR import (Atlas)</dt>
          <dd className="text-fg" data-testid="ibkr-sync">
            {f.ibkr?.lastSyncAt ? `${timeAgo(f.ibkr.lastSyncAt, now)}${f.ibkr.status ? `, ${f.ibkr.status}` : ''}` : f.ibkr ? 'Never synced' : 'Not reported'}
          </dd>
        </div>
      </dl>
      {f.ibkr?.error && <p className="mt-2 text-[12px] text-warn">IBKR: {f.ibkr.error}</p>}
      {missing.length > 0 && <p className="mt-2 text-[12px] text-muted">Atlas does not provide {missing.join(', ')}, so those cards say so instead of showing made-up numbers.</p>}
      {error && (
        <p role="alert" className="mt-2 text-[12px] text-bad">
          {error}
        </p>
      )}
    </Panel>
  )
}

export function AtlasSection() {
  const f = useSnap((d) => d.finance)
  const now = useStore((s) => s.now)
  const [busy, setBusy] = useState<'open' | 'refresh' | null>(null)
  const [error, setError] = useState<string | null>(null)

  const run = async (label: 'open' | 'refresh', fn: () => Promise<string | null>) => {
    setBusy(label)
    setError(null)
    try {
      setError(await fn())
    } catch (err) {
      setError(describeApiError(err))
    } finally {
      setBusy(null)
    }
  }
  return (
    <AtlasSectionView
      f={f}
      now={now}
      busy={busy}
      error={error}
      onOpen={() => void run('open', async () => { await openAtlas(); return null })}
      onRefresh={() => void run('refresh', async () => { const r = await refreshMoney(); return r.accepted ? null : (r.reason ?? 'Atlas did not refresh.') })}
    />
  )
}
