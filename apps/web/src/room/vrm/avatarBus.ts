import { CLOSED_MOUTH } from './visemes'
import type { Mouth } from './visemes'

/**
 * The hand-over between the voice side (voice/*, which knows what is audible) and the avatar (the VRM, which draws it).
 * A module-level mutable record on purpose: the avatar reads it inside its per-frame loop, so nothing here may cause a
 * React re-render. It holds no audio and no text, only a few numbers.
 */
export interface AvatarBusState {
  /** Vowel weights from the audio energy (the amplitude fallback), already smoothed. */
  mouth: Mouth
  /** Backend ARKit face frame due now, when the backend sends them (then it wins over `mouth`). */
  face: Float32Array | undefined
  /** An utterance is audible. */
  speaking: boolean
  /** performance.now() of the last write to mouth or face: older than STALE_MS means the voice went quiet. */
  updatedAt: number
}

/** A mouth value older than this is dropped (the player stopped reporting). */
export const MOUTH_STALE_MS = 200

export const avatarBus: AvatarBusState = { mouth: { ...CLOSED_MOUTH }, face: undefined, speaking: false, updatedAt: 0 }

const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now())

export function setBusMouth(m: Mouth): void {
  Object.assign(avatarBus.mouth, m)
  avatarBus.updatedAt = now()
}
export function setBusFace(f: Float32Array | undefined): void {
  avatarBus.face = f
  if (f) avatarBus.updatedAt = now()
}
export function setBusSpeaking(on: boolean): void {
  avatarBus.speaking = on
  if (!on) {
    Object.assign(avatarBus.mouth, CLOSED_MOUTH)
    avatarBus.face = undefined
  }
}
export function resetBus(): void {
  setBusSpeaking(false)
  avatarBus.updatedAt = 0
}
/** True when the bus holds a value fresh enough to drive the mouth. */
export function busFresh(at: number = now()): boolean {
  return avatarBus.updatedAt > 0 && at - avatarBus.updatedAt <= MOUTH_STALE_MS
}
