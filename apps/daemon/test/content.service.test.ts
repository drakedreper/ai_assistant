import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CHARACTER_FILE, ROOM_FILE } from '../src/content/allow'
import { contentPathOf, etagMatches } from '../src/content/routes'
import { createContentService, resolveContentDir, servablePath } from '../src/content/service'
import { MIME } from '../src/static'
import { buildRoomGlb, buildVrm } from './content.fixtures'
import { makeTmp } from './helpers'

const tmps: Array<{ cleanup: () => void }> = []
afterEach(() => {
  for (const t of tmps.splice(0)) t.cleanup()
})

describe('content service', () => {
  it('the content folder is MIRA_CONTENT_DIR, else <home>/Mira/content', () => {
    expect(resolveContentDir({}, join('h', 'u'))).toBe(join('h', 'u', 'Mira', 'content'))
    expect(resolveContentDir({ MIRA_CONTENT_DIR: '  ' }, join('h', 'u'))).toBe(join('h', 'u', 'Mira', 'content'))
    expect(resolveContentDir({ MIRA_CONTENT_DIR: 'D:/pack' }, 'h')).toBe('D:/pack')
  })

  it('only the three outfit names and plain .glb rooms are allowed names', () => {
    for (const ok of ['athena.uniform.vrm', 'athena.bathrobe.vrm', 'athena.loosejacket.vrm']) expect(CHARACTER_FILE.test(ok), ok).toBe(true)
    for (const bad of ['athena.base.vrm', 'Athena.uniform.vrm', 'athena.uniform.vrm.bak', 'xathena.uniform.vrm', 'athena.uniform.vrm ', 'athena.uniform.glb']) expect(CHARACTER_FILE.test(bad), bad).toBe(false)
    expect(ROOM_FILE.test('living-room.glb')).toBe(true)
    expect(ROOM_FILE.test('living-room.gltf')).toBe(false)
    expect(ROOM_FILE.test('a/b.glb')).toBe(false)
  })

  it('one path rule for the manifest and for opening: the shared filter and the stage-core locator rules', () => {
    const root = join('D:', 'pack')
    for (const ok of ['rooms/living-room.glb', 'characters/athena.uniform.vrm']) expect(servablePath(root, ok), ok).toBe(true)
    // refused by the shared filter alone (the locator would accept a leading space)
    for (const bad of ['rooms/ a.glb', 'rooms/a.glb ', '/rooms/a.glb', 'rooms//a.glb', 'rooms/./a.glb', '']) expect(servablePath(root, bad), JSON.stringify(bad)).toBe(false)
    // refused by the locator rules alone (the shared filter accepts these names)
    for (const bad of ['rooms/con.glb', 'rooms/nul.glb', 'rooms/com1.glb', 'rooms/a.glb.']) expect(servablePath(root, bad), bad).toBe(false)
    expect(servablePath(root, 42)).toBe(false)
  })

  it('reads the path after /files/ from the raw URL, decoding it once', () => {
    expect(contentPathOf('/api/content/files/rooms/living%20room.glb')).toBe('rooms/living room.glb')
    expect(contentPathOf('/api/content/files/rooms%2fa.glb')).toBe('rooms/a.glb')
    expect(contentPathOf('/api/content/files/%252e')).toBe('%2e')
    expect(contentPathOf('/api/content/files/%zz')).toBeUndefined()
    expect(contentPathOf('/api/content/manifest')).toBeUndefined()
  })

  it('matches If-None-Match the way HTTP does', () => {
    expect(etagMatches('"a"', '"a"')).toBe(true)
    expect(etagMatches('W/"a"', '"a"')).toBe(true)
    expect(etagMatches('"b", "a"', '"a"')).toBe(true)
    expect(etagMatches('*', '"a"')).toBe(true)
    expect(etagMatches('"b"', '"a"')).toBe(false)
    expect(etagMatches(undefined, '"a"')).toBe(false)
  })

  it('serves models with the static handler type table (exported from static.ts)', () => {
    expect(MIME['.glb']).toBe('model/gltf-binary')
    expect(MIME['.vrm']).toBe('model/gltf-binary')
  })

  it('counts at most 64 rooms and lists them in name order', async () => {
    const t = makeTmp('p4c-many-')
    tmps.push(t)
    mkdirSync(join(t.dir, 'rooms'))
    for (let i = 0; i < 70; i++) writeFileSync(join(t.dir, 'rooms', `r${String(i).padStart(2, '0')}.glb`), buildRoomGlb(8, i))
    writeFileSync(join(t.dir, 'rooms', 'sub.glb.d'), '')
    const svc = createContentService({ contentDir: t.dir })
    const m = await svc.manifest()
    expect(m.rooms).toHaveLength(64)
    expect(m.rooms[0]?.path).toBe('rooms/r00.glb')
    expect((await svc.status()).rooms).toBe(64)
  })

  it('a directory with an allowed name is skipped, not listed', async () => {
    const t = makeTmp('p4c-dir-')
    tmps.push(t)
    mkdirSync(join(t.dir, 'characters', 'athena.uniform.vrm'), { recursive: true })
    writeFileSync(join(t.dir, 'characters', 'athena.bathrobe.vrm'), buildVrm())
    const svc = createContentService({ contentDir: t.dir })
    expect((await svc.manifest()).characters.map((c) => c.path)).toEqual(['characters/athena.bathrobe.vrm'])
    expect(await svc.open('characters/athena.uniform.vrm')).toBeUndefined()
  })
})
