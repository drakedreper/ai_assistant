import { PLAYER_WORKLET_NAME } from './playerCore'
import type { PlayerBegin, PlayerEvent } from './playerCore'
import type { AudioSink } from './webStage'
// The worklet is built as its OWN file and imported by URL: `?worker&url` makes Vite bundle player.worklet.ts (with
// playerCore.ts) into a separate asset served from the same origin. It must never become a data: or blob: URL: the daemon's
// CSP is script-src 'self'. voice/workletBuild.test.ts builds the app and checks exactly that.
import playerWorkletUrl from './player.worklet.ts?worker&url'

/**
 * Audio out in the browser: an AudioContext, the worklet player (PlayerCore inside) and the sink the web stage plays
 * through. The player reports what it really played (started, ended, underrun, and the speech energy for the visemes) over
 * the node's message port.
 */
export interface AudioOut {
  readonly ctx: AudioContext
  readonly sink: AudioSink
  /** Resume the context (browsers start it suspended until a user gesture). */
  resume(): Promise<void>
  /** What the worklet reports (started / ended / underrun with stage-clock times). */
  onEvent(fn: (e: PlayerEvent) => void): () => void
  /** The speech energy of the block just played, about every 30 ms. */
  onLevel(fn: (rms: number, freqHz: number) => void): () => void
  dispose(): void
}

export interface AudioOutOptions {
  /** Use this context (the mic side shares it). Default: a new one. */
  ctx?: AudioContext
  /** Override the module URL (tests, or a different build layout). */
  workletUrl?: string
  /** The stage clock, ms. Default Date.now. */
  now?: () => number
}

export async function createAudioOut(opts: AudioOutOptions = {}): Promise<AudioOut> {
  const ctx = opts.ctx ?? new AudioContext({ latencyHint: 'interactive' })
  const now = opts.now ?? (() => Date.now())
  await ctx.audioWorklet.addModule(opts.workletUrl ?? playerWorkletUrl)
  const node = new AudioWorkletNode(ctx, PLAYER_WORKLET_NAME, { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1] })
  node.connect(ctx.destination)

  const events = new Set<(e: PlayerEvent) => void>()
  const levels = new Set<(rms: number, freqHz: number) => void>()
  const active = new Set<string>()
  node.port.onmessage = (ev: MessageEvent) => {
    const m = ev.data as { type?: string; event?: PlayerEvent; rms?: number; zcr?: number } | null
    if (!m || typeof m !== 'object') return
    if (m.type === 'event' && m.event) {
      if (m.event.type === 'ended') active.delete(m.event.id)
      for (const fn of [...events]) fn(m.event)
    } else if (m.type === 'level' && typeof m.rms === 'number' && typeof m.zcr === 'number') {
      const freq = (m.zcr * ctx.sampleRate) / 2
      for (const fn of [...levels]) fn(m.rms, freq)
    }
  }

  const sink: AudioSink = {
    begin(b: PlayerBegin) {
      if (active.has(b.id) || !Number.isFinite(b.sampleRate) || b.sampleRate < 8000 || b.sampleRate > 192_000) return false
      active.add(b.id)
      node.port.postMessage({ type: 'begin', ...b, stageNowMs: now() })
      return true
    },
    push(id, pcm, tStartMs) {
      // the buffer is handed over (the stage decoded it for this one use)
      node.port.postMessage({ type: 'push', id, pcm, tStartMs, stageNowMs: now() }, [pcm.buffer])
    },
    cancel(id, fadeMs) {
      node.port.postMessage({ type: 'cancel', id, fadeMs, stageNowMs: now() })
    },
  }

  return {
    ctx,
    sink,
    resume: async () => {
      if (ctx.state === 'suspended') await ctx.resume()
    },
    onEvent(fn) {
      events.add(fn)
      return () => void events.delete(fn)
    },
    onLevel(fn) {
      levels.add(fn)
      return () => void levels.delete(fn)
    },
    dispose() {
      node.port.onmessage = null
      node.disconnect()
      if (!opts.ctx) void ctx.close()
    },
  }
}
