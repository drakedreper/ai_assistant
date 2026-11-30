/**
 * The Reader gist cache (plan phase 6): what the tool-less Reader wrote about a mail thread, keyed by provider, thread id
 * and thread version, so an unchanged thread is never sent to Claude twice.
 *
 * Where it lives, on purpose: IN MEMORY only. A gist is text derived from mail, and mail-derived text may exist only in
 * comms.cache and declared places (critique issue 1); keeping it out of SQLite means it is never in the database, a
 * backup, a log or the snapshot replay. A restart forgets it (the next mail_search reads again, within the Reader budget).
 * Retention: at most 14 days per entry and at most 500 entries (oldest out first). A sign-out clears that provider
 * (CommsService.onDropped). Bodies are never stored: only the bounded, schema-validated Reader output.
 */
export type GistProvider = 'google' | 'microsoft'

export interface CachedGist<T> {
  version: string
  at: number
  value: T
}

export const GIST_CACHE_LIMITS = { maxAgeMs: 14 * 86_400_000, maxEntries: 500 } as const

export const providerOf = (threadId: string): GistProvider | undefined => (threadId.startsWith('g:') ? 'google' : threadId.startsWith('m:') ? 'microsoft' : undefined)

export class ReaderGistCache<T> {
  private readonly map = new Map<string, CachedGist<T>>()

  constructor(
    private readonly clock: () => number,
    private readonly limits: { maxAgeMs: number; maxEntries: number } = GIST_CACHE_LIMITS,
  ) {}

  /** The cached value for this exact version, or undefined (a changed thread or an old entry is a miss). */
  get(threadId: string, version: string | undefined): T | undefined {
    if (!version) return undefined
    const e = this.map.get(threadId)
    if (!e) return undefined
    if (e.version !== version || this.clock() - e.at > this.limits.maxAgeMs) {
      this.map.delete(threadId)
      return undefined
    }
    return e.value
  }

  set(threadId: string, version: string | undefined, value: T): void {
    if (!version || !providerOf(threadId)) return
    this.map.delete(threadId)
    this.map.set(threadId, { version, at: this.clock(), value })
    while (this.map.size > this.limits.maxEntries) {
      const oldest = this.map.keys().next().value
      if (oldest === undefined) break
      this.map.delete(oldest)
    }
  }

  /** Forget one provider (sign-out), or everything. */
  clear(provider?: GistProvider): void {
    if (!provider) {
      this.map.clear()
      return
    }
    for (const id of [...this.map.keys()]) if (providerOf(id) === provider) this.map.delete(id)
  }

  get size(): number {
    return this.map.size
  }
}
