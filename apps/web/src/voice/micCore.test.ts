import { VOICE_MAX_FRAME_BYTES, VOICE_MIC_FORMAT } from '@ai-assistant/shared'
import { describe, expect, it } from 'vitest'
import { MIC_CHUNK_BYTES, MIC_MAX_FRAME_BYTES, MIC_OUT_RATE, MicDownsampler } from './micCore'

const sine = (rate: number, hz: number, sec: number, amp = 0.5): Float32Array => {
  const n = Math.round(rate * sec)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) out[i] = Math.sin((2 * Math.PI * hz * i) / rate) * amp
  return out
}

/** Feed in render-quantum blocks of 128, like the audio thread. */
function run(d: MicDownsampler, input: Float32Array): Uint8Array[] {
  const out: Uint8Array[] = []
  for (let at = 0; at < input.length; at += 128) out.push(...d.push(input.subarray(at, at + 128)))
  return out
}

const samples = (chunks: Uint8Array[]): Int16Array => {
  const total = chunks.reduce((n, c) => n + c.byteLength, 0)
  const all = new Uint8Array(total)
  let at = 0
  for (const c of chunks) {
    all.set(c, at)
    at += c.byteLength
  }
  return new Int16Array(all.buffer)
}

describe('MicDownsampler', () => {
  it('keeps the copies of the shared constants in step (the worklet cannot import the shared package)', () => {
    expect(MIC_OUT_RATE).toBe(VOICE_MIC_FORMAT.sampleRate)
    expect(MIC_MAX_FRAME_BYTES).toBe(VOICE_MAX_FRAME_BYTES)
    expect(MIC_CHUNK_BYTES).toBeLessThanOrEqual(VOICE_MAX_FRAME_BYTES)
    expect(MIC_CHUNK_BYTES % 2).toBe(0)
  })

  it('turns one second at 48 kHz into exactly 16 000 samples, in 100 ms chunks, keeping the tone and its level', () => {
    const d = new MicDownsampler(48_000)
    const chunks = run(d, sine(48_000, 440, 1))
    expect(chunks).toHaveLength(10)
    for (const c of chunks) expect(c.byteLength).toBe(3200)
    expect(d.flush()).toBeUndefined()
    const s = samples(chunks)
    expect(s.length).toBe(16_000)
    let crossings = 0
    for (let i = 1; i < s.length; i++) if ((s[i - 1]! < 0) !== (s[i]! < 0)) crossings++
    expect(crossings).toBeGreaterThan(860)
    expect(crossings).toBeLessThan(900)
    const peak = Math.max(...Array.from(s, Math.abs))
    expect(peak).toBeGreaterThan(0.45 * 32767)
    expect(peak).toBeLessThan(0.51 * 32767)
  })

  it('handles a fractional ratio (44.1 kHz) without drift', () => {
    const d = new MicDownsampler(44_100)
    const chunks = run(d, sine(44_100, 300, 2))
    const rest = d.flush()
    const total = chunks.reduce((n, c) => n + c.byteLength, 0) + (rest?.byteLength ?? 0)
    expect(Math.abs(total / 2 - 32_000)).toBeLessThanOrEqual(1)
  })

  it('every chunk is a fresh buffer (safe to transfer), and flush hands over the partial one', () => {
    const d = new MicDownsampler(48_000)
    const chunks = run(d, sine(48_000, 200, 0.25))
    expect(chunks).toHaveLength(2)
    expect(chunks[0]!.buffer).not.toBe(chunks[1]!.buffer)
    const rest = d.flush()!
    expect(rest.byteLength).toBe(4000 * 2 - 6400)
    expect(rest.byteLength % 2).toBe(0)
    expect(d.flush()).toBeUndefined()
  })

  it('clips loud input and turns NaN into silence', () => {
    const d = new MicDownsampler(16_000, 16_000, 8)
    const out = d.push([5, -5, Number.NaN, 0.5])
    const s = new Int16Array(out[0]!.buffer)
    expect(Array.from(s)).toEqual([32767, -32768, 0, 16384])
    // a NaN does not wipe out the good samples that share its output slot (48 kHz: three per slot)
    const d3 = new MicDownsampler(48_000, 16_000, 2)
    const one = d3.push([Number.NaN, 0.3, 0.3])
    expect(new Int16Array(one[0]!.buffer)[0]).toBe(Math.round(0.2 * 32767))
  })

  it('refuses a sample rate or chunk size it cannot serve', () => {
    expect(() => new MicDownsampler(0)).toThrow()
    expect(() => new MicDownsampler(Number.NaN)).toThrow()
    expect(() => new MicDownsampler(48_000, 16_000, 33)).toThrow()
    expect(() => new MicDownsampler(48_000, 16_000, VOICE_MAX_FRAME_BYTES + 2)).toThrow()
  })
})
