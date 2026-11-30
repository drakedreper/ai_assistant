import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checkVaultPath, resolveSegments } from '../src/brain/paths'
import { createBrainFeature } from '../src/brain/feature'
import { BASE_VAULT, CANARY, notePath, runTool, vaultDaemon, type VaultDaemon } from './brainBlindUtil'

/**
 * Wave 3 fixes in the vault (review findings): 8.3 short-name aliases, the brain_propose substring oracle on sensitive
 * notes, the diff cap against the replacements applied, the approve/reject race, and brain_today on a sensitive journal.
 * Through the real daemon (makeDaemon with the brain feature on, a real vault folder, git, the SQLite index).
 */

const open: VaultDaemon[] = []
const tmps: string[] = []
afterEach(async () => {
  for (const d of open.splice(0)) await d.cleanup()
  for (const t of tmps.splice(0)) rmSync(t, { recursive: true, force: true })
})

async function daemon(files: Record<string, string> = BASE_VAULT): Promise<VaultDaemon> {
  const d = await vaultDaemon(files, { featureFactories: { brain: (deps, o) => createBrainFeature(deps, { ...o, watchDebounceMs: 60_000 }) } })
  open.push(d)
  return d
}

const MAIL_FILE = '2026-11-30-mail-from-a-stranger.md'
const MAIL_PATH = `50-inbox/_quarantine/${MAIL_FILE}`

