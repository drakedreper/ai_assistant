import { describe, expect, it } from 'vitest'
import { CLOSED_MOUTH, MouthSmoother, RMS_FULL, RMS_GATE, mouthOpenness, visemesFromEnergy } from './visemes'
import type { Mouth } from './visemes'

const sum = (m: Mouth): number => m.aa + m.ih + m.ou + m.ee + m.oh
const top = (m: Mouth): keyof Mouth => (Object.entries(m) as Array<[keyof Mouth, number]>).sort((a, b) => b[1] - a[1])[0]![0]

describe('visemes from audio energy', () => {
  it('silence (below the gate) is a closed mouth, whatever the frequency', () => {
    for (const f of [0, 100, 700, 2500, Number.NaN]) expect(visemesFromEnergy(RMS_GATE * 0.9, f)).toEqual(CLOSED_MOUTH)
    expect(visemesFromEnergy(0, 700)).toEqual(CLOSED_MOUTH)
    expect(visemesFromEnergy(Number.NaN, 700)).toEqual(CLOSED_MOUTH)
  })

  it('a louder voice opens the mouth further, up to full', () => {
    const quiet = sum(visemesFromEnergy(0.03, 700))
    const normal = sum(visemesFromEnergy(0.1, 700))
    const loud = sum(visemesFromEnergy(RMS_FULL, 700))
    expect(quiet).toBeGreaterThan(0.1)
    expect(normal).toBeGreaterThan(quiet)
    expect(loud).toBeGreaterThan(normal)
    expect(mouthOpenness(RMS_FULL * 5)).toBe(1)
    expect(mouthOpenness(RMS_GATE)).toBe(0)
  })

  it('the pitch of the loudest part picks the vowel: low rounds the lips, the middle opens wide, high spreads them', () => {
    expect(['ou', 'oh']).toContain(top(visemesFromEnergy(0.15, 200)))
    expect(top(visemesFromEnergy(0.15, 700))).toBe('aa')
    expect(['ee', 'ih']).toContain(top(visemesFromEnergy(0.15, 2400)))
  })

  it('the five weights stay finite, within 0..1 and never exceed 1 together', () => {
    for (const rms of [0.013, 0.05, 0.2, 0.9, 5]) {
      for (const f of [-5, 0, 150, 450, 700, 1300, 2300, 4000, 20000, Number.POSITIVE_INFINITY]) {
        const m = visemesFromEnergy(rms, f)
        for (const v of Object.values(m)) {
          expect(Number.isFinite(v)).toBe(true)
          expect(v).toBeGreaterThanOrEqual(0)
          expect(v).toBeLessThanOrEqual(1)
        }
        expect(sum(m)).toBeLessThanOrEqual(1 + 1e-9)
      }
    }
  })
})

describe('MouthSmoother', () => {
  const open: Mouth = { aa: 1, ih: 0, ou: 0, ee: 0, oh: 0 }

  it('opens faster than it closes, and is the same for many small steps as for one big one', () => {
    const a = new MouthSmoother(35, 90)
    a.step(open, 35)
    const opened = a.current.aa
    expect(opened).toBeGreaterThan(0.6) // one attack time constant: 63 percent
    expect(opened).toBeLessThan(0.7)
    const b = new MouthSmoother(35, 90)
    b.step(open, 35)
    b.step(CLOSED_MOUTH, 35)
    const closing = b.current.aa // dropped less than it rose
    expect(closing).toBeGreaterThan(opened * 0.6)
    const many = new MouthSmoother()
    for (let i = 0; i < 7; i++) many.step(open, 5)
    const one = new MouthSmoother()
    one.step(open, 35)
    expect(many.current.aa).toBeCloseTo(one.current.aa, 5)
  })

  it('ignores nonsense time and weights, and reset closes the mouth', () => {
    const s = new MouthSmoother()
    s.step(open, Number.NaN)
    s.step(open, -10)
    expect(s.current.aa).toBe(0)
    s.step({ aa: 7, ih: -1, ou: Number.NaN, ee: 0, oh: 0 }, 1000)
    expect(s.current.aa).toBeLessThanOrEqual(1)
    expect(s.current.ih).toBe(0)
    expect(s.current.ou).toBe(0)
    s.reset()
    expect(s.current).toEqual(CLOSED_MOUTH)
  })
})
