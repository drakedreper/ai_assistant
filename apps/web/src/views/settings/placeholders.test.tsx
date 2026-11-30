import { describe, expect, it } from 'vitest'
import { SECTIONS, toSection } from './ui'

/** The Wave 0 navigation (voice, brain, proactive). */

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

// The Voice section is live now (phase 4 STT stream): see voiceSection.test.tsx.
// The Brain and Proactive sections are live now: see brainProactive.test.tsx.
