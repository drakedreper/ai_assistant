import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { ContentLicenceSummary, isContentRelativePath, type ContentManifest, type ContentStatus } from '@ai-assistant/shared'
import { validateLocator } from '@ai-assistant/stage-core'
import { isInside, MIME } from '../static'
import { CHARACTERS_DIR, CHARACTER_FILE, ROOMS_DIR, ROOM_FILE } from './allow'

/**
 * The content folder as the daemon sees it (plan phase 4). It lists the rooms and the character outfits, hashes them, and
 * opens ONE file for streaming, under the stage-core locator rules:
 *   - the requested path passes validateLocator (a plain relative path, no ".." and no encoded tricks) and is exactly the
 *     normalised form;
 *   - it is a file the scan lists (a room, or an allowed outfit): anything else in the folder (the base model, a preview,
 *     a licence file, a stray download) answers "no such file", the same as a file that does not exist;
 *   - its real path (symlinks resolved) is still inside the real content folder, and an outfit's real name is still an
 *     allowed outfit name, so a link cannot point an allowed name at the base model.
 * The service never reports the folder's absolute path.
 */
export interface ContentService {
  readonly configured: boolean
  status(): Promise<ContentStatus>
  manifest(): Promise<ContentManifest>
  /** Resolve one content-relative path to a file to stream, or undefined (also for every refused path). */
  open(rel: string): Promise<OpenedContentFile | undefined>
}

export interface OpenedContentFile {
  /** The real path to stream from. Never sent to the browser. */
  realPath: string
  bytes: number
  sha256: string
  contentType: string
  /** Strong ETag: the quoted sha256. */
  etag: string
  stream(): NodeJS.ReadableStream
}

export interface ContentServiceOptions {
  /** Absolute content folder, or undefined when none is configured. */
  contentDir: string | undefined
  now?: () => Date
}

interface Listed {
  path: string
  id: string
  kind: 'room' | 'character'
  bytes: number
  mtimeMs: number
}

const MAX_ROOMS = 64
const MAX_CHARACTERS = 256

/**
 * The ONE path rule for the manifest and for opening a file: a content-relative path that passes the shared filter AND the
 * stage-core locator rules (no reserved Windows names, no trailing dot, no encoded tricks) in exactly its written form.
 */
export function servablePath(root: string, rel: unknown): rel is string {
  if (typeof rel !== 'string' || !isContentRelativePath(rel)) return false
  const check = validateLocator(rel, { contentRoot: root })
  return check.ok && check.kind === 'relative' && check.normalized === rel
}

const isDir = (p: string): Promise<boolean> => stat(p).then((s) => s.isDirectory(), () => false)

