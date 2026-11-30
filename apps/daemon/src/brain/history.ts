import * as fs from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import * as nodePath from 'node:path'
import { createTwoFilesPatch } from 'diff'
import git from 'isomorphic-git'
import type { BrainCommit } from '@ai-assistant/shared'
import type { VaultActor } from './policy'

/**
 * The vault's git history (plan phase 5) through isomorphic-git: pure JavaScript, so no git binary is needed (the Docker
 * runtime image has none), and it never runs the repository's hooks, never reads the user's global or system git config
 * and never talks to a remote. One commit per write; outside edits become their own commits. The vault has no remote
 * (PRIVACY open item 4).
 */

export type CommitActor = BrainCommit['actor']

/** The fixed identity of every commit (no global config is read, so there is nothing to leak or to depend on). */
const AUTHOR = Object.freeze({ name: 'Mira vault', email: 'vault@localhost' })
const ACTOR_TRAILER = /^Actor: (you|mira|job|external)$/m
const MAX_LOG = 50
const GITIGNORE = '# Derived files the app rebuilds (index, caches): never versioned.\n.brain/\n'

type LogEntry = Awaited<ReturnType<typeof git.log>>[number]
/** The [newOid, oldOid, filepath] tuples log() adds with includeChanges (on CommitObject in the typings). */
const changesOf = (e: LogEntry): (string | null)[][] => (e.commit as { changes?: (string | null)[][] }).changes ?? (e as { changes?: (string | null)[][] }).changes ?? []

export function actorLabel(actor: VaultActor | 'external'): CommitActor {
  return actor === 'user' ? 'you' : actor === 'assistant' ? 'mira' : actor
}

/** A commit message: "brain: <what> <who>" and an Actor trailer the log reads back. No note text ever goes in one. */
export function commitMessage(what: string, actor: CommitActor): string {
  const clean = what.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) || 'write'
  return `brain: ${clean} ${actor}\n\nActor: ${actor}\n`
}

export interface HistoryOptions {
  /** The vault folder (absolute, its realpath). */
  dir: string
  now: () => Date
}

export interface RevertWriter {
  /** Write `text` to `rel`, or remove it when text is undefined. The caller owns locking and the self-write guard. */
  (rel: string, text: string | undefined): Promise<void>
}

export class VaultHistory {
  private readonly dir: string
  private readonly now: () => Date
  private commitCount = 0
  private lastAt: string | null = null

  constructor(opts: HistoryOptions) {
    this.dir = opts.dir
    this.now = opts.now
  }

  /** Create the repository if needed (.gitignore with .brain/ and a first commit). Idempotent. */
  async init(): Promise<void> {
    const gitDir = nodePath.join(this.dir, '.git')
    if (!fs.existsSync(gitDir)) {
      await git.init({ fs, dir: this.dir, defaultBranch: 'main' })
    }
    const ignorePath = nodePath.join(this.dir, '.gitignore')
    let ignore = ''
    try {
      ignore = await readFile(ignorePath, 'utf8')
    } catch {
      /* none yet */
    }
    if (!/^\.brain\/?\s*$/m.test(ignore)) {
      await writeFile(ignorePath, (ignore && !ignore.endsWith('\n') ? ignore + '\n' : ignore) + GITIGNORE, 'utf8')
    }
    const head = await this.head()
    if (!head) {
      await git.add({ fs, dir: this.dir, filepath: '.gitignore' })
      await this.rawCommit(commitMessage('init', 'you'))
    } else {
      // Stage a changed .gitignore together with the next commit only if we just changed it.
      const st = await git.status({ fs, dir: this.dir, filepath: '.gitignore' })
      if (st !== 'unmodified') {
        await git.add({ fs, dir: this.dir, filepath: '.gitignore' })
        await this.rawCommit(commitMessage('gitignore', 'you'))
      }
    }
    const all = await git.log({ fs, dir: this.dir, depth: 100_000 })
    this.commitCount = all.length
    this.lastAt = all[0] ? new Date(all[0].commit.author.timestamp * 1000).toISOString() : null
  }

  async head(): Promise<string | undefined> {
    try {
      return await git.resolveRef({ fs, dir: this.dir, ref: 'HEAD' })
    } catch {
      return undefined
    }
  }

  get commits(): number {
    return this.commitCount
  }

  get lastCommitAt(): string | null {
    return this.lastAt
  }

  private async rawCommit(message: string): Promise<string> {
    const at = this.now()
    const timestamp = Math.floor(at.getTime() / 1000)
    const timezoneOffset = at.getTimezoneOffset()
    const sha = await git.commit({ fs, dir: this.dir, message, author: { ...AUTHOR, timestamp, timezoneOffset }, committer: { ...AUTHOR, timestamp, timezoneOffset } })
    this.commitCount++
    this.lastAt = at.toISOString()
    return sha
  }

