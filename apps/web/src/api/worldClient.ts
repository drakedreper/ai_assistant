import { DaemonRoutes, WorldPlacesResponse, WorldSettingsPatch, type WorldLocation } from '@ai-assistant/shared'

/**
 * Browser side of the live World screen (daemon mode only): the Settings panel that picks the city, turns news on,
 * edits feeds and interests, and asks for a refresh. Same origin, JSON and session cookie, like daemonClient.ts. The
 * daemon answers with a snapshot.reset over the WebSocket once new data lands, so nothing here updates the store itself.
 */

export class WorldApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'WorldApiError'
  }
}

async function call(method: string, path: string, body?: unknown, timeoutMs = 20_000): Promise<unknown> {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  let res: Response
  let text: string
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      signal: ctl.signal,
      headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    text = await res.text()
  } catch {
    throw new WorldApiError(0, 'unreachable', ctl.signal.aborted ? 'The daemon took too long to answer.' : 'The daemon is not reachable. Is it still running?')
  } finally {
    clearTimeout(timer)
  }
  let data: unknown
  try {
    data = text ? (JSON.parse(text) as unknown) : undefined
  } catch {
    data = undefined
  }
  if (res.status >= 200 && res.status < 300) return data
  const o = data !== null && typeof data === 'object' ? (data as Record<string, unknown>) : {}
  const code = typeof o.error === 'string' ? o.error : 'error'
  const message = typeof o.message === 'string' && o.message ? o.message : `The daemon answered HTTP ${res.status}.`
  throw new WorldApiError(res.status, code, res.status === 401 ? 'This browser is signed out of the daemon. Open the sign-in link it printed when it started.' : message)
}

export async function saveWorldSettings(patch: WorldSettingsPatch): Promise<void> {
  await call('PUT', DaemonRoutes.worldSettings, WorldSettingsPatch.parse(patch))
}

export async function searchPlaces(query: string): Promise<WorldLocation[]> {
  const data = await call('GET', `${DaemonRoutes.worldPlaces}?q=${encodeURIComponent(query.trim())}`)
  const parsed = WorldPlacesResponse.safeParse(data)
  if (!parsed.success) throw new WorldApiError(0, 'protocol', 'The daemon sent places this app does not understand. Rebuild the web app.')
  return parsed.data.places
}

export async function refreshWorld(): Promise<void> {
  await call('POST', DaemonRoutes.worldRefresh, {}, 45_000)
}

export function placeLabel(l: WorldLocation): string {
  return [l.name, l.admin, l.country].filter(Boolean).join(', ')
}

export function describeWorldError(err: unknown): string {
  if (err instanceof WorldApiError) return err.message
  if (err instanceof Error && err.name === 'ZodError') return 'That is not valid: check the address and the words.'
  return err instanceof Error ? err.message.slice(0, 200) : 'Something went wrong.'
}
