import { VRMExpression, VRMExpressionManager } from '@pixiv/three-vrm'
import { ARKIT_52, VRM1_PRESETS, presetWeightsFromAffect } from '@ai-assistant/shared'
import type { Emotion } from '@ai-assistant/shared'
import { describe, expect, it } from 'vitest'
import { BlinkScheduler, ExpressionDriver, emotionWeights, mouthToArkit } from './expressionDriver'
import type { DriverInput } from './expressionDriver'

/** The driver runs against the REAL VRMExpressionManager of three-vrm (registered with empty expressions): setValue/getValue are the real ones. */
function manager(names: readonly string[]): VRMExpressionManager {
  const m = new VRMExpressionManager()
  for (const n of names) m.registerExpression(new VRMExpression(n))
  return m
}
const rig = (names: readonly string[], rng: () => number = () => 0.5) => {
  const m = manager(names)
  return { m, d: new ExpressionDriver(Object.keys(m.expressionMap), m, rng) }
}
const base: DriverInput = { emotion: 'neutral', intensity: 0 }
const run = (d: ExpressionDriver, seconds: number, input: DriverInput, fps = 60): void => {
  for (let i = 0; i < seconds * fps; i++) d.update(1 / fps, input)
}
const get = (m: VRMExpressionManager, n: string): number => m.getValue(n) ?? 0
const faceWith = (set: Partial<Record<(typeof ARKIT_52)[number], number>>): Float32Array => {
  const f = new Float32Array(52)
  for (const [k, v] of Object.entries(set)) f[(ARKIT_52 as readonly string[]).indexOf(k)] = v
  return f
}

describe('emotionWeights', () => {
  it('the five preset moods drive their own preset at the given strength; shy is a softened relaxed; neutral and thinking drive none', () => {
    for (const e of ['happy', 'sad', 'angry', 'relaxed', 'surprised'] as const) expect(emotionWeights(e, 0.8)).toEqual({ [e]: 0.8 })
    expect(emotionWeights('shy', 1)).toEqual({ relaxed: 0.6 })
    expect(emotionWeights('neutral', 1)).toEqual({})
    expect(emotionWeights('thinking', 1)).toEqual({})
    expect(emotionWeights('happy', 7)).toEqual({ happy: 1 })
    expect(emotionWeights('happy', Number.NaN)).toEqual({ happy: 0 })
  })

  it('agrees with the shared (C# parity) mapping for every label', () => {
    const labels: Emotion[] = ['neutral', 'happy', 'sad', 'angry', 'relaxed', 'surprised', 'shy', 'thinking']
    for (const label of labels) {
      // presetWeightsFromAffect: weight = 0.35 + 0.65 * strength; pick the strength that gives 0.7
      const shared = presetWeightsFromAffect({ label, valence: (0.7 - 0.35) / 0.65, arousal: 0, dominance: 0 })
      expect(emotionWeights(label, 0.7)).toEqual(shared)
    }
  })
})

describe('BlinkScheduler', () => {
  it('blinks after 2.2 to 6 s: closes in about 70 ms, opens by 200 ms, then waits again', () => {
    const b = new BlinkScheduler(() => 0) // shortest wait (2.2 s), never a double blink
    let peak = 0
    let firstAt = -1
    let t = 0
    const samples: number[] = []
    for (; t < 8; t += 0.01) {
      const v = b.update(0.01)
      samples.push(v)
      if (v > 0 && firstAt < 0) firstAt = t
      peak = Math.max(peak, v)
    }
    expect(firstAt).toBeGreaterThan(2.1)
    expect(firstAt).toBeLessThan(2.5)
    expect(peak).toBeGreaterThan(0.9)
    expect(peak).toBeLessThanOrEqual(1)
    const i = samples.findIndex((v) => v > 0)
    expect(samples[i + 25]).toBe(0) // 250 ms later the eye is open again
    expect(samples.every((v) => v >= 0 && v <= 1)).toBe(true)
  })

  it('a low random number makes a quick second blink; a high one does not', () => {
    const count = (rng: () => number): number => {
      const b = new BlinkScheduler(rng)
      let blinks = 0
      let prev = 0
      for (let t = 0; t < 3.2; t += 0.01) {
        const v = b.update(0.01)
        if (v > 0 && prev === 0) blinks++
        prev = v
      }
      return blinks
    }
    expect(count(() => 0)).toBe(2) // first at 2.2 s, the double 0.32 s later
    expect(count(() => 0.99)).toBe(0) // the wait is 5.9 s
    const high = new BlinkScheduler(() => 0.9)
    let blinks = 0
    let prev = 0
    for (let t = 0; t < 7; t += 0.01) {
      const v = high.update(0.01)
      if (v > 0 && prev === 0) blinks++
      prev = v
    }
    expect(blinks).toBe(1)
  })
})

