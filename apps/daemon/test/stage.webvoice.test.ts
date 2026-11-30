import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createSimulatorStage, runStageConformance, systemClock, systemTimers, type ConformanceHarness, type SimulatorStage, type StageTransport } from '@ai-assistant/stage-core'
import type { SimClient } from '../src/stage/simClient'
import type { StageHub } from '../src/stage/hub'
import { daytimeClock, makeStageDaemon, until, type StageDaemon } from '../src/stage/testing'
import { createVoiceFeature, type VoiceFeature } from '../src/voice/feature'
import { fakeZonosHandler, openVoiceClient, startWebStage, type VoiceClient } from '../src/voice/testing'
import { makeDaemon, startFakeServer, type FakeServer, type TestDaemon } from './helpers'

/**
 * The browser as a stage (plan phase 4): over /ws/voice it runs a mira-stage/1 session with engine 'web', which the hub's
 * voice slot speaks through with the REAL SpeechPipeline. Here the headless simulator plays the web room over a REAL
 * socket; the daemon runs the REAL Secretary lane (zero-token fake Claude), real SQLite, and ZONOS3 is a fake on 127.0.0.1.
 */

const daemons: StageDaemon[] = []
const tests: TestDaemon[] = []
const clients: VoiceClient[] = []
const sims: SimClient[] = []
const fakes: FakeServer[] = []
const dirs: string[] = []
afterEach(async () => {
  for (const c of clients.splice(0)) c.close()
  for (const s of sims.splice(0)) await s.stop()
  for (const d of daemons.splice(0)) await d.stop()
  for (const d of tests.splice(0)) await d.cleanup()
  for (const f of fakes.splice(0)) await f.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface Booted {
  d: StageDaemon
  zonos: FakeServer
  voice: VoiceFeature
  origin: string
}

async function boot(o: { voiceOn?: boolean } = {}): Promise<Booted> {
  const zonos = await startFakeServer(fakeZonosHandler())
  fakes.push(zonos)
  const dir = mkdtempSync(join(tmpdir(), 'webvoice-'))
  dirs.push(dir)
  const d = await makeStageDaemon({ dataDir: dir, clock: daytimeClock(), config: { voice: { defaultOn: o.voiceOn !== false, ttsUrl: zonos.url, requestTimeoutMs: 5000 } } })
  daemons.push(d)
  const voice = d.daemon.features.voice
  // app.ts hands the hub to the voice feature (the integrator's one line); done here by hand
  voice.attachStage!(d.hub)
  return { d, zonos, voice, origin: `http://127.0.0.1:${d.port}` }
}

async function webRoom(b: Booted, caps: Record<string, unknown> = {}): Promise<{ client: VoiceClient; sim: SimulatorStage }> {
  const client = await openVoiceClient({ port: b.d.port, origin: b.origin, cookie: b.d.cookie })
  clients.push(client)
  const t = await b.d.call('/api/voice/ticket', { method: 'POST' })
  expect(t.status).toBe(200)
  client.send({ type: 'auth', ticket: ((await t.json()) as { ticket: string }).ticket })
  await client.waitFor((m) => m.type === 'ready')
  const sim = startWebStage(client, caps)
  await until('the web room can speak', () => b.d.hub.webVoice()?.ready === true, 5000)
  return { client, sim }
}

const chat = (d: StageDaemon, text: string) => d.call('/api/chat', { json: { text, modality: 'text' } })
const generates = (z: FakeServer) => z.requests.filter((r) => r.method === 'POST' && r.path === '/v2/generate').length

describe('the web room as a voice stage', () => {
  it('a chat reply is spoken in the browser: ZONOS3 audio through the real pipeline, every sentence, in order', async () => {
    const b = await boot()
    const { sim } = await webRoom(b)
    expect(b.d.hub.webVoice()).toMatchObject({ engine: 'web', ready: true })
    // the room learns which character speaks, and nothing of the look
    expect(sim.names('command')).toEqual(['character.load'])
    expect((await chat(b.d, 'Hello, what is on my calendar today?')).status).toBe(202)
    await b.d.lane.whenIdle()
    await until('spoken and finished', () => sim.utteranceIds().length >= 2 && sim.utteranceIds().every((id) => sim.utterance(id)?.endedInterrupted === false), 15_000)
    for (const id of sim.utteranceIds()) {
      const r = sim.utterance(id)!
      expect(r.audioFrames, r.text).toBeGreaterThan(0)
      expect(r.underruns).toBe(0)
    }
    expect(generates(b.zonos)).toBe(sim.utteranceIds().length)
    expect(sim.rejectedFrames).toBe(0)
    expect(sim.orphanFrames).toBe(0)
    // still voice-only: the look (scene, idle, gaze) never went to the browser
    expect(sim.names('command').filter((n) => n !== 'character.load' && n !== 'perform.speak' && n !== 'perform.cancel')).toEqual([])
  })

  it('with voice switched off she keeps the fake voice: ZONOS3 is never asked', async () => {
    const b = await boot()
    const { sim } = await webRoom(b)
    // voice off closes the voice socket; the engine stage path keeps working with the hub's own provider
    expect((await b.d.call('/api/settings/voice', { method: 'PUT', json: { enabled: false } })).status).toBe(200)
    await until('voice socket closed', () => b.d.hub.webVoice() === undefined, 3000)
    sim.stop()
    const engine = b.d.connect({ reconnect: false })
    sims.push(engine)
    const esim = await engine.waitConnected()
    await until('engine loaded', async () => (await b.d.hub.flush(), b.d.hub.isConnected() && esim.state().scene !== null))
    expect(b.d.hub.speak('Testing the fallback voice.', 'neutral')).toBe(true)
    await until('engine spoke', () => esim.utteranceIds().length === 1, 8000)
    expect(generates(b.zonos)).toBe(0)
  })

  it('an engine stage, when one is ready, speaks instead of the browser', async () => {
    const b = await boot()
    const { sim } = await webRoom(b)
    const engine = b.d.connect({ reconnect: false })
    sims.push(engine)
    const esim = await engine.waitConnected()
    await until('engine loaded', async () => (await b.d.hub.flush(), b.d.hub.isConnected() && esim.state().scene !== null))
    expect(b.d.hub.speak('Only the engine says this.', 'happy')).toBe(true)
    await until('engine spoke', () => esim.utteranceIds().length === 1, 8000)
    expect(sim.utteranceIds()).toEqual([])
    // the engine goes away: the browser speaks again
    await engine.stop()
    await until('engine gone', () => !b.d.hub.isConnected(), 3000)
    expect(b.d.hub.speak('Back in the browser.', 'neutral')).toBe(true)
    await until('browser spoke', () => sim.utteranceIds().length === 1, 8000)
  })

  it('barge-in from the browser: cancel stops her mid-sentence, and so does starting to talk', async () => {
    const b = await boot()
    const { client, sim } = await webRoom(b)
    const long = 'This is a long sentence that keeps going for quite a while so that there is time to interrupt it properly.'
    expect(b.d.hub.speak(long, 'neutral')).toBe(true)
    expect(b.d.hub.speak('And a second one queued behind it.', 'neutral')).toBe(true)
    await until('speaking', () => sim.utteranceIds().some((id) => sim.utterance(id)?.startedAtStageMs !== undefined), 8000)
    client.send({ type: 'cancel' })
    await until('stopped', () => b.d.hub.speechPipeline()!.pendingCount() === 0, 5000)
    expect(sim.names('command')).toContain('perform.cancel')
    await until('interrupted', () => sim.utteranceIds().some((id) => sim.utterance(id)?.endedInterrupted === true), 3000)

    expect(b.d.hub.speak(long, 'neutral')).toBe(true)
    await until('speaking again', () => b.d.hub.speechPipeline()!.isSpeaking(), 8000)
    client.send({ type: 'listen.start', mode: 'push', sampleRate: 16000 })
    await until('stopped by the user speaking', () => b.d.hub.speechPipeline()!.pendingCount() === 0, 5000)
  })

  it('only the web room may use the voice door: a stage that says hello as another engine is refused', async () => {
    const b = await boot()
    const client = await openVoiceClient({ port: b.d.port, origin: b.origin, cookie: b.d.cookie })
    clients.push(client)
    const t = (await (await b.d.call('/api/voice/ticket', { method: 'POST' })).json()) as { ticket: string }
    client.send({ type: 'auth', ticket: t.ticket })
    await client.waitFor((m) => m.type === 'ready')
    startWebStage(client, { engine: 'unity' })
    await client.closed
    expect(b.d.hub.webVoice()).toBeUndefined()
    expect(b.d.hub.speak('nobody hears this', 'neutral')).toBe(false)
  })

  it('with voice off there is no voice slot at all and nothing changes for the engine stage', async () => {
    const b = await boot({ voiceOn: false })
    const c = await openVoiceClient({ port: b.d.port, origin: b.origin, cookie: b.d.cookie })
    clients.push(c)
    expect(c.refused).toBe(404)
    expect(b.d.hub.speak('anyone?', 'neutral')).toBe(false)
  })
})

// ------------------------------------------------------------------ conformance through the door

/**
 * The shared stage conformance suite, run THROUGH /ws/voice: the suite plays the backend on the daemon's end of the voice
 * socket (after the door, the ticket and the split of control frames from stage frames), the simulator plays the web room
 * on the browser's end. So the door carries the whole mira-stage/1 protocol unchanged, binary audio and face frames included.
 */
describe('the voice door carries mira-stage/1 unchanged', () => {
  const makeHarness = async (): Promise<ConformanceHarness> => {
    const d = await makeDaemon({ signIn: false, config: { port: 0 }, voice: { enabled: true }, featureFactories: { voice: (deps, opts) => createVoiceFeature(deps, opts) } })
    tests.push(d)
    const info = await d.daemon.start()
    await d.signIn()
    const origin = `http://127.0.0.1:${info.port}`
    // a stand-in hub that hands the backend end of the voice socket to the suite
    let backend: (StageTransport & { terminate?(): void }) | undefined
    const fakeHub = { canAcceptWebVoice: () => ({ ok: true }), acceptWebVoice: (t: StageTransport) => void (backend = t), setTtsSource: () => undefined, bargeIn: async () => undefined }
    d.daemon.features.voice.attachStage!(fakeHub as unknown as StageHub)
    const client = await openVoiceClient({ port: info.port, origin, cookie: d.cookie! })
    clients.push(client)
    const t = (await (await d.call('/api/voice/ticket', { method: 'POST' })).json()) as { ticket: string }
    client.send({ type: 'auth', ticket: t.ticket })
    await client.waitFor((m) => m.type === 'ready')
    await until('backend end', () => backend !== undefined, 2000)
    const sim = createSimulatorStage({ transport: client.stageTransport(), clock: systemClock, timers: systemTimers, capabilities: { engine: 'web' } })
    return {
      transport: backend!,
      clock: systemClock,
      timers: systemTimers,
      start: () => sim.start(),
      advance: (ms) => new Promise((r) => setTimeout(r, ms)),
      dispose: () => {
        sim.stop()
        client.close()
      },
    }
  }
  runStageConformance(makeHarness, { describe, it: (name, fn, ms) => it(name, fn, ms ?? 30_000), expect: expect as never })
})
