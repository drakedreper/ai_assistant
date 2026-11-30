import { createHash } from 'node:crypto'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ContentManifest, ContentStatus, VoiceRoutes } from '@ai-assistant/shared'
import type { FeatureFactories } from '../src/app'
import { registerContentRoutes } from '../src/content/routes'
import { createContentService } from '../src/content/service'
import { createVoiceFeature } from '../src/voice/feature'
import { buildRoomGlb, buildVrm } from './content.fixtures'
import { json, makeDaemon, makeTmp, type TestDaemon } from './helpers'

const open: TestDaemon[] = []
const tmps: Array<{ cleanup: () => void }> = []
afterEach(async () => {
  for (const d of open.splice(0)) await d.cleanup()
  for (const t of tmps.splice(0)) t.cleanup()
})

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex')

/** The voice feature of the integrator, reduced to what this stream owns: the content routes, switched by `sw`. */
function withContent(contentDir: string | undefined, sw: { on: boolean }): FeatureFactories {
  return {
    voice: (deps, opts) => {
      const base = createVoiceFeature(deps, opts)
      const service = createContentService({ contentDir })
      return { ...base, enabled: () => sw.on, registerRoutes: (routes) => registerContentRoutes(routes, service) }
    },
  }
}

const UNIFORM = buildVrm({ name: 'uniform', filler: 5000 })
const BASE = buildVrm({ name: 'BASE-MODEL-SECRET', filler: 3000 })
const ROOM = buildRoomGlb(20000, 3)

/** A content folder like the owner's: the allowed files plus everything that must never be served. */
function folder(): string {
  const t = makeTmp('p4c-content-')
  tmps.push(t)
  const d = t.dir
  for (const sub of ['rooms', 'characters', 'previews', 'bases']) mkdirSync(join(d, sub), { recursive: true })
  writeFileSync(join(d, 'rooms', 'living-room.glb'), ROOM)
  writeFileSync(join(d, 'characters', 'athena.uniform.vrm'), UNIFORM)
  writeFileSync(join(d, 'characters', 'athena.uniform.licence.json'), JSON.stringify({ id: 'https://vrm.dev/licenses/1.0/', personalUse: true, commercialUse: false, redistribution: false }))
  // lower case on purpose: Windows folders are case-insensitive, so this is the name an outfit pattern could match
  writeFileSync(join(d, 'characters', 'athena.base.vrm'), BASE)
  writeFileSync(join(d, 'previews', 'athena-portrait.jpg'), Buffer.from('jpeg'))
  writeFileSync(join(d, 'rooms', 'notes.txt'), 'x')
  writeFileSync(join(d, 'secret.txt'), 'outside the lists')
  return d
}

async function start(contentDir: string | undefined, on = true): Promise<{ d: TestDaemon; sw: { on: boolean } }> {
  const sw = { on }
  const d = await makeDaemon({ featureFactories: withContent(contentDir, sw) })
  open.push(d)
  return { d, sw }
}

const file = (p: string): string => VoiceRoutes.contentFile(p)

describe('content routes: the door', () => {
  it('needs the session cookie, the daemon Host and, while voice is off, answers 404 like no route', async () => {
    const { d, sw } = await start(folder())
    for (const path of [VoiceRoutes.content, VoiceRoutes.contentManifest, file('rooms/living-room.glb')]) {
      expect((await d.call(path, { cookie: false })).status, path).toBe(401)
      expect((await d.call(path, { host: 'evil.example:80' })).status, path).toBe(403)
      expect((await d.call(path)).status, path).toBe(200)
    }
    sw.on = false
    for (const path of [VoiceRoutes.content, VoiceRoutes.contentManifest, file('rooms/living-room.glb')]) expect((await d.call(path)).status, path).toBe(404)
  })

  it('reports an unconfigured or missing folder without a path', async () => {
    const none = await start(undefined)
    expect(ContentStatus.parse(await json(await none.d.call(VoiceRoutes.content)))).toEqual({ configured: false, found: false, rooms: 0, characters: 0 })
    expect(ContentManifest.parse(await json(await none.d.call(VoiceRoutes.contentManifest)))).toMatchObject({ rooms: [], characters: [] })
    expect((await none.d.call(file('rooms/living-room.glb'))).status).toBe(404)
    const gone = await start(join(makeTmp('p4c-x-').dir, 'does-not-exist'))
    const st = ContentStatus.parse(await json(await gone.d.call(VoiceRoutes.content)))
    expect(st).toMatchObject({ configured: true, found: false })
    expect(JSON.stringify(st)).not.toMatch(/p4c-x-|[A-Za-z]:\\/)
  })
})

describe('content routes: manifest', () => {
  it('lists the room and the outfit with sizes, hashes and the licence, and nothing else', async () => {
    const { d } = await start(folder())
    const m = ContentManifest.parse(await json(await d.call(VoiceRoutes.contentManifest)))
    expect(m.rooms).toEqual([{ id: 'living-room', name: 'living-room', path: 'rooms/living-room.glb', bytes: ROOM.length, sha256: sha(ROOM) }])
    expect(m.characters).toEqual([{ id: 'athena.uniform', path: 'characters/athena.uniform.vrm', bytes: UNIFORM.length, sha256: sha(UNIFORM), licence: { id: 'https://vrm.dev/licenses/1.0/', personalUse: true, commercialUse: false, redistribution: false } }])
    const text = JSON.stringify(m)
    expect(text).not.toMatch(/base|previews|secret|notes/i)
    expect((await d.call(VoiceRoutes.content)).status).toBe(200)
    expect(ContentStatus.parse(await json(await d.call(VoiceRoutes.content)))).toEqual({ configured: true, found: true, rooms: 1, characters: 1 })
  })
})

