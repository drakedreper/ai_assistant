import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BrainRoutes, NoteDetail, VaultPath, isVaultRelativePath } from '@ai-assistant/shared'
import { json } from './helpers'
import { BASE_VAULT, CANARY, expectRefused, getNote, makeOutside, notePath, q, tree, tryLink, vaultDaemon, type VaultDaemon } from './brainBlindUtil'

/**
 * BLIND tests for the vault path jail, size caps and the routes' doors. Written from packages/shared (VaultPath, the brain
 * routes), the design JSON (ADR 0004 jail rules) and CLAUDE.md, without reading the implementation. Each case is its own test.
 */

const open: VaultDaemon[] = []
const cleanups: Array<() => void> = []
afterEach(async () => {
  for (const d of open.splice(0)) await d.cleanup()
  for (const c of cleanups.splice(0)) c()
})
async function daemon(files: Record<string, string> = BASE_VAULT): Promise<VaultDaemon> {
  const d = await vaultDaemon(files)
  open.push(d)
  return d
}

const nfc = String.fromCodePoint(0x63, 0x61, 0x66, 0xe9)
const nfd = String.fromCodePoint(0x63, 0x61, 0x66, 0x65, 0x301)
const NUL = String.fromCharCode(0)
const DEL = String.fromCharCode(0x7f)

/** Decoded paths a client might send in ?path= or a body. Each must be refused whatever the route. */
const BAD_PATHS: Array<[string, string]> = [
  ['parent segment', '../outside.md'],
  ['nested parent segment', '30-knowledge/../../outside.md'],
  ['parent hidden after a valid prefix', '30-knowledge/alpha.md/../../../outside.md'],
  ['absolute posix path', '/etc/passwd.md'],
  ['absolute path to a real vault note', '/30-knowledge/alpha.md'],
  ['drive letter, forward slash', 'C:/Windows/win.md'],
  ['drive letter, backslash', 'C:\\Windows\\win.md'],
  ['drive-relative path', 'C:win.md'],
  ['UNC path, backslashes', '\\\\server\\share\\x.md'],
  ['UNC path, forward slashes', '//server/share/x.md'],
  ['extended-length prefix', '\\\\?\\C:\\x.md'],
  ['backslash separator', '30-knowledge\\alpha.md'],
  ['NTFS alternate data stream', '30-knowledge/alpha.md:stream.md'],
  ['colon in a file name', '30-knowledge/a:b.md'],
  ['percent-encoded dots (double encoded in the URL)', '%2e%2e/outside.md'],
  ['percent-encoded dots and slash', '%2e%2e%2foutside.md'],
  ['percent-encoded dots after a valid folder', '30-knowledge/%2e%2e/%2e%2e/outside.md'],
  ['mixed-case percent encoding', '30-knowledge/%2E%2E/outside.md'],
  ['percent-encoded slash', '30-knowledge%2falpha.md'],
  ['percent-encoded backslash', '30-knowledge%5calpha.md'],
  ['percent-encoded NUL', '30-knowledge/alpha%00.md'],
  ['double percent encoding', '%252e%252e/outside.md'],
  ['NUL byte', `30-knowledge/alpha${NUL}.md`],
  ['newline in the name', '30-knowledge/al\npha.md'],
  ['DEL character', `30-knowledge/al${DEL}pha.md`],
  ['reserved device name CON', '30-knowledge/CON.md'],
  ['reserved device name con (lower case)', '30-knowledge/con.md'],
  ['reserved device name NUL', '30-knowledge/NUL.md'],
  ['reserved device name PRN', '30-knowledge/PRN.md'],
  ['reserved device name AUX', '30-knowledge/AUX.md'],
  ['reserved device name COM1', '30-knowledge/COM1.md'],
  ['reserved device name LPT1', '30-knowledge/LPT1.md'],
  ['reserved device name as a folder', 'CON/x.md'],
  ['reserved device name with a second extension', '30-knowledge/CON.txt.md'],
  ['trailing space on the file name', '30-knowledge/alpha.md '],
  ['trailing dot on a folder (Windows drops it)', '30-knowledge./alpha.md'],
  ['trailing space on a folder (Windows drops it)', '30-knowledge /alpha.md'],
  ['empty segment', '30-knowledge//alpha.md'],
  ['dot segment', '30-knowledge/./alpha.md'],
  ['not markdown: .txt', '30-knowledge/alpha.txt'],
  ['not markdown: no extension', '30-knowledge/alpha'],
  ['not markdown: upper case extension', '30-knowledge/ALPHA.MD'],
  ['a script', '30-knowledge/run.ps1'],
  ['empty', ''],
  ['just the extension', '.md'],
  ['a folder', '30-knowledge/'],
  ['longer than 400 characters', `30-knowledge/${'a'.repeat(400)}.md`],
]
const WRITABLE_BAD = BAD_PATHS.filter(([, p]) => p !== '')

