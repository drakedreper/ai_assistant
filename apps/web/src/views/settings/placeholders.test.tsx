import { buildSnapshot } from '@ai-assistant/shared/fixtures'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { BrainSectionView } from './components/BrainSection'
import { ProactiveSectionView } from './components/ProactiveSection'
import { VoiceSectionView } from './components/VoiceSection'
import { SECTIONS, toSection } from './ui'

/** The Wave 0 placeholder sections: wired into the navigation, honest that nothing is built, every control disabled. */

const snap = buildSnapshot(new Date('2026-11-29T10:00:00.000Z'))
const persona = snap.settings.persona.voice

/** Every switch in the markup, as its opening tag. */
function switches(html: string): string[] {
  return html.match(/<button[^>]*role="switch"[^>]*>/g) ?? []
}

function expectAllDisabled(html: string, count: number): void {
  const found = switches(html)
  expect(found).toHaveLength(count)
  for (const s of found) expect(s, s).toContain('disabled=""')
}

describe('settings sections', () => {
  it('lists voice, brain and proactive once each, after the stage and before the audit log', () => {
    expect(new Set(SECTIONS).size).toBe(SECTIONS.length)
    const i = SECTIONS.indexOf('stage')
    expect(SECTIONS.slice(i, i + 5)).toEqual(['stage', 'voice', 'brain', 'proactive', 'audit'])
  })

  it('deep links reach them by their friendly names', () => {
    expect(toSection('voice')).toBe('voice')
    expect(toSection('mic')).toBe('voice')
    expect(toSection('vault')).toBe('brain')
    expect(toSection('second-brain')).toBe('brain')
    expect(toSection('jobs')).toBe('proactive')
    expect(toSection('notifications')).toBe('proactive')
    // Unchanged: memory stays the learned-facts section.
    expect(toSection('memory')).toBe('memory')
  })
})

describe('VoiceSectionView', () => {
  it('says it is not built and off when the daemon reports nothing', () => {
    const html = renderToStaticMarkup(<VoiceSectionView persona={persona} />)
    expect(html).toContain('Not built yet (plan phase 4)')
    expect(html).toContain('Not reported by this daemon: off.')
    expect(html).toContain('aria-checked="false"')
    expectAllDisabled(html, 1)
  })

  it('shows a saved switch as saved, still disabled, and the providers it reports', () => {
    const html = renderToStaticMarkup(<VoiceSectionView persona={persona} settings={{ enabled: true, tts: 'zonos', stt: 'whisper' }} />)
    expect(html).toContain('Saved as on; it has no effect until this is built.')
    expect(html).toContain('aria-checked="true"')
    expect(html).toContain('ZONOS3, on this PC')
    expect(html).toContain('Whisper, on this PC')
    expectAllDisabled(html, 1)
  })
})

describe('BrainSectionView', () => {
  it('is honest with the fixture settings (a saved folder) and with none', () => {
    const withSettings = renderToStaticMarkup(<BrainSectionView settings={snap.settings.brain} />)
    expect(withSettings).toContain('Not built yet (plan phase 5)')
    expect(withSettings).toContain(snap.settings.brain?.folder ?? 'missing fixture folder')
    expectAllDisabled(withSettings, 1)

    const bare = renderToStaticMarkup(<BrainSectionView />)
    expect(bare).toContain('Not reported by this daemon: off.')
    expectAllDisabled(bare, 1)
  })
})

describe('ProactiveSectionView', () => {
  it('lists the planned jobs as not running, with every switch disabled', () => {
    const jobs = snap.settings.jobs
    const html = renderToStaticMarkup(<ProactiveSectionView jobs={jobs} notifications={snap.settings.notifications} />)
    expect(html).toContain('Not built yet (plan phase 6)')
    expect(html.split('not running').length - 1).toBe(jobs?.list.length ?? -1)
    expectAllDisabled(html, 3)
  })

  it('says off when the daemon reports neither jobs nor notifications', () => {
    const html = renderToStaticMarkup(<ProactiveSectionView />)
    expect(html.split('Not reported by this daemon: off.').length - 1).toBe(3)
    expectAllDisabled(html, 3)
  })
})
