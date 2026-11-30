import { randomBytes, createHash } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import * as nodePath from 'node:path'
import type { BrainCommit, Note, VaultStatus } from '@ai-assistant/shared'
import { parseNote } from './frontmatter'
import { actorLabel, VaultHistory, type CommitActor } from './history'
import { VaultIndex, type IndexedFile } from './indexer'
import { checkVaultPath, findCaseCollision, resolveCanonical, resolveInVault, VaultPathError } from './paths'
import { assertAllowed, PolicyError, type ContentSource, type VaultActor } from './policy'
import { VaultWatcher } from './watcher'

/**
 * The vault's file layer and the vault service (plan phase 5).
 *
 * VaultFs: jailed reads and atomic writes (temp file in the same folder, then rename, retried on Windows EBUSY, EPERM
 * and EACCES while an editor or a virus scanner holds the file), sha256 hashes, size caps, and the self-write guard the
 * watcher uses to tell our own writes from outside edits.
 *
 * Vault: the one object the brain feature holds. Every write goes through ONE async queue (single writer) and does, in
 * order: jail -> policy -> hash check -> atomic write -> index update -> one git commit. Outside edits (the watcher, or
 * the reconcile scan at open) are indexed and committed as 'external'.
 */

export const VAULT_LIMITS = Object.freeze({
  /** Largest note file read or written. */
  noteBytes: 1_000_000,
  /** Largest single append or replacement text. */
  writeBytes: 200_000,
  /** Most notes the vault lists (a folder with more is refused as "not a vault"). */
  maxNotes: 20_000,
  /** Deepest folder nesting walked. */
  maxDepth: 12,
})

export const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

export type VaultErrorCode = 'invalid_path' | 'denied' | 'not_found' | 'exists' | 'conflict' | 'too_large' | 'no_match' | 'ambiguous_match' | 'invalid_note' | 'unavailable'

const HTTP_STATUS: Record<VaultErrorCode, number> = {
  invalid_path: 400,
  denied: 403,
  not_found: 404,
  exists: 409,
  conflict: 409,
  too_large: 413,
  no_match: 422,
  ambiguous_match: 422,
  invalid_note: 422,
  unavailable: 503,
}

/** A refusal with a short reason that is safe to show (never file content or a full path on this PC). */
export class VaultError extends Error {
  readonly code: VaultErrorCode
  readonly status: number
  readonly via?: 'proposal' | 'quarantine'
  constructor(code: VaultErrorCode, message: string, via?: 'proposal' | 'quarantine') {
    super(message)
    this.name = 'VaultError'
    this.code = code
    this.status = HTTP_STATUS[code]
    if (via) this.via = via
  }
}

function toVaultError(err: unknown): unknown {
  if (err instanceof VaultPathError) return new VaultError('invalid_path', err.message)
  if (err instanceof PolicyError) return new VaultError('denied', err.message, err.via)
  return err
}

const RETRY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES'])
const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** Run `op`, retrying with a short backoff while Windows reports the file busy (EBUSY, EPERM, EACCES). */
export async function retryBusy<T>(op: () => Promise<T>, tries = 6, baseMs = 15): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await op()
    } catch (err) {
      if (i >= tries - 1 || !RETRY_CODES.has((err as NodeJS.ErrnoException).code ?? "")) throw err
      await delay(baseMs * 2 ** i)
    }
  }
}

/** One async lane: tasks run strictly one after another, a failure does not block the next. */
export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve()
  run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.tail.then(task, task)
    this.tail = next.catch(() => undefined)
    return next
  }
  idle(): Promise<void> {
    return this.tail.then(() => undefined)
  }
}

export interface FileRead {
  text: string
  hash: string
  mtime: Date
  size: number
}

export class VaultFs {
  private readonly selfWrites = new Map<string, { hash: string; at: number }>()

