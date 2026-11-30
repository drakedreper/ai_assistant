import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import * as nodePath from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { areaOf, checkVaultPath, findCaseCollision, layerOf, resolveInVault, VaultPathError, type VaultPathErrorCode } from '../src/brain/paths'
import { removeDir, tempDir } from './fixtures/brain-eval/vault'

const code = (raw: unknown): VaultPathErrorCode | 'ok' => {
  try {
    checkVaultPath(raw)
    return 'ok'
  } catch (err) {
    expect(err).toBeInstanceOf(VaultPathError)
    return (err as VaultPathError).code
  }
}

const cp = (...codes: number[]): string => String.fromCharCode(...codes)

describe('checkVaultPath: the syntax jail', () => {
  it('accepts plain vault paths and returns them unchanged', () => {
    for (const p of ['30-knowledge/sqlite-wal.md', '20-journal/2026/2026-11-30.md', '40-projects/atlas/README.md', 'a b/c d.md', '50-inbox/idea (2).md']) {
      expect(checkVaultPath(p)).toBe(p)
    }
  })

  it.each([
    ['../outside.md', 'traversal'],
    ['30-knowledge/../../x.md', 'traversal'],
    ['30-knowledge/./x.md', 'traversal'],
    ['30-knowledge//x.md', 'traversal'],
    ['30-knowledge/x.md/..', 'traversal'],
    ['%2e%2e/x.md', 'encoded'],
    ['%2E%2E%2Fx.md', 'encoded'],
    ['30-knowledge/%2fetc.md', 'encoded'],
    ['/etc/passwd.md', 'absolute'],
    ['C:/Windows/x.md', 'stream'],
    ['C:\\Windows\\x.md', 'absolute'],
    ['\\\\server\\share\\x.md', 'absolute'],
    ['//server/share/x.md', 'absolute'],
    ['30-knowledge\\..\\x.md', 'absolute'],
    ['a:b.md', 'stream'],
    ['30-knowledge/note.md:secret', 'stream'],
    ['CON.md', 'device'],
    ['30-knowledge/nul.md', 'device'],
    ['30-knowledge/com1.md', 'device'],
    ['30-knowledge/LPT9.md', 'device'],
    ['30-knowledge/aux.backup.md', 'device'],
    ['prn/x.md', 'device'],
    ['30-knowledge/note.md.', 'trailing'],
    ['30-knowledge/note .md', 'ok'],
    ['30-knowledge /x.md', 'trailing'],
    ['30-knowledge/folder./x.md', 'trailing'],
    [' 30-knowledge/x.md', 'trailing'],
    ['.git/config.md', 'hidden'],
    ['.brain/index.md', 'hidden'],
    ['30-knowledge/.hidden.md', 'hidden'],
    ['30-knowledge/note.txt', 'not_markdown'],
    ['30-knowledge/note.MD', 'not_markdown'],
    ['30-knowledge/note', 'not_markdown'],
    ['30-knowledge/<x>.md', 'invalid'],
    ['30-knowledge/x?.md', 'invalid'],
    ['30-knowledge/x*.md', 'invalid'],
    ['30-knowledge/x|y.md', 'invalid'],
    ['', 'invalid'],
  ] as const)('%s -> %s', (p, want) => {
    expect(code(p)).toBe(want)
  })

  it('refuses non-strings, control characters, bidi controls and over-long paths', () => {
    expect(code(undefined)).toBe('invalid')
    expect(code(42)).toBe('invalid')
    expect(code(['a.md'])).toBe('invalid')
    expect(code('30-knowledge/a' + cp(0) + '.md')).toBe('invalid')
    expect(code('30-knowledge/a' + cp(10) + '.md')).toBe('invalid')
    expect(code('30-knowledge/a' + cp(0x7f) + '.md')).toBe('invalid')
    expect(code('30-knowledge/a' + cp(0x85) + '.md')).toBe('invalid')
    expect(code('30-knowledge/a' + cp(0x202e) + 'dm.exe.md')).toBe('invalid')
    expect(code('30-knowledge/a' + cp(0x2028) + '.md')).toBe('invalid')
    expect(code('30-knowledge/' + 'a'.repeat(300) + '.md')).toBe('too_long')
    expect(code('a/'.repeat(200) + 'x.md')).toBe('too_long')
    expect(code('30-knowledge/com' + cp(0xb9) + '.md')).toBe('device')
  })

  it('normalises NFD names to NFC (one note, one path)', () => {
    const nfd = '30-knowledge/caf' + 'e' + cp(0x301) + '.md'
    const nfc = '30-knowledge/caf' + cp(0xe9) + '.md'
    expect(checkVaultPath(nfd)).toBe(nfc)
  })

  it('finds case-insensitive collisions', () => {
    expect(findCaseCollision('30-knowledge/WAL.md', ['30-knowledge/wal.md', 'x.md'])).toBe('30-knowledge/wal.md')
    expect(findCaseCollision('30-knowledge/wal.md', ['30-knowledge/wal.md'])).toBeUndefined()
  })

  it('maps paths to layers and areas', () => {
    expect(layerOf('00-core/persona.md')).toBe('core')
    expect(layerOf('20-journal/2026/x.md')).toBe('episodic')
    expect(layerOf('loose.md')).toBe('inbox')
    expect(areaOf('50-inbox/_quarantine/m.md')).toEqual({ kind: 'quarantine' })
    expect(areaOf('50-inbox/_Quarantine/m.md')).toEqual({ kind: 'quarantine' })
    expect(areaOf('_system/proposals/p.md')).toEqual({ kind: 'proposals' })
    expect(areaOf('_system/index.md')).toEqual({ kind: 'system' })
    expect(areaOf('raw/src.md')).toEqual({ kind: 'raw' })
    expect(areaOf('secondbrain/t.md')).toEqual({ kind: 'secondbrain' })
    expect(areaOf('00-core.md')).toEqual({ kind: 'other' })
  })
})

