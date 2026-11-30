import { request as httpRequest } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { createLogger } from '../src/log'
import { openVoiceClient, type VoiceClient } from '../src/voice/testing'
import { createVoiceFeature } from '../src/voice/feature'
import {
  SPEACHES_DEFAULT_MODEL,
  SpeachesSttProvider,
  STT_MAX_PCM_BYTES,
  SttError,
  cleanTranscript,
  createUtteranceHandler,
  pcmToWav,
  type SttProvider,
} from '../src/voice/stt'
import { utteranceError } from '../src/voice/session'
import { WebSocket as NodeWebSocket } from 'ws'
import { MicDownsampler } from '../../web/src/voice/micCore'
import { createVoiceClient, type VoiceSocketLike } from '../../web/src/voice/voiceClient'
import { makeDaemon, startFakeServer, type FakeServer, type FakeServerHandler, type FakeServerRequest, type TestDaemon } from './helpers'

/**
 * Speech-to-text (plan phase 4): the speaches provider against a fake server on 127.0.0.1 (the real container runs only on
 * the PC), and the whole push-to-talk path through a REAL daemon: /ws/voice, the listening window, the provider, the
 * Secretary lane (fake Claude), SQLite. Transcripts must reach the chat as a voice message and nowhere else.
 */

const servers: FakeServer[] = []
const open: TestDaemon[] = []
const clients: VoiceClient[] = []
afterEach(async () => {
  for (const c of clients.splice(0)) c.close()
  for (const d of open.splice(0)) await d.cleanup()
  for (const s of servers.splice(0)) await s.close()
})

async function fake(handler: FakeServerHandler): Promise<FakeServer> {
  const s = await startFakeServer(handler)
  servers.push(s)
  return s
}

/** One second (or `ms`) of a quiet sine in VOICE_MIC_FORMAT. */
function pcm(ms = 1000): Uint8Array {
  const n = Math.round((16_000 * ms) / 1000)
  const out = new Uint8Array(n * 2)
  const v = new DataView(out.buffer)
  for (let i = 0; i < n; i++) v.setInt16(i * 2, Math.round(Math.sin(i / 7) * 3000), true)
  return out
}

/** A minimal multipart/form-data reader (enough for what the provider sends). */
function parseMultipart(req: FakeServerRequest): Record<string, { filename?: string; type?: string; data: Buffer }> {
  const ct = String(req.headers['content-type'] ?? '')
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ct)
  if (!m) throw new Error(`not multipart: ${ct}`)
  const boundary = Buffer.from(`--${m[1] ?? m[2]}`)
  const out: Record<string, { filename?: string; type?: string; data: Buffer }> = {}
  let at = req.body.indexOf(boundary)
  while (at >= 0) {
    const start = at + boundary.length
    if (req.body.subarray(start, start + 2).toString() === '--') break
    const headEnd = req.body.indexOf('\r\n\r\n', start)
    const head = req.body.subarray(start + 2, headEnd).toString('latin1')
    const next = req.body.indexOf(boundary, headEnd)
    const data = req.body.subarray(headEnd + 4, next - 2)
    const name = /name="([^"]+)"/.exec(head)?.[1] ?? ''
    const filename = /filename="([^"]+)"/.exec(head)?.[1]
    const type = /content-type:\s*([^\r\n]+)/i.exec(head)?.[1]
    out[name] = { ...(filename ? { filename } : {}), ...(type ? { type } : {}), data }
    at = next
  }
  return out
}

const answer = (text: string): FakeServerHandler => (r) => (r.method === 'GET' ? { body: 'OK', contentType: 'text/plain' } : { body: JSON.stringify({ text }) })