  constructor(
    /** The vault folder's realpath. */
    readonly root: string,
    private readonly opts: { platform?: NodeJS.Platform; retries?: number; clock?: () => number } = {},
  ) {}

  private clock(): number {
    return this.opts.clock?.() ?? Date.now()
  }

  abs(rel: string): Promise<string> {
    return resolveInVault(this.root, rel, this.opts.platform ?? process.platform)
  }

  /** The path as the filesystem names it (real names and case of the existing part); refuses an 8.3 alias. */
  async canonical(rel: string): Promise<string> {
    return (await resolveCanonical(this.root, rel, this.opts.platform ?? process.platform)).rel
  }

  async read(rel: string): Promise<FileRead | undefined> {
    const file = await this.abs(rel)
    let st
    try {
      st = await lstat(file)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw err
    }
    if (!st.isFile()) return undefined
    if (st.size > VAULT_LIMITS.noteBytes) throw new VaultError('too_large', 'the note is larger than the vault allows')
    const text = await readFile(file, 'utf8')
    return { text, hash: sha256(text), mtime: st.mtime, size: st.size }
  }

  /** Atomic write: temp file beside the target, then rename (retried while Windows holds the file). Returns the hash. */
  async write(rel: string, text: string): Promise<string> {
    if (Buffer.byteLength(text, 'utf8') > VAULT_LIMITS.noteBytes) throw new VaultError('too_large', 'the note is larger than the vault allows')
    const file = await this.abs(rel)
    await mkdir(nodePath.dirname(file), { recursive: true })
    // The folders just made may not be links (a race with an outside process): check the jail again.
    await this.abs(rel)
    const tmp = nodePath.join(nodePath.dirname(file), `.${nodePath.basename(file)}.${randomBytes(6).toString('hex')}.tmp`)
    const hash = sha256(text)
    this.selfWrites.set(rel, { hash, at: this.clock() })
    await writeFile(tmp, text, { encoding: 'utf8', flag: 'wx' })
    try {
      await this.retry(() => rename(tmp, file))
    } catch (err) {
      await unlink(tmp).catch(() => undefined)
      throw err
    }
    return hash
  }

  async remove(rel: string): Promise<boolean> {
    const file = await this.abs(rel)
    this.selfWrites.set(rel, { hash: 'deleted', at: this.clock() })
    try {
      await this.retry(() => unlink(file))
      return true
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw err
    }
  }

  private retry(op: () => Promise<void>): Promise<void> {
    return retryBusy(op, this.opts.retries ?? 6)
  }

  /**
   * True when the file at `rel` now has exactly the content we wrote there in the last 30 s ('deleted' for a delete),
   * so a watcher event for it is our own echo and not an outside edit.
   */
  isSelfWrite(rel: string, currentHash: string | 'deleted'): boolean {
    const w = this.selfWrites.get(rel)
    if (!w) return false
    if (this.clock() - w.at > 30_000) {
      this.selfWrites.delete(rel)
      return false
    }
    return w.hash === currentHash
  }

  /** Every note path in the vault (canonical, sorted). Hidden entries, links and non-markdown files are skipped. */
  async list(): Promise<string[]> {
    const out: string[] = []
    const walk = async (dirAbs: string, relDir: string, depth: number): Promise<void> => {
      if (depth > VAULT_LIMITS.maxDepth) return
      const entries = await readdir(dirAbs, { withFileTypes: true })
      for (const e of entries) {
        if (e.name.startsWith('.')) continue
        // A link (symlink or junction) is neither isDirectory() nor isFile() on a Dirent, so it is never followed.
        const rel = relDir ? `${relDir}/${e.name}` : e.name
        if (e.isDirectory()) await walk(nodePath.join(dirAbs, e.name), rel, depth + 1)
        else if (e.isFile() && e.name.endsWith('.md')) {
          let canonical: string
          try {
            canonical = checkVaultPath(rel)
          } catch {
            continue // a name the jail refuses is never read (CON.md made outside, a colon on Linux...)
          }
          out.push(canonical)
          if (out.length > VAULT_LIMITS.maxNotes) throw new VaultError('too_large', 'the folder holds more notes than the vault allows')
        }
      }
    }
    await walk(this.root, '', 0)
    return out.sort()
  }
}

