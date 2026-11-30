/**
 * The mic half of the AudioWorklet, pure (no worklet globals), so it is tested with plain arrays: the device's float
 * samples (usually 48 kHz) in, VOICE_MIC_FORMAT out (pcm_s16le, 16 kHz, mono) in chunks of MIC_CHUNK_BYTES, which is far
 * below the daemon's frame cap. Each output sample is the mean of the input samples of its slot (a box filter: enough to
 * keep speech clean at a 3:1 ratio without an FFT in the audio thread).
 */
export const MIC_WORKLET_NAME = 'mira-mic'
/**
 * VOICE_MIC_FORMAT.sampleRate and VOICE_MAX_FRAME_BYTES from packages/shared, copied: this file is bundled into the worklet,
 * which must not pull in the shared package (zod and all). micCore.test.ts fails when they drift apart.
 */
export const MIC_OUT_RATE = 16_000
export const MIC_MAX_FRAME_BYTES = 32_000
/** 100 ms of 16 kHz s16 mono. */
export const MIC_CHUNK_BYTES = 3200

export class MicDownsampler {
  private readonly ratio: number
  private sum = 0
  private n = 0
  private t = 0
  private last = 0
  private chunk: Uint8Array
  private view: DataView
  private at = 0

  constructor(
    inRate: number,
    readonly outRate: number = MIC_OUT_RATE,
    readonly chunkBytes: number = MIC_CHUNK_BYTES,
  ) {
    if (!Number.isFinite(inRate) || inRate < 8000 || inRate > 384_000) throw new Error('mic: unsupported input sample rate')
    if (chunkBytes <= 0 || chunkBytes % 2 !== 0 || chunkBytes > MIC_MAX_FRAME_BYTES) throw new Error('mic: bad chunk size')
    this.ratio = inRate / outRate
    this.chunk = new Uint8Array(chunkBytes)
    this.view = new DataView(this.chunk.buffer)
  }

  /** Feed one block of samples; returns every chunk that filled up (each a fresh buffer, safe to transfer). */
  push(input: ArrayLike<number>): Uint8Array[] {
    const out: Uint8Array[] = []
    for (let i = 0; i < input.length; i++) {
      const x = input[i]!
      this.sum += Number.isFinite(x) ? x : 0
      this.n++
      this.t += 1
      while (this.t >= this.ratio) {
        this.t -= this.ratio
        const v = this.n > 0 ? this.sum / this.n : this.last
        this.last = v
        this.sum = 0
        this.n = 0
        this.write(v, out)
      }
    }
    return out
  }

  /** What is left in the current chunk (a whole number of samples), or undefined when empty. Resets the chunk. */
  flush(): Uint8Array | undefined {
    if (this.at === 0) return undefined
    const rest = this.chunk.slice(0, this.at)
    this.at = 0
    return rest
  }

  private write(v: number, out: Uint8Array[]): void {
    const c = Math.max(-1, Math.min(1, v))
    this.view.setInt16(this.at, Math.round(c < 0 ? c * 32768 : c * 32767), true)
    this.at += 2
    if (this.at >= this.chunkBytes) {
      out.push(this.chunk)
      this.chunk = new Uint8Array(this.chunkBytes)
      this.view = new DataView(this.chunk.buffer)
      this.at = 0
    }
  }
}
