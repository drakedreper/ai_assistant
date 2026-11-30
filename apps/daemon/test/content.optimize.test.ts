import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { buildGlb, buildTexturedTriangle } from './content.fixtures'
import { makeTmp } from './helpers'

// The script is plain ESM for the command line; the test imports it by file URL (a D:\ path would not load on Windows).
const SCRIPT = pathToFileURL(join(__dirname, '..', '..', '..', 'scripts', 'content', 'optimize-room.mjs')).href
const load = (): Promise<{
  problemsWith(j: unknown): string[]
  parseArgs(a: string[]): { input: string; output: string; maxTexture: number; quality: number }
  stepsFor(o: { maxTexture: number; quality: number }): string[][]
  readGlbJson(p: string): { extensionsUsed?: string[]; images?: Array<{ mimeType: string }> }
  optimizeRoom(o: { input: string; output: string; steps?: string[][] }): { problems: string[]; bytesIn: number; bytesOut: number }
}> => import(/* @vite-ignore */ SCRIPT)

const tmps: Array<{ cleanup: () => void }> = []
afterEach(() => {
  for (const t of tmps.splice(0)) t.cleanup()
})

describe('optimize-room: what the browser can load without WASM', () => {
  it('rejects every decoder extension, unquantised meshes and non-WebP images', async () => {
    const { problemsWith } = await load()
    const good = { extensionsUsed: ['KHR_mesh_quantization', 'EXT_texture_webp'], meshes: [{}], images: [{ mimeType: 'image/webp' }] }
    expect(problemsWith(good)).toEqual([])
    for (const ext of ['KHR_draco_mesh_compression', 'EXT_meshopt_compression', 'KHR_meshopt_compression', 'KHR_texture_basisu']) {
      expect(problemsWith({ ...good, extensionsUsed: [...good.extensionsUsed, ext] }).join(), ext).toContain(ext)
      expect(problemsWith({ ...good, extensionsRequired: [ext] }).join(), ext).toContain(ext)
    }
    expect(problemsWith({ ...good, extensionsUsed: ['EXT_texture_webp'] }).join()).toContain('KHR_mesh_quantization')
    expect(problemsWith({ ...good, images: [{ mimeType: 'image/png' }] }).join()).toContain('image/png')
    expect(problemsWith({ ...good, extensionsUsed: ['KHR_mesh_quantization'] }).join()).toContain('EXT_texture_webp')
    expect(problemsWith({ extensionsUsed: [] })).toEqual([]) // no meshes, no images: nothing to decode
  })

  it('plans dedup, prune, quantize, resize and webp, in that order, and checks its arguments', async () => {
    const { stepsFor, parseArgs } = await load()
    expect(stepsFor({ maxTexture: 1024, quality: 80 })).toEqual([['dedup'], ['prune'], ['quantize'], ['resize', '--width', '1024', '--height', '1024'], ['webp', '--quality', '80']])
    expect(parseArgs(['a.glb', 'b.glb'])).toMatchObject({ maxTexture: 2048, quality: 85 })
    expect(parseArgs(['a.glb', 'b.glb', '--max-texture', '512', '--quality', '70'])).toMatchObject({ maxTexture: 512, quality: 70 })
    expect(() => parseArgs(['a.glb'])).toThrow(/usage/)
    expect(() => parseArgs(['a.glb', 'a.glb'])).toThrow(/different file/)
    expect(() => parseArgs(['a.glb', 'b.glb', '--quality', '101'])).toThrow(/1 to 100/)
    expect(() => parseArgs(['a.glb', 'b.glb', '--draco'])).toThrow(/unknown option/)
  })

  it('a real run: float meshes become quantised, PNG becomes WebP, and no decoder extension appears', async () => {
    const { optimizeRoom, readGlbJson } = await load()
    const t = makeTmp('p4c-opt-')
    tmps.push(t)
    const input = join(t.dir, 'in.glb')
    const output = join(t.dir, 'out.glb')
    writeFileSync(input, buildTexturedTriangle())
    const r = optimizeRoom({ input, output })
    expect(r.problems).toEqual([])
    const json = readGlbJson(output)
    expect(json.extensionsUsed).toEqual(expect.arrayContaining(['KHR_mesh_quantization', 'EXT_texture_webp']))
    expect(json.extensionsUsed).not.toEqual(expect.arrayContaining(['KHR_draco_mesh_compression']))
    expect(json.images?.every((i) => i.mimeType === 'image/webp')).toBe(true)
    expect(readFileSync(output).subarray(0, 4).toString('latin1')).toBe('glTF')
    expect(r.bytesOut).toBeGreaterThan(0)
  }, 60_000)

  it('keeps no output when the result still needs a decoder or is not quantised', async () => {
    const { optimizeRoom } = await load()
    const t = makeTmp('p4c-opt3-')
    tmps.push(t)
    const input = join(t.dir, 'in.glb')
    writeFileSync(input, buildTexturedTriangle())
    // only dedup: floats stay floats and the PNG stays a PNG
    const r = optimizeRoom({ input, output: join(t.dir, 'out.glb'), steps: [['dedup']] })
    expect(r.problems.join()).toMatch(/quantised/)
    expect(r.problems.join()).toMatch(/image\/png/)
    expect(existsSync(join(t.dir, 'out.glb'))).toBe(false)
    expect(r.bytesOut).toBe(0)
  }, 60_000)

  it('refuses a file that is not a GLB and writes nothing', async () => {
    const { optimizeRoom } = await load()
    const t = makeTmp('p4c-opt2-')
    tmps.push(t)
    writeFileSync(join(t.dir, 'x.glb'), 'definitely not a glb file, only text')
    expect(() => optimizeRoom({ input: join(t.dir, 'x.glb'), output: join(t.dir, 'y.glb') })).toThrow(/glTF 2.0 binary/)
    expect(existsSync(join(t.dir, 'y.glb'))).toBe(false)
    const empty = join(t.dir, 'empty.glb')
    writeFileSync(empty, buildGlb({ asset: { version: '2.0' } }))
    const r = optimizeRoom({ input: empty, output: join(t.dir, 'e-out.glb') })
    expect(r.problems).toEqual([])
  }, 60_000)
})
