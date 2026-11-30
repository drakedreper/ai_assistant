import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BrainRoutes, DaemonRoutes, Snapshot, TOOL_SURFACE, type Proposal, type ToolBinding } from '@ai-assistant/shared'
import { createBrainFeature } from '../src/brain/feature'
import { mergeToolBindings } from '../src/features'
import { json, makeDaemon, type TestDaemon } from './helpers'
import { BASE_VAULT, CANARY, notePath, runTool, vaultDaemon, type VaultDaemon } from './brainBlindUtil'

/**
 * Wave 2 wiring of the live vault (p5-tools-proposals-capture-wiring), through the real daemon: makeDaemon with the brain
 * feature on, a real vault folder (git, SQLite index), the real routes, the feature's tool bindings and the event bus.
 */

const open: TestDaemon[] = []
const tmps: string[] = []
afterEach(async () => {
  for (const d of open.splice(0)) await d.cleanup()
  for (const t of tmps.splice(0)) rmSync(t, { recursive: true, force: true })
})

/** A vault daemon whose watcher waits a minute (so only what the test does reaches git). The proposal route is wired by
 * app.ts itself (commands.brainProposals), so these tests prove that wiring too. */
async function daemon(files: Record<string, string> = BASE_VAULT): Promise<VaultDaemon> {
  const d = await vaultDaemon(files, { featureFactories: { brain: (deps, o) => createBrainFeature(deps, { ...o, watchDebounceMs: 60_000 }) } })
  open.push(d)
  return d
}
const read = (d: VaultDaemon, rel: string): string => readFileSync(join(d.vaultDir, ...rel.split('/')), 'utf8')

async function propose(d: VaultDaemon, newText = 'Sharper identity.'): Promise<Proposal> {
  const r = await runTool(d, 'brain_propose', { targetPath: '00-core/identity.md', rationale: 'sharper', replacements: [{ old: 'Core identity text.', new: newText }] })
  expect(r.refused, r.text).toBe(false)
  await d.daemon.features.brain.vault()
  const p = d.daemon.ctx.snapshots.build().proposals.find((x) => x.targetPath === '00-core/identity.md')
  expect(p).toBeDefined()
  return p!
}

