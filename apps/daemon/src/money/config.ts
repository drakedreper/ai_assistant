import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import * as nodePath from 'node:path'
import { parseEnvBool } from '../configError'

/**
 * Money from Atlas (plan phase 3). OFF by default: no Atlas process is started and no Atlas folder is read unless MIRA_ATLAS=on
 * is set (or the user switches it on in Settings), and it is forced off in container mode (the sidecar is a Windows process on
 * the owner's PC; a container cannot run it). The e2e scripts and every worktree set MIRA_ATLAS=off.
 *
 * ATLAS_HOME and ATLAS_DATA_DIR come from the environment only: no route can set them (a cookie holder could otherwise make
 * the daemon run arbitrary Python, or point Atlas at another database).
 */
export interface MoneyConfig {
  /** The switch until the user sets it in Settings: MIRA_ATLAS=on (or 1, true, yes) turns it on. Default false. */
  defaultOn: boolean
  /** MIRA_CONTAINER=1: Money is refused whatever MIRA_ATLAS says. */
  containerRefused: boolean
  /** ATLAS_HOME, when it is an absolute folder path for the platform. */
  atlasHome?: string
  /** Why ATLAS_HOME was not taken (one line, never the value itself). A bad ATLAS_HOME never stops the daemon. */
  atlasHomeProblem?: string
  /** ATLAS_DATA_DIR, when set to an absolute folder path (a throwaway data folder for a test or worktree run). */
  atlasDataDir?: string
  /** Why ATLAS_DATA_DIR was not taken (one line, never the value). */
  atlasDataDirProblem?: string
  /** Where the Atlas desktop app keeps its data on this machine: %APPDATA%\Atlas (Windows, when APPDATA is set). */
  realAtlasDataDir?: string
  /** The desktop app's inbox, %USERPROFILE%\Atlas\Inbox (Windows, when USERPROFILE is set). Used for the real data only. */
  realInboxDir?: string
}

const pathOf = (platform: NodeJS.Platform): typeof nodePath.win32 => (platform === 'win32' ? nodePath.win32 : nodePath.posix)

/** Pure function of the environment; paths follow the rules of `platform` (never the machine the test runs on). */
export function parseMoneyConfig(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): MoneyConfig {
  const p = pathOf(platform)
  const containerRefused = parseEnvBool(env.MIRA_CONTAINER)
  const out: MoneyConfig = { defaultOn: containerRefused ? false : parseEnvBool(env.MIRA_ATLAS), containerRefused }
  const raw = env.ATLAS_HOME?.trim()
  if (raw) {
    if (p.isAbsolute(raw)) out.atlasHome = p.resolve(raw)
    else out.atlasHomeProblem = 'ATLAS_HOME must be an absolute folder path'
  }
  const data = env.ATLAS_DATA_DIR?.trim()
  if (data) {
    if (p.isAbsolute(data)) out.atlasDataDir = p.resolve(data)
    else out.atlasDataDirProblem = 'ATLAS_DATA_DIR must be an absolute folder path'
  }
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim()
    if (appData && p.isAbsolute(appData)) out.realAtlasDataDir = p.join(p.resolve(appData), 'Atlas')
    const profile = env.USERPROFILE?.trim()
    if (profile && p.isAbsolute(profile)) out.realInboxDir = p.join(p.resolve(profile), 'Atlas', 'Inbox')
  }
  return out
}

/** Same folder? Resolved, and case-insensitive on Windows. */
export function sameFolder(a: string, b: string, platform: NodeJS.Platform): boolean {
  const p = pathOf(platform)
  const fold = (s: string): string => {
    const r = p.resolve(s).replace(/[\\/]+$/, '')
    return platform === 'win32' ? r.toLowerCase() : r
  }
  return fold(a) === fold(b)
}

/**
 * Is this the same folder ON DISK, whatever it is called? sameFolder compares text; this also follows junctions, symlinks,
 * subst drives, 8.3 short names, the extended-length prefix and the UNC admin-share form by comparing the real path and the device and inode.
 * Only for the machine's own platform (a test that builds a config for another platform has no such folders). When the
 * candidate cannot be inspected for any reason other than "it does not exist", it counts as the same: refuse when unclear.
 */