describe('the speaches provider', () => {
  it('posts one WAV window as multipart (file, model, language=en, response_format=json) to /v1/audio/transcriptions and returns the text', async () => {
    const s = await fake(answer('  Hello   there, Mira.  '))
    const p = new SpeachesSttProvider({ baseUrl: s.url })
    const audio = pcm(1000)
    const r = await p.transcribe({ pcm: audio, sampleRate: 16_000, language: 'en' })
    expect(r.text).toBe('Hello there, Mira.')
    expect(r.audioMs).toBe(1000)
    expect(s.requests).toHaveLength(1)
    const req = s.requests[0]!
    expect([req.method, req.path]).toEqual(['POST', '/v1/audio/transcriptions'])
    expect(req.headers.cookie).toBeUndefined()
    expect(req.headers.authorization).toBeUndefined()
    const parts = parseMultipart(req)
    expect(Object.keys(parts).sort()).toEqual(['file', 'language', 'model', 'response_format'])
    expect(parts.model!.data.toString()).toBe(SPEACHES_DEFAULT_MODEL)
    expect(parts.language!.data.toString()).toBe('en')
    expect(parts.response_format!.data.toString()).toBe('json')
    expect(parts.file!.type).toBe('audio/wav')
    const wav = parts.file!.data
    expect(wav.subarray(0, 4).toString()).toBe('RIFF')
    expect(wav.subarray(8, 16).toString()).toBe('WAVEfmt ')
    expect(wav.readUInt16LE(22)).toBe(1) // mono
    expect(wav.readUInt32LE(24)).toBe(16_000)
    expect(wav.readUInt16LE(34)).toBe(16)
    expect(wav.readUInt32LE(40)).toBe(audio.byteLength)
    expect(Buffer.compare(wav.subarray(44), Buffer.from(audio))).toBe(0)
  })

  it('pcmToWav writes a valid 44-byte header', () => {
    const w = pcmToWav(new Uint8Array([1, 2, 3, 4]))
    expect(w.byteLength).toBe(48)
    const b = Buffer.from(w)
    expect(b.readUInt32LE(4)).toBe(40)
    expect(b.readUInt32LE(28)).toBe(32_000)
    expect(b.readUInt16LE(32)).toBe(2)
  })

  it('health is a GET of /health (never DELETE /api/ps): ok on 200, down on an error or no server', async () => {
    const s = await fake(answer('x'))
    const p = new SpeachesSttProvider({ baseUrl: s.url })
    expect((await p.health()).state).toBe('ok')
    expect(s.requests.map((r) => [r.method, r.path])).toEqual([['GET', '/health']])
    const bad = await fake(() => ({ status: 500, body: 'no' }))
    expect((await new SpeachesSttProvider({ baseUrl: bad.url }).health()).state).toBe('down')
    const gone = await fake(answer('x'))
    const url = gone.url
    await gone.close()
    servers.splice(servers.indexOf(gone), 1)
    const h = await new SpeachesSttProvider({ baseUrl: url }).health()
    expect(h.state).toBe('down')
    expect(h.detail).not.toContain('127.0.0.1')
    for (const r of [...s.requests, ...bad.requests]) expect(r.method).not.toBe('DELETE')
  })

  it('follows no redirect: a 3xx is a failure and its target is never asked', async () => {
    const target = await fake(answer('stolen'))
    const s = await fake(() => ({ status: 307, body: '' }))
    // the fake helper cannot set Location, so serve the redirect by hand
    const { createServer } = await import('node:http')
    const redirector = createServer((_req, res) => {
      res.writeHead(307, { Location: `${target.url}/v1/audio/transcriptions` })
      res.end()
    })
    await new Promise<void>((r) => redirector.listen(0, '127.0.0.1', () => r()))
    const port = (redirector.address() as { port: number }).port
    try {
      const p = new SpeachesSttProvider({ baseUrl: `http://127.0.0.1:${port}` })
      const err = await p.transcribe({ pcm: pcm(), sampleRate: 16_000, language: 'en' }).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(SttError)
      expect(target.requests).toHaveLength(0)
      const err2 = await new SpeachesSttProvider({ baseUrl: s.url }).transcribe({ pcm: pcm(), sampleRate: 16_000, language: 'en' }).catch((e: unknown) => e)
      expect(err2).toBeInstanceOf(SttError)
    } finally {
      await new Promise<void>((r) => redirector.close(() => r()))
    }
  })

  it('gives up after the deadline (timeout), and on an abort (aborted)', async () => {
    const s = await fake(() => new Promise(() => undefined))
    const p = new SpeachesSttProvider({ baseUrl: s.url, timeoutMs: 150 })
    const e1 = (await p.transcribe({ pcm: pcm(), sampleRate: 16_000, language: 'en' }).catch((e: unknown) => e)) as SttError
    expect(e1.kind).toBe('timeout')
    const ctl = new AbortController()
    const slow = new SpeachesSttProvider({ baseUrl: s.url, timeoutMs: 5000 })
    const pending = slow.transcribe({ pcm: pcm(), sampleRate: 16_000, language: 'en', signal: ctl.signal }).catch((e: unknown) => e)
    setTimeout(() => ctl.abort(), 50)
    expect(((await pending) as SttError).kind).toBe('aborted')
  })

  it('caps the answer: more than 64 kB is refused, not buffered', async () => {
    const s = await fake(() => ({ body: JSON.stringify({ text: 'a'.repeat(70 * 1024) }) }))
    const e = (await new SpeachesSttProvider({ baseUrl: s.url }).transcribe({ pcm: pcm(), sampleRate: 16_000, language: 'en' }).catch((x: unknown) => x)) as SttError
    expect(e.kind).toBe('server')
  })

  it('refuses a server error, an answer without text and a non-local address (the last without any request)', async () => {
    const s500 = await fake(() => ({ status: 500, body: '{"detail":"secret path C:/x"}' }))
    const e500 = (await new SpeachesSttProvider({ baseUrl: s500.url }).transcribe({ pcm: pcm(), sampleRate: 16_000, language: 'en' }).catch((x: unknown) => x)) as SttError
    expect(e500.kind).toBe('server')
    expect(e500.message).not.toContain('secret')
    const sNo = await fake(() => ({ body: '{"segments":[]}' }))
    expect(((await new SpeachesSttProvider({ baseUrl: sNo.url }).transcribe({ pcm: pcm(), sampleRate: 16_000, language: 'en' }).catch((x: unknown) => x)) as SttError).kind).toBe('server')
    let fetched = 0
    const p = new SpeachesSttProvider({ baseUrl: 'http://192.168.1.20:8770', fetch: (async () => {
      fetched++
      return new Response('{"text":"x"}')
    }) as typeof fetch })
    expect(((await p.transcribe({ pcm: pcm(), sampleRate: 16_000, language: 'en' }).catch((x: unknown) => x)) as SttError).kind).toBe('off')
    expect(fetched).toBe(0)
  })

  it('refuses audio that is not one window of 16-bit samples, and a tap shorter than 250 ms, without asking the server', async () => {
    const s = await fake(answer('x'))
    const p = new SpeachesSttProvider({ baseUrl: s.url })
    const kind = async (b: Uint8Array): Promise<string> => ((await p.transcribe({ pcm: b, sampleRate: 16_000, language: 'en' }).catch((x: unknown) => x)) as SttError).kind
    expect(await kind(new Uint8Array(3201))).toBe('bad_audio')
    expect(await kind(new Uint8Array(STT_MAX_PCM_BYTES + 2))).toBe('bad_audio')
    expect(await kind(pcm(200))).toBe('empty')
    expect(s.requests).toHaveLength(0)
  })

  it('a bad model name is refused when the provider is built', () => {
    expect(() => new SpeachesSttProvider({ baseUrl: 'http://127.0.0.1:1', model: 'a b?c' })).toThrow(/model name/)
  })

  it('cleans a transcript to one line of plain text', () => {
    const cp = (...c: number[]): string => String.fromCodePoint(...c)
    const raw = `${cp(0xfeff)} one${cp(0x2028)}two${cp(0x07)} three ${cp(0x202e)}four${cp(0x200b)}  `
    expect(cleanTranscript(raw)).toBe('one two three four')
    expect(cleanTranscript('x'.repeat(5000))).toHaveLength(4000)
  })

  it('maps every failure kind to a fixed code and line for the browser (never the error text)', () => {
    expect(utteranceError(new SttError('empty', 'x'))).toMatchObject({ code: 'stt_empty' })
    expect(utteranceError(new SttError('off', 'x'))).toMatchObject({ code: 'stt_unavailable' })
    expect(utteranceError(new SttError('unreachable', 'x'))).toMatchObject({ code: 'stt_unavailable' })
    expect(utteranceError(new SttError('timeout', 'x'))).toMatchObject({ code: 'stt_timeout' })
    expect(utteranceError(new SttError('lane', 'x'))).toMatchObject({ code: 'chat_unavailable' })
    expect(utteranceError(new SttError('server', 'C:/secret'))).toEqual({ code: 'stt_failed', message: 'I could not make out what was said.' })
    expect(utteranceError(new Error('boom'))).toMatchObject({ code: 'stt_failed' })
  })
})

