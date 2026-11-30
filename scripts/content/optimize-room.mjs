/**
 * Make a room GLB the browser can load under the daemon's CSP (script-src 'self', no WASM): mesh data quantised with
 * KHR_mesh_quantization and textures re-encoded as WebP (EXT_texture_webp, which three.js reads natively). NO Draco, NO
 * Meshopt and NO KTX2/Basis: each of those needs a WASM decoder the page may not run. The output is checked after the
 * run, and the script fails (exit 1, no output file kept) if it still needs a decoder.
 *
 *   node scripts/content/optimize-room.mjs <in.glb> <out.glb> [--max-texture 2048] [--quality 85]
 *
 * It drives the gltf-transform CLI (the root devDependency @gltf-transform/cli) in steps: dedup, prune, quantize, resize,
 * webp. Run the Unity export first (tools/unity-export/Editor/MiraRoomExport.cs), then this, then put the result in
 * <content folder>/rooms/<name>.glb.
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, openSync, closeSync, readSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Extensions that need a WASM (or worker) decoder in the browser. Never allowed in the output. */
export const DECODER_EXTENSIONS = ['KHR_draco_mesh_compression', 'EXT_meshopt_compression', 'KHR_meshopt_compression', 'KHR_texture_basisu']

/** The JSON chunk of a GLB (header and first chunk only). Throws on anything that is not a glTF 2.0 binary. */
export function readGlbJson(path) {
  const fd = openSync(path, 'r')
  try {
    const size = statSync(path).size
    const head = Buffer.alloc(20)
    if (readSync(fd, head, 0, 20, 0) < 20 || head.readUInt32LE(0) !== 0x46546c67 || head.readUInt32LE(4) !== 2) throw new Error('not a glTF 2.0 binary (.glb)')
    const len = head.readUInt32LE(12)
    if (head.readUInt32LE(16) !== 0x4e4f534a || len > 64 * 1024 * 1024 || 20 + len > size) throw new Error('the GLB JSON chunk is missing or too large')
    const body = Buffer.alloc(len)
    readSync(fd, body, 0, len, 20)
    return JSON.parse(body.toString('utf8'))
  } finally {
    closeSync(fd)
  }
}

/** What is wrong with an optimised room's glTF JSON for the browser; an empty list means it is fine. */
export function problemsWith(json) {
  const problems = []
  const used = Array.isArray(json.extensionsUsed) ? json.extensionsUsed : []
  const required = Array.isArray(json.extensionsRequired) ? json.extensionsRequired : []
  for (const e of DECODER_EXTENSIONS) if (used.includes(e) || required.includes(e)) problems.push(`uses ${e}, which needs a WASM decoder`)
  if (Array.isArray(json.meshes) && json.meshes.length > 0 && !used.includes('KHR_mesh_quantization')) problems.push('meshes are not quantised (KHR_mesh_quantization is missing)')
  for (const [i, img] of (Array.isArray(json.images) ? json.images : []).entries()) {
    if (img && img.mimeType !== 'image/webp') problems.push(`image ${i} is ${String(img.mimeType)}, not image/webp`)
  }
  if (Array.isArray(json.images) && json.images.length > 0 && !used.includes('EXT_texture_webp')) problems.push('textures are WebP but EXT_texture_webp is not declared')
  return problems
}

/** The gltf-transform steps, in order, as [command, ...options]. */
export function stepsFor({ maxTexture, quality }) {
  return [['dedup'], ['prune'], ['quantize'], ['resize', '--width', String(maxTexture), '--height', String(maxTexture)], ['webp', '--quality', String(quality)]]
}

export function parseArgs(argv) {
  const out = { input: undefined, output: undefined, maxTexture: 2048, quality: 85 }
  const pos = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--max-texture' || a === '--quality') {
      const n = Number(argv[++i])
      if (!Number.isInteger(n) || n < 1 || n > 8192) throw new Error(`${a} needs a whole number from 1 to 8192`)
      if (a === '--quality' && n > 100) throw new Error('--quality is 1 to 100')
      if (a === '--max-texture') out.maxTexture = n
      else out.quality = n
    } else if (a.startsWith('--')) throw new Error(`unknown option ${a}`)
    else pos.push(a)
  }
  if (pos.length !== 2) throw new Error('usage: optimize-room.mjs <in.glb> <out.glb> [--max-texture 2048] [--quality 85]')
  out.input = resolve(pos[0])
  out.output = resolve(pos[1])
  if (out.input === out.output) throw new Error('the output must be a different file from the input')
  return out
}

/** The gltf-transform CLI of the root devDependency, found by walking up from this script (the package hides package.json from require.resolve). */
function cliPath() {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (;;) {
    const candidate = join(dir, 'node_modules', '@gltf-transform', 'cli', 'bin', 'cli.js')
    if (existsSync(candidate)) return candidate
    const up = dirname(dir)
    if (up === dir) throw new Error('@gltf-transform/cli is not installed (run pnpm install at the repository root)')
    dir = up
  }
}

/** Run the steps on `input`, check the result, and write `output` only when it passes. Returns the problems (empty = written). */
export function optimizeRoom({ input, output, maxTexture = 2048, quality = 85, steps = stepsFor({ maxTexture, quality }), log = () => {} }) {
  if (!existsSync(input)) throw new Error(`no such file: ${input}`)
  readGlbJson(input)
  const cli = cliPath()
  const work = mkdtempSync(join(tmpdir(), 'optimize-room-'))
  try {
    let current = input
    steps.forEach((step, i) => {
      const next = join(work, `step${i}.glb`)
      const r = spawnSync(process.execPath, [cli, step[0], current, next, ...step.slice(1)], { encoding: 'utf8' })
      if (r.status !== 0) throw new Error(`gltf-transform ${step[0]} failed: ${(r.stderr || r.stdout || '').trim().slice(0, 400)}`)
      log(`${step[0]} ok`)
      current = next
    })
    const problems = problemsWith(readGlbJson(current))
    if (problems.length === 0) copyFileSync(current, output)
    return { problems, bytesIn: statSync(input).size, bytesOut: problems.length === 0 ? statSync(output).size : 0 }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2))
    const r = optimizeRoom({ ...args, log: (m) => console.log(m) })
    if (r.problems.length > 0) {
      for (const p of r.problems) console.error(`refused: ${p}`)
      process.exit(1)
    }
    console.log(`${args.output}: ${r.bytesIn} -> ${r.bytesOut} bytes`)
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(1)
  }
}
