import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { build } from 'vite'

/**
 * The daemon's CSP is script-src 'self': an AudioWorklet module from a data: or blob: URL works in `vite dev` and is
 * BLOCKED in the built app. So this builds the web app's own Vite config (real plugins, real assetsInlineLimit) with an
 * entry that pulls in audioOut.ts, and checks the OUTPUT: the worklet is its own same-origin file, the audio code refers to
 * it by a path (never inline), it is self-contained, and, run in a fake worklet scope, the built file really plays.
 */
const here = fileURLToPath(new URL('.', import.meta.url))
const appRoot = resolve(here, '../..')

let outDir = ''
let entryDir = ''
let files: string[] = []
const read = (rel: string): string => readFileSync(join(outDir, rel), 'utf8')

function walk(dir: string, base = ''): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const rel = base ? `${base}/${name}` : name
    if (statSync(join(dir, name)).isDirectory()) out.push(...walk(join(dir, name), rel))
    else out.push(rel)
  }
  return out
}

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'p4w-build-'))
  entryDir = mkdtempSync(join(tmpdir(), 'p4w-entry-'))
  const entry = join(entryDir, 'entry.ts')
  writeFileSync(entry, `import { createAudioOut } from ${JSON.stringify(join(here, 'audioOut.ts').split(sep).join('/'))}
export { createAudioOut }
`)
  await build({
    root: appRoot,
    configFile: join(appRoot, 'vite.config.ts'),
    logLevel: 'silent',
    build: { outDir, emptyOutDir: true, write: true, lib: { entry, formats: ['es'], fileName: 'entry' }, copyPublicDir: false },
  })
  files = walk(outDir)
}, 180_000)

afterAll(() => {
  if (outDir) rmSync(outDir, { recursive: true, force: true })
  if (entryDir) rmSync(entryDir, { recursive: true, force: true })
})

describe('the built output of the audio worklet', () => {
  it('is emitted as its own .js file next to the app', () => {
    const w = files.filter((f) => /player\.worklet[^/]*\.js$/.test(f))
    expect(w).toHaveLength(1)
  })

  it('is referred to by a same-origin path, never inlined as a data: or blob: URL (script-src self)', () => {
    const entryFile = files.find((f) => /^entry\.(m?js)$/.test(f))!
    expect(entryFile).toBeTruthy()
    const code = read(entryFile)
    const w = files.find((f) => /player\.worklet[^/]*\.js$/.test(f))!
    const name = w.split('/').pop()!
    expect(code).toContain(name)
    expect(code).not.toMatch(/data:(text|application)\/(x-)?javascript/i)
    expect(code).not.toMatch(/blob:/)
    expect(code).not.toMatch(/createObjectURL/)
    // the URL string is root-relative or relative, not another origin
    const m = code.match(new RegExp(`["'\`]([^"'\`]*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})["'\`]`))
    expect(m).toBeTruthy()
    expect(m![1]).not.toMatch(/^[a-z][a-z0-9+.-]*:/i)
  })

  it('is self-contained: registers the processor, imports nothing, touches no DOM', () => {
    const w = files.find((f) => /player\.worklet[^/]*\.js$/.test(f))!
    const code = read(w)
    expect(code).toContain('registerProcessor')
    expect(code).toContain('mira-player')
    expect(code).not.toMatch(/^\s*import[\s{"']/m)
    expect(code).not.toMatch(/^\s*export[\s{]/m)
    expect(code).not.toMatch(/\bimport\(/)
    expect(code).not.toMatch(/\b(document|window)\./)
  })

  it('runs: the built file, evaluated in a fake worklet scope, plays a pushed utterance, reports it, and fades out on a cancel', () => {
    const w = files.find((f) => /player\.worklet[^/]*\.js$/.test(f))!
    const code = read(w)
    type Proc = { port: { onmessage: ((e: { data: unknown }) => void) | null }; process(i: unknown, o: Float32Array[][]): boolean }
    const g = globalThis as Record<string, unknown>
    const keys = ['currentTime', 'sampleRate', 'registerProcessor', 'AudioWorkletProcessor']
    const saved = keys.map((k) => [k, Object.getOwnPropertyDescriptor(g, k)] as const)
    let now = 10 // audio clock, seconds
    let Registered: (new () => Proc) | undefined
    let registeredName = ''
    const posted: Array<Record<string, unknown>> = []
    class FakeProcessor {
      port = { onmessage: null as ((e: { data: unknown }) => void) | null, postMessage: (m: Record<string, unknown>) => void posted.push(m) }
    }
    try {
      Object.defineProperty(g, 'currentTime', { configurable: true, get: () => now })
      Object.defineProperty(g, 'sampleRate', { configurable: true, value: 48_000 })
      g.AudioWorkletProcessor = FakeProcessor
      g.registerProcessor = (n: string, c: new () => Proc) => {
        registeredName = n
        Registered = c
      }
      ;(0, eval)(code)
      expect(registeredName).toBe('mira-player')
      const p = new Registered!()
      const stage0 = 1_700_000_000_000
      const stageNow = (): number => stage0 + (now - 10) * 1000
      const send = (data: Record<string, unknown>): void => p.port.onmessage!({ data: { ...data, stageNowMs: stageNow() } })
      const run = (sec: number): number => {
        let peak = 0
        for (let i = 0; i < (48_000 * sec) / 128; i++) {
          const ch = new Float32Array(128)
          p.process([], [[ch]])
          now += 128 / 48_000
          for (const v of ch) peak = Math.max(peak, Math.abs(v))
        }
        return peak
      }
      const sine = (ms: number): Int16Array => new Int16Array((24_000 * ms) / 1000).map((_, i) => Math.round(Math.sin(i / 5) * 12000))

      send({ type: 'begin', id: 'u', sampleRate: 24_000, totalMs: 200 })
      send({ type: 'push', id: 'u', pcm: sine(200), tStartMs: stageNow() })
      const peak = run(0.5)
      expect(peak).toBeGreaterThan(0.3)
      const events = posted.filter((m) => m.type === 'event').map((m) => m.event as { type: string; id: string; interrupted?: boolean })
      expect(events.map((e) => e.type)).toEqual(['started', 'ended'])
      expect(events[1]!.interrupted).toBe(false)
      const levels = posted.filter((m) => m.type === 'level') as Array<{ rms: number; zcr: number }>
      expect(levels.length).toBeGreaterThan(5)
      expect(levels.some((l) => l.rms > 0.1)).toBe(true)

      posted.length = 0
      send({ type: 'begin', id: 'v', sampleRate: 24_000, totalMs: 3000 })
      send({ type: 'push', id: 'v', pcm: sine(3000), tStartMs: stageNow() })
      run(0.2)
      send({ type: 'cancel', id: 'v', fadeMs: 100 })
      run(0.3)
      const ev2 = posted.filter((m) => m.type === 'event').map((m) => m.event as { type: string; interrupted?: boolean })
      expect(ev2.map((e) => e.type)).toEqual(['started', 'ended'])
      expect(ev2[1]!.interrupted).toBe(true)
      expect(run(0.1)).toBe(0) // silent after the fade
      // a message that is not one of ours does nothing
      p.port.onmessage!({ data: null })
      p.port.onmessage!({ data: { type: 'explode' } })
      expect(run(0.01)).toBe(0)
    } finally {
      for (const [k, d] of saved) {
        if (d) Object.defineProperty(g, k, d)
        else delete g[k]
      }
    }
  })
})