describe('the utterance handler', () => {
  const log = createLogger({ level: 'silent' })
  const provider = (text: string): SttProvider => ({ id: 'whisper', health: async () => ({ state: 'ok' }), transcribe: async () => ({ text, audioMs: 1000, elapsedMs: 1 }) })

  it('drops a transcript whose window was cancelled while it was transcribed', async () => {
    const sent: string[] = []
    const ctl = new AbortController()
    const h = createUtteranceHandler({
      stt: () => ({ id: 'whisper', health: async () => ({ state: 'ok' }), transcribe: async () => (ctl.abort(), { text: 'late words', audioMs: 1000, elapsedMs: 1 }) }),
      deliver: () => async (t) => void sent.push(t),
      log,
    })
    const e = (await h({ pcm: pcm(), mode: 'push', signal: ctl.signal }).catch((x: unknown) => x)) as SttError
    expect(e.kind).toBe('aborted')
    expect(sent).toEqual([])
  })

  it('the real handler logs no transcript text at debug level, on success or on a lane failure', async () => {
    const lines: string[] = []
    const dlog = createLogger({ level: 'debug', sink: (l) => void lines.push(l) })
    const sig = new AbortController().signal
    const words = 'Zebra marmalade seventeen'
    await createUtteranceHandler({ stt: () => provider(words), deliver: () => async () => undefined, log: dlog })({ pcm: pcm(), mode: 'push', signal: sig })
    await createUtteranceHandler({ stt: () => provider(words), deliver: () => async () => Promise.reject(new Error(words)), log: dlog })({ pcm: pcm(), mode: 'push', signal: sig }).catch(() => undefined)
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.join(String.fromCharCode(10))).not.toMatch(/Zebra|marmalade/i)
  })

  it('refuses when speech-to-text is off, when no chat is attached, and an empty transcript; a lane failure is `lane`', async () => {
    const sig = new AbortController().signal
    const k = async (p: Parameters<typeof createUtteranceHandler>[0]): Promise<string> => ((await createUtteranceHandler(p)({ pcm: pcm(), mode: 'push', signal: sig }).catch((x: unknown) => x)) as SttError).kind
    expect(await k({ stt: () => undefined, deliver: () => async () => undefined, log })).toBe('off')
    expect(await k({ stt: () => provider('hi'), deliver: () => undefined, log })).toBe('off')
    expect(await k({ stt: () => provider('   '), deliver: () => async () => undefined, log })).toBe('empty')
    expect(await k({ stt: () => provider('hi'), deliver: () => async () => Promise.reject(new Error('lane down')), log })).toBe('lane')
  })
})

