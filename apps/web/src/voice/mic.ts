import { MIC_WORKLET_NAME } from './micCore'
// Its OWN same-origin file (`?worker&url`), never a data: or blob: URL: the daemon's CSP is script-src 'self'.
// voice/micWorkletBuild.test.ts builds the app and checks exactly that.
import micWorkletUrl from './mic.worklet.ts?worker&url'

/**
 * The mic, open ONLY while push-to-talk is held: getUserMedia on press, every track stopped on release. The worklet turns
 * the device's audio into VOICE_MIC_FORMAT chunks that go straight to the voice socket; nothing is recorded or kept here.
 */
export interface MicCapture {
  /** Post what is left (the partial chunk), then close the mic. Resolves once the last chunk has been handed over. */
  stop(): Promise<void>
}

const loaded = new WeakMap<AudioContext, Promise<void>>()

export async function startMic(ctx: AudioContext, onChunk: (pcm: Uint8Array) => void, opts: { workletUrl?: string } = {}): Promise<MicCapture> {
  let p = loaded.get(ctx)
  if (!p) {
    p = ctx.audioWorklet.addModule(opts.workletUrl ?? micWorkletUrl)
    loaded.set(ctx, p)
    p.catch(() => loaded.delete(ctx))
  }
  await p
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
  if (ctx.state === 'suspended') await ctx.resume().catch(() => undefined)
  const source = ctx.createMediaStreamSource(stream)
  const node = new AudioWorkletNode(ctx, MIC_WORKLET_NAME, { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] })
  // the node must be pulled by the graph to run: a silent gain into the destination (it never makes a sound)
  const mute = ctx.createGain()
  mute.gain.value = 0
  source.connect(node)
  node.connect(mute)
  mute.connect(ctx.destination)

  let flushed: (() => void) | undefined
  node.port.onmessage = (ev: MessageEvent) => {
    const m = ev.data as { type?: string; pcm?: Uint8Array } | null
    if (!m || typeof m !== 'object') return
    if (m.type === 'pcm' && m.pcm instanceof Uint8Array) onChunk(m.pcm)
    else if (m.type === 'flushed') flushed?.()
  }

  let stopped = false
  return {
    async stop() {
      if (stopped) return
      stopped = true
      // the mic light goes off first: no more audio is captured after the key is released
      for (const t of stream.getTracks()) t.stop()
      try {
        source.disconnect()
      } catch {
        /* already gone */
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 300)
        flushed = () => {
          clearTimeout(timer)
          resolve()
        }
        node.port.postMessage({ type: 'flush' })
      })
      node.port.onmessage = null
      node.disconnect()
      mute.disconnect()
    },
  }
}
