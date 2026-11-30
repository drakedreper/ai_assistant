import { GAZE } from '../constants'
import type { LookTarget, V3 } from '../constants'

/**
 * Where her eyes go in the Room, as a world point for vrm.lookAt.target. The same targets and the same numbers the
 * procedural Character uses (GAZE in constants.ts), so swapping the avatar does not change where she looks.
 */

export type GlanceKind = 'none' | 'window' | 'screen' | 'floor'

/** The look in the world. `camera` is the camera position, `pointer` the normalised pointer (-1..1), `motion` 0..1 (0 = reduced motion). */
export function resolveLookTarget(look: LookTarget, camera: V3, pointer: { x: number; y: number }, motion: number, glance: GlanceKind = 'none'): V3 {
  if (glance === 'floor') return [GAZE.floor[0], GAZE.floor[1], GAZE.floor[2]]
  const l: LookTarget = glance === 'window' ? 'window' : glance === 'screen' ? 'screen' : look
  if (l === 'user') return [camera[0] + pointer.x * 2.2 * motion, camera[1] + pointer.y * 1.4 * motion, camera[2]]
  if (l === 'screen') return [GAZE.screen[0], GAZE.screen[1], GAZE.screen[2]]
  if (l === 'window') return [GAZE.window[0], GAZE.window[1], GAZE.window[2]]
  return [l.x * 2.5, 1.2 + l.y * 1.5, 3]
}

/**
 * Idle glances, like the procedural Character's: while she is idle and looking at you she now and then looks at the window,
 * the screen or the floor and comes back; thinking looks at the window; working mostly looks at the screen. `rng` is
 * injectable, and `frozen` (the ?static screenshots) switches the randomness off.
 */
export class GazeController {
  private glance: GlanceKind = 'none'
  private left = 2

  constructor(
    private readonly rng: () => number = Math.random,
    private readonly frozen = false,
  ) {}

  update(dt: number, state: 'idle' | 'listening' | 'thinking' | 'speaking' | 'working' | 'sleeping', look: LookTarget): GlanceKind {
    const step = Number.isFinite(dt) && dt > 0 ? Math.min(dt, 0.25) : 0
    if (state === 'thinking') return (this.glance = 'window')
    if (state === 'sleeping' || state === 'speaking' || state === 'listening') return (this.glance = 'none')
    if (state === 'working') {
      this.left -= this.frozen ? 0 : step
      if (this.left <= 0) {
        this.glance = this.glance === 'screen' && this.rng() < 0.5 ? 'none' : 'screen'
        this.left = this.glance === 'none' ? 1.1 + this.rng() * 1.2 : 3 + this.rng() * 4
      }
      return this.glance === 'none' ? 'none' : 'screen'
    }
    // idle
    if (look !== 'user' || this.frozen) return (this.glance = 'none')
    this.left -= step
    if (this.left <= 0) {
      const r = this.rng()
      this.glance = r < 0.45 ? 'none' : r < 0.7 ? 'window' : r < 0.85 ? 'screen' : 'floor'
      this.left = this.glance === 'none' ? 2 + this.rng() * 3 : 1.4 + this.rng() * 1.6
    }
    return this.glance
  }
}
