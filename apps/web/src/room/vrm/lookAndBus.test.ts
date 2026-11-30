import { afterEach, describe, expect, it } from 'vitest'
import { ContentManifest } from '@ai-assistant/shared'
import { GAZE } from '../constants'
import { MOUTH_STALE_MS, avatarBus, busFresh, resetBus, setBusFace, setBusMouth, setBusSpeaking } from './avatarBus'
import { GazeController, resolveLookTarget } from './lookTarget'
import { loadVrmUrl, pickVrmUrl } from './modelSource'

const CAM: [number, number, number] = [3, 2, 4]
const P0 = { x: 0, y: 0 }

describe('resolveLookTarget (the same targets as the diorama character)', () => {
  it('user: the camera, nudged by the pointer unless motion is reduced', () => {
    expect(resolveLookTarget('user', CAM, P0, 1)).toEqual([3, 2, 4])
    expect(resolveLookTarget('user', CAM, { x: 1, y: -1 }, 1)).toEqual([3 + 2.2, 2 - 1.4, 4])
    expect(resolveLookTarget('user', CAM, { x: 1, y: -1 }, 0)).toEqual([3, 2, 4])
  })
  it('screen and window are the room points; a free point is in front of her; a glance overrides the look', () => {
    expect(resolveLookTarget('screen', CAM, P0, 1)).toEqual([...GAZE.screen])
    expect(resolveLookTarget('window', CAM, P0, 1)).toEqual([...GAZE.window])
    expect(resolveLookTarget({ x: 0.4, y: -0.2 }, CAM, P0, 1)).toEqual([1, 1.2 - 0.3, 3])
    expect(resolveLookTarget('user', CAM, P0, 1, 'window')).toEqual([...GAZE.window])
    expect(resolveLookTarget('user', CAM, P0, 1, 'screen')).toEqual([...GAZE.screen])
    expect(resolveLookTarget('user', CAM, P0, 1, 'floor')).toEqual([...GAZE.floor])
  })
})

describe('GazeController', () => {
  /** An rng that walks through a fixed list (then repeats the last). */
  const seq = (...v: number[]) => {
    let i = 0
    return () => v[Math.min(i++, v.length - 1)]!
  }
  const run = (g: GazeController, secs: number, state: Parameters<GazeController['update']>[1], look: Parameters<GazeController['update']>[2]) => {
    const seen = new Set<string>()
    for (let t = 0; t < secs; t += 0.05) seen.add(g.update(0.05, state, look))
    return seen
  }

  it('idle and looking at you: now and then a glance at the window, the screen or the floor, and back', () => {
    const g = new GazeController(seq(0.5, 0.2, 0.5, 0.9, 0.5, 0.8, 0.5), false) // after 2 s: window; screen after the next wait; ...
    const seen = run(g, 30, 'idle', 'user')
    expect(seen.has('none')).toBe(true)
    expect(seen.has('window')).toBe(true)
  })
  it('thinking looks at the window; speaking, listening and sleeping look straight (no glance)', () => {
    const g = new GazeController(() => 0.5, false)
    expect(g.update(0.05, 'thinking', 'user')).toBe('window')
    for (const s of ['speaking', 'listening', 'sleeping'] as const) expect(g.update(0.05, s, 'user')).toBe('none')
  })
  it('working looks mostly at the screen', () => {
    const g = new GazeController(() => 0.9, false)
    const seen = run(g, 20, 'working', 'user')
    expect(seen.has('screen')).toBe(true)
    expect(seen.has('window')).toBe(false)
  })
  it('does not glance away from a look that was asked for, and ?static freezes all randomness', () => {
    expect([...run(new GazeController(() => 0.1, false), 30, 'idle', 'screen')]).toEqual(['none'])
    expect([...run(new GazeController(() => 0.5, true), 30, 'idle', 'user')]).toEqual(['none'])
    expect([...run(new GazeController(() => 0.5, true), 30, 'working', 'user')]).toEqual(['none'])
  })
})

