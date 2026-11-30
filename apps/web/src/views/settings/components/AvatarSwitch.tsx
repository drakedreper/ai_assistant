import { AvatarRoutes, type AvatarSettings, type AvatarSettingsPatch } from '@ai-assistant/shared'
import { Box } from 'lucide-react'
import { useState } from 'react'
import { useApiMode } from '../../../api'
import { apiCall, describeApiError } from '../../../api/http'
import { Panel } from '../../../components/ui'
import { useSnap } from '../../../state/store'
import { Callout, SettingRow } from './Atoms'
import { Switch } from './Switch'

/** PUT /api/settings/avatar. The daemon answers with a settings update over the WebSocket, so nothing here patches the store. */
export async function saveAvatarSettings(patch: AvatarSettingsPatch): Promise<void> {
  await apiCall('PUT', AvatarRoutes.avatarSettings, patch)
}

export interface AvatarSwitchData {
  /** SettingsSnapshot.avatar: absent until the switch was used (or the daemon started with MIRA_AVATAR=1). */
  settings?: AvatarSettings | undefined
  /** Daemon mode. False in the mockup, where nothing can be saved. */
  canEdit?: boolean | undefined
  save?: ((patch: AvatarSettingsPatch) => Promise<void>) | undefined
}

/** "Show Athena in her room": the 3D living room and her VRM in the web room, independent of voice. Off by default. */
export function AvatarSwitchView({ settings, canEdit = false, save = saveAvatarSettings }: AvatarSwitchData) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const on = settings?.enabled === true
  const run = async (enabled: boolean) => {
    setBusy(true)
    setError(null)
    try {
      await save({ enabled })
    } catch (err) {
      setError(describeApiError(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Panel title="Her room" subtitle={on ? 'On' : 'Off'} icon={Box} area="world">
      {error && (
        <Callout tone="warn" icon={Box} title="Not saved">
          {error}
        </Callout>
      )}
      <SettingRow
        className="py-0"
        label="Show Athena in her room"
        hint={canEdit ? 'Loads the 3D living room and her model from your content folder. Off, the room draws the simple figure. Independent of voice.' : 'Needs the daemon: the models are served from your content folder.'}
      >
        <Switch checked={on} onChange={(next) => void run(next)} label="Show Athena in her room" disabled={!canEdit || busy} />
      </SettingRow>
    </Panel>
  )
}

export function AvatarSwitch() {
  const settings = useSnap((d) => d.settings.avatar)
  const mode = useApiMode()
  return <AvatarSwitchView settings={settings} canEdit={mode === 'daemon'} />
}
