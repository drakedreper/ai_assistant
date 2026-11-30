import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { atlasCodeHash, checkAtlasBuildMatches, checkAtlasInstall, chooseAtlasData, parseMoneyConfig, sameFolder, sameFolderOnDisk } from '../src/money/config'
import { makeAtlasHome } from './money.fakes'

/** Money config (plan phase 3): pure environment parsing, the data-folder choice, the install and rebuild checks. */

const homes: Array<{ cleanup: () => void }> = []
afterEach(() => {
  for (const h of homes.splice(0)) h.cleanup()
})

describe('parseMoneyConfig', () => {
  it('reads ATLAS_DATA_DIR (absolute only) and the desktop app folders from APPDATA and USERPROFILE, never echoing a bad value', () => {
    const c = parseMoneyConfig({ ATLAS_DATA_DIR: 'D:\\tmp\\atlas-x\\', APPDATA: 'C:\\Users\\o\\AppData\\Roaming', USERPROFILE: 'C:\\Users\\o' }, 'win32')
    expect(c.atlasDataDir).toBe('D:\\tmp\\atlas-x')
    expect(c.realAtlasDataDir).toBe('C:\\Users\\o\\AppData\\Roaming\\Atlas')
    expect(c.realInboxDir).toBe('C:\\Users\\o\\Atlas\\Inbox')
    const bad = parseMoneyConfig({ ATLAS_DATA_DIR: 'relative-secret' }, 'win32')
    expect(bad.atlasDataDir).toBeUndefined()
    expect(bad.atlasDataDirProblem).toMatch(/absolute/)
    expect(JSON.stringify(bad)).not.toContain('relative-secret')
    // Not Windows: no desktop app folders are guessed.
    expect(parseMoneyConfig({ APPDATA: '/x', USERPROFILE: '/y' }, 'linux').realAtlasDataDir).toBeUndefined()
  })

  it('container mode is off whatever MIRA_ATLAS says', () => {
    expect(parseMoneyConfig({ MIRA_ATLAS: 'on', MIRA_CONTAINER: '1', ATLAS_HOME: '/opt/a' }, 'linux').defaultOn).toBe(false)
  })
})

describe('chooseAtlasData: a test or worktree daemon never opens the real Atlas data', () => {
  const real = parseMoneyConfig({ APPDATA: 'C:\\Users\\o\\AppData\\Roaming', USERPROFILE: 'C:\\Users\\o' }, 'win32')

  it('the default install with no ATLAS_DATA_DIR uses the desktop folder and inbox, as the real data (lock taken)', () => {
    expect(chooseAtlasData(real, { platform: 'win32', daemonIsDefault: true, daemonDataDir: 'D:\\x' })).toEqual({ ok: true, dataDir: 'C:\\Users\\o\\AppData\\Roaming\\Atlas', inboxDir: 'C:\\Users\\o\\Atlas\\Inbox', real: true })
  })

  it('a non-default daemon without ATLAS_DATA_DIR gets a throwaway folder inside its own DATA_DIR, never the real one', () => {
    expect(chooseAtlasData(real, { platform: 'win32', daemonIsDefault: false, daemonDataDir: 'D:\\wt\\data' })).toEqual({ ok: true, dataDir: 'D:\\wt\\data\\atlas-data', inboxDir: 'D:\\wt\\data\\atlas-data\\inbox', real: false })
    // a DATA_DIR whose atlas-data would be the real folder is refused
    expect(chooseAtlasData({ ...real, realAtlasDataDir: 'D:\\wt\\data\\atlas-data' }, { platform: 'win32', daemonIsDefault: false, daemonDataDir: 'D:\\wt\\data' }).ok).toBe(false)
  })

  it('a non-default daemon pointed at the real folder (any case, trailing slash) is refused', () => {
    const c = { ...real, atlasDataDir: 'c:\\users\\O\\appdata\\roaming\\atlas\\' }
    const r = chooseAtlasData(c, { platform: 'win32', daemonIsDefault: false, daemonDataDir: 'D:\\x' })
    expect(r).toMatchObject({ ok: false })
    expect(chooseAtlasData(c, { platform: 'win32', daemonIsDefault: true, daemonDataDir: 'D:\\x' })).toMatchObject({ ok: true, real: true })
  })

  it('a throwaway folder is not real: its inbox lives inside it', () => {
    expect(chooseAtlasData({ ...real, atlasDataDir: 'D:\\scratch\\atlas' }, { platform: 'win32', daemonIsDefault: false, daemonDataDir: 'D:\\x' })).toEqual({ ok: true, dataDir: 'D:\\scratch\\atlas', inboxDir: 'D:\\scratch\\atlas\\inbox', real: false })
  })

  it('sameFolder folds case on Windows only', () => {
    expect(sameFolder('C:\\A\\b', 'c:\\a\\B\\', 'win32')).toBe(true)
    expect(sameFolder('/a/b', '/a/B', 'linux')).toBe(false)
  })
})

