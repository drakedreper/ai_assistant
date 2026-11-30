import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ARKIT_52, PERFECT_SYNC_MINIMUM, VRM1_PRESETS, buildExpressionMap, presetWeightsFromAffect } from '../src'
import type { Affect } from '../src'

/**
 * Parity with the C# client (unity/Packages/com.mira.stage/Runtime/Vrm1Expressions.cs). The fixture holds the inputs and
 * the numbers the C# code produced for them (recorded by running the real C# through a throwaway console project), so a
 * change to either side that is not mirrored on the other fails here.
 */
interface Golden {
  presets: string[]
  perfectSyncMinimum: number
  frames: number[][]
  models: Array<{ name: string; available: string[]; driven: string[]; perfectSync: boolean; outputs: number[][] }>
  affects: Array<{ label: Affect['label']; valence: number; arousal: number; weights: Record<string, number> }>
}
const golden = JSON.parse(readFileSync(new URL('./fixtures/vrm-expressions.golden.json', import.meta.url), 'utf8')) as Golden

const TOL = 1e-5

describe('vrmExpressions parity with the C# client', () => {
  it('the constants are the C# ones', () => {
    expect([...VRM1_PRESETS]).toEqual(golden.presets)
    expect(PERFECT_SYNC_MINIMUM).toBe(golden.perfectSyncMinimum)
    expect(ARKIT_52.length).toBe(52)
  })

  it('the fixture is not trivially small (so a stub cannot pass it)', () => {
    expect(golden.frames.length).toBeGreaterThan(60)
    expect(golden.models.length).toBeGreaterThanOrEqual(10)
    expect(golden.models.some((m) => m.perfectSync)).toBe(true)
    expect(golden.models.some((m) => m.outputs.some((o) => o.some((w) => w > 0.3)))).toBe(true)
  })

  for (const m of golden.models) {
    it(`model "${m.name}": same driven names, same Perfect Sync decision, same weights for ${golden.frames.length} frames`, () => {
      const map = buildExpressionMap(m.available)
      expect([...map.driven]).toEqual(m.driven)
      expect(map.perfectSync).toBe(m.perfectSync)
      const out = new Float32Array(map.driven.length)
      golden.frames.forEach((frame, fi) => {
        map.apply(frame, out)
        const want = m.outputs[fi]!
        expect(out.length).toBe(want.length)
        for (let i = 0; i < want.length; i++) {
          if (Math.abs(out[i]! - want[i]!) > TOL) throw new Error(`${m.name} frame ${fi} "${m.driven[i]}": ${out[i]} != C# ${want[i]}`)
          expect(Number.isFinite(out[i]!) && out[i]! >= 0 && out[i]! <= 1).toBe(true)
        }
      })
    })
  }

  it('moods give the same preset weights as the C# FromAffect', () => {
    expect(golden.affects.length).toBeGreaterThan(40)
    for (const a of golden.affects) {
      const got = presetWeightsFromAffect({ label: a.label, valence: a.valence, arousal: a.arousal, dominance: 0 })
      expect(Object.keys(got).sort()).toEqual(Object.keys(a.weights).sort())
      for (const [k, v] of Object.entries(a.weights)) expect(Math.abs(got[k]! - v)).toBeLessThan(TOL)
    }
  })

  it('refuses a frame that is not 52 weights and an output that is too short, and treats NaN as 0', () => {
    const map = buildExpressionMap(VRM1_PRESETS)
    expect(() => map.apply(new Array(51).fill(0), new Float32Array(20))).toThrow()
    expect(() => map.apply(new Array(52).fill(0), new Float32Array(1))).toThrow()
    const nan = new Array(52).fill(NaN)
    const out = new Float32Array(map.driven.length)
    map.apply(nan, out)
    expect([...out].every((w) => w === 0)).toBe(true)
  })

  it('a missing or empty model gets an empty map, and a null mood gets no weights', () => {
    expect(buildExpressionMap(null).driven).toEqual([])
    expect(buildExpressionMap(['', 'nonsense']).driven).toEqual([])
    expect(presetWeightsFromAffect(null)).toEqual({})
  })
})
