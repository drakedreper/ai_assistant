import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ContentManifest, VoiceRoutes } from '@ai-assistant/shared'
import { loadConfig } from '../src/config'
import { buildRoomGlb, buildVrm } from './content.fixtures'
import { json, makeDaemon, makeTmp, type TestDaemon } from './helpers'

/**
 * Integrator wiring (Wave 1, batch 2): the REAL voice feature registers the content routes (no test double around it), the
 * folder comes from config.contentDir (MIRA_CONTENT_DIR or <home>/Mira/content), and securityHeaders keeps the content
 * route's own 'private, no-cache' + ETag on served files while every other /api answer stays no-store.
 */

const open: TestDaemon[] = []
const tmps: Array<{ cleanup: () => void }> = []
afterEach(async () => {
  for (const d of open.splice(0)) await d.cleanup()
  for (const t of tmps.splice(0)) t.cleanup()
})

const ROOM = buildRoomGlb(4000, 2)
const UNIFORM = buildVrm({ name: 'uniform', filler: 2000 })
const BASE = buildVrm({ name: 'BASE', filler: 1000 })

function folder(): string {
  const t = makeTmp('int2-content-')
  tmps.push(t)
  mkdirSync(join(t.dir, 'rooms'), { recursive: true })
  mkdirSync(join(t.dir, 'characters'), { recursive: true })
  writeFileSync(join(t.dir, 'rooms', 'living-room.glb'), ROOM)
  writeFileSync(join(t.dir, 'characters', 'athena.uniform.vrm'), UNIFORM)
  writeFileSync(join(t.dir, 'characters', 'Athena.base.vrm'), BASE)
  return t.dir
}

async function start(contentDir: string, voiceOn: boolean): Promise<TestDaemon> {
  const d = await makeDaemon({ config: { contentDir }, ...(voiceOn ? { voice: { enabled: true } } : {}) })
  open.push(d)
  return d
}

const file = (p: string): string => VoiceRoutes.contentFile(p)

describe('content wiring: the real voice feature', () => {
  it('serves the manifest and files from config.contentDir while voice is on', async () => {
    const d = await start(folder(), true)
    const m = ContentManifest.parse(await json(await d.call(VoiceRoutes.contentManifest)))
    expect(m.rooms.map((r) => r.path)).toEqual(['rooms/living-room.glb'])
    expect(m.characters.map((c) => c.path)).toEqual(['characters/athena.uniform.vrm'])
    const res = await d.call(file('rooms/living-room.glb'))
    expect(res.status).toBe(200)
    expect(Buffer.from(await res.arrayBuffer()).equals(ROOM)).toBe(true)
    expect((await d.call(file('characters/Athena.base.vrm'))).status).toBe(404)
  })

  it('answers 404 on every content route while voice is off (the default)', async () => {
    const d = await start(folder(), false)
    for (const p of [VoiceRoutes.content, VoiceRoutes.contentManifest, file('rooms/living-room.glb')]) expect((await d.call(p)).status, p).toBe(404)
  })

  it('switching voice off in Settings closes the content routes', async () => {
    const d = await start(folder(), true)
    expect((await d.call(VoiceRoutes.content)).status).toBe(200)
    expect((await d.call(VoiceRoutes.voiceSettings, { method: 'PUT', json: { enabled: false } })).status).toBe(200)
    expect((await d.call(VoiceRoutes.content)).status).toBe(404)
  })
})

describe('content wiring: Cache-Control', () => {
  it('a served file keeps private, no-cache with its ETag (200, 304 and HEAD)', async () => {
    const d = await start(folder(), true)
    const res = await d.call(file('rooms/living-room.glb'))
    expect(res.headers.get('cache-control')).toBe('private, no-cache')
    const etag = res.headers.get('etag')
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/)
    const hit = await d.call(file('rooms/living-room.glb'), { headers: { 'if-none-match': etag ?? '' } })
    expect(hit.status).toBe(304)
    expect(hit.headers.get('cache-control')).toBe('private, no-cache')
    const head = await d.call(file('characters/athena.uniform.vrm'), { method: 'HEAD' })
    expect(head.headers.get('cache-control')).toBe('private, no-cache')
    // the other security headers are still set on a cached file
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'")
  })

  it('everything else stays no-store: a refused file, the manifest, the status and other /api routes', async () => {
    const d = await start(folder(), true)
    for (const p of [file('characters/Athena.base.vrm'), file('rooms/missing.glb'), VoiceRoutes.contentManifest, VoiceRoutes.content, VoiceRoutes.voice]) {
      expect((await d.call(p)).headers.get('cache-control'), p).toBe('no-store')
    }
    const off = await start(folder(), false)
    expect((await off.call(file('rooms/living-room.glb'))).headers.get('cache-control')).toBe('no-store')
  })
})

describe('content wiring: config.contentDir', () => {
  const ctx = (homedir: string, platform: NodeJS.Platform) => ({ platform, homedir, exists: () => false, moduleDir: '/nowhere' })
  it('defaults to <home>/Mira/content and follows MIRA_CONTENT_DIR', () => {
    expect(loadConfig({}, ctx('C:\\Users\\owner', 'win32')).contentDir).toBe('C:\\Users\\owner\\Mira\\content')
    expect(loadConfig({}, ctx('/home/owner', 'linux')).contentDir).toBe('/home/owner/Mira/content')
    expect(loadConfig({ MIRA_CONTENT_DIR: '  /srv/mira-content  ' }, ctx('/home/owner', 'linux')).contentDir).toBe('/srv/mira-content')
    expect(loadConfig({ MIRA_CONTENT_DIR: '   ' }, ctx('/home/owner', 'linux')).contentDir).toBe('/home/owner/Mira/content')
  })
})
