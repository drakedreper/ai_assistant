import * as fs from 'node:fs'

/**
 * Watches the vault for edits made outside the app (Obsidian, VS Code, a sync tool) and hands the changed note paths to
 * the vault service in debounced batches (plan phase 5). Node's recursive fs.watch (Windows, macOS, and Linux since
 * Node 20). Hidden paths (.git, .brain, the atomic-write temp files) and non-markdown files are ignored; an event without
 * a file name, or a folder event (a rename or delete of a whole folder), asks for a full rescan instead.
 * The reconcile scan at start belongs to the vault service (Vault.open), not to the watcher.
 */

export interface WatcherOptions {
  /** The vault folder (absolute). */
  root: string
  /** Changed vault-relative note paths (forward slashes), unique, sorted. */
  onChange: (paths: string[]) => void | Promise<void>
  /** Something changed that a file list cannot describe: reconcile the whole vault. */
  onRescan: () => void | Promise<void>
  onError?: (err: unknown) => void
  debounceMs?: number
  /** Injected for tests. */
  watch?: typeof fs.watch
}

/** What a raw fs.watch file name means: a note path, a reason to rescan, or nothing. Exported for tests. */
export function classifyWatchName(name: string | Buffer | null | undefined): { kind: 'note'; path: string } | { kind: 'rescan' } | { kind: 'ignore' } {
  if (name === null || name === undefined) return { kind: 'rescan' }
  const rel = (typeof name === 'string' ? name : name.toString('utf8')).replace(/\\/g, '/').normalize('NFC')
  if (!rel || rel.split('/').some((s) => s.startsWith('.') || s === '')) return { kind: 'ignore' }
  if (rel.toLowerCase().endsWith('.md')) return rel.endsWith('.md') ? { kind: 'note', path: rel } : { kind: 'ignore' }
  // No extension at all: most likely a folder (renamed, removed, moved in). Anything else (images, .tmp): ignore.
  const last = rel.slice(rel.lastIndexOf('/') + 1)
  return last.includes('.') ? { kind: 'ignore' } : { kind: 'rescan' }
}

export class VaultWatcher {
  private watcher: fs.FSWatcher | undefined
  private timer: NodeJS.Timeout | undefined
  private pending = new Set<string>()
  private rescan = false
  private running: Promise<void> = Promise.resolve()
  private stopped = false

  constructor(private readonly opts: WatcherOptions) {}

  start(): void {
    if (this.watcher || this.stopped) return
    const watch = this.opts.watch ?? fs.watch
    this.watcher = watch(this.opts.root, { recursive: true, persistent: false }, (_event, name) => this.onEvent(name))
    this.watcher.on('error', (err) => this.opts.onError?.(err))
  }

  private onEvent(name: string | Buffer | null): void {
    if (this.stopped) return
    const c = classifyWatchName(name)
    if (c.kind === 'ignore') return
    if (c.kind === 'rescan') this.rescan = true
    else this.pending.add(c.path)
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => this.flush(), this.opts.debounceMs ?? 250)
    this.timer.unref?.()
  }

  /** Deliver what is pending now (tests and stop() use it). Batches never overlap. */
  flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    const paths = [...this.pending].sort()
    const rescan = this.rescan
    this.pending.clear()
    this.rescan = false
    if (!rescan && paths.length === 0) return this.running
    this.running = this.running.then(async () => {
      if (this.stopped) return
      try {
        if (rescan) await this.opts.onRescan()
        else await this.opts.onChange(paths)
      } catch (err) {
        this.opts.onError?.(err)
      }
    })
    return this.running
  }

  /** Stop watching; waits for a batch in progress. Never throws. */
  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    try {
      this.watcher?.close()
    } catch {
      /* already closed */
    }
    this.watcher = undefined
    await this.running.catch(() => undefined)
  }
}
