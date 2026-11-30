import { request as httpRequest } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { VOICE_MAX_FRAME_BYTES, VOICE_MAX_LISTEN_SEC, VoiceDownlink, VoiceRoutes, VoiceTicketResponse, VoiceUplink } from '@ai-assistant/shared'
import { makeDaemon, type TestDaemon } from './helpers'

/**
 * Blind tests for the /ws/voice door and the voice routes, written from the contracts only (shared routes and schemas,
 * the plan's design notes, features.ts, CLAUDE.md invariants). Each case is its own test.
 */

const open: TestDaemon[] = []
const sockets: WebSocket[] = []
afterEach(async () => {
  vi.useRealTimers()
  for (const s of sockets.splice(0)) s.terminate()
  for (const d of open.splice(0)) await d.cleanup()
})

type Live = TestDaemon & { origin: string; wsPort: number; cookie: string }

async function live(voice: { enabled?: boolean } | null = { enabled: true }): Promise<Live> {
  const d = await makeDaemon({ signIn: false, config: { port: 0 }, ...(voice ? { voice: { ...voice, fakeTts: true, fakeStt: true } } : {}) })
  open.push(d)
  const info = await d.daemon.start()
  const origin = `http://127.0.0.1:${info.port}`
  const cookie = await new Promise<string>((resolve, reject) => {
    const body = JSON.stringify({ code: info.code })
    const req = httpRequest({ host: '127.0.0.1', port: info.port, method: 'POST', path: '/api/auth/exchange', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Origin: origin } }, (res) => {
      res.resume()
      res.on('end', () => resolve(String(res.headers['set-cookie']?.[0] ?? '').split(';')[0] ?? ''))
    })
    req.on('error', reject)
    req.end(body)
  })
  d.cookie = cookie
  return Object.assign(d, { origin, wsPort: info.port, cookie })
}

async function http(d: Live, method: string, path: string, opts: { cookie?: string | false; origin?: string | false; host?: string; body?: unknown } = {}): Promise<{ status: number; text: string }> {
  const headers: Record<string, string> = {}
  if (opts.host) headers.Host = opts.host
  if (opts.cookie !== false) headers.Cookie = opts.cookie ?? d.cookie
  if (opts.origin !== false) headers.Origin = opts.origin ?? d.origin
  let body: string | undefined
  if (opts.body !== undefined) {
    body = JSON.stringify(opts.body)
    headers['Content-Type'] = 'application/json'
  }
  // node's fetch forbids overriding Host, so go through node:http.
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: d.wsPort, method, path, headers: { ...headers, ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}) } }, (res) => {
      let text = ''
      res.on('data', (c: Buffer) => (text += c.toString()))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }))
    })
    req.on('error', reject)
    req.end(body)
  })
}

async function ticket(d: Live): Promise<string> {
  const r = await http(d, 'POST', VoiceRoutes.voiceTicket)
  expect(r.status).toBe(200)
  return VoiceTicketResponse.parse(JSON.parse(r.text)).ticket
}

