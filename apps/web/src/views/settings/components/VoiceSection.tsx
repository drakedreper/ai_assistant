import { VoiceRoutes, VoiceSettings as VoiceSettingsSchema, type Persona, type SttProviderId, type TtsProviderId, type VoiceServiceHealth, type VoiceSettings, type VoiceSettingsPatch, type VoiceStatus } from '@ai-assistant/shared'
import { AudioLines, Mic } from 'lucide-react'
import { useState } from 'react'
import { useApiMode } from '../../../api'
import { apiCall, describeApiError } from '../../../api/http'
import { Badge, Panel, type Tone } from '../../../components/ui'
import { useSnap } from '../../../state/store'
import { Callout, SectionHeader, SettingRow } from './Atoms'
import { ReadoutRow } from './Planned'
import { Switch } from './Switch'

const TTS: Record<TtsProviderId, string> = { zonos: 'ZONOS3, on this PC', kokoro: 'Kokoro, on this PC', off: 'Off' }
const STT: Record<SttProviderId, string> = { whisper: 'Whisper, on this PC', off: 'Off' }
const HEALTH: Record<VoiceServiceHealth['state'], { text: string; tone: Tone }> = {
  off: { text: 'Off', tone: 'neutral' },
  starting: { text: 'Not checked yet', tone: 'info' },
  ok: { text: 'Running', tone: 'ok' },
  down: { text: 'Not running', tone: 'bad' },
}

export interface VoiceSectionData {
  /** SettingsSnapshot.voice: absent until the daemon reports it. */
  settings?: VoiceSettings | undefined
  /** Her voice in the persona (push-to-talk, hands-free, fillers). */
  persona: Persona['voice']
  /** Snapshot.voice: the live loop's status, absent until voice exists. */
  status?: VoiceStatus | undefined
  /** Daemon mode. False in the mockup, where nothing can be saved. */
  canEdit?: boolean | undefined
  save?: ((patch: VoiceSettingsPatch) => Promise<void>) | undefined
}

/** PUT /api/settings/voice. The daemon answers with a settings update over the WebSocket, so nothing here patches the store. */
export async function saveVoiceSettings(patch: VoiceSettingsPatch): Promise<void> {
  VoiceSettingsSchema.partial().parse(patch)
  await apiCall('PUT', VoiceRoutes.voiceSettings, patch)
}

function Health({ h }: { h: (VoiceServiceHealth & { provider: string }) | undefined }) {
  if (!h) return <>Not reported</>
  const l = HEALTH[h.state]
  return (
    <span className="inline-flex items-center gap-2">
      <Badge tone={l.tone}>{l.text}</Badge>
      {h.detail && <span className="text-faint">{h.detail}</span>}
    </span>
  )
}

/**
 * VOICE (plan phase 4): the switch, who hears you (speech to text on this PC, or off) and the health of the local servers.
 * Off by default. Push-to-talk only: hold the mic button, or Space while not typing; hands-free listening stays off.
 */
export function VoiceSectionView({ settings, persona, status, canEdit = false, save = saveVoiceSettings }: VoiceSectionData) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const reported = settings !== undefined
  const on = settings?.enabled === true
  const usable = canEdit && reported
  // The daemon reports voice settings only once voice was switched on (or saved) once, so a fresh daemon reports none: the
  // switch must still work there, or voice could never be turned on from here. The other controls wait for the report.
  const canSwitch = canEdit

  const run = async (patch: VoiceSettingsPatch) => {
    setBusy(true)
    setError(null)
    try {
      await save(patch)
    } catch (err) {
      setError(describeApiError(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="grid gap-3" data-testid="settings-voice">
      <SectionHeader icon={Mic} title="Voice" actions={<Badge tone={on ? 'ok' : 'neutral'}>{on ? 'On' : 'Off'}</Badge>}>
        Talk to her and hear her answer, with speech recognised and spoken on this PC.
      </SectionHeader>

      {!canEdit && (
        <Callout tone="info" icon={Mic} title="Mockup">
          Voice needs the daemon. Here the mic button is a demo that sends a canned question.
        </Callout>
      )}
      {canEdit && !reported && (
        <Callout tone="info" icon={Mic} title="Not reported by this daemon">
          Voice is off. Switch the voice loop on to start; the other choices appear once it is on.
        </Callout>
      )}
      {error && (
        <Callout tone="warn" icon={Mic} title="Not saved">
          {error}
        </Callout>
      )}

      <Panel title="Voice service" subtitle={on ? 'On' : 'Off'} icon={AudioLines} area="life">
        <div className="divide-y divide-line">
          <SettingRow label="Voice loop" hint="Speech to text and text to speech, both on this PC. Nothing listens until you hold the mic.">
            <Switch checked={on} onChange={(next) => void run({ enabled: next })} label="Voice loop" disabled={!canSwitch || busy} />
          </SettingRow>
          <SettingRow label="Hearing you" hint="Speech to text: the local Whisper server (docker/stt/compose.yml).">
            <select
              aria-label="Speech to text"
              value={settings?.stt ?? 'whisper'}
              disabled={!usable || busy}
              onChange={(e) => void run({ stt: e.target.value as SttProviderId })}
              className="h-9 rounded-lg border border-line-strong bg-sink/25 px-2 text-[13px] text-fg disabled:opacity-50"
            >
              {(Object.keys(STT) as SttProviderId[]).map((id) => (
                <option key={id} value={id}>
                  {STT[id]}
                </option>
              ))}
            </select>
          </SettingRow>
          <ReadoutRow label="Speech-to-text server">
            <Health h={on ? status?.stt : undefined} />
          </ReadoutRow>
          <ReadoutRow label="Her voice" hint="Text to speech.">
            {settings ? TTS[settings.tts] : 'Not reported'}
          </ReadoutRow>
          <ReadoutRow label="Speech server">
            <Health h={on ? status?.tts : undefined} />
          </ReadoutRow>
          <ReadoutRow label="How you talk" hint="Hands-free listening is off; it is not offered yet.">
            {persona.handsFree === true ? 'Push-to-talk (hands-free is saved but not used)' : 'Push-to-talk: hold the mic button, or Space while not typing'}
          </ReadoutRow>
          <ReadoutRow label="Live state">{on && status ? status.state : 'Off'}</ReadoutRow>
        </div>
      </Panel>
      <p className="px-1 text-[11.5px] text-faint">
        Audio is never stored or logged. What you say arrives in chat as a voice message, kept like a typed one.
      </p>
    </div>
  )
}

export function VoiceSection() {
  const settings = useSnap((d) => d.settings.voice)
  const persona = useSnap((d) => d.settings.persona.voice)
  const status = useSnap((d) => d.voice)
  const mode = useApiMode()
  return <VoiceSectionView settings={settings} persona={persona} status={status} canEdit={mode === 'daemon'} />
}
