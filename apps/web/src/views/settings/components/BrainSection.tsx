import type { BrainJobKind, BrainSettings, VaultStatus } from '@ai-assistant/shared'
import { FolderGit2, Network, Play, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { useApiMode } from '../../../api'
import { describeBrainError, reindexBrain, runBrainJob, saveBrainSettings } from '../../../api/brainClient'
import { Badge, Button, Panel, type Tone } from '../../../components/ui'
import { timeAgo } from '../../../lib/format'
import { useSnap, useStore } from '../../../state/store'
import { Callout, INPUT_CLS, SectionHeader, SettingRow } from './Atoms'
import { ReadoutRow } from './Planned'
import { Switch } from './Switch'

export interface BrainSectionData {
  /** SettingsSnapshot.brain: absent until the daemon reports it. */
  settings?: BrainSettings | undefined
  /** Snapshot.brain: the live vault's status, absent until the live vault exists. */
  status?: VaultStatus | undefined
  /** Daemon mode. False in the mockup, where nothing can be saved. */
  canEdit?: boolean | undefined
  now?: Date | undefined
  actions?: BrainSectionActions | undefined
}

export interface BrainSectionActions {
  save: (patch: { enabled?: boolean; folder?: string }) => Promise<void>
  reindex: () => Promise<number>
  runJob: (kind: BrainJobKind) => Promise<{ accepted: boolean; reason?: string }>
}

const REAL_ACTIONS: BrainSectionActions = { save: saveBrainSettings, reindex: reindexBrain, runJob: runBrainJob }

const STATE_LABEL: Record<VaultStatus['state'], { text: string; tone: Tone }> = {
  off: { text: 'Off', tone: 'neutral' },
  starting: { text: 'Starting', tone: 'info' },
  indexing: { text: 'Indexing', tone: 'info' },
  ready: { text: 'Ready', tone: 'ok' },
  error: { text: 'Problem', tone: 'bad' },
}

/** The memory jobs you can start by hand. The nightly dream and the weekly review may call Claude. */
export const JOBS: Array<{ kind: BrainJobKind; label: string; hint: string }> = [
  { kind: 'daily', label: 'Daily note', hint: 'Builds today\'s note from the journal, with no Claude call.' },
  { kind: 'dream', label: 'Dream', hint: 'Files the inbox and links notes. Claude may be used.' },
  { kind: 'weekly_review', label: 'Weekly review', hint: 'Looks back over the week. Claude may be used.' },
  { kind: 'triage', label: 'Triage', hint: 'Sorts the inbox into layers.' },
  { kind: 'lint', label: 'Lint', hint: 'Finds broken links and stale notes.' },
]

/**
 * SECOND BRAIN (plan phase 5): the vault switch and folder, its state, and the maintenance buttons. Off until the user
 * picks a folder and switches it on. Daemon mode only: in the mockup every control is disabled and says why. The daemon
 * answers each save with a settings update, so nothing here patches the store.
 */
export function BrainSectionView({ settings, status, canEdit = false, now = new Date(), actions = REAL_ACTIONS }: BrainSectionData) {
  const [folder, setFolder] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  const reported = settings !== undefined
  const enabled = settings?.enabled === true
  const draft = folder ?? settings?.folder ?? settings?.defaultFolder ?? ''
  const folderSaved = (settings?.folder ?? null) !== null
  const state = status?.state ?? 'off'
  const usable = canEdit && reported
  const ready = usable && enabled && state === 'ready'

  const run = async (label: string, fn: () => Promise<string | null | void>) => {
    setBusy(label)
    setError(null)
    setMessage(null)
    try {
      const done = await fn()
      if (typeof done === 'string') setMessage(done)
    } catch (err) {
      setError(describeBrainError(err))
    } finally {
      setBusy(null)
    }
  }

  const stateLabel = STATE_LABEL[state]
  return (
    <div className="grid gap-3" data-testid="settings-brain">
      <SectionHeader icon={Network} title="Second brain" actions={<Badge tone={enabled ? stateLabel.tone : 'neutral'}>{enabled ? stateLabel.text : 'Off'}</Badge>}>
        A live vault: your notes as Markdown files in a folder on this PC, versioned with git, that she reads and proposes
        changes to. It stays off until you pick a folder and switch it on.
      </SectionHeader>

      {!canEdit && (
        <Callout tone="info" icon={Network} title="Mockup">
          You are looking at sample data, so nothing here can be saved. Start the daemon and sign in to use a live vault.
        </Callout>
      )}
      {canEdit && !reported && (
        <Callout tone="warn" icon={Network} title="This daemon does not report a vault">
          The daemon did not send vault settings, so it is probably an older version. Update and restart it. Until then the Brain screen shows sample notes.
        </Callout>
      )}
      {status?.state === 'error' && (
        <Callout tone="warn" icon={Network} title="The vault has a problem">
          {status.error ?? 'The daemon reported a problem but gave no detail.'}
        </Callout>
      )}

      <Panel title="Live vault" subtitle={enabled ? 'On' : 'Off'} icon={FolderGit2} area="brain">
        <div className="divide-y divide-line">
          <SettingRow
            label="Folder"
            hint={folderSaved ? 'The vault lives here. Pick another folder to move to it (the old one is left untouched).' : 'An empty folder, or one that already holds Markdown notes.'}
          >
            <form
              className="flex w-full max-w-[420px] flex-wrap items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault()
                const value = draft.trim()
                if (value) void run('folder', async () => { await actions.save({ folder: value }); setFolder(null) })
              }}
            >
              <input
                className={`${INPUT_CLS} flex-1`}
                value={draft}
                onChange={(e) => setFolder(e.target.value)}
                disabled={!usable || busy !== null}
                aria-label="Vault folder"
                placeholder="C:\Users\you\Athena\brain"
                data-sensitive
              />
              <Button type="submit" size="sm" disabled={!usable || busy !== null || draft.trim() === '' || draft.trim() === (settings?.folder ?? '')}>
                Use this folder
              </Button>
            </form>
          </SettingRow>
          <SettingRow
            label="Live vault"
            hint={folderSaved ? 'Read and write your notes in that folder. Every change is a git commit you can undo.' : 'Pick a folder first.'}
          >
            <Switch
              checked={enabled}
              onChange={(next) => void run('switch', () => actions.save({ enabled: next }))}
              label="Live vault"
              disabled={!usable || busy !== null || (!enabled && !folderSaved)}
            />
          </SettingRow>
          <ReadoutRow label="State">{reported ? (enabled ? stateLabel.text : 'Off') : 'Not reported'}</ReadoutRow>
          {enabled && status && (
            <>
              <ReadoutRow label="Notes">{status.notes}</ReadoutRow>
              <ReadoutRow label="Commits">
                {status.commits}
                {status.lastCommitAt ? `, last ${timeAgo(status.lastCommitAt, now)}` : ''}
              </ReadoutRow>
              <ReadoutRow label="Search index">
                {status.index.state ?? 'unknown'}, {status.index.notes} notes{status.index.updatedAt ? `, built ${timeAgo(status.index.updatedAt, now)}` : ''}
              </ReadoutRow>
            </>
          )}
        </div>
        {error && (
          <p role="alert" className="mt-2 rounded-lg border border-bad/30 bg-bad/10 px-3 py-2 text-[12px] text-bad">
            {error}
          </p>
        )}
      </Panel>

      <Panel title="Maintenance" subtitle="Start a memory job now, or rebuild the search index" icon={Play} area="brain">
        {!ready && <p className="mb-2 text-[12px] text-muted">Available while the vault is on and ready.</p>}
        <ul className="grid gap-2" aria-label="Memory jobs">
          {JOBS.map((j) => (
            <li key={j.kind} className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <div className="min-w-[200px] flex-1">
                <div className="text-[13px] font-medium text-fg">{j.label}</div>
                <div className="text-[12px] text-muted">{j.hint}</div>
              </div>
              <Button
                size="xs"
                variant="outline"
                disabled={!ready || busy !== null}
                aria-label={`Run ${j.label} now`}
                onClick={() =>
                  void run(`job-${j.kind}`, async () => {
                    const r = await actions.runJob(j.kind)
                    return r.accepted ? `${j.label} started. It appears on the Memory timeline.` : `${j.label} was not started: ${r.reason ?? 'the daemon gave no reason'}.`
                  })
                }
              >
                <Play className="size-3" aria-hidden /> Run now
              </Button>
            </li>
          ))}
        </ul>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={!ready || busy !== null}
            onClick={() => void run('reindex', async () => `Index rebuilt: ${await actions.reindex()} notes.`)}
          >
            <RefreshCw className={busy === 'reindex' ? 'size-3.5 animate-spin' : 'size-3.5'} aria-hidden /> Rebuild search index
          </Button>
          <span className="text-[11.5px] text-faint">The index is derived from your files and can always be rebuilt.</span>
        </div>
        {message && (
          <p role="status" className="mt-2 text-[12px] text-muted">
            {message}
          </p>
        )}
      </Panel>
    </div>
  )
}

export function BrainSection() {
  const settings = useSnap((d) => d.settings.brain)
  const status = useSnap((d) => d.brain)
  const now = useStore((s) => s.now)
  const mode = useApiMode()
  return <BrainSectionView settings={settings} status={status} canEdit={mode === 'daemon'} now={now} />
}
