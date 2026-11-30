import { describe, expect, it } from 'vitest'
import { StageCapabilities, StageEvent } from '@ai-assistant/shared'
import { createMemoryTransportPair, createVirtualTime, decodeFrame, encodeAudioFrame, encodeFaceFrame, runStageConformance, utteranceIdHash } from '@ai-assistant/stage-core'
import type { ConformanceHarness, MakeStage } from '@ai-assistant/stage-core'
import { PlayerCore } from '../../web/src/voice/playerCore'
import type { PlayerEvent } from '../../web/src/voice/playerCore'
import { WEB_STAGE_CAPABILITIES, WebStage, decodeWebFrame, utteranceHash } from '../../web/src/voice/webStage'
import type { StageView } from '../../web/src/voice/webStage'

/**
 * The browser stage (apps/web/src/voice/webStage.ts) through the SAME conformance suite the simulator and the engine
 * stages pass, over the memory transport. The audio sink is the real PlayerCore (the worklet's logic) rendered on the
 * virtual clock, so the speak.started / speak.ended times come from audio that was actually "played".
 */
const OUT_RATE = 48_000
const T0 = new Date(2026, 10, 30, 9, 0, 0).getTime()
const OFFSET = 5000 // stage clock minus backend clock, to prove clock sync is honoured

function build(view?: StageView) {
  const vt = createVirtualTime(T0)
  const pair = createMemoryTransportPair({ timers: vt.timers })
  const stageNow = (): number => vt.clock.now() + OFFSET
  const sinkEvents: PlayerEvent[] = []
  // eslint-disable-next-line prefer-const
  let stage: WebStage
  const core = new PlayerCore({
    outRate: OUT_RATE,
    onEvent: (e) => {
      sinkEvents.push(e)
      stage.sinkEvent(e)
    },
  })
  stage = new WebStage({
    transport: pair.stage,
    clock: { now: stageNow },
    sink: { begin: (b) => core.begin(b), push: (id, pcm, t) => core.push(id, pcm, t), cancel: (id, fade) => core.cancel(id, fade) },
    ...(view ? { view } : {}),
  })
  /** Let `ms` of virtual time pass, rendering audio in 10 ms blocks on the stage clock. */
  const advance = async (ms: number): Promise<void> => {
    let left = ms
    while (left > 0) {
      const step = Math.min(10, left)
      const frames = Math.round((OUT_RATE * step) / 1000)
      core.render(new Float32Array(frames), stageNow())
      vt.advance(step)
      left -= step
      await Promise.resolve()
    }
  }
  return { vt, pair, stage, core, sinkEvents, stageNow, advance }
}

const makeHarness: MakeStage = (): ConformanceHarness => {
  const b = build()
  return { transport: b.pair.backend, clock: b.vt.clock, timers: b.vt.timers, start: () => b.stage.start(), advance: b.advance, dispose: () => b.stage.stop() }
}

runStageConformance(makeHarness, { describe, it, expect })

