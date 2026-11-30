import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import * as nodePath from 'node:path'
import Database from 'better-sqlite3'
import { parseWikiLinks, resolveLink, type Note, type NoteBacklink } from '@ai-assistant/shared'
import { parseNote, toNote } from './frontmatter'

/**
 * The vault's derived index (plan phase 5, ADR 0004 point 1): <vault>/.brain/index.sqlite, its own better-sqlite3
 * connection (never the ops database), git-ignored, and safe to delete: rebuild() recreates it from the files. It holds
 * the notes (metadata and body), their [[links]] resolved to paths, and an FTS5 table for search.ts.
 * Updates are incremental by content hash. Close it before removing its folder (Windows keeps the file locked).
 */

export const INDEX_SCHEMA_VERSION = 1
/** How much of the body notes() carries per note (the full body comes from note()). */
export const LIST_BODY_CHARS = 2_000

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

export interface IndexedFile {
  rel: string
  text: string
  mtime: Date
}

interface NoteRow {
  rowid: number
  path: string
  hash: string
  note: string
  body: string
}

export class VaultIndex {
  readonly db: Database.Database
  private linksDirty = true
  private lastUpdate: string | null = null

  private constructor(db: Database.Database) {
    this.db = db
  }

  /** Open (or create) the index file. ':memory:' works for tests. A file from another schema version is rebuilt empty. */
  static open(file: string): VaultIndex {
    if (file !== ':memory:') mkdirSync(nodePath.dirname(file), { recursive: true })
    const db = new Database(file)
    try {
      db.pragma('journal_mode = WAL')
      db.pragma('synchronous = NORMAL')
      const idx = new VaultIndex(db)
      idx.migrate()
      return idx
    } catch (err) {
      db.close()
      throw err
    }
  }

