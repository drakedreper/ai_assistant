import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { TtsAbortError } from '@ai-assistant/stage-core'
import { LoopbackHttpError, loopbackRequest } from '../src/voice/loopbackHttp'
import { ZonosTtsProvider, findVoice, float32leToS16, maxSecondsFor, zonosControls } from '../src/voice/zonos'
import { float32Sine } from '../src/voice/testing'

/**
 * The loopback client and the ZONOS3 provider against fake servers on 127.0.0.1 (ephemeral ports): streamed float32
 * audio, the voice lookup, redirects, hangs, oversize answers and barge-in. No real ZONOS3, no network.
 */

interface Seen {
  method: string
  path: string
  body: string
}
type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void

const servers: Server[] = []
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((r) => (s.close(() => r()), s.closeAllConnections()))
})

async function serve(handler: Handler): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = []
  const s = createServer((req, res) => {
    let body = ''
    req.on('data', (c: Buffer) => (body += c.toString('utf8')))
    req.on('end', () => {
      seen.push({ method: req.method ?? '', path: req.url ?? '', body })
      handler(req, res, body)
    })
  })
  servers.push(s)
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()))
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, seen }
}

const SPEAKERS = { speakers: [{ id: 'spk-1', label: 'Imogen (British)', original_name: 'Imogen_en-British_F_1.mp3' }, { id: 'spk-2', label: 'Savannah', original_name: 'voices/Savannah_en-American_F_1.mp3' }] }

/** A ZONOS3 look-alike: speakers, health and a STREAMED float32 answer (several chunks). */
function zonosHandler(o: { ms?: number; rate?: number; speakers?: unknown; generate?: Handler } = {}): Handler {
  return (req, res, body) => {
    if (req.url === '/v2/health') return void res.end('{"status":"ok"}')
    if (req.url === '/v2/speakers') return void res.end(JSON.stringify(o.speakers ?? SPEAKERS))
    if (req.url === '/v2/generate') {
      if (o.generate) return o.generate(req, res, body)
      const rate = o.rate ?? 44_100
      const pcm = float32Sine(o.ms ?? 500, rate)
      res.writeHead(200, { 'X-Audio-Sample-Rate': String(rate), 'X-Audio-Channels': '1', 'X-Audio-Format': 'float32' })
      // three chunks, the middle one splitting a sample in two
      res.write(pcm.subarray(0, 1001))
      setTimeout(() => {
        res.write(pcm.subarray(1001, 4002))
        setTimeout(() => res.end(pcm.subarray(4002)), 5)
      }, 5)
      return
    }
    res.writeHead(404)
    res.end()
  }
}

const voice = { provider: 'zonos', voiceId: 'x', speed: 1, pitchSemitones: 0 } as never
const synth = (p: ZonosTtsProvider, text = 'Hello there.', extra: Record<string, unknown> = {}) => p.synthesize({ text, voice, emotion: 'neutral', sampleRate: 24_000, ...extra } as never)

