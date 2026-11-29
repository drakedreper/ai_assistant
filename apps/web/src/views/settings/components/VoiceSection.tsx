import type { Persona, SttProviderId, TtsProviderId, VoiceSettings, VoiceStatus } from '@ai-assistant/shared'
import { AudioLines, Mic } from 'lucide-react'
import { Panel } from '../../../components/ui'
import { useSnap } from '../../../state/store'
import { SectionHeader } from './Atoms'
import { NotBuiltBadge, NotBuiltCallout, PlannedSwitchRow, ReadoutRow } from './Planned'

const TTS: Record<TtsProviderId, string> = { zonos: 'ZONOS3, on this PC', kokoro: 'Kokoro, on this PC', off: 'Off' }
const STT: Record<SttProviderId, string> = { whisper: 'Whisper, on this PC', off: 'Off' }

export interface VoiceSectionData {
  /** SettingsSnapshot.voice: absent until the daemon reports it. */
  settings?: VoiceSettings | undefined
  /** Her voice in the persona (push-to-talk, hands-free, fillers). */
  persona: Persona['voice']
  /** Snapshot.voice: the live loop's status, absent until voice exists. */
  status?: VoiceStatus | undefined
}

/**
 * VOICE (plan phase 4), a placeholder: talking to her with speech recognised and spoken on this PC is not built yet.
 * It shows what the daemon reports, with every control disabled. Phase 4 replaces this file.
 */
export function VoiceSectionView({ settings, persona, status }: VoiceSectionData) {
  return (
    <div className="grid gap-3" data-testid="settings-voice">
      <SectionHeader icon={Mic} title="Voice" actions={<NotBuiltBadge />}>
        Talk to her and hear her answer, with speech recognised and spoken on this PC.
      </SectionHeader>

      <NotBuiltCallout phase={4}>
        Nothing listens and nothing is recorded. The mic button in chat is a demo that sends a canned question. When voice
        is built it stays off until you switch it on here, and audio and transcripts are never stored or logged.
      </NotBuiltCallout>

      <Panel title="Voice service" subtitle="Off" icon={AudioLines} area="life">
        <div className="divide-y divide-line">
          <PlannedSwitchRow
            label="Voice loop"
            hint="Speech to text and text to speech, both on this PC."
            saved={settings?.enabled}
            switchLabel="Voice loop"
          />
          <ReadoutRow label="Her voice" hint="Text to speech.">
            {settings ? TTS[settings.tts] : 'Not reported'}
          </ReadoutRow>
          <ReadoutRow label="Hearing you" hint="Speech to text.">
            {settings ? STT[settings.stt] : 'Not reported'}
          </ReadoutRow>
          <ReadoutRow label="How you talk" hint="Push-to-talk is the default; hands-free listening is off unless you turn it on.">
            {persona.handsFree === true ? 'Hands-free (saved)' : 'Push-to-talk'}
          </ReadoutRow>
          <ReadoutRow label="Live state">{status ? `${status.state} (reported by the daemon)` : 'Off'}</ReadoutRow>
        </div>
      </Panel>
    </div>
  )
}

export function VoiceSection() {
  const settings = useSnap((d) => d.settings.voice)
  const persona = useSnap((d) => d.settings.persona.voice)
  const status = useSnap((d) => d.voice)
  return <VoiceSectionView settings={settings} persona={persona} status={status} />
}