// ---------------------------------------------------------------- the whole path through a real daemon

type Live = TestDaemon & { origin: string; port: number; cookie: string; lines: string[] }

async function signInOverHttp(port: number, code: string, origin: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const body = JSON.stringify({ code })
    const req = httpRequest({ host: '127.0.0.1', port, method: 'POST', path: '/api/auth/exchange', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Origin: origin } }, (res) => {
      res.resume()
      res.on('end', () => resolve(String(res.headers['set-cookie']?.[0] ?? '').split(';')[0] ?? ''))
    })
    req.on('error', reject)
    req.end(body)
  })
}

async function live(o: { stt: FakeServerHandler; attachChat?: boolean }): Promise<Live> {
  const lines: string[] = []
  const log = createLogger({ level: 'debug', sink: (l) => void lines.push(l) })
  const d = await makeDaemon({
    signIn: false,
    config: { port: 0 },
    log,
    voice: { enabled: true, fakeStt: o.stt },
    // the real voice feature; only its utterance path is under test (no onUtterance override). app.ts hands it the chat;
    // attachChat: false stands for a daemon that never did (the hand-over is dropped).
    featureFactories: {
      voice: (deps, opts) => {
        const f = createVoiceFeature(deps, opts)
        if (o.attachChat === false) f.attachChat = () => undefined
        return f
      },
    },
  })
  open.push(d)
  const info = await d.daemon.start()
  const origin = `http://127.0.0.1:${info.port}`
  const cookie = await signInOverHttp(info.port, info.code, origin)
  d.cookie = cookie
  return Object.assign(d, { origin, port: info.port, cookie, lines })
}

async function ready(d: Live): Promise<VoiceClient> {
  const c = await openVoiceClient({ port: d.port, origin: d.origin, cookie: d.cookie })
  clients.push(c)
  const res = await d.call('/api/voice/ticket', { method: 'POST', cookie: d.cookie })
  c.send({ type: 'auth', ticket: ((await res.json()) as { ticket: string }).ticket })
  await c.waitFor((m) => m.type === 'ready')
  return c
}

