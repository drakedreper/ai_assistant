import { deflateSync } from 'node:zlib'

/**
 * The installable app's icons, drawn in code at build time (vite.config.ts emits them into dist/icons): an original, simple
 * mark (a white "A12" on the accent colour), no third-party art and no binary files in the repository. Node only: the web
 * bundle never imports this module.
 */

export interface IconSpec {
  file: string
  size: number
  /** Maskable: full-bleed background, the mark inside the central 80% safe zone the OS may crop to. */
  maskable: boolean
}

export const ICONS: readonly IconSpec[] = [
  { file: 'icons/icon-192.png', size: 192, maskable: false },
  { file: 'icons/icon-512.png', size: 512, maskable: false },
  { file: 'icons/icon-maskable-512.png', size: 512, maskable: true },
]

/** The light theme's accent (--color-mira in styles.css) and white. */
const ACCENT: readonly [number, number, number] = [0xc2, 0x25, 0x5c]
const WHITE: readonly [number, number, number] = [0xff, 0xff, 0xff]

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff
  for (const b of buf) c = (CRC_TABLE[(c ^ b) & 0xff] as number) ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Uint8Array): Buffer {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)
  return Buffer.concat([head, data, crc])
}

/** A PNG (8-bit RGBA, no interlace) from raw RGBA pixels. */
export function encodePng(width: number, height: number, rgba: Uint8Array): Buffer {
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0 // filter: none
    Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // colour type RGBA
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  return Buffer.concat([signature, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', new Uint8Array(0))])
}

/** Distance from point p to the segment a-b. */
function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax
  const dy = by - ay
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
  return Math.hypot(px - ax - t * dx, py - ay - t * dy)
}

/** Signed distance to a rounded square of half-size h and corner radius r, centred at 0 (negative inside). */
function roundedBox(x: number, y: number, h: number, r: number): number {
  const qx = Math.abs(x) - h + r
  const qy = Math.abs(y) - h + r
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v))

type Pt = [number, number]

/** The "A12" mark as line segments in icon units (0..1), centred, before safe-zone scaling. */
export function a12Segments(): Array<[Pt, Pt]> {
  const top = 0.25
  const bottom = 0.75
  const out: Array<[Pt, Pt]> = []
  const poly = (pts: Pt[]) => {
    for (let i = 1; i < pts.length; i++) out.push([pts[i - 1] as Pt, pts[i] as Pt])
  }
  // A: two legs and a bar.
  poly([[0.1, bottom], [0.25, top], [0.4, bottom]])
  poly([[0.157, 0.56], [0.343, 0.56]])
  // 1: a flag and a stem.
  poly([[0.47, top + 0.08], [0.55, top], [0.55, bottom]])
  // 2: an arc over the top, a diagonal down to the left, and a base.
  const cx = 0.77
  const r = 0.13
  const cy = top + r
  const arc: Pt[] = []
  for (let deg = 165; deg >= -35; deg -= 10) arc.push([cx + r * Math.cos((deg * Math.PI) / 180), cy - r * Math.sin((deg * Math.PI) / 180)])
  poly([...arc, [0.64, bottom], [0.9, bottom]])
  return out
}

/** Draw one icon as RGBA pixels. Coordinates are in units of the icon size (0..1), sampled at pixel centres, antialiased. */
export function renderIcon(spec: IconSpec): Uint8Array {
  const { size, maskable } = spec
  const px = new Uint8Array(size * size * 4)
  // "A12" in strokes, scaled into the safe zone for maskable icons.
  const s = maskable ? 0.7 : 0.82
  const P = (x: number, y: number): [number, number] => [0.5 + (x - 0.5) * s, 0.5 + (y - 0.5) * s]
  const segs = a12Segments().map(([a, b]) => [...P(...a), ...P(...b)] as [number, number, number, number])
  const stroke = 0.075 * s
  const aa = 1 / size
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size
      const v = (y + 0.5) / size
      // Background coverage: the whole square (maskable) or a rounded square with transparent corners.
      const bg = maskable ? 1 : clamp01(0.5 - roundedBox(u - 0.5, v - 0.5, 0.5, 0.22) / aa)
      let d = Infinity
      for (const sg of segs) d = Math.min(d, segDist(u, v, ...sg))
      const mark = clamp01(0.5 - (d - stroke / 2) / aa) * bg
      const i = (y * size + x) * 4
      for (let k = 0; k < 3; k++) px[i + k] = Math.round((ACCENT[k] as number) * (1 - mark) + (WHITE[k] as number) * mark)
      px[i + 3] = Math.round(bg * 255)
    }
  }
  return px
}

export function iconPng(spec: IconSpec): Buffer {
  return encodePng(spec.size, spec.size, renderIcon(spec))
}
