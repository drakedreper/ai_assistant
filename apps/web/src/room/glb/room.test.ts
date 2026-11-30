import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { SPOTS } from '../constants'
import {
  DIORAMA_VIEW,
  MAX_LIGHTS,
  MAX_ROOM_SIDE,
  MIN_ROOM_SIDE,
  buildLayout,
  classifyNode,
  CAMERA_MARGIN,
  CLOSEUP_EL,
  CLOSEUP_NEED,
  DEFAULT_ROOM_ZOOM,
  WHEEL_STEP,
  zoomAfterWheel,
  zoomFraming,
  MAX_ROOM_FOV,
  cameraPointOk,
  clampToLimits,
  fitToLimits,
  fovForDistance,
  dioramaNeeds,
  frameDistance,
  frameRate,
  orbitPosition,
  roomFov,
  roomNeeds,
  viewFromAnchor,
  type Found,
} from './roomLayout'
import { loadRoomUrl, pickRoomUrl } from './roomSource'
import { LIVING_ROOM, isMeasuredRoom } from './livingRoomMeasured'

const sha = 'a'.repeat(64)
const room = (path: string, id = 'r', name?: string) => ({ path, bytes: 10, sha256: sha, id, ...(name ? { name } : {}) })
const manifest = (rooms: unknown[]) => ({ generatedAt: '2026-11-30T10:00:00.000Z', rooms, characters: [] })

describe('which room is loaded', () => {
  it('none for an empty manifest, a malformed one and a non-object', () => {
    expect(pickRoomUrl(manifest([]))).toBeUndefined()
    expect(pickRoomUrl({ rooms: 'x' })).toBeUndefined()
    expect(pickRoomUrl(null)).toBeUndefined()
  })
  it('only rooms/<file>.glb counts', () => {
    expect(pickRoomUrl(manifest([room('rooms/a.vrm'), room('characters/a.glb'), room('rooms/sub/a.glb')]))).toBeUndefined()
    expect(pickRoomUrl(manifest([room('rooms/a.glb')]))).toBe('/api/content/files/rooms/a.glb')
  })
  it('a living room first, then alphabetical, whatever the manifest order', () => {
    const rooms = [room('rooms/b.glb', 'b'), room('rooms/a.glb', 'a'), room('rooms/zz.glb', 'zz', 'Living room')]
    expect(pickRoomUrl(manifest(rooms))).toBe('/api/content/files/rooms/zz.glb')
    expect(pickRoomUrl(manifest([room('rooms/b.glb', 'b'), room('rooms/a.glb', 'a')]))).toBe('/api/content/files/rooms/a.glb')
  })
  it('asks once, caches "none", and a failing or refused request means the diorama', async () => {
    let calls = 0
    const ok = (async () => (calls++, new Response(JSON.stringify(manifest([room('rooms/a.glb')])), { status: 200 }))) as unknown as typeof fetch
    expect(await loadRoomUrl(ok, true)).toBe('/api/content/files/rooms/a.glb')
    expect(await loadRoomUrl(ok)).toBe('/api/content/files/rooms/a.glb')
    expect(calls).toBe(1)
    expect(await loadRoomUrl((async () => new Response('no', { status: 404 })) as unknown as typeof fetch, true)).toBeUndefined()
    expect(await loadRoomUrl((async () => { throw new Error('down') }) as unknown as typeof fetch, true)).toBeUndefined()
    await loadRoomUrl(ok, true)
  })
})

describe('named nodes', () => {
  it('reads anchors, hotspots and lights, ignoring case and a copy suffix', () => {
    expect(classifyNode('anchor_rug')).toEqual({ kind: 'anchor', key: 'rug' })
    expect(classifyNode('Anchor_Camera.001')).toEqual({ kind: 'anchor', key: 'camera' })
    expect(classifyNode('hotspot_calendar')).toEqual({ kind: 'anchor', key: 'hotspot_calendar' })
    expect(classifyNode('light_2')).toEqual({ kind: 'light' })
    expect(classifyNode('light_lamp')).toEqual({ kind: 'light' })
  })
  it('anything else is just furniture', () => {
    for (const n of ['Sofa', 'anchor_nothing', 'hotspot_rug', 'anchor_', 'my_anchor_rug', '']) expect(classifyNode(n)).toBeUndefined()
  })
})

