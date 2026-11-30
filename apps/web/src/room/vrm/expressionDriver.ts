import { ARKIT_52, buildExpressionMap } from '@ai-assistant/shared'
import type { Emotion, ExpressionMap } from '@ai-assistant/shared'
import { CLOSED_MOUTH } from './visemes'
import type { Mouth } from './visemes'

/**
 * Everything that decides which VRM expression gets which weight, without three.js: the emotion, the blink, the mouth
 * (from the backend's ARKit face frames when they come, from the audio energy otherwise). It writes through a tiny sink
 * (`setValue(name, weight)`, which is exactly what @pixiv/three-vrm's VRMExpressionManager offers), so the tests drive the
 * real manager and VrmCharacter.tsx stays a thin shell.
 *
 * Gaze is NOT written here: the model's own lookAt (vrm.lookAt, bone or expression based) owns the look* expressions, so
 * they are skipped even when a face frame carries them. Same for the rules of overrideMouth and the like: the manager
 * applies the model's own override settings after these weights are set.
 */

export interface ExpressionSink {
  setValue(name: string, weight: number): void
}

const clamp01 = (x: number): number => (!Number.isFinite(x) ? 0 : x < 0 ? 0 : x > 1 ? 1 : x)

/** The emotion (the draft Room's closed vocabulary) as preset weights. Same table as the C# FromAffect, with the strength given directly. */
export function emotionWeights(emotion: Emotion, intensity: number): Record<string, number> {
  const w = clamp01(intensity)
  switch (emotion) {
    case 'happy':
    case 'sad':
    case 'angry':
    case 'relaxed':
    case 'surprised':
      return { [emotion]: w }
    case 'shy':
      return { relaxed: 0.6 * w }
    default:
      return {} // neutral, thinking: carried by the gaze and the face frames, not by a preset
  }
}

/** Random blinking: every 2 to 6 seconds, 200 ms long (70 closing, 130 opening), now and then twice in a row. */
export class BlinkScheduler {
  private untilNext: number
  private t = -1 // seconds into the current blink, -1 = none
  private second = false // the blink in progress is the quick second one of a double

  constructor(private readonly rng: () => number = Math.random) {
    this.untilNext = this.interval()
  }

  private interval(): number {
    return 2.2 + this.rng() * 3.8
  }

  /** Eyelid closure 0..1 after `dt` seconds. */
  update(dt: number): number {
    const step = Number.isFinite(dt) && dt > 0 ? Math.min(dt, 0.25) : 0
    if (this.t < 0) {
      this.untilNext -= step
      if (this.untilNext > 0) return 0
      this.t = 0
      return 0
    }
    this.t += step
    if (this.t >= 0.2) {
      this.t = -1
      if (this.second) {
        this.second = false // the quick second blink is done: back to the normal wait
        this.untilNext = this.interval()
      } else if (this.rng() < 0.15) {
        this.second = true
        this.untilNext = 0.12
      } else this.untilNext = this.interval()
      return 0
    }
    return this.t < 0.07 ? this.t / 0.07 : 1 - (this.t - 0.07) / 0.13
  }
}

const IX = (name: (typeof ARKIT_52)[number]): number => (ARKIT_52 as readonly string[]).indexOf(name)
const I = {
  jawOpen: IX('jawOpen'), funnel: IX('mouthFunnel'), pucker: IX('mouthPucker'),
  stretchL: IX('mouthStretchLeft'), stretchR: IX('mouthStretchRight'),
  blinkL: IX('eyeBlinkLeft'), blinkR: IX('eyeBlinkRight'),
}

/** A synthetic ARKit frame from vowel weights and an eyelid closure, so one expression map serves both inputs. */
export function mouthToArkit(m: Mouth, blink: number, into: Float32Array = new Float32Array(ARKIT_52.length)): Float32Array {
  into.fill(0)
  into[I.jawOpen] = clamp01(m.aa + 0.5 * m.oh + 0.3 * m.ih + 0.2 * m.ee)
  into[I.funnel] = clamp01(m.oh)
  into[I.pucker] = clamp01(m.ou)
  const stretch = clamp01(m.ee + 0.5 * m.ih)
  into[I.stretchL] = stretch
  into[I.stretchR] = stretch
  into[I.blinkL] = clamp01(blink)
  into[I.blinkR] = clamp01(blink)
  return into
}

