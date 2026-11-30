/**
 * Visemes from audio energy (ADR 0006 decision 8, the amplitude fallback): when the backend sends no face frames, the mouth
 * follows the speech itself. The player (PlayerCore) reports the RMS and the zero-crossing rate of what it just played; the
 * RMS says how far the mouth opens, and the zero-crossing rate (a cheap stand-in for the pitch of the loudest component, in
 * Hz = zcr * sampleRate / 2) picks the vowel: low rumble is rounded lips (ou, oh), the middle is an open "aa", high is
 * spread lips (ih, ee).
 *
 * THIS IS A HEURISTIC, NOT A TUNED RESULT: like the C# expression rules it has never been looked at on a rendered face, only
 * checked for the properties below (silence closes the mouth, louder opens it further, the five weights never exceed 1
 * together, everything is finite). Tune it against a real model and her real voice.
 */

export interface Mouth {
  aa: number
  ih: number
  ou: number
  ee: number
  oh: number
}

export const CLOSED_MOUTH: Readonly<Mouth> = Object.freeze({ aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 })

/** RMS below this is silence (room noise, the tail of a fade). */
export const RMS_GATE = 0.012
/** RMS at (and above) which the mouth is fully open. Speech sits around 0.05 to 0.3 at normal volume. */
export const RMS_FULL = 0.22

const clamp01 = (x: number): number => (!Number.isFinite(x) ? 0 : x < 0 ? 0 : x > 1 ? 1 : x)
/** A soft bump centred on `c`, 1 at the centre, 0 beyond `w` away. */
const bump = (f: number, c: number, w: number): number => {
  const d = Math.abs(f - c) / w
  return d >= 1 ? 0 : 0.5 * (1 + Math.cos(Math.PI * d))
}

/** How far the mouth opens for an RMS level: 0 at the gate, 1 at RMS_FULL, eased. */
export function mouthOpenness(rms: number): number {
  const x = clamp01((rms - RMS_GATE) / (RMS_FULL - RMS_GATE))
  return Math.sqrt(x) // quiet speech still moves the mouth visibly
}

/** The vowel weights for one block of audio. `freqHz` is zcr * sampleRate / 2. */
export function visemesFromEnergy(rms: number, freqHz: number): Mouth {
  const open = mouthOpenness(rms)
  if (open <= 0) return { ...CLOSED_MOUTH }
  const f = Number.isFinite(freqHz) && freqHz > 0 ? freqHz : 600
  let aa = open * (0.25 + 0.75 * bump(f, 700, 650))
  let ou = open * 0.8 * bump(f, 220, 260)
  let oh = open * 0.7 * bump(f, 450, 260)
  let ih = open * 0.6 * bump(f, 1300, 650)
  let ee = open * 0.8 * bump(f, 2300, 1100)
  // the five together never exceed 1 (a model that overrides the mouth would otherwise get five full mouths at once)
  const sum = aa + ih + ou + ee + oh
  if (sum > 1) {
    const k = 1 / sum
    aa *= k
    ih *= k
    ou *= k
    ee *= k
    oh *= k
  }
  return { aa, ih, ou, ee, oh }
}

/**
 * Attack and release: the mouth opens fast and closes a little slower, independent of how often updates arrive.
 * `step` moves the current weights towards the target for `dtMs` of time.
 */
export class MouthSmoother {
  readonly current: Mouth = { ...CLOSED_MOUTH }
  constructor(
    private readonly attackMs = 35,
    private readonly releaseMs = 90,
  ) {}

  step(target: Mouth, dtMs: number): Mouth {
    const dt = Number.isFinite(dtMs) && dtMs > 0 ? dtMs : 0
    for (const k of ['aa', 'ih', 'ou', 'ee', 'oh'] as const) {
      const to = clamp01(target[k])
      const tau = to > this.current[k] ? this.attackMs : this.releaseMs
      this.current[k] += (to - this.current[k]) * (1 - Math.exp(-dt / tau))
    }
    return this.current
  }

  reset(): void {
    Object.assign(this.current, CLOSED_MOUTH)
  }
}
