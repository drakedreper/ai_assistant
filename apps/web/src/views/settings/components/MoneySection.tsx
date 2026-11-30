import type { FinanceSource, MoneySettings, MoneyState } from '@ai-assistant/shared'
import { ExternalLink, Landmark, Wallet } from 'lucide-react'
import { useState } from 'react'
import { describeApiError } from '../../../api/http'
import { openAtlas, saveMoneySettings } from '../../../api/moneyClient'
import { Badge, Button, Panel } from '../../../components/ui'
import { timeAgo } from '../../../lib/format'
import { useSnap, useStore } from '../../../state/store'
import { MoneySourceBadge } from '../../money/components/MoneySourceBadge'
import { Callout, SectionHeader, SettingRow } from './Atoms'
import { ReadoutRow } from './Planned'
import { Switch } from './Switch'

export const STATE: Record<MoneyState, string> = {
  off: 'Off',
  starting: 'Starting Atlas',
  running: 'Atlas is running for Athena',
  atlas_open: 'Atlas.exe is open: close it to let Athena read Atlas',
  failed: 'Atlas could not start',
}

export interface MoneySectionData {
  /** SettingsSnapshot.money: absent until the daemon reports it (a daemon without Phase 3). */
  settings?: MoneySettings | undefined
  /** FinanceSnapshot.source: absent while Money shows sample data. */
  source?: FinanceSource | undefined
  now?: Date
  busy?: boolean
  error?: string | null
  onToggle?: (next: boolean) => void
  onOpen?: () => void
}

/**
 * MONEY (plan phase 3): the one switch that lets Mira start Atlas on this PC and read it, read-only. Where Atlas lives
 * (ATLAS_HOME) is the environment's business: this page shows whether it was found and never edits it.
 */
export function MoneySectionView({ settings, source, now = new Date(), busy = false, error = null, onToggle, onOpen }: MoneySectionData) {
  const reported = settings !== undefined
  const on = settings?.enabled === true
  const running = settings?.state === 'running'
  return (
    <div className="grid gap-3" data-testid="settings-money">
      <SectionHeader icon={Wallet} title="Money" actions={source ? <MoneySourceBadge state={source.state} updatedAt={source.updatedAt} /> : <Badge tone="neutral">Off</Badge>}>
        Your real balances, budget and positions from Atlas, read on this PC. Athena only reads Atlas: she never writes to it
        and never moves money.
      </SectionHeader>

      {!reported && (
        <Callout tone="warn" icon={Landmark} title="This daemon does not report Money">
          The Money screen shows sample numbers, and the switch below is off until the daemon is updated.
        </Callout>
      )}

      <Panel title="Atlas" subtitle={reported ? STATE[settings.state] : 'Not reported'} icon={Landmark} area="money">
        <div className="divide-y divide-line">
          <SettingRow label="Money from Atlas" hint="Start Atlas for Athena and read your numbers, read-only. Off by default; Atlas.exe must be closed first.">
            <Switch checked={on} onChange={(next) => onToggle?.(next)} label="Money from Atlas" disabled={!reported || busy || !onToggle} />
          </SettingRow>
          <ReadoutRow label="Atlas">{reported ? STATE[settings.state] : 'Not reported'}</ReadoutRow>
          <ReadoutRow label="Atlas folder" hint="Set with ATLAS_HOME in this PC's environment. It cannot be changed from this page.">
            {reported ? (settings.atlasHomeOk ? 'Found' : 'Not set up (ATLAS_HOME)') : 'Not reported'}
          </ReadoutRow>
          {settings?.lastError && <ReadoutRow label="Last problem">{settings.lastError}</ReadoutRow>}
          <ReadoutRow label="Numbers">
            {source ? (
              <>
                {source.state === 'live' ? 'Live from Atlas' : source.state === 'stale' ? 'Stale: the last good numbers' : 'Samples'}
                {source.updatedAt ? `, read ${timeAgo(source.updatedAt, now)}` : ''}
              </>
            ) : (
              'Samples'
            )}
          </ReadoutRow>
          {onOpen && (
            <SettingRow label="Atlas's own screens" hint="Opens Atlas in a new tab, only while Athena is running it.">
              <Button size="sm" variant="outline" disabled={!running || busy} onClick={onOpen}>
                <ExternalLink className="size-3.5" aria-hidden /> Open Atlas in a new tab
              </Button>
            </SettingRow>
          )}
        </div>
        {error && (
          <p role="alert" className="mt-2 rounded-lg border border-bad/30 bg-bad/10 px-3 py-2 text-[12px] text-bad">
            {error}
          </p>
        )}
      </Panel>
    </div>
  )
}

export function MoneySection() {
  const settings = useSnap((d) => d.settings.money)
  const source = useSnap((d) => d.finance.source)
  const now = useStore((s) => s.now)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const run = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await fn()
    } catch (err) {
      setError(describeApiError(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <MoneySectionView
      settings={settings}
      source={source}
      now={now}
      busy={busy}
      error={error}
      onToggle={(next) => void run(() => saveMoneySettings(next))}
      onOpen={() => void run(openAtlas)}
    />
  )
}