  private migrate(): void {
    this.db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string } | undefined
    if (row && Number(row.value) === INDEX_SCHEMA_VERSION) return
    this.db.exec(`
      DROP TABLE IF EXISTS fts;
      DROP TABLE IF EXISTS links;
      DROP TABLE IF EXISTS notes;
      CREATE TABLE notes (
        rowid INTEGER PRIMARY KEY,
        path TEXT NOT NULL UNIQUE,
        hash TEXT NOT NULL,
        note TEXT NOT NULL,
        body TEXT NOT NULL,
        title TEXT NOT NULL,
        layer TEXT NOT NULL,
        status TEXT NOT NULL,
        importance INTEGER NOT NULL,
        sensitivity TEXT NOT NULL,
        quarantined INTEGER NOT NULL,
        updated TEXT NOT NULL,
        aliases TEXT NOT NULL
      );
      CREATE TABLE links (src TEXT NOT NULL, target TEXT NOT NULL, dst TEXT, context TEXT NOT NULL);
      CREATE INDEX links_src ON links(src);
      CREATE INDEX links_dst ON links(dst);
      CREATE VIRTUAL TABLE fts USING fts5(title, aliases, tags, headings, body, tokenize = 'porter unicode61 remove_diacritics 2');
    `)
    this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").run(String(INDEX_SCHEMA_VERSION))
  }

  close(): void {
    if (this.db.open) this.db.close()
  }

  /** The stored hash of a note, or undefined when it is not indexed. */
  hashOf(rel: string): string | undefined {
    return (this.db.prepare('SELECT hash FROM notes WHERE path = ?').get(rel) as { hash: string } | undefined)?.hash
  }

  paths(): string[] {
    return (this.db.prepare('SELECT path FROM notes ORDER BY path').all() as { path: string }[]).map((r) => r.path)
  }

  get size(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM notes').get() as { n: number }).n
  }

  get updatedAt(): string | null {
    return this.lastUpdate
  }

  /** Index one file. Returns false when its hash is unchanged (nothing to do). */
  upsert(file: IndexedFile): boolean {
    const hash = sha256(file.text)
    if (this.hashOf(file.rel) === hash) return false
    const parsed = parseNote(file.text)
    const note = toNote(file.rel, parsed, { hash, mtime: file.mtime })
    const { body, ...meta } = note
    const headings = [...body.matchAll(/^#{1,6}[ \t]+(.+)$/gm)].map((m) => m[1]).join('\n')
    const links = parseWikiLinks(body)
    const lines = body.split(/\r?\n/)
    const lineAt = (offset: number): string => {
      let pos = 0
      for (const l of lines) {
        if (offset <= pos + l.length) return l
        pos += l.length + 1
      }
      return ''
    }
    const tx = this.db.transaction(() => {
      const existing = this.db.prepare('SELECT rowid FROM notes WHERE path = ?').get(file.rel) as { rowid: number } | undefined
      if (existing) {
        this.db.prepare('DELETE FROM fts WHERE rowid = ?').run(existing.rowid)
        this.db.prepare('DELETE FROM notes WHERE rowid = ?').run(existing.rowid)
      }
      const info = this.db
        .prepare(
          `INSERT INTO notes (path, hash, note, body, title, layer, status, importance, sensitivity, quarantined, updated, aliases)
           VALUES (@path, @hash, @note, @body, @title, @layer, @status, @importance, @sensitivity, @quarantined, @updated, @aliases)`,
        )
        .run({
          path: file.rel,
          hash,
          note: JSON.stringify(meta),
          body,
          title: note.title,
          layer: note.layer,
          status: note.status,
          importance: note.importance,
          sensitivity: note.sensitivity,
          quarantined: note.quarantined ? 1 : 0,
          updated: note.updated,
          aliases: JSON.stringify(note.aliases ?? []),
        })
      this.db
        .prepare('INSERT INTO fts (rowid, title, aliases, tags, headings, body) VALUES (?, ?, ?, ?, ?, ?)')
        .run(info.lastInsertRowid, note.title, (note.aliases ?? []).join(' '), note.tags.join(' '), headings, body)
      this.db.prepare('DELETE FROM links WHERE src = ?').run(file.rel)
      const ins = this.db.prepare('INSERT INTO links (src, target, dst, context) VALUES (?, ?, NULL, ?)')
      for (const l of links) ins.run(file.rel, l.target, lineAt(l.index).trim().slice(0, 400))
    })
    tx()
    this.linksDirty = true
    this.touch()
    return true
  }

  /** Drop a note (deleted or moved away). Returns false when it was not indexed. */
  remove(rel: string): boolean {
    const row = this.db.prepare('SELECT rowid FROM notes WHERE path = ?').get(rel) as { rowid: number } | undefined
    if (!row) return false
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM fts WHERE rowid = ?').run(row.rowid)
      this.db.prepare('DELETE FROM notes WHERE rowid = ?').run(row.rowid)
      this.db.prepare('DELETE FROM links WHERE src = ?').run(rel)
    })()
    this.linksDirty = true
    this.touch()
    return true
  }

  /**
   * Bring the index in line with `files` (the vault as it is on disk): upsert what changed, remove what is gone.
   * Returns what changed.
   */
  sync(files: Iterable<IndexedFile>): { updated: string[]; removed: string[] } {
    const seen = new Set<string>()
    const updated: string[] = []
    for (const f of files) {
      seen.add(f.rel)
      if (this.upsert(f)) updated.push(f.rel)
    }
    const removed: string[] = []
    for (const p of this.paths()) if (!seen.has(p) && this.remove(p)) removed.push(p)
    this.resolveLinks()
    return { updated, removed }
  }

  /** Empty the index and index `files` again from scratch. */
  rebuild(files: Iterable<IndexedFile>): number {
    this.db.exec('DELETE FROM fts; DELETE FROM links; DELETE FROM notes;')
    let n = 0
    for (const f of files) {
      this.upsert(f)
      n++
    }
    this.resolveLinks()
    return n
  }

  private touch(): void {
    this.lastUpdate = new Date().toISOString()
  }

  /** Resolve every link target to a note path (after a batch of changes; cheap for a few thousand notes). */
  resolveLinks(): void {
    if (!this.linksDirty) return
    const paths = this.paths()
    const aliases = new Map<string, string>()
    for (const r of this.db.prepare('SELECT path, aliases FROM notes ORDER BY path').all() as { path: string; aliases: string }[]) {
      for (const a of JSON.parse(r.aliases) as string[]) {
        const key = a.normalize('NFC').toLowerCase()
        if (!aliases.has(key)) aliases.set(key, r.path)
      }
    }
    const rows = this.db.prepare('SELECT rowid, src, target FROM links').all() as { rowid: number; src: string; target: string }[]
    const upd = this.db.prepare('UPDATE links SET dst = ? WHERE rowid = ?')
    this.db.transaction(() => {
      for (const r of rows) upd.run(resolveLink(r.target, paths, { fromPath: r.src, aliases }) ?? null, r.rowid)
    })()
    this.linksDirty = false
  }

  private rowToNote(r: NoteRow, truncate: boolean): Note {
    const meta = JSON.parse(r.note) as Omit<Note, 'body'>
    const cut = truncate && r.body.length > LIST_BODY_CHARS
    return { ...meta, body: cut ? r.body.slice(0, LIST_BODY_CHARS) : r.body, ...(cut ? { bodyTruncated: true } : {}), links: this.outgoing(r.path) }
  }

  /** One note, whole body, with its resolved outgoing links. */
  note(rel: string): Note | undefined {
    this.resolveLinks()
    const r = this.db.prepare('SELECT rowid, path, hash, note, body FROM notes WHERE path = ?').get(rel) as NoteRow | undefined
    return r ? this.rowToNote(r, false) : undefined
  }

  /** Every note (body cut to LIST_BODY_CHARS, bodyTruncated set), by path. */
  notes(): Note[] {
    this.resolveLinks()
    const rows = this.db.prepare('SELECT rowid, path, hash, note, body FROM notes ORDER BY path').all() as NoteRow[]
    return rows.map((r) => this.rowToNote(r, true))
  }

  /** Resolved outgoing links of a note (unique paths, in order of first appearance). */
  outgoing(rel: string): string[] {
    this.resolveLinks()
    const rows = this.db.prepare('SELECT dst FROM links WHERE src = ? AND dst IS NOT NULL ORDER BY rowid').all(rel) as { dst: string }[]
    return [...new Set(rows.map((r) => r.dst))].filter((d) => d !== rel)
  }

  /** The notes linking to `rel`, with the line around the first link (at most 500). */
  backlinks(rel: string): NoteBacklink[] {
    this.resolveLinks()
    const rows = this.db
      .prepare(
        `SELECT l.src AS path, n.title AS title, l.context AS context FROM links l JOIN notes n ON n.path = l.src
         WHERE l.dst = ? AND l.src <> ? ORDER BY l.src, l.rowid`,
      )
      .all(rel, rel) as NoteBacklink[]
    const seen = new Set<string>()
    const out: NoteBacklink[] = []
    for (const r of rows) {
      if (seen.has(r.path)) continue
      seen.add(r.path)
      out.push({ path: r.path, title: r.title, context: r.context.slice(0, 400) })
      if (out.length >= 500) break
    }
    return out
  }

  /** Link targets nobody resolves (for a lint view). */
  unresolved(): { src: string; target: string }[] {
    this.resolveLinks()
    return this.db.prepare('SELECT src, target FROM links WHERE dst IS NULL ORDER BY src, rowid').all() as { src: string; target: string }[]
  }
}
