/**
 * The AudioWorklet that hears the user while push-to-talk is held. Built as its OWN same-origin file (mic.ts imports it with
 * `?worker&url`), never a data: or blob: URL: the daemon's CSP is script-src 'self'. voice/micWorkletBuild.test.ts checks
 * the built output.
 *
 * All the logic is MicDownsampler (micCore.ts, pure, tested); this file only moves samples and messages.
 *
 * Worklet -> main thread:  { type: 'pcm', pcm: Uint8Array (transferred, pcm_s16le 16 kHz mono, 100 ms) }
 *                          { type: 'flushed' }                 (after a flush: everything heard has been posted)
 * Main thread -> worklet:  { type: 'flush' }                   (the key was released: post the partial chunk)
 * Nothing is kept: every chunk leaves the audio thread as soon as it fills.
 */
import { MIC_WORKLET_NAME, MicDownsampler } from './micCore'

declare const sampleRate: number
declare function registerProcessor(name: string, ctor: new () => object): void
declare class AudioWorkletProcessor {
  readonly port: { onmessage: ((e: { data: unknown }) => void) | null; postMessage(m: unknown, transfer?: unknown[]): void }
}

class MiraMic extends AudioWorkletProcessor {
  private readonly core = new MicDownsampler(sampleRate)

  constructor() {
    super()
    this.port.onmessage = (e) => {
      const m = e.data as { type?: unknown } | null
      if (!m || typeof m !== 'object' || m.type !== 'flush') return
      const rest = this.core.flush()
      if (rest) this.port.postMessage({ type: 'pcm', pcm: rest }, [rest.buffer])
      this.port.postMessage({ type: 'flushed' })
    }
  }

  process(inputs: Float32Array[][]): boolean {
    const ch = inputs[0]?.[0]
    if (ch && ch.length > 0) {
      for (const pcm of this.core.push(ch)) this.port.postMessage({ type: 'pcm', pcm }, [pcm.buffer])
    }
    return true
  }
}

registerProcessor(MIC_WORKLET_NAME, MiraMic)
