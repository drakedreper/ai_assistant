import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect } from 'vitest'
import type { FeatureToolBinding } from '../src/features'
import { json, makeDaemon, type TestDaemon } from './helpers'

/** Helpers for the *.blind.test.ts vault tests. Written from the contracts only (packages/shared, the design JSON). */

export const CANARY = 'BLIND-CANARY-7f3a91c4-vault-text'

/** The vault layout of ADR 0004 with one note per layer, plus the app-owned and immutable folders. */
export const BASE_VAULT: Record<string, string> = {
  '00-core/identity.md': '---\ntitle: Identity\n---\nCore identity text.\n',
  '10-strategy/q4.md': '---\ntitle: Q4\n---\nStrategy text.\n',
  '20-journal/2026/2026-11-02.md': '# 2026-11-02\n\n- first line\n',
  '30-knowledge/alpha.md': '---\ntitle: Alpha\n---\nAlpha body with [[beta]].\n',
  '30-knowledge/beta.md': '---\ntitle: Beta\n---\nBeta body.\n',
  '40-projects/p.md': '---\ntitle: P\n---\nProject body.\n',
  '50-inbox/old.md': 'An old capture.\n',
  'raw/source.md': 'Immutable raw source.\n',
  'secondbrain/ext.md': 'Read-only federated note.\n',
  '_system/template.md': 'App-owned template.\n',
}

export interface VaultDaemon extends TestDaemon {
  vaultDir: string
}

export async function vaultDaemon(files: Record<string, string> = BASE_VAULT, extra: Parameters<typeof makeDaemon>[0] = {}): Promise<VaultDaemon> {
  const d = await makeDaemon({ ...extra, brain: { enabled: true, vault: files, ...(extra.brain ?? {}) } })
  if (!d.vaultDir) throw new Error('makeDaemon did not give a vault folder')
  return d as VaultDaemon
}

export function q(params: Record<string, string | number | undefined>): string {
  const u = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.set(k, String(v))
  return u.toString()
}

export const notePath = (p: string): string => `/api/brain/note?${q({ path: p })}`

export const sha256 = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex')

/** Every file under `dir` (relative, forward slashes) mapped to its content hash, without .git and .brain (the app's own). */
export function tree(dir: string, skip: readonly string[] = ['.git', '.brain']): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (rel: string): void => {
    for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (!rel && skip.includes(e.name)) continue
      if (e.isDirectory()) walk(r)
      else out[r] = e.isSymbolicLink() ? 'symlink' : sha256(readFileSync(join(dir, r)))
    }
  }
  walk('')
  return out
}

/** A refusal is a client error: never a success, never a crash. */
export async function expectRefused(res: Response, label = ''): Promise<void> {
  const text = await res.clone().text()
  expect(res.status, `${label} expected a 4xx refusal, got ${res.status}: ${text.slice(0, 200)}`).toBeGreaterThanOrEqual(400)
  expect(res.status, `${label} must not be a server error: ${text.slice(0, 200)}`).toBeLessThan(500)
}

export async function getNote(d: TestDaemon, path: string): Promise<{ hash: string; body: string; res: Response }> {
  const res = await d.call(notePath(path))
  expect(res.status).toBe(200)
  const j = await json<{ hash: string; note: { body: string } }>(res.clone())
  return { hash: j.hash, body: j.note.body, res }
}

/** The tool bindings the feature offers the lane (only while it is on). */
export function brainTool(d: TestDaemon, name: string): FeatureToolBinding {
  const t = d.laneExtras.featureTools.find((b) => b.spec.name === name)
  if (!t) throw new Error(`tool ${name} is not offered by the vault feature`)
  return t
}

/** Run a tool; a refusal may be a thrown error or an isError result: both count as refused. */
export async function runTool(d: TestDaemon, name: string, input: unknown): Promise<{ refused: boolean; text: string }> {
  try {
    const r = await brainTool(d, name).handler(input)
    return { refused: r.isError === true, text: r.text }
  } catch (e) {
    return { refused: true, text: e instanceof Error ? e.message : String(e) }
  }
}

/** A folder next to the vault that must never be touched; returns its path and a cleanup. */
export function makeOutside(files: Record<string, string> = { 'secret.md': `${CANARY}-outside-secret\n` }): { dir: string; cleanup: () => void } {
  const dir = join(tmpdir(), `vault-outside-${process.pid}-${Math.random().toString(16).slice(2)}`)
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), text, 'utf8')
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** Create a symlink (a junction for a folder on Windows). Returns false when the platform refuses (no privilege). */
export function tryLink(target: string, link: string, kind: 'dir' | 'file'): boolean {
  try {
    mkdirSync(dirname(link), { recursive: true })
    symlinkSync(target, link, kind === 'dir' ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file')
    return existsSync(link) || lstatSync(link).isSymbolicLink()
  } catch {
    return false
  }
}