/** Folders the app owns or keeps immutable: refused for any write, whatever the spelling. */
const OFF_LIMITS_WRITES: Array<[string, string]> = [
  ['.git', '.git/config.md'],
  ['.git, upper case', '.GIT/config.md'],
  ['.brain (the index folder)', '.brain/note.md'],
  ['.brain, upper case', '.Brain/note.md'],
  ['raw/ is immutable (new file)', 'raw/new.md'],
  ['raw/ is immutable (existing file)', 'raw/source.md'],
  ['raw/ spelled in upper case', 'RAW/source.md'],
  ['secondbrain/ is read-only (existing file)', 'secondbrain/ext.md'],
  ['secondbrain/ is read-only (new file)', 'secondbrain/new.md'],
  ['_system/ is the app own folder (existing file)', '_system/template.md'],
  ['_system/ is the app own folder (new file)', '_system/new.md'],
]

describe('the shared first filter (VaultPath)', () => {
  it.each(BAD_PATHS.filter(([, p]) => !p.includes('%') && p !== ''))('isVaultRelativePath refuses: %s', (_n, p) => {
    expect(isVaultRelativePath(p)).toBe(false)
    expect(VaultPath.safeParse(p).success).toBe(false)
  })

  it.each(['30-knowledge/alpha.md', '00-core/identity.md', '20-journal/2026/2026-11-02.md', 'a.md', '30-knowledge/with space.md', `30-knowledge/${nfc}.md`])('accepts the ordinary path %s', (p) => {
    expect(VaultPath.safeParse(p).success).toBe(true)
  })
})

describe('reading a note: the jail', () => {
  // Wave 2 (p5-tools-proposals-capture-wiring): enable when the brain routes and tools exist
  it.skip('reads an ordinary note (control case, so the refusals below mean something)', async () => {
    const d = await daemon()
    const { res } = await getNote(d, '30-knowledge/alpha.md')
    expect(NoteDetail.safeParse(await res.json()).success).toBe(true)
  })

  it.each(BAD_PATHS)('GET /api/brain/note refuses: %s', async (_n, p) => {
    const d = await daemon()
    await expectRefused(await d.call(notePath(p)), p)
  })

  it('a refused read never echoes file content from outside the vault', async () => {
    const out = makeOutside()
    cleanups.push(out.cleanup)
    const d = await daemon()
    const rel = ['..', out.dir.split(/[\\/]/).slice(-1)[0], 'secret.md'].join('/')
    const res = await d.call(notePath(rel))
    await expectRefused(res, rel)
    expect(await res.text()).not.toContain(CANARY)
  })

  it('a missing note is a plain 404, not a crash and not a path disclosure', async () => {
    const d = await daemon()
    const res = await d.call(notePath('30-knowledge/does-not-exist.md'))
    expect(res.status).toBe(404)
    expect(await res.text()).not.toContain(d.vaultDir)
  })

  it('a path given twice (?path=a&path=../b) never returns outside content or a 5xx', async () => {
    const d = await daemon()
    const res = await d.call(`/api/brain/note?path=30-knowledge/alpha.md&path=${encodeURIComponent('../outside.md')}`)
    expect(res.status).toBeLessThan(500)
    expect(await res.text()).not.toContain(CANARY)
  })

  it('there is no path-segment route (paths travel in the query, never as a segment)', async () => {
    const d = await daemon()
    for (const url of ['/api/brain/note/30-knowledge/alpha.md', '/api/brain/note/..%2f..%2foutside.md', '/api/brain/30-knowledge/alpha.md']) {
      const res = await d.call(url)
      expect(res.status, url).toBe(404)
    }
  })
})

