import { SPOTS, type PropId, type V3 } from '../constants'
import type { RoomMode } from '../../state/store'
import { LIVING_ROOM, isMeasuredRoom } from './livingRoomMeasured'

/**
 * The pure parts of the room model: which named nodes of the GLB mean what, where the room sits in the scene's frame, the
 * hotspots, and the camera framing. No three.js here, so it runs in plain vitest. The scene stays in the diorama's frame
 * (SPOTS, GAZE and the avatar keep their numbers): the ROOM is moved so that its rug point lands on SPOTS.rug and its floor
 * on y = 0, never the avatar.
 */

/** The frame rate of the room: 30 fps, 24 in the mini window, 20 for the frozen screenshots. */
export function frameRate(mode: RoomMode, isStatic: boolean): number {
  return isStatic ? 20 : mode === 'mini' ? 24 : 30
}

export const SPOT_KEYS = ['rug', 'desk', 'bed', 'window', 'camera'] as const
export type SpotKey = (typeof SPOT_KEYS)[number]
export const HOTSPOT_KEYS: readonly PropId[] = ['calendar', 'work', 'brain', 'money']

export type AnchorKey = SpotKey | `hotspot_${PropId}`
/** A named node: its world centre and, for a mesh, its box size. */
export interface Anchor {
  position: V3
  size?: V3
}
export interface Bounds {
  min: V3
  max: V3
}

/** A room smaller than MIN_ROOM_SIDE or larger than MAX_ROOM_SIDE (either side) is taken as the wrong units and is not used. */
export const MIN_ROOM_SIDE = 2
export const MAX_ROOM_SIDE = 200
export const MAX_LIGHTS = 4

const NAME = /^(anchor|hotspot)[_ -]([a-z]+)(?:[_ -]?\d+)?(?:\.\d+)?$/i
const LIGHT = /^light(?:[_ -][a-z0-9]+)*(?:\.\d+)?$/i

/** What a GLB node name means: `anchor_rug` (also bed, desk, window, camera), `hotspot_calendar` (work, brain, money), `light_*`. Case and a copy suffix (".001") do not matter. */
export function classifyNode(name: string): { kind: 'anchor'; key: AnchorKey } | { kind: 'light' } | undefined {
  if (LIGHT.test(name.trim())) return { kind: 'light' }
  const m = NAME.exec(name.trim())
  if (!m) return undefined
  const word = (m[2] ?? '').toLowerCase()
  const kind = (m[1] ?? '').toLowerCase()
  if (kind === 'anchor' && (SPOT_KEYS as readonly string[]).includes(word)) return { kind: 'anchor', key: word as SpotKey }
  if (kind === 'hotspot' && (HOTSPOT_KEYS as readonly string[]).includes(word)) return { kind: 'anchor', key: `hotspot_${word as PropId}` }
  return undefined
}

export interface Found {
  anchors: Partial<Record<AnchorKey, Anchor>>
  lights: V3[]
}

export interface RoomHotspot {
  id: PropId
  position: V3
  size: V3
}

export interface FloorBox {
  minX: number
  maxX: number
  minZ: number
  maxZ: number
}
/** The open floor the camera may be over, minus the boxes (wardrobes, open doors) it must never be inside. */
export interface CameraLimits extends FloorBox {
  blocked?: FloorBox[]
}

export interface RoomLayout {
  /** Added to every GLB coordinate (the room group's position). */
  offset: V3
  /** The point the camera looks at, in the scene frame. */
  target: V3
  /** Camera direction from an `anchor_camera` node (azimuth, elevation in radians), when the room has one. */
  view?: { az: number; el: number }
  /** Vertical field of view of the camera in this room (degrees), when the room wants another than the diorama's. */
  fov?: number
  /** The box the camera must stay in (scene frame, x and z), so it never ends up inside a wall, and the furniture inside it it must not enter. */
  limits?: CameraLimits
  hotspots: RoomHotspot[]
  lights: V3[]
  /** Half the room's longer side, within bounds: how far the shadow camera must see. */
  shadowExtent: number
}