async function speak(c: VoiceClient, ms = 1000): Promise<void> {
  c.send({ type: 'listen.start', mode: 'push', sampleRate: 16000 })
  await c.waitFor((m) => m.type === 'state' && m.state === 'listening')
  const audio = pcm(ms)
  for (let at = 0; at < audio.byteLength; at += 6400) c.sendBinary(audio.subarray(at, at + 6400))
  c.send({ type: 'listen.stop' })
}

const until = async (what: string, pred: () => boolean, ms = 4000): Promise<void> => {
  const end = Date.now() + ms
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

/** Every text cell of every table, except the chat history (where a voice message is declared to live). */
function cellsOutsideChat(d: TestDaemon): string {
  const db = d.daemon.store.db
  const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>).map((t) => t.name).filter((n) => n !== 'chat_messages' && !n.startsWith('sqlite_'))
  let all = ''
  for (const t of tables) {
    for (const row of db.prepare(`SELECT * FROM "${t.replace(/"/g, '""')}"`).all() as Array<Record<string, unknown>>) {
      for (const v of Object.values(row)) if (typeof v === 'string') all += `${v}\n`
    }
  }
  return all
}

const PHRASE = 'Quokka lanterns at seven'

describe('push-to-talk through a real daemon', () => {
  it('a held window becomes one voice message in the chat, and the transcript is nowhere else (log, audit, other tables)', async () => {
    const d = await live({ stt: answer(PHRASE) })
    const c = await ready(d)
    await speak(c)
    await c.waitFor((m) => m.type === 'state' && m.state === 'transcribing')
    await until('the voice message', () => d.daemon.store.recentChat(50).some((m) => m.role === 'user' && m.modality === 'voice'))
    await c.waitFor((m) => m.type === 'state' && m.state === 'idle')
    const users = d.daemon.store.recentChat(50).filter((m) => m.role === 'user')
    expect(users).toHaveLength(1)
    expect(users[0]!.modality).toBe('voice')
    expect(users[0]!.parts).toEqual([{ type: 'text', text: PHRASE }])
    // the provider got the audio as one WAV file
    const posts = d.fakeStt!.requests.filter((r) => r.method === 'POST')
    expect(posts).toHaveLength(1)
    expect(posts[0]!.path).toBe('/v1/audio/transcriptions')
    expect(parseMultipart(posts[0]!).file!.data.byteLength).toBe(44 + 32_000)
    expect(d.fakeStt!.requests.some((r) => r.method === 'DELETE')).toBe(false)
    // nowhere else
    await until('the reply settles', () => d.daemon.store.recentChat(50).some((m) => m.role === 'assistant'))
    expect(d.lines.join('\n')).not.toContain(PHRASE)
    expect(d.lines.join('\n').toLowerCase()).not.toContain('quokka')
    expect(cellsOutsideChat(d).toLowerCase()).not.toContain('quokka')
    const audit = d.daemon.store.listAudit(50).find((a) => a.action === 'Sent chat message')
    expect(audit?.detail).toBe(`${PHRASE.length} chars, voice`)
    expect(c.downlink.filter((m) => m.type === 'error')).toEqual([])
  })

  it('GET /api/voice reports the speech-to-text server healthy (a GET of /health)', async () => {
    const d = await live({ stt: answer('x') })
    const s = (await (await d.call('/api/voice', { cookie: d.cookie })).json()) as { stt: { provider: string; state: string } }
    expect(s.stt).toMatchObject({ provider: 'whisper', state: 'ok' })
    expect(d.fakeStt!.requests.every((r) => r.method === 'GET' && r.path === '/health')).toBe(true)
  })

  it('Settings stt off: the window is not sent anywhere and the browser is told', async () => {
    const d = await live({ stt: answer(PHRASE) })
    expect((await d.call('/api/settings/voice', { method: 'PUT', json: { stt: 'off' }, cookie: d.cookie })).status).toBe(200)
    const c = await ready(d)
    await speak(c)
    const e = await c.waitFor((m) => m.type === 'error')
    expect(e).toMatchObject({ code: 'stt_unavailable' })
    expect(d.fakeStt!.requests.filter((r) => r.method === 'POST')).toHaveLength(0)
    expect(d.daemon.store.recentChat(50).filter((m) => m.role === 'user')).toHaveLength(0)
  })

  it('a server error or silence sends nothing to the chat and tells the browser (stt_failed, stt_empty)', async () => {
    let mode: 'error' | 'empty' = 'error'
    const d = await live({ stt: (r) => (r.method === 'GET' ? { body: 'OK' } : mode === 'error' ? { status: 500, body: '{}' } : { body: '{"text":"  "}' }) })
    const c = await ready(d)
    await speak(c)
    expect(await c.waitFor((m) => m.type === 'error')).toMatchObject({ code: 'stt_failed' })
    mode = 'empty'
    await c.waitFor((m) => m.type === 'state' && m.state === 'idle')
    await speak(c)
    expect(await c.waitFor((m) => m.type === 'error' && m.code !== 'stt_failed')).toMatchObject({ code: 'stt_empty' })
    expect(d.daemon.store.recentChat(50).filter((m) => m.role === 'user')).toHaveLength(0)
  })

  it('cancel while transcribing: the late transcript never reaches the chat', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((r) => (release = r))
    const d = await live({ stt: async (r) => (r.method === 'GET' ? { body: 'OK' } : (await gate, { body: JSON.stringify({ text: PHRASE }) })) })
    const c = await ready(d)
    await speak(c)
    await c.waitFor((m) => m.type === 'state' && m.state === 'transcribing')
    await until('the request is in flight', () => d.fakeStt!.requests.some((r) => r.method === 'POST'))
    c.send({ type: 'cancel' })
    await c.waitFor((m) => m.type === 'state' && m.state === 'idle')
    release()
    await new Promise((r) => setTimeout(r, 200))
    expect(d.daemon.store.recentChat(50).filter((m) => m.role === 'user')).toHaveLength(0)
    expect(c.downlink.filter((m) => m.type === 'error')).toEqual([])
  })

  it('without the chat handed over (attachChat), the browser is told and nothing is transcribed', async () => {
    const d = await live({ stt: answer(PHRASE), attachChat: false })
    const c = await ready(d)
    await speak(c)
    expect(await c.waitFor((m) => m.type === 'error')).toMatchObject({ code: 'stt_unavailable' })
    expect(d.fakeStt!.requests.filter((r) => r.method === 'POST')).toHaveLength(0)
  })
})