describe('webStage: what the conformance suite does not look at', () => {
  it('declares an honest capability set that parses, and says so in hello', async () => {
    const b = build()
    const texts: string[] = []
    b.pair.backend.onText((d) => texts.push(d))
    b.stage.start()
    await b.advance(10)
    const hello = StageEvent.parse(JSON.parse(texts[0]!))
    expect(hello.type).toBe('hello')
    const caps = (hello as Extract<StageEvent, { type: 'hello' }>).capabilities
    expect(StageCapabilities.safeParse(caps).success).toBe(true)
    expect(caps).toEqual(WEB_STAGE_CAPABILITIES)
    expect(caps.engine).toBe('web')
    expect(caps.constructs).toEqual([])
    expect(caps.face.audioToFaceOnStage).toBe(true)
    expect(caps.render.strandHair || caps.render.clothSim).toBe(false)
  })

  it('utteranceHash and decodeWebFrame agree with stage-core on every frame it accepts or refuses', () => {
    for (const id of ['utt-1', 'conf_utt_1', '', 'café', 'utt-' + 'x'.repeat(200)]) expect(utteranceHash(id)).toBe(utteranceIdHash(id))
    const good = [
      encodeAudioFrame('a', 1234.5, new Int16Array([1, -2, 3, 32767])),
      encodeFaceFrame('a', 99, new Float32Array(52 * 2).fill(0.25)),
    ]
    const w = new Float32Array(52)
    const bad = [
      new Uint8Array(0),
      new Uint8Array([9, 9, 9]),
      encodeAudioFrame('a', 1, new Int16Array(4)).slice(0, 14), // odd payload
      (() => { const f = encodeFaceFrame('a', 1, w); new DataView(f.buffer).setFloat32(13, 2, true); return f })(), // weight out of range
      (() => { const f = encodeFaceFrame('a', 1, w); new DataView(f.buffer).setFloat32(13, Number.NaN, true); return f })(),
      (() => { const f = encodeAudioFrame('a', 1, new Int16Array(4)); f[0] = 77; return f })(), // unknown kind
      (() => { const f = encodeAudioFrame('a', 1, new Int16Array(4)); new DataView(f.buffer).setFloat64(5, -1, true); return f })(), // negative time
    ]
    for (const f of [...good, ...bad]) {
      const ref = decodeFrame(f)
      const mine = decodeWebFrame(f)
      expect(mine !== null).toBe(ref.ok)
      if (ref.ok && mine) {
        expect(mine.hash).toBe(ref.frame.utteranceIdHash)
        expect(mine.tStartMs).toBe(ref.frame.tStartMs)
      }
    }
    expect(decodeWebFrame('not bytes' as never)).toBeNull()
  })

  /** Run a character and a speak through the stage; returns what is needed to feed audio. */
  async function loaded(view?: StageView) {
    const b = build(view)
    const events: Array<Record<string, unknown>> = []
    b.pair.backend.onText((d) => events.push(JSON.parse(d) as Record<string, unknown>))
    b.stage.start()
    const { createSeedCatalog, seedBaseId, InMemoryCharacterRepo, createCharacterService, createSequentialIds } = await import('@ai-assistant/stage-core')
    const catalog = createSeedCatalog()
    const characters = createCharacterService({ repo: new InMemoryCharacterRepo(), catalog, clock: { now: () => T0 }, newId: createSequentialIds() })
    const created = characters.create({ name: 'Web', baseAssetId: seedBaseId('vrm1') })
    if (!created.ok) throw new Error('fixture')
    const load = characters.loadCommand(created.value.id)
    if (!load.ok) throw new Error('fixture')
    const send = async (cmd: Record<string, unknown>, id: string): Promise<Record<string, unknown>> => {
      b.pair.backend.sendText(JSON.stringify({ ...cmd, id }))
      for (let i = 0; i < 200 && !events.some((e) => (e.type === 'command.done' || e.type === 'command.failed') && e.id === id); i++) await b.advance(10)
      return events.find((e) => (e.type === 'command.done' || e.type === 'command.failed') && e.id === id)!
    }
    return { b, events, send, load: load.value as Record<string, unknown> }
  }

  it('a view that throws never fails a command: she is still reported loaded (the diorama is drawn)', async () => {
    const boom = (): never => {
      throw new Error('three exploded')
    }
    const { send, load } = await loaded({ character: boom, affect: boom, gaze: boom, speaking: boom })
    expect((await send(load, 'c1')).type).toBe('command.done')
    expect((await send({ type: 'perform.affect', affect: { valence: 0.5, arousal: 0, dominance: 0, label: 'happy' }, blendMs: 100 }, 'c2')).type).toBe('command.done')
    expect((await send({ type: 'perform.gaze', target: { kind: 'user' }, speed: 0.5, saccades: true }, 'c3')).type).toBe('command.done')
  })

  it('tells the view what changed (character, mood, gaze) and keeps its own state', async () => {
    const seen: string[] = []
    const { b, send, load } = await loaded({
      character: (e) => seen.push(`character:${e.profile.id}:${e.assets.length > 0}`),
      affect: (a, ms) => seen.push(`affect:${a.label}:${ms}`),
      gaze: (t) => seen.push(`gaze:${t.kind}`),
      speaking: (id) => seen.push(`speaking:${id}`),
    })
    await send(load, 'c1')
    await send({ type: 'perform.affect', affect: { valence: 0.9, arousal: 0.2, dominance: 0, label: 'happy' }, blendMs: 250 }, 'c2')
    await send({ type: 'perform.gaze', target: { kind: 'away', direction: 'left' }, speed: 0.4, saccades: false }, 'c3')
    expect(seen).toEqual([expect.stringMatching(/^character:.+:true$/), 'affect:happy:250', 'gaze:away'])
    expect(b.stage.state().affect?.label).toBe('happy')
    expect(b.stage.state().gaze).toEqual({ kind: 'away', direction: 'left' })
    expect(b.stage.state().characters).toHaveLength(1)
  })

  it('barge-in: cancelAll fades the audible utterance out and reports it interrupted', async () => {
    const { b, events, send, load } = await loaded()
    await send(load, 'c1')
    const pcm = new Int16Array(24_000 * 3).map((_, i) => Math.round(Math.sin(i / 8) * 9000))
    const startAt = b.stageNow() + 50
    await send({ type: 'perform.speak', utteranceId: 'u1', text: 'a long reply', emotion: 'neutral', emotionTimeline: [], audio: { format: 'pcm_s16le', sampleRate: 24_000, channels: 1, totalMs: 3000 }, faceSource: 'stage', atMs: startAt }, 's1')
    for (let i = 0; i < 150; i++) b.pair.backend.sendBinary(encodeAudioFrame('u1', startAt + i * 20, pcm.subarray(i * 480, (i + 1) * 480)))
    await b.advance(400)
    expect(events.filter((e) => e.type === 'speak.started')).toHaveLength(1)
    expect(b.stage.state().speaking).toBe('u1')
    b.stage.cancelAll(100)
    await b.advance(300)
    const ended = events.filter((e) => e.type === 'speak.ended')
    expect(ended).toHaveLength(1)
    expect(ended[0]!.interrupted).toBe(true)
    expect(b.stage.state().speaking).toBeNull()
  })

  it('counts frames that are malformed or belong to nothing, and hands backend face frames out on their time', async () => {
    const { b, send, load } = await loaded()
    await send(load, 'c1')
    b.pair.backend.sendBinary(new Uint8Array([1, 2, 3]))
    b.pair.backend.sendBinary(encodeAudioFrame('nobody', 0, new Int16Array(10)))
    expect(b.stage.rejectedFrames).toBe(1)
    expect(b.stage.orphanFrames).toBe(1)
    const startAt = b.stageNow() + 100
    await send({ type: 'perform.speak', utteranceId: 'u2', text: 'hi', emotion: 'neutral', emotionTimeline: [], audio: { format: 'pcm_s16le', sampleRate: 24_000, channels: 1, totalMs: 1000 }, faceSource: 'backend', atMs: startAt }, 's1')
    const w = new Float32Array(52 * 3)
    w[24] = 0.2 // frame 0 jawOpen
    w[52 + 24] = 0.6 // frame 1
    w[104 + 24] = 0.9 // frame 2
    b.pair.backend.sendBinary(encodeFaceFrame('u2', startAt, w))
    expect(b.stage.faceAt(startAt - 1)).toBeUndefined()
    expect(b.stage.faceAt(startAt + 5)![24]).toBeCloseTo(0.2, 5)
    expect(b.stage.faceAt(startAt + 40)![24]).toBeCloseTo(0.6, 5)
    expect(b.stage.faceAt(startAt + 70)![24]).toBeCloseTo(0.9, 5)
    expect(b.stage.faceAt(startAt + 70 + 400)).toBeUndefined() // stale: the mouth follows the audio again
  })
})
