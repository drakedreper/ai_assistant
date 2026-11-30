import { createHash } from 'node:crypto'
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CHARACTERS_DIR, OUTFITS, outfitFile, outfitLicenceFile, type Outfit } from './allow'
import { GlbError, readGlbJsonFile } from './glb'
import { vrmLicence } from './vrm'

/**
 * Copy Athena's outfit files from the Unity project into the content folder (scripts/content/import-athena.ts is the
 * command line). ONLY the three outfits in OUTFITS are copied: the base model (Athena.base.vrm) is never read, never
 * copied, and asking for it throws. Each file must be a VRM 1.0 whose own licence meta allows personal use; a file with
 * no readable licence is refused, never copied. The licence summary goes next to the copy as athena.<outfit>.licence.json.
 * The files stay on this PC (the licence says no redistribution): nothing here uploads or commits anything.
 */
export type ImportStatus = 'copied' | 'unchanged' | 'would-copy' | 'missing' | 'refused'

export interface ImportResult {
  outfit: Outfit
  status: ImportStatus
  reason?: string
  bytes?: number
  sha256?: string
}

export interface ImportOptions {
  /** The folder that holds the Athena.*.vrm files (read only). */
  src: string
  /** The content folder; files land in <dest>/characters. */
  dest: string
  dryRun?: boolean
  /** Default: all three. A name outside OUTFITS (the base model included) throws. */
  outfits?: readonly string[]
}

const isOutfit = (s: string): s is Outfit => (OUTFITS as readonly string[]).includes(s)

async function sha256File(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

export async function importAthena(opts: ImportOptions): Promise<ImportResult[]> {
  const wanted = opts.outfits ?? OUTFITS
  for (const w of wanted) if (!isOutfit(w)) throw new Error(`"${w}" is not an outfit that may be imported (allowed: ${OUTFITS.join(', ')})`)
  const names = await readdir(opts.src)
  const results: ImportResult[] = []
  for (const outfit of wanted as readonly Outfit[]) {
    const wantName = outfitFile(outfit)
    const found = names.find((n) => n.toLowerCase() === wantName)
    if (!found) {
      results.push({ outfit, status: 'missing', reason: `${wantName} is not in the source folder` })
      continue
    }
    const from = join(opts.src, found)
    const info = await stat(from)
    if (!info.isFile()) {
      results.push({ outfit, status: 'refused', reason: 'not a regular file' })
      continue
    }
    let licence
    try {
      licence = vrmLicence(await readGlbJsonFile(from))
    } catch (e) {
      results.push({ outfit, status: 'refused', reason: e instanceof GlbError ? e.message : 'the file cannot be read' })
      continue
    }
    if (!licence.ok) {
      results.push({ outfit, status: 'refused', reason: licence.reason })
      continue
    }
    const sha256 = await sha256File(from)
    const dir = join(opts.dest, CHARACTERS_DIR)
    const to = join(dir, wantName)
    const licenceFile = join(dir, outfitLicenceFile(outfit))
    const same = (await sha256File(to).catch(() => '')) === sha256 && (await stat(licenceFile).then(() => true, () => false))
    if (same) {
      results.push({ outfit, status: 'unchanged', bytes: info.size, sha256 })
      continue
    }
    if (opts.dryRun) {
      results.push({ outfit, status: 'would-copy', bytes: info.size, sha256 })
      continue
    }
    await mkdir(dir, { recursive: true })
    const tmp = `${to}.partial`
    try {
      await copyFile(from, tmp)
      if ((await sha256File(tmp)) !== sha256) throw new Error('the copy does not match the source')
      await rename(tmp, to)
    } catch (e) {
      await rm(tmp, { force: true })
      throw e
    }
    await writeFile(licenceFile, `${JSON.stringify(licence.summary, null, 2)}\n`, 'utf8')
    results.push({ outfit, status: 'copied', bytes: info.size, sha256 })
  }
  return results
}