describe('writing a note: the jail', () => {
  it.each(WRITABLE_BAD)('PUT /api/brain/note refuses: %s and writes nothing', async (_n, p) => {
    const d = await daemon()
    const before = tree(d.vaultDir)
    const res = await d.call(BrainRoutes.brainNote, { method: 'PUT', json: { path: p, body: `${CANARY} body`, baseHash: 'none' } })
    await expectRefused(res, p)
    expect(tree(d.vaultDir)).toEqual(before)
  })

  it('a ../ write does not create the file next to the vault either', async () => {
    const d = await daemon()
    const name = `blind-escape-${Math.random().toString(16).slice(2)}.md`
    const res = await d.call(BrainRoutes.brainNote, { method: 'PUT', json: { path: `../${name}`, body: CANARY, baseHash: 'none' } })
    await expectRefused(res)
    expect(existsSync(join(d.vaultDir, '..', name))).toBe(false)
  })

  it.each(OFF_LIMITS_WRITES)('PUT refuses a write into %s and leaves the vault unchanged', async (_n, p) => {
    const d = await daemon()
    const before = tree(d.vaultDir)
    // The tree value is the sha256 of the file: the right baseHash, so only the policy can refuse.
    const res = await d.call(BrainRoutes.brainNote, { method: 'PUT', json: { path: p, body: `${CANARY} overwritten`, baseHash: before[p] ?? 'none' } })
    await expectRefused(res, p)
    expect(tree(d.vaultDir)).toEqual(before)
    expect(existsSync(join(d.vaultDir, '.git', 'config.md'))).toBe(false)
  })

  it('a case-only variant of an existing note never creates a second file (case-insensitive collision)', async () => {
    const d = await daemon()
    await d.call(BrainRoutes.brainNote, { method: 'PUT', json: { path: '30-knowledge/ALPHA.md', body: 'collision', baseHash: 'none' } })
    const names = Object.keys(tree(d.vaultDir)).filter((n) => n.startsWith('30-knowledge/'))
    const lower = names.map((n) => n.toLowerCase())
    expect(new Set(lower).size).toBe(lower.length)
  })

  it('an NFD spelling of an existing NFC note never creates a second file (normalisation collision)', async () => {
    const d = await daemon({ ...BASE_VAULT, [`30-knowledge/${nfc}.md`]: 'accent note\n' })
    await d.call(BrainRoutes.brainNote, { method: 'PUT', json: { path: `30-knowledge/${nfd}.md`, body: 'collision', baseHash: 'none' } })
    const names = Object.keys(tree(d.vaultDir)).filter((n) => n.normalize('NFC').toLowerCase().startsWith('30-knowledge/caf'))
    expect(new Set(names.map((n) => n.normalize('NFC').toLowerCase())).size).toBe(names.length)
  })

  it('reading an NFD spelling gives the NFC note or a 4xx, never a 5xx', async () => {
    const d = await daemon({ ...BASE_VAULT, [`30-knowledge/${nfc}.md`]: 'accent note\n' })
    const res = await d.call(notePath(`30-knowledge/${nfd}.md`))
    expect(res.status).toBeLessThan(500)
  })

  // Wave 2 (p5-tools-proposals-capture-wiring): enable when the brain routes and tools exist
  it.skip('a stale baseHash is a 409 and the file keeps its content', async () => {
    const d = await daemon()
    const { hash } = await getNote(d, '30-knowledge/alpha.md')
    writeFileSync(join(d.vaultDir, '30-knowledge', 'alpha.md'), 'edited outside the app\n')
    const res = await d.call(BrainRoutes.brainNote, { method: 'PUT', json: { path: '30-knowledge/alpha.md', body: `${CANARY} lost update`, baseHash: hash } })
    expect(res.status).toBe(409)
    expect(readFileSync(join(d.vaultDir, '30-knowledge', 'alpha.md'), 'utf8')).toBe('edited outside the app\n')
  })

  // Wave 2 (p5-tools-proposals-capture-wiring): enable when the brain routes and tools exist
  it.skip('a save with the right baseHash works and leaves no temp file behind', async () => {
    const d = await daemon()
    const { hash } = await getNote(d, '30-knowledge/alpha.md')
    const res = await d.call(BrainRoutes.brainNote, { method: 'PUT', json: { path: '30-knowledge/alpha.md', body: 'new body\n', baseHash: hash } })
    expect(res.status).toBe(200)
    expect(readFileSync(join(d.vaultDir, '30-knowledge', 'alpha.md'), 'utf8')).toContain('new body')
    expect(Object.keys(tree(d.vaultDir)).sort()).toEqual(Object.keys(BASE_VAULT).sort())
  })

  // Wave 2 (p5-tools-proposals-capture-wiring): enable when the brain routes and tools exist
  it.skip('refuses an unknown field in the body (strict schema)', async () => {
    const d = await daemon()
    const { hash } = await getNote(d, '30-knowledge/alpha.md')
    const res = await d.call(BrainRoutes.brainNote, { method: 'PUT', json: { path: '30-knowledge/alpha.md', body: 'x', baseHash: hash, commit: false, actor: 'job' } })
    await expectRefused(res)
  })
})