const moveBox = (b: FloorBox, o: V3): FloorBox => ({ minX: b.minX + o[0], maxX: b.maxX + o[0], minZ: b.minZ + o[2], maxZ: b.maxZ + o[2] })
const finite = (v: readonly number[]): boolean => v.every((n) => Number.isFinite(n))
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
export const DEFAULT_HOTSPOT_SIZE: V3 = [0.8, 0.8, 0.8]
const clamp = (n: number): number => Math.min(3, Math.max(0.3, n))
const clampSize = (s: V3 | undefined): V3 => (s && finite(s) ? [clamp(s[0]), clamp(s[1]), clamp(s[2])] : DEFAULT_HOTSPOT_SIZE)

/** Camera direction from the target to an `anchor_camera` node: azimuth about y (0 = +z), elevation clamped to a sane band. */
export function viewFromAnchor(target: V3, camera: V3): { az: number; el: number } | undefined {
  const dx = camera[0] - target[0]
  const dy = camera[1] - target[1]
  const dz = camera[2] - target[2]
  const flat = Math.hypot(dx, dz)
  if (!finite([dx, dy, dz]) || flat < 0.5) return undefined
  return { az: Math.atan2(dx, dz), el: Math.min(0.9, Math.max(0.1, Math.atan2(dy, flat))) }
}

/**
 * Where the room goes and what is in it. Undefined (the diorama stays) when the bounds are empty or the room is not between
 * MIN_ROOM_SIDE and MAX_ROOM_SIDE metres on both sides. Hotspots only exist where the room has a node for them (a hotspot
 * on empty air is worse than none; the HUD buttons always work): `hotspot_work` may be given by `anchor_desk`.
 */
export function buildLayout(bounds: Bounds, found: Found, rug: { x: number; z: number } = SPOTS.rug): RoomLayout | undefined {
  if (!finite(bounds.min) || !finite(bounds.max)) return undefined
  const w = bounds.max[0] - bounds.min[0]
  const d = bounds.max[2] - bounds.min[2]
  if (w < MIN_ROOM_SIDE || d < MIN_ROOM_SIDE || w > MAX_ROOM_SIDE || d > MAX_ROOM_SIDE) return undefined
  const usable = (a: Anchor | undefined): a is Anchor => a !== undefined && finite(a.position)
  const rugAnchor = found.anchors.rug
  const measured = isMeasuredRoom(bounds.min, bounds.max)
  const spot = measured ? LIVING_ROOM.athena : undefined
  const rx = spot ? spot.x : usable(rugAnchor) ? rugAnchor.position[0] : (bounds.min[0] + bounds.max[0]) / 2
  const rz = spot ? spot.z : usable(rugAnchor) ? rugAnchor.position[2] : (bounds.min[2] + bounds.max[2]) / 2
  const offset: V3 = [rug.x - rx, -bounds.min[1], rug.z - rz]
  const target: V3 = [rug.x, measured ? LIVING_ROOM.camera.targetY : 0.98, rug.z]
  const hotspots: RoomHotspot[] = []
  for (const id of HOTSPOT_KEYS) {
    const a = found.anchors[`hotspot_${id}`] ?? (id === 'work' ? found.anchors.desk : undefined)
    if (usable(a)) hotspots.push({ id, position: add(a.position, offset), size: clampSize(a.size) })
  }
  const cam = found.anchors.camera
  const view = measured ? { az: LIVING_ROOM.camera.az, el: LIVING_ROOM.camera.el } : usable(cam) ? viewFromAnchor(target, add(cam.position, offset)) : undefined
  const i = LIVING_ROOM.interior
  return {
    offset,
    target,
    ...(view ? { view } : {}),
    ...(measured
      ? {
          fov: LIVING_ROOM.camera.fov,
          limits: { ...moveBox(i, offset), blocked: LIVING_ROOM.blocked.map((b) => moveBox(b, offset)) },
        }
      : {}),
    hotspots,
    lights: found.lights.filter((l) => finite(l)).slice(0, MAX_LIGHTS).map((l) => add(l, offset)),
    shadowExtent: measured ? 5 : Math.min(12, Math.max(3.6, Math.max(w, d) / 2)),
  }
}

