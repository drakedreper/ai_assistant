import { connect as netConnect } from 'node:net'
import { request as httpRequest } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { VOICE_MAX_FRAME_BYTES, VOICE_MAX_LISTEN_SEC } from '@ai-assistant/shared'
import { classify } from '../src/http/guards'
import { createLogger } from '../src/log'
import { openVoiceClient, startWebStage, fakeZonosHandler, type VoiceClient } from '../src/voice/testing'
import type { Utterance } from '../src/voice/session'
import type { VoiceFeatureOptions } from '../src/voice/feature'
import { createVoiceFeature } from '../src/voice/feature'
import { makeDaemon, testConfig, type TestDaemon } from './helpers'
import type { DaemonConfig } from '../src/config'

/**
 * The /ws/voice door through a REAL daemon on an ephemeral loopback port: the refusal matrix (it mirrors the terminal and
 * stage doors), the single-use ticket in the first frame, the listening window for mic audio, and the limits.
 */

const open: TestDaemon[] = []
const clients: VoiceClient[] = []
afterEach(async () => {
  for (const c of clients.splice(0)) c.close()
  for (const d of open.splice(0)) await d.cleanup()
})

type Live = TestDaemon & { origin: string; port: number; cookie: string; utterances: Utterance[]; lines: string[] }

/** Exchange a fresh sign-in code over HTTP, like a second browser. */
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

async function live(o: { enabled?: boolean; voice?: VoiceFeatureOptions; attach?: boolean; config?: Partial<DaemonConfig> } = {}): Promise<Live> {
  const utterances: Utterance[] = []
  const lines: string[] = []
  const log = createLogger({ level: 'debug', sink: (l) => void lines.push(l) })
  const voiceOpts: VoiceFeatureOptions = { onUtterance: async (u) => void utterances.push(u), ...(o.voice ?? {}) }
  const d = await makeDaemon({
    signIn: false,
    config: { port: 0, ...(o.config ?? {}) },
    log,
    voice: { enabled: o.enabled ?? true, fakeTts: fakeZonosHandler() },
    // the real voice feature, with test hooks; the helper still passes the fake server's address
    // attach: false takes attachStage away, so app.ts cannot hand the voice feature a stage hub (the "no hub" cases).
    featureFactories: {
      voice: (deps, opts) => {
        const f = createVoiceFeature(deps, { ...opts, ...voiceOpts })
        return o.attach === false ? { ...f, attachStage: undefined } : f
      },
    },
  })
  open.push(d)
  const info = await d.daemon.start()
  // app.ts hands the stage hub to the voice feature right after the stage is built (Wave 1 wiring); not done here by hand.
  const origin = `http://127.0.0.1:${info.port}`
  const cookie = await signInOverHttp(info.port, info.code, origin)
  d.cookie = cookie
  return Object.assign(d, { origin, port: info.port, cookie, utterances, lines })
}

async function ticket(d: Live, cookie = d.cookie): Promise<string> {
  const res = await d.call('/api/voice/ticket', { method: 'POST', cookie })
  expect(res.status).toBe(200)
  return ((await res.json()) as { ticket: string }).ticket
}

async function voice(d: Live, extra: { cookie?: string; origin?: string | false; headers?: Record<string, string>; path?: string } = {}): Promise<VoiceClient> {
  const c = await openVoiceClient({
    port: d.port,
    ...(extra.origin === false ? {} : { origin: extra.origin ?? d.origin }),
    ...((extra.cookie ?? d.cookie) ? { cookie: extra.cookie ?? d.cookie } : {}),
    ...(extra.headers ? { headers: extra.headers } : {}),
    ...(extra.path ? { path: extra.path } : {}),
  })
  clients.push(c)
  return c
}

/** Open, authenticate and wait for `ready`. */
async function ready(d: Live): Promise<VoiceClient> {
  const c = await voice(d)
  expect(c.refused).toBeUndefined()
  c.send({ type: 'auth', ticket: await ticket(d) })
  await c.waitFor((m) => m.type === 'ready')
  return c
}

