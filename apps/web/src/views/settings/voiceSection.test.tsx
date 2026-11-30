import { buildSnapshot } from '@ai-assistant/shared/fixtures'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { VoicePicker, VoiceSectionView, herVoices, isMaleVoice } from './components/VoiceSection'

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
    expect(html).not.toMatch(/<select[^>]*aria-label="Speech to text"[^>]*disabled=""/)
    expect(html).toContain('Whisper, on this PC')
    expect(html).toContain('Running')
    expect(html).toContain('Not running')
    expect(html).toContain('hold the mic button, or Space while not typing')
    expect(html).toContain('Audio is never stored or logged')
  })
})

describe('the ZONOS3 voice panel link', () => {
  const on = { enabled: true, tts: 'zonos', stt: 'whisper' } as const
  it('shows a link (through the daemon redirect) when the daemon reports a panel, opened in a new tab without an opener', () => {
    const html = renderToStaticMarkup(
      <VoiceSectionView persona={persona} canEdit settings={on} status={{ enabled: true, state: 'idle', tts: { provider: 'zonos', state: 'ok', panel: true }, stt: { provider: 'whisper', state: 'ok' } }} />,
    )
    expect(html).toContain('Open the ZONOS3 voice panel')
    expect(html).toMatch(/<a[^>]*href="\/api\/voice\/panel"[^>]*target="_blank"[^>]*rel="noopener noreferrer"/)
  })
  it('no link when the daemon reports no panel, or voice is off', () => {
    const none = renderToStaticMarkup(<VoiceSectionView persona={persona} canEdit settings={on} status={{ enabled: true, state: 'idle', tts: { provider: 'zonos', state: 'ok' }, stt: { provider: 'whisper', state: 'ok' } }} />)
    expect(none).not.toContain('voice panel')
    const off = renderToStaticMarkup(
      <VoiceSectionView persona={persona} canEdit settings={{ ...on, enabled: false }} status={{ enabled: false, state: 'off', tts: { provider: 'zonos', state: 'off', panel: true }, stt: { provider: 'whisper', state: 'off' } }} />,
    )
    expect(off).not.toContain('Open the ZONOS3 voice panel')
  })
})

describe('the ZONOS3 voice picker', () => {
  const list = { speakers: [{ id: 'spk-imogen', label: 'Imogen' }, { id: 'spk-savannah', label: 'Savannah' }], current: 'spk-savannah' }
  it('lists the server voices by name with hers selected, and a Refresh for voices made in the panel', () => {
    const html = renderToStaticMarkup(<VoicePicker persona={persona} initial={list} />)
    expect(html).toContain('aria-label="Her ZONOS3 voice"')
    expect(html).toMatch(/<option value="spk-imogen">Imogen<\/option>/)
    expect(html).toMatch(/<option value="spk-savannah" selected="">Savannah<\/option>/)
    expect(html).toContain('Refresh')
  })
  it('shows up in Settings, Voice only against the daemon with voice on and ZONOS3 as her voice', () => {
    const status = { enabled: true, state: 'idle', tts: { provider: 'zonos', state: 'ok' }, stt: { provider: 'whisper', state: 'ok' } } as const
    const yes = renderToStaticMarkup(<VoiceSectionView persona={persona} canEdit settings={{ enabled: true, tts: 'zonos', stt: 'whisper' }} status={status} />)
    expect(yes).toContain('Her voice in ZONOS3')
    const kokoro = renderToStaticMarkup(<VoiceSectionView persona={persona} canEdit settings={{ enabled: true, tts: 'kokoro', stt: 'whisper' }} status={status} />)
    expect(kokoro).not.toContain('Her voice in ZONOS3')
    const mock = renderToStaticMarkup(<VoiceSectionView persona={persona} settings={{ enabled: true, tts: 'zonos', stt: 'whisper' }} status={status} />)
    expect(mock).not.toContain('Her voice in ZONOS3')
  })
})

describe('only female voices are offered', () => {
  it('tells male ZONOS3 voices by name, keeps female and unmarked ones', () => {
    for (const m of ['AmericanMale', 'Arjun hi M 1', 'Cillian en Irish M 1', 'Thaddeus en announcervoice M 1', 'Jett en energetic M 1']) expect(isMaleVoice(m), m).toBe(true)
    for (const f of ['AmericanFemale', 'BritishFemale', 'Imogen en British F 1', 'Morgana en witch F 1', 'Willow en asrm F 1', 'My Athena clone', 'Mia']) expect(isMaleVoice(f), f).toBe(false)
  })
  it('the picker hides male voices, but still shows her current one if it is male', () => {
    const list = { speakers: [{ id: 'a', label: 'AmericanFemale' }, { id: 'b', label: 'AmericanMale' }, { id: 'c', label: 'Rupert en British M 1' }, { id: 'd', label: 'Imogen en British F 1' }], current: 'a' }
    expect(herVoices(list).map((s) => s.id)).toEqual(['a', 'd'])
    expect(herVoices({ ...list, current: 'c' }).map((s) => s.id)).toEqual(['a', 'c', 'd'])
    const html = renderToStaticMarkup(<VoicePicker persona={persona} initial={list} />)
    expect(html).not.toContain('AmericanMale')
    expect(html).not.toContain('Rupert')
    expect(html).toContain('Imogen')
  })
})
