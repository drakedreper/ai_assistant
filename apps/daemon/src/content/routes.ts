import { Readable } from 'node:stream'
import type { Context } from 'hono'
import { VoiceRoutes } from '@ai-assistant/shared'
import type { FeatureRoutes } from '../features'
import { CONTENT_FILE_CACHE, CONTENT_FILES_PREFIX } from '../http/guards'
import type { ContentService } from './service'

/**
 * The content routes (plan phase 4), registered by the voice feature in its registerRoutes:
 *
 *   registerContentRoutes(routes, createContentService({ contentDir }))
 *
 * They go under `whenOn`: while voice is off they answer 404 like any absent route. Like every /api route they need the
 * session cookie (the daemon's gate runs before any handler), so a page on another origin or a script without the cookie
 * cannot read a licensed model. Every refusal is the same 404, so a probe learns nothing about what is in the folder.
 */
const FILES_PREFIX = CONTENT_FILES_PREFIX
const NOT_FOUND = { error: 'not_found', message: 'No such file' }

/**
 * The browser may keep a file but must ask again each time (If-None-Match, a 304 costs no body). The general security
 * headers (http/guards.ts) keep exactly this value under the files prefix and write `no-store` over anything else.
 */
const CACHE = CONTENT_FILE_CACHE

/** True when an If-None-Match header names this ETag (weak or strong, or "*"). */
export function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false
  return header.split(',').some((part) => {
    const t = part.trim()
    return t === '*' || t.replace(/^W\//, '') === etag
  })
}

/** The path after /api/content/files/, percent-decoded exactly once. The path is read from the URL, not from Hono's c.req.path (which has already decoded it once). */
export function contentPathOf(rawPath: string): string | undefined {
  if (!rawPath.startsWith(FILES_PREFIX)) return undefined
  try {
    return decodeURIComponent(rawPath.slice(FILES_PREFIX.length))
  } catch {
    return undefined
  }
}

export function registerContentRoutes(routes: FeatureRoutes, service: ContentService): void {
  routes.whenOn.get(VoiceRoutes.content, async (c) => c.json(await service.status()))
  routes.whenOn.get(VoiceRoutes.contentManifest, async (c) => c.json(await service.manifest()))
  // `:path{.+}` is Hono's catch-all without a "*" (feature paths may not contain one)
  routes.whenOn.get(`${FILES_PREFIX}:path{.+}`, (c) => serveFile(c, service))
}

async function serveFile(c: Context, service: ContentService): Promise<Response> {
  const rel = contentPathOf(new URL(c.req.url).pathname)
  const file = rel === undefined ? undefined : await service.open(rel)
  if (!file) return c.json(NOT_FOUND, 404)
  const headers: Record<string, string> = { ETag: file.etag, 'Cache-Control': CACHE, 'Content-Type': file.contentType }
  if (etagMatches(c.req.header('if-none-match'), file.etag)) return new Response(null, { status: 304, headers })
  headers['Content-Length'] = String(file.bytes)
  if (c.req.method === 'HEAD') return new Response(null, { status: 200, headers })
  return new Response(Readable.toWeb(file.stream() as Readable) as ReadableStream<Uint8Array>, { status: 200, headers })
}