const VOWELS = ['aa', 'ih', 'ou', 'ee', 'oh'] as const
const isLook = (name: string): boolean => /^(look(up|down|left|right)|eyelook)/i.test(name)

export interface DriverInput {
  emotion: Emotion
  /** 0..1 strength of the emotion. */
  intensity: number
  /** Vowel weights from the audio energy; omitted = closed. */
  mouth?: Mouth | undefined
  /** A backend ARKit face frame due now (52 weights); wins over `mouth` and over the blink scheduler. */
  face?: ArrayLike<number> | undefined
  /** Asleep: eyelids held shut. */
  eyesClosed?: boolean
}

export class ExpressionDriver {
  readonly map: ExpressionMap
  private readonly own = new Map<string, string>() // lower case -> the model's own spelling
  private readonly blink: BlinkScheduler
  private readonly emotion = new Map<string, number>() // current (smoothed) emotion weight per own name
  private readonly out: Float32Array
  private readonly frame = new Float32Array(ARKIT_52.length)
  private lid = 0

  constructor(
    available: Iterable<string>,
    private readonly sink: ExpressionSink,
    rng?: () => number,
  ) {
    const names = [...available]
    for (const n of names) if (typeof n === 'string' && n && !this.own.has(n.toLowerCase())) this.own.set(n.toLowerCase(), n)
    this.map = buildExpressionMap(names)
    this.out = new Float32Array(this.map.driven.length)
    this.blink = new BlinkScheduler(rng)
  }

  /** One frame. Returns the weights written (own names), for tests and the debug overlay. */
  update(dtSec: number, input: DriverInput): ReadonlyMap<string, number> {
    const dt = Number.isFinite(dtSec) && dtSec > 0 ? Math.min(dtSec, 0.25) : 0

    // 1. the emotion, eased in and out (about 150 ms time constant)
    const target = emotionWeights(input.emotion, input.intensity)
    const names = new Set<string>([...this.emotion.keys()])
    for (const k of Object.keys(target)) {
      const own = this.own.get(k.toLowerCase())
      if (own) names.add(own)
    }
    const mix = 1 - Math.exp(-dt / 0.15)
    for (const own of names) {
      const goal = target[own.toLowerCase()] ?? 0
      const cur = this.emotion.get(own) ?? 0
      this.emotion.set(own, cur + (goal - cur) * mix)
    }

    // 2. the eyelids: a face frame owns them; otherwise the scheduler, or shut while asleep
    const blink = this.blink.update(dt)
    const sleepy = input.eyesClosed ? 1 : 0
    this.lid += (sleepy - this.lid) * (1 - Math.exp(-dt / (sleepy > this.lid ? 0.2 : 0.12)))
    const lid = Math.max(blink, this.lid)

    // 3. one ARKit frame (the backend's, or one built from the vowels), through the model's expression map
    const face = input.face && input.face.length === ARKIT_52.length ? input.face : undefined
    const mouth = input.mouth ?? CLOSED_MOUTH
    const frame = face ?? mouthToArkit(mouth, lid, this.frame)
    this.map.apply(frame, this.out)

    const written = new Map<string, number>()
    this.map.driven.forEach((name, i) => {
      if (isLook(name)) return
      written.set(name, this.out[i]!)
    })
    // a preset model driven from the audio: the vowels come straight from the energy rules, not through the jaw
    if (!face && !this.map.perfectSync) for (const v of VOWELS) {
      const own = this.own.get(v)
      if (own && written.has(own)) written.set(own, clamp01(mouth[v]))
    }
    if (face && input.eyesClosed) for (const n of ['blink', 'blinkLeft', 'blinkRight']) {
      const own = this.own.get(n.toLowerCase())
      if (own) written.set(own, Math.max(written.get(own) ?? 0, lid))
    }

    // 4. the emotion on top, softened while the mouth is wide open (a smile and a vowel fight over the same lips)
    const open = Math.max(mouth.aa, mouth.oh, mouth.ee, face ? frame[I.jawOpen]! : 0)
    const soften = 1 - 0.6 * clamp01(open)
    for (const [own, w] of this.emotion) written.set(own, Math.max(written.get(own) ?? 0, w * soften))

    for (const [name, w] of written) this.sink.setValue(name, clamp01(w))
    return written
  }
}
