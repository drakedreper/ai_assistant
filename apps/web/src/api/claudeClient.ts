import { ClaudeBackendRequest, ClaudeKeyRequest, ConnectorsSnapshot, DaemonRoutes, OnOffRequest } from '@ai-assistant/shared'
import { ApiError, apiCall } from './http'

/** Settings, Claude connection (daemon mode): the backend switch, the write-only API key, and claude.ai connectors. */

export async function setClaudeBackend(backend: 'fake' | 'sdk'): Promise<void> {
  await apiCall('PUT', DaemonRoutes.claudeBackend, ClaudeBackendRequest.parse({ backend }))
}

/** The key goes to the daemon once and is never sent back. */
export async function saveClaudeKey(key: string): Promise<void> {
  await apiCall('PUT', DaemonRoutes.claudeKey, ClaudeKeyRequest.parse({ key }))
}

export async function deleteClaudeKey(): Promise<void> {
  await apiCall('DELETE', DaemonRoutes.claudeKey)
}

/** Lists the connectors on your claude.ai account through your own claude program (can take up to a minute). */
export async function discoverConnectors(): Promise<ConnectorsSnapshot> {
  const data = await apiCall('POST', DaemonRoutes.connectorsDiscover, {}, 90_000)
  const parsed = ConnectorsSnapshot.safeParse(data)
  if (!parsed.success) throw new ApiError(0, 'protocol', 'The daemon sent a connector list this app does not understand. Rebuild the web app.')
  return parsed.data
}

export async function setConnector(key: string, on: boolean): Promise<void> {
  await apiCall('PUT', DaemonRoutes.connector(key), OnOffRequest.parse({ on }))
}
