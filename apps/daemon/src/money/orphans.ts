import { execFile } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as nodePath from 'node:path'

/**
 * The Atlas sidecar's pid record (plan phase 3). DATA_DIR/atlas-sidecar.json holds {pids, port, startedAt} and nothing secret.
 * At daemon start, a recorded pid that is still running AND whose command line contains atlas_sidecar.py is tree-killed:
 * a daemon that crashed (or whose console was closed) must not leave Atlas's lock, port and database held. A recycled pid
 * (some other program now) is never touched: the command line is checked first.
 *
 * `pids` is the launcher (the venv python.exe, a redirector on Windows) and the real interpreter it started, which the
 * launcher reports on its first stdout line.
 */
export const PIDFILE_NAME = 'atlas-sidecar.json'
export const SIDECAR_MARKER = 'atlas_sidecar.py'

export interface PidRecord {
  pids: number[]
  port: number
  startedAt: string
}

export interface OrphanDeps {
  /** The daemon's DATA_DIR. */
  dataDir: string
  platform: NodeJS.Platform
  /** Is this pid running? Default: process.kill(pid, 0). */
  isAlive?: (pid: number) => boolean
  /** The pid's command line, or undefined when it cannot be read. Default: Win32_Process (Windows) or /proc (Linux). */
  commandLine?: (pid: number) => Promise<string | undefined>
  /** Kill the pid's whole tree. */
  killTree: (pid: number) => Promise<void>
}

const validPid = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 1

export function pidfilePath(dataDir: string, platform: NodeJS.Platform): string {
  return (platform === 'win32' ? nodePath.win32 : nodePath.posix).join(dataDir, PIDFILE_NAME)
}

export function writePidRecord(dataDir: string, platform: NodeJS.Platform, rec: PidRecord): void {
  const clean: PidRecord = { pids: rec.pids.filter(validPid), port: rec.port, startedAt: rec.startedAt }
  writeFileSync(pidfilePath(dataDir, platform), JSON.stringify(clean), { encoding: 'utf8', mode: 0o600 })
}

export function readPidRecord(dataDir: string, platform: NodeJS.Platform): PidRecord | undefined {
  try {
    const raw = JSON.parse(readFileSync(pidfilePath(dataDir, platform), 'utf8')) as Partial<PidRecord>
    const pids = Array.isArray(raw.pids) ? raw.pids.filter(validPid) : []
    if (pids.length === 0) return undefined
    return { pids, port: typeof raw.port === 'number' ? raw.port : 0, startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : '' }
  } catch {
    return undefined
  }
}

export function removePidRecord(dataDir: string, platform: NodeJS.Platform): void {
  try {
    rmSync(pidfilePath(dataDir, platform), { force: true })
  } catch {
    /* nothing to remove */
  }
}

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** The command line of a pid: Win32_Process through PowerShell (an argument array, a validated integer), or /proc on Linux. */
export function defaultCommandLine(platform: NodeJS.Platform): (pid: number) => Promise<string | undefined> {
  return (pid) =>
    new Promise((resolve) => {
      if (!validPid(pid)) return resolve(undefined)
      if (platform === 'win32') {
        const root = process.env.SystemRoot ?? 'C:\\Windows'
        const ps = nodePath.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        execFile(ps, ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`], { windowsHide: true, timeout: 10_000 }, (err, stdout) => resolve(err ? undefined : String(stdout).trim() || undefined))
        return
      }
      try {
        resolve(readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim() || undefined)
      } catch {
        resolve(undefined)
      }
    })
}

/**
 * Kill what an earlier daemon left running, then forget the record. Returns the pids that were killed. Only pids whose
 * command line names atlas_sidecar.py are touched.
 */
export async function cleanupOrphans(deps: OrphanDeps): Promise<number[]> {
  const rec = readPidRecord(deps.dataDir, deps.platform)
  if (!rec) {
    removePidRecord(deps.dataDir, deps.platform)
    return []
  }
  const isAlive = deps.isAlive ?? defaultIsAlive
  const commandLine = deps.commandLine ?? defaultCommandLine(deps.platform)
  const killed: number[] = []
  for (const pid of rec.pids) {
    if (pid === process.pid || !isAlive(pid)) continue
    const cmd = await commandLine(pid)
    if (!cmd || !cmd.includes(SIDECAR_MARKER)) continue
    await deps.killTree(pid)
    killed.push(pid)
  }
  removePidRecord(deps.dataDir, deps.platform)
  return killed
}