/** The 8.3 short name Windows gave `name` inside `dir`, or undefined (not Windows, or short names are off on that volume). */
function shortName(dir: string, name: string): string | undefined {
  if (process.platform !== 'win32') return undefined
  const stem = name.replace(/\.[^.]*$/, '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 6).toUpperCase()
  const ext = /\.([^.]*)$/.exec(name)?.[1]?.slice(0, 3).toUpperCase()
  for (let n = 1; n <= 4; n++) {
    const candidate = `${stem}~${n}${ext ? `.${ext}` : ''}`
    if (!existsSync(join(dir, candidate))) continue
    // Only accept it when it names this very entry (realpath gives the long name back).
    if (realpathSync.native(join(dir, candidate)).toLowerCase() === realpathSync.native(join(dir, name)).toLowerCase()) return candidate
  }
  return undefined
}

describe('names shaped like a short name', () => {
  it('checkVaultPath accepts a long name that merely looks like an 8.3 name (the realpath check decides)', () => {
    for (const p of ['30-knowledge/x~1.md', '30-knowledge/Meeting~2.md', '30-knowledge/release~1.2.md', '30-knowledge/ABC~12', '30-knowledge/notes~draft.md']) {
      expect(checkVaultPath(p, { markdownOnly: false }), p).toBe(p)
    }
  })

  it('a real note named like a short name stays in the index through rescan, reindex and the watcher, and opens and saves', async () => {
    const names = ['30-knowledge/x~1.md', '30-knowledge/Meeting~2.md', '30-knowledge/release~1.2.md']
    const files: Record<string, string> = { ...BASE_VAULT }
    for (const n of names) files[n] = `---\ntitle: T\n---\nbody of ${n}\n`
    const d = await daemon(files)
    const v = await d.daemon.features.brain.vault()
    for (const n of names) expect(v.index.paths(), n).toContain(n)
    await v.rescan()
    for (const n of names) expect(v.index.paths(), `rescan ${n}`).toContain(n)
    await v.reindex()
    for (const n of names) expect(v.index.paths(), `reindex ${n}`).toContain(n)
    writeFileSync(join(d.vaultDir, '30-knowledge', 'x~1.md'), '---\ntitle: T\n---\nedited outside\n')
    const ext = await v.handleExternal(['30-knowledge/x~1.md'])
    expect(ext.paths).toEqual(['30-knowledge/x~1.md'])
    const read = await runTool(d, 'brain_read', { path: '30-knowledge/Meeting~2.md' })
    expect(read.refused, read.text).toBe(false)
    expect(read.text).toContain('body of 30-knowledge/Meeting~2.md')
    const got = await d.call(notePath('30-knowledge/x~1.md'))
    expect(got.status).toBe(200)
    expect(await got.text()).toContain('edited outside')
    const cur = await v.read('30-knowledge/release~1.2.md')
    expect(cur).toBeDefined()
    await v.save('30-knowledge/release~1.2.md', '---\ntitle: T\n---\nsaved\n', cur?.hash ?? '', { actor: 'user', tool: 'test' })
    expect((await v.read('30-knowledge/release~1.2.md'))?.text).toContain('saved')
  })
})

describe('8.3 short names (filesystem check, the one guard)', () => {
  const vaultRoot = (): string => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'w3brain-alias-')))
    tmps.push(root)
    mkdirSync(join(root, '50-inbox', '_quarantine'), { recursive: true })
    writeFileSync(join(root, '50-inbox', '_quarantine', MAIL_FILE), `${CANARY} mail\n`)
    return root
  }

  it('a real short name for an existing folder or file is refused by the realpath comparison', async (ctx) => {
    const root = vaultRoot()
    const qShort = shortName(join(root, '50-inbox'), '_quarantine')
    const fShort = shortName(join(root, '50-inbox', '_quarantine'), MAIL_FILE)
    if (!qShort || !fShort) return ctx.skip() // no 8.3 names on this volume (Linux, macOS, or 8.3 generation off)
    await expect(resolveSegments(root, ['50-inbox', qShort, MAIL_FILE])).rejects.toMatchObject({ code: 'alias' })
    await expect(resolveSegments(root, ['50-inbox', '_quarantine', fShort])).rejects.toMatchObject({ code: 'alias' })
    // A new file inside an aliased folder: the existing part is still an alias.
    await expect(resolveSegments(root, ['50-inbox', qShort, 'new.md'])).rejects.toMatchObject({ code: 'alias' })
  })

  it('the canonical path takes the real names and case of the existing part, the missing part as given', async () => {
    const root = vaultRoot()
    const r = await resolveSegments(root, ['50-inbox', '_quarantine', 'New Note.md'])
    expect(r.rel).toBe('50-inbox/_quarantine/New Note.md')
    expect(r.abs).toBe(join(root, '50-inbox', '_quarantine', 'New Note.md'))
    if (process.platform === 'win32') {
      const v = await resolveSegments(root, ['50-INBOX', '_Quarantine', MAIL_FILE.toUpperCase()])
      expect(v.rel).toBe(MAIL_PATH)
    }
  })
})