describe('the loopback client', () => {
  it('refuses any address that is not this PC, before connecting', async () => {
    for (const bad of ['http://example.com', 'http://10.0.0.1:1919', 'http://[::1]:1919', 'http://2130706433', 'http://user@127.0.0.1:1919', 'file:///etc/passwd']) {
      await expect(loopbackRequest(bad, { method: 'GET', path: '/v2/health', timeoutMs: 500, maxBytes: 100 })).rejects.toMatchObject({ kind: 'bad_address' })
    }
    await expect(loopbackRequest('http://127.0.0.1:1', { method: 'GET', path: '/../x', timeoutMs: 500, maxBytes: 100 })).rejects.toMatchObject({ kind: 'bad_address' })
    await expect(loopbackRequest('http://127.0.0.1:1', { method: 'GET', path: '/a?b=1', timeoutMs: 500, maxBytes: 100 })).rejects.toMatchObject({ kind: 'bad_address' })
  })

  it('never follows a redirect, not even to another local port', async () => {
    const target = await serve((_q, res) => res.end('{"status":"ok"}'))
    const redirector = await serve((_q, res) => {
      res.writeHead(302, { Location: `${target.url}/v2/health` })
      res.end()
    })
    await expect(loopbackRequest(redirector.url, { method: 'GET', path: '/v2/health', timeoutMs: 1000, maxBytes: 100 })).rejects.toBeInstanceOf(LoopbackHttpError)
    expect(target.seen).toEqual([])
  })

  it('gives up on a server that hangs (timeout) and on cancel (aborted)', async () => {
    const hang = await serve(() => undefined)
    const t0 = Date.now()
    await expect(loopbackRequest(hang.url, { method: 'GET', path: '/v2/health', timeoutMs: 150, maxBytes: 100 })).rejects.toMatchObject({ kind: 'timeout' })
    expect(Date.now() - t0).toBeLessThan(2000)
    const ctl = new AbortController()
    const p = loopbackRequest(hang.url, { method: 'GET', path: '/v2/health', timeoutMs: 5000, maxBytes: 100, signal: ctl.signal })
    setTimeout(() => ctl.abort(), 50)
    await expect(p).rejects.toMatchObject({ kind: 'aborted' })
  })

  it('caps the body: too_large by default, cut when asked to truncate', async () => {
    const big = await serve((_q, res) => res.end(Buffer.alloc(100_000, 1)))
    await expect(loopbackRequest(big.url, { method: 'GET', path: '/x', timeoutMs: 2000, maxBytes: 1000 })).rejects.toMatchObject({ kind: 'too_large' })
    const cut = await loopbackRequest(big.url, { method: 'GET', path: '/x', timeoutMs: 2000, maxBytes: 1000, truncate: true })
    expect(cut.truncated).toBe(true)
    expect(cut.body.byteLength).toBe(1000)
  })
})

