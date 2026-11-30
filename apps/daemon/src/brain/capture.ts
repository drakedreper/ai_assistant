import { randomBytes } from 'node:crypto'
import { VAULT_LAYER_FOLDERS } from '@ai-assistant/shared'
import { serializeNote, type FmValue } from './frontmatter'
import { QUARANTINE_FOLDER } from './paths'
import type { VaultActor } from './policy'
import type { Vault, WriteResult } from './vaultFs'

/**
 * Captures into the inbox layer (plan phase 5, ADR 0004 point 5): a raw thought from chat, the hotkey or voice lands as a
 * NEW file in 50-inbox; text from mail lands in 50-inbox/_quarantine (untrusted: never in Claude's context until you file
 * it). The file name is a timestamp and random hex, never built from the text or the ref, and a capture never touches an
 * existing file (Vault.create refuses an existing path, and the random part makes two equal captures two files).
 */

export type CaptureSource = 'chat' | 'mail' | 'hotkey' | 'voice' | 'tool'

/** Largest capture (the CaptureRequest contract). */
export const CAPTURE_MAX_CHARS = 20_000

const pad = (n: number): string => String(n).padStart(2, '0')

/** The new file's vault path: <inbox or quarantine>/YYYY-MM-DD-HHMMSS-<hex>.md (local time). */
export function capturePath(source: CaptureSource, now: Date, rand: string = randomBytes(4).toString('hex')): string {
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  const folder = source === 'mail' ? QUARANTINE_FOLDER : VAULT_LAYER_FOLDERS.inbox
  return `${folder}/${stamp}-${rand.replace(/[^0-9a-f]/g, '').slice(0, 16) || '0'}.md`
}

/** A ref (chat message id, mail thread id) reduced to a safe token for the frontmatter, or undefined. */
export function cleanRef(ref: string | undefined): string | undefined {
  const r = (ref ?? '').replace(/[^A-Za-z0-9._:@-]/g, '').slice(0, 120)
  return r || undefined
}

/** The capture file: our own frontmatter first (so text that starts with "---" stays body), then the text as given. */
export function captureText(text: string, opts: { source: CaptureSource; ref?: string; actor: VaultActor; now: Date }): string {
  const data = new Map<string, FmValue>([
    ['type', 'source'],
    ['provenance', opts.actor === 'user' ? 'user' : 'assistant'],
    ['capture', opts.source],
    ['created', opts.now.toISOString()],
  ])
  const ref = cleanRef(opts.ref)
  if (ref) data.set('ref', ref)
  if (opts.source === 'mail') data.set('untrusted', true)
  const body = text.replace(/\r\n/g, '\n')
  return serializeNote({ data, body: body.endsWith('\n') ? body : `${body}\n` })
}

/** Write one capture as a new file. Mail goes to the quarantine with the 'mail' content source (policy.ts). */
export async function writeCapture(vault: Vault, input: { text: string; source: CaptureSource; ref?: string; actor: VaultActor; now: Date; tool: string }): Promise<WriteResult> {
  const text = captureText(input.text, { source: input.source, actor: input.actor, now: input.now, ...(input.ref !== undefined ? { ref: input.ref } : {}) })
  const meta = { actor: input.actor, tool: input.tool, source: input.source === 'mail' ? ('mail' as const) : ('trusted' as const) }
  // A clash of the random part is astronomically unlikely; one retry with a new name covers it.
  try {
    return await vault.create(capturePath(input.source, input.now), text, meta)
  } catch (err) {
    if ((err as { code?: string }).code !== 'exists') throw err
    return vault.create(capturePath(input.source, input.now), text, meta)
  }
}
