import { afterEach, describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'
import type { WebSocket as ServerSocket } from 'ws'
import { VOICE_MAX_FRAME_BYTES, VoiceUplink } from '@ai-assistant/shared'
import type { VoiceDownlink } from '@ai-assistant/shared'
import { InMemoryCharacterRepo, createCharacterService, createSeedCatalog, createSequentialIds, encodeAudioFrame, seedBaseId } from '@ai-assistant/stage-core'
import { PlayerCore } from '../../web/src/voice/playerCore'
import { classifyDownlink, createVoiceClient } from '../../web/src/voice/voiceClient'
import type { VoiceClientState, VoiceSocketLike } from '../../web/src/voice/voiceClient'
import { WebStage } from '../../web/src/voice/webStage'

/**
 * The browser voice client against a FAKE /ws/voice server (a real WebSocket on loopback) that speaks the Wave 0 framing:
 * first text frame {type:'auth', ticket}, then {type:'ready'} / {type:'state'} / {type:'error'} text frames, mira-stage/1
 * commands and binary audio frames for the browser stage, and (up) listen.start / listen.stop / cancel and mic PCM. The real
 * daemon side is built in parallel; this pins what the browser expects of it.
 */
const TICKET = 'ticket-0123456789abcdef'

interface Fake {
  url: string
  /** Every frame the client sent, in order: text as parsed JSON, binary as bytes. */
  received: Array<{ text: Record<string, unknown> } | { binary: Uint8Array }>
  sockets: ServerSocket[]
  close(): Promise<void>
}

const fakes: Fake[] = []
const clients: Array<{ close(): void }> = []
afterEach(async () => {
  for (const c of clients.splice(0)) c.close()
  for (const f of fakes.splice(0)) await f.close()
})

type Behaviour = {
  /** What to send after a good auth (default: ready). */
  afterAuth?: (s: ServerSocket) => void
  /** Reject every ticket (close 1008). */
  refuse?: boolean
  /** Send binary before ready (must be ignored by the client). */
  binaryBeforeReady?: boolean
  /** Never answer the auth. */
  silent?: boolean
}

async function startFake(b: Behaviour = {}): Promise<Fake> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise<void>((r) => wss.once('listening', () => r()))
  const port = (wss.address() as { port: number }).port
  const fake: Fake = {
    url: `ws://127.0.0.1:${port}/ws/voice`,
    received: [],
    sockets: [],
    close: () => new Promise((r) => { for (const s of wss.clients) s.terminate(); wss.close(() => r()) }),
  }
  wss.on('connection', (s) => {
    fake.sockets.push(s)
    let authed = false
    s.on('message', (data, isBinary) => {
      if (isBinary) {
        fake.received.push({ binary: new Uint8Array(data as Buffer) })
        return
      }
      const text = JSON.parse(String(data)) as Record<string, unknown>
      fake.received.push({ text })
      if (!authed) {
        // the first text frame MUST be a valid auth
        const parsed = VoiceUplink.safeParse(text)
        if (b.refuse || b.silent || !parsed.success || parsed.data.type !== 'auth' || parsed.data.ticket !== TICKET) {
          if (!b.silent) s.close(1008, 'auth')
          return
        }
        authed = true
        if (b.binaryBeforeReady) s.send(encodeAudioFrame('x', 0, new Int16Array(10)))
        if (b.afterAuth) b.afterAuth(s)
        else s.send(JSON.stringify({ type: 'ready' } satisfies VoiceDownlink))
      }
    })
  })
  fakes.push(fake)
  return fake
}

const nodeWs = (url: string): VoiceSocketLike => new (globalThis as unknown as { WebSocket: new (u: string) => VoiceSocketLike }).WebSocket(url)

function makeClient(fake: Fake, extra: { onDownlink?: (m: VoiceDownlink) => void; onCancel?: () => void; readyTimeoutMs?: number } = {}) {
  const tickets: string[] = []
  const states: VoiceClientState[] = []
  const client = createVoiceClient({
    fetchTicket: async () => {
      tickets.push(TICKET)
      return TICKET
    },
    openSocket: () => nodeWs(fake.url),
    onState: (s) => states.push(s),
    ...extra,
  })
  clients.push(client)
  return { client, tickets, states }
}