describe('content routes: files', () => {
  it('streams a file byte for byte with its type, length and a strong ETag', async () => {
    const { d } = await start(folder())
    const res = await d.call(file('rooms/living-room.glb'))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('model/gltf-binary')
    expect(res.headers.get('content-length')).toBe(String(ROOM.length))
    expect(res.headers.get('etag')).toBe(`"${sha(ROOM)}"`)
    expect(Buffer.from(await res.arrayBuffer()).equals(ROOM)).toBe(true)
    const vrm = await d.call(file('characters/athena.uniform.vrm'))
    expect(Buffer.from(await vrm.arrayBuffer()).equals(UNIFORM)).toBe(true)
    expect(vrm.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it('answers 304 to a matching If-None-Match, a full body to a stale one, and HEAD without a body', async () => {
    const { d } = await start(folder())
    const etag = `"${sha(ROOM)}"`
    const hit = await d.call(file('rooms/living-room.glb'), { headers: { 'if-none-match': etag } })
    expect(hit.status).toBe(304)
    expect((await hit.arrayBuffer()).byteLength).toBe(0)
    expect((await d.call(file('rooms/living-room.glb'), { headers: { 'if-none-match': `W/${etag}, "other"` } })).status).toBe(304)
    const stale = await d.call(file('rooms/living-room.glb'), { headers: { 'if-none-match': '"0000"' } })
    expect(stale.status).toBe(200)
    expect((await stale.arrayBuffer()).byteLength).toBe(ROOM.length)
    const head = await d.call(file('rooms/living-room.glb'), { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.headers.get('content-length')).toBe(String(ROOM.length))
    expect((await head.arrayBuffer()).byteLength).toBe(0)
  })

  it('a replaced file is served new: the ETag follows the content', async () => {
    const dir = folder()
    const { d } = await start(dir)
    const before = (await d.call(file('rooms/living-room.glb'))).headers.get('etag')
    const next = buildRoomGlb(30000, 9)
    writeFileSync(join(dir, 'rooms', 'living-room.glb'), next)
    const res = await d.call(file('rooms/living-room.glb'))
    expect(res.headers.get('etag')).toBe(`"${sha(next)}"`)
    expect(res.headers.get('etag')).not.toBe(before)
    expect(Buffer.from(await res.arrayBuffer()).equals(next)).toBe(true)
  })

  it('never serves the base model, a preview, a licence file or anything outside the lists: all the same 404', async () => {
    const { d } = await start(folder())
    const refused = [
      'characters/Athena.base.vrm',
      'characters/athena.base.vrm',
      'characters/ATHENA.BASE.VRM',
      'characters/Athena.uniform.vrm',
      'characters/athena.uniform.licence.json',
      'previews/athena-portrait.jpg',
      'rooms/notes.txt',
      'secret.txt',
      'rooms',
      'rooms/',
      'rooms/missing.glb',
    ]
    const bodies = new Set<string>()
    for (const p of refused) {
      const res = await d.call(`/api/content/files/${p}`)
      expect(res.status, p).toBe(404)
      bodies.add(await res.text())
    }
    expect(bodies.size).toBe(1)
  })

  it('refuses traversal in every spelling', async () => {
    const { d } = await start(folder())
    const attacks = [
      'rooms/../secret.txt',
      '../secret.txt',
      'rooms/%2e%2e/secret.txt',
      '%2e%2e/secret.txt',
      'rooms%2f..%2fsecret.txt',
      'rooms%5c..%5csecret.txt',
      'rooms%252f..%252fsecret.txt',
      '%252e%252e/secret.txt',
      'rooms\\..\\secret.txt',
      'C:/Windows/win.ini',
      'C%3A/Windows/win.ini',
      '%2fetc%2fpasswd',
      '//secret.txt',
      'rooms/living-room.glb%00.txt',
      'rooms/living-room.glb::$DATA',
      'rooms/living-room.glb.',
      'rooms/living-room.glb%20',
      'characters/athena.base.vrm%00athena.uniform.vrm',
    ]
    for (const a of attacks) {
      const res = await d.call(`/api/content/files/${a}`)
      expect(res.status, a).toBe(404)
      expect(await res.text(), a).not.toContain('outside the lists')
    }
  })

  it('does not follow a folder link (a junction on Windows, no privilege needed) that leaves the content folder', async () => {
    const dir = folder()
    const outside = makeTmp('p4c-outside2-')
    tmps.push(outside)
    writeFileSync(join(outside.dir, 'evil.glb'), buildRoomGlb(64, 1))
    rmSync(join(dir, 'rooms'), { recursive: true })
    symlinkSync(outside.dir, join(dir, 'rooms'), 'junction')
    const { d } = await start(dir)
    expect((await d.call(file('rooms/evil.glb'))).status).toBe(404)
  })

  it('does not follow a link that leaves the folder or points an allowed name at the base model', async (ctx) => {
    const dir = folder()
    const outside = makeTmp('p4c-outside-')
    tmps.push(outside)
    writeFileSync(join(outside.dir, 'evil.glb'), buildRoomGlb(64, 1))
    try {
      symlinkSync(join(outside.dir, 'evil.glb'), join(dir, 'rooms', 'evil.glb'))
      symlinkSync(join(dir, 'characters', 'athena.base.vrm'), join(dir, 'characters', 'athena.bathrobe.vrm'))
    } catch {
      ctx.skip() // creating a symlink needs a privilege some Windows accounts do not have
    }
    const { d } = await start(dir)
    expect((await d.call(file('rooms/evil.glb'))).status).toBe(404)
    expect((await d.call(file('characters/athena.bathrobe.vrm'))).status).toBe(404)
    expect((await d.call(file('rooms/living-room.glb'))).status).toBe(200)
  })
})