/** Half extents (world units) the picture must hold. The diorama's numbers are the ones the old rig had, tuned by eye. */
export function dioramaNeeds(mode: RoomMode, aspect: number): { needH: number; needW: number } {
  const wide = aspect > 1.45
  return {
    needH: mode === 'mini' ? 2.2 : mode !== 'full' && wide ? 2.18 : 2.3,
    needW: mode === 'mini' ? 2.7 : aspect < 1 ? 2.5 : 2.85,
  }
}

/**
 * The same for the real room (measured, 50 degree field of view): her whole figure plus the room around her. Tuned by eye on
 * 2026-11-30 against living-room.glb at 398x464 (quarter), 754x538 (half), 1510x830 (full) and 318x238 (mini).
 */
export function roomNeeds(mode: RoomMode, aspect: number): { needH: number; needW: number } {
  return { needH: mode === 'mini' ? 1.25 : aspect > 1.45 ? 1.45 : 1.4, needW: mode === 'mini' ? 1.6 : aspect < 1 ? 1.55 : 1.9 }
}

/** The real room's vertical field of view: the measured one, narrower on a wide panel so the dark wall edges at the sides stay out of the picture. */
export function roomFov(base: number, mode: RoomMode, aspect: number): number {
  return mode !== 'mini' && aspect > 1.45 ? base * 0.9 : base
}

/** How far (metres) the camera keeps from every wall and blocked box: the near plane must never touch a surface. */
export const CAMERA_MARGIN = 0.35

/** True when a floor point (x, z) is usable for the camera: inside the open floor less the margin, outside every blocked box plus the margin. */
export function cameraPointOk(x: number, z: number, limits: CameraLimits, margin = CAMERA_MARGIN): boolean {
  if (x < limits.minX + margin || x > limits.maxX - margin || z < limits.minZ + margin || z > limits.maxZ - margin) return false
  return !(limits.blocked ?? []).some((b) => x > b.minX - margin && x < b.maxX + margin && z > b.minZ - margin && z < b.maxZ + margin)
}

/**
 * Keep the camera in the room: walk from the target towards the wanted position and stop at the last usable point, so the
 * camera keeps its viewing direction and only comes closer (it is never pushed sideways into a wall or a wardrobe, which is
 * what clamping x and z did). y moves with it along the same line. Without limits the position is returned as is.
 */
export function fitToLimits(target: V3, p: V3, limits: RoomLayout['limits'], margin = CAMERA_MARGIN): V3 {
  if (!limits || cameraPointOk(p[0], p[2], limits, margin)) return p
  const STEPS = 96
  let best = 0
  for (let k = 1; k <= STEPS; k++) {
    const t = k / STEPS
    if (!cameraPointOk(target[0] + (p[0] - target[0]) * t, target[2] + (p[2] - target[2]) * t, limits, margin)) break
    best = t
  }
  // never closer than a metre: a target outside the usable floor (a bad layout) must not put the camera on her face
  const len = Math.hypot(p[0] - target[0], p[1] - target[1], p[2] - target[2])
  const t = Math.max(best, len > 0 ? Math.min(1, 1 / len) : 1)
  return [target[0] + (p[0] - target[0]) * t, target[1] + (p[1] - target[1]) * t, target[2] + (p[2] - target[2]) * t]
}

/**
 * Zoom in the room: 0 is a face close-up (head and shoulders, like a video call), 1 the whole figure in the room. The
 * default is the close-up; the mouse wheel moves between the two.
 */
