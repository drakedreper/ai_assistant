import * as fs from 'node:fs'
import * as nodePath from 'node:path'
import git from 'isomorphic-git'
import { afterEach, describe, expect, it } from 'vitest'
import { BrainCommit } from '@ai-assistant/shared'
import { commitMessage, VaultHistory } from '../src/brain/history'
import { removeDir, tempDir } from './fixtures/brain-eval/vault'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) removeDir(dirs.pop()!)
})

let tick = Date.parse('2026-11-30T09:00:00Z')
const now = (): Date => new Date((tick += 1000))

async function fresh(): Promise<{ dir: string; h: VaultHistory }> {
  const dir = tempDir()
  dirs.push(dir)
  const h = new VaultHistory({ dir, now })
  await h.init()
  return { dir, h }
}

const write = (dir: string, rel: string, text: string): void => {
  const f = nodePath.join(dir, ...rel.split('/'))
  fs.mkdirSync(nodePath.dirname(f), { recursive: true })
  fs.writeFileSync(f, text)
}

describe('vault history (isomorphic-git)', () => {
  it('init: a repository with .brain/ in .git/info/exclude and one first commit; idempotent; no file in the vault root', async () => {
    const { dir, h } = await fresh()
    expect(fs.existsSync(nodePath.join(dir, '.git'))).toBe(true)
    expect(fs.readFileSync(nodePath.join(dir, '.git', 'info', 'exclude'), 'utf8')).toMatch(/^\.brain\/$/m)
    // Wave 2: the app adds no file of its own to the user's vault folder (an Obsidian vault shows every root file).
    expect(fs.readdirSync(dir).filter((n) => n !== '.git')).toEqual([])
    expect(h.commits).toBe(1)
    const again = new VaultHistory({ dir, now })
    await again.init()
    expect(again.commits).toBe(1)
    expect(fs.readFileSync(nodePath.join(dir, '.git', 'info', 'exclude'), 'utf8').match(/^\.brain\/$/gm)?.length).toBe(1)
  })

  it('init leaves an existing .gitignore untouched, and .brain/ is still ignored', async () => {
    const dir = tempDir()
    dirs.push(dir)
    fs.writeFileSync(nodePath.join(dir, '.gitignore'), 'node_modules/')
    const h = new VaultHistory({ dir, now })
    await h.init()
    expect(fs.readFileSync(nodePath.join(dir, '.gitignore'), 'utf8')).toBe('node_modules/')
    write(dir, '.brain/x.md', 'derived')
    expect(await git.status({ fs, dir, filepath: '.brain/x.md' })).toBe('ignored')
  })

  it('one commit per write, none when nothing changed; log per path with the actor', async () => {
    const { dir, h } = await fresh()
    write(dir, '30-knowledge/a.md', 'one\n')
    const s1 = await h.commit(['30-knowledge/a.md'], 'brain_upsert_note', 'mira')
    expect(s1).toMatch(/^[0-9a-f]{40}$/)
    expect(await h.commit(['30-knowledge/a.md'], 'again', 'mira')).toBeUndefined()
    write(dir, '30-knowledge/b.md', 'b\n')
    await h.commit(['30-knowledge/b.md'], 'save', 'you')
    write(dir, '30-knowledge/a.md', 'two\n')
    await h.commit(['30-knowledge/a.md'], 'save', 'you')
    expect(h.commits).toBe(4)
    const log = await h.log({ path: '30-knowledge/a.md' })
    expect(log.map((c) => c.actor)).toEqual(['you', 'mira'])
    expect(log[1]!.message).toBe('brain: brain_upsert_note mira')
    expect(log[0]!.paths).toEqual(['30-knowledge/a.md'])
    for (const c of log) expect(BrainCommit.safeParse(c).success).toBe(true)
    expect((await h.log()).length).toBe(4)
    expect(h.lastCommitAt).toBe(new Date(tick).toISOString().replace(/\.\d{3}Z$/, '.000Z'))
  })

  it('a deleted file is committed as a removal', async () => {
    const { dir, h } = await fresh()
    write(dir, '50-inbox/x.md', 'x')
    const s1 = await h.commit(['50-inbox/x.md'], 'capture', 'mira')
    fs.unlinkSync(nodePath.join(dir, '50-inbox', 'x.md'))
    const s2 = await h.commit(['50-inbox/x.md'], 'delete', 'you')
    expect(s2).toBeDefined()
    expect(await h.readAt(s1!, '50-inbox/x.md')).toBe('x')
    expect(await h.readAt(s2!, '50-inbox/x.md')).toBeUndefined()
  })

  it('diff shows the change of a commit as unified diff lines', async () => {
    const { dir, h } = await fresh()
    write(dir, '30-knowledge/a.md', 'line one\nline two\n')
    await h.commit(['30-knowledge/a.md'], 'create', 'mira')
    write(dir, '30-knowledge/a.md', 'line one\nline 2\n')
    const sha = await h.commit(['30-knowledge/a.md'], 'replace', 'mira')
    const lines = await h.diff(sha!, '30-knowledge/a.md')
    expect(lines).toContain('-line two')
    expect(lines).toContain('+line 2')
    expect(await h.diff(sha!.slice(0, 7))).toEqual(lines)
  })

  it('revert is a new commit that restores the parent content (history is never rewritten)', async () => {
    const { dir, h } = await fresh()
    write(dir, '30-knowledge/a.md', 'v1\n')
    await h.commit(['30-knowledge/a.md'], 'create', 'mira')
    write(dir, '30-knowledge/a.md', 'v2\n')
    write(dir, '30-knowledge/new.md', 'new\n')
    const bad = await h.commit(['30-knowledge/a.md', '30-knowledge/new.md'], 'edit', 'mira')
    const before = h.commits
    const writes: [string, string | undefined][] = []
    const res = await h.revert(bad!, async (rel, text) => {
      writes.push([rel, text])
      const f = nodePath.join(dir, ...rel.split('/'))
      if (text === undefined) fs.unlinkSync(f)
      else fs.writeFileSync(f, text)
    })
    expect(writes.sort()).toEqual([
      ['30-knowledge/a.md', 'v1\n'],
      ['30-knowledge/new.md', undefined],
    ])
    expect(res.sha).toBeDefined()
    expect(h.commits).toBe(before + 1)
    expect(fs.readFileSync(nodePath.join(dir, '30-knowledge', 'a.md'), 'utf8')).toBe('v1\n')
    expect((await h.log())[0]!.message).toBe(`brain: revert ${bad!.slice(0, 7)} you`)
  })

  it('pendingPaths lists markdown edited outside the app; .brain/ is ignored', async () => {
    const { dir, h } = await fresh()
    write(dir, '30-knowledge/a.md', 'x')
    write(dir, '.brain/index.md', 'derived')
    write(dir, 'image.png', 'png')
    expect(await h.pendingPaths()).toEqual(['30-knowledge/a.md'])
  })

  it("never runs the repository's hooks and never uses the user's git identity", async () => {
    const { dir, h } = await fresh()
    const marker = nodePath.join(dir, 'HOOK_RAN')
    const hook = `#!/bin/sh\necho ran > "${marker.replace(/\\/g, '/')}"\n`
    for (const name of ['pre-commit', 'post-commit', 'commit-msg', 'prepare-commit-msg']) {
      fs.mkdirSync(nodePath.join(dir, '.git', 'hooks'), { recursive: true })
      fs.writeFileSync(nodePath.join(dir, '.git', 'hooks', name), hook, { mode: 0o755 })
      fs.writeFileSync(nodePath.join(dir, '.git', 'hooks', `${name}.cmd`), `@echo ran > "${marker}"\r\n`)
    }
    write(dir, '30-knowledge/a.md', 'x')
    await h.commit(['30-knowledge/a.md'], 'create', 'mira')
    expect(fs.existsSync(marker)).toBe(false)
    const [entry] = await git.log({ fs, dir, depth: 1 })
    expect(entry!.commit.author).toMatchObject({ name: 'Mira vault', email: 'vault@localhost' })
  })

  it('commit messages carry no text beyond one cleaned line', () => {
    expect(commitMessage('a\nb\tc', 'job')).toBe('brain: a b c job\n\nActor: job\n')
    expect(commitMessage('x'.repeat(500), 'you').split('\n')[0]!.length).toBeLessThan(220)
  })
})
