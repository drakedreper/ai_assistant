import type { ContentLicenceSummary } from '@ai-assistant/shared'
import type { GltfJson } from './glb'

/**
 * What a VRM 1.0 file says about its own licence (VRMC_vrm.meta). A file with no readable VRM 1.0 meta has an UNKNOWN
 * licence, and unknown refuses everything (the same rule as stage-core's canUse).
 */
const PERSONAL = new Set(['personalNonProfit', 'personalProfit', 'corporation'])
const COMMERCIAL = new Set(['personalProfit', 'corporation'])

export type VrmLicence = { ok: true; summary: ContentLicenceSummary; name: string } | { ok: false; reason: string }

export function vrmLicence(json: GltfJson): VrmLicence {
  const vrm = json.extensions?.VRMC_vrm as { specVersion?: unknown; meta?: Record<string, unknown> } | undefined
  if (!vrm || typeof vrm !== 'object') return { ok: false, reason: 'not a VRM 1.0 file (no VRMC_vrm extension)' }
  if (vrm.specVersion !== '1.0') return { ok: false, reason: 'not a VRM 1.0 file (specVersion is not 1.0)' }
  const meta = vrm.meta
  if (!meta || typeof meta !== 'object') return { ok: false, reason: 'the VRM has no meta, so its licence is unknown' }
  const url = meta.licenseUrl
  const usage = meta.commercialUsage
  if (typeof url !== 'string' || url.trim() === '') return { ok: false, reason: 'the VRM meta has no licenseUrl, so its licence is unknown' }
  if (typeof usage !== 'string' || !PERSONAL.has(usage)) return { ok: false, reason: 'the VRM meta does not allow personal use' }
  return {
    ok: true,
    name: typeof meta.name === 'string' ? meta.name.slice(0, 120) : '',
    summary: {
      id: url.slice(0, 128),
      personalUse: true,
      commercialUse: COMMERCIAL.has(usage),
      redistribution: meta.allowRedistribution === true,
    },
  }
}