export const DEFAULT_ROOM_ZOOM = 0
/** Half extents of the close-up: her head and shoulders. */
export const CLOSEUP_NEED = { needH: 0.42, needW: 0.4 } as const
/** The close-up looks from about eye height (the full view looks down a little). */
export const CLOSEUP_EL = 0.04
/** How much one wheel notch (deltaY 100) moves the zoom. */
export const WHEEL_STEP = 0.12

/** The zoom after a wheel event: down (positive deltaY) zooms out, up zooms in; lines and pages count as 33 and 400 pixels. */
export function zoomAfterWheel(zoom: number, deltaY: number, deltaMode = 0): number {
  const px = deltaY * (deltaMode === 1 ? 33 : deltaMode === 2 ? 400 : 1)
  if (!Number.isFinite(px)) return zoom
  return Math.min(1, Math.max(0, zoom + (px / 100) * WHEEL_STEP))
}

/**
 * The framing at a zoom: half extents (geometric blend, so each wheel notch feels the same), the target (her head at 0, the
 * room's target at 1) and the elevation. `head` undefined (no model yet) uses the room target raised to head height.
 */
export function zoomFraming(
  zoom: number,
  wide: { needH: number; needW: number; target: V3; el: number },
  head: V3 | undefined,
): { needH: number; needW: number; target: V3; el: number } {
  const z = Math.min(1, Math.max(0, Number.isFinite(zoom) ? zoom : DEFAULT_ROOM_ZOOM))
  const t = z * z * (3 - 2 * z) // eased at both ends
  const face: V3 = head ?? [wide.target[0], 1.45, wide.target[2]]
  const geo = (a: number, b: number) => a * Math.pow(b / a, t)
  const lerp = (a: number, b: number) => a + (b - a) * t
  return {
    needH: geo(CLOSEUP_NEED.needH, wide.needH),
    needW: geo(CLOSEUP_NEED.needW, wide.needW),
    target: [lerp(face[0], wide.target[0]), lerp(face[1], wide.target[1]), lerp(face[2], wide.target[2])],
    el: lerp(CLOSEUP_EL, wide.el),
  }
}

/** The widest field of view the room camera may open to when it has to come closer than the framing wants. */
export const MAX_ROOM_FOV = 72

/** The vertical field of view (degrees) that fits a needH x needW half-extent box at distance d: the base one, wider when d is short. */
export function fovForDistance(baseFov: number, needH: number, needW: number, aspect: number, d: number): number {
  if (!(d > 0)) return baseFov
  const a = Math.max(0.05, Number.isFinite(aspect) ? aspect : 1)
  const want = (2 * Math.atan(Math.max(needH, needW / a) / d) * 180) / Math.PI
  return Math.min(MAX_ROOM_FOV, Math.max(baseFov, want))
}

/** Keep a camera position inside the room's floor box (x and z; y untouched). Without limits the position is returned as is. */
export function clampToLimits(p: V3, limits: RoomLayout['limits']): V3 {
  if (!limits) return p
  return [Math.min(limits.maxX, Math.max(limits.minX, p[0])), p[1], Math.min(limits.maxZ, Math.max(limits.minZ, p[2]))]
}

/** Camera distance so a needH x needW half-extent box fits a panel of this aspect at this vertical field of view (degrees). */
export function frameDistance(needH: number, needW: number, aspect: number, fovDeg: number): number {
  const tanH = Math.tan((fovDeg * Math.PI) / 360)
  const a = Math.max(0.05, Number.isFinite(aspect) ? aspect : 1)
  return Math.max(needH / tanH, needW / (a * tanH))
}

/** A point on the orbit around `target`: azimuth about y (0 = +z), elevation above the floor plane. */
export function orbitPosition(target: V3, d: number, az: number, el: number): V3 {
  const ce = Math.cos(el)
  return [target[0] + d * Math.sin(az) * ce, target[1] + d * Math.sin(el), target[2] + d * Math.cos(az) * ce]
}

/** The diorama's resting orbit (azimuth and elevation in radians). */
export const DIORAMA_VIEW = { az: 0.56, el: 0.4 } as const
