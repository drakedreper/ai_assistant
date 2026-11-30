import { useFrame, useThree } from '@react-three/fiber'
import { VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm'
import type { VRM } from '@pixiv/three-vrm'
import { useEffect, useMemo, useRef } from 'react'
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { DT_MAX, IS_STATIC, SPOTS, prefersReducedMotion } from '../constants'
import type { V3 } from '../constants'
import type { CharacterProps } from '../Character'
import { avatarBus, busFresh } from './avatarBus'
import { ExpressionDriver } from './expressionDriver'
import { herHead } from './headSpot'
import { GazeController, resolveLookTarget } from './lookTarget'
import type { Mouth } from './visemes'

/**
 * Mira as a VRM model (three-vrm), behind the same props as the procedural Character. This module is only ever loaded
 * through React.lazy (LazyCharacter.tsx), so three-vrm is its own chunk and costs nothing until a model exists.
 *
 * What it does: loads the .vrm from `url`, stands her on the rug facing the camera, relaxed arms, breathing, a little head
 * sway, blinks, gaze (vrm.lookAt) from the same targets the diorama character uses, the emotion as expression presets, and
 * the mouth from the avatarBus (backend face frames first, the audio energy next, a plain talking wobble if the voice side
 * reports nothing). The weights themselves are decided by ExpressionDriver (tested without three).
 *
 * NOT VERIFIED ON A SCREEN (no GPU and no model here): the arm and head angles, the facing, the scale and the feel are first
 * guesses; the numbers are in this file so they are easy to tune against a real model.
 */
export interface VrmCharacterProps extends CharacterProps {
  /** Same-origin URL of the .vrm (a content route). */
  url: string
  /** The model is loaded and in the scene: the caller may stop drawing the fallback. */
  onReady?: () => void
  /** The model could not be loaded (network, not a VRM, broken file): the caller keeps the fallback. */
  onFail?: (err: unknown) => void
}

// First-guess pose numbers (radians). Facing +Z after VRMUtils.rotateVRM0, her left arm is on +X.
const ARM_DOWN = 1.15
const FOREARM_BEND = 0.12
const FACE_YAW_LIMIT = 0.7
const MODEL_SCALE = 1

const headPos = new THREE.Vector3()
const clamp = THREE.MathUtils.clamp
const damp = THREE.MathUtils.damp

/**
 * Her model, kept for the whole page: the room is remounted when the layout changes (quarter, full, mini), and loading the
 * VRM again each time left the rug empty (before: the placeholder) for seconds, so she blinked in and out. One model per
 * url; a failed load is forgotten so the next mount tries again.
 */
const vrmCache = new Map<string, Promise<VRM>>()
export function loadVrmCached(url: string, load: (url: string) => Promise<VRM> = loadVrm): Promise<VRM> {
  let p = vrmCache.get(url)
  if (!p) {
    p = load(url)
    vrmCache.set(url, p)
    p.catch(() => vrmCache.delete(url))
  }
  return p
}

/** Load one VRM; resolves with the model prepared for the Room. Rejects (never hangs) when the file is not a usable VRM. */
export async function loadVrm(url: string): Promise<VRM> {
  const loader = new GLTFLoader()
  loader.setWithCredentials(true)
  loader.register((parser) => new VRMLoaderPlugin(parser))
  const gltf = await loader.loadAsync(url)
  const vrm = gltf.userData.vrm as VRM | undefined
  if (!vrm) throw new Error('the file is not a VRM model')
  VRMUtils.removeUnnecessaryVertices(gltf.scene)
  VRMUtils.combineSkeletons(gltf.scene)
  VRMUtils.rotateVRM0(vrm) // VRM 0.x faces -Z: turn it so every model faces +Z
  vrm.scene.traverse((o) => {
    o.frustumCulled = false // skinned meshes with morph targets pop out at the edges otherwise
  })
  return vrm
}

export default function VrmCharacter(p: VrmCharacterProps) {
  const props = useRef(p)
  props.current = p
  const group = useRef<THREE.Group>(null)
  const vrmRef = useRef<VRM | null>(null)
  const driverRef = useRef<ExpressionDriver | null>(null)
  const lookObj = useMemo(() => new THREE.Object3D(), [])
  const gaze = useMemo(() => new GazeController(Math.random, IS_STATIC), [])
  const { camera } = useThree()
  const motion = useMemo(() => (prefersReducedMotion() ? 0 : 1), [])
  const clock = useRef({ t: 0, yaw: 0 })

  // load (once per page, see vrmCache); on unmount she leaves this scene but is kept for the next mount
  useEffect(() => {
    let alive = true
    let loaded: VRM | null = null
    loadVrmCached(p.url).then(
      (vrm) => {
        if (!alive) return
        loaded = vrm
        vrm.scene.scale.setScalar(MODEL_SCALE)
        if (vrm.lookAt) vrm.lookAt.target = lookObj
        const em = vrm.expressionManager
        driverRef.current = em ? new ExpressionDriver(Object.keys(em.expressionMap), em) : null
        vrmRef.current = vrm
        group.current?.add(vrm.scene)
        props.current.onReady?.()
      },
      (err: unknown) => {
        if (alive) props.current.onFail?.(err)
      },
    )
    return () => {
      alive = false
      vrmRef.current = null
      driverRef.current = null
      if (loaded) loaded.scene.removeFromParent()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.url, lookObj])

  useFrame((state, rawDt) => {
    const vrm = vrmRef.current
    const g = group.current
    if (!vrm || !g) return
    const dt = Math.min(rawDt, DT_MAX)
    const c = clock.current
    c.t += dt
    const pr = props.current
    const sleeping = pr.state === 'sleeping'
    const bus = busFresh()
    const speaking = pr.speaking || avatarBus.speaking

    // placement: on the rug, turned towards the camera
    const spot = SPOTS.rug
    g.position.set(spot.x, spot.y, spot.z)
    const toCam = Math.atan2(camera.position.x - spot.x, camera.position.z - spot.z)
    c.yaw = damp(c.yaw, clamp(toCam, -FACE_YAW_LIMIT, FACE_YAW_LIMIT), 3, dt)
    vrm.scene.rotation.y = c.yaw

    // the pose: arms down, breathing, a little sway, a nod while she talks
    const h = vrm.humanoid
    const bone = (n: Parameters<typeof h.getNormalizedBoneNode>[0]) => h.getNormalizedBoneNode(n)
    const breath = Math.sin(c.t * (sleeping ? 1.2 : 1.9)) * (sleeping ? 0.02 : 0.012) * motion
    bone('leftUpperArm')?.rotation.set(0, 0, -ARM_DOWN)
    bone('rightUpperArm')?.rotation.set(0, 0, ARM_DOWN)
    bone('leftLowerArm')?.rotation.set(0, 0, -FOREARM_BEND)
    bone('rightLowerArm')?.rotation.set(0, 0, FOREARM_BEND)
    bone('chest')?.rotation.set(breath, 0, 0)
    const nod = speaking ? Math.sin(c.t * 3.1) * 0.035 * motion : 0
    const head = bone('head')
    if (head) head.rotation.set((sleeping ? 0.35 : 0) + nod + Math.sin(c.t * 0.6) * 0.012 * motion, Math.sin(c.t * 0.4) * 0.02 * motion, 0)

    // gaze: the same world targets as the diorama character
    const glance = gaze.update(dt, pr.state, pr.lookAt)
    const [lx, ly, lz] = resolveLookTarget(pr.lookAt, camera.position.toArray() as V3, state.pointer, motion, glance)
    lookObj.position.set(lx, ly, lz)

    // the face: backend frames, else the audio energy, else a plain wobble while she is said to be speaking
    let mouth: Mouth | undefined
    let face: Float32Array | undefined
    if (bus) {
      face = avatarBus.face
      mouth = avatarBus.mouth
    } else if (pr.speaking) {
      const w = 0.3 + 0.3 * Math.max(0, Math.sin(c.t * 9))
      mouth = { aa: w, ih: 0, ou: 0, ee: 0, oh: 0.1 * w }
    }
    driverRef.current?.update(dt, { emotion: pr.emotion, intensity: pr.intensity, mouth, face, eyesClosed: sleeping })
    vrm.update(dt)

    // her head for the camera's face close-up (headSpot.ts); just below the head bone, so the frame holds head and shoulders
    if (head) {
      head.getWorldPosition(headPos)
      herHead.x = headPos.x
      herHead.y = headPos.y - 0.02
      herHead.z = headPos.z
      herHead.at = performance.now()
    }
  })

  return <group ref={group} />
}
