import type { VRM } from '@pixiv/three-vrm'
import { describe, expect, it, vi } from 'vitest'
import { showPlaceholder } from './LazyCharacter'
import { loadVrmUrl } from './modelSource'
import { loadVrmCached } from './VrmCharacter'

describe('the placeholder figure', () => {
  it('is never drawn while Athena is on and her model is loading or shown', () => {
    // on, manifest not answered yet
    expect(showPlaceholder({ enabled: true, known: false, usable: false, showVrm: false })).toBe(false)
    // on, the .vrm is known and loading
    expect(showPlaceholder({ enabled: true, known: true, usable: true, showVrm: false })).toBe(false)
    // on and shown
    expect(showPlaceholder({ enabled: true, known: true, usable: true, showVrm: true })).toBe(false)
  })
  it('is drawn only when the avatar is off, or on with no usable model', () => {
    expect(showPlaceholder({ enabled: false, known: false, usable: false, showVrm: false })).toBe(true)
    expect(showPlaceholder({ enabled: true, known: true, usable: false, showVrm: false })).toBe(true)
  })
})

describe('her model is kept for the page', () => {
  it('a remount reuses the loaded model instead of loading the file again', async () => {
    const vrm = { scene: {} } as unknown as VRM
    const load = vi.fn(async () => vrm)
    const a = await loadVrmCached('/api/content/files/a.vrm', load)
    const b = await loadVrmCached('/api/content/files/a.vrm', load)
    expect(a).toBe(b)
    expect(load).toHaveBeenCalledTimes(1)
  })
  it('a failed load is forgotten, so the next mount tries again', async () => {
    const load = vi.fn(async () => {
      throw new Error('broken')
    })
    await expect(loadVrmCached('/api/content/files/b.vrm', load)).rejects.toThrow('broken')
    await Promise.resolve()
    await expect(loadVrmCached('/api/content/files/b.vrm', load)).rejects.toThrow('broken')
    expect(load).toHaveBeenCalledTimes(2)
  })
  it('the model url answer is cached, so a remounted room knows it at once', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ generatedAt: '2026-11-30T10:00:00.000Z', rooms: [], characters: [] }), { status: 200 }))
    await loadVrmUrl(fetchFn as unknown as typeof fetch, true)
    await loadVrmUrl(fetchFn as unknown as typeof fetch)
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })
})