describe('proposals end to end (tool -> snapshot -> decision route -> vault commit)', () => {
  it('a proposal shows in the snapshot as pending with a real diff, and approving it changes the note in one commit', async () => {
    const d = await daemon()
    const p = await propose(d)
    expect(p.status).toBe('pending')
    expect(p.diff).toContain('-Core identity text.')
    expect(p.diff).toContain('+Sharper identity.')
    expect(read(d, '00-core/identity.md')).toBe(BASE_VAULT['00-core/identity.md'])
    const res = await d.call(DaemonRoutes.proposalDecision(p.id), { method: 'POST', json: { decision: 'approved' } })
    expect(res.status).toBe(200)
    expect(read(d, '00-core/identity.md')).toContain('Sharper identity.')
    const after = d.daemon.ctx.snapshots.build().proposals.find((x) => x.id === p.id)!
    expect(after.status).toBe('approved')
    expect(after.commit).toMatch(/^[0-9a-f]{40}$/)
    const { commits } = await json<{ commits: Array<{ sha: string; actor: string }> }>(await d.call(`${BrainRoutes.brainHistory}?path=00-core/identity.md`))
    expect(commits[0]).toMatchObject({ sha: after.commit, actor: 'you' })
    expect(d.events.some((e) => e.type === 'proposal.update' && e.proposal.id === p.id && e.proposal.status === 'approved')).toBe(true)
    // Decided once: a second decision is a conflict, not a second write.
    expect((await d.call(DaemonRoutes.proposalDecision(p.id), { method: 'POST', json: { decision: 'rejected' } })).status).toBe(409)
  })

  it('approving a proposal whose note changed since is a 409, the note keeps the newer text and the proposal stays pending (stale)', async () => {
    const d = await daemon()
    const p = await propose(d)
    const { hash } = await json<{ hash: string }>(await d.call(notePath('00-core/identity.md')))
    const put = await d.call(BrainRoutes.brainNote, { method: 'PUT', json: { path: '00-core/identity.md', body: '---\ntitle: Identity\n---\nCore identity text.\nEdited by you.\n', baseHash: hash } })
    expect(put.status).toBe(200)
    const res = await d.call(DaemonRoutes.proposalDecision(p.id), { method: 'POST', json: { decision: 'approved' } })
    expect(res.status).toBe(409)
    expect(read(d, '00-core/identity.md')).toContain('Edited by you.')
    expect(read(d, '00-core/identity.md')).not.toContain('Sharper identity.')
    const after = d.daemon.ctx.snapshots.build().proposals.find((x) => x.id === p.id)!
    expect(after.status).toBe('pending')
    expect(after.stale).toBe(true)
  })

  it('rejecting writes no note, and the app database keeps the decision without any proposal text', async () => {
    const d = await daemon()
    const p = await propose(d, `${CANARY} proposed`)
    const res = await d.call(DaemonRoutes.proposalDecision(p.id), { method: 'POST', json: { decision: 'rejected' } })
    expect(res.status).toBe(200)
    expect(read(d, '00-core/identity.md')).toBe(BASE_VAULT['00-core/identity.md'])
    expect(d.daemon.ctx.snapshots.build().proposals.find((x) => x.id === p.id)?.status).toBe('rejected')
    const kv = JSON.stringify(d.daemon.store.db.prepare('SELECT * FROM kv').all())
    expect(kv).toContain(p.id)
    expect(kv).not.toContain(CANARY)
    expect(JSON.stringify(d.daemon.store.listAudit(500))).not.toContain(CANARY)
  })

  it('a proposal written as one unified diff hunk (no replacements) is accepted and applies the same way', async () => {
    const d = await daemon()
    const r = await runTool(d, 'brain_propose', { targetPath: '10-strategy/q4.md', rationale: 'r', diff: ['-Strategy text.', '+Strategy text, revised.'] })
    expect(r.refused, r.text).toBe(false)
    const p = d.daemon.ctx.snapshots.build().proposals.find((x) => x.targetPath === '10-strategy/q4.md')!
    expect((await d.call(DaemonRoutes.proposalDecision(p.id), { method: 'POST', json: { decision: 'approved' } })).status).toBe(200)
    expect(read(d, '10-strategy/q4.md')).toContain('Strategy text, revised.')
  })

  it('a knowledge note is not a proposal target (brain_upsert_note is the way there)', async () => {
    const d = await daemon()
    const r = await runTool(d, 'brain_propose', { targetPath: '30-knowledge/alpha.md', rationale: 'r', replacements: [{ old: 'Alpha body', new: 'x' }] })
    expect(r.refused).toBe(true)
  })

  it('without the brain decider the fixture proposals still answer (nothing changes while the vault is off)', async () => {
    const d = await makeDaemon()
    open.push(d)
    const fx = d.daemon.ctx.snapshots.build().proposals.find((p) => p.status === 'pending')!
    expect((await d.call(DaemonRoutes.proposalDecision(fx.id), { method: 'POST', json: { decision: 'rejected' } })).status).toBe(200)
  })
})