describe('8.3 short names through the daemon', () => {
  const files = { ...BASE_VAULT, [MAIL_PATH]: `---\ntitle: Mail\n---\n${CANARY} raw mail text\n` }

  it('brain_read and the note route refuse an alias of the quarantine; the alias never enters the index or a tool answer', async (ctx) => {
    const d = await daemon(files)
    const qShort = shortName(join(d.vaultDir, '50-inbox'), '_quarantine')
    const fShort = shortName(join(d.vaultDir, '50-inbox', '_quarantine'), MAIL_FILE)
    if (!qShort || !fShort) return ctx.skip()
    for (const alias of [`50-inbox/${qShort}/${fShort}`, `50-inbox/${qShort}/${MAIL_FILE}`, `50-inbox/_quarantine/${fShort}`]) {
      const r = await runTool(d, 'brain_read', { path: alias })
      expect(r.refused, alias).toBe(true)
      expect(r.text).not.toContain(CANARY)
      const res = await d.call(notePath(alias))
      expect(res.status, alias).toBeGreaterThanOrEqual(400)
      expect(res.status).toBeLessThan(500)
      expect(await res.text()).not.toContain(CANARY)
    }
    // An inbox create through the aliased folder is refused too (it would be trusted text inside the quarantine).
    const v = await d.daemon.features.brain.vault()
    const before = readdirSync(join(d.vaultDir, '50-inbox', '_quarantine')).sort()
    await expect(v.create(`50-inbox/${qShort}/planted.md`, 'planted\n', { actor: 'assistant', tool: 'test' })).rejects.toMatchObject({ code: 'invalid_path' })
    expect(readdirSync(join(d.vaultDir, '50-inbox', '_quarantine')).sort()).toEqual(before)
    expect(v.index.paths().filter((p) => p.includes('~'))).toEqual([])
    expect(v.index.note(MAIL_PATH)?.quarantined).toBe(true)
    const search = await runTool(d, 'brain_search', { query: CANARY, limit: 10 })
    expect(search.text).not.toContain(CANARY)
    const list = await runTool(d, 'brain_list', {})
    expect(list.text).not.toContain(MAIL_FILE)
  })

  it('a case variant of an existing note is read and indexed under its real name (no second index row)', async (ctx) => {
    if (process.platform !== 'win32' && process.platform !== 'darwin') return ctx.skip() // case-sensitive filesystem: a different file
    const d = await daemon()
    const v = await d.daemon.features.brain.vault()
    const before = v.index.paths().slice().sort()
    const res = await d.call(notePath('30-KNOWLEDGE/ALPHA.md'))
    expect(res.status).toBe(200)
    expect(v.index.paths().slice().sort()).toEqual(before)
    const r = await runTool(d, 'brain_read', { path: '30-Knowledge/Alpha.md' })
    expect(r.refused, r.text).toBe(false)
    expect(r.text.startsWith('30-knowledge/alpha.md')).toBe(true)
    expect(v.index.paths().slice().sort()).toEqual(before)
  })
})

describe('brain_propose is no oracle on a note she may not read', () => {
  const SECRET = 'secretcondition-7d1e'
  const files = {
    ...BASE_VAULT,
    '00-core/medical.md': `---\ntitle: Medical\nsensitivity: sensitive\n---\nThe ${SECRET} is managed.\nAgain the same line.\nAgain the same line.\n`,
  }

  it('every guess on a sensitive core note gets the same answer as a missing note, and nothing is written', async () => {
    const d = await daemon(files)
    const guesses = [SECRET, 'othercondition', 'Again the same line.', 'The']
    const answers = new Set<string>()
    for (const g of guesses) {
      const r = await runTool(d, 'brain_propose', { targetPath: '00-core/medical.md', rationale: 'r', replacements: [{ old: g, new: g }] })
      expect(r.refused, g).toBe(true)
      answers.add(r.text)
    }
    const missing = await runTool(d, 'brain_propose', { targetPath: '00-core/nothing-here.md', rationale: 'r', replacements: [{ old: 'a', new: 'b' }] })
    answers.add(missing.text)
    expect([...answers]).toHaveLength(1)
    // A real change against it is refused the same way: no proposal file, no proposal in the snapshot.
    const change = await runTool(d, 'brain_propose', { targetPath: '00-core/medical.md', rationale: 'r', replacements: [{ old: SECRET, new: 'x' }] })
    expect(change.text).toBe(missing.text)
    expect(existsSync(join(d.vaultDir, '_system', 'proposals'))).toBe(false)
    expect(d.daemon.ctx.snapshots.build().proposals.some((p) => p.targetPath === '00-core/medical.md')).toBe(false)
  })

  it('on a normal note, "no match", "more than once" and "changes nothing" are one answer', async () => {
    const d = await daemon({ ...BASE_VAULT, '00-core/identity.md': '---\ntitle: Identity\n---\nCore identity text.\nTwice.\nTwice.\n' })
    const texts = new Set<string>()
    for (const reps of [[{ old: 'absent text', new: 'x' }], [{ old: 'Twice.', new: 'x' }], [{ old: 'Core identity text.', new: 'Core identity text.' }]]) {
      const r = await runTool(d, 'brain_propose', { targetPath: '00-core/identity.md', rationale: 'r', replacements: reps })
      expect(r.refused).toBe(true)
      texts.add(r.text)
    }
    expect([...texts]).toHaveLength(1)
  })
})