describe('checkAtlasInstall', () => {
  it('ok for a folder with backend\\atlas\\app.py, backend\\main.py and the venv python', () => {
    const h = makeAtlasHome()
    homes.push(h)
    const r = checkAtlasInstall({ defaultOn: true, containerRefused: false, atlasHome: h.home }, process.platform)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.python).toBe(join(h.home, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin', process.platform === 'win32' ? 'python.exe' : 'python'))
      expect(r.backendDir).toBe(join(h.home, 'backend'))
    }
  })

  it('refuses an unset, relative, or wrong folder, never echoing the path', () => {
    expect(checkAtlasInstall({ defaultOn: true, containerRefused: false }, 'win32')).toMatchObject({ ok: false, reason: expect.stringMatching(/not set/) })
    expect(checkAtlasInstall({ defaultOn: true, containerRefused: false, atlasHomeProblem: 'ATLAS_HOME must be an absolute folder path' }, 'win32')).toMatchObject({ ok: false })
    const h = makeAtlasHome()
    homes.push(h)
    const r = checkAtlasInstall({ defaultOn: true, containerRefused: false, atlasHome: join(h.home, 'backend') }, process.platform)
    expect(r.ok).toBe(false)
    expect(JSON.stringify(r)).not.toContain(h.root)
  })
})

describe('checkAtlasBuildMatches: refuse when Atlas source and Atlas.exe differ', () => {
  it('same code (CRLF vs LF is the same) passes; a different migration list refuses; no dist passes', () => {
    const same = makeAtlasHome({ dist: 'same' })
    const diff = makeAtlasHome({ dist: 'different' })
    const none = makeAtlasHome({ dist: 'none' })
    homes.push(same, diff, none)
    expect(checkAtlasBuildMatches(same.home, process.platform)).toEqual({ ok: true })
    expect(checkAtlasBuildMatches(diff.home, process.platform)).toMatchObject({ ok: false, reason: expect.stringMatching(/rebuild Atlas/) })
    expect(checkAtlasBuildMatches(none.home, process.platform)).toEqual({ ok: true })
  })

  it('a new source file the build lacks is a difference too', () => {
    const h = makeAtlasHome({ dist: 'same' })
    homes.push(h)
    writeFileSync(join(h.home, 'backend', 'atlas', 'new_migration.py'), 'x = 1\n')
    expect(checkAtlasBuildMatches(h.home, process.platform).ok).toBe(false)
    expect(atlasCodeHash(join(h.home, 'backend', 'atlas'), process.platform)).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('chooseAtlasData: the real folder is recognised by identity, not by spelling', () => {
  const ctx = { platform: process.platform, daemonIsDefault: false, daemonDataDir: join(tmpdir(), 'mira-w3-daemon') }
  const mk = () => {
    const root = mkdtempSync(join(tmpdir(), 'mira-w3-real-'))
    const real = join(root, 'Atlas')
    mkdirSync(real)
    homes.push({ cleanup: () => rmSync(root, { recursive: true, force: true }) })
    return { root, real }
  }
  const refused = (real: string, alias: string) => chooseAtlasData({ defaultOn: true, containerRefused: false, realAtlasDataDir: real, atlasDataDir: alias }, ctx)

  it('a junction or symlink to the real folder is refused for a test or worktree daemon', () => {
    const { root, real } = mk()
    const link = join(root, 'link')
    symlinkSync(real, link, 'junction')
    expect(refused(real, link)).toMatchObject({ ok: false })
    expect(refused(real, join(link, '..', 'Atlas')).ok).toBe(false)
  })

  it('a different folder is still allowed, and a missing one too', () => {
    const { root, real } = mk()
    const other = join(root, 'other')
    mkdirSync(other)
    expect(refused(real, other)).toMatchObject({ ok: true, real: false })
    expect(refused(real, join(root, 'nope'))).toMatchObject({ ok: true, real: false })
  })

  it.skipIf(process.platform !== 'win32')('the extended-length prefix and the UNC admin-share spelling are refused', () => {
    const { real } = mk()
    const bs = String.fromCharCode(92)
    expect(refused(real, bs + bs + '?' + bs + real).ok).toBe(false)
    const unc = bs + bs + 'localhost' + bs + real[0] + '$' + real.slice(2)
    expect(refused(real, unc).ok).toBe(false)
  })

  it('sameFolderOnDisk follows a link, and is false for different folders', () => {
    const { root, real } = mk()
    const link = join(root, 'l2')
    symlinkSync(real, link, 'junction')
    expect(sameFolderOnDisk(link, real, process.platform)).toBe(true)
    expect(sameFolderOnDisk(root, real, process.platform)).toBe(false)
  })
})
