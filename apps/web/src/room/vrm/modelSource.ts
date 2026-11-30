import { ContentManifest, VoiceRoutes } from '@ai-assistant/shared'
import { useEffect, useState } from 'react'

/**
 * Where her VRM comes from: the content folder on this PC, through the daemon's content routes (the models are never in
 * git). The manifest lists the characters present; the first `.vrm` is used. Nothing here runs while the avatar is off, and
 * when there is no content, no manifest route or no .vrm file the answer is `undefined` and the diorama is drawn.
 */

/** Her default outfit: the manifest lists the outfits alphabetically (bathrobe, loosejacket, uniform), and she wears the uniform. */
const DEFAULT_OUTFIT = /uniform/i

/** The .vrm character of a manifest, as the URL the browser loads it from: the uniform outfit if there is one, else the first .vrm; undefined when there is none. */
export function pickVrmUrl(manifest: unknown): string | undefined {
  const parsed = ContentManifest.safeParse(manifest)
  if (!parsed.success) return undefined
  const vrms = parsed.data.characters.filter((c) => c.path.toLowerCase().endsWith('.vrm'))
  const entry = vrms.find((c) => DEFAULT_OUTFIT.test(c.path) || DEFAULT_OUTFIT.test(c.id)) ?? vrms[0]
  return entry ? VoiceRoutes.contentFile(entry.path) : undefined
}

let cached: Promise<string | undefined> | undefined
/** The settled answer, once there is one: a remounted room starts from it instead of from "unknown". */
let settled: { url: string | undefined } | undefined

/** Ask the daemon once per page load (the answer is cached, including "none"). `reset` is for tests. */
export function loadVrmUrl(fetchFn: typeof fetch = fetch, reset = false): Promise<string | undefined> {
  if (reset) {
    cached = undefined
    settled = undefined
  }
  cached ??= (async () => {
    try {
      const res = await fetchFn(VoiceRoutes.contentManifest, { credentials: 'same-origin', headers: { accept: 'application/json' } })
      if (!res.ok) return undefined
      return pickVrmUrl(await res.json())
    } catch {
      return undefined
    }
  })().then((url) => {
    settled = { url }
    return url
  })
  return cached
}

/** The VRM url, or undefined while unknown, absent or when `enabled` is false (then no request is made). */
export function useVrmModelUrl(enabled: boolean): string | undefined {
  const [url, setUrl] = useState<string | undefined>(() => (enabled ? settled?.url : undefined))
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

/** True once the daemon has answered whether there is a .vrm (either way); false while that is unknown or the avatar is off. */
export function useVrmUrlKnown(enabled: boolean): boolean {
  const [known, setKnown] = useState(() => enabled && settled !== undefined)
  useEffect(() => {
    if (!enabled) {
      setKnown(false)
      return
    }
    let alive = true
    void loadVrmUrl().then(() => {
      if (alive) setKnown(true)
    })
    return () => {
      alive = false
    }
  }, [enabled])
  return known
}
