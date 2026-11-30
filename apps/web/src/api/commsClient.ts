import { AccountClientRequest, CommsSettingsPatch, DaemonRoutes, DraftRequest, DraftResponse, MailThreadDetail, type QuickLink } from '@ai-assistant/shared'
import { ApiError, apiCall } from './http'

/** Google and Microsoft accounts and the Communication tab (daemon mode). The daemon pushes new data over the WebSocket. */

export type Provider = 'google' | 'microsoft'

export async function saveAccountClient(p: Provider, clientId: string, clientSecret?: string): Promise<void> {
  await apiCall('PUT', DaemonRoutes.accountClient(p), AccountClientRequest.parse({ clientId: clientId.trim(), ...(clientSecret?.trim() ? { clientSecret: clientSecret.trim() } : {}) }))
}

/** Opens the provider's sign-in page in a new tab; the tab comes back to the daemon, which finishes signing in. */
export async function connectAccount(p: Provider): Promise<void> {
  const data = (await apiCall('POST', DaemonRoutes.accountConnect(p), {})) as { authUrl?: unknown }
  const url = typeof data.authUrl === 'string' ? data.authUrl : ''
  const ok = p === 'google' ? url.startsWith('https://accounts.google.com/') : url.startsWith('https://login.microsoftonline.com/')
  if (!ok) throw new ApiError(0, 'protocol', 'The daemon sent a sign-in address this app does not expect.')
  window.open(url, '_blank', 'noopener,noreferrer')
}

export async function disconnectAccount(p: Provider): Promise<void> {
  await apiCall('DELETE', DaemonRoutes.account(p))
}

export async function refreshComms(): Promise<void> {
  await apiCall('POST', DaemonRoutes.commsRefresh, {}, 60_000)
}

export async function markCommsVisited(): Promise<void> {
  await apiCall('POST', DaemonRoutes.commsVisited, {})
}

/** `claudeReads`: the one switch that lets Claude read mail and calendar (live tools and the Reader lane); off by default. */
export async function saveCommsSettings(patch: { vips?: string[]; quickLinks?: QuickLink[]; claudeReads?: boolean }): Promise<void> {
  await apiCall('PUT', DaemonRoutes.commsSettings, CommsSettingsPatch.parse(patch))
}

export async function loadThread(id: string): Promise<MailThreadDetail> {
  const data = await apiCall('GET', DaemonRoutes.commsThread(id), undefined, 30_000)
  const parsed = MailThreadDetail.safeParse(data)
  if (!parsed.success) throw new ApiError(0, 'protocol', 'The daemon sent a thread this app does not understand. Rebuild the web app.')
  return parsed.data
}

/** Saves the reply as a draft in Gmail or Outlook (never sent). Returns where to open it and who it is addressed to. */
export async function saveDraft(id: string, body: string): Promise<{ link?: string; to?: string }> {
  const data = await apiCall('POST', DaemonRoutes.commsDraft(id), DraftRequest.parse({ body }), 30_000)
  const r = DraftResponse.safeParse(data).data
  return { ...(r?.webLink ? { link: r.webLink } : {}), ...(r?.to ? { to: r.to } : {}) }
}

/**
 * Plain https links only (no other scheme, no credentials in the address). The daemon already keeps mail and calendar
 * links to the providers' own sites; quick links are any https address the owner typed.
 */
export function safeMailLink(url: string | undefined): string | undefined {
  if (!url) return undefined
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && !u.username && !u.password ? u.toString() : undefined
  } catch {
    return undefined
  }
}