type Outcome = { status: number } | { ws: WebSocket }
function upgrade(d: Live, headers: Record<string, string>, path: string = VoiceRoutes.voiceWs): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${d.wsPort}${path}`, { headers })
    sockets.push(ws)
    ws.on('unexpected-response', (_q, res) => {
      res.resume()
      resolve({ status: res.statusCode ?? 0 })
    })
    ws.once('open', () => resolve({ ws }))
    ws.on('error', (e) => {
      if (!/Unexpected server response/.test(e.message)) reject(e)
    })
  })
}
const good = (d: Live): Record<string, string> => ({ Origin: d.origin, Cookie: d.cookie })
async function openSocket(d: Live): Promise<WebSocket> {
  const o = await upgrade(d, good(d))
  if (!('ws' in o)) throw new Error(`upgrade refused: ${o.status}`)
  return o.ws
}

type Msg = Record<string, unknown>
function frames(ws: WebSocket): { texts: Msg[]; closed: Promise<number>; next(pred?: (m: Msg) => boolean, ms?: number): Promise<Msg> } {
  const texts: Msg[] = []
  const waiters: Array<() => void> = []
  ws.on('message', (data, isBinary) => {
    if (isBinary) return
    try {
      texts.push(JSON.parse(data.toString()) as Msg)
    } catch {
      texts.push({ type: '<unparsable>' })
    }
    waiters.splice(0).forEach((w) => w())
  })
  const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)))
  const next = async (pred: (m: Msg) => boolean = () => true, ms = 3000): Promise<Msg> => {
    const end = Date.now() + ms
    let from = 0
    for (;;) {
      for (; from < texts.length; from++) if (pred(texts[from]!)) return texts[from]!
      if (Date.now() > end) throw new Error('timed out waiting for a frame')
      await new Promise<void>((r) => {
        waiters.push(r)
        setTimeout(r, 50)
      })
    }
  }
  return { texts, closed, next }
}

const isClosedSoon = (p: Promise<number>, ms = 3000): Promise<boolean> => Promise.race([p.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))])
const send = (ws: WebSocket, m: unknown): void => ws.send(JSON.stringify(m))
const authFrame = (t: string): unknown => ({ type: 'auth', ticket: t })
const sawReady = (texts: Msg[]): boolean => texts.some((m) => m.type === 'ready')
const sawListening = (texts: Msg[]): boolean => texts.some((m) => m.state === 'listening')

describe('/ws/voice: the door (Host, Origin, cookie, query)', () => {
  it('is 404 while voice is off, exactly like an unknown socket path', async () => {
    const d = await live(null)
    const off = await upgrade(d, good(d))
    const unknown = await upgrade(d, good(d), '/ws/no-such-door')
    expect(off).toEqual(unknown)
    expect('status' in off && off.status).toBe(404)
  })

  it('refuses an upgrade with no cookie (401)', async () => {
    const d = await live()
    const o = await upgrade(d, { Origin: d.origin })
    expect('status' in o && o.status).toBe(401)
  })

  it('refuses a forged cookie (401)', async () => {
    const d = await live()
    const o = await upgrade(d, { Origin: d.origin, Cookie: 'aia_sid_0=forged' })
    expect('status' in o && o.status).toBe(401)
  })

  it('refuses an upgrade with no Origin (403)', async () => {
    const d = await live()
    const o = await upgrade(d, { Cookie: d.cookie })
    expect('status' in o && o.status).toBe(403)
  })

  it('refuses a foreign Origin (403)', async () => {
    const d = await live()
    const o = await upgrade(d, { Origin: 'http://evil.example', Cookie: d.cookie })
    expect('status' in o && o.status).toBe(403)
  })

  it('refuses a foreign Host, the DNS-rebinding case (403)', async () => {
    const d = await live()
    const o = await upgrade(d, { ...good(d), Host: `evil.example:${d.wsPort}` })
    expect('status' in o && o.status).toBe(403)
  })

  it('refuses any query string, so a ticket can never ride in the URL (400)', async () => {
    const d = await live()
    const t = await ticket(d)
    const o = await upgrade(d, good(d), `${VoiceRoutes.voiceWs}?ticket=${t}`)
    expect('status' in o && o.status).toBe(400)
  })

  it('refuses the hook token as a bearer in place of the cookie (401)', async () => {
    const d = await live()
    const o = await upgrade(d, { Origin: d.origin, Authorization: `Bearer ${d.daemon.security.hookToken()}` })
    expect('status' in o && o.status).toBe(401)
  })

  it('refuses a wrong bearer token (401)', async () => {
    const d = await live()
    const o = await upgrade(d, { Origin: d.origin, Authorization: 'Bearer wrong' })
    expect('status' in o && o.status).toBe(401)
  })

  it('refused upgrades leave the door usable: a later good socket still authenticates', async () => {
    const d = await live()
    await upgrade(d, { Origin: 'http://evil.example', Cookie: d.cookie })
    const t = await ticket(d)
    const ws = await openSocket(d)
    const f = frames(ws)
    send(ws, authFrame(t))
    expect((await f.next((m) => m.type === 'ready')).type).toBe('ready')
  })
})

describe('/ws/voice: the ticket (first text frame, single use)', () => {
  it('a valid ticket in the first frame yields a schema-valid ready frame', async () => {
    const d = await live()
    const ws = await openSocket(d)
    const f = frames(ws)
    send(ws, authFrame(await ticket(d)))
    const ready = await f.next((m) => m.type === 'ready')
    expect(VoiceDownlink.safeParse(ready).success).toBe(true)
  })

  it('no first frame within a few seconds closes the socket', async () => {
    const d = await live()
    const ws = await openSocket(d)
    const f = frames(ws)
    expect(await isClosedSoon(f.closed, 15_000)).toBe(true)
  }, 20_000)

  it('a ticket the daemon never issued closes the socket and sends no ready', async () => {
    const d = await live()
    const ws = await openSocket(d)
    const f = frames(ws)
    send(ws, authFrame('x'.repeat(40)))
    expect(await isClosedSoon(f.closed)).toBe(true)
    expect(sawReady(f.texts)).toBe(false)
  })

  it('a ticket cannot be used twice: the second socket is refused', async () => {
    const d = await live()
    const t = await ticket(d)
    const a = await openSocket(d)
    const fa = frames(a)
    send(a, authFrame(t))
    await fa.next((m) => m.type === 'ready')
    a.close()
    await fa.closed
    const b = await openSocket(d)
    const fb = frames(b)
    send(b, authFrame(t))
    expect(await isClosedSoon(fb.closed)).toBe(true)
    expect(sawReady(fb.texts)).toBe(false)
  })

  it('a ticket expires: after expiresInSec plus a margin it is refused', async () => {
    const d = await live()
    const r = await http(d, 'POST', VoiceRoutes.voiceTicket)
    const parsed = VoiceTicketResponse.parse(JSON.parse(r.text))
    d.clock.advance((parsed.expiresInSec + 5) * 1000)
    const ws = await openSocket(d)
    const f = frames(ws)
    send(ws, authFrame(parsed.ticket))
    expect(await isClosedSoon(f.closed)).toBe(true)
    expect(sawReady(f.texts)).toBe(false)
  })

  it('a first frame that is not auth closes the socket, and a listen.start before auth opens no window', async () => {
    const d = await live()
    const ws = await openSocket(d)
    const f = frames(ws)
    send(ws, { type: 'listen.start', mode: 'push', sampleRate: 16000 })
    expect(await isClosedSoon(f.closed)).toBe(true)
    expect(sawListening(f.texts)).toBe(false)
  })

  it('a first frame that is not JSON closes the socket', async () => {
    const d = await live()
    const ws = await openSocket(d)
    const f = frames(ws)
    ws.send('not json{')
    expect(await isClosedSoon(f.closed)).toBe(true)
  })

  it('a first frame that is binary closes the socket', async () => {
    const d = await live()
    const ws = await openSocket(d)
    const f = frames(ws)
    ws.send(Buffer.alloc(100))
    expect(await isClosedSoon(f.closed)).toBe(true)
  })

  it('a ticket issued to one session is useless on a socket of another session', async () => {
    const d = await live()
    const t = await ticket(d)
    const { code } = d.daemon.security.issueExchangeCode()
    const res = await new Promise<string>((resolve, reject) => {
      const body = JSON.stringify({ code })
      const req = httpRequest({ host: '127.0.0.1', port: d.wsPort, method: 'POST', path: '/api/auth/exchange', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Origin: d.origin } }, (r) => {
        r.resume()
        r.on('end', () => resolve(String(r.headers['set-cookie']?.[0] ?? '').split(';')[0] ?? ''))
      })
      req.on('error', reject)
      req.end(body)
    })
    expect(res).not.toBe('')
    const o = await upgrade(d, { Origin: d.origin, Cookie: res })
    if (!('ws' in o)) throw new Error(`upgrade refused: ${o.status}`)
    const f = frames(o.ws)
    send(o.ws, authFrame(t))
    expect(await isClosedSoon(f.closed)).toBe(true)
    expect(sawReady(f.texts)).toBe(false)
  })

  it('signing out (revoking sessions) closes an authenticated voice socket', async () => {
    const d = await live()
    const ws = await openSocket(d)
    const f = frames(ws)
    send(ws, authFrame(await ticket(d)))
    await f.next((m) => m.type === 'ready')
    d.daemon.security.revokeAllSessions()
    expect(await isClosedSoon(f.closed)).toBe(true)
  })
})

describe('/ws/voice: one listener', () => {
  it('a second authenticated socket never leaves two listeners open', async () => {
    const d = await live()
    const a = await openSocket(d)
    const fa = frames(a)
    send(a, authFrame(await ticket(d)))
    await fa.next((m) => m.type === 'ready')
    const o = await upgrade(d, good(d))
    let bOpen = false
    if ('ws' in o) {
      send(o.ws, authFrame(await ticket(d)))
      await new Promise((r) => setTimeout(r, 800))
      bOpen = o.ws.readyState === WebSocket.OPEN
    }
    const aOpen = a.readyState === WebSocket.OPEN
    expect(aOpen && bOpen).toBe(false)
  })

  it('after the listener leaves, a new socket can take over', async () => {
    const d = await live()
    const a = await openSocket(d)
    const fa = frames(a)
    send(a, authFrame(await ticket(d)))
    await fa.next((m) => m.type === 'ready')
    a.close()
    await fa.closed
    const b = await openSocket(d)
    const fb = frames(b)
    send(b, authFrame(await ticket(d)))
    expect((await fb.next((m) => m.type === 'ready')).type).toBe('ready')
  })
})

describe('/ws/voice: mic frames and the listening window', () => {
  async function ready(d: Live): Promise<{ ws: WebSocket; f: ReturnType<typeof frames> }> {
    const ws = await openSocket(d)
    const f = frames(ws)
    send(ws, authFrame(await ticket(d)))
    await f.next((m) => m.type === 'ready')
    return { ws, f }
  }

  it('listen.start moves the state to listening with a schema-valid frame', async () => {
    const d = await live()
    const { ws, f } = await ready(d)
    const up = { type: 'listen.start', mode: 'push', sampleRate: 16000 }
    expect(VoiceUplink.safeParse(up).success).toBe(true)
    send(ws, up)
    const st = await f.next((m) => m.type === 'state' && m.state === 'listening')
    expect(VoiceDownlink.safeParse(st).success).toBe(true)
  })

  it('a listen.start with a wrong sample rate does not open a window', async () => {
    const d = await live()
    const { ws, f } = await ready(d)
    send(ws, { type: 'listen.start', mode: 'push', sampleRate: 44100 })
    await new Promise((r) => setTimeout(r, 500))
    expect(sawListening(f.texts)).toBe(false)
  })

  it('a binary frame outside a listening window is not accepted: the socket closes or an error frame arrives', async () => {
    const d = await live()
    const { ws, f } = await ready(d)
    ws.send(Buffer.alloc(3200))
    const outcome = await Promise.race([f.closed.then(() => 'closed'), f.next((m) => m.type === 'error').then(() => 'error'), new Promise<string>((r) => setTimeout(() => r('nothing'), 3000))])
    expect(outcome).not.toBe('nothing')
    expect(f.texts.some((m) => m.state === 'transcribing')).toBe(false)
  })

  it('a binary frame over VOICE_MAX_FRAME_BYTES closes the socket, even inside a window', async () => {
    const d = await live()
    const { ws, f } = await ready(d)
    send(ws, { type: 'listen.start', mode: 'push', sampleRate: 16000 })
    await f.next((m) => m.state === 'listening')
    ws.send(Buffer.alloc(VOICE_MAX_FRAME_BYTES + 1))
    expect(await isClosedSoon(f.closed)).toBe(true)
  })

  it('a frame of exactly VOICE_MAX_FRAME_BYTES inside a window is accepted', async () => {
    const d = await live()
    const { ws, f } = await ready(d)
    send(ws, { type: 'listen.start', mode: 'push', sampleRate: 16000 })
    await f.next((m) => m.state === 'listening')
    ws.send(Buffer.alloc(VOICE_MAX_FRAME_BYTES))
    await new Promise((r) => setTimeout(r, 400))
    expect(ws.readyState).toBe(WebSocket.OPEN)
  })

  it('a huge text frame closes the socket (text frames are tiny)', async () => {
    const d = await live()
    const { ws, f } = await ready(d)
    ws.send(JSON.stringify({ type: 'cancel', pad: 'x'.repeat(200_000) }))
    expect(await isClosedSoon(f.closed)).toBe(true)
  })

  it('a malformed or unknown text frame after auth does not take the daemon down', async () => {
    const d = await live()
    const { ws } = await ready(d)
    ws.send('{bad')
    send(ws, { type: 'nonsense' })
    await new Promise((r) => setTimeout(r, 300))
    expect((await http(d, 'GET', VoiceRoutes.voice)).status).toBe(200)
  })

  it('cancel drops the window: the state leaves listening and speech-to-text is never called', async () => {
    const d = await live()
    const { ws, f } = await ready(d)
    send(ws, { type: 'listen.start', mode: 'push', sampleRate: 16000 })
    await f.next((m) => m.state === 'listening')
    ws.send(Buffer.alloc(3200))
    send(ws, { type: 'cancel' })
    await f.next((m) => m.type === 'state' && m.state !== 'listening')
    await new Promise((r) => setTimeout(r, 300))
    expect(f.texts.some((m) => m.state === 'transcribing')).toBe(false)
    expect(d.fakeStt!.requests.length).toBe(0)
  })

  it('a window left open past VOICE_MAX_LISTEN_SEC is stopped by the daemon', async () => {
    const d = await live()
    const { ws, f } = await ready(d)
    // Integrator (Wave 1): the fake clock must be installed BEFORE listen.start. The daemon arms its window timer when the
    // window opens; installed after that (as first written), the fake clock can never advance the real timer, so no
    // implementation could pass without a real 32 s wait. Socket traffic is I/O, not timers, so it still flows.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    send(ws, { type: 'listen.start', mode: 'push', sampleRate: 16000 })
    await f.next((m) => m.state === 'listening')
    await vi.advanceTimersByTimeAsync((VOICE_MAX_LISTEN_SEC + 2) * 1000)
    vi.useRealTimers()
    const left = await f.next((m) => (m.type === 'state' && m.state !== 'listening') || m.type === 'error', 3000)
    expect(left).toBeDefined()
  })
})

describe('voice HTTP routes', () => {
  it('every voice route is 404 while voice is off, identical to an unknown route', async () => {
    const d = await live(null)
    const unknown = await http(d, 'GET', '/api/no-such-route')
    // Integrator (Wave 1): PUT /api/settings/voice is left out on purpose. The owner's decision is that each feature's own
    // Settings route answers while the feature is off, or a user who switched voice off could never switch it back on.
    // That route is checked in the next test.
    for (const [m, p] of [['GET', VoiceRoutes.voice], ['POST', VoiceRoutes.voiceTicket]] as const) {
      const r = await http(d, m, p, {})
      expect(r.status, `${m} ${p}`).toBe(404)
      expect(r.text).toBe(unknown.text)
    }
  })

  it('PUT /api/settings/voice answers while voice is off and switches it on (then the other routes answer)', async () => {
    const d = await live(null)
    expect((await http(d, 'PUT', VoiceRoutes.voiceSettings, { cookie: false, body: { enabled: true } })).status).toBe(401)
    expect((await http(d, 'GET', VoiceRoutes.voice)).status).toBe(404)
    expect((await http(d, 'PUT', VoiceRoutes.voiceSettings, { body: { enabled: true } })).status).toBe(200)
    expect((await http(d, 'GET', VoiceRoutes.voice)).status).toBe(200)
  })

  it('GET /api/voice needs the cookie (401)', async () => {
    const d = await live()
    expect((await http(d, 'GET', VoiceRoutes.voice, { cookie: false })).status).toBe(401)
  })

  it('POST /api/voice/ticket needs the cookie (401)', async () => {
    const d = await live()
    expect((await http(d, 'POST', VoiceRoutes.voiceTicket, { cookie: false })).status).toBe(401)
  })

  it('PUT /api/settings/voice needs the cookie (401)', async () => {
    const d = await live()
    expect((await http(d, 'PUT', VoiceRoutes.voiceSettings, { cookie: false, body: { enabled: true } })).status).toBe(401)
  })

  it('POST /api/voice/ticket with a foreign Origin is 403', async () => {
    const d = await live()
    expect((await http(d, 'POST', VoiceRoutes.voiceTicket, { origin: 'http://evil.example' })).status).toBe(403)
  })

  it('POST /api/voice/ticket with no Origin is 403', async () => {
    const d = await live()
    expect((await http(d, 'POST', VoiceRoutes.voiceTicket, { origin: false })).status).toBe(403)
  })

  it('POST /api/voice/ticket with a foreign Host is 403', async () => {
    const d = await live()
    expect((await http(d, 'POST', VoiceRoutes.voiceTicket, { host: 'evil.example' })).status).toBe(403)
  })

  it('GET /api/voice from a non-loopback Host is 403 even with a valid cookie', async () => {
    const d = await live()
    expect((await http(d, 'GET', VoiceRoutes.voice, { host: `192.168.1.5:${d.wsPort}` })).status).toBe(403)
  })

  it('a ticket response matches the shared schema and every ticket is different', async () => {
    const d = await live()
    const a = VoiceTicketResponse.parse(JSON.parse((await http(d, 'POST', VoiceRoutes.voiceTicket)).text))
    const b = VoiceTicketResponse.parse(JSON.parse((await http(d, 'POST', VoiceRoutes.voiceTicket)).text))
    expect(a.ticket).not.toBe(b.ticket)
  })

  it('a ticket response never echoes the session cookie', async () => {
    const d = await live()
    const r = await http(d, 'POST', VoiceRoutes.voiceTicket)
    expect(r.text).not.toContain(d.cookie.split('=')[1] ?? 'zzz-none')
  })

  it('PUT /api/settings/voice rejects an empty patch (400)', async () => {
    const d = await live()
    expect((await http(d, 'PUT', VoiceRoutes.voiceSettings, { body: {} })).status).toBe(400)
  })

  it('PUT /api/settings/voice rejects an unknown field such as a server url (400)', async () => {
    const d = await live()
    expect((await http(d, 'PUT', VoiceRoutes.voiceSettings, { body: { enabled: true, url: 'http://evil.example' } })).status).toBe(400)
  })

  it('PUT /api/settings/voice rejects a cloud provider name (400)', async () => {
    const d = await live()
    expect((await http(d, 'PUT', VoiceRoutes.voiceSettings, { body: { tts: 'elevenlabs' } })).status).toBe(400)
    expect((await http(d, 'PUT', VoiceRoutes.voiceSettings, { body: { stt: 'cloud' } })).status).toBe(400)
  })

  it('GET /api/voice never carries a model server URL or port', async () => {
    const d = await live()
    const r = await http(d, 'GET', VoiceRoutes.voice)
    expect(r.status).toBe(200)
    expect(r.text).not.toMatch(/https?:\/\//)
    expect(r.text).not.toContain('127.0.0.1')
    expect(r.text).not.toContain(new URL(d.fakeTts!.url).port)
    expect(r.text).not.toContain(new URL(d.fakeStt!.url).port)
  })

  it('switching voice off in Settings closes the live voice socket and stops new ones', async () => {
    const d = await live()
    const ws = await openSocket(d)
    const f = frames(ws)
    send(ws, authFrame(await ticket(d)))
    await f.next((m) => m.type === 'ready')
    expect((await http(d, 'PUT', VoiceRoutes.voiceSettings, { body: { enabled: false } })).status).toBe(200)
    expect(await isClosedSoon(f.closed)).toBe(true)
    const again = await upgrade(d, good(d))
    expect('status' in again && again.status).toBe(404)
  })
})

describe('voice: model servers are loopback only', () => {
  const bad = ['http://example.com:8000', 'http://10.0.0.5:8000', 'http://192.168.1.2:8000', 'http://127.0.0.1.evil.example:8000', 'http://user@evil.example:8000', 'http://localhost.evil.example', 'http://[::ffff:8.8.8.8]:8000', 'http://0.0.0.0:8000', 'ftp://127.0.0.1:8000', 'file:///etc/passwd', 'http://127.0.0.1:8000?x=1']

  it('VOICE_TTS_URL refuses a remote, userinfo, look-alike or non-http address', async () => {
    const { parseVoiceConfig } = await import('../src/voice/config')
    for (const url of bad) expect(() => parseVoiceConfig({ VOICE_TTS_URL: url } as never, 'win32'), `tts ${url}`).toThrow()
  })

  it('VOICE_STT_URL refuses a remote, userinfo, look-alike or non-http address', async () => {
    const { parseVoiceConfig } = await import('../src/voice/config')
    for (const url of bad) expect(() => parseVoiceConfig({ VOICE_STT_URL: url } as never, 'win32'), `stt ${url}`).toThrow()
  })

  it('host.docker.internal is refused outside container mode', async () => {
    const { parseVoiceConfig } = await import('../src/voice/config')
    expect(() => parseVoiceConfig({ VOICE_TTS_URL: 'http://host.docker.internal:8000' } as never, 'linux')).toThrow()
  })

  it('127.0.0.1 and localhost are accepted', async () => {
    const { parseVoiceConfig } = await import('../src/voice/config')
    expect(() => parseVoiceConfig({ VOICE_TTS_URL: 'http://127.0.0.1:8000', VOICE_STT_URL: 'http://localhost:9000' } as never, 'win32')).not.toThrow()
  })
})