const bounds = { min: [-10, 0.4, -0.5] as [number, number, number], max: [6, 4, 11.5] as [number, number, number] }
const none: Found = { anchors: {}, lights: [] }

describe('the room in the scene frame', () => {
  it('without anchors the middle of the room lands on her rug, the floor on y = 0, and there are no hotspots', () => {
    const l = buildLayout(bounds, none)!
    expect(l.offset).toEqual([SPOTS.rug.x + 2, -0.4, SPOTS.rug.z - 5.5])
    expect(l.hotspots).toEqual([])
    expect(l.view).toBeUndefined()
  })
  it('the rug anchor decides where she stands', () => {
    const l = buildLayout(bounds, { anchors: { rug: { position: [-3, 0.4, 2] } }, lights: [] })!
    expect(l.offset[0] + -3).toBeCloseTo(SPOTS.rug.x)
    expect(l.offset[2] + 2).toBeCloseTo(SPOTS.rug.z)
  })
  it('hotspots come from their nodes, moved with the room; the desk stands in for the work hotspot; sizes are clamped', () => {
    const l = buildLayout(bounds, {
      anchors: { desk: { position: [1, 1, 1] }, hotspot_calendar: { position: [0, 2, 0], size: [9, 0.01, 1] }, hotspot_brain: { position: [Number.NaN, 0, 0] } },
      lights: [],
    })!
    const byId = Object.fromEntries(l.hotspots.map((h) => [h.id, h]))
    expect(Object.keys(byId).sort()).toEqual(['calendar', 'work'])
    expect(byId.work!.position).toEqual([1 + l.offset[0], 1 + l.offset[1], 1 + l.offset[2]])
    expect(byId.calendar!.size).toEqual([3, 0.3, 1])
    expect(byId.work!.size).toEqual([0.8, 0.8, 0.8])
  })
  it('a room that is not believable keeps the diorama', () => {
    const sized = (w: number, d: number) => buildLayout({ min: [0, 0, 0], max: [w, 3, d] }, none)
    expect(sized(MIN_ROOM_SIDE - 0.1, 5)).toBeUndefined()
    expect(sized(5, MIN_ROOM_SIDE - 0.1)).toBeUndefined()
    expect(sized(MAX_ROOM_SIDE + 1, 5)).toBeUndefined()
    expect(sized(MIN_ROOM_SIDE, MAX_ROOM_SIDE)).toBeDefined()
    expect(buildLayout({ min: [Number.POSITIVE_INFINITY, 0, 0], max: [Number.NEGATIVE_INFINITY, 0, 0] }, none)).toBeUndefined()
  })
  it('at most MAX_LIGHTS lamps, finite ones only', () => {
    const lights: [number, number, number][] = Array.from({ length: 9 }, (_, i) => [i, 2, 0])
    lights.unshift([Number.NaN, 0, 0])
    expect(buildLayout(bounds, { anchors: {}, lights })!.lights).toHaveLength(MAX_LIGHTS)
  })
  it('the shadow camera covers a big room but never less than the diorama', () => {
    expect(buildLayout({ min: [0, 0, 0], max: [3, 3, 3] }, none)!.shadowExtent).toBe(3.6)
    expect(buildLayout(bounds, none)!.shadowExtent).toBe(8)
    expect(buildLayout({ min: [0, 0, 0], max: [150, 3, 100] }, none)!.shadowExtent).toBe(12)
  })
})

