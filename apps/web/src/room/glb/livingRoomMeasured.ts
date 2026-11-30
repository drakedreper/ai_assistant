import type { V3 } from '../constants'

/**
 * Everything specific to the real exported living room (content/rooms/living-room.glb, UniGLTF export of the Unity scene
 * NeuMoonBase), in ONE place. MEASURED ON 2026-11-30 against that file (gltf-transform bounds of all 316 meshes, plus a floor
 * plan of the furniture), in the GLB's own frame: metres, y up, floor at y = 0. UniGLTF flips Unity's z: Unity z -0.5..11.5
 * is glTF z -11.5..0.5. The file is the whole flat (bedroom, bathroom, an office strip, the living room and kitchen), so the
 * box below is far bigger than the room she lives in; the numbers that follow are for the living room proper.
 *
 * Living room floor plan (x east, z south; north is -z): walls at x -1.75 (west, sofa side) and x 5.25 (east; kitchen units
 * 4.4..5.15), a wall at z -7.25 (north), the wardrobe wall at z -0.1 (south, wardrobe 3.5 m wide at x -1.4..2.1). A sofa at
 * x -1.57..-0.44, z -6.4..-4.1 and a coffee table at x 0.3..1.4, z -6.2..-4.4. The floor south of the table is open.
 *
 * If the file is re-exported with another layout, run the match check below (`isMeasuredRoom`): a room that no longer matches
 * falls back to the generic layout (rug = middle of the room, no interior limits) instead of using stale numbers.
 */
export const LIVING_ROOM = {
  /** Bounds of the whole file when measured. */
  bounds: { min: [-10.0, -0.035, -11.51] as V3, max: [5.6, 3.98, 0.75] as V3 },
  /** How far each bound may differ before the file is taken as another room. */
  tolerance: 0.4,
  /** Open floor of the living room: the camera never leaves this box (x and z, GLB frame). */
  interior: { minX: -1.5, maxX: 4.2, minZ: -6.9, maxZ: -0.35 },
  /** Where she stands (GLB frame): open floor in front of the sofa and table, facing south. */
  athena: { x: 0.9, z: -2.9 },
  /** Camera: a slight view from the south-east, a little above eye level, looking at her. */
  camera: { az: 0.3, el: 0.2, fov: 50, targetY: 0.95 },
} as const

/** True when the measured bounds of a loaded room are the ones the numbers above were taken from. */
export function isMeasuredRoom(min: V3, max: V3): boolean {
  const t = LIVING_ROOM.tolerance
  return [0, 1, 2].every((i) => Math.abs((min[i] ?? NaN) - LIVING_ROOM.bounds.min[i]!) <= t && Math.abs((max[i] ?? NaN) - LIVING_ROOM.bounds.max[i]!) <= t)
}
