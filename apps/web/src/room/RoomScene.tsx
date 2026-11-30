import { useFrame, useThree } from '@react-three/fiber'
import { Component, Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react'
import * as THREE from 'three'
import type { RoomMode } from '../state/store'
import { isNightNow, useStore } from '../state/store'
import { AvatarCharacter, useAvatarEnabled } from './vrm/LazyCharacter'
import { DEFAULT_ROOM_ZOOM, DIORAMA_VIEW, dioramaNeeds, fitToLimits, fovForDistance, frameDistance, frameRate, orbitPosition, roomFov, roomNeeds, zoomAfterWheel, zoomFraming, type RoomLayout } from './glb/roomLayout'
import { headSpot } from './vrm/headSpot'
import { useRoomModelUrl } from './glb/roomSource'
import { DT_MAX, IS_STATIC, PAL, ROOM, prefersReducedMotion, type V3 } from './constants'
import { Bed, Bookshelf, Cushion, Desk, FairyLights, FloorLamp, Pinboard, Plant, Rug, SideTable, WallCalendar } from './Furniture'
import { AtmoContext, Box, type Atmosphere } from './primitives'
import { useEffState, useIsNight, useWeather } from './signals'
import { drawFloor, drawWall, useCanvasTexture } from './textures'
import { WindowView } from './WindowView'

const FOV = 30
const TARGET = new THREE.Vector3(0.0, 0.98, -0.1)

/** The room model (GLB from the content folder) is its own chunk: three's GLTFLoader is fetched only when a room exists. */
const LivingRoom = lazy(() => import('./glb/LivingRoom'))

class RoomBoundary extends Component<{ children: ReactNode; onError: () => void }, { failed: boolean }> {
  override state = { failed: false }
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }
  override componentDidCatch(): void {
    this.props.onError()
  }
  override render(): ReactNode {
    return this.state.failed ? null : this.props.children
  }
}

/** The room zoom (0 face close-up, 1 whole room), kept across remounts and page loads. `now` follows `want` smoothly. */
const ZOOM_KEY = 'athena.roomZoom'
const roomZoom = (() => {
  let want = DEFAULT_ROOM_ZOOM
  try {
    const v = Number(localStorage.getItem(ZOOM_KEY))
    if (localStorage.getItem(ZOOM_KEY) !== null && Number.isFinite(v)) want = Math.min(1, Math.max(0, v))
  } catch {
    // no storage (private mode): the default
  }
  return { want, now: want }
})()
function saveRoomZoom(): void {
  try {
    localStorage.setItem(ZOOM_KEY, roomZoom.want.toFixed(3))
  } catch {
    // ignore
  }
}

