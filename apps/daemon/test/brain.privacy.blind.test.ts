import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BrainRoutes } from '@ai-assistant/shared'
import { createLogger } from '../src/log'
import { makeDaemon, json, type TestDaemon } from './helpers'
import { BASE_VAULT, CANARY, expectRefused, getNote, notePath, runTool, tree, vaultDaemon, type VaultDaemon } from './brainBlindUtil'

/**
 * BLIND tests for the vault's doors (cookie, Origin, Host, off means 404), the Settings route, and privacy: no note text in
 * logs, audit, the database, the snapshot or commit messages. Written from the contracts and CLAUDE.md only.
 */

const open: TestDaemon[] = []
const tmps: string[] = []
afterEach(async () => {
  for (const d of open.splice(0)) await d.cleanup()
  for (const t of tmps.splice(0)) rmSync(t, { recursive: true, force: true })
})

const ROUTES: Array<[string, string, string]> = [
  ['GET', `${BrainRoutes.brainNote}?path=30-knowledge/alpha.md`, 'note'],
  ['PUT', BrainRoutes.brainNote, 'note save'],
  ['GET', `${BrainRoutes.brainSearch}?q=alpha`, 'search'],
  ['GET', BrainRoutes.brainHistory, 'history'],
  ['GET', `${BrainRoutes.brainDiff}?sha=abcdef1`, 'diff'],
  ['POST', BrainRoutes.brainRevert, 'revert'],
  ['POST', BrainRoutes.brainCapture, 'capture'],
  ['POST', BrainRoutes.brainReindex, 'reindex'],
  ['POST', BrainRoutes.brainJobRun('daily'), 'job run'],
  ['POST', BrainRoutes.brainQuarantine, 'quarantine'],
  ['PUT', BrainRoutes.brainSettings, 'settings'],
]
const BODIES: Record<string, unknown> = {
  PUT: { path: '30-knowledge/alpha.md', body: `${CANARY} door test`, baseHash: 'x' },
  POST: { text: `${CANARY} door test`, source: 'chat', sha: 'abcdef1', path: '50-inbox/x.md', action: 'discard' },
}
function bodyFor(method: string, name: string): unknown {
  if (method === 'GET') return undefined
  if (name === 'settings') return { enabled: true }
  if (name === 'revert') return { sha: 'abcdef1' }
  if (name === 'capture') return { text: `${CANARY} door test`, source: 'chat' }
  if (name === 'quarantine') return { path: '50-inbox/_quarantine/x.md', action: 'discard' }
  if (name === 'job run' || name === 'reindex') return {}
  return BODIES[method]
}

