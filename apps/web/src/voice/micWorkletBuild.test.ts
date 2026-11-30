import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { build } from 'vite'

/**
 * The mic worklet under the daemon's CSP (script-src 'self'): built with the app's own Vite config from an entry that pulls
 * in mic.ts, the OUTPUT must have the worklet as its own same-origin file, referred to by a path (never data: or blob:),
 * self-contained (no shared package, no imports), and, run in a fake worklet scope, it must really turn 48 kHz input into
 * 16 kHz chunks and flush on request.
 */
const here = fileURLToPath(new URL('.', import.meta.url))
const appRoot = resolve(here, '../..')

let outDir = ''
let entryDir = ''
let files: string[] = []
const read = (rel: string): string => readFileSync(join(outDir, rel), 'utf8')
const workletFile = (): string => files.find((f) => /mic\.worklet[^/]*\.js$/.test(f))!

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
  outDir = mkdtempSync(join(tmpdir(), 'w2stt-build-'))
  entryDir = mkdtempSync(join(tmpdir(), 'w2stt-entry-'))
  const entry = join(entryDir, 'entry.ts')
  writeFileSync(entry, `import { startMic } from ${JSON.stringify(join(here, 'mic.ts').split(sep).join('/'))}
export { startMic }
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

describe('the built output of the mic worklet', () => {
  it('is emitted as its own .js file', () => {
    expect(files.filter((f) => /mic\.worklet[^/]*\.js$/.test(f))).toHaveLength(1)
  })

  it('is referred to by a same-origin path, never a data: or blob: URL', () => {
    const entryFile = files.find((f) => /^entry\.(m?js)$/.test(f))!
    const code = read(entryFile)
    const name = workletFile().split('/').pop()!
    expect(code).toContain(name)
    expect(code).not.toMatch(/data:(text|application)\/(x-)?javascript/i)
    expect(code).not.toMatch(/blob:/)
    expect(code).not.toMatch(/createObjectURL/)
    const m = code.match(new RegExp(`["'\`]([^"'\`]*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})["'\`]`))
    expect(m).toBeTruthy()
    expect(m![1]).not.toMatch(/^[a-z][a-z0-9+.-]*:/i)
  })

  it('is self-contained and small: registers the processor, imports nothing, no zod, no DOM', () => {
    const code = read(workletFile())
    expect(code).toContain('registerProcessor')
    expect(code).toContain('mira-mic')
    expect(code).not.toMatch(/^\s*import[\s{"']/m)
    expect(code).not.toMatch(/\bimport\(/)
    expect(code).not.toMatch(/\b(document|window)\./)
    expect(code).not.toMatch(/ZodError|\$ZodType/)
    expect(code.length).toBeLessThan(8000)
  })

  it('runs: the built file turns 48 kHz blocks into 100 ms chunks of 16 kHz s16 and flushes the rest on request', () => {
    const code = read(workletFile())
    type Proc = { port: { onmessage: ((e: { data: unknown }) => void) | null }; process(i: Float32Array[][], o?: unknown): boolean }
    const g = globalThis as Record<string, unknown>
    const keys = ['sampleRate', 'registerProcessor', 'AudioWorkletProcessor']
    const saved = keys.map((k) => [k, Object.getOwnPropertyDescriptor(g, k)] as const)
    let Registered: (new () => Proc) | undefined
    let registeredName = ''
    const posted: Array<{ m: Record<string, unknown>; transfer?: unknown[] }> = []
    class FakeProcessor {
      port = { onmessage: null as ((e: { data: unknown }) => void) | null, postMessage: (m: Record<string, unknown>, transfer?: unknown[]) => void posted.push({ m, ...(transfer ? { transfer } : {}) }) }
    }
    try {
      Object.defineProperty(g, 'sampleRate', { configurable: true, value: 48_000 })
      g.AudioWorkletProcessor = FakeProcessor
      g.registerProcessor = (n: string, c: new () => Proc) => {
        registeredName = n
        Registered = c
      }
      ;(0, eval)(code)
      expect(registeredName).toBe('mira-mic')
      const p = new Registered!()
      // 96 blocks of 128 samples (12 288 at 48 kHz = 4 096 at 16 kHz: two full chunks and 1 792 bytes left)
      for (let b = 0; b < 96; b++) {
        const block = new Float32Array(128).map((_, i) => Math.sin((b * 128 + i) / 9) * 0.4)
        expect(p.process([[block]])).toBe(true)
      }
      expect(p.process([])).toBe(true) // no input (mic closed): nothing happens
      const chunks = posted.filter((x) => x.m.type === 'pcm')
      expect(chunks).toHaveLength(2)
      for (const c of chunks) {
        expect((c.m.pcm as Uint8Array).byteLength).toBe(3200)
        expect(c.transfer?.[0]).toBe((c.m.pcm as Uint8Array).buffer)
      }
      posted.length = 0
      p.port.onmessage!({ data: { type: 'flush' } })
      expect(posted.map((x) => x.m.type)).toEqual(['pcm', 'flushed'])
      expect((posted[0]!.m.pcm as Uint8Array).byteLength).toBe(4096 * 2 - 6400)
      posted.length = 0
      p.port.onmessage!({ data: null })
      p.port.onmessage!({ data: { type: 'explode' } })
      expect(posted).toEqual([])
    } finally {
      for (const [k, d] of saved) {
        if (d) Object.defineProperty(g, k, d)
        else delete g[k]
      }
    }
  })
})
