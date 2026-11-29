import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { NoteDetail, type JobHandler } from '@ai-assistant/shared'
import { buildSnapshot } from '@ai-assistant/shared/fixtures'
import { FixtureBrainPort, createJobRegistry, wikilinkTargets } from '../src/ports/brain'
import { BRAIN_CONSTRUCT_ID } from '../src/stage/constructs'
import { connectInProcess, until } from '../src/stage/testing'
import { T0, makeDaemon, type TestDaemon } from './helpers'

const now = () => new Date(T0)

describe('FixtureBrainPort', () => {
  const port = new FixtureBrainPort(now)

  it('lists exactly the sample notes the Brain screen shows, and has no vault status', () => {
    expect(port.kind).toBe('fixture')
    expect(port.notes()).toEqual(buildSnapshot(now()).notes)
    expect(port.status()).toBeUndefined()
  })

  it('gives one note with its hash and the notes that link to it, valid against the shared schema', () => {
    const notes = port.notes()
    // A note that some other note links to.
    const target = notes.find((n) => notes.some((o) => o.path !== n.path && wikilinkTargets(o.body).length > 0 && port.note(n.path)!.backlinks.length > 0))
    expect(target).toBeDefined()
    const detail = port.note(target!.path)!
    expect(NoteDetail.safeParse(detail).success).toBe(true)
    expect(detail.hash).toBe(createHash('sha256').update(target!.body, 'utf8').digest('hex'))
    expect(detail.backlinks.length).toBeGreaterThan(0)
    for (const b of detail.backlinks) expect(b.context).toContain('[[')
    expect(port.note('no/such/note.md')).toBeUndefined()
  })

  it('search returns cited snippets, best first, capped, never a whole note', () => {
    const first = port.notes()[0]!
    const word = first.title.split(/\s+/).find((w) => w.length > 3)!
    const hits = port.search(word, 3)
    expect(hits.length).toBeGreaterThan(0)
    expect(hits.length).toBeLessThanOrEqual(3)
    expect(hits.some((h) => h.path === first.path)).toBe(true)
    for (let i = 1; i < hits.length; i++) expect(hits[i - 1]!.score).toBeGreaterThanOrEqual(hits[i]!.score)
    for (const h of hits) expect(h.snippet.length).toBeLessThanOrEqual(600)
    expect(port.search('   ')).toEqual([])
    expect(port.search('zzzz-not-in-any-note')).toEqual([])
  })

  it('graphNotes is the mapping the stage constructs use today', () => {
    expect(port.graphNotes()).toEqual(buildSnapshot(now()).notes.map((n) => ({ id: n.path, title: n.title, layer: n.layer, importance: n.importance, body: n.body })))
  })

  it('wikilinkTargets reads [[target|alias]] and [[target#heading]]', () => {
    expect(wikilinkTargets('see [[Dana Reyes|Dana]] and [[q4-positioning#Wedge]] and [[ ]]')).toEqual(['Dana Reyes', 'q4-positioning'])
  })
})

describe('the stage knowledge graph reads the brain port', () => {
  const open: TestDaemon[] = []
  afterEach(async () => {
    for (const d of open.splice(0)) await d.cleanup()
  })

  it('draws the notes the brain feature port gives (P5 swaps the port, never app.ts)', async () => {
    const base = new FixtureBrainPort(now)
    let calls = 0
    const port = Object.assign(Object.create(base) as FixtureBrainPort, {
      graphNotes: () => {
        calls++
        return [
          { id: 'vault/alpha.md', title: 'Alpha', layer: 'semantic' as const, importance: 3, body: 'links to [[beta]]' },
          { id: 'vault/beta.md', title: 'beta', layer: 'semantic' as const, importance: 2, body: 'back to [[Alpha]]' },
        ]
      },
    })
    const d = await makeDaemon({ brain: { port } })
    open.push(d)
    const hub = d.daemon.stage.hub
    const stage = await connectInProcess(hub, {}, { clock: d.clock })
    hub.constructs.refresh()
    await hub.flush()
    const data = await until('graph data arrived', () => (stage.sim.state().constructs[BRAIN_CONSTRUCT_ID]?.data.nodes.length ?? 0) > 0 && stage.sim.state().constructs[BRAIN_CONSTRUCT_ID]!.data)
    expect(calls).toBeGreaterThan(0)
    expect(JSON.stringify(data.nodes)).toContain('vault/alpha.md')
    expect(data.nodes).toHaveLength(2)
  })
})

