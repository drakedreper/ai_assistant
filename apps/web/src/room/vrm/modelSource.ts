import { ContentManifest, VoiceRoutes } from '@ai-assistant/shared'
import { useEffect, useState } from 'react'

/**
 * Where her VRM comes from: the content folder on this PC, through the daemon's content routes (the models are never in
 * git). The manifest lists the characters present; the first `.vrm` is used. Nothing here runs while the avatar is off, and
 * when there is no content, no manifest route or no .vrm file the answer is `undefined` and the diorama is drawn.
 */

/** The first .vrm character of a manifest, as the URL the browser loads it from; undefined when there is none. */
export function pickVrmUrl(manifest: unknown): string | undefined {
  const parsed = ContentManifest.safeParse(manifest)
  if (!parsed.success) return undefined
  const entry = parsed.data.characters.find((c) => c.path.toLowerCase().endsWith('.vrm'))
  return entry ? VoiceRoutes.contentFile(entry.path) : undefined
}

let cached: Promise<string | undefined> | undefined

/** Ask the daemon once per page load (the answer is cached, including "none"). `reset` is for tests. */
export function loadVrmUrl(fetchFn: typeof fetch = fetch, reset = false): Promise<string | undefined> {
  if (reset) cached = undefined
  cached ??= (async () => {
    try {
      const res = await fetchFn(VoiceRoutes.contentManifest, { credentials: 'same-origin', headers: { accept: 'application/json' } })
      if (!res.ok) return undefined
      return pickVrmUrl(await res.json())
    } catch {
      return undefined
    }
  })()
  return cached
}

/** The VRM url, or undefined while unknown, absent or when `enabled` is false (then no request is made). */
export function useVrmModelUrl(enabled: boolean): string | undefined {
  const [url, setUrl] = useState<string | undefined>(undefined)
  useEffect(() => {
    if (!enabled) {
      setUrl(undefined)
      return
    }
    let alive = true
    void loadVrmUrl().then((u) => {
      if (alive) setUrl(u)
    })
    return () => {
      alive = false
    }
  }, [enabled])
  return url
}