export function createContentService(opts: ContentServiceOptions): ContentService {
  const root = opts.contentDir
  const now = opts.now ?? (() => new Date())
  /** One entry per path: its sha256 for a given size and mtime. A changed file is hashed again, an unchanged one never. */
  const hashes = new Map<string, { sig: string; sha: Promise<string> }>()
  let realRoot: string | undefined

  const hashOf = (l: Pick<Listed, 'path' | 'bytes' | 'mtimeMs'>, abs: string): Promise<string> => {
    const sig = `${l.bytes}|${l.mtimeMs}`
    const hit = hashes.get(l.path)
    if (hit?.sig === sig) return hit.sha
    const sha = new Promise<string>((resolve, reject) => {
      const hash = createHash('sha256')
      createReadStream(abs)
        .on('data', (d) => hash.update(d))
        .on('error', reject)
        .on('end', () => resolve(hash.digest('hex')))
    })
    sha.catch(() => hashes.get(l.path)?.sha === sha && hashes.delete(l.path))
    hashes.set(l.path, { sig, sha })
    return sha
  }

  async function scan(): Promise<Listed[] | undefined> {
    if (!root || !(await isDir(root))) return undefined
    const out: Listed[] = []
    const list = async (dir: string, kind: Listed['kind'], pattern: RegExp, max: number): Promise<void> => {
      let names: string[]
      try {
        names = await readdir(join(root, dir))
      } catch {
        return
      }
      let count = 0
      for (const name of names.sort()) {
        if (!pattern.test(name) || count >= max) continue
        const rel = `${dir}/${name}`
        if (!servablePath(root, rel)) continue
        // a symlink is followed here and re-checked in open(); a directory or anything else is skipped
        const info = await stat(join(root, dir, name)).catch(() => undefined)
        if (!info?.isFile()) continue
        count++
        out.push({ path: rel, id: name.replace(/\.(glb|vrm)$/, ''), kind, bytes: info.size, mtimeMs: info.mtimeMs })
      }
    }
    await list(ROOMS_DIR, 'room', ROOM_FILE, MAX_ROOMS)
    await list(CHARACTERS_DIR, 'character', CHARACTER_FILE, MAX_CHARACTERS)
    return out
  }

  async function licenceOf(l: Listed): Promise<ContentLicenceSummary | undefined> {
    if (!root) return undefined
    try {
      const raw = JSON.parse(await readFile(join(root, l.path.replace(/\.vrm$/, '.licence.json')), 'utf8')) as unknown
      const p = ContentLicenceSummary.safeParse(raw)
      return p.success ? p.data : undefined
    } catch {
      return undefined
    }
  }

  return {
    configured: root !== undefined,

    async status() {
      if (!root) return { configured: false, found: false, rooms: 0, characters: 0 }
      const files = await scan()
      if (!files) return { configured: true, found: false, rooms: 0, characters: 0, error: 'The content folder does not exist yet' }
      return { configured: true, found: true, rooms: files.filter((f) => f.kind === 'room').length, characters: files.filter((f) => f.kind === 'character').length }
    },

    async manifest() {
      const files = (root && (await scan())) || []
      const rooms: ContentManifest['rooms'] = []
      const characters: ContentManifest['characters'] = []
      for (const l of files) {
        const sha256 = await hashOf(l, join(root as string, l.path))
        const base = { path: l.path, bytes: l.bytes, sha256, id: l.id }
        if (l.kind === 'room') rooms.push({ ...base, name: l.id.slice(0, 120) })
        else {
          const licence = await licenceOf(l)
          characters.push({ ...base, ...(licence ? { licence } : {}) })
        }
      }
      return { generatedAt: now().toISOString(), rooms, characters }
    },

    async open(rel) {
      if (!root || !servablePath(root, rel)) return undefined
      const listed = (await scan())?.find((l) => l.path === rel)
      if (!listed) return undefined
      try {
        realRoot ??= await realpath(root)
        const real = await realpath(join(root, rel))
        if (!isInside(realRoot, real)) return undefined
        // an allowed name must not be a link to some other file (the base model)
        if (listed.kind === 'character' && !CHARACTER_FILE.test(basename(real).toLowerCase())) return undefined
        if (listed.kind === 'room' && extname(real).toLowerCase() !== '.glb') return undefined
        const info = await stat(real)
        if (!info.isFile()) return undefined
        const sha256 = await hashOf({ path: rel, bytes: info.size, mtimeMs: info.mtimeMs }, real)
        return {
          realPath: real,
          bytes: info.size,
          sha256,
          contentType: MIME[extname(rel).toLowerCase()] ?? 'application/octet-stream',
          etag: `"${sha256}"`,
          stream: () => createReadStream(real),
        }
      } catch {
        return undefined
      }
    },
  }
}

/** The content folder: MIRA_CONTENT_DIR, else <home>\Mira\content (the same rule as StageContent.cs). */
export function resolveContentDir(env: Record<string, string | undefined>, homedir: string): string {
  const set = env.MIRA_CONTENT_DIR?.trim()
  return set ? set : join(homedir, 'Mira', 'content')
}
