import { talkPhase } from '../chat/voice'
import { useStore, type AppState } from '../state/store'

/**
 * What a screen reader should hear about the voice, as one short line ('' while nothing is happening). Listening wins over
 * Transcribing, an error line over both, and Speaking only shows while nothing else does.
 */
export function voiceAnnouncement(s: Pick<AppState, 'micOn' | 'voiceLive' | 'assistantState'>): string {
  const phase = talkPhase(s)
  if (phase.kind === 'error') return phase.detail
  if (phase.kind === 'listening') return 'Listening'
  if (phase.kind === 'transcribing') return 'Transcribing'
  return s.assistantState === 'speaking' ? 'Speaking' : ''
}

/**
 * One persistent, visually hidden polite live region mounted once in the shell. The visible status strips mount and
 * unmount with the state, which many screen readers do not announce; this node stays, and only its text changes, so each
 * state is read once.
 */
export function VoiceAnnouncer() {
  const text = useStore(voiceAnnouncement)
  return (
    <div role="status" aria-live="polite" aria-atomic="true" className="sr-only" data-testid="voice-announcer">
      {text}
    </div>
  )
}
