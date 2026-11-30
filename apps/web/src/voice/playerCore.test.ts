import { describe, expect, it } from 'vitest'
import { PlayerCore } from './playerCore'
import type { PlayerEvent } from './playerCore'

const OUT = 48_000
const BLOCK = 128

/** A sine as 16 bit samples. */
function sine(rate: number, ms: number, hz = 220, amp = 0.5): Int16Array {
  const n = Math.round((rate * ms) / 1000)
  const a = new Int16Array(n)
  for (let i = 0; i < n; i++) a[i] = Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * amp * 32767)
  return a
}

function rig(opts: { outRate?: number } = {}) {
  const events: PlayerEvent[] = []
  const outRate = opts.outRate ?? OUT
  const core = new PlayerCore({ outRate, onEvent: (e) => events.push(e) })
  let t = 1_000_000 // stage clock, ms
  const out: number[] = []
  /** Run the render loop for `ms` of stage time; returns the samples of that stretch. */
  const run = (ms: number): number[] => {
    const frames = Math.round((outRate * ms) / 1000)
    const got: number[] = []
    for (let done = 0; done < frames; done += BLOCK) {
      const buf = new Float32Array(BLOCK)
      core.render(buf, t)
      t += (BLOCK * 1000) / outRate
      got.push(...buf)
    }
    out.push(...got)
    return got
  }
  return { core, events, run, now: () => t, outRate }
}
const types = (e: PlayerEvent[]) => e.map((x) => x.type)
const peak = (a: number[]) => a.reduce((m, v) => Math.max(m, Math.abs(v)), 0)

describe('PlayerCore: one utterance', () => {
  it('starts at its planned stage time, plays the samples, and ends (not interrupted) after about its duration', () => {
    const r = rig()
    const at = r.now() + 100
    expect(r.core.begin({ id: 'u1', sampleRate: 24_000, totalMs: 500, atMs: at })).toBe(true)
    r.core.push('u1', sine(24_000, 500), at)
    const quiet = r.run(90) // before the planned start: silence, nothing started
    expect(peak(quiet)).toBe(0)
    expect(r.events).toEqual([])
    r.run(700)
    expect(types(r.events)).toEqual(['started', 'ended'])
    const [s, e] = r.events as [Extract<PlayerEvent, { type: 'started' }>, Extract<PlayerEvent, { type: 'ended' }>]
    expect(s.stageMs).toBeGreaterThanOrEqual(at - 1)
    expect(s.stageMs).toBeLessThan(at + 10)
    expect(e.interrupted).toBe(false)
    expect(e.stageMs - s.stageMs).toBeGreaterThan(480)
    expect(e.stageMs - s.stageMs).toBeLessThan(520)
    expect(r.core.has('u1')).toBe(false)
  })

  it('plays the samples themselves (24 kHz sine resampled to 48 kHz keeps its amplitude and frequency)', () => {
    const r = rig()
    r.core.begin({ id: 'u1', sampleRate: 24_000, totalMs: 400 })
    r.core.push('u1', sine(24_000, 400, 440, 0.5), r.now())
    const played = r.run(450)
    const loud = played.filter((v) => Math.abs(v) > 0.001)
    expect(peak(played)).toBeGreaterThan(0.45)
    expect(peak(played)).toBeLessThan(0.52)
    // 440 Hz for 0.4 s = 176 periods = about 352 zero crossings
    let crossings = 0
    let sign = 0
    for (const v of played) {
      if (v === 0) continue
      if (sign !== 0 && Math.sign(v) !== sign) crossings++
      sign = Math.sign(v)
    }
    expect(crossings).toBeGreaterThan(330)
    expect(crossings).toBeLessThan(375)
    expect(loud.length).toBeGreaterThan(OUT * 0.35)
  })

  it('never starts before atMs even when audio is already buffered', () => {
    const r = rig()
    const at = r.now() + 300
    r.core.begin({ id: 'u1', sampleRate: 24_000, totalMs: 200, atMs: at })
    r.core.push('u1', sine(24_000, 200), r.now())
    r.run(250)
    expect(r.events).toEqual([])
    r.run(100)
    expect(types(r.events)).toEqual(['started'])
  })

  it('without totalMs it ends after a short silence at the end of the buffer', () => {
    const r = rig()
    r.core.begin({ id: 'u1', sampleRate: 24_000 })
    r.core.push('u1', sine(24_000, 200), r.now())
    r.run(150)
    expect(types(r.events)).toEqual(['started'])
    r.run(400)
    expect(types(r.events)).toEqual(['started', 'ended'])
    expect((r.events[1] as Extract<PlayerEvent, { type: 'ended' }>).interrupted).toBe(false)
  })

  it('starts anyway when the buffer stays short for too long, instead of waiting for ever', () => {
    const r = rig()
    r.core.begin({ id: 'u1', sampleRate: 24_000, totalMs: 1000 })
    r.core.push('u1', sine(24_000, 20), r.now()) // only 20 ms of 1000 (below the 60 ms jitter target)
    r.run(300)
    expect(r.events).toEqual([])
    r.run(300)
    expect(types(r.events)).toContain('started')
  })
})

