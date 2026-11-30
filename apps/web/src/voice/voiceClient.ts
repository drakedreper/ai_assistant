/**
 * The browser's end of /ws/voice (plan phase 4). It owns the socket and nothing else: a single-use ticket, the `auth` first
 * frame, the VoiceUplink / VoiceDownlink text framing from packages/shared, and the demultiplexing of everything the daemon
 * sends after `ready`:
 *
 *   - a text frame that is a VoiceDownlink (ready, state, error) is the voice loop's own business: it goes to `onDownlink`;
 *   - any other text frame is a mira-stage/1 command for the browser stage and any binary frame is stage audio or face data:
 *     both go to the stage through `transport` (the WebStageTransport the WebStage is built on), whose own sends (hello,
 *     command.done, speak.started ...) go up the same socket.
 *
 * ASSUMPTION to confirm with the daemon side (built in parallel): the stage traffic rides this socket, unwrapped, after
 * `ready`. VoiceDownlink deliberately has no audio message ("the browser is a stage"), so this is the only reading of the
 * Wave 0 contract; classifyDownlink is the single place to change if the daemon wraps it.
 *
 * DOM free (it takes a socket factory and a ticket function), so apps/daemon/test/webvoice.client.test.ts runs it against a
 * fake /ws/voice server that speaks the framing. No audio, transcript or ticket is ever logged or kept: the ticket lives in a
 * local variable until the auth frame is sent.
 */
import { VOICE_MAX_FRAME_BYTES, VoiceDownlink, VoiceUplink } from '@ai-assistant/shared'
import type { VoiceState } from '@ai-assistant/shared'
import type { WebStageTransport } from './webStage'

/** The slice of the WebSocket API used (a browser or Node WebSocket fits). */
export interface VoiceSocketLike {
  binaryType: string
  readonly readyState: number
  send(data: string | Uint8Array): void
  close(code?: number, reason?: string): void
  /* eslint-disable @typescript-eslint/no-explicit-any */
  onopen: ((ev: any) => void) | null
  onmessage: ((ev: any) => void) | null
  onclose: ((ev: any) => void) | null
  onerror: ((ev: any) => void) | null
}

export type VoiceClientState = 'closed' | 'connecting' | 'authenticating' | 'ready'

export interface VoiceClientOptions {
  /** A fresh single-use ticket (POST /api/voice/ticket). Called once per connect. */
  fetchTicket(): Promise<string>
  openSocket(): VoiceSocketLike
  /** Called with every VoiceDownlink the daemon sends (ready included). */
  onDownlink?: (m: VoiceDownlink) => void
  onState?: (s: VoiceClientState) => void
  /** Barge-in: the owner stops her local audio (the stage's cancelAll). Called by cancel(). */
  onCancel?: () => void
  /** How long to wait for `ready` after auth. Default 5000 ms. */
  readyTimeoutMs?: number
}

export interface VoiceClient {
  /** What the stage is built on: its text and binary come from here, its sends go up the socket (once ready). */
  readonly transport: WebStageTransport
  readonly state: VoiceClientState
  /** The voice loop state last reported by the daemon (undefined before the first). */
  readonly voiceState: VoiceState | undefined
  /** Ticket, socket, auth, wait for ready. Resolves when ready; rejects with a short message otherwise. */
  connect(): Promise<void>
  close(): void
  /** Send a VoiceUplink frame (never `auth`: connect owns that). False when it was not sent. */
  send(msg: VoiceUplink): boolean
  /** One chunk of mic PCM (pcm_s16le, 16 kHz mono). Only inside a listening window and within the frame cap. */
  sendMic(pcm: Uint8Array): boolean
  /** Barge-in: tell the daemon to stop her reply and fade the local audio. */
  cancel(): boolean
}

const OPEN = 1

/** Which side a text frame is for. A VoiceDownlink wins; everything else belongs to the stage. */
export function classifyDownlink(raw: string): { kind: 'voice'; msg: VoiceDownlink } | { kind: 'stage'; raw: string } {
  try {
    const parsed = VoiceDownlink.safeParse(JSON.parse(raw))
    if (parsed.success) return { kind: 'voice', msg: parsed.data }
  } catch {
    /* not JSON: the stage answers it with an error event */
  }
  return { kind: 'stage', raw }
}

