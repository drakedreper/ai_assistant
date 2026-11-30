import { WebSocket } from 'ws'
import { VoiceDownlink, type VoiceDownlink as VoiceDownlinkT } from '@ai-assistant/shared'
import { createSimulatorStage, systemClock, systemTimers, type SimulatorStage, type StageTransport, type Unsubscribe } from '@ai-assistant/stage-core'

/**
 * Test helpers for the voice feature. NOT used by production code: a fake ZONOS3 (answers like /v2/* does, on a server the
 * test starts on 127.0.0.1) and a browser-like /ws/voice client that can run the headless simulator as the web stage.
 */

export interface FakeZonosRequest {
  method: string
  path: string
  body: Buffer
}

/** The documented answer shapes of ZONOS3-Mini: speakers, health, and float32 LE 44.1 kHz mono PCM for /v2/generate. */
export function fakeZonosHandler(o: { speakers?: Array<{ id: string; label?: string; original_name?: string }>; msPerChar?: number; status?: number } = {}) {
  const speakers = o.speakers ?? [
    { id: 'spk-imogen', label: 'Imogen', original_name: 'Imogen_en-British_F_1.mp3' },
    { id: 'spk-savannah', label: 'Savannah', original_name: 'Savannah_en-American_F_1.mp3' },
  ]
  return (req: FakeZonosRequest): { status?: number; body?: string | Buffer; contentType?: string } => {
    if (req.method === 'GET' && req.path === '/v2/health') return { body: '{"status":"ok"}' }
    if (req.method === 'GET' && req.path === '/v2/speakers') return { body: JSON.stringify({ speakers }) }
    if (req.method === 'POST' && req.path === '/v2/generate') {
      if (o.status && o.status !== 200) return { status: o.status, body: '{"detail":"unknown speaker"}' }
      const text = String((JSON.parse(req.body.toString('utf8')) as { text?: unknown }).text ?? '')
      return { body: float32Sine(Math.max(120, text.length * (o.msPerChar ?? 4))), contentType: 'application/octet-stream' }
    }
    return { status: 404, body: '{"detail":"Not Found"}' }
  }
}

/** `ms` of a 220 Hz sine at 44.1 kHz as float32 little-endian bytes. */
export function float32Sine(ms: number, rate = 44_100): Buffer {
  const n = Math.round((ms * rate) / 1000)
  const buf = Buffer.alloc(n * 4)
  for (let i = 0; i < n; i++) buf.writeFloatLE(0.5 * Math.sin((2 * Math.PI * 220 * i) / rate), i * 4)
  return buf
}

const DOWNLINK_TYPES = new Set(['ready', 'state', 'error'])

export interface VoiceClient {
  ws: WebSocket
  /** Every voice control frame the daemon sent (ready, state, error). */
  readonly downlink: VoiceDownlinkT[]
  /** HTTP status of a refused upgrade, or undefined when the socket opened. */
  readonly refused: number | undefined
  /** Resolves with the close code and reason. */
  closed: Promise<{ code: number; reason: string }>
  send(msg: unknown): void
  sendBinary(bytes: Uint8Array): void
  /** Wait until a downlink frame matches. */
  waitFor(pred: (m: VoiceDownlinkT) => boolean, ms?: number): Promise<VoiceDownlinkT>
  /** The stage half of the socket (voice control frames taken out), for a simulator playing the web room. */
  stageTransport(): StageTransport
  close(): void
}