describe('job registry', () => {
  const job = (id: string): JobHandler => ({ id, label: id, schedule: 'daily 07:30', usesClaude: false, run: async () => ({ outcome: 'ok' }) })

  it('registers handlers in order and refuses a duplicate or a bad id', () => {
    const r = createJobRegistry()
    r.register(job('brain.daily'))
    r.register(job('mail-triage'))
    expect(r.list().map((j) => j.id)).toEqual(['brain.daily', 'mail-triage'])
    expect(r.has('brain.daily')).toBe(true)
    expect(r.get('nope')).toBeUndefined()
    expect(() => r.register(job('brain.daily'))).toThrow(/twice/)
    for (const bad of ['', 'Brain', '../x', 'a b', 'x'.repeat(65), '-x']) expect(() => r.register(job(bad)), bad).toThrow(/not allowed/)
  })
})

describe('makeDaemon feature bags', () => {
  const open: TestDaemon[] = []
  afterEach(async () => {
    for (const d of open.splice(0)) await d.cleanup()
  })

  it('do nothing unless set', async () => {
    const d = await makeDaemon()
    open.push(d)
    expect(d.fakeTts).toBeUndefined()
    expect(d.fakeStt).toBeUndefined()
    expect(d.vaultDir).toBeUndefined()
    expect(d.jobClock).toBeUndefined()
    expect(d.daemon.features.voice.config).toEqual(d.daemon.ctx.config.voice)
    expect(d.daemon.features.brain.config).toEqual(d.daemon.ctx.config.brain)
  })

  it('start fake model servers on 127.0.0.1 and hand their addresses to the voice feature, which stays off', async () => {
    const d = await makeDaemon({ voice: { fakeTts: true, fakeStt: () => ({ body: '{"text":"hello"}' }) } })
    open.push(d)
    expect(d.daemon.features.voice.enabled()).toBe(false)
    expect(d.daemon.features.voice.config.ttsUrl).toBe(d.fakeTts!.url)
    expect(d.daemon.features.voice.config.sttUrl).toBe(d.fakeStt!.url)
    expect(d.fakeTts!.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    const res = await fetch(`${d.fakeStt!.url}/inference`, { method: 'POST', body: 'pcm' })
    expect(await res.json()).toEqual({ text: 'hello' })
    expect(d.fakeStt!.requests.map((r) => [r.method, r.path, r.body.toString()])).toEqual([['POST', '/inference', 'pcm']])
    const url = d.fakeTts!.url
    await d.cleanup()
    open.splice(0)
    await expect(fetch(url)).rejects.toThrow()
  })

  it('make a temporary vault with the given files and remove it on cleanup', async () => {
    const d = await makeDaemon({ brain: { vault: { '00-core/me.md': '# Me', 'inbox/x.md': 'x' } } })
    open.push(d)
    expect(d.daemon.features.brain.enabled()).toBe(false)
    expect(d.daemon.features.brain.config.vaultDir).toBe(d.vaultDir)
    expect(readFileSync(join(d.vaultDir!, '00-core', 'me.md'), 'utf8')).toBe('# Me')
    const dir = d.vaultDir!
    await d.cleanup()
    open.splice(0)
    expect(existsSync(dir)).toBe(false)
  })

  it('drive a fake job clock from the test clock', async () => {
    const d = await makeDaemon({ jobs: { fakeClock: true, enabled: true } })
    open.push(d)
    const jc = d.jobClock!
    expect(d.daemon.features.jobs.clock).toBe(jc)
    expect(d.daemon.features.jobs.enabled()).toBe(true)
    const fired: number[] = []
    jc.setTimeout(() => fired.push(d.clock.now() - T0), 2000)
    const h = jc.setTimeout(() => fired.push(-1), 1000)
    jc.setTimeout(() => fired.push(d.clock.now() - T0), 500)
    jc.clearTimeout(h)
    jc.advance(1500)
    expect(fired).toEqual([500])
    expect(d.clock.now() - T0).toBe(1500)
    jc.advance(1000)
    expect(fired).toEqual([500, 2000])
    expect(jc.now().getTime()).toBe(T0 + 2500)
    expect(jc.pending()).toBe(0)
  })
})