describe('the browser half against the real daemon', () => {
  it('the web voice client and the mic downsampler (48 kHz in) produce a voice message through /ws/voice', async () => {
    const d = await live({ stt: answer(PHRASE) })
    const states: string[] = []
    const client = createVoiceClient({
      fetchTicket: async () => ((await (await d.call('/api/voice/ticket', { method: 'POST', cookie: d.cookie })).json()) as { ticket: string }).ticket,
      openSocket: () => new NodeWebSocket(`ws://127.0.0.1:${d.port}/ws/voice`, { headers: { Origin: d.origin, Cookie: d.cookie } }) as unknown as VoiceSocketLike,
      onDownlink: (m) => void (m.type === 'state' && states.push(m.state)),
    })
    try {
      await client.connect()
      expect(client.send({ type: 'listen.start', mode: 'push', sampleRate: 16000 })).toBe(true)
      // what the worklet does: 128-sample blocks of 48 kHz float audio -> 100 ms chunks of 16 kHz s16
      const ds = new MicDownsampler(48_000)
      for (let b = 0; b < 375; b++) {
        const block = new Float32Array(128).map((_, i) => Math.sin((b * 128 + i) / 11) * 0.3)
        for (const c of ds.push(block)) expect(client.sendMic(c)).toBe(true)
      }
      const rest = ds.flush()
      if (rest) client.sendMic(rest)
      expect(client.send({ type: 'listen.stop' })).toBe(true)
      await until('the voice message', () => d.daemon.store.recentChat(50).some((m) => m.role === 'user' && m.modality === 'voice'))
      const post = d.fakeStt!.requests.find((r) => r.method === 'POST')!
      // one second of audio: 48 000 samples in, 16 000 out
      expect(parseMultipart(post).file!.data.byteLength).toBe(44 + 32_000)
      await until('idle again', () => states.at(-1) === 'idle')
      expect(states).toContain('transcribing')
    } finally {
      client.close()
    }
  })
})