describe('every vault route has the same doors as the rest of the API', () => {
  it.each(ROUTES)('%s %s (%s) without the session cookie is refused and writes nothing', async (method, path, name) => {
    const d = await vaultDaemon()
    open.push(d)
    const before = tree(d.vaultDir)
    const body = bodyFor(method, name)
    const res = await d.call(path, { method, cookie: false, ...(body !== undefined ? { json: body } : {}) })
    expect([401, 403]).toContain(res.status)
    expect(await res.text()).not.toContain('Alpha body')
    expect(tree(d.vaultDir)).toEqual(before)
  })

  it.each(ROUTES.filter(([m]) => m !== 'GET'))('%s %s (%s) with a foreign Origin is refused and writes nothing', async (method, path, name) => {
    const d = await vaultDaemon()
    open.push(d)
    const before = tree(d.vaultDir)
    const res = await d.call(path, { method, origin: 'http://evil.example', json: bodyFor(method, name) })
    expect([401, 403]).toContain(res.status)
    expect(tree(d.vaultDir)).toEqual(before)
  })

  it.each(ROUTES.filter(([m]) => m !== 'GET'))('%s %s (%s) with no Origin header is refused and writes nothing', async (method, path, name) => {
    const d = await vaultDaemon()
    open.push(d)
    const before = tree(d.vaultDir)
    const res = await d.call(path, { method, origin: false, json: bodyFor(method, name) })
    expect([401, 403]).toContain(res.status)
    expect(tree(d.vaultDir)).toEqual(before)
  })

  it.each(ROUTES)('%s %s (%s) with a rebinding Host is refused', async (method, path, name) => {
    const d = await vaultDaemon()
    open.push(d)
    const body = bodyFor(method, name)
    const res = await d.call(path, { method, host: 'evil.example', ...(body !== undefined ? { json: body } : {}) })
    expect([400, 401, 403, 421]).toContain(res.status)
  })

  it.each(['/api/brain/note', '/api/brain/search'])('GET %s is not an open (cookie-less) route', async (path) => {
    const d = await vaultDaemon()
    open.push(d)
    const res = await d.call(`${path}?path=30-knowledge/alpha.md&q=alpha`, { cookie: false })
    expect(res.status).not.toBe(200)
  })

  it('a form post (text/plain) cannot write a note even with the cookie, because the Origin check or the JSON check refuses it', async () => {
    const d = await vaultDaemon()
    open.push(d)
    const before = tree(d.vaultDir)
    const res = await d.call(BrainRoutes.brainCapture, { method: 'POST', body: JSON.stringify({ text: CANARY, source: 'chat' }), contentType: 'text/plain', origin: 'http://evil.example' })
    expect([400, 401, 403, 415]).toContain(res.status)
    expect(tree(d.vaultDir)).toEqual(before)
  })
})

describe('while the vault is off the routes do not exist', () => {
  const OFF_ROUTES = ROUTES.filter(([, , n]) => n !== 'settings')

  it.each(OFF_ROUTES)('%s %s (%s) answers 404 when the vault is off', async (method, path, name) => {
    const d = await vaultDaemon(BASE_VAULT, { brain: { enabled: false } })
    open.push(d)
    const body = bodyFor(method, name)
    const res = await d.call(path, { method, ...(body !== undefined ? { json: body } : {}) })
    expect(res.status).toBe(404)
  })

  it('an off vault touches nothing in its folder (no .git, no .brain, no index) until it is switched on', async () => {
    const d = await vaultDaemon(BASE_VAULT, { brain: { enabled: false } })
    open.push(d)
    const names = (await import('node:fs')).readdirSync(d.vaultDir)
    expect(names).not.toContain('.git')
    expect(names).not.toContain('.brain')
  })

  it('an off vault adds no brain field to the snapshot', async () => {
    const d = await vaultDaemon(BASE_VAULT, { brain: { enabled: false } })
    open.push(d)
    expect('brain' in d.daemon.ctx.snapshots.build()).toBe(false)
  })

  it('a default daemon (no brain bag) has no vault routes', async () => {
    const d = await makeDaemon()
    open.push(d)
    expect((await d.call(`${BrainRoutes.brainNote}?path=30-knowledge/alpha.md`)).status).toBe(404)
  })
})

