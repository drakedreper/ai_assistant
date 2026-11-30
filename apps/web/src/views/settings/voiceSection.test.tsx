import { buildSnapshot } from '@ai-assistant/shared/fixtures'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { VoiceSectionView } from './components/VoiceSection'

/** The live Voice section: off by default, usable only against the daemon, and honest about the local servers. */

const snap = buildSnapshot(new Date('2026-11-29T10:00:00.000Z'))
const persona = snap.settings.persona.voice
const switches = (html: string): string[] => html.match(/<button[^>]*role="switch"[^>]*>/g) ?? []

describe('VoiceSectionView', () => {
  it('in the mockup: off, every control disabled, and it says the mic is a demo', () => {
    const html = renderToStaticMarkup(<VoiceSectionView persona={persona} />)
    expect(html).toContain('the mic button is a demo')
    const sw = switches(html)
    expect(sw).toHaveLength(1)
    expect(sw[0]).toContain('aria-checked="false"')
    expect(sw[0]).toContain('disabled=""')
    expect(html).toMatch(/<select[^>]*aria-label="Speech to text"[^>]*disabled=""/)
  })

  // A fresh daemon reports no voice settings while voice is off (src/voice/feature.ts settingsFragment), so the switch must
  // still be usable there: otherwise voice can never be switched on from Settings (found by e2e-voice).
  it('against a daemon that reports nothing yet: off, the switch can turn it on, the STT choice waits', () => {
    const html = renderToStaticMarkup(<VoiceSectionView persona={persona} canEdit />)
    expect(html).toContain('Not reported by this daemon')
    const sw = switches(html)[0]!
    expect(sw).toContain('aria-checked="false"')
    expect(sw).not.toContain('disabled=""')
    expect(html).toMatch(/<select[^>]*aria-label="Speech to text"[^>]*disabled=""/)
  })

  it('against the daemon with voice on: the switch and the STT choice are usable, and the server health shows', () => {
    const html = renderToStaticMarkup(
      <VoiceSectionView
        persona={persona}
        canEdit
        settings={{ enabled: true, tts: 'zonos', stt: 'whisper' }}
        status={{ enabled: true, state: 'idle', tts: { provider: 'zonos', state: 'down', detail: 'no answer from the speech server' }, stt: { provider: 'whisper', state: 'ok' } }}
      />,
    )
    const sw = switches(html)
    expect(sw[0]).toContain('aria-checked="true"')
    expect(sw[0]).not.toContain('disabled=""')
    expect(html).not.toMatch(/<select[^>]*disabled=""/)
    expect(html).toContain('Whisper, on this PC')
    expect(html).toContain('Running')
    expect(html).toContain('Not running')
    expect(html).toContain('hold the mic button, or Space while not typing')
    expect(html).toContain('Audio is never stored or logged')
  })
})