describe('PlayerCore: cancel and barge-in', () => {
  it('a cancel while playing fades to silence over fadeMs, then ends it as interrupted; late audio is dropped', () => {
    const r = rig()
    r.core.begin({ id: 'u1', sampleRate: 24_000, totalMs: 5000 })
    r.core.push('u1', sine(24_000, 5000, 220, 0.8), r.now())
    r.run(300)
    expect(types(r.events)).toEqual(['started'])
    r.core.cancel('u1', 120)
    const fade = r.run(200)
    expect(types(r.events)).toEqual(['started', 'ended'])
    const end = r.events[1] as Extract<PlayerEvent, { type: 'ended' }>
    expect(end.interrupted).toBe(true)
    // the envelope falls: the peak of each 10 ms slice is not above the previous slice (plus a small ripple allowance)
    const slice = OUT / 100
    const peaks: number[] = []
    for (let i = 0; i + slice <= fade.length; i += slice) peaks.push(peak(fade.slice(i, i + slice)))
    expect(peaks[0]!).toBeGreaterThan(0.5)
    for (let i = 1; i < peaks.length; i++) expect(peaks[i]!).toBeLessThanOrEqual(peaks[i - 1]! + 0.02)
    expect(peaks[peaks.length - 1]!).toBe(0)
    // it was not a hard cut at the cancel: audio was still audible 60 ms after it
    expect(peak(fade.slice(Math.round(OUT * 0.05), Math.round(OUT * 0.07)))).toBeGreaterThan(0.05)
    r.core.push('u1', sine(24_000, 200), r.now())
    r.run(300)
    expect(r.events).toHaveLength(2)
  })

  it('a cancel before the utterance started ends it at once as interrupted', () => {
    const r = rig()
    r.core.begin({ id: 'u1', sampleRate: 24_000, totalMs: 500, atMs: r.now() + 5000 })
    r.core.push('u1', sine(24_000, 500), r.now())
    r.core.cancel('u1', 100)
    expect(r.events.map((e) => [e.type, (e as { interrupted?: boolean }).interrupted])).toEqual([['ended', true]])
    expect(r.core.has('u1')).toBe(false)
  })

  it('a cancel for an unknown utterance does nothing', () => {
    const r = rig()
    r.core.cancel('ghost', 100)
    r.core.cancelAll(100)
    expect(r.events).toEqual([])
  })

  it('cancelAll (barge-in) interrupts the one playing and the ones queued behind it', () => {
    const r = rig()
    for (const id of ['a', 'b', 'c']) {
      r.core.begin({ id, sampleRate: 24_000, totalMs: 2000 })
      r.core.push(id, sine(24_000, 2000), r.now())
    }
    r.run(200)
    r.core.cancelAll(80)
    r.run(300)
    const ended = r.events.filter((e): e is Extract<PlayerEvent, { type: 'ended' }> => e.type === 'ended')
    expect(ended.map((e) => e.id).sort()).toEqual(['a', 'b', 'c'])
    expect(ended.every((e) => e.interrupted)).toBe(true)
    expect(r.events.filter((e) => e.type === 'started').map((e) => e.id)).toEqual(['a'])
  })
})