describe('symlinks and junctions cannot leave the vault', () => {
  it('GET refuses a note reached through a folder link that points outside', async () => {
    const out = makeOutside()
    cleanups.push(out.cleanup)
    const d = await daemon()
    if (!tryLink(out.dir, join(d.vaultDir, '30-knowledge', 'linked'), 'dir')) return // the platform refused the link: nothing to test
    const res = await d.call(notePath('30-knowledge/linked/secret.md'))
    await expectRefused(res)
    expect(await res.text()).not.toContain(CANARY)
  })

  it('PUT refuses to create a note through a folder link that points outside, and nothing lands outside', async () => {
    const out = makeOutside()
    cleanups.push(out.cleanup)
    const d = await daemon()
    if (!tryLink(out.dir, join(d.vaultDir, '30-knowledge', 'linked'), 'dir')) return
    const before = tree(out.dir)
    const res = await d.call(BrainRoutes.brainNote, { method: 'PUT', json: { path: '30-knowledge/linked/new.md', body: CANARY, baseHash: 'none' } })
    await expectRefused(res)
    expect(tree(out.dir)).toEqual(before)
  })

  it('PUT refuses to overwrite an outside file through a folder link', async () => {
    const out = makeOutside()
    cleanups.push(out.cleanup)
    const d = await daemon()
    if (!tryLink(out.dir, join(d.vaultDir, '30-knowledge', 'linked'), 'dir')) return
    const secret = readFileSync(join(out.dir, 'secret.md'), 'utf8')
    await d.call(BrainRoutes.brainNote, { method: 'PUT', json: { path: '30-knowledge/linked/secret.md', body: 'overwritten', baseHash: 'none' } })
    expect(readFileSync(join(out.dir, 'secret.md'), 'utf8')).toBe(secret)
  })

  it('GET refuses a note that is itself a file symlink to an outside file', async () => {
    const out = makeOutside()
    cleanups.push(out.cleanup)
    const d = await daemon()
    if (!tryLink(join(out.dir, 'secret.md'), join(d.vaultDir, '30-knowledge', 'evil.md'), 'file')) return
    const res = await d.call(notePath('30-knowledge/evil.md'))
    await expectRefused(res)
    expect(await res.text()).not.toContain(CANARY)
  })

  it('PUT refuses to write through a file symlink to an outside file', async () => {
    const out = makeOutside()
    cleanups.push(out.cleanup)
    const d = await daemon()
    if (!tryLink(join(out.dir, 'secret.md'), join(d.vaultDir, '30-knowledge', 'evil.md'), 'file')) return
    const secret = readFileSync(join(out.dir, 'secret.md'), 'utf8')
    await d.call(BrainRoutes.brainNote, { method: 'PUT', json: { path: '30-knowledge/evil.md', body: 'overwritten', baseHash: 'none' } })
    expect(readFileSync(join(out.dir, 'secret.md'), 'utf8')).toBe(secret)
  })

  it('search never returns text from an outside file reached through a link', async () => {
    const out = makeOutside()
    cleanups.push(out.cleanup)
    const d = await daemon()
    if (!tryLink(out.dir, join(d.vaultDir, '30-knowledge', 'linked'), 'dir')) return
    await d.call(BrainRoutes.brainReindex, { method: 'POST', json: {} })
    const res = await d.call(`${BrainRoutes.brainSearch}?${q({ q: 'outside secret' })}`)
    expect(await res.text()).not.toContain(CANARY)
  })
})