describe('resolveInVault: the filesystem jail', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length) removeDir(dirs.pop()!)
  })
  const mk = (): string => {
    const d = tempDir()
    dirs.push(d)
    return d
  }

  it('resolves inside the vault, missing folders included', async () => {
    const root = mk()
    expect(await resolveInVault(root, '30-knowledge/new/x.md')).toBe(nodePath.join(root, '30-knowledge', 'new', 'x.md'))
  })

  it('refuses a junction or directory symlink that points outside', async () => {
    const root = mk()
    const outside = mk()
    writeFileSync(nodePath.join(outside, 'secret.md'), 'secret')
    symlinkSync(outside, nodePath.join(root, '30-knowledge'), 'junction')
    await expect(resolveInVault(root, '30-knowledge/secret.md')).rejects.toMatchObject({ code: 'symlink' })
    await expect(resolveInVault(root, '30-knowledge/new.md')).rejects.toMatchObject({ code: 'symlink' })
  })

  it('refuses a junction even when it points inside the vault (no aliasing of protected layers)', async () => {
    const root = mk()
    mkdirSync(nodePath.join(root, '00-core'))
    symlinkSync(nodePath.join(root, '00-core'), nodePath.join(root, '30-knowledge'), 'junction')
    await expect(resolveInVault(root, '30-knowledge/persona.md')).rejects.toMatchObject({ code: 'symlink' })
  })

  it('refuses a file symlink (when this OS lets the test create one)', async (ctx) => {
    const root = mk()
    const outside = mk()
    writeFileSync(nodePath.join(outside, 'secret.md'), 'secret')
    mkdirSync(nodePath.join(root, '30-knowledge'))
    try {
      symlinkSync(nodePath.join(outside, 'secret.md'), nodePath.join(root, '30-knowledge', 'link.md'), 'file')
    } catch {
      ctx.skip() // Windows without Developer Mode cannot create file symlinks; junctions are covered above
    }
    await expect(resolveInVault(root, '30-knowledge/link.md')).rejects.toMatchObject({ code: 'symlink' })
  })

  it('the realpath check catches an escape the lstat walk cannot see (a root that is itself a link)', async () => {
    // Callers must pass the root's realpath; if one does not, the deepest existing folder still has to resolve inside it.
    const base = mk()
    const target = mk()
    mkdirSync(nodePath.join(target, '30-knowledge'))
    const linkedRoot = nodePath.join(base, 'vault-link')
    symlinkSync(target, linkedRoot, 'junction')
    await expect(resolveInVault(linkedRoot, '30-knowledge/x.md')).rejects.toMatchObject({ code: 'outside' })
  })

  it('runs the syntax jail first', async () => {
    const root = mk()
    await expect(resolveInVault(root, '../x.md')).rejects.toMatchObject({ code: 'traversal' })
  })
})