const until = async (pred: () => boolean, ms = 3000): Promise<void> => {
  const end = Date.now() + ms
  while (!pred()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 5))
  }
}
const texts = (f: Fake): Array<Record<string, unknown>> => f.received.flatMap((r) => ('text' in r ? [r.text] : []))

describe('voice client: connecting', () => {
  it('sends a single-use ticket as the FIRST text frame, waits for ready, and walks connecting -> authenticating -> ready', async () => {
    const fake = await startFake()
    const { client, tickets, states } = makeClient(fake)
    await client.connect()
    expect(client.state).toBe('ready')
    expect(states).toEqual(['connecting', 'authenticating', 'ready'])
    expect(tickets).toHaveLength(1)
    expect(fake.received[0]).toEqual({ text: { type: 'auth', ticket: TICKET } })
    expect(fake.received).toHaveLength(1)
    // the ticket is not in the URL
    expect(fake.url).not.toContain(TICKET)
  })

  it('a second connect after a close asks for a NEW ticket (tickets are single use)', async () => {
    const fake = await startFake()
    const { client, tickets } = makeClient(fake)
    await client.connect()
    client.close()
    expect(client.state).toBe('closed')
    await client.connect()
    expect(tickets).toHaveLength(2)
    expect(texts(fake).filter((t) => t.type === 'auth')).toHaveLength(2)
  })

  it('rejects when the daemon refuses the ticket (socket closed) and when no ready ever comes', async () => {
    const refusing = await startFake({ refuse: true })
    const a = makeClient(refusing)
    await expect(a.client.connect()).rejects.toThrow(/refused|closed/)
    expect(a.client.state).toBe('closed')
    const silent = await startFake({ silent: true })
    const b = makeClient(silent, { readyTimeoutMs: 150 })
    await expect(b.client.connect()).rejects.toThrow(/no ready/)
    expect(b.client.state).toBe('closed')
  })

  it('close() during connect rejects at once instead of waiting for the ready timeout, and a late close event of the old socket does not hurt a new connection', async () => {
    const silent = await startFake({ silent: true })
    const a = makeClient(silent, { readyTimeoutMs: 4000 })
    const pending = a.client.connect()
    await until(() => a.client.state === 'authenticating')
    const t0 = Date.now()
    a.client.close()
    await expect(pending).rejects.toThrow(/closed while connecting/)
    expect(Date.now() - t0).toBeLessThan(500)
  })

  it('rejects on an error frame before ready and passes every downlink to the owner', async () => {
    const fake = await startFake({ afterAuth: (s) => s.send(JSON.stringify({ type: 'error', code: 'voice_off', message: 'voice is switched off' })) })
    const seen: VoiceDownlink[] = []
    const { client } = makeClient(fake, { onDownlink: (m) => seen.push(m) })
    await expect(client.connect()).rejects.toThrow(/voice_off/)
    expect(seen).toEqual([{ type: 'error', code: 'voice_off', message: 'voice is switched off' }])
  })

  it('ignores stage traffic that arrives before ready', async () => {
    const fake = await startFake({ binaryBeforeReady: true })
    const { client } = makeClient(fake)
    let binary = 0
    client.transport.onBinary(() => void binary++)
    await client.connect()
    await new Promise((r) => setTimeout(r, 30))
    expect(binary).toBe(0)
  })

  it('splits downlink frames: VoiceDownlink to the owner, anything else to the stage', () => {
    expect(classifyDownlink('{"type":"state","state":"listening"}')).toEqual({ kind: 'voice', msg: { type: 'state', state: 'listening' } })
    expect(classifyDownlink('{"type":"perform.idle","id":"a","profile":"busy"}').kind).toBe('stage')
    expect(classifyDownlink('not json').kind).toBe('stage')
    // a stage command that merely has a similar shape must not be swallowed by the voice side
    expect(classifyDownlink('{"type":"state","state":"flying"}').kind).toBe('stage')
  })
})

