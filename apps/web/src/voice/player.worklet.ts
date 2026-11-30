/**
 * The AudioWorklet that plays her voice. It is built as its OWN same-origin file (see audioOut.ts: imported with
 * `?worker&url`), never as a data: or blob: URL: the daemon's CSP is script-src 'self', so a worklet module from anywhere
 * else would be blocked in the built app while still working in dev. voice/workletBuild.test.ts checks the built output.
 *
 * All the logic is PlayerCore (playerCore.ts, pure, tested with a virtual clock); this file only moves messages and
 * samples between the main thread and the core.
 *
 * Main thread -> worklet (every message carries stageNowMs, the stage clock when it was sent, which keeps the worklet's
 *   stage clock in step with the audio clock):
 *     { type: 'begin',  id, sampleRate, totalMs?, atMs?, stageNowMs }
 *     { type: 'push',   id, pcm: Int16Array (transferred), tStartMs, stageNowMs }
 *     { type: 'cancel', id?, fadeMs, stageNowMs }        (no id: barge-in, everything)
 * Worklet -> main thread:
 *     { type: 'event', event: PlayerEvent }              (started / ended / underrun, with stage-clock times)
 *     { type: 'level', rms, zcr }                        (about every 30 ms: the speech energy the visemes follow)
 */
import { PLAYER_WORKLET_NAME, PlayerCore } from './playerCore'
import type { PlayerEvent } from './playerCore'

// The worklet global scope is not in the DOM typings.
declare const sampleRate: number
declare const currentTime: number
declare function registerProcessor(name: string, ctor: new () => object): void
declare class AudioWorkletProcessor {
  readonly port: { onmessage: ((e: { data: unknown }) => void) | null; postMessage(m: unknown, transfer?: unknown[]): void }
}

type In =
  | { type: 'begin'; id: string; sampleRate: number; totalMs?: number; atMs?: number; stageNowMs: number }
  | { type: 'push'; id: string; pcm: Int16Array; tStartMs: number; stageNowMs: number }
  | { type: 'cancel'; id?: string; fadeMs: number; stageNowMs: number }

class MiraPlayer extends AudioWorkletProcessor {
  private readonly core: PlayerCore
  /** Stage clock minus audio clock, ms. */
  private offsetMs = Date.now() - currentTime * 1000
  private sinceLevel = 0

  constructor() {
    super()
    this.core = new PlayerCore({ outRate: sampleRate, onEvent: (event: PlayerEvent) => this.port.postMessage({ type: 'event', event }) })
    this.port.onmessage = (e) => this.onMessage(e.data as In)
  }

  private onMessage(m: In): void {
    if (!m || typeof m !== 'object') return
    if (typeof m.stageNowMs === 'number' && Number.isFinite(m.stageNowMs)) this.offsetMs = m.stageNowMs - currentTime * 1000
    switch (m.type) {
      case 'begin':
        this.core.begin({ id: m.id, sampleRate: m.sampleRate, totalMs: m.totalMs, atMs: m.atMs })
        break
      case 'push':
        this.core.push(m.id, m.pcm, m.tStartMs)
        break
      case 'cancel':
        if (m.id) this.core.cancel(m.id, m.fadeMs)
        else this.core.cancelAll(m.fadeMs)
        break
    }
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const out = outputs[0]
    const ch0 = out?.[0]
    if (!out || !ch0) return true
    this.core.render(ch0, this.offsetMs + currentTime * 1000)
    for (let c = 1; c < out.length; c++) out[c]!.set(ch0)
    this.sinceLevel += ch0.length
    if (this.sinceLevel >= sampleRate * 0.03) {
      this.sinceLevel = 0
      const { rms, zcr } = this.core.level()
      this.port.postMessage({ type: 'level', rms, zcr })
    }
    return true
  }
}

registerProcessor(PLAYER_WORKLET_NAME, MiraPlayer)