  /**
   * Stage `paths` (added, changed or removed on disk) and commit them as one commit. Returns the sha, or undefined when
   * none of them changed (no empty commits).
   */
  async commit(paths: readonly string[], what: string, actor: CommitActor): Promise<string | undefined> {
    const unique = [...new Set(paths)]
    if (unique.length === 0) return undefined
    let changed = false
    for (const filepath of unique) {
      const st = await git.status({ fs, dir: this.dir, filepath })
      if (st === 'unmodified' || st === 'ignored' || st === 'absent') continue
      changed = true
      if (st.includes('deleted') || st === '*absent') await git.remove({ fs, dir: this.dir, filepath })
      else await git.add({ fs, dir: this.dir, filepath })
    }
    if (!changed) return undefined
    return this.rawCommit(commitMessage(what, actor))
  }

  /** Markdown files whose content on disk differs from the last commit (edits made outside the app), sorted. */
  async pendingPaths(): Promise<string[]> {
    const matrix = await git.statusMatrix({ fs, dir: this.dir, filter: (f) => f.endsWith('.md') })
    return matrix
      .filter(([, headStatus, workdirStatus, stageStatus]) => !(headStatus === 1 && workdirStatus === 1 && stageStatus === 1))
      .map(([f]) => f)
      .sort()
  }

  /** The commits that touched `path` (or the whole vault), newest first, at most `limit` (50). */
  async log(opts: { path?: string; limit?: number } = {}): Promise<BrainCommit[]> {
    const depth = Math.max(1, Math.min(MAX_LOG, Math.floor(opts.limit ?? MAX_LOG)))
    if (!(await this.head())) return []
    let entries
    try {
      entries = await git.log({ fs, dir: this.dir, depth, includeChanges: true, ...(opts.path ? { filepath: opts.path, force: true } : {}) })
    } catch {
      return []
    }
    return entries.slice(0, depth).map((e) => {
      const msg = e.commit.message
      const actor = (ACTOR_TRAILER.exec(msg)?.[1] as CommitActor | undefined) ?? 'you'
      const paths = changesOf(e).map((c) => String(c[2] ?? '')).filter(Boolean).slice(0, 500)
      return {
        sha: e.oid,
        at: new Date(e.commit.author.timestamp * 1000).toISOString(),
        actor,
        message: (msg.split('\n')[0] ?? '').slice(0, 500),
        paths,
      }
    })
  }

  /** The text of `path` as of commit `sha`, or undefined when it did not exist there. */
  async readAt(sha: string, path: string): Promise<string | undefined> {
    try {
      const { blob } = await git.readBlob({ fs, dir: this.dir, oid: sha, filepath: path })
      return Buffer.from(blob).toString('utf8')
    } catch {
      return undefined
    }
  }

  private async parentOf(sha: string): Promise<string | undefined> {
    const { commit } = await git.readCommit({ fs, dir: this.dir, oid: sha })
    return commit.parent[0]
  }

  /** The files a commit changed. */
  async changedPaths(sha: string): Promise<string[]> {
    const entries = await git.log({ fs, dir: this.dir, ref: sha, depth: 1, includeChanges: true })
    return (entries[0] ? changesOf(entries[0]) : []).map((c) => String(c[2] ?? '')).filter(Boolean)
  }

  /** Unified diff lines of `path` between the parent of `sha` and `sha` (or every file the commit changed). */
  async diff(sha: string, path?: string): Promise<string[]> {
    const full = await git.expandOid({ fs, dir: this.dir, oid: sha })
    const parent = await this.parentOf(full)
    const paths = path ? [path] : await this.changedPaths(full)
    const out: string[] = []
    for (const p of paths.slice(0, 50)) {
      const before = parent ? ((await this.readAt(parent, p)) ?? '') : ''
      const after = (await this.readAt(full, p)) ?? ''
      if (before === after) continue
      const patch = createTwoFilesPatch(`a/${p}`, `b/${p}`, before.replace(/\r\n/g, '\n'), after.replace(/\r\n/g, '\n'), '', '', { context: 3 })
      out.push(...patch.split('\n').filter((l, i, arr) => !(i === arr.length - 1 && l === '')))
      if (out.length > 5000) break
    }
    return out.slice(0, 5000)
  }

  /**
   * Undo commit `sha` as a NEW commit (history is never rewritten): every file it changed (or just `path`) gets its
   * content from the commit's parent back, through `write`. Returns the new sha (undefined when nothing changed).
   */
  async revert(sha: string, write: RevertWriter, opts: { path?: string; actor?: CommitActor; filter?: (rel: string) => boolean } = {}): Promise<{ sha: string | undefined; paths: string[] }> {
    const full = await git.expandOid({ fs, dir: this.dir, oid: sha })
    const parent = await this.parentOf(full)
    const changed = await this.changedPaths(full)
    const paths = (opts.path ? changed.filter((p) => p === opts.path) : changed).filter((p) => p !== '.gitignore' && (opts.filter ? opts.filter(p) : true))
    for (const p of paths) {
      const before = parent ? await this.readAt(parent, p) : undefined
      await write(p, before)
    }
    const newSha = await this.commit(paths, `revert ${full.slice(0, 7)}`, opts.actor ?? 'you')
    return { sha: newSha, paths }
  }
}