export function sameFolderOnDisk(candidate: string, real: string, platform: NodeJS.Platform): boolean {
  if (sameFolder(candidate, real, platform)) return true
  if (platform !== process.platform) return false
  let realStat
  try {
    realStat = statSync(real, { bigint: true })
  } catch {
    return false // the real folder does not exist here: nothing to protect
  }
  try {
    const c = statSync(candidate, { bigint: true })
    if (c.dev === realStat.dev && c.ino !== 0n && c.ino === realStat.ino) return true
    const a = realpathSync.native(candidate)
    const b = realpathSync.native(real)
    return sameFolder(a, b, platform)
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}

/** Where one launch keeps its data. `real` means the owner's own Atlas data (the desktop app's folder). */
export type AtlasDataChoice = { ok: true; dataDir: string; inboxDir: string; real: boolean } | { ok: false; reason: string }

/**
 * Which data folder a launch uses:
 *   - ATLAS_DATA_DIR set: that folder. It counts as the real data when it IS the desktop app's folder; a daemon that is not
 *     the default install (a test, a worktree: its own DATA_DIR) may never open the real folder, even when asked to.
 *   - not set: the desktop app's folder, but only for the default install. Any other daemon (a test, a worktree) gets a
 *     throwaway folder inside its own DATA_DIR (atlas-data), so it can never open the owner's real atlas.db.
 * A throwaway folder keeps its inbox inside itself; the real one uses the desktop app's inbox.
 */
export function chooseAtlasData(cfg: MoneyConfig, ctx: { platform: NodeJS.Platform; daemonIsDefault: boolean; daemonDataDir: string }): AtlasDataChoice {
  const p = pathOf(ctx.platform)
  if (cfg.atlasDataDirProblem) return { ok: false, reason: cfg.atlasDataDirProblem }
  const isReal = (dir: string): boolean => cfg.realAtlasDataDir !== undefined && sameFolderOnDisk(dir, cfg.realAtlasDataDir, ctx.platform)
  if (cfg.atlasDataDir) {
    if (isReal(cfg.atlasDataDir)) {
      if (!ctx.daemonIsDefault) return { ok: false, reason: 'A test or worktree daemon never opens your real Atlas data. Set a throwaway ATLAS_DATA_DIR.' }
      return { ok: true, dataDir: cfg.atlasDataDir, inboxDir: cfg.realInboxDir ?? p.join(cfg.atlasDataDir, 'inbox'), real: true }
    }
    return { ok: true, dataDir: cfg.atlasDataDir, inboxDir: p.join(cfg.atlasDataDir, 'inbox'), real: false }
  }
  if (!ctx.daemonIsDefault) {
    const dataDir = p.join(p.resolve(ctx.daemonDataDir), 'atlas-data')
    if (isReal(dataDir)) return { ok: false, reason: 'A test or worktree daemon never opens your real Atlas data. Set a throwaway ATLAS_DATA_DIR.' }
    return { ok: true, dataDir, inboxDir: p.join(dataDir, 'inbox'), real: false }
  }
  if (!cfg.realAtlasDataDir) return { ok: false, reason: 'The Atlas data folder (%APPDATA%\\Atlas) is not known here.' }
  return { ok: true, dataDir: cfg.realAtlasDataDir, inboxDir: cfg.realInboxDir ?? p.join(cfg.realAtlasDataDir, 'inbox'), real: true }
}

/** The parts of the file system the install checks read (tests use real temporary folders; nothing else is needed). */
export interface InstallFs {
  exists(path: string): boolean
  isFile(path: string): boolean
  isDirectory(path: string): boolean
  list(dir: string): string[]
  read(path: string): Buffer
}

export const nodeInstallFs: InstallFs = {
  exists: (p) => existsSync(p),
  isFile: (p) => {
    try {
      return statSync(p).isFile()
    } catch {
      return false
    }
  },
  isDirectory: (p) => {
    try {
      return statSync(p).isDirectory()
    } catch {
      return false
    }
  },
  list: (d) => readdirSync(d),
  read: (p) => readFileSync(p),
}

export type AtlasInstall = { ok: true; python: string; backendDir: string; frontendDir: string } | { ok: false; reason: string }

/** The Atlas venv interpreter for the platform. */
export function atlasPython(home: string, platform: NodeJS.Platform): string {
  const p = pathOf(platform)
  return platform === 'win32' ? p.join(home, '.venv', 'Scripts', 'python.exe') : p.join(home, '.venv', 'bin', 'python')
}

/** ATLAS_HOME looks like an Atlas install: backend\atlas\app.py, backend\main.py and the venv interpreter exist. */
export function checkAtlasInstall(cfg: MoneyConfig, platform: NodeJS.Platform, fs: InstallFs = nodeInstallFs): AtlasInstall {
  if (cfg.atlasHomeProblem) return { ok: false, reason: cfg.atlasHomeProblem }
  const home = cfg.atlasHome
  if (!home) return { ok: false, reason: 'ATLAS_HOME is not set (your Atlas folder; set it in the environment and restart).' }
  const p = pathOf(platform)
  const backendDir = p.join(home, 'backend')
  const python = atlasPython(home, platform)
  if (!fs.isFile(p.join(backendDir, 'atlas', 'app.py')) || !fs.isFile(p.join(backendDir, 'main.py'))) return { ok: false, reason: 'ATLAS_HOME does not look like an Atlas folder (backend\\atlas\\app.py is missing).' }
  if (!fs.isFile(python)) return { ok: false, reason: "ATLAS_HOME has no Atlas Python environment (.venv). Set it up in Atlas's folder first." }
  return { ok: true, python, backendDir, frontendDir: p.join(home, 'frontend') }
}

/** Every *.py under `dir` (relative, forward slashes, sorted), skipping __pycache__. Bounded so a huge tree cannot stall start. */
function pythonFiles(fs: InstallFs, p: typeof nodePath.win32, dir: string): string[] {
  const out: string[] = []
  const walk = (rel: string, depth: number): void => {
    if (depth > 8 || out.length > 2000) return
    let names: string[]
    try {
      names = fs.list(rel ? p.join(dir, rel) : dir)
    } catch {
      return
    }
    for (const n of names.sort()) {
      if (n === '__pycache__') continue
      const r = rel ? `${rel}/${n}` : n
      const full = p.join(dir, ...r.split('/'))
      if (fs.isDirectory(full)) walk(r, depth + 1)
      else if (n.endsWith('.py')) out.push(r)
    }
  }
  walk('', 0)
  return out
}

/** A hash of the Atlas backend code in `dir`: file names and contents (line endings normalised). */
export function atlasCodeHash(dir: string, platform: NodeJS.Platform, fs: InstallFs = nodeInstallFs): string {
  const p = pathOf(platform)
  const h = createHash('sha256')
  for (const rel of pythonFiles(fs, p, dir)) {
    h.update(`${rel}\n`)
    h.update(fs.read(p.join(dir, ...rel.split('/'))).toString('latin1').replace(/\r\n/g, '\n'))
    h.update('\n\0')
  }
  return h.digest('hex')
}

/**
 * The sidecar runs Atlas from its source folder (backend\atlas) while Atlas.exe runs the copy bundled in
 * dist\Atlas\_internal\backend\atlas. Both migrate the same atlas.db, so when they differ (the source was edited or pulled
 * without a rebuild, or the reverse) the sidecar refuses: "rebuild Atlas". No built copy at all: nothing to differ from.
 */
export function checkAtlasBuildMatches(home: string, platform: NodeJS.Platform, fs: InstallFs = nodeInstallFs): { ok: true } | { ok: false; reason: string } {
  const p = pathOf(platform)
  const built = p.join(home, 'dist', 'Atlas', '_internal', 'backend', 'atlas')
  if (!fs.isDirectory(built)) return { ok: true }
  const source = p.join(home, 'backend', 'atlas')
  if (atlasCodeHash(source, platform, fs) !== atlasCodeHash(built, platform, fs)) return { ok: false, reason: 'Atlas source and Atlas.exe differ: rebuild Atlas (or update its source) before Mira runs it.' }
  return { ok: true }
}
