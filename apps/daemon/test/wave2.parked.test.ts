import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Blind tests parked until Wave 2 (integrator, Wave 1 batch 2). The p5 brain blind tests that drive the Wave 2 brain routes
 * and tools (GET/PUT /api/brain/note, capture, quarantine, history, the brain_* tools, proposals) cannot pass before
 * p5-tools-proposals-capture-wiring lands. Each parked case is an `it.skip` directly under the marker line below, and this
 * file is the ledger: it fails when a case is parked or un-parked without updating PARKED, or when a blind test is skipped
 * without the marker. Wave 2 landed (p5-tools-proposals-capture-wiring): all 32 cases are un-parked and pass, PARKED is
 * empty, and this file now guards that nothing is parked again silently.
 */
const MARKER = '// Wave 2 (p5-tools-proposals-capture-wiring): enable when the brain routes and tools exist'

/** Empty since Wave 2: the 32 cases (jail 7, policy 16, privacy 9) run. */
const PARKED: Readonly<Record<string, number>> = {}

const dir = __dirname

function scan(): { parked: Record<string, number>; unmarkedBlindSkips: string[]; markerWithoutSkip: string[] } {
  const parked: Record<string, number> = {}
  const unmarkedBlindSkips: string[] = []
  const markerWithoutSkip: string[] = []
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.test.ts') && n !== 'wave2.parked.test.ts').sort()) {
    const lines = readFileSync(join(dir, f), 'utf8').split(/\r?\n/)
    lines.forEach((line, i) => {
      if (line.trim() === MARKER) {
        if (/^\s*(it|describe)\.skip\(/.test(lines[i + 1] ?? '')) parked[f] = (parked[f] ?? 0) + 1
        else markerWithoutSkip.push(`${f}:${i + 1}`)
      } else if (f.includes('.blind.') && /^\s*(it|describe)\.skip\(/.test(line) && (lines[i - 1] ?? '').trim() !== MARKER) {
        unmarkedBlindSkips.push(`${f}:${i + 1}`)
      }
    })
  }
  return { parked, unmarkedBlindSkips, markerWithoutSkip }
}

describe('blind tests parked until Wave 2', () => {
  it('nothing is parked any more (the ledger is empty) and no marker is left without its skip', () => {
    const s = scan()
    expect(s.parked).toEqual(PARKED)
    expect(Object.values(PARKED).reduce((a, b) => a + b, 0)).toBe(0)
    expect(s.markerWithoutSkip).toEqual([])
  })

  it('no blind test is skipped silently (every skip carries the Wave 2 marker)', () => {
    expect(scan().unmarkedBlindSkips).toEqual([])
  })
})
