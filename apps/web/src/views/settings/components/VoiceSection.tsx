import { VoiceRoutes, VoiceSettings as VoiceSettingsSchema, type Persona, type SttProviderId, type TtsProviderId, type VoiceServiceHealth, type VoiceSettings, type VoiceSettingsPatch, type VoiceStatus, VoiceSpeakersResponse } from '@ai-assistant/shared'
import { AudioLines, Mic } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api, useApiMode } from '../../../api'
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

/** GET /api/voice/speakers: the ZONOS3 voices (including ones made in ZONOS3's own panel) and the one she uses. */
export async function loadVoiceSpeakers(): Promise<VoiceSpeakersResponse> {
  return VoiceSpeakersResponse.parse(await apiCall('GET', VoiceRoutes.voiceSpeakers))
}

/** Save her ZONOS3 voice in the persona (the whole voice object: the persona patch replaces it). */
export async function saveZonosVoice(voice: Persona['voice'], id: string): Promise<void> {
  await api.updatePersona({ voice: { ...voice, zonosVoice: id } })
}

/**
 * A male voice by its ZONOS3 name: "AmericanMale" (not "...Female"), or the "Name lang M 1" style. Voices whose names say
 * nothing (ones made in the panel) are kept.
 */
export function isMaleVoice(label: string | undefined): boolean {
  const l = (label ?? '').trim()
  return /(?<!fe)male$/i.test(l) || /\sM(\s+\d+)?$/.test(l)
}

/** The voices she may have: the female and unmarked ones, plus her current voice so the choice always shows. */
export function herVoices(list: VoiceSpeakersResponse): VoiceSpeakersResponse['speakers'] {
  return list.speakers.filter((s) => !isMaleVoice(s.label ?? s.id) || s.id === list.current)
}

export interface VoicePickerData {
  persona: Persona['voice']
  load?: () => Promise<VoiceSpeakersResponse>
  choose?: (voice: Persona['voice'], id: string) => Promise<void>
  /** Tests: start with this list instead of loading. */
  initial?: VoiceSpeakersResponse
}

/** Her ZONOS3 voice: a list of the server's voices; Refresh picks up voices just made in the ZONOS3 panel. */
export function VoicePicker({ persona, load = loadVoiceSpeakers, choose = saveZonosVoice, initial }: VoicePickerData) {
  const [list, setList] = useState<VoiceSpeakersResponse | undefined>(initial)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const refresh = async () => {
    setBusy(true)
    setError(null)
    try {
      setList(await load())
    } catch (err) {
      setError(describeApiError(err))
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => {
    if (!initial) void refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const pick = async (id: string) => {
    setBusy(true)
    setError(null)
    try {
      await choose(persona, id)
      setList((l) => (l ? { ...l, current: id } : l))
    } catch (err) {
      setError(describeApiError(err))
    } finally {
      setBusy(false)
    }
  }
  const current = list?.current ?? ''
  return (
    <SettingRow className="py-0" label="Her voice in ZONOS3" hint={error ?? 'Make or clone voices in the ZONOS3 panel, then press Refresh and pick one here.'}>
      <span className="inline-flex items-center gap-2">
        <select
          aria-label="Her ZONOS3 voice"
          value={current}
          disabled={busy || !list}
          onChange={(e) => void pick(e.target.value)}
          className="h-9 max-w-[240px] rounded-lg border border-line-strong bg-sink/25 px-2 text-[13px] text-fg disabled:opacity-50"
        >
          {!list && <option value="">Loading voices…</option>}
          {list && !current && <option value="">Choose a voice</option>}
          {list && herVoices(list).map((s) => (
            <option key={s.id} value={s.id}>
              {s.label || s.id}
            </option>
          ))}
        </select>
        <button type="button" onClick={() => void refresh()} disabled={busy} className="h-9 rounded-lg border border-line-strong px-2.5 text-[12.5px] text-fg hover:bg-sink/30 disabled:opacity-50">
          Refresh
        </button>
      </span>
    </SettingRow>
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
          {on && canEdit && settings?.tts === 'zonos' && <VoicePicker persona={persona} />}
          {on && status?.tts.panel === true && (
            <ReadoutRow label="Voice panel" hint="ZONOS3's own panel: pick or tune her voice there.">
              <a href={VoiceRoutes.voicePanel} target="_blank" rel="noopener noreferrer" className="font-medium text-mira underline-offset-2 hover:underline">
                Open the ZONOS3 voice panel
              </a>
            </ReadoutRow>
          )}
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