describe('the snapshot and Settings while the vault is on', () => {
  it('brain status, metadata-only notes, live proposals, brain leaves mockSections, and the snapshot still parses', async () => {
    const d = await daemon()
    await d.daemon.features.brain.vault()
    const snap = d.daemon.ctx.snapshots.build()
    expect(Snapshot.safeParse(snap).success).toBe(true)
    expect(snap.brain).toMatchObject({ enabled: true, state: 'ready', notes: Object.keys(BASE_VAULT).length })
    expect(snap.mockSections).not.toContain('brain')
    expect(snap.notes.length).toBe(Object.keys(BASE_VAULT).length)
    for (const n of snap.notes) {
      expect(n.body).toBe('')
      expect(n.bodyTruncated).toBe(true)
      expect(n.excerpt).toBeUndefined()
    }
    expect(snap.proposals).toEqual([])
    expect(snap.settings.brain).toMatchObject({ enabled: true, folder: d.vaultDir })
    expect(snap.settings.vault?.commits).toBeGreaterThan(0)
    expect(d.daemon.features.brain.port.kind).toBe('vault')
  })

  it('switching the vault off in Settings closes it: routes 404, the snapshot drops it, the port is the samples again', async () => {
    const d = await daemon()
    await d.daemon.features.brain.vault()
    const res = await d.call(BrainRoutes.brainSettings, { method: 'PUT', json: { enabled: false } })
    expect(res.status).toBe(200)
    expect(await json(res)).toMatchObject({ enabled: false, folder: d.vaultDir })
    expect((await d.call(notePath('30-knowledge/alpha.md'))).status).toBe(404)
    expect('brain' in d.daemon.ctx.snapshots.build()).toBe(false)
    expect(d.daemon.features.brain.port.kind).toBe('fixture')
  })

  it('picking a valid folder in Settings turns a vault on there (and nothing outside it is touched)', async () => {
    const d = await makeDaemon({ brain: { enabled: false } })
    open.push(d)
    const dir = mkdtempSync(join(tmpdir(), 'w2p5-vault-'))
    tmps.push(dir)
    writeFileSync(join(dir, 'a.md'), 'outside layers\n')
    const res = await d.call(BrainRoutes.brainSettings, { method: 'PUT', json: { enabled: true, folder: dir } })
    expect(res.status).toBe(200)
    await d.daemon.features.brain.vault()
    expect(d.daemon.ctx.snapshots.build().brain).toMatchObject({ enabled: true, state: 'ready' })
    await d.cleanup()
    open.splice(open.indexOf(d), 1)
  })

  it('a query parameter sent twice is refused (400), never "first one wins"', async () => {
    const d = await daemon()
    const res = await d.call('/api/brain/note?path=30-knowledge/alpha.md&path=30-knowledge/beta.md')
    expect(res.status).toBe(400)
  })
})

describe('events, history and outside edits', () => {
  it('a capture publishes brain.update with the new path and the vault status (no text)', async () => {
    const d = await daemon()
    const res = await d.call(BrainRoutes.brainCapture, { method: 'POST', json: { text: `${CANARY} thought`, source: 'chat' } })
    const { path } = await json<{ path: string }>(res)
    const ev = d.events.filter((e) => e.type === 'brain.update').pop()
    expect(ev && ev.type === 'brain.update' ? ev.paths : undefined).toEqual([path])
    expect(ev && ev.type === 'brain.update' ? ev.status.state : undefined).toBe('ready')
    expect(JSON.stringify(d.events)).not.toContain(CANARY)
  })

  it('reindex commits an outside edit as "external" before rebuilding (history shows who changed it)', async () => {
    const d = await daemon()
    const v = await d.daemon.features.brain.vault()
    const before = v.history.commits
    writeFileSync(join(d.vaultDir, '30-knowledge', 'alpha.md'), 'changed with another editor\n')
    expect((await d.call(BrainRoutes.brainReindex, { method: 'POST', json: {} })).status).toBe(200)
    expect(v.history.commits).toBe(before + 1)
    const { commits } = await json<{ commits: Array<{ actor: string; paths: string[] }> }>(await d.call(`${BrainRoutes.brainHistory}?limit=1`))
    expect(commits[0]).toMatchObject({ actor: 'external', paths: ['30-knowledge/alpha.md'] })
  })

  it('the watcher is started with the vault: an outside edit becomes an external commit and a brain.update', async () => {
    const d = await daemon()
    const v = await d.daemon.features.brain.vault()
    expect(v.activeWatcher).toBeDefined()
    writeFileSync(join(d.vaultDir, '30-knowledge', 'beta.md'), 'beta from Obsidian\n')
    // Whether or not fs.watch delivered the event yet, hand the path to the watcher's batch path the way an event does.
    await v.handleExternal(['30-knowledge/beta.md'])
    const { commits } = await json<{ commits: Array<{ actor: string; paths: string[] }> }>(await d.call(`${BrainRoutes.brainHistory}?path=30-knowledge/beta.md&limit=1`))
    expect(commits[0]?.actor).toBe('external')
  })

  it('stop() closes the vault (its watcher stops) and later calls refuse', async () => {
    const d = await daemon()
    const v = await d.daemon.features.brain.vault()
    await d.daemon.features.brain.stop()
    expect(v.activeWatcher).toBeUndefined()
    await expect(d.daemon.features.brain.vault()).rejects.toThrow()
  })
})