/** Camera distance so the whole diorama fits whatever shape the panel is, plus gentle pointer parallax. */
function CameraRig({ mode, room }: { mode: RoomMode; room: RoomLayout | undefined }) {
  const camera = useThree((s) => s.camera)
  const size = useThree((s) => s.size)
  const reduced = useMemo(() => prefersReducedMotion(), [])
  const par = useRef({ x: 0, y: 0 })

  // Full mode: the chat overlay covers the bottom, so push the picture up a little.
  useEffect(() => {
    const cam = camera as THREE.PerspectiveCamera
    if (mode === 'full') cam.setViewOffset(size.width, size.height, 0, size.height * 0.1, size.width, size.height)
    else cam.clearViewOffset()
    cam.updateProjectionMatrix()
  }, [camera, size, mode])

  // The mouse wheel over the room zooms between her face (default) and the whole room; kept for the page (roomZoom).
  const gl = useThree((s) => s.gl)
  useEffect(() => {
    if (!room) return
    const el = gl.domElement
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      roomZoom.want = zoomAfterWheel(roomZoom.want, e.deltaY, e.deltaMode)
      saveRoomZoom()
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [gl, room])

  useFrame((st, dt) => {
    const cam = camera as THREE.PerspectiveCamera
    const aspect = size.width / Math.max(1, size.height)
    // half extents the picture needs (diorama: tuned by eye); narrow panels crop a little instead of shrinking her
    const wideNeeds = room ? roomNeeds(mode, aspect) : dioramaNeeds(mode, aspect)
    const baseFov = room?.fov !== undefined ? roomFov(room.fov, mode, aspect) : FOV
    const wideTarget: V3 = room ? room.target : [TARGET.x, TARGET.y, TARGET.z]
    const base = room?.view ?? DIORAMA_VIEW
    // in the room: blend from the face close-up to the whole figure by the zoom (smoothed)
    roomZoom.now = reduced ? roomZoom.want : THREE.MathUtils.damp(roomZoom.now, roomZoom.want, 6, Math.min(dt, DT_MAX))
    const framing = room ? zoomFraming(roomZoom.now, { ...wideNeeds, target: wideTarget, el: base.el }, headSpot()) : { ...wideNeeds, target: wideTarget, el: base.el }
    const { needH, needW, target } = framing
    const d = frameDistance(needH, needW, aspect, baseFov)
    par.current.x = THREE.MathUtils.damp(par.current.x, reduced ? 0 : st.pointer.x, 2.5, dt)
    par.current.y = THREE.MathUtils.damp(par.current.y, reduced ? 0 : st.pointer.y, 2.5, dt)
    const az = base.az + par.current.x * 0.07
    const el = framing.el + par.current.y * 0.03
    // in the room the camera only ever comes closer along its own line (never into a wall or the wardrobe), and opens its
    // field of view to keep her framed when it does
    const p = fitToLimits(target, orbitPosition(target, d, az, el), room?.limits)
    const fov = room ? fovForDistance(baseFov, needH, needW, aspect, Math.hypot(p[0] - target[0], p[1] - target[1], p[2] - target[2])) : baseFov
    const near = room ? 0.05 : 0.1
    if (Math.abs(cam.fov - fov) > 0.01 || cam.near !== near) {
      cam.fov = fov
      cam.near = near
      cam.updateProjectionMatrix()
    }
    cam.position.set(p[0], p[1], p[2])
    cam.lookAt(target[0], target[1], target[2])
  })
  return null
}

const cDaySky = new THREE.Color('#cfe0ff')
const cNightSky = new THREE.Color('#5a5fb8')
const cDayGround = new THREE.Color('#ffd9c0')
const cNightGround = new THREE.Color('#3a2a5e')
const cSun = new THREE.Color('#fff0d6')
const cMoon = new THREE.Color('#9db4ff')

/** Day/night and sleep dimming, smoothed. Writes the shared Atmosphere other props read. */
function Lighting({ atmo, extent = 3.6 }: { atmo: MutableRefObject<Atmosphere>; extent?: number }) {
  const hemi = useRef<THREE.HemisphereLight>(null)
  const sun = useRef<THREE.DirectionalLight>(null)
  const fill = useRef<THREE.DirectionalLight>(null)
  useFrame((_, dtRaw) => {
    const dt = Math.min(dtRaw, DT_MAX)
    const s = useStore.getState()
    const target = isNightNow(s)
    const a = atmo.current
    a.t += dt
    a.night = THREE.MathUtils.damp(a.night, target ? 1 : 0, 3, dt)
    const sleeping = s.asleep && s.assistantState === 'idle'
    a.dim = THREE.MathUtils.damp(a.dim, sleeping ? 1 : 0, 2.5, dt)
    const m = a.night
    const k = 1 - a.dim * 0.4
    if (hemi.current) {
      hemi.current.intensity = THREE.MathUtils.lerp(1.15, 0.98, m) * k
      hemi.current.color.copy(cDaySky).lerp(cNightSky, m)
      hemi.current.groundColor.copy(cDayGround).lerp(cNightGround, m)
    }
    if (sun.current) {
      sun.current.intensity = THREE.MathUtils.lerp(2.4, 1.25, m) * (1 - a.dim * 0.5)
      sun.current.color.copy(cSun).lerp(cMoon, m)
    }
    if (fill.current) fill.current.intensity = THREE.MathUtils.lerp(0.35, 0.22, m) * k
  })
  return (
    <>
      <hemisphereLight ref={hemi} args={['#cfe0ff', '#ffd9c0', 1]} />
      <directionalLight
        ref={sun}
        position={[3.4, 5.4, 4.2]}
        intensity={2}
        castShadow
        shadow-mapSize={[1024, 1024]}
        shadow-camera-left={-extent}
        shadow-camera-right={extent}
        shadow-camera-top={extent}
        shadow-camera-bottom={-extent}
        shadow-camera-near={1}
        shadow-camera-far={14}
        shadow-bias={-0.0006}
        shadow-normalBias={0.025}
      />
      <directionalLight ref={fill} position={[-3, 2.5, 3]} intensity={0.3} color="#ffd7e6" />
    </>
  )
}

/** Drives a throttled render loop: demand mode + invalidate every ~33 ms, paused while the tab is hidden. */
function Ticker({ fps }: { fps: number }) {
  const invalidate = useThree((s) => s.invalidate)
  useEffect(() => {
    let raf = 0
    let last = 0
    const gap = 1000 / fps - 2
    const loop = (t: number) => {
      raf = requestAnimationFrame(loop)
      if (document.hidden) return
      if (t - last >= gap) {
        last = t
        invalidate()
      }
    }
    raf = requestAnimationFrame(loop)
    invalidate()
    return () => cancelAnimationFrame(raf)
  }, [invalidate, fps])
  return null
}

function Shell() {
  const floor = useCanvasTexture(1024, 512, drawFloor, [])
  const wallB = useCanvasTexture(512, 320, drawWall('back'), [])
  const wallL = useCanvasTexture(512, 320, drawWall('left'), [])
  useMemo(() => {
    floor.wrapS = floor.wrapT = THREE.RepeatWrapping
  }, [floor])
  const { x0, x1, zBack, zFront, wallH } = ROOM
  const wBack = x1 - x0
  const dFloor = zFront - zBack
  return (
    <group>
      {/* floor slab and top */}
      <Box p={[-0.06, -0.09, -0.12]} s={[4.12, 0.18, 3.28]} c={PAL.slab} cast={false} />
      <mesh position={[0, 0.002, (zFront + zBack) / 2]} rotation={[-Math.PI / 2, 0, 0]} receiveShadow>
        <planeGeometry args={[wBack, dFloor]} />
        <meshStandardMaterial map={floor} roughness={0.85} />
      </mesh>
      {/* warm rim on the front edge so the cut-away reads as a diorama */}
      <Box p={[0, -0.01, zFront + 0.01]} s={[wBack, 0.03, 0.02]} c="#a77d6a" cast={false} />
      {/* back wall */}
      <Box p={[-0.06, wallH / 2, -1.7]} s={[4.12, wallH, 0.12]} c={PAL.trim} cast={false} />
      <mesh position={[0, wallH / 2, zBack + 0.0005]} receiveShadow>
        <planeGeometry args={[wBack, wallH]} />
        <meshStandardMaterial map={wallB} roughness={0.95} />
      </mesh>
      {/* left wall */}
      <Box p={[-2.06, wallH / 2, -0.12]} s={[0.12, wallH, 3.28]} c={PAL.trim} cast={false} />
      <mesh position={[x0 + 0.0005, wallH / 2, (zFront + zBack) / 2]} rotation={[0, Math.PI / 2, 0]} receiveShadow>
        <planeGeometry args={[dFloor, wallH]} />
        <meshStandardMaterial map={wallL} roughness={0.95} />
      </mesh>
      {/* baseboards and crown */}
      <Box p={[0, 0.06, zBack + 0.02]} s={[wBack, 0.12, 0.04]} c="#e9defa" cast={false} />
      <Box p={[x0 + 0.02, 0.06, (zFront + zBack) / 2]} s={[0.04, 0.12, dFloor]} c="#e9defa" cast={false} />
      <Box p={[-0.06, wallH + 0.025, -1.7]} s={[4.16, 0.05, 0.16]} c="#4a3f9a" cast={false} />
      <Box p={[-2.06, wallH + 0.025, -0.12]} s={[0.16, 0.05, 3.32]} c="#4a3f9a" cast={false} />
    </group>
  )
}

function Diorama({ night, cond, working }: { night: boolean; cond: ReturnType<typeof useWeather>; working: boolean }) {
  return (
    <>
      <Shell />
      <WindowView night={night} cond={cond} />
      <Rug />
      <Bookshelf />
      <Desk working={working} />
      <Bed />
      <SideTable />
      <WallCalendar />
      <Pinboard />
      <Plant />
      <FloorLamp />
      <Cushion />
      <FairyLights />
    </>
  )
}

export function RoomScene({ mode }: { mode: RoomMode }) {
  const atmoRef = useRef<Atmosphere>({ night: 0, dim: 0, t: 0 })
  const night = useIsNight()
  const state = useEffState()
  const cond = useWeather()
  const emotion = useStore((s) => s.emotion)
  const intensity = useStore((s) => s.emotionIntensity)
  const lookAt = useStore((s) => s.lookAt)
  const speaking = state === 'speaking'
  const fps = frameRate(mode, IS_STATIC)

  // The room model: only while voice (the content route) is on and the manifest lists a room that loads and looks like one.
  const enabled = useAvatarEnabled()
  const roomUrl = useRoomModelUrl(enabled)
  const [room, setRoom] = useState<{ url: string; layout: RoomLayout } | undefined>()
  const [failedUrl, setFailedUrl] = useState<string | undefined>()
  const usable = roomUrl !== undefined && failedUrl !== roomUrl
  const layout = usable && room?.url === roomUrl ? room.layout : undefined
  const onReady = useCallback((l: RoomLayout) => setRoom({ url: roomUrl ?? '', layout: l }), [roomUrl])
  const onFail = useCallback(() => setFailedUrl(roomUrl), [roomUrl])

  // start the atmosphere at the right value so there is no fade on mount
  useMemo(() => {
    atmoRef.current.night = night ? 1 : 0
    atmoRef.current.dim = state === 'sleeping' ? 1 : 0
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <AtmoContext.Provider value={atmoRef}>
      <Ticker fps={fps} />
      <CameraRig mode={mode} room={layout} />
      <Lighting atmo={atmoRef} extent={layout?.shadowExtent} />
      {/* The room model, once loaded; the procedural diorama until then and whenever there is no room model. */}
      {usable && (
        <RoomBoundary key={roomUrl} onError={onFail}>
          <Suspense fallback={null}>
            <LivingRoom url={roomUrl} onReady={onReady} onFail={onFail} />
          </Suspense>
        </RoomBoundary>
      )}
      {!layout && <Diorama night={night} cond={cond} working={state === 'working'} />}
      {/* The VRM avatar while voice is on and the content folder has a .vrm; the diorama figure otherwise (LazyCharacter). */}
      <AvatarCharacter state={state} emotion={emotion} intensity={intensity} speaking={speaking} lookAt={lookAt} />
    </AtmoContext.Provider>
  )
}
