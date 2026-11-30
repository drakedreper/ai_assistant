import { dateOnly, journalPath } from '@ai-assistant/shared/fixtures'
import type { VaultActor } from './policy'
import { VaultError, type Vault, type WriteResult } from './vaultFs'

/**
 * The daily journal (episodic layer, plan phase 5): append-only for the assistant and jobs. One entry is one bullet with
 * the local time; the lines of a multi-line entry are indented under it, so an entry can never become a heading or a
 * frontmatter fence, and it always lands in TODAY's note (the path comes from the clock, never from the text).
 */

/** Largest single journal entry (characters). */
export const JOURNAL_ENTRY_MAX = 10_000

const pad = (n: number): string => String(n).padStart(2, '0')

export function todayJournalPath(now: Date): string {
  return journalPath(now)
}

/** "- HH:MM first line" with every further line indented by two spaces. */
export function journalEntry(text: string, now: Date): string {
  const lines = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trimEnd())
  while (lines.length && !lines[lines.length - 1]) lines.pop()
  return `- ${pad(now.getHours())}:${pad(now.getMinutes())} ${lines.map((l, i) => (i === 0 ? l.trim() : `  ${l}`)).join('\n')}\n`
}

/** Append one entry to today's journal, creating the note (with its date heading) on first use. */
export async function appendJournal(vault: Vault, text: string, opts: { actor: VaultActor; now: Date; tool: string }): Promise<WriteResult> {
  const clean = text.trim()
  if (!clean) throw new VaultError('no_match', 'nothing to append')
  if (clean.length > JOURNAL_ENTRY_MAX) throw new VaultError('too_large', 'the entry is too long for one journal line')
  const path = todayJournalPath(opts.now)
  const entry = journalEntry(clean, opts.now)
  const meta = { actor: opts.actor, tool: opts.tool }
  const existing = await vault.read(path, opts.actor)
  if (!existing) {
    try {
      return await vault.create(path, `# ${dateOnly(opts.now)}\n\n${entry}`, meta)
    } catch (err) {
      if ((err as { code?: string }).code !== 'exists') throw err
    }
  }
  return vault.append(path, entry, meta)
}