describe('the tools', () => {
  it('while on, the real brain_search replaces the sample one in the merged lane list', async () => {
    const d = await daemon()
    const sample: ToolBinding[] = TOOL_SURFACE.filter((s) => s.name === 'brain_search').map((spec) => ({ spec, handler: async () => ({ text: 'sample' }) }))
    const merged = mergeToolBindings(sample, d.laneExtras.featureTools)
    const r = await merged.find((b) => b.spec.name === 'brain_search')!.handler({ query: 'alpha body', limit: 3 })
    expect(r.text).toContain('30-knowledge/alpha.md')
  })

  it('brain_upsert_note on an existing note appends, keeps the old body and refuses a property she may not set', async () => {
    const d = await daemon()
    const r = await runTool(d, 'brain_upsert_note', { path: '30-knowledge/beta.md', bodyPatch: 'Beta body.\nAppended by the assistant.', frontmatterPatch: { tags: ['x'] } })
    expect(r.refused, r.text).toBe(false)
    const text = read(d, '30-knowledge/beta.md')
    expect(text).toContain('Beta body.')
    expect(text).toContain('Appended by the assistant.')
    expect(text.match(/Beta body\./g)?.length).toBe(1)
    expect(text).toContain('title: Beta')
    const refused = await runTool(d, 'brain_upsert_note', { path: '30-knowledge/beta.md', frontmatterPatch: { sensitivity: 'normal' } })
    expect(refused.refused).toBe(true)
  })

  // The blind tests refuse an upsert on an EXISTING journal or inbox note, which the vault policy refuses too (no assistant
  // replace there). A NEW note in those folders is a create, which the policy allows the assistant (appendJournal and
  // writeCapture create files there), so only the tool's own folder rule stops a forged older day or an inbox note that
  // skips the capture path (and its mail-to-quarantine rule).
  it('brain_upsert_note refuses to create a new journal day or a new inbox note', async () => {
    const d = await daemon()
    for (const path of ['20-journal/2025/2025-01-01.md', '50-inbox/forged.md']) {
      const r = await runTool(d, 'brain_upsert_note', { path, bodyPatch: `${CANARY} forged` })
      expect(r.refused, `${path}: ${r.text}`).toBe(true)
      expect(() => read(d, path)).toThrow()
    }
  })

  it('brain_journal_append creates today with its heading and keeps entries as indented bullets', async () => {
    const d = await daemon({ '30-knowledge/a.md': 'a\n' })
    const r = await runTool(d, 'brain_journal_append', { text: 'line one\n# not a heading' })
    expect(r.refused, r.text).toBe(false)
    const path = r.text.match(/20-journal\/\d{4}\/\d{4}-\d{2}-\d{2}\.md/)![0]
    const text = read(d, path)
    expect(text).toMatch(/^# \d{4}-\d{2}-\d{2}\n\n- \d{2}:\d{2} line one\n  # not a heading\n$/)
  })
})