describe('camera framing', () => {
  it('the camera anchor sets the viewing direction, elevation kept in a sane band', () => {
    const t: [number, number, number] = [0, 1, 0]
    const v = viewFromAnchor(t, [3, 2.5, 3])!
    expect(v.az).toBeCloseTo(Math.PI / 4)
    expect(v.el).toBeGreaterThan(0.1)
    expect(viewFromAnchor(t, [3, 40, 0])!.el).toBe(0.9)
    expect(viewFromAnchor(t, [3, -9, 0])!.el).toBe(0.1)
    expect(viewFromAnchor(t, [0.1, 1, 0.1])).toBeUndefined()
  })
  it('the distance fits the tighter of height and width, so a narrow panel is wider than it is tall', () => {
    const tall = frameDistance(2, 2.5, 0.5, 30)
    const wide = frameDistance(2, 2.5, 2, 30)
    expect(tall).toBeGreaterThan(wide)
    expect(frameDistance(2, 2.5, 2, 30)).toBeCloseTo(2 / Math.tan((30 * Math.PI) / 360))
    expect(Number.isFinite(frameDistance(2, 2.5, 0, 30))).toBe(true)
    expect(Number.isFinite(frameDistance(2, 2.5, Number.NaN, 30))).toBe(true)
  })
  it('the diorama keeps the numbers it had (distance 7.3 at the full window, 16:9)', () => {
    const { needH, needW } = dioramaNeeds('full', 16 / 9)
    expect([needH, needW]).toEqual([2.3, 2.85])
    expect(dioramaNeeds('mini', 1)).toEqual({ needH: 2.2, needW: 2.7 })
    expect(dioramaNeeds('panel' as never, 2)).toEqual({ needH: 2.18, needW: 2.85 })
  })
  it('the orbit keeps its distance and starts in front, to the right', () => {
    const p = orbitPosition([0, 1, 0], 5, DIORAMA_VIEW.az, DIORAMA_VIEW.el)
    expect(Math.hypot(p[0], p[1] - 1, p[2])).toBeCloseTo(5)
    expect(p[0]).toBeGreaterThan(0)
    expect(p[2]).toBeGreaterThan(0)
  })
})

describe('the frame cap', () => {
  it('30 fps, 24 in the mini window, 20 for frozen screenshots', () => {
    expect(frameRate('full', false)).toBe(30)
    expect(frameRate('panel' as never, false)).toBe(30)
    expect(frameRate('mini', false)).toBe(24)
    expect(frameRate('full', true)).toBe(20)
  })
})