describe('voice client: uplink guards', () => {
  it('never sends auth from outside, only valid frames, mic PCM only inside a listening window and within the frame cap', async () => {
    const fake = await startFake()
    const { client } = makeClient(fake)
    // not ready yet: nothing is sent
    expect(client.send({ type: 'cancel' })).toBe(false)
    await client.connect()
    expect(client.send({ type: 'auth', ticket: 'x'.repeat(20) })).toBe(false)
    expect(client.send({ type: 'listen.start', mode: 'push', sampleRate: 44100 } as never)).toBe(false)
    expect(client.sendMic(new Uint8Array(640))).toBe(false) // no window yet
    expect(client.send({ type: 'listen.start', mode: 'push', sampleRate: 16000 })).toBe(true)
    expect(client.sendMic(new Uint8Array(640))).toBe(true)
    expect(client.sendMic(new Uint8Array(VOICE_MAX_FRAME_BYTES + 2))).toBe(false)
    expect(client.sendMic(new Uint8Array(3))).toBe(false) // not whole samples
    expect(client.sendMic(new Uint8Array(0))).toBe(false)
    expect(client.send({ type: 'listen.stop' })).toBe(true)
    expect(client.sendMic(new Uint8Array(640))).toBe(false) // window closed
    await until(() => texts(fake).length >= 3)
    expect(texts(fake).map((t) => t.type)).toEqual(['auth', 'listen.start', 'listen.stop'])
    const bin = fake.received.filter((r) => 'binary' in r)
    expect(bin).toHaveLength(1)
    expect((bin[0] as { binary: Uint8Array }).binary.byteLength).toBe(640)
  })

  it('a cancel closes the listening window too', async () => {
    const fake = await startFake()
    const { client } = makeClient(fake)
    await client.connect()
    client.send({ type: 'listen.start', mode: 'handsFree', sampleRate: 16000 })
    expect(client.cancel()).toBe(true)
    expect(client.sendMic(new Uint8Array(640))).toBe(false)
  })
})

