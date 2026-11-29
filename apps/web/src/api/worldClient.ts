import { DaemonRoutes, WorldPlacesResponse, WorldSettingsPatch, type WorldLocation } from '@ai-assistant/shared'
import { ApiError, apiCall, describeApiError } from './http'

/**
 * Browser side of the live World screen (daemon mode only): the Settings panel that picks the city, turns news on,
 * edits feeds and interests, and asks for a refresh. Same origin, JSON and session cookie, like daemonClient.ts. The
 * daemon answers with a snapshot.reset over the WebSocket once new data lands, so nothing here updates the store itself.
 */

export { ApiError as WorldApiError } from './http'
const call = apiCall

export async function saveWorldSettings(patch: WorldSettingsPatch): Promise<void> {
  await call('PUT', DaemonRoutes.worldSettings, WorldSettingsPatch.parse(patch))
}

export async function searchPlaces(query: string): Promise<WorldLocation[]> {
  const data = await call('GET', `${DaemonRoutes.worldPlaces}?q=${encodeURIComponent(query.trim())}`)
  const parsed = WorldPlacesResponse.safeParse(data)
  if (!parsed.success) throw new ApiError(0, 'protocol', 'The daemon sent places this app does not understand. Rebuild the web app.')
  return parsed.data.places
}

export async function refreshWorld(): Promise<void> {
  await call('POST', DaemonRoutes.worldRefresh, {}, 45_000)
}

export function placeLabel(l: WorldLocation): string {
  return [l.name, l.admin, l.country].filter(Boolean).join(', ')
}

export const describeWorldError = describeApiError