describe('the ZONOS3 provider', () => {
  it('finds the voice like the companion does: id, then clip file name, then label; none named: the first', () => {
    const list = SPEAKERS.speakers
    expect(findVoice(list, 'spk-2')?.id).toBe('spk-2')
    expect(findVoice(list, 'savannah')?.id).toBe('spk-2')
    expect(findVoice(list, 'Imogen_en-British_F_1')?.id).toBe('spk-1')
    expect(findVoice(list, 'british')?.id).toBe('spk-1')
    expect(findVoice(list, undefined)?.id).toBe('spk-1')
    expect(findVoice(list, 'nobody')).toBeUndefined()
  })

  it('streams float32 44.1 kHz from /v2/generate and returns s16 at the 24 kHz the pipeline asks for', async () => {
    const z = await serve(zonosHandler({ ms: 500 }))
    const p = new ZonosTtsProvider({ baseUrl: z.url, voice: () => 'Savannah' })
    const out = await synth(p, 'Hello there.')
    expect(out.sampleRate).toBe(24_000)
    expect(out.pcm.length).toBe(12_000) // 500 ms at 24 kHz
    expect(Math.max(...Array.from(out.pcm.slice(0, 2000)))).toBeGreaterThan(15_000) // a 0.5 amplitude sine
    const gen = z.seen.find((s) => s.path === '/v2/generate')!
    const body = JSON.parse(gen.body) as Record<string, unknown>
    expect(body).toMatchObject({ text: 'Hello there.', stream: true, format: 'pcm', speaker_embedding_id: 'spk-2', language: 'en_us' })
    expect(body.max_tokens).toBe(Math.ceil(maxSecondsFor('Hello there.') * 15) + 20)
    expect(body.controls).toBeUndefined() // neutral: no emotion controls
  })

  it('resolves the voice once, and again after the server says the speaker is unknown', async () => {
    let refuse = false
    const z = await serve(
      zonosHandler({
        generate: (_q, res) => {
          if (refuse) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            return void res.end('{"detail":"unknown speaker spk-1"}')
          }
          res.end(float32Sine(100))
        },
      }),
    )
    const p = new ZonosTtsProvider({ baseUrl: z.url })
    await synth(p)
    await synth(p)
    expect(z.seen.filter((s) => s.path === '/v2/speakers')).toHaveLength(1)
    refuse = true
    await expect(synth(p)).rejects.toThrow(/HTTP 400/)
    refuse = false
    await synth(p)
    expect(z.seen.filter((s) => s.path === '/v2/speakers')).toHaveLength(2)
  })

  it('sends the emotion as a ZONOS3 control with the dose factor', async () => {
    expect(zonosControls('happy', 4)).toEqual({ 'emotions.happy': 1.2 })
    expect(zonosControls('sad', 4)).toEqual({ 'emotions.sad': 2.5 })
    expect(zonosControls('neutral', 4)).toBeUndefined()
    expect(zonosControls('happy', 0)).toBeUndefined()
    const z = await serve(zonosHandler({ ms: 100 }))
    await synth(new ZonosTtsProvider({ baseUrl: z.url }), 'Great news!', { emotion: 'happy' })
    expect(JSON.parse(z.seen.find((s) => s.path === '/v2/generate')!.body).controls).toEqual({ 'emotions.happy': 1.2 })
  })

  it('cuts a runaway take at twice its expected length instead of buffering it all', async () => {
    const z = await serve(zonosHandler({ ms: 20_000 }))
    const p = new ZonosTtsProvider({ baseUrl: z.url })
    const out = await synth(p, 'Hi.')
    const maxMs = maxSecondsFor('Hi.') * 1000
    expect((out.pcm.length / 24_000) * 1000).toBeLessThanOrEqual(maxMs + 1)
    expect(p.stats.truncated).toBe(1)
  })

  it('refuses audio in a format it does not expect, and an empty answer', async () => {
    const wrong = await serve(zonosHandler({ generate: (_q, res) => (res.writeHead(200, { 'X-Audio-Format': 'int16' }), res.end(Buffer.alloc(400))) }))
    await expect(synth(new ZonosTtsProvider({ baseUrl: wrong.url }))).rejects.toThrow(/unexpected format/)
    const empty = await serve(zonosHandler({ generate: (_q, res) => res.end() }))
    await expect(synth(new ZonosTtsProvider({ baseUrl: empty.url }))).rejects.toThrow(/no audio/)
  })

  it('a hanging server fails the sentence within the deadline; barge-in aborts it at once', async () => {
    const z = await serve(zonosHandler({ generate: () => undefined }))
    const p = new ZonosTtsProvider({ baseUrl: z.url, timeoutMs: 200 })
    await expect(synth(p)).rejects.toThrow(/did not answer in time/)
    const ctl = new AbortController()
    const pending = synth(new ZonosTtsProvider({ baseUrl: z.url, timeoutMs: 10_000 }), 'Hello', { signal: ctl.signal })
    setTimeout(() => ctl.abort(), 50)
    await expect(pending).rejects.toBeInstanceOf(TtsAbortError)
  })

  it('error messages never quote the spoken text or the server address', async () => {
    const z = await serve(zonosHandler({ generate: (_q, res) => (res.writeHead(500), res.end('boom: My secret sentence')) }))
    const err = (await synth(new ZonosTtsProvider({ baseUrl: z.url }), 'My secret sentence').catch((e: unknown) => e)) as Error
    expect(err.message).not.toMatch(/secret|127\.0\.0\.1|boom/)
  })

  it('health: ok, down, never throws', async () => {
    const z = await serve(zonosHandler())
    expect((await new ZonosTtsProvider({ baseUrl: z.url }).health()).state).toBe('ok')
    expect((await new ZonosTtsProvider({ baseUrl: 'http://127.0.0.1:1', healthTimeoutMs: 300 }).health()).state).toBe('down')
  })

  it('float32 to s16: clipped, NaN silent, a partial sample ignored', () => {
    const b = Buffer.alloc(4 * 4 + 2)
    b.writeFloatLE(1.5, 0)
    b.writeFloatLE(-2, 4)
    b.writeFloatLE(Number.NaN, 8)
    b.writeFloatLE(0.5, 12)
    expect(Array.from(float32leToS16(new Uint8Array(b)))).toEqual([32767, -32767, 0, 16384])
  })
})