describe('PlayerCore: queue, underrun, level, limits', () => {
  it('plays utterances one after another, never over each other', () => {
    const r = rig()
    for (const id of ['a', 'b']) {
      r.core.begin({ id, sampleRate: 24_000, totalMs: 300 })
      r.core.push(id, sine(24_000, 300), r.now())
    }
    r.run(900)
    expect(r.events.map((e) => `${e.type}:${e.id}`)).toEqual(['started:a', 'ended:a', 'started:b', 'ended:b'])
    expect(r.events[2]!.stageMs).toBeGreaterThanOrEqual(r.events[1]!.stageMs - 1)
  })

  it('reports an underrun when the audio runs dry before the end, stays silent, and carries on when the rest arrives', () => {
    const r = rig()
    r.core.begin({ id: 'u1', sampleRate: 24_000, totalMs: 600 })
    r.core.push('u1', sine(24_000, 200), r.now())
    r.run(500)
    expect(types(r.events)).toEqual(['started', 'underrun'])
    expect(peak(r.run(50))).toBe(0)
    r.core.push('u1', sine(24_000, 400), r.now())
    r.run(600)
    expect(types(r.events)).toEqual(['started', 'underrun', 'ended'])
    expect((r.events[2] as Extract<PlayerEvent, { type: 'ended' }>).interrupted).toBe(false)
  })

  it('level() follows the energy of what plays and is zero when nothing plays', () => {
    const r = rig()
    r.run(20)
    expect(r.core.level().rms).toBe(0)
    r.core.begin({ id: 'u1', sampleRate: 24_000, totalMs: 500 })
    r.core.push('u1', sine(24_000, 500, 200, 0.6), r.now())
    r.run(150)
    const lo = r.core.level()
    expect(lo.rms).toBeGreaterThan(0.3)
    expect(lo.zcr).toBeLessThan(0.02)
    r.run(600)
    expect(r.core.level().rms).toBe(0)
  })

  it('refuses a duplicate id while active and a nonsense sample rate', () => {
    const r = rig()
    expect(r.core.begin({ id: 'u1', sampleRate: 24_000 })).toBe(true)
    expect(r.core.begin({ id: 'u1', sampleRate: 24_000 })).toBe(false)
    expect(r.core.begin({ id: 'u2', sampleRate: 5 })).toBe(false)
    expect(r.core.begin({ id: 'u3', sampleRate: Number.NaN })).toBe(false)
  })

  it('drops audio beyond the buffer cap instead of growing without bound', () => {
    const events: PlayerEvent[] = []
    const core = new PlayerCore({ outRate: OUT, onEvent: (e) => events.push(e), maxBufferSec: 1 })
    core.begin({ id: 'u1', sampleRate: 24_000, totalMs: 10_000 })
    for (let i = 0; i < 5; i++) core.push('u1', sine(24_000, 1000), 1_000_000)
    let frames = 0
    let t = 1_000_000
    const ids: number[] = []
    for (let i = 0; i < 1000 && events.every((e) => e.type !== 'ended'); i++) {
      const b = new Float32Array(BLOCK)
      core.render(b, t)
      t += (BLOCK * 1000) / OUT
      frames += b.filter((v) => v !== 0).length
      ids.push(i)
    }
    // only the first second was kept: roughly one second of non-silent output at most
    expect(frames).toBeLessThan(OUT * 1.1)
  })
})
