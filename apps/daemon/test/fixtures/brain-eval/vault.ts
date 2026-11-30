import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as nodePath from 'node:path'
import { buildSnapshot } from '@ai-assistant/shared/fixtures'
import type { Note } from '@ai-assistant/shared'
import { serializeNote, type FmValue } from '../../../src/brain/frontmatter'

/** The fixed "now" the fixture vault is built for (the fixture notes are dated relative to it). */
export const FIXTURE_NOW = new Date('2026-11-30T10:00:00Z')

/** A fresh temporary folder (realpath, so comparisons with the vault root hold on Windows short names and macOS /private). */
export function tempDir(prefix = 'mira-brain-'): string {
  return realpathSync(mkdtempSync(nodePath.join(tmpdir(), prefix)))
}

export function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

/** The markdown file for a fixture note: flat frontmatter plus its body. */
export function noteFile(n: Note): string {
  const data = new Map<string, FmValue>([
    ['id', n.id],
    ['title', n.title],
    ['type', n.type],
    ['status', n.status],
    ['importance', n.importance],
    ['confidence', n.confidence],
    ['provenance', n.provenance],
    ['sensitivity', n.sensitivity],
    ['tags', n.tags],
    ['created', n.created],
    ['updated', n.updated],
  ])
  if (n.supersededBy) data.set('supersededBy', n.supersededBy)
  return serializeNote({ data, body: n.body })
}

/** Write every fixture note into `dir` (the paths are the fixtures' own). Returns the notes. */
export function writeFixtureVault(dir: string, now: Date = FIXTURE_NOW): Note[] {
  const notes = buildSnapshot(now).notes
  for (const n of notes) {
    const file = nodePath.join(dir, ...n.path.split('/'))
    mkdirSync(nodePath.dirname(file), { recursive: true })
    writeFileSync(file, noteFile(n), 'utf8')
  }
  return notes
}