describe('ExpressionDriver on the real VRMExpressionManager', () => {
  it('eases the emotion in (not at once), holds it, and eases it out; a preset the model lacks is ignored', () => {
    const { m, d } = rig(['happy', 'aa', 'blink'])
    d.update(1 / 60, { ...base, emotion: 'happy', intensity: 0.8 })
    expect(get(m, 'happy')).toBeGreaterThan(0)
    expect(get(m, 'happy')).toBeLessThan(0.2) // one frame: nowhere near the target yet
    run(d, 1, { ...base, emotion: 'happy', intensity: 0.8 })
    expect(get(m, 'happy')).toBeGreaterThan(0.75)
    expect(get(m, 'happy')).toBeLessThanOrEqual(0.8 + 1e-6)
    run(d, 1.5, base)
    expect(get(m, 'happy')).toBeLessThan(0.01)
    run(d, 1, { ...base, emotion: 'sad', intensity: 1 }) // the model has no "sad"
    expect(m.getValue('sad')).toBeNull()
  })

  it('a model with blinkLeft and blinkRight gets those and never the single blink; a model with only blink gets that', () => {
    const both = rig(['blink', 'blinkLeft', 'blinkRight'], () => 0)
    expect(both.d.map.driven).toEqual(['blinkLeft', 'blinkRight'])
    let seen = 0
    for (let i = 0; i < 60 * 3; i++) {
      both.d.update(1 / 60, base)
      seen = Math.max(seen, get(both.m, 'blinkLeft'))
      expect(get(both.m, 'blink')).toBe(0)
    }
    expect(seen).toBeGreaterThan(0.9)
    const single = rig(['blink'], () => 0)
    let s2 = 0
    for (let i = 0; i < 60 * 3; i++) {
      single.d.update(1 / 60, base)
      s2 = Math.max(s2, get(single.m, 'blink'))
    }
    expect(s2).toBeGreaterThan(0.9)
  })

  it('asleep holds the eyes shut, and opens them again on waking', () => {
    const { m, d } = rig(['blinkLeft', 'blinkRight'], () => 0.99) // no blink for 6 s
    run(d, 1.2, { ...base, eyesClosed: true })
    expect(get(m, 'blinkLeft')).toBeGreaterThan(0.95)
    expect(get(m, 'blinkRight')).toBeGreaterThan(0.95)
    run(d, 1, base)
    expect(get(m, 'blinkLeft')).toBeLessThan(0.05)
  })

  it('the mouth follows the vowel weights straight (preset model), and is closed without them', () => {
    const { m, d } = rig([...VRM1_PRESETS])
    run(d, 0.2, { ...base, mouth: { aa: 0.7, ih: 0, ou: 0.2, ee: 0, oh: 0 } })
    expect(get(m, 'aa')).toBeCloseTo(0.7, 5)
    expect(get(m, 'ou')).toBeCloseTo(0.2, 5)
    expect(get(m, 'ee')).toBe(0)
    run(d, 0.1, base)
    expect(get(m, 'aa')).toBe(0)
  })

  it('a backend face frame wins over the vowels and over the blink scheduler', () => {
    const { m, d } = rig([...VRM1_PRESETS], () => 0)
    // 3 s: the scheduler (rng 0) would have blinked at 2.2 s, but the face frame says eyes open
    for (let i = 0; i < 180; i++) d.update(1 / 60, { ...base, mouth: { aa: 1, ih: 0, ou: 0, ee: 0, oh: 0 }, face: faceWith({ jawOpen: 0.5, mouthPucker: 0.9 }) })
    expect(get(m, 'aa')).toBeCloseTo(0.5 / (0.5 + 0.9), 4) // C# normalisation: the vowels together never exceed 1
    expect(get(m, 'ou')).toBeGreaterThan(get(m, 'aa'))
    expect(get(m, 'blinkLeft')).toBe(0)
    d.update(1 / 60, { ...base, face: faceWith({ eyeBlinkLeft: 1 }) })
    expect(get(m, 'blinkLeft')).toBe(1)
    expect(get(m, 'blinkRight')).toBe(0)
  })

  it('never writes the look expressions (the model lookAt owns them), even when the face frame carries gaze', () => {
    const { m, d } = rig([...VRM1_PRESETS])
    d.update(1 / 60, { ...base, face: faceWith({ eyeLookUpLeft: 1, eyeLookUpRight: 1, eyeLookOutLeft: 1, eyeLookInRight: 1 }) })
    for (const n of ['lookUp', 'lookDown', 'lookLeft', 'lookRight']) expect(get(m, n)).toBe(0)
    expect(d.map.driven).toContain('lookUp') // it is in the map, just not written
  })

  it('a smile is softened while the mouth is wide open, and comes back when it closes', () => {
    const { m, d } = rig([...VRM1_PRESETS])
    run(d, 1.5, { ...base, emotion: 'happy', intensity: 1 })
    const resting = get(m, 'happy')
    expect(resting).toBeGreaterThan(0.95)
    d.update(1 / 60, { ...base, emotion: 'happy', intensity: 1, mouth: { aa: 1, ih: 0, ou: 0, ee: 0, oh: 0 } })
    expect(get(m, 'happy')).toBeLessThan(0.45)
    run(d, 0.1, { ...base, emotion: 'happy', intensity: 1 })
    expect(get(m, 'happy')).toBeGreaterThan(0.95)
  })

  it('a Perfect Sync model is driven one to one from the face frame, and from the vowels when there is none', () => {
    const { m, d } = rig([...ARKIT_52, ...VRM1_PRESETS])
    expect(d.map.perfectSync).toBe(true)
    d.update(1 / 60, { ...base, face: faceWith({ jawOpen: 0.42, mouthSmileLeft: 0.9, cheekPuff: 0.3 }) })
    expect(get(m, 'jawOpen')).toBeCloseTo(0.42, 5)
    expect(get(m, 'mouthSmileLeft')).toBeCloseTo(0.9, 5)
    expect(get(m, 'cheekPuff')).toBeCloseTo(0.3, 5)
    d.update(1 / 60, { ...base, mouth: { aa: 0.6, ih: 0, ou: 0.3, ee: 0, oh: 0 } })
    expect(get(m, 'jawOpen')).toBeCloseTo(0.6, 5)
    expect(get(m, 'mouthPucker')).toBeCloseTo(0.3, 5)
  })

  it('whatever it is fed, every weight written is finite and within 0..1', () => {
    const { m, d } = rig([...ARKIT_52, ...VRM1_PRESETS])
    const bad = new Float32Array(52).fill(Number.NaN)
    const wild = new Float32Array(52).fill(40)
    const weird: DriverInput[] = [
      { ...base, face: bad },
      { ...base, face: wild },
      { ...base, emotion: 'happy', intensity: 9, mouth: { aa: 5, ih: -2, ou: Number.NaN, ee: 1e9, oh: 1 } },
      { ...base, face: new Float32Array(10) }, // wrong length: ignored
    ]
    for (const input of weird) {
      for (const dt of [0, -1, Number.NaN, 1 / 60, 5]) {
        const written = d.update(dt, input)
        for (const [name, v] of written) {
          expect(Number.isFinite(v)).toBe(true)
          const got = get(m, name)
          expect(got).toBeGreaterThanOrEqual(0)
          expect(got).toBeLessThanOrEqual(1)
        }
      }
    }
  })

  it('mouthToArkit puts the vowels on the shapes the C# rules read them from', () => {
    const f = mouthToArkit({ aa: 0.5, ih: 0, ou: 0.4, ee: 0.3, oh: 0.2 }, 0.7)
    const at = (n: (typeof ARKIT_52)[number]): number => f[(ARKIT_52 as readonly string[]).indexOf(n)]!
    expect(at('mouthPucker')).toBeCloseTo(0.4, 6)
    expect(at('mouthFunnel')).toBeCloseTo(0.2, 6)
    expect(at('mouthStretchLeft')).toBeCloseTo(0.3, 6)
    expect(at('jawOpen')).toBeGreaterThan(0.5)
    expect(at('eyeBlinkLeft')).toBeCloseTo(0.7, 6)
  })
})
