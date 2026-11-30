/**
 * TypeScript port of unity/Packages/com.mira.stage/Runtime/Vrm1Expressions.cs (plan phase 4, web avatar): a 52-weight
 * ARKit face frame to the VRM 1.0 expressions a model has, and a baseline mood to preset weights.
 *
 * The rules are the C# ones, line for line (a starting point, not a tuned result). packages/shared/test/vrmExpressions.golden.test.ts
 * holds the golden numbers the C# code produced for fixed frames and checks this port against them, so the two cannot drift.
 * No engine type, no DOM: weights in, weights out.
 */
import { ARKIT_52 } from './stage'
import type { Affect } from './stage'

/** The expression presets of VRM 1.0 (VRMC_vrm: expressions.preset), in the C# order. */
export const VRM1_PRESETS = [
  'happy', 'angry', 'sad', 'relaxed', 'surprised', 'aa', 'ih', 'ou', 'ee', 'oh',
  'blink', 'blinkLeft', 'blinkRight', 'lookUp', 'lookDown', 'lookLeft', 'lookRight', 'neutral',
] as const
export type Vrm1Preset = (typeof VRM1_PRESETS)[number]

/** A model counts as Perfect Sync when it has at least this many of the 52 ARKit shapes as expressions (C#: PerfectSyncMinimum). */
export const PERFECT_SYNC_MINIMUM = 40

/** One model's mapping from a 52-weight ARKit frame to the expressions that model actually has (C#: ExpressionMap). */
export interface ExpressionMap {
  /** The model's own names of the expressions this map writes, in the order of apply's output. */
  readonly driven: readonly string[]
  /** True when the model has (nearly) all 52 ARKit shapes as expressions and they are driven one to one. */
  readonly perfectSync: boolean
  /** Fill `output` (at least driven.length long) with each driven expression's weight, every one finite and in 0..1. */
  apply(arkit52: ArrayLike<number>, output: Float32Array | number[]): void
}

// The channels computed from a frame in preset mode, in this order (C#: ExpressionMap.ChannelNames).
const CHANNELS = [
  'happy', 'angry', 'sad', 'surprised', 'aa', 'ih', 'ou', 'ee', 'oh', 'blink', 'blinkLeft', 'blinkRight', 'lookUp', 'lookDown', 'lookLeft', 'lookRight',
] as const
const C = Object.fromEntries(CHANNELS.map((n, i) => [n, i])) as Record<(typeof CHANNELS)[number], number>

const clamp01 = (x: number): number => (!Number.isFinite(x) ? 0 : x < 0 ? 0 : x > 1 ? 1 : x)

const ix = (name: (typeof ARKIT_52)[number]): number => {
  const i = (ARKIT_52 as readonly string[]).indexOf(name)
  if (i < 0) throw new Error(`ARKit blendshape "${name}" is not in ARKIT_52`)
  return i
}
const IX = {
  browDownLeft: ix('browDownLeft'), browDownRight: ix('browDownRight'), browInnerUp: ix('browInnerUp'),
  browOuterUpLeft: ix('browOuterUpLeft'), browOuterUpRight: ix('browOuterUpRight'),
  cheekSquintLeft: ix('cheekSquintLeft'), cheekSquintRight: ix('cheekSquintRight'),
  eyeBlinkLeft: ix('eyeBlinkLeft'), eyeBlinkRight: ix('eyeBlinkRight'),
  eyeWideLeft: ix('eyeWideLeft'), eyeWideRight: ix('eyeWideRight'),
  eyeLookUpLeft: ix('eyeLookUpLeft'), eyeLookUpRight: ix('eyeLookUpRight'),
  eyeLookDownLeft: ix('eyeLookDownLeft'), eyeLookDownRight: ix('eyeLookDownRight'),
  eyeLookInLeft: ix('eyeLookInLeft'), eyeLookInRight: ix('eyeLookInRight'),
  eyeLookOutLeft: ix('eyeLookOutLeft'), eyeLookOutRight: ix('eyeLookOutRight'),
  jawOpen: ix('jawOpen'),
  mouthFunnel: ix('mouthFunnel'), mouthPucker: ix('mouthPucker'),
  mouthSmileLeft: ix('mouthSmileLeft'), mouthSmileRight: ix('mouthSmileRight'),
  mouthFrownLeft: ix('mouthFrownLeft'), mouthFrownRight: ix('mouthFrownRight'),
  mouthStretchLeft: ix('mouthStretchLeft'), mouthStretchRight: ix('mouthStretchRight'),
  noseSneerLeft: ix('noseSneerLeft'), noseSneerRight: ix('noseSneerRight'),
} as const

const avg = (a: ArrayLike<number>, l: number, r: number): number => (clamp01(a[l]!) + clamp01(a[r]!)) * 0.5

