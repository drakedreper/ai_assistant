import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { importAthena } from '../src/content/athenaImport'
import { GlbError, readGlbJson, readGlbJsonFile } from '../src/content/glb'
import { vrmLicence } from '../src/content/vrm'
import { buildGlb, buildVrm } from './content.fixtures'
import { makeTmp } from './helpers'

const tmps: Array<{ cleanup: () => void }> = []
afterEach(() => {
  for (const t of tmps.splice(0)) t.cleanup()
})
function source(files: Record<string, Buffer>): { src: string; dest: string } {
  const a = makeTmp('p4c-src-')
  const b = makeTmp('p4c-dest-')
  tmps.push(a, b)
  for (const [n, data] of Object.entries(files)) writeFileSync(join(a.dir, n), data)
  return { src: a.dir, dest: join(b.dir, 'content') }
}
const sha = (p: string): string => createHash('sha256').update(readFileSync(p)).digest('hex')

/** The owner's real file names: mixed case, plus the base model that must never move. */
const OWNER_FILES = (): Record<string, Buffer> => ({
  'Athena.uniform.vrm': buildVrm({ name: 'u', filler: 100 }),
  'Athena.bathrobe.vrm': buildVrm({ name: 'b', filler: 200 }),
  'athena.loosejacket.vrm': buildVrm({ name: 'l', filler: 300 }),
  'Athena.base.vrm': buildVrm({ name: 'BASE-DO-NOT-COPY', filler: 400 }),
})

describe('glb and vrm readers', () => {
  it('reads the JSON chunk and refuses what is not a GLB', async () => {
    const glb = buildGlb({ asset: { version: '2.0' }, hello: 'x' })
    expect(readGlbJson(glb).hello).toBe('x')
    expect(() => readGlbJson(Buffer.from('not a glb at all, but long enough to have a header'))).toThrow(GlbError)
    const lying = Buffer.from(glb)
    lying.writeUInt32LE(0x7fffffff, 12) // a JSON chunk longer than the file
    expect(() => readGlbJson(lying)).toThrow(/too large/)
    const m = makeTmp('p4c-glb-')
    tmps.push(m)
    writeFileSync(join(m.dir, 'a.glb'), glb)
    expect((await readGlbJsonFile(join(m.dir, 'a.glb'))).hello).toBe('x')
    // a JSON length that is under the cap but runs past the end of the file
    const runsOn = Buffer.from(glb)
    runsOn.writeUInt32LE(glb.length, 12)
    expect(() => readGlbJson(runsOn)).toThrow(/too large/)
    // a header that claims more bytes than the file has
    const longer = Buffer.from(glb)
    longer.writeUInt32LE(glb.length + 1, 8)
    expect(() => readGlbJson(longer)).toThrow(/larger than the file/)
    writeFileSync(join(m.dir, 'cut.glb'), glb.subarray(0, 30))
    await expect(readGlbJsonFile(join(m.dir, 'cut.glb'))).rejects.toThrow(GlbError)
  })

  it('reads a VRM 1.0 licence and treats a missing one as unknown', () => {
    const ok = vrmLicence(readGlbJson(buildVrm()))
    expect(ok).toMatchObject({ ok: true, summary: { id: 'https://vrm.dev/licenses/1.0/', personalUse: true, commercialUse: false, redistribution: false } })
    expect(vrmLicence(readGlbJson(buildVrm({ meta: { commercialUsage: 'corporation', allowRedistribution: true } })))).toMatchObject({ summary: { commercialUse: true, redistribution: true } })
    expect(vrmLicence(readGlbJson(buildVrm({ meta: null }))).ok).toBe(false)
    expect(vrmLicence(readGlbJson(buildVrm({ meta: { licenseUrl: '' } }))).ok).toBe(false)
    expect(vrmLicence(readGlbJson(buildVrm({ meta: { commercialUsage: 'maybe' } }))).ok).toBe(false)
    expect(vrmLicence(readGlbJson(buildVrm({ specVersion: '0.0' }))).ok).toBe(false)
    expect(vrmLicence(readGlbJson(buildGlb({ asset: { version: '2.0' } }))).ok).toBe(false)
  })
})