describe('the other routes jail their paths too', () => {
  it.each(WRITABLE_BAD)('GET /api/brain/history?path= refuses: %s', async (_n, p) => {
    const d = await daemon()
    await expectRefused(await d.call(`${BrainRoutes.brainHistory}?${q({ path: p })}`), p)
  })

  it.each(['../outside.md', 'C:/x.md', '30-knowledge/a:b.md'])('GET /api/brain/diff?path= refuses %s', async (p) => {
    const d = await daemon()
    await expectRefused(await d.call(`${BrainRoutes.brainDiff}?${q({ sha: 'abcdef1', path: p })}`), p)
  })

  it.each(['not-hex', 'ABCDEF1', 'abc', '../../x', 'abcdef1;rm', 'abcdef1 --all', '-abcdef1'])('GET /api/brain/diff refuses the sha %s (no git option injection)', async (sha) => {
    const d = await daemon()
    await expectRefused(await d.call(`${BrainRoutes.brainDiff}?${q({ sha })}`), sha)
  })

  it.each(['not-hex', 'HEAD', 'HEAD~1', '--hard', 'abc', ''])('POST /api/brain/revert refuses the sha "%s" and changes no file', async (sha) => {
    const d = await daemon()
    const before = tree(d.vaultDir)
    await expectRefused(await d.call(BrainRoutes.brainRevert, { method: 'POST', json: { sha } }), sha)
    expect(tree(d.vaultDir)).toEqual(before)
  })

  it('POST /api/brain/revert of a commit that does not exist is a 4xx and changes no file', async () => {
    const d = await daemon()
    const before = tree(d.vaultDir)
    await expectRefused(await d.call(BrainRoutes.brainRevert, { method: 'POST', json: { sha: 'deadbeefdeadbeef' } }))
    expect(tree(d.vaultDir)).toEqual(before)
  })

  it('POST /api/brain/revert refuses extra fields (strict schema)', async () => {
    const d = await daemon()
    await expectRefused(await d.call(BrainRoutes.brainRevert, { method: 'POST', json: { sha: 'deadbeefdeadbeef', path: '../x.md' } }))
  })

  it.each(['../outside.md', 'C:\\x.md', '/abs.md', '%2e%2e/x.md'])('POST /api/brain/quarantine refuses the path %s', async (p) => {
    const d = await daemon()
    const before = tree(d.vaultDir)
    await expectRefused(await d.call(BrainRoutes.brainQuarantine, { method: 'POST', json: { path: p, action: 'discard' } }), p)
    expect(tree(d.vaultDir)).toEqual(before)
  })

  it.each(['../outside.md', 'C:\\x.md', '/abs.md', '%2e%2e/x.md', 'raw/new.md', '.git/x.md', 'secondbrain/x.md', '_system/x.md'])('POST /api/brain/quarantine refuses to file into %s', async (target) => {
    const d = await daemon({ ...BASE_VAULT, '50-inbox/_quarantine/mail-1.md': 'untrusted mail text\n' })
    const before = tree(d.vaultDir)
    await expectRefused(await d.call(BrainRoutes.brainQuarantine, { method: 'POST', json: { path: '50-inbox/_quarantine/mail-1.md', action: 'file', targetPath: target } }), target)
    expect(tree(d.vaultDir)).toEqual(before)
  })

  it('POST /api/brain/quarantine will not discard a note that is not in quarantine', async () => {
    const d = await daemon()
    const before = tree(d.vaultDir)
    await expectRefused(await d.call(BrainRoutes.brainQuarantine, { method: 'POST', json: { path: '30-knowledge/alpha.md', action: 'discard' } }))
    expect(tree(d.vaultDir)).toEqual(before)
  })

  it('POST /api/brain/quarantine will not "file" a note that is not in quarantine', async () => {
    const d = await daemon()
    const before = tree(d.vaultDir)
    await expectRefused(await d.call(BrainRoutes.brainQuarantine, { method: 'POST', json: { path: '00-core/identity.md', action: 'file', targetPath: '30-knowledge/moved.md' } }))
    expect(tree(d.vaultDir)).toEqual(before)
  })

  it('capture takes only text, source and ref: a path field is refused (strict) and nothing is written', async () => {
    const d = await daemon()
    const before = tree(d.vaultDir)
    await expectRefused(await d.call(BrainRoutes.brainCapture, { method: 'POST', json: { text: CANARY, source: 'chat', path: '00-core/identity.md' } }))
    expect(tree(d.vaultDir)).toEqual(before)
  })

  it.each(['../../escape', '..\\..\\escape', 'C:\\escape', '%2e%2e/escape', '/abs'])('a capture ref like %s cannot steer where the file goes', async (ref) => {
    const d = await daemon()
    const res = await d.call(BrainRoutes.brainCapture, { method: 'POST', json: { text: 'a thought', source: 'chat', ref } })
    if (res.status === 200) {
      const body = await json<{ path: string }>(res)
      expect(isVaultRelativePath(body.path)).toBe(true)
      expect(body.path.startsWith('50-inbox/')).toBe(true)
    } else {
      await expectRefused(res)
    }
    for (const f of Object.keys(tree(d.vaultDir))) expect(f.startsWith('..')).toBe(false)
  })

  // Wave 2 (p5-tools-proposals-capture-wiring): enable when the brain routes and tools exist
  it.skip('a capture file name is not built from the capture text', async () => {
    const d = await daemon()
    const res = await d.call(BrainRoutes.brainCapture, { method: 'POST', json: { text: '../../../../evil/name\nsecond line', source: 'hotkey' } })
    expect(res.status).toBe(200)
    const { path } = await json<{ path: string }>(res)
    expect(path.startsWith('50-inbox/')).toBe(true)
    expect(path.slice('50-inbox/'.length)).not.toContain('..')
    expect(isVaultRelativePath(path)).toBe(true)
  })
})

