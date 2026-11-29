import type { BrainSettings, VaultStatus } from '@ai-assistant/shared'
import { FolderGit2, Network } from 'lucide-react'
import { Panel } from '../../../components/ui'
import { useSnap } from '../../../state/store'
import { SectionHeader } from './Atoms'
import { NotBuiltBadge, NotBuiltCallout, PlannedSwitchRow, ReadoutRow } from './Planned'

export interface BrainSectionData {
  /** SettingsSnapshot.brain: absent until the daemon reports it. */
  settings?: BrainSettings | undefined
  /** Snapshot.brain: the live vault's status, absent until the live vault exists. */
  status?: VaultStatus | undefined
}

/**
 * SECOND BRAIN (plan phase 5), a placeholder: the live vault (your notes as Markdown files in a folder on this PC,
 * versioned with git) is not built yet. It shows what the daemon reports, with every control disabled. Phase 5
 * replaces this file.
 */
export function BrainSectionView({ settings, status }: BrainSectionData) {
  return (
    <div className="grid gap-3" data-testid="settings-brain">
      <SectionHeader icon={Network} title="Second brain" actions={<NotBuiltBadge />}>
        A live vault: your notes as Markdown files in a folder on this PC, versioned with git, that she reads and proposes
        changes to.
      </SectionHeader>

      <NotBuiltCallout phase={5}>
        The Brain screen shows sample notes. Nothing reads or writes a folder on this PC yet. When the live vault is built
        it stays off until you pick a folder and switch it on here.
      </NotBuiltCallout>

      <Panel title="Live vault" subtitle="Off" icon={FolderGit2} area="brain">
        <div className="divide-y divide-line">
          <PlannedSwitchRow label="Live vault" hint="Read and write your notes in a folder on this PC." saved={settings?.enabled} switchLabel="Live vault" />
          <ReadoutRow label="Folder">{settings ? (settings.folder ?? 'None picked') : 'Not reported'}</ReadoutRow>
          {settings?.defaultFolder && <ReadoutRow label="Suggested folder">{settings.defaultFolder}</ReadoutRow>}
          <ReadoutRow label="Live state">{status ? `${status.state} (reported by the daemon)` : 'Off'}</ReadoutRow>
        </div>
      </Panel>
    </div>
  )
}

export function BrainSection() {
  const settings = useSnap((d) => d.settings.brain)
  const status = useSnap((d) => d.brain)
  return <BrainSectionView settings={settings} status={status} />
}