/** All the preset channels from one frame (the model keeps only the ones it has). C#: ExpressionMap.Compute. */
function compute(a: ArrayLike<number>, c: Float32Array): void {
  const jaw = clamp01(a[IX.jawOpen]!)
  const funnel = clamp01(a[IX.mouthFunnel]!)
  const pucker = clamp01(a[IX.mouthPucker]!)
  const stretch = avg(a, IX.mouthStretchLeft, IX.mouthStretchRight)
  const smile = avg(a, IX.mouthSmileLeft, IX.mouthSmileRight)
  const frown = avg(a, IX.mouthFrownLeft, IX.mouthFrownRight)
  const browDown = avg(a, IX.browDownLeft, IX.browDownRight)
  const browUp = Math.max(clamp01(a[IX.browInnerUp]!), avg(a, IX.browOuterUpLeft, IX.browOuterUpRight))
  const sneer = avg(a, IX.noseSneerLeft, IX.noseSneerRight)
  const cheek = avg(a, IX.cheekSquintLeft, IX.cheekSquintRight)
  const wide = avg(a, IX.eyeWideLeft, IX.eyeWideRight)

  c[C.happy] = clamp01(smile * 1.5 + cheek * 0.3)
  c[C.sad] = clamp01(frown * 1.4 + clamp01(a[IX.browInnerUp]!) * 0.5)
  c[C.angry] = clamp01(browDown * 0.9 + sneer * 0.5)
  c[C.surprised] = clamp01(wide * 0.8 + browUp * 0.4)

  // the five vowels, normalised so that together they never exceed 1 (see the C# comment)
  let aa = jaw
  let ou = pucker
  let oh = funnel
  let ee = stretch
  let ih = 0.6 * Math.min(stretch, jaw)
  const sum = aa + ih + ou + ee + oh
  if (sum > 1) {
    const k = 1 / sum
    aa *= k
    ih *= k
    ou *= k
    ee *= k
    oh *= k
  }
  c[C.aa] = aa
  c[C.ih] = ih
  c[C.ou] = ou
  c[C.ee] = ee
  c[C.oh] = oh

  const left = clamp01(a[IX.eyeBlinkLeft]!)
  const right = clamp01(a[IX.eyeBlinkRight]!)
  c[C.blinkLeft] = left
  c[C.blinkRight] = right
  c[C.blink] = (left + right) * 0.5

  // gaze as expressions; "left" is the avatar's left eye looking outward and its right eye looking inward. UNVERIFIED on screen.
  c[C.lookUp] = avg(a, IX.eyeLookUpLeft, IX.eyeLookUpRight)
  c[C.lookDown] = avg(a, IX.eyeLookDownLeft, IX.eyeLookDownRight)
  c[C.lookLeft] = (clamp01(a[IX.eyeLookOutLeft]!) + clamp01(a[IX.eyeLookInRight]!)) * 0.5
  c[C.lookRight] = (clamp01(a[IX.eyeLookOutRight]!) + clamp01(a[IX.eyeLookInLeft]!)) * 0.5
}

function checkArgs(arkit52: ArrayLike<number>, output: ArrayLike<number>, drivenCount: number): void {
  if (!arkit52 || arkit52.length !== ARKIT_52.length) throw new Error(`a face frame holds exactly ${ARKIT_52.length} weights`)
  if (!output || output.length < drivenCount) throw new Error(`output must hold at least ${drivenCount} weights`)
}

/** The map for one model, given the names of the expressions it has (compared without regard to case). C#: Vrm1Expressions.Build. */
export function buildExpressionMap(available: Iterable<string> | null | undefined): ExpressionMap {
  const names = new Map<string, string>() // lower case -> the model's own spelling (first wins)
  if (available) for (const n of available) if (typeof n === 'string' && n.length > 0 && !names.has(n.toLowerCase())) names.set(n.toLowerCase(), n)

  const perfectNames: string[] = []
  const perfectIndexes: number[] = []
  ARKIT_52.forEach((shape, i) => {
    const own = names.get(shape.toLowerCase())
    if (own !== undefined) {
      perfectNames.push(own)
      perfectIndexes.push(i)
    }
  })
  if (perfectNames.length >= PERFECT_SYNC_MINIMUM) {
    return {
      driven: perfectNames,
      perfectSync: true,
      apply(arkit52, output) {
        checkArgs(arkit52, output, perfectNames.length)
        for (let i = 0; i < perfectIndexes.length; i++) output[i] = clamp01(arkit52[perfectIndexes[i]!]!)
      },
    }
  }

  const driven: string[] = []
  const source: number[] = []
  const add = (channel: number): void => {
    const own = names.get(CHANNELS[channel]!.toLowerCase())
    if (own !== undefined) {
      driven.push(own)
      source.push(channel)
    }
  }
  for (const n of ['happy', 'angry', 'sad', 'surprised', 'aa', 'ih', 'ou', 'ee', 'oh'] as const) add(C[n])
  const hasLeft = names.has('blinkleft')
  const hasRight = names.has('blinkright')
  if (hasLeft || hasRight) {
    if (hasLeft) add(C.blinkLeft)
    if (hasRight) add(C.blinkRight)
  } else add(C.blink)
  for (const n of ['lookUp', 'lookDown', 'lookLeft', 'lookRight'] as const) add(C[n])

  const channels = new Float32Array(CHANNELS.length)
  return {
    driven,
    perfectSync: false,
    apply(arkit52, output) {
      checkArgs(arkit52, output, driven.length)
      compute(arkit52, channels)
      for (let i = 0; i < source.length; i++) output[i] = channels[source[i]!]!
    },
  }
}

/**
 * The baseline mood as preset weights: the label picks the preset and the strength of the mood (the larger of |valence| and
 * |arousal|) sets how far it goes, from 0.35 to 1. neutral and thinking have no preset; shy is a softened relaxed. Combine it
 * with the face frame by taking the larger weight per expression. C#: Vrm1Expressions.FromAffect.
 */
export function presetWeightsFromAffect(affect: Affect | null | undefined): Readonly<Record<string, number>> {
  const result: Record<string, number> = {}
  if (!affect || !affect.label) return result
  const strength = clamp01(Math.max(Math.abs(affect.valence), Math.abs(affect.arousal)))
  const weight = clamp01(0.35 + 0.65 * strength)
  switch (affect.label) {
    case 'happy':
    case 'sad':
    case 'angry':
    case 'relaxed':
    case 'surprised':
      result[affect.label] = weight
      break
    case 'shy':
      result.relaxed = 0.6 * weight
      break
  }
  return result
}