describe('the diff the user reviews is the whole change', () => {
  it('a proposal whose diff would pass the 2,000-line review cap is refused (never cut short and applied in full)', async () => {
    const lines = Array.from({ length: 1_100 }, (_, i) => `line ${i}`)
    const body = lines.join('\n')
    const d = await daemon({ ...BASE_VAULT, '00-core/long.md': `---\ntitle: Long\n---\n${body}\n` })
    const r = await runTool(d, 'brain_propose', { targetPath: '00-core/long.md', rationale: 'r', replacements: [{ old: body, new: lines.map((l) => l.toUpperCase()).join('\n') }] })
    expect(r.refused, r.text).toBe(true)
    expect(r.text).toMatch(/2000 diff lines/)
    expect(d.daemon.ctx.snapshots.build().proposals.some((p) => p.targetPath === '00-core/long.md')).toBe(false)
    // A change that fits keeps every diff line (old and new): the review shows all of it.
    const small = lines.slice(0, 400).join('\n')
    const ok = await runTool(d, 'brain_propose', { targetPath: '00-core/long.md', rationale: 'r', replacements: [{ old: small, new: lines.slice(0, 400).map((l) => l.toUpperCase()).join('\n') }] })
    expect(ok.refused, ok.text).toBe(false)
    const p = d.daemon.ctx.snapshots.build().proposals.find((x) => x.targetPath === '00-core/long.md')!
    expect(p.diff.filter((l) => l.startsWith('-')).length).toBe(400)
    expect(p.diff.filter((l) => l.startsWith('+')).length).toBe(400)
  })
})

describe('deciding a proposal', () => {
  it('a reject that lands while the approval is saving is refused; the decision stays the approval', async () => {
    const d = await daemon()
    const r = await runTool(d, 'brain_propose', { targetPath: '00-core/identity.md', rationale: 'r', replacements: [{ old: 'Core identity text.', new: 'Sharper identity.' }] })
    expect(r.refused, r.text).toBe(false)
    const p = d.daemon.ctx.snapshots.build().proposals.find((x) => x.targetPath === '00-core/identity.md')!
    const decider = d.daemon.features.brain.proposalDecider()!
    const approve = decider.decide(p.id, 'approved')
    const reject = decider.decide(p.id, 'rejected')
    const [a, b] = await Promise.allSettled([approve, reject])
    expect(a.status).toBe('fulfilled')
    expect(b.status).toBe('rejected')
    expect((b as PromiseRejectedResult).reason).toMatchObject({ code: 'exists' })
    expect(d.daemon.ctx.snapshots.build().proposals.find((x) => x.id === p.id)?.status).toBe('approved')
    // After the decision, a second one is still a conflict (the in-flight guard is released, the stored decision holds).
    await expect(decider.decide(p.id, 'rejected')).rejects.toMatchObject({ code: 'exists' })
  })
})

describe('brain_today', () => {
  it('a sensitive journal note for today is not handed to her (the same rule as brain_read)', async () => {
    const d = await daemon()
    const first = await runTool(d, 'brain_today', {})
    const path = /20-journal\/[^\s)]+\.md/.exec(first.text)?.[0] // the daemon's clock decides which day
    expect(path, first.text).toBeDefined()
    mkdirSync(join(d.vaultDir, ...path!.split('/').slice(0, -1)), { recursive: true })
    writeFileSync(join(d.vaultDir, ...path!.split('/')), `---\nsensitivity: sensitive\n---\n# Today\n\n- ${CANARY} private entry\n- [ ] ${CANARY} open loop\n`)
    const r = await runTool(d, 'brain_today', {})
    expect(r.text).not.toContain(CANARY)
    expect(r.text).toMatch(/sensitive/)
    const read = await runTool(d, 'brain_read', { path: path! })
    expect(read.refused).toBe(true)
  })
})