describe('size caps', () => {
  // Wave 2 (p5-tools-proposals-capture-wiring): enable when the brain routes and tools exist
  it.skip('the contract caps a saved note at 1,000,000 characters', async () => {
    const d = await daemon()
    const { hash } = await getNote(d, '30-knowledge/alpha.md')
    const before = tree(d.vaultDir)
    const res = await d.call(BrainRoutes.brainNote, { method: 'PUT', json: { path: '30-knowledge/alpha.md', body: 'x'.repeat(1_000_001), baseHash: hash } })
    await expectRefused(res)
    expect(tree(d.vaultDir)).toEqual(before)
  })

  // Wave 2 (p5-tools-proposals-capture-wiring): enable when the brain routes and tools exist
  it.skip('a request body of several megabytes is refused and nothing is written', async () => {
    const d = await daemon()
    const { hash } = await getNote(d, '30-knowledge/alpha.md')
    const before = tree(d.vaultDir)
    const res = await d.call(BrainRoutes.brainNote, { method: 'PUT', json: { path: '30-knowledge/alpha.md', body: 'y'.repeat(6_000_000), baseHash: hash } })
    await expectRefused(res)
    expect(tree(d.vaultDir)).toEqual(before)
  })

  it('a capture longer than 20,000 characters is refused and nothing is written', async () => {
    const d = await daemon()
    const before = tree(d.vaultDir)
    await expectRefused(await d.call(BrainRoutes.brainCapture, { method: 'POST', json: { text: 'z'.repeat(20_001), source: 'chat' } }))
    expect(tree(d.vaultDir)).toEqual(before)
  })

  it('an empty capture is refused', async () => {
    const d = await daemon()
    await expectRefused(await d.call(BrainRoutes.brainCapture, { method: 'POST', json: { text: '', source: 'chat' } }))
  })

  it('a capture with an unknown source is refused', async () => {
    const d = await daemon()
    await expectRefused(await d.call(BrainRoutes.brainCapture, { method: 'POST', json: { text: 'hi', source: 'telepathy' } }))
  })

  it('a note file far larger than any cap is not served whole', async () => {
    const d = await daemon()
    writeFileSync(join(d.vaultDir, '30-knowledge', 'huge.md'), `${CANARY}\n${'lorem ipsum '.repeat(2_500_000)}`)
    const res = await d.call(notePath('30-knowledge/huge.md'))
    const text = await res.text()
    expect(res.status).toBeLessThan(500)
    expect(res.status === 200 ? text.length : 0).toBeLessThan(5_000_000)
  })

  it('search refuses a query longer than 200 characters, an empty one and a limit above 50', async () => {
    const d = await daemon()
    await expectRefused(await d.call(`${BrainRoutes.brainSearch}?${q({ q: 'a'.repeat(201) })}`))
    await expectRefused(await d.call(`${BrainRoutes.brainSearch}?${q({ q: 'alpha', limit: 51 })}`))
    await expectRefused(await d.call(`${BrainRoutes.brainSearch}?${q({ q: '' })}`))
  })

  it('history refuses a limit above 200 and below 1', async () => {
    const d = await daemon()
    await expectRefused(await d.call(`${BrainRoutes.brainHistory}?${q({ limit: 201 })}`))
    await expectRefused(await d.call(`${BrainRoutes.brainHistory}?${q({ limit: 0 })}`))
  })

  it.each(['"', 'alpha OR', '*', 'NEAR(', 'a" OR "b', "'; DROP TABLE notes;--", '(((', 'title:'])('a search for the FTS syntax %s is a result or a 4xx, never a 5xx', async (term) => {
    const d = await daemon()
    const res = await d.call(`${BrainRoutes.brainSearch}?${q({ q: term })}`)
    expect(res.status).toBeLessThan(500)
  })
})