// ---------------------------------------------------------------- the vault service

export interface VaultOpenOptions {
  /** The vault folder (absolute). Created when missing. */
  dir: string
  now?: () => Date
  platform?: NodeJS.Platform
  /** Default <dir>/.brain/index.sqlite. */
  indexFile?: string
}

export interface WriteMeta {
  actor: VaultActor
  /** The tool or route that wrote ("brain_capture", "save"): goes in the commit message. Never note text. */
  tool: string
  source?: ContentSource
}

export interface WriteResult {
  path: string
  hash: string
  /** The commit (undefined when nothing changed). */
  sha: string | undefined
}

export class Vault {
  private readonly queue = new SerialQueue()
  private watcher: VaultWatcher | undefined
  private state: VaultStatus['state'] = 'starting'
  private lastError: string | undefined
  private closed = false

  private constructor(
    readonly root: string,
    readonly fs: VaultFs,
    readonly history: VaultHistory,
    readonly index: VaultIndex,
    private readonly now: () => Date,
  ) {}

  /** Open (and create if needed) a vault: git init, index, and a reconcile scan that commits edits made while we were off. */
  static async open(opts: VaultOpenOptions): Promise<Vault> {
    const now = opts.now ?? (() => new Date())
    await mkdir(opts.dir, { recursive: true })
    const st = await stat(opts.dir)
    if (!st.isDirectory()) throw new VaultError('invalid_path', 'the vault must be a folder')
    const root = await realpath(opts.dir)
    const fsLayer = new VaultFs(root, { ...(opts.platform ? { platform: opts.platform } : {}) })
    const history = new VaultHistory({ dir: root, now })
    await history.init()
    const index = VaultIndex.open(opts.indexFile ?? nodePath.join(root, '.brain', 'index.sqlite'))
    const vault = new Vault(root, fsLayer, history, index, now)
    try {
      await vault.rescan()
      vault.state = 'ready'
    } catch (err) {
      index.close()
      throw err
    }
    return vault
  }

  private async readAll(paths: string[]): Promise<IndexedFile[]> {
    const files: IndexedFile[] = []
    for (const rel of paths) {
      try {
        const f = await this.fs.read(rel)
        if (f) files.push({ rel, text: f.text, mtime: f.mtime })
      } catch {
        /* too large or vanished: left out of the index */
      }
    }
    return files
  }

  /** Reconcile the index and git with the files on disk; outside edits become one 'external' commit. */
  rescan(): Promise<{ updated: string[]; removed: string[]; sha: string | undefined }> {
    return this.queue.run(async () => {
      const files = await this.readAll(await this.fs.list())
      const { updated, removed } = this.index.sync(files)
      const pending = await this.history.pendingPaths()
      const sha = await this.history.commit(pending, 'edits outside the app', 'external')
      return { updated, removed, sha }
    })
  }

  /** Delete the index contents and build it again from the files. */
  reindex(): Promise<number> {
    return this.queue.run(async () => {
      this.state = 'indexing'
      try {
        return this.index.rebuild(await this.readAll(await this.fs.list()))
      } finally {
        this.state = 'ready'
      }
    })
  }

  /** Changed paths reported by the watcher: index them and commit them as outside edits (our own echoes are skipped). */
  handleExternal(paths: readonly string[]): Promise<{ sha: string | undefined; paths: string[] }> {
    return this.queue.run(async () => {
      const changed: string[] = []
      for (const raw of paths) {
        let rel: string
        try {
          rel = checkVaultPath(raw)
        } catch {
          continue
        }
        let f: FileRead | undefined
        try {
          f = await this.fs.read(rel)
        } catch {
          continue
        }
        if (this.fs.isSelfWrite(rel, f ? f.hash : 'deleted')) continue
        if (f) this.index.upsert({ rel, text: f.text, mtime: f.mtime })
        else this.index.remove(rel)
        changed.push(rel)
      }
      this.index.resolveLinks()
      const sha = await this.history.commit(changed, 'edits outside the app', 'external')
      return { sha, paths: changed }
    })
  }