describe('avatarBus', () => {
  afterEach(() => resetBus())

  it('a mouth value is fresh for a short while and then goes stale (the player stopped reporting)', () => {
    resetBus()
    expect(busFresh()).toBe(false)
    setBusMouth({ aa: 0.4, ih: 0, ou: 0, ee: 0, oh: 0 })
    const t = avatarBus.updatedAt
    expect(busFresh(t + 1)).toBe(true)
    expect(busFresh(t + MOUTH_STALE_MS + 1)).toBe(false)
    expect(avatarBus.mouth.aa).toBe(0.4)
  })
  it('a face frame refreshes it; the end of speech clears the mouth and the face', () => {
    setBusSpeaking(true)
    setBusMouth({ aa: 0.4, ih: 0, ou: 0, ee: 0, oh: 0 })
    setBusFace(new Float32Array(52))
    expect(avatarBus.face).toBeDefined()
    setBusSpeaking(false)
    expect(avatarBus.speaking).toBe(false)
    expect(avatarBus.mouth.aa).toBe(0)
    expect(avatarBus.face).toBeUndefined()
  })
})

describe('where the VRM comes from', () => {
  const entry = (id: string, path: string) => ({ id, path, bytes: 10, sha256: 'a'.repeat(64) })
  const manifest = (characters: unknown[]) => ({ generatedAt: '2026-11-30T09:00:00Z', rooms: [], characters })

  it('picks the first .vrm in the manifest (case-insensitive) as a content-route URL with every segment encoded', () => {
    const m = manifest([entry('a', 'characters/readme.txt'), entry('b', 'characters/Mira Base.VRM'), entry('c', 'characters/other.vrm')])
    expect(ContentManifest.safeParse(m).success).toBe(true)
    expect(pickVrmUrl(m)).toBe('/api/content/files/characters/Mira%20Base.VRM')
  })
  it('prefers the uniform outfit (her default) over alphabetically earlier outfits', () => {
    const m = manifest([entry('athena.bathrobe', 'characters/athena.bathrobe.vrm'), entry('athena.loosejacket', 'characters/athena.loosejacket.vrm'), entry('athena.uniform', 'characters/athena.uniform.vrm')])
    expect(pickVrmUrl(m)).toBe('/api/content/files/characters/athena.uniform.vrm')
  })
  it('none when there is no .vrm, and none for a manifest that is not one', () => {
    expect(pickVrmUrl(manifest([entry('a', 'characters/x.glb')]))).toBeUndefined()
    expect(pickVrmUrl(manifest([]))).toBeUndefined()
    expect(pickVrmUrl({ nonsense: true })).toBeUndefined()
    expect(pickVrmUrl(null)).toBeUndefined()
    expect(pickVrmUrl(manifest([entry('a', '../etc/passwd.vrm')]))).toBeUndefined() // a path the contract refuses
  })
  it('asks the daemon once (with the cookie), caches the answer, and any failure means "none", never a throw', async () => {
    const calls: Array<[string, RequestInit | undefined]> = []
    const ok = (async (u: string, init?: RequestInit) => {
      calls.push([u, init])
      return new Response(JSON.stringify(manifest([entry('b', 'characters/m.vrm')])), { status: 200 })
    }) as unknown as typeof fetch
    expect(await loadVrmUrl(ok, true)).toBe('/api/content/files/characters/m.vrm')
    expect(await loadVrmUrl(ok)).toBe('/api/content/files/characters/m.vrm')
    expect(calls).toHaveLength(1)
    expect(calls[0]![0]).toBe('/api/content/manifest')
    expect(calls[0]![1]?.credentials).toBe('same-origin')
    const notFound = (async () => new Response('', { status: 404 })) as unknown as typeof fetch
    expect(await loadVrmUrl(notFound, true)).toBeUndefined()
    const boom = (async () => {
      throw new Error('offline')
    }) as unknown as typeof fetch
    expect(await loadVrmUrl(boom, true)).toBeUndefined()
    const junk = (async () => new Response('<html>', { status: 200 })) as unknown as typeof fetch
    expect(await loadVrmUrl(junk, true)).toBeUndefined()
    await loadVrmUrl(ok, true) // leave the cache in a known state
  })
})
