import { crc32, deflateSync } from 'node:zlib'

/** A binary glTF from a JSON object and an optional binary chunk (both padded to 4 bytes). */
export function buildGlb(json: unknown, bin?: Buffer): Buffer {
  const j = Buffer.from(JSON.stringify(json), 'utf8')
  const jp = Buffer.concat([j, Buffer.alloc((4 - (j.length % 4)) % 4, 0x20)])
  const chunks: Buffer[] = []
  const head = (len: number, type: number): Buffer => {
    const h = Buffer.alloc(8)
    h.writeUInt32LE(len, 0)
    h.writeUInt32LE(type, 4)
    return h
  }
  chunks.push(head(jp.length, 0x4e4f534a), jp)
  if (bin) {
    const bp = Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4, 0)])
    chunks.push(head(bp.length, 0x004e4942), bp)
  }
  const body = Buffer.concat(chunks)
  const h = Buffer.alloc(12)
  h.writeUInt32LE(0x46546c67, 0)
  h.writeUInt32LE(2, 4)
  h.writeUInt32LE(12 + body.length, 8)
  return Buffer.concat([h, body])
}

export interface VrmMeta {
  licenseUrl?: string
  commercialUsage?: string
  allowRedistribution?: boolean
  [k: string]: unknown
}

/** A VRM 1.0 file shaped like the owner's Athena exports (meta only; no meshes). `filler` makes the file bigger. */
export function buildVrm(opts: { name?: string; meta?: VrmMeta | null; specVersion?: string; filler?: number } = {}): Buffer {
  const meta = opts.meta === null ? undefined : { name: opts.name ?? 'athena-test', licenseUrl: 'https://vrm.dev/licenses/1.0/', commercialUsage: 'personalNonProfit', allowRedistribution: false, ...opts.meta }
  const vrm: Record<string, unknown> = { specVersion: opts.specVersion ?? '1.0', ...(meta ? { meta } : {}) }
  return buildGlb({ asset: { version: '2.0' }, extensionsUsed: ['VRMC_vrm'], extensions: { VRMC_vrm: vrm } }, Buffer.alloc(opts.filler ?? 64, 7))
}

/** A plain GLB (a room) of a chosen size. */
export function buildRoomGlb(filler = 128, tag = 0): Buffer {
  return buildGlb({ asset: { version: '2.0' }, scenes: [{ nodes: [] }] }, Buffer.alloc(filler, tag))
}

function png(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(td) >>> 0)
    return Buffer.concat([len, td, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6 // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y++) for (let x = 0; x < width * 4; x++) raw[y * (width * 4 + 1) + 1 + x] = (x * 13 + y * 29) & 0xff
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

/** A textured triangle with float32 positions and a PNG texture: what gltf-transform has to quantise and re-encode. */
export function buildTexturedTriangle(): Buffer {
  const pos = Buffer.alloc(36)
  ;[0, 0, 0, 1, 0, 0, 0, 1, 0].forEach((v, i) => pos.writeFloatLE(v, i * 4))
  const uv = Buffer.alloc(24)
  ;[0, 0, 1, 0, 0, 1].forEach((v, i) => uv.writeFloatLE(v, i * 4))
  const img = png(8, 8)
  const bin = Buffer.concat([pos, uv, img])
  return buildGlb(
    {
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, material: 0 }] }],
      materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
      textures: [{ source: 0 }],
      images: [{ bufferView: 2, mimeType: 'image/png' }],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
        { bufferView: 1, componentType: 5126, count: 3, type: 'VEC2' },
      ],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 36, target: 34962 },
        { buffer: 0, byteOffset: 36, byteLength: 24, target: 34962 },
        { buffer: 0, byteOffset: 60, byteLength: img.length },
      ],
      buffers: [{ byteLength: bin.length }],
    },
    bin,
  )
}
