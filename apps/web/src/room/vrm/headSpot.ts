/**
 * Where her head is, in the scene frame, written every frame by the VRM character (VrmCharacter.tsx) and read by the room
 * camera for the face close-up. A plain module object so the camera never imports the lazy three-vrm chunk.
 */
export const herHead = { x: 0, y: 0, z: 0, at: 0 }

/** The head position written within the last second, or undefined (no model, or not drawn). */
export function headSpot(now: number = performance.now()): [number, number, number] | undefined {
  return herHead.at > 0 && now - herHead.at <= 1000 ? [herHead.x, herHead.y, herHead.z] : undefined
}
