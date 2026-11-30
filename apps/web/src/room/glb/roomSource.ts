import { ContentManifest, VoiceRoutes } from '@ai-assistant/shared'
import { useEffect, useState } from 'react'

/**
 * Where the room model comes from: the content folder on this PC, through the daemon's content routes (a model is never in
 * git). The manifest lists `rooms/<name>.glb`; one is chosen by a fixed rule. Nothing here runs while the room model is off,
 * and when there is no content, no manifest route or no usable .glb the answer is `undefined` and the diorama is drawn.
 */

const isRoomGlb = (path: string): boolean => /^rooms\/[^/]+\.glb$/i.test(path)

/**
 * The room to load, as the URL the browser fetches it from; undefined when there is none. Only `rooms/<file>.glb` counts.
 * The choice is deterministic: a room whose id or name says "living" first, then the path in alphabetical order.
 */
export function pickRoomUrl(manifest: unknown): string | undefined {
  const parsed = ContentManifest.safeParse(manifest)
  if (!parsed.success) return undefined
  const living = (r: { id: string; name?: string | undefined }): number => (/living/i.test(r.id) || /living/i.test(r.name ?? '') ? 0 : 1)
  const rooms = parsed.data.rooms
    .filter((r) => isRoomGlb(r.path))
    .sort((a, b) => living(a) - living(b) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const first = rooms[0]
  return first ? VoiceRoutes.contentFile(first.path) : undefined
}

let cached: Promise<string | undefined> | undefined

/** Ask the daemon once per page load (the answer is cached, including "none"). `reset` is for tests. */
export function loadRoomUrl(fetchFn: typeof fetch = fetch, reset = false): Promise<string | undefined> {
  if (reset) cached = undefined
  cached ??= (async () => {
    try {
      const res = await fetchFn(VoiceRoutes.contentManifest, { credentials: 'same-origin', headers: { accept: 'application/json' } })
      if (!res.ok) return undefined
      return pickRoomUrl(await res.json())
    } catch {
      return undefined
    }
  })()
  return cached
}

/** The room url, or undefined while unknown, absent or when `enabled` is false (then no request is made). */
export function useRoomModelUrl(enabled: boolean): string | undefined {
  const [url, setUrl] = useState<string | undefined>(undefined)
  useEffect(() => {
    if (!enabled) {
      setUrl(undefined)
      return
    }
    let alive = true
    void loadRoomUrl().then((u) => {
      if (alive) setUrl(u)
    })
    return () => {
      alive = false
    }
  }, [enabled])
  return url
}