describe('wiring in RoomScene (no react-three-fiber renderer here, so the source is read)', () => {
  const src = readFileSync(fileURLToPath(new URL('../RoomScene.tsx', import.meta.url)), 'utf8')
  it('the room model is a lazy chunk, asked for only while the avatar switch (voice) is on, and the diorama stays without a layout', () => {
    expect(src).toMatch(/lazy\(\(\) => import\('\.\/glb\/LivingRoom'\)\)/)
    expect(src).not.toMatch(/^import .*glb\/LivingRoom/m)
    expect(src).toMatch(/useRoomModelUrl\(enabled\)/)
    expect(src).toMatch(/\{!layout && <Diorama/)
  })
  it('the frame cap is the shared one', () => {
    expect(src).toMatch(/frameRate\(mode, IS_STATIC\)/)
  })
})

describe('the measured living room (living-room.glb, 2026-11-30)', () => {
  const none: Found = { anchors: {}, lights: [] }
  const { min, max } = LIVING_ROOM.bounds
  const real = () => buildLayout({ min: [...min], max: [...max] }, none)!

  it('is recognised by its bounds, within the tolerance, and not when they differ', () => {
    expect(isMeasuredRoom(min, max)).toBe(true)
    expect(isMeasuredRoom([min[0] - 0.3, min[1], min[2]], max)).toBe(true)
    expect(isMeasuredRoom([min[0] - 1, min[1], min[2]], max)).toBe(false)
    expect(isMeasuredRoom([0, 0, 0], [6, 3, 5])).toBe(false)
  })
  it('puts her spot on the rug point of the scene and the floor on y = 0', () => {
    const l = real()
    expect(l.offset[0] + LIVING_ROOM.athena.x).toBeCloseTo(SPOTS.rug.x)
    expect(l.offset[2] + LIVING_ROOM.athena.z).toBeCloseTo(SPOTS.rug.z)
    expect(l.offset[1]).toBeCloseTo(0.035)
  })
  it('has a wide field of view, a view direction and a camera box that holds her spot', () => {
    const l = real()
    expect(l.fov).toBe(50)
    expect(l.view).toEqual({ az: LIVING_ROOM.camera.az, el: LIVING_ROOM.camera.el })
    const box = l.limits!
    expect(SPOTS.rug.x).toBeGreaterThan(box.minX)
    expect(SPOTS.rug.x).toBeLessThan(box.maxX)
    expect(SPOTS.rug.z).toBeGreaterThan(box.minZ)
    expect(SPOTS.rug.z).toBeLessThan(box.maxZ)
  })
  it('the camera at every size and pointer stays in the open floor, out of the wardrobe and its doors, and near eye level', () => {
    const l = real()
    // the measured furniture, moved into the scene frame (the GLB numbers, not the layout's own boxes)
    const wardrobe = { minX: -1.41 + l.offset[0], maxX: 2.09 + l.offset[0], minZ: -0.97 + l.offset[2], maxZ: 0 + l.offset[2] }
    const door = { minX: 1.9 + l.offset[0], maxX: 2.0 + l.offset[0], minZ: -1.52 + l.offset[2], maxZ: -0.74 + l.offset[2] }
    const inside = (p: readonly number[], b: typeof wardrobe, m: number) => p[0]! > b.minX - m && p[0]! < b.maxX + m && p[2]! > b.minZ - m && p[2]! < b.maxZ + m
    const sizes = [['mini', 1.33], ['quarter', 0.86], ['quarter', 0.6], ['half', 1.4], ['full', 1.82], ['full', 2.4]] as const
    for (const [mode, aspect] of sizes) {
      for (const px of [-1, 0, 1]) {
        const { needH, needW } = roomNeeds(mode, aspect)
        const fov0 = roomFov(l.fov!, mode, aspect)
        const d = frameDistance(needH, needW, aspect, fov0)
        const p = fitToLimits(l.target, orbitPosition(l.target, d, l.view!.az + px * 0.07, l.view!.el), l.limits)
        expect(cameraPointOk(p[0], p[2], l.limits!, CAMERA_MARGIN - 1e-9), `${mode} ${aspect} ${px}`).toBe(true)
        expect(inside(p, wardrobe, 0.3), `${mode} ${aspect} ${px} wardrobe`).toBe(false)
        expect(inside(p, door, 0.3), `${mode} ${aspect} ${px} door`).toBe(false)
        expect(p[1]).toBeGreaterThan(1.1)
        expect(p[1]).toBeLessThan(2.0)
        // closer than the framing wanted: the field of view opens so she still fits
        const dist = Math.hypot(p[0] - l.target[0], p[1] - l.target[1], p[2] - l.target[2])
        expect(dist).toBeGreaterThan(2)
        const fov = fovForDistance(fov0, needH, needW, aspect, dist)
        expect(fov).toBeLessThanOrEqual(MAX_ROOM_FOV)
        if (fov < MAX_ROOM_FOV) expect(frameDistance(needH, needW, aspect, fov)).toBeLessThanOrEqual(dist + 1e-6)
      }
    }
  })
  it('regression: the old view (az 0.3) with an x/z clamp put the camera inside the wardrobe on half and full', () => {
    const l = real()
    const { needH, needW } = roomNeeds('full', 1.82)
    const raw = orbitPosition(l.target, frameDistance(needH, needW, 1.82, roomFov(50, 'full', 1.82)), 0.3, 0.2)
    const old = clampToLimits(raw, l.limits)
    expect(cameraPointOk(old[0], old[2], l.limits!)).toBe(false)
    const fixed = fitToLimits(l.target, raw, l.limits)
    expect(cameraPointOk(fixed[0], fixed[2], l.limits!, CAMERA_MARGIN - 1e-9)).toBe(true)
  })
  it('fitToLimits keeps the direction and only comes closer; without limits or when already fine it changes nothing', () => {
    const lim = { minX: -5, maxX: 5, minZ: -5, maxZ: 5, blocked: [{ minX: -1, maxX: 1, minZ: 2, maxZ: 3 }] }
    expect(fitToLimits([0, 1, 0], [9, 2, 9], undefined)).toEqual([9, 2, 9])
    expect(fitToLimits([0, 1, 0], [2, 2, -2], lim)).toEqual([2, 2, -2])
    const p = fitToLimits([0, 1, 0], [0, 2, 8], lim)
    expect(p[0]).toBeCloseTo(0)
    expect(p[2]).toBeLessThan(2 - CAMERA_MARGIN + 1e-9)
    expect(p[2]).toBeGreaterThan(1)
    expect(p[1]).toBeCloseTo(1 + (p[2] / 8) * 1)
  })
  it('wide panels (half, full) frame tighter than before so the dark wall edges stay out; quarter and mini keep the measured field of view', () => {
    expect(roomNeeds('full', 1.82)).toEqual({ needH: 1.45, needW: 1.9 })
    expect(LIVING_ROOM.interior.maxZ).toBe(-0.2)
    expect(roomFov(50, 'full', 1.82)).toBeCloseTo(45)
    expect(roomFov(50, 'quarter', 0.86)).toBe(50)
    expect(roomFov(50, 'mini', 1.33)).toBe(50)
    expect(roomFov(50, 'half', 1.4)).toBe(50)
  })
  it('another room keeps the generic layout: no fov, no limits', () => {
    const l = buildLayout({ min: [0, 0, 0], max: [8, 3, 6] }, none)!
    expect(l.fov).toBeUndefined()
    expect(l.limits).toBeUndefined()
    expect(l.target[1]).toBe(0.98)
  })
  it('clampToLimits moves only x and z, and does nothing without limits', () => {
    expect(clampToLimits([9, 1.4, -9], { minX: 0, maxX: 2, minZ: -3, maxZ: -1 })).toEqual([2, 1.4, -3])
    expect(clampToLimits([9, 1.4, -9], undefined)).toEqual([9, 1.4, -9])
  })
})

describe('room zoom (mouse wheel)', () => {
  const wide = { needH: 1.4, needW: 1.9, target: [0.3, 0.95, 0.4] as [number, number, number], el: 0.2 }
  const head: [number, number, number] = [0.3, 1.52, 0.42]
  it('defaults to the face close-up: head and shoulders around her head, from eye height', () => {
    expect(DEFAULT_ROOM_ZOOM).toBe(0)
    const f = zoomFraming(DEFAULT_ROOM_ZOOM, wide, head)
    expect(f.needH).toBeCloseTo(CLOSEUP_NEED.needH)
    expect(f.target).toEqual(head)
    expect(f.el).toBeCloseTo(CLOSEUP_EL)
    // a close-up is a video-call distance, not the room distance
    expect(frameDistance(f.needH, f.needW, 1.4, 50)).toBeLessThan(1)
    expect(frameDistance(wide.needH, wide.needW, 1.4, 50)).toBeGreaterThan(2.5)
  })
  it('zoomed fully out is exactly the whole-room framing', () => {
    const f = zoomFraming(1, wide, head)
    expect(f.needH).toBeCloseTo(wide.needH)
    expect(f.needW).toBeCloseTo(wide.needW)
    expect(f.target[1]).toBeCloseTo(wide.target[1])
    expect(f.el).toBeCloseTo(wide.el)
  })
  it('zooming out moves steadily further away; without a model the close-up aims at head height', () => {
    let last = 0
    for (let z = 0; z <= 1.0001; z += 0.1) {
      const f = zoomFraming(z, wide, head)
      const d = frameDistance(f.needH, f.needW, 1.4, 50)
      expect(d).toBeGreaterThanOrEqual(last - 1e-9)
      last = d
    }
    expect(zoomFraming(0, wide, undefined).target).toEqual([0.3, 1.45, 0.4])
  })
  it('the wheel: down zooms out, up zooms in, clamped to 0..1, lines count as pixels', () => {
    expect(zoomAfterWheel(0, 100)).toBeCloseTo(WHEEL_STEP)
    expect(zoomAfterWheel(0.5, -100)).toBeCloseTo(0.5 - WHEEL_STEP)
    expect(zoomAfterWheel(0, -500)).toBe(0)
    expect(zoomAfterWheel(1, 900)).toBe(1)
    expect(zoomAfterWheel(0, 3, 1)).toBeCloseTo(zoomAfterWheel(0, 99))
    expect(zoomAfterWheel(0.4, Number.NaN)).toBe(0.4)
  })
})