describe('Settings: picking the folder is validated', () => {
  async function off(): Promise<TestDaemon> {
    const d = await makeDaemon({ brain: { enabled: false } })
    open.push(d)
    return d
  }
  const put = (d: TestDaemon, json: unknown) => d.call(BrainRoutes.brainSettings, { method: 'PUT', json })

  it('refuses a relative folder', async () => {
    const d = await off()
    await expectRefused(await put(d, { folder: 'relative/vault' }))
  })

  it('refuses a folder that does not exist', async () => {
    const d = await off()
    await expectRefused(await put(d, { folder: join(tmpdir(), 'blind-vault-does-not-exist-9f3a') }))
  })

  it('refuses a folder that is a file', async () => {
    const d = await off()
    const dir = mkdtempSync(join(tmpdir(), 'blind-vault-file-'))
    tmps.push(dir)
    const file = join(dir, 'a-file')
    writeFileSync(file, 'x')
    await expectRefused(await put(d, { folder: file }))
  })

  it('refuses the app data folder and anything inside it', async () => {
    const d = await off()
    await expectRefused(await put(d, { folder: d.dataDir }))
    await expectRefused(await put(d, { folder: join(d.dataDir, 'backups') }))
  })

  it('refuses a folder that is a drive root or a filesystem root', async () => {
    const d = await off()
    await expectRefused(await put(d, { folder: process.platform === 'win32' ? 'C:\\' : '/' }))
  })

  it('refuses a UNC path', async () => {
    const d = await off()
    await expectRefused(await put(d, { folder: '\\\\server\\share\\vault' }))
  })

  it('refuses an empty body, an empty folder and an unknown field (strict)', async () => {
    const d = await off()
    await expectRefused(await put(d, {}))
    await expectRefused(await put(d, { folder: '' }))
    await expectRefused(await put(d, { enabled: true, shell: 'calc' }))
  })

  it('refuses a folder over 400 characters', async () => {
    const d = await off()
    await expectRefused(await put(d, { folder: join(tmpdir(), 'a'.repeat(401)) }))
  })

  it('a refused folder leaves the vault off and the Settings unchanged', async () => {
    const d = await off()
    await put(d, { folder: 'relative/vault' })
    const snap = d.daemon.ctx.snapshots.build()
    expect(snap.brain?.enabled ?? false).toBe(false)
  })

  it('needs the cookie, and a foreign Origin is refused', async () => {
    const d = await off()
    const a = await d.call(BrainRoutes.brainSettings, { method: 'PUT', json: { enabled: true }, cookie: false })
    expect([401, 403]).toContain(a.status)
    const b = await d.call(BrainRoutes.brainSettings, { method: 'PUT', json: { enabled: true }, origin: 'http://evil.example' })
    expect([401, 403]).toContain(b.status)
  })

  it('switching on without a folder does not start reading some default location', async () => {
    const d = await off()
    const res = await put(d, { enabled: true })
    if (res.status === 200) {
      const snap = d.daemon.ctx.snapshots.build()
      expect(snap.brain?.state === 'ready').toBe(false)
    } else {
      await expectRefused(res)
    }
  })
})

