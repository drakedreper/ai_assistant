import type { FinanceSource, MoneySettings, MoneyState } from '@ai-assistant/shared'
import { Landmark, Wallet } from 'lucide-react'
import { Panel } from '../../../components/ui'
import { useSnap } from '../../../state/store'
import { SectionHeader } from './Atoms'
import { NotBuiltBadge, NotBuiltCallout, PlannedSwitchRow, ReadoutRow } from './Planned'

const STATE: Record<MoneyState, string> = {
  off: 'Off',
  starting: 'Starting Atlas',
  running: 'Atlas is running for Mira',
  atlas_open: 'Atlas.exe is open: close it to let Mira read Atlas',
  failed: 'Atlas could not start',
}

export interface MoneySectionData {
  /** SettingsSnapshot.money: absent until the daemon reports it. */
  settings?: MoneySettings | undefined
  /** FinanceSnapshot.source: absent while Money shows sample data. */
  source?: FinanceSource | undefined
}

/**
 * MONEY (plan phase 3), a placeholder: reading your real numbers from Atlas (started by Mira on this PC, read-only) is not
 * built yet. It shows what the daemon reports, with every control disabled. Phase 3 replaces this file
 * (apps/web/src/views/settings/components/MoneySection.tsx).
 */
export function MoneySectionView({ settings, source }: MoneySectionData) {
  return (
    <div className="grid gap-3" data-testid="settings-money">
      <SectionHeader icon={Wallet} title="Money" actions={<NotBuiltBadge />}>
        Your real balances, budget and positions from Atlas, read on this PC. Mira only reads Atlas: she never writes to it
        and never moves money.
      </SectionHeader>

      <NotBuiltCallout phase={3}>
        The Money screen shows sample numbers. Nothing starts or reads Atlas yet. When this is built it stays off until you
        switch it on here, and the Atlas folder comes from the ATLAS_HOME setting on this PC, never from this page.
      </NotBuiltCallout>

      <Panel title="Atlas" subtitle="Off" icon={Landmark} area="money">
        <div className="divide-y divide-line">
          <PlannedSwitchRow label="Money from Atlas" hint="Start Atlas for Mira and read your numbers, read-only." saved={settings?.enabled} switchLabel="Money from Atlas" />
          <ReadoutRow label="Atlas">{settings ? STATE[settings.state] : 'Not reported'}</ReadoutRow>
          <ReadoutRow label="Atlas folder">{settings ? (settings.atlasHomeOk ? 'Found' : 'Not set up (ATLAS_HOME)') : 'Not reported'}</ReadoutRow>
          {settings?.lastError && <ReadoutRow label="Last problem">{settings.lastError}</ReadoutRow>}
          <ReadoutRow label="Numbers">{source ? `${source.state} (reported by the daemon)` : 'Samples'}</ReadoutRow>
        </div>
      </Panel>
    </div>
  )
}

export function MoneySection() {
  const settings = useSnap((d) => d.settings.money)
  const source = useSnap((d) => d.finance.source)
  return <MoneySectionView settings={settings} source={source} />
}
