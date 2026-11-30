import { open } from 'node:fs/promises'

/**
 * The JSON chunk of a binary glTF (.glb, and a .vrm is one). Only the 12-byte header and the first chunk are read, so a
 * 60 MB model costs a few kilobytes. The file is untrusted: every length is checked against the file size and a cap.
 */
export const GLB_MAGIC = 0x46546c67
const JSON_CHUNK = 0x4e4f534a
/** The JSON of a real scene is far smaller; the cap keeps a hostile length field from allocating memory. */
export const MAX_GLB_JSON_BYTES = 32 * 1024 * 1024

export class GlbError extends Error {}

export type GltfJson = Record<string, unknown> & {
  extensionsUsed?: unknown
  extensionsRequired?: unknown
  extensions?: Record<string, unknown>
  images?: unknown
}

/** Parse the head of a GLB. `head` holds at least the first 20 bytes; `total` is the file size; `readJson` fetches the JSON chunk. */
function parseHead(head: Buffer, total: number): number {
  if (head.length < 20) throw new GlbError('not a GLB: too short')
  if (head.readUInt32LE(0) !== GLB_MAGIC) throw new GlbError('not a GLB: bad magic')
  if (head.readUInt32LE(4) !== 2) throw new GlbError('not a glTF 2.0 binary')
  if (head.readUInt32LE(8) > total) throw new GlbError('GLB length is larger than the file')
  const jsonLen = head.readUInt32LE(12)
  if (head.readUInt32LE(16) !== JSON_CHUNK) throw new GlbError('GLB has no JSON chunk first')
  if (jsonLen > MAX_GLB_JSON_BYTES || 20 + jsonLen > total) throw new GlbError('GLB JSON chunk is too large')
  return jsonLen
}

function toJson(bytes: Buffer): GltfJson {
  let value: unknown
  try {
    value = JSON.parse(bytes.toString('utf8'))
  } catch {
    throw new GlbError('GLB JSON chunk is not valid JSON')
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new GlbError('GLB JSON chunk is not an object')
  return value as GltfJson
}

export function readGlbJson(buf: Buffer): GltfJson {
  const len = parseHead(buf, buf.length)
  return toJson(buf.subarray(20, 20 + len))
}

export async function readGlbJsonFile(path: string): Promise<GltfJson> {
  const fh = await open(path, 'r')
  try {
    const { size } = await fh.stat()
    const head = Buffer.alloc(20)
    const { bytesRead } = await fh.read(head, 0, 20, 0)
    const len = parseHead(head.subarray(0, bytesRead), size)
    const body = Buffer.alloc(len)
    const r = await fh.read(body, 0, len, 20)
    if (r.bytesRead !== len) throw new GlbError('GLB JSON chunk is cut short')
    return toJson(body)
  } finally {
    await fh.close()
  }
}

export const stringList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