describe('import-athena', () => {
  it('copies exactly the three outfits, lower-cased, with a licence summary, and never the base model', async () => {
    const { src, dest } = source(OWNER_FILES())
    const r = await importAthena({ src, dest })
    expect(r.map((x) => [x.outfit, x.status])).toEqual([['uniform', 'copied'], ['bathrobe', 'copied'], ['loosejacket', 'copied']])
    const files = readdirSync(join(dest, 'characters')).sort()
    expect(files).toEqual(['athena.bathrobe.licence.json', 'athena.bathrobe.vrm', 'athena.loosejacket.licence.json', 'athena.loosejacket.vrm', 'athena.uniform.licence.json', 'athena.uniform.vrm'])
    expect(sha(join(dest, 'characters', 'athena.uniform.vrm'))).toBe(sha(join(src, 'Athena.uniform.vrm')))
    expect(JSON.parse(readFileSync(join(dest, 'characters', 'athena.uniform.licence.json'), 'utf8'))).toEqual({ id: 'https://vrm.dev/licenses/1.0/', personalUse: true, commercialUse: false, redistribution: false })
    // nothing of the base model arrived, by name or by content
    const all = files.map((f) => readFileSync(join(dest, 'characters', f)).toString('latin1')).join('')
    expect(all).not.toContain('BASE-DO-NOT-COPY')
  })

  it('refuses to import the base model or any name that is not an outfit', async () => {
    const { src, dest } = source(OWNER_FILES())
    for (const bad of ['base', 'Athena.base.vrm', '../base', 'uniform/../base']) await expect(importAthena({ src, dest, outfits: [bad] })).rejects.toThrow(/not an outfit/)
    expect(existsSync(dest)).toBe(false)
  })

  it('refuses a file whose licence is unknown and copies the others', async () => {
    const files = OWNER_FILES()
    files['Athena.bathrobe.vrm'] = buildVrm({ meta: null })
    const { src, dest } = source(files)
    const r = await importAthena({ src, dest })
    expect(r.find((x) => x.outfit === 'bathrobe')).toMatchObject({ status: 'refused', reason: expect.stringMatching(/meta/) })
    expect(existsSync(join(dest, 'characters', 'athena.bathrobe.vrm'))).toBe(false)
    expect(existsSync(join(dest, 'characters', 'athena.uniform.vrm'))).toBe(true)
  })

  it('refuses a file that is not a VRM at all, reports a missing outfit, and is idempotent', async () => {
    const files = OWNER_FILES()
    files['Athena.uniform.vrm'] = Buffer.from('MZ this is not a model, just a long enough string of bytes')
    delete files['athena.loosejacket.vrm']
    const { src, dest } = source(files)
    const r = await importAthena({ src, dest })
    expect(r.map((x) => x.status)).toEqual(['refused', 'copied', 'missing'])
    const again = await importAthena({ src, dest })
    expect(again.map((x) => x.status)).toEqual(['refused', 'unchanged', 'missing'])
  })

  it('a changed source is copied again; a dry run writes nothing', async () => {
    const { src, dest } = source(OWNER_FILES())
    const dry = await importAthena({ src, dest, dryRun: true })
    expect(dry.every((x) => x.status === 'would-copy')).toBe(true)
    expect(existsSync(dest)).toBe(false)
    await importAthena({ src, dest })
    writeFileSync(join(src, 'Athena.uniform.vrm'), buildVrm({ name: 'u2', filler: 999 }))
    const r = await importAthena({ src, dest })
    expect(r.map((x) => x.status)).toEqual(['copied', 'unchanged', 'unchanged'])
    expect(sha(join(dest, 'characters', 'athena.uniform.vrm'))).toBe(sha(join(src, 'Athena.uniform.vrm')))
    expect(readdirSync(join(dest, 'characters')).some((f) => f.endsWith('.partial'))).toBe(false)
  })

  it('the command line copies the outfits and exits 1 when one is refused', () => {
    const files = OWNER_FILES()
    files['Athena.bathrobe.vrm'] = buildVrm({ meta: null })
    const { src, dest } = source(files)
    mkdirSync(dest, { recursive: true })
    const script = join(__dirname, '..', '..', '..', 'scripts', 'content', 'import-athena.ts')
    const run = spawnSync(process.execPath, ['--import', 'tsx', script, '--src', src, '--dest', dest], { encoding: 'utf8', cwd: join(__dirname, '..') })
    expect(run.stdout).toMatch(/uniform\s+copied/)
    expect(run.stdout).toMatch(/bathrobe\s+refused/)
    expect(run.status).toBe(1)
    expect(existsSync(join(dest, 'characters', 'athena.uniform.vrm'))).toBe(true)
    expect(existsSync(join(dest, 'characters', 'athena.bathrobe.vrm'))).toBe(false)
  })
})
