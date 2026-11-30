import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanupOrphans, pidfilePath, readPidRecord, writePidRecord } from '../src/money/orphans'

/** The sidecar pid record and the startup cleanup (plan phase 3): only a live atlas_sidecar.py process is ever killed. */

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'mira-p3d-orph-'))
  dirs.push(d)
  return d
}

describe('pid record', () => {
  it('holds pids, port and time only; junk pids are dropped; a broken file reads as none', () => {
    const d = tmp()
    writePidRecord(d, process.platform, { pids: [1234, 0, -5, 1.5, 5678], port: 50123, startedAt: '2026-11-30T10:00:00.000Z' })
    expect(readPidRecord(d, process.platform)).toEqual({ pids: [1234, 5678], port: 50123, startedAt: '2026-11-30T10:00:00.000Z' })
    writeFileSync(pidfilePath(d, process.platform), '{nope')
    expect(readPidRecord(d, process.platform)).toBeUndefined()
  })
})

describe('cleanupOrphans', () => {
  it('kills a live pid whose command line names atlas_sidecar.py, skips a dead one and a recycled pid, then removes the record', async () => {
    const d = tmp()
    writePidRecord(d, process.platform, { pids: [111, 222, 333], port: 1, startedAt: 'x' })
    const killed: number[] = []
    const out = await cleanupOrphans({
      dataDir: d,
      platform: process.platform,
      isAlive: (pid) => pid !== 222,
      commandLine: async (pid) => (pid === 111 ? 'C:\\Atlas\\.venv\\Scripts\\python.exe -I D:\\m\\apps\\daemon\\src\\money\\atlas_sidecar.py' : 'C:\\Program Files\\Some\\other.exe'),
      killTree: async (pid) => void killed.push(pid),
    })
    expect(out).toEqual([111])
    expect(killed).toEqual([111])
    expect(existsSync(pidfilePath(d, process.platform))).toBe(false)
  })

  it('an unreadable command line is never killed', async () => {
    const d = tmp()
    writePidRecord(d, process.platform, { pids: [444], port: 1, startedAt: 'x' })
    const killed: number[] = []
    await cleanupOrphans({ dataDir: d, platform: process.platform, isAlive: () => true, commandLine: async () => undefined, killTree: async (p) => void killed.push(p) })
    expect(killed).toEqual([])
  })

  it('no record: nothing is asked', async () => {
    let asked = 0
    expect(await cleanupOrphans({ dataDir: tmp(), platform: process.platform, isAlive: () => (asked++, true), killTree: async () => undefined })).toEqual([])
    expect(asked).toBe(0)
  })
})