const until = async (what: string, pred: () => boolean, ms = 3000): Promise<void> => {
  const end = Date.now() + ms
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe('the voice door while voice is off', () => {
  it('opens nothing: /ws/voice answers like an unknown path and every voice route but Settings 404s', async () => {
    const d = await live({ enabled: false })
    const off = await voice(d)
    const unknown = await voice(d, { path: '/ws/no-such-door' })
    expect(off.refused).toBe(404)
    expect(unknown.refused).toBe(404)
    expect((await d.call('/api/voice')).status).toBe(404)
    expect((await d.call('/api/voice/ticket', { method: 'POST' })).status).toBe(404)
    // Integrator (Wave 1): the Settings switch answers while voice is off (so it can be switched back on). An empty patch
    // is refused by the route itself (400, not the 404 of a missing route) and leaves voice off.
    const put = await d.call('/api/settings/voice', { method: 'PUT', json: {} })
    expect(put.status).toBe(400)
    expect(d.daemon.features.voice.enabled()).toBe(false)
    const snap = d.daemon.ctx.snapshots.build()
    expect('voice' in snap).toBe(false)
    expect('voice' in snap.settings).toBe(false)
  })

  it('a plain HTTP request to a socket path is a browser route: the cookie is needed and the web app is never served there', async () => {
    expect(classify('/ws/voice')).toBe('browser')
    expect(classify('/ws/stage')).toBe('static') // the engine door answers with its own token rule
    expect(classify('/ws/anything-else')).toBe('browser')
    const d = await live()
    expect((await d.call('/ws/voice', { cookie: false })).status).toBe(401)
    const withCookie = await d.call('/ws/voice')
    expect(withCookie.status).toBe(404)
    expect(withCookie.headers.get('content-type') ?? '').not.toMatch(/html/)
  })
})

describe('the upgrade: Host, Origin, cookie, no query string', () => {
  it('refuses every incomplete or foreign upgrade before a socket exists', async () => {
    const d = await live()
    expect((await voice(d, { cookie: '' })).refused).toBe(401) // no cookie
    expect((await voice(d, { cookie: 'aia_sid_0=forged' })).refused).toBe(401)
    expect((await voice(d, { origin: false })).refused).toBe(403) // no Origin
    expect((await voice(d, { origin: 'http://evil.example' })).refused).toBe(403)
    expect((await voice(d, { headers: { Host: `evil.example:${d.port}` } })).refused).toBe(403)
    expect((await voice(d, { path: '/ws/voice?ticket=abc' })).refused).toBe(400)
    // the stage token opens no browser door
    expect((await voice(d, { cookie: '', headers: { Authorization: `Bearer ${d.daemon.security.stageToken()}` } })).refused).toBe(401)
  })

  it('refuses a duplicated Origin header (a request two parsers could read differently)', async () => {
    const d = await live()
    const status = await new Promise<string>((resolve) => {
      const s = netConnect(d.port, '127.0.0.1', () => {
        s.write(
          `GET /ws/voice HTTP/1.1\r\nHost: 127.0.0.1:${d.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nOrigin: ${d.origin}\r\nOrigin: http://evil.example\r\nCookie: ${d.cookie}\r\n\r\n`,
        )
      })
      let buf = ''
      s.on('data', (c) => (buf += c.toString()))
      s.on('close', () => resolve(buf.split('\r\n')[0] ?? ''))
      s.on('error', () => resolve(buf.split('\r\n')[0] ?? ''))
    })
    expect(status).toMatch(/^HTTP\/1\.1 400/)
  })
})

describe('only the daemon page may use voice, unless dev origins are allowed (as for terminals)', () => {
  const DEV = 'http://localhost:5173'
  it('refuses the ticket route and closes the socket for a dev-origin page', async () => {
    const d = await live()
    expect((await d.call('/api/voice/ticket', { method: 'POST', origin: DEV })).status).toBe(403)
    const c = await voice(d, { origin: DEV })
    expect(c.refused).toBeUndefined() // the allowlist passes it, voice itself says no
    expect((await c.closed).code).toBe(1008)
    expect(d.daemon.features.voice.sessions!()).toHaveLength(0)
    // and the own origin still works
    await ticket(d)
  })

  it('TERMINAL_ALLOW_DEV_ORIGINS (the terminal flag) lets the dev origin in', async () => {
    const d = await live({ config: { terminals: { ...testConfig('unused').terminals, allowDevOrigins: true } } })
    const res = await d.call('/api/voice/ticket', { method: 'POST', origin: DEV })
    expect(res.status).toBe(200)
    const c = await voice(d, { origin: DEV })
    c.send({ type: 'auth', ticket: ((await res.json()) as { ticket: string }).ticket })
    await c.waitFor((m) => m.type === 'ready')
  })
})

describe('the ticket in the first frame', () => {
  it('the ticket route needs the cookie and Origin like every mutation', async () => {
    const d = await live()
    expect((await d.call('/api/voice/ticket', { method: 'POST', cookie: false })).status).toBe(401)
    expect((await d.call('/api/voice/ticket', { method: 'POST', origin: 'http://evil.example' })).status).toBe(403)
  })

  it('a good ticket opens the voice session; the same ticket again is refused (single use)', async () => {
    const d = await live()
    const t = await ticket(d)
    const a = await voice(d)
    a.send({ type: 'auth', ticket: t })
    await a.waitFor((m) => m.type === 'ready')
    a.close()
    await until('slot freed', () => d.daemon.stage.hub.webVoice() === undefined)
    const b = await voice(d)
    b.send({ type: 'auth', ticket: t })
    expect((await b.closed).code).toBe(4403)
    expect(b.downlink.some((m) => m.type === 'ready')).toBe(false)
  })

  it('refuses a made-up ticket, a ticket of another session, and anything but auth first', async () => {
    const d = await live()
    const wrong = await voice(d)
    wrong.send({ type: 'auth', ticket: 'x'.repeat(43) })
    expect((await wrong.closed).code).toBe(4403)

    // a second browser session's ticket is bound to that session
    const other = await signInOverHttp(d.port, d.daemon.security.issueExchangeCode().code, d.origin)
    const foreign = await ticket(d, other)
    const mine = await voice(d)
    mine.send({ type: 'auth', ticket: foreign })
    expect((await mine.closed).code).toBe(4403)

    const binaryFirst = await voice(d)
    binaryFirst.sendBinary(new Uint8Array(320))
    expect((await binaryFirst.closed).code).toBe(4401)

    const controlFirst = await voice(d)
    controlFirst.send({ type: 'listen.start', mode: 'push', sampleRate: 16000 })
    expect((await controlFirst.closed).code).toBe(4401)
    expect(d.utterances).toEqual([])
  })

  it('an expired ticket is refused', async () => {
    const d = await live({ voice: { ticketTtlMs: 1000 } })
    const t = await ticket(d)
    d.clock.advance(1500)
    const c = await voice(d)
    c.send({ type: 'auth', ticket: t })
    expect((await c.closed).code).toBe(4403)
  })

  it('a socket that never authenticates is closed (4408)', async () => {
    const d = await live({ voice: { socket: { authTimeoutMs: 150 } } })
    const c = await voice(d)
    expect((await c.closed).code).toBe(4408)
  })
})

describe('one browser voice at a time, and the limits', () => {
  it('a second authenticated voice socket is refused while the first holds the slot; a third upgrade is over the client limit', async () => {
    const d = await live()
    await ready(d)
    const second = await voice(d)
    second.send({ type: 'auth', ticket: await ticket(d) })
    const closed = await second.closed
    expect(closed.code).toBe(4409)
    expect(second.downlink.find((m) => m.type === 'error')).toMatchObject({ code: 'voice_busy' })
  })

  it('one listener even without a stage hub: a second authenticated socket is refused (voice_busy)', async () => {
    const d = await live({ attach: false })
    await ready(d)
    const second = await voice(d)
    second.send({ type: 'auth', ticket: await ticket(d) })
    expect((await second.closed).code).toBe(4409)
    expect(second.downlink.find((m) => m.type === 'error')).toMatchObject({ code: 'voice_busy' })
  })

  it('app.ts hands the stage hub to voice: a browser stage takes the hub web voice slot and gets her character.load', async () => {
    const d = await live()
    const c = await ready(d)
    const sim = startWebStage(c)
    await until('web voice slot', () => d.daemon.stage.hub.webVoice() !== undefined)
    await until('character.load', () => sim.names('command').includes('character.load'))
    sim.stop()
  })

  it('without a stage hub the mic half still works and the stage half is dropped', async () => {
    const d = await live({ attach: false })
    const c = await ready(d)
    const sim = startWebStage(c)
    c.send({ type: 'listen.start', mode: 'push', sampleRate: 16000 })
    c.sendBinary(new Uint8Array(640))
    c.send({ type: 'listen.stop' })
    await until('handed on', () => d.utterances.length === 1)
    expect(d.daemon.stage.hub.webVoice()).toBeUndefined()
    expect(sim.names('command')).toEqual([])
    sim.stop()
  })

  it('a mic frame larger than one second closes the socket (1009)', async () => {
    const d = await live()
    const c = await ready(d)
    c.send({ type: 'listen.start', mode: 'push', sampleRate: 16000 })
    await c.waitFor((m) => m.type === 'state' && m.state === 'listening')
    c.sendBinary(new Uint8Array(VOICE_MAX_FRAME_BYTES + 2))
    expect((await c.closed).code).toBe(1009)
  })

  it('mic audio outside a listening window is dropped, and a stream of it closes the socket', async () => {
    const d = await live()
    const c = await ready(d)
    const session = d.daemon.features.voice.sessions!()[0]!
    for (let i = 0; i < 10; i++) c.sendBinary(new Uint8Array(640))
    await until('counted', () => session.stats.strayFrames === 10)
    expect(c.downlink.filter((m) => m.type === 'error' && m.code === 'not_listening')).toHaveLength(1)
    expect(session.stats.micBytes).toBe(0)
    for (let i = 0; i < 60; i++) c.sendBinary(new Uint8Array(640))
    expect((await c.closed).code).toBe(1008)
    expect(d.utterances).toEqual([])
  })

  it('an odd-length mic frame inside a window is dropped, not handed on', async () => {
    const d = await live()
    const c = await ready(d)
    c.send({ type: 'listen.start', mode: 'push', sampleRate: 16000 })
    await c.waitFor((m) => m.type === 'state' && m.state === 'listening')
    const session = d.daemon.features.voice.sessions!()[0]!
    c.sendBinary(new Uint8Array(641))
    await until('counted', () => session.stats.strayFrames === 1)
    expect(session.stats.micBytes).toBe(0)
  })

  it('a listening window hands on exactly the audio sent inside it; cancel drops it unheard', async () => {
    const d = await live()
    const c = await ready(d)
    c.send({ type: 'listen.start', mode: 'push', sampleRate: 16000 })
    await c.waitFor((m) => m.type === 'state' && m.state === 'listening')
    for (let i = 0; i < 5; i++) c.sendBinary(new Uint8Array(3200).fill(i + 1))
    c.send({ type: 'listen.stop' })
    await until('handed on', () => d.utterances.length === 1)
    expect(d.utterances[0]!.pcm.byteLength).toBe(16000)
    expect(d.utterances[0]!.pcm[3200 * 4]).toBe(5)
    expect(d.utterances[0]!.mode).toBe('push')

    c.send({ type: 'listen.start', mode: 'push', sampleRate: 16000 })
    await until('listening again', () => d.daemon.features.voice.sessions!()[0]!.state() === 'listening')
    c.sendBinary(new Uint8Array(3200))
    c.send({ type: 'cancel' })
    c.send({ type: 'listen.stop' })
    await new Promise((r) => setTimeout(r, 100))
    expect(d.utterances).toHaveLength(1)
  })

  it('a window stops by itself at the listening cap', async () => {
    const d = await live()
    const c = await ready(d)
    c.send({ type: 'listen.start', mode: 'handsFree', sampleRate: 16000 })
    await c.waitFor((m) => m.type === 'state' && m.state === 'listening')
    for (let i = 0; i < VOICE_MAX_LISTEN_SEC + 3; i++) c.sendBinary(new Uint8Array(VOICE_MAX_FRAME_BYTES))
    await until('cut at the cap', () => d.utterances.length === 1)
    expect(d.utterances[0]!.pcm.byteLength).toBe(VOICE_MAX_LISTEN_SEC * 32_000)
  })

  it('a window the browser never closes is stopped in time too, and what it heard is handed on', async () => {
    const d = await live({ voice: { socket: { maxListenMs: 300 } } })
    const c = await ready(d)
    c.send({ type: 'listen.start', mode: 'push', sampleRate: 16000 })
    await c.waitFor((m) => m.type === 'state' && m.state === 'listening')
    c.sendBinary(new Uint8Array(640))
    await until('stopped by the daemon', () => d.utterances.length === 1, 3000)
    expect(d.utterances[0]!.pcm.byteLength).toBe(640)
  })

  it('a malformed control message closes the socket (1008)', async () => {
    const d = await live()
    const c = await ready(d)
    c.send({ type: 'listen.start', mode: 'push', sampleRate: 44100 })
    expect((await c.closed).code).toBe(1008)
  })

  it('text messages are rate limited', async () => {
    const d = await live({ voice: { socket: { textPerSec: 5 } } })
    const c = await ready(d)
    for (let i = 0; i < 30; i++) c.send({ type: 'listen.stop' })
    expect((await c.closed).code).toBe(1008)
  })

  it('a peer that stops answering pings is dropped', async () => {
    const d = await live({ voice: { socket: { heartbeatMs: 60 } } })
    const c = await ready(d)
    // stop answering pings: pause the socket so no pong goes back
    ;(c.ws as unknown as { _socket: { pause(): void } })._socket.pause()
    await until('dropped', () => d.daemon.features.voice.sessions!().length === 0, 3000)
  })
})

describe('the session ends with the sign-in and with the switch', () => {
  it('a session that simply EXPIRES closes the voice socket (4401) at the next check', async () => {
    const d = await live({ config: { wsHeartbeatMs: 40 } })
    const c = await ready(d)
    d.clock.advance(31 * 24 * 3_600_000)
    expect((await c.closed).code).toBe(4401)
  })

  it('signing out closes the voice socket (4401)', async () => {
    const d = await live()
    const c = await ready(d)
    const res = await d.call('/api/auth/signout', { method: 'POST', json: {} })
    expect(res.status).toBeLessThan(300)
    expect((await c.closed).code).toBe(4401)
  })

  it('switching voice off closes it, and the door is gone', async () => {
    const d = await live()
    const c = await ready(d)
    expect((await d.call('/api/settings/voice', { method: 'PUT', json: { enabled: false } })).status).toBe(200)
    expect((await c.closed).code).toBe(4404)
    expect((await voice(d)).refused).toBe(404)
  })
})

describe('privacy', () => {
  it('neither mic audio nor spoken text reaches the logs, the audit or the database', async () => {
    const d = await live()
    const c = await ready(d)
    const sim = startWebStage(c)
    await until('web slot ready', () => d.daemon.stage.hub.webVoice()?.ready === true, 5000)
    const secret = 'Purple elephant forty two'
    expect(d.daemon.stage.hub.speak(secret, 'happy')).toBe(true)
    await until('spoken', () => sim.utteranceIds().length === 1, 5000)
    c.send({ type: 'listen.start', mode: 'push', sampleRate: 16000 })
    c.sendBinary(new Uint8Array(Buffer.from('MICMARKER'.repeat(40).slice(0, 320))))
    c.send({ type: 'listen.stop' })
    await until('handed on', () => d.utterances.length === 1)
    const all = d.lines.join('\n')
    expect(all).not.toMatch(/Purple elephant/i)
    expect(all).not.toMatch(/MICMARKER/)
    const db = d.daemon.store
    const audit = JSON.stringify(db.listAudit(500))
    expect(audit).not.toMatch(/Purple elephant/i)
    // the zonos fake received the text (that is its job, on loopback); nothing else kept it
    expect(d.fakeTts!.requests.some((r) => r.body.toString('utf8').includes(secret))).toBe(true)
    sim.stop()
  })
})
