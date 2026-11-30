import { useEffect, useState } from 'react'
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { Hotspot } from '../primitives'
import type { V3 } from '../constants'
import { buildLayout, classifyNode, type AnchorKey, type Found, type RoomLayout } from './roomLayout'

/**
 * The room as a GLB from the content folder (lazy chunk: three's GLTFLoader is only fetched when the manifest lists a room).
 * The model is never in git. Named nodes in the file give the anchors (see roomLayout.ts); without them the rug point is the
 * middle of the room and there are no hotspots. If the file cannot be read or is not a believable room, `onFail` is called and
 * the diorama stays. Lighting is the scene's own (RoomScene Lighting); lamps named `light_*` add warm point lights.
 */

function disposeScene(root: THREE.Object3D): void {
  root.traverse((o) => {
    const m = o as THREE.Mesh
    if (!m.isMesh) return
    m.geometry.dispose()
    for (const mat of Array.isArray(m.material) ? m.material : [m.material]) {
      for (const v of Object.values(mat)) if (v instanceof THREE.Texture) v.dispose()
      mat.dispose()
    }
  })
}

/** Measure the scene: the box of the real geometry (anchor helpers excluded) and the named nodes. Anchor helpers are hidden. */
function inspect(scene: THREE.Object3D): { layout: RoomLayout | undefined; found: Found } {
  scene.updateMatrixWorld(true)
  const found: Found = { anchors: {}, lights: [] }
  const box = new THREE.Box3()
  const tmp = new THREE.Box3()
  const c = new THREE.Vector3()
  const s = new THREE.Vector3()
  const visit = (o: THREE.Object3D, inHelper: boolean): void => {
    const kind = classifyNode(o.name)
    if (kind) {
      tmp.setFromObject(o)
      const mesh = !tmp.isEmpty()
      if (mesh) {
        tmp.getCenter(c)
        tmp.getSize(s)
      } else o.getWorldPosition(c)
      const position: V3 = [c.x, c.y, c.z]
      if (kind.kind === 'light') found.lights.push(position)
      else if (!found.anchors[kind.key as AnchorKey]) found.anchors[kind.key as AnchorKey] = mesh ? { position, size: [s.x, s.y, s.z] } : { position }
      o.visible = false
    }
    const helper = inHelper || kind !== undefined
    if (!helper && (o as THREE.Mesh).isMesh) box.union(tmp.setFromObject(o))
    for (const ch of o.children) visit(ch, helper)
  }
  visit(scene, false)
  const layout = box.isEmpty() ? undefined : buildLayout({ min: [box.min.x, box.min.y, box.min.z], max: [box.max.x, box.max.y, box.max.z] }, found)
  return { layout, found }
}

export interface LivingRoomProps {
  url: string
  /** The room is loaded and believable: where it sits, the hotspots, the camera direction. */
  onReady: (layout: RoomLayout) => void
  onFail: () => void
}

export default function LivingRoom({ url, onReady, onFail }: LivingRoomProps) {
  const [loaded, setLoaded] = useState<{ scene: THREE.Group; layout: RoomLayout } | undefined>()

  useEffect(() => {
    let alive = true
    let scene: THREE.Group | undefined
    new GLTFLoader().load(
      url,
      (gltf) => {
        scene = gltf.scene
        if (!alive) return disposeScene(scene)
        const { layout } = inspect(scene)
        if (!layout) {
          disposeScene(scene)
          return onFail()
        }
        scene.traverse((o) => {
          const m = o as THREE.Mesh
          // ceilings would put the whole interior in the sun's shadow: they receive but do not cast
          if (m.isMesh) {
            m.castShadow = !/ceiling/i.test(m.name)
            m.receiveShadow = true
          }
        })
        setLoaded({ scene, layout })
        onReady(layout)
      },
      undefined,
      () => {
        if (alive) onFail()
      },
    )
    return () => {
      alive = false
      if (scene) disposeScene(scene)
    }
    // onReady and onFail are stable callbacks of the parent for one url
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url])

  if (!loaded) return null
  const { scene, layout } = loaded
  return (
    <>
      <primitive object={scene} position={layout.offset} />
      {layout.lights.map((p, i) => (
        <pointLight key={i} position={p} color="#ffd9a8" intensity={6} distance={7} decay={2} />
      ))}
      {layout.hotspots.map((h) => (
        <Hotspot key={h.id} id={h.id} position={h.position} size={h.size} />
      ))}
    </>
  )
}