/** Open /ws/voice like the browser does (cookie and Origin on the upgrade; nothing in the URL). Resolves once open or refused. */
export function openVoiceClient(o: { port: number; origin?: string; cookie?: string; headers?: Record<string, string>; path?: string }): Promise<VoiceClient> {
  const headers: Record<string, string> = { ...(o.origin ? { Origin: o.origin } : {}), ...(o.cookie ? { Cookie: o.cookie } : {}), ...(o.headers ?? {}) }
  const ws = new WebSocket(`ws://127.0.0.1:${o.port}${o.path ?? '/ws/voice'}`, { headers, perMessageDeflate: false })
  const downlink: VoiceDownlinkT[] = []
  const stageText = new Set<(d: string) => void>()
  const stageBin = new Set<(d: Uint8Array) => void>()
  const stageClose = new Set<(r?: string) => void>()
  const waiters: Array<{ pred: (m: VoiceDownlinkT) => boolean; resolve: (m: VoiceDownlinkT) => void }> = []
  let refused: number | undefined
  let closeInfo: (v: { code: number; reason: string }) => void = () => undefined
  const closed = new Promise<{ code: number; reason: string }>((r) => (closeInfo = r))
  ws.on('message', (data, isBinary) => {
    const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer)
    if (isBinary) {
      const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      for (const h of [...stageBin]) h(bytes)
      return
    }
    const s = buf.toString('utf8')
    let type: unknown
    try {
      type = (JSON.parse(s) as { type?: unknown }).type
    } catch {
      type = undefined
    }
    if (typeof type === 'string' && DOWNLINK_TYPES.has(type)) {
      const p = VoiceDownlink.safeParse(JSON.parse(s))
      if (p.success) {
        downlink.push(p.data)
        for (const w of [...waiters]) {
          if (w.pred(p.data)) {
            waiters.splice(waiters.indexOf(w), 1)
            w.resolve(p.data)
          }
        }
      }
      return
    }
    for (const h of [...stageText]) h(s)
  })
  ws.on('close', (code, reason) => {
    closeInfo({ code, reason: reason.toString('utf8') })
    for (const h of [...stageClose]) h(reason.toString('utf8'))
  })
  const client: VoiceClient = {
    ws,
    downlink,
    get refused() {
      return refused
    },
    closed,
    send: (msg) => ws.readyState === 1 && ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg)),
    sendBinary: (bytes) => ws.readyState === 1 && ws.send(bytes, { binary: true }),
    waitFor(pred, ms = 5000) {
      const hit = downlink.find(pred)
      if (hit) return Promise.resolve(hit)
      return new Promise((resolve, reject) => {
        const w = { pred, resolve }
        waiters.push(w)
        const t = setTimeout(() => {
          waiters.splice(waiters.indexOf(w), 1)
          reject(new Error(`no matching voice frame within ${ms} ms (got ${JSON.stringify(downlink)})`))
        }, ms)
        t.unref?.()
        void closed.then(() => undefined)
      })
    },
    stageTransport(): StageTransport {
      return {
        sendText: (d) => ws.readyState === 1 && ws.send(d),
        sendBinary: (d) => ws.readyState === 1 && ws.send(d, { binary: true }),
        onText(h): Unsubscribe {
          stageText.add(h)
          return () => stageText.delete(h)
        },
        onBinary(h): Unsubscribe {
          stageBin.add(h)
          return () => stageBin.delete(h)
        },
        onClose(h): Unsubscribe {
          stageClose.add(h)
          return () => stageClose.delete(h)
        },
        close: () => ws.close(),
        bufferedAmount: () => ws.bufferedAmount,
      }
    },
    close: () => ws.terminate(),
  }
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve(client))
    ws.once('unexpected-response', (_req, res) => {
      refused = res.statusCode ?? 0
      res.resume()
      resolve(client)
    })
    ws.on('error', (err) => {
      if (refused === undefined && ws.readyState !== 1 && !/Unexpected server response/.test(err.message)) reject(err)
    })
  })
}

/** Run the headless simulator as the web room (engine 'web') over the client's stage half, and send hello. */
export function startWebStage(client: VoiceClient, caps: Record<string, unknown> = {}): SimulatorStage {
  const sim = createSimulatorStage({ transport: client.stageTransport(), clock: systemClock, timers: systemTimers, capabilities: { engine: 'web', ...caps } })
  sim.start()
  return sim
}