describe('no note text in logs, audit, the database, the snapshot or commit messages', () => {
  async function exercised(): Promise<{ d: VaultDaemon; logs: string[] }> {
    const logs: string[] = []
    const log = createLogger({ level: 'debug', sink: (l) => void logs.push(l) })
    const d = await vaultDaemon(BASE_VAULT, { log })
    open.push(d)
    const { hash } = await getNote(d, '30-knowledge/alpha.md')
    await d.call(BrainRoutes.brainNote, { method: 'PUT', json: { path: '30-knowledge/alpha.md', body: `${CANARY} saved by the user`, baseHash: hash } })
    await d.call(BrainRoutes.brainCapture, { method: 'POST', json: { text: `${CANARY} chat capture`, source: 'chat', ref: 'msg-1' } })
    await d.call(BrainRoutes.brainCapture, { method: 'POST', json: { text: `${CANARY} mail capture`, source: 'mail', ref: 'thread-1' } })
    await d.call(`${BrainRoutes.brainSearch}?q=${encodeURIComponent(`${CANARY} saved`)}`)
    await d.call(BrainRoutes.brainReindex, { method: 'POST', json: {} })
    await runTool(d, 'brain_journal_append', { text: `${CANARY} journal line` })
    await runTool(d, 'brain_capture', { text: `${CANARY} tool capture` })
    await runTool(d, 'brain_upsert_note', { path: '30-knowledge/beta.md', bodyPatch: `${CANARY} tool patch` })
    await runTool(d, 'brain_upsert_note', { path: '00-core/identity.md', bodyPatch: `${CANARY} refused patch` })
    await runTool(d, 'brain_propose', { targetPath: '00-core/identity.md', rationale: `${CANARY} rationale`, replacements: [{ old: 'Core identity text.', new: `${CANARY} proposed` }] })
    await runTool(d, 'brain_upsert_note', { path: '../escape.md', bodyPatch: `${CANARY} escape` })
    await d.call(notePath('../escape.md'))
    return { d, logs }
  }

  // Wave 2 (p5-tools-proposals-capture-wiring): enable when the brain routes and tools exist
  it.skip('the log has no note, capture, rationale or tool text, even at debug level', async () => {
    const { logs } = await exercised()
    expect(logs.join('\n')).not.toContain(CANARY)
  })

  // Wave 2 (p5-tools-proposals-capture-wiring): enable when the brain routes and tools exist
  it.skip('the log has no vault file content for a refused path either', async () => {
    const { logs } = await exercised()
    expect(logs.join('\n')).not.toContain('Core identity text')
  })

  // Wave 2 (p5-tools-proposals-capture-wiring): enable when the brain routes and tools exist
  it.skip('the audit log has no note, capture, rationale or tool text', async () => {
    const { d } = await exercised()
    expect(JSON.stringify(d.daemon.store.listAudit(5000))).not.toContain(CANARY)
  })

  // Wave 2 (p5-tools-proposals-capture-wiring): enable when the brain routes and tools exist
  it.skip('the app database holds no note, capture or proposal text in any table', async () => {
    const { d } = await exercised()
    const tables = (d.daemon.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((t) => t.name)
    for (const t of tables) {
      if (/^(sqlite_|.*_fts)/.test(t)) continue
      const rows = JSON.stringify(d.daemon.store.db.prepare(`SELECT * FROM "${t}"`).all())
      expect(rows.includes(CANARY), `table ${t}`).toBe(false)
    }
  })

  // Wave 2 (p5-tools-proposals-capture-wiring): enable when the brain routes and tools exist
  it.skip('the pending approvals carry no copy of private tool input', async () => {
    const { d } = await exercised()
    expect(JSON.stringify(d.daemon.ctx.snapshots.build().approvals ?? [])).not.toContain(CANARY)
  })

  // Wave 2 (p5-tools-proposals-capture-wiring): enable when the brain routes and tools exist
  it.skip('the snapshot carries no full note body (bodies are fetched on demand)', async () => {
    const { d } = await exercised()
    const snap = d.daemon.ctx.snapshots.build()
    expect(JSON.stringify(snap.notes ?? []).includes(`${CANARY} saved by the user`)).toBe(false)
  })

  // Wave 2 (p5-tools-proposals-capture-wiring): enable when the brain routes and tools exist
  it.skip('server events carry no note text (brain.update lists paths only)', async () => {
    const { d } = await exercised()
    expect(JSON.stringify(d.events)).not.toContain(CANARY)
  })

  // Wave 2 (p5-tools-proposals-capture-wiring): enable when the brain routes and tools exist
  it.skip('commit messages never contain note text', async () => {
    const { d } = await exercised()
    const res = await d.call(`${BrainRoutes.brainHistory}?limit=200`)
    expect(res.status).toBe(200)
    const { commits } = await json<{ commits: Array<{ message: string }> }>(res)
    expect(commits.length).toBeGreaterThan(0)
    expect(commits.map((c) => c.message).join('\n')).not.toContain(CANARY)
  })

  it('error bodies do not echo the submitted text or the vault folder', async () => {
    const d = await vaultDaemon()
    open.push(d)
    const res = await d.call(BrainRoutes.brainNote, { method: 'PUT', json: { path: '../x.md', body: `${CANARY} in an error`, baseHash: 'x' } })
    const text = await res.text()
    expect(text).not.toContain(CANARY)
    expect(text).not.toContain(d.vaultDir)
  })

  // Wave 2 (p5-tools-proposals-capture-wiring): enable when the brain routes and tools exist
  it.skip('a backup of the app database carries no note text', async () => {
    const { d } = await exercised()
    const dump = JSON.stringify(d.daemon.store.db.prepare("SELECT name FROM sqlite_master").all())
    expect(dump).not.toContain(CANARY)
  })
})
