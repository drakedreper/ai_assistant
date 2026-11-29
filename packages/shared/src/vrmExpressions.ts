/**
 * TypeScript port of unity/Packages/com.mira.stage/Runtime/Vrm1Expressions.cs (plan phase 4, web avatar): a 52-weight
 * ARKit face frame to the VRM 1.0 expressions a model has, and a baseline mood to preset weights.
 *
 * WAVE 0 STUB: the types and constants are final; the function bodies are filled in by the phase 4 web builder, with a
 * parity test against the C# golden fixtures. Until then they throw, so nothing can use a half-built mapping silently.
 */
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

const notImplemented = (what: string): never => {
  throw new Error(`vrmExpressions.${what}: not implemented yet (phase 4 fills it in)`)
}

/** The map for one model, given the names of the expressions it has (compared without regard to case). C#: Vrm1Expressions.Build. */
export function buildExpressionMap(available: Iterable<string>): ExpressionMap {
  void available
  return notImplemented('buildExpressionMap')
}

/** The baseline mood as preset weights (only the presets that are driven). C#: Vrm1Expressions.FromAffect. */
export function presetWeightsFromAffect(affect: Affect): Readonly<Record<string, number>> {
  void affect
  return notImplemented('presetWeightsFromAffect')
}