  private check(rel: string): string {
    try {
      return checkVaultPath(rel)
    } catch (err) {
      throw toVaultError(err)
    }
  }

  private allow(actor: VaultActor, op: Parameters<typeof assertAllowed>[1], rel: string, source?: ContentSource): void {
    try {
      assertAllowed(actor, op, rel, source ? { source } : {})
    } catch (err) {
      throw toVaultError(err)
    }
  }

  /**
   * The canonical form of an already checked path (inside a queued task): the index, git and the policy only ever see
   * the real names, never an alias or a case variant of an existing folder. The policy runs again on it.
   */
  private async canon(p: string, actor: VaultActor, op: Parameters<typeof assertAllowed>[1], source?: ContentSource): Promise<string> {
    const c = await this.fs.canonical(p)
    if (c !== p) this.allow(actor, op, c, source)
    return c
  }

  private run<T>(task: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new VaultError('unavailable', 'the vault is closed'))
    return this.queue.run(async () => {
      try {
        return await task()
      } catch (err) {
        throw toVaultError(err)
      }
    })
  }

  /** Text written by anyone but you must carry readable frontmatter (or none): no anchors, nesting or oversized blocks. */
  private checkNoteText(text: string, actor: VaultActor): void {
    if (Buffer.byteLength(text, 'utf8') > VAULT_LIMITS.noteBytes) throw new VaultError('too_large', 'the note is larger than the vault allows')
    if (actor !== 'user') {
      const parsed = parseNote(text)
      if (parsed.error) throw new VaultError('invalid_note', `the note's properties are refused: ${parsed.error}`)
    }
  }

  private async commitWrite(rel: string, text: string | undefined, meta: WriteMeta): Promise<WriteResult> {
    let hash = 'deleted'
    if (text === undefined) {
      await this.fs.remove(rel)
      this.index.remove(rel)
    } else {
      hash = await this.fs.write(rel, text)
      const f = await this.fs.read(rel)
      this.index.upsert({ rel, text, mtime: f?.mtime ?? this.now() })
    }
    this.index.resolveLinks()
    const sha = await this.history.commit([rel], meta.tool, actorLabel(meta.actor) as CommitActor)
    return { path: rel, hash, sha }
  }

  /** The note at `rel` as `actor` may see it. */
  async read(rel: string, actor: VaultActor = 'user'): Promise<{ text: string; hash: string; note: Note } | undefined> {
    const p = this.check(rel)
    this.allow(actor, 'read', p)
    return this.run(async () => {
      const c = await this.canon(p, actor, 'read')
      const f = await this.fs.read(c)
      if (!f) return undefined
      if (this.index.hashOf(c) !== f.hash) {
        this.index.upsert({ rel: c, text: f.text, mtime: f.mtime })
        this.index.resolveLinks()
      }
      const note = this.index.note(c)
      if (!note) return undefined
      return { text: f.text, hash: f.hash, note }
    })
  }

  /** A new note. Refused when the path (or a case variant of it) exists. */
  async create(rel: string, text: string, meta: WriteMeta): Promise<WriteResult> {
    const p = this.check(rel)
    this.allow(meta.actor, 'create', p, meta.source)
    this.checkNoteText(text, meta.actor)
    return this.run(async () => {
      const c = await this.canon(p, meta.actor, 'create', meta.source)
      if (await this.fs.read(c)) throw new VaultError('exists', 'a note already exists at that path')
      const twin = findCaseCollision(c, this.index.paths())
      if (twin) throw new VaultError('exists', 'a note with the same name in different case already exists')
      return this.commitWrite(c, text, meta)
    })
  }

  /**
   * Add text at the end of a note (a new line between). A missing note is created when the actor may create there
   * (today's journal on first use).
   */
  async append(rel: string, text: string, meta: WriteMeta): Promise<WriteResult> {
    const p = this.check(rel)
    if (Buffer.byteLength(text, 'utf8') > VAULT_LIMITS.writeBytes) return Promise.reject(new VaultError('too_large', 'the text is too long'))
    return this.run(async () => {
      const c = await this.fs.canonical(p)
      const f = await this.fs.read(c)
      if (!f) {
        this.allow(meta.actor, 'create', p, meta.source)
        this.allow(meta.actor, 'create', c, meta.source)
        this.checkNoteText(text, meta.actor)
        return this.commitWrite(c, text, meta)
      }
      this.allow(meta.actor, 'append', p, meta.source)
      this.allow(meta.actor, 'append', c, meta.source)
      const eol = f.text.includes('\r\n') ? '\r\n' : '\n'
      const add = text.replace(/\r?\n/g, eol)
      const sep = f.text.length === 0 || f.text.endsWith('\n') ? '' : eol
      const next = f.text + sep + add + (add.endsWith(eol) ? '' : eol)
      this.checkNoteText(next, 'user') // the existing frontmatter is not the appender's to judge; size still counts
      return this.commitWrite(c, next, meta)
    })
  }

  /**
   * str_replace: `oldText` must occur exactly once in the note; it becomes `newText`. `baseHash` (optional) must match
   * the file as it is now.
   */
  async replace(rel: string, oldText: string, newText: string, meta: WriteMeta, baseHash?: string): Promise<WriteResult> {
    const p = this.check(rel)
    this.allow(meta.actor, 'replace', p, meta.source)
    if (!oldText) return Promise.reject(new VaultError('no_match', 'the text to replace is empty'))
    if (Buffer.byteLength(newText, 'utf8') > VAULT_LIMITS.writeBytes) return Promise.reject(new VaultError('too_large', 'the text is too long'))
    return this.run(async () => {
      const c = await this.canon(p, meta.actor, 'replace', meta.source)
      const f = await this.fs.read(c)
      if (!f) throw new VaultError('not_found', 'no note at that path')
      if (baseHash !== undefined && baseHash !== f.hash) throw new VaultError('conflict', 'the note changed since it was read')
      const eol = f.text.includes('\r\n') ? '\r\n' : '\n'
      const find = oldText.replace(/\r?\n/g, eol)
      const first = f.text.indexOf(find)
      if (first < 0) throw new VaultError('no_match', 'the text to replace is not in the note')
      if (f.text.indexOf(find, first + 1) >= 0) throw new VaultError('ambiguous_match', 'the text to replace occurs more than once')
      const next = f.text.slice(0, first) + newText.replace(/\r?\n/g, eol) + f.text.slice(first + find.length)
      this.checkNoteText(next, meta.actor)
      return this.commitWrite(c, next, meta)
    })
  }

  /** A whole-file save from the editor. Refused (conflict) when the file is no longer `baseHash`. */
  async save(rel: string, text: string, baseHash: string, meta: WriteMeta): Promise<WriteResult> {
    const p = this.check(rel)
    this.allow(meta.actor, 'overwrite', p, meta.source)
    this.checkNoteText(text, meta.actor)
    return this.run(async () => {
      const c = await this.canon(p, meta.actor, 'overwrite', meta.source)
      const f = await this.fs.read(c)
      if (!f) throw new VaultError('not_found', 'no note at that path')
      if (f.hash !== baseHash) throw new VaultError('conflict', 'the note changed since it was opened')
      return this.commitWrite(c, text, meta)
    })
  }

  async remove(rel: string, meta: WriteMeta): Promise<WriteResult> {
    const p = this.check(rel)
    this.allow(meta.actor, 'delete', p, meta.source)
    return this.run(async () => {
      const c = await this.canon(p, meta.actor, 'delete', meta.source)
      if (!(await this.fs.read(c))) throw new VaultError('not_found', 'no note at that path')
      return this.commitWrite(c, undefined, meta)
    })
  }

  /** Undo a commit as a new commit (you only). Paths the policy or the jail refuses are left alone. */
  async revert(sha: string, opts: { path?: string } = {}): Promise<{ sha: string | undefined; paths: string[] }> {
    if (!/^[0-9a-f]{7,64}$/.test(sha)) return Promise.reject(new VaultError('not_found', 'not a commit id'))
    const only = opts.path !== undefined ? this.check(opts.path) : undefined
    return this.run(async () => {
      let result
      try {
        result = await this.history.revert(
          sha,
          async (rel, text) => {
            if (text === undefined) await this.fs.remove(rel)
            else await this.fs.write(rel, text)
          },
          {
            ...(only ? { path: only } : {}),
            actor: 'you',
            filter: (rel) => {
              try {
                const p = checkVaultPath(rel)
                assertAllowed('user', 'overwrite', p)
                return true
              } catch {
                return false
              }
            },
          },
        )
      } catch (err) {
        if (err instanceof VaultError) throw err
        throw new VaultError('not_found', 'no such commit')
      }
      for (const rel of result.paths) {
        const f = await this.fs.read(rel)
        if (f) this.index.upsert({ rel, text: f.text, mtime: f.mtime })
        else this.index.remove(rel)
      }
      this.index.resolveLinks()
      return result
    })
  }

  async log(opts: { path?: string; limit?: number } = {}): Promise<BrainCommit[]> {
    const path = opts.path !== undefined ? this.check(opts.path) : undefined
    return this.history.log({ ...opts, ...(path ? { path } : {}) })
  }

  async diff(sha: string, path?: string): Promise<string[]> {
    if (!/^[0-9a-f]{7,64}$/.test(sha)) return Promise.reject(new VaultError('not_found', 'not a commit id'))
    const p = path !== undefined ? this.check(path) : undefined
    return this.history.diff(sha, p).catch(() => {
      throw new VaultError('not_found', 'no such commit')
    })
  }

  status(): VaultStatus {
    const notes = this.index.db.open ? this.index.size : 0
    return {
      enabled: true,
      path: this.root.slice(0, 400),
      state: this.closed ? 'off' : this.state,
      notes,
      commits: this.history.commits,
      lastCommitAt: this.history.lastCommitAt,
      index: { notes, updatedAt: this.index.updatedAt, state: this.state === 'indexing' ? 'building' : 'ready' },
      ...(this.lastError ? { error: this.lastError } : {}),
    }
  }

  /** Watch for outside edits until close(). */
  watch(opts: { debounceMs?: number; onChanged?: () => void; onError?: (err: unknown) => void } = {}): void {
    if (this.watcher || this.closed) return
    const after = (): void => opts.onChanged?.()
    this.watcher = new VaultWatcher({
      root: this.root,
      ...(opts.debounceMs !== undefined ? { debounceMs: opts.debounceMs } : {}),
      onChange: async (paths) => {
        await this.handleExternal(paths)
        after()
      },
      onRescan: async () => {
        await this.rescan()
        after()
      },
      onError: (err) => {
        this.lastError = 'watching the vault folder failed'
        opts.onError?.(err)
      },
    })
    this.watcher.start()
  }

  /** The watcher, for tests that want to flush it. */
  get activeWatcher(): VaultWatcher | undefined {
    return this.watcher
  }

  /** Stop the watcher, finish queued writes, close the index (before anyone removes the folder). Never throws. */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.watcher?.stop()
    this.watcher = undefined
    await this.queue.idle().catch(() => undefined)
    this.index.close()
  }
}

/** Remove a vault folder created by a test (index closed first). Exported for tests only. */
export async function removeVaultDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}