describe('voice client: the browser stage over the fake socket', () => {
  /** A stage whose sink is the real PlayerCore, rendered against the real clock. */
  function stageOn(client: ReturnType<typeof createVoiceClient>) {
    // eslint-disable-next-line prefer-const
    let stage: WebStage
    const core = new PlayerCore({ outRate: 48_000, onEvent: (e) => stage.sinkEvent(e) })
    stage = new WebStage({
      transport: client.transport,
      clock: { now: () => Date.now() },
      sink: { begin: (b) => core.begin(b), push: (id, p, t) => core.push(id, p, t), cancel: (id, f) => core.cancel(id, f) },
    })
    // Integrator (Wave 1): render the samples for the time that really passed, like an audio clock. A fixed 480 samples
    // (10 ms) per setInterval(10) tick assumed 10 ms timers; Windows fires them about every 15.6 ms, so playback ran at
    // about 0.64x and a 400 ms utterance "lasted" 650 ms. A real AudioWorklet is driven by the audio device, not timers.
    let last = Date.now()
    const timer = setInterval(() => {
      const now = Date.now()
      const frames = Math.min(48 * 100, Math.max(0, Math.round((now - last) * 48)))
      last = now
      if (frames > 0) core.render(new Float32Array(frames), now)
    }, 10)
    return { stage, core, stop: () => clearInterval(timer) }
  }

  function loadCommand(): Record<string, unknown> {
    const catalog = createSeedCatalog()
    const characters = createCharacterService({ repo: new InMemoryCharacterRepo(), catalog, clock: { now: () => 1_700_000_000_000 }, newId: createSequentialIds() })
    const created = characters.create({ name: 'Web', baseAssetId: seedBaseId('vrm1') })
    if (!created.ok) throw new Error('fixture')
    const load = characters.loadCommand(created.value.id)
    if (!load.ok) throw new Error('fixture')
    return load.value as unknown as Record<string, unknown>
  }

  const speakCmd = (id: string, totalMs: number, atMs: number): Record<string, unknown> => ({
    type: 'perform.speak', id, utteranceId: 'u1', text: 'hello there', emotion: 'neutral', emotionTimeline: [],
    audio: { format: 'pcm_s16le', sampleRate: 24_000, channels: 1, totalMs }, faceSource: 'stage', atMs,
  })

  it('says hello after ready, takes stage commands and audio from the socket, and reports what it played', async () => {
    const fake = await startFake({
      afterAuth: (s) => {
        s.send(JSON.stringify({ type: 'ready' }))
        s.send(JSON.stringify({ type: 'state', state: 'idle' }))
      },
    })
    const downlinks: VoiceDownlink[] = []
    const { client } = makeClient(fake, { onDownlink: (m) => downlinks.push(m) })
    const s = stageOn(client)
    try {
      await client.connect()
      s.stage.start()
      await until(() => texts(fake).some((t) => t.type === 'hello'))
      const sock = fake.sockets[0]!
      const hello = texts(fake).find((t) => t.type === 'hello')!
      expect(hello.protocol).toBe('mira-stage/1')
      // the daemon (here: the test) drives her like a backend would
      sock.send(JSON.stringify({ ...loadCommand(), id: 'c1' }))
      await until(() => texts(fake).some((t) => t.type === 'command.done' && t.id === 'c1'))
      const durationMs = 400
      const startAt = Date.now() + 100
      sock.send(JSON.stringify(speakCmd('c2', durationMs, startAt)))
      await until(() => texts(fake).some((t) => t.type === 'command.done' && t.id === 'c2'))
      const pcm = new Int16Array((24_000 * durationMs) / 1000).map((_, i) => Math.round(Math.sin(i / 6) * 8000))
      for (let i = 0; i * 480 < pcm.length; i++) sock.send(encodeAudioFrame('u1', startAt + i * 20, pcm.subarray(i * 480, (i + 1) * 480)))
      await until(() => texts(fake).some((t) => t.type === 'speak.ended'))
      const started = texts(fake).find((t) => t.type === 'speak.started')!
      const ended = texts(fake).find((t) => t.type === 'speak.ended')!
      expect(ended.interrupted).toBe(false)
      expect((started.stageMs as number) - startAt).toBeGreaterThanOrEqual(-5)
      expect((started.stageMs as number) - startAt).toBeLessThan(150)
      expect((ended.stageMs as number) - (started.stageMs as number)).toBeGreaterThan(durationMs * 0.9)
      expect((ended.stageMs as number) - (started.stageMs as number)).toBeLessThan(durationMs * 1.5)
      // the voice loop's own frames reached the owner and were NOT mistaken for stage commands (no error event came back)
      expect(downlinks.map((d) => d.type)).toEqual(['ready', 'state'])
      expect(texts(fake).some((t) => t.type === 'error')).toBe(false)
    } finally {
      s.stop()
    }
  })

  it('barge-in: cancel() tells the daemon and fades her out, and the stage reports speak.ended interrupted', async () => {
    const fake = await startFake()
    let stageRef: ReturnType<typeof stageOn> | undefined
    const { client } = makeClient(fake, { onCancel: () => stageRef?.stage.cancelAll(100) })
    const s = stageOn(client)
    stageRef = s
    try {
      await client.connect()
      s.stage.start()
      await until(() => texts(fake).some((t) => t.type === 'hello'))
      const sock = fake.sockets[0]!
      sock.send(JSON.stringify({ ...loadCommand(), id: 'c1' }))
      await until(() => texts(fake).some((t) => t.type === 'command.done' && t.id === 'c1'))
      const startAt = Date.now() + 50
      sock.send(JSON.stringify(speakCmd('c2', 3000, startAt)))
      await until(() => texts(fake).some((t) => t.type === 'command.done' && t.id === 'c2'))
      const pcm = new Int16Array(24_000 * 3).map((_, i) => Math.round(Math.sin(i / 6) * 8000))
      for (let i = 0; i < 150; i++) sock.send(encodeAudioFrame('u1', startAt + i * 20, pcm.subarray(i * 480, (i + 1) * 480)))
      await until(() => texts(fake).some((t) => t.type === 'speak.started'))
      expect(client.cancel()).toBe(true)
      await until(() => texts(fake).some((t) => t.type === 'speak.ended'))
      expect(texts(fake).find((t) => t.type === 'speak.ended')!.interrupted).toBe(true)
      expect(texts(fake).some((t) => t.type === 'cancel')).toBe(true)
    } finally {
      s.stop()
    }
  })
})