export function createVoiceClient(o: VoiceClientOptions): VoiceClient {
  let sock: VoiceSocketLike | undefined
  let state: VoiceClientState = 'closed'
  let voiceState: VoiceState | undefined
  let listening = false
  let pending: Promise<void> | undefined
  const textHandlers = new Set<(d: string) => void>()
  const binaryHandlers = new Set<(d: Uint8Array) => void>()
  let settle: { ok: () => void; fail: (e: Error) => void } | undefined

  const setState = (s: VoiceClientState): void => {
    if (state === s) return
    state = s
    o.onState?.(s)
  }
  const sendRaw = (data: string | Uint8Array): boolean => {
    if (!sock || sock.readyState !== OPEN || state !== 'ready') return false
    try {
      sock.send(data)
      return true
    } catch {
      return false
    }
  }

  const transport: WebStageTransport = {
    sendText: (d) => void sendRaw(d),
    onText(h) {
      textHandlers.add(h)
      return () => void textHandlers.delete(h)
    },
    onBinary(h) {
      binaryHandlers.add(h)
      return () => void binaryHandlers.delete(h)
    },
  }

  const onMessage = (data: unknown): void => {
    if (typeof data === 'string') {
      const c = classifyDownlink(data)
      if (c.kind === 'voice') {
        const m = c.msg
        if (m.type === 'state') voiceState = m.state
        if (m.type === 'ready') {
          setState('ready')
          settle?.ok()
          settle = undefined
        }
        if (m.type === 'error' && state !== 'ready') {
          settle?.fail(new Error(`voice: ${m.code}`))
          settle = undefined
        }
        o.onDownlink?.(m)
        return
      }
      if (state !== 'ready') return // stage traffic before ready is not expected: ignore it
      for (const h of [...textHandlers]) h(c.raw)
      return
    }
    if (state !== 'ready') return
    let bytes: Uint8Array | undefined
    if (data instanceof Uint8Array) bytes = data
    else if (data instanceof ArrayBuffer) bytes = new Uint8Array(data)
    if (!bytes) return
    for (const h of [...binaryHandlers]) h(bytes)
  }

  const client: VoiceClient = {
    transport,
    get state() {
      return state
    },
    get voiceState() {
      return voiceState
    },
    connect() {
      if (state === 'ready') return Promise.resolve()
      if (pending) return pending
      pending = (async () => {
        setState('connecting')
        let ticket: string | undefined
        try {
          ticket = await o.fetchTicket()
          const s = o.openSocket()
          sock = s
          s.binaryType = 'arraybuffer'
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
              settle = undefined
              reject(new Error('voice: no ready from the daemon'))
              s.close(1000, 'timeout')
            }, o.readyTimeoutMs ?? 5000)
            settle = {
              ok: () => {
                clearTimeout(timer)
                resolve()
              },
              fail: (e) => {
                clearTimeout(timer)
                reject(e)
              },
            }
            s.onopen = () => {
              setState('authenticating')
              const t = ticket
              ticket = undefined // single use: gone as soon as it is on the wire
              s.send(JSON.stringify({ type: 'auth', ticket: t }))
            }
            s.onmessage = (ev) => {
              if (sock === s) onMessage(ev.data) // a socket that was closed or replaced no longer speaks to the stage
            }
            s.onerror = () => {
              /* the close event follows and carries the outcome */
            }
            s.onclose = () => {
              if (sock !== s) return // a late close of an older socket must not tear down the current one
              const was = state
              clearTimeout(timer)
              listening = false
              voiceState = undefined
              setState('closed')
              sock = undefined
              if (settle) {
                settle.fail(new Error(was === 'authenticating' ? 'voice: the daemon refused the ticket or closed the socket' : 'voice: the socket closed before ready'))
                settle = undefined
              }
            }
          })
        } catch (e) {
          if (state !== 'closed') setState('closed')
          try {
            sock?.close(1000, 'failed')
          } catch {
            /* already gone */
          }
          sock = undefined
          throw e instanceof Error ? e : new Error('voice: connect failed')
        } finally {
          pending = undefined
          ticket = undefined
        }
      })()
      return pending
    },
    close() {
      listening = false
      const s = sock
      sock = undefined
      setState('closed')
      settle?.fail(new Error('voice: closed while connecting'))
      settle = undefined
      try {
        s?.close(1000, 'bye')
      } catch {
        /* already gone */
      }
    },
    send(msg) {
      const parsed = VoiceUplink.safeParse(msg)
      if (!parsed.success || parsed.data.type === 'auth') return false
      if (!sendRaw(JSON.stringify(parsed.data))) return false
      if (parsed.data.type === 'listen.start') listening = true
      else if (parsed.data.type === 'listen.stop' || parsed.data.type === 'cancel') listening = false
      return true
    },
    sendMic(pcm) {
      if (!listening || pcm.byteLength === 0 || pcm.byteLength > VOICE_MAX_FRAME_BYTES || pcm.byteLength % 2 !== 0) return false
      return sendRaw(pcm)
    },
    cancel() {
      o.onCancel?.()
      return client.send({ type: 'cancel' })
    },
  }
  return client
}
