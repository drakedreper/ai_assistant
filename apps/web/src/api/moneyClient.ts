import { AtlasOpenResponse, DaemonRoutes, MoneyRefreshResponse, MoneySettingsPatch, MoneyStatus } from '@ai-assistant/shared'
import { ApiError, apiCall } from './http'

/**
 * Money from Atlas (plan phase 3, daemon mode): WAVE 0B STUB, the commsClient.ts pattern. The daemon registers these routes
 * when Phase 3 lands (today each answers 404). The Money screen reads the finance from the snapshot: there is no store slice.
 * Phase 3 (apps/web/src/api/moneyClient.ts) fills in the bodies; the function names are the contract.
 */

export async function loadMoneyStatus(): Promise<MoneyStatus> {
  const data = await apiCall('GET', DaemonRoutes.moneyStatus)
  const parsed = MoneyStatus.safeParse(data)
  if (!parsed.success) throw new ApiError(0, 'protocol', 'The daemon sent a Money status this app does not understand. Rebuild the web app.')
  return parsed.data
}

/** The one Money setting the page can change. Where Atlas lives (ATLAS_HOME) is set in the environment, never here. */
export async function saveMoneySettings(enabled: boolean): Promise<void> {
  await apiCall('PUT', DaemonRoutes.moneySettings, MoneySettingsPatch.parse({ enabled }))
}

export async function refreshMoney(): Promise<MoneyRefreshResponse> {
  const data = await apiCall('POST', DaemonRoutes.moneyRefresh, {}, 60_000)
  return MoneyRefreshResponse.safeParse(data).data ?? { accepted: false, reason: 'The daemon sent an answer this app does not understand.' }
}

/**
 * Starts Atlas for Mira again while Money is on (after Atlas.exe was closed, a hand back or a failed start). The daemon
 * never relaunches by itself after Atlas.exe held the lock; this is the only relaunch. A refusal says why.
 */
export async function startMoney(): Promise<MoneyRefreshResponse> {
  const data = await apiCall('POST', DaemonRoutes.moneyStart, {}, 60_000)
  return MoneyRefreshResponse.safeParse(data).data ?? { accepted: false, reason: 'The daemon sent an answer this app does not understand.' }
}

/** Stops Mira's Atlas so the owner can open Atlas.exe; Money stays on and keeps the last numbers, marked stale. */
export async function handBackToAtlas(): Promise<MoneyRefreshResponse> {
  const data = await apiCall('POST', DaemonRoutes.moneyHandBack, {})
  return MoneyRefreshResponse.safeParse(data).data ?? { accepted: false, reason: 'The daemon sent an answer this app does not understand.' }
}

/** Opens Atlas's own screens in a new tab (plain http on 127.0.0.1 only; noopener so the tab cannot reach this page). */
export async function openAtlas(): Promise<void> {
  const data = await apiCall('POST', DaemonRoutes.atlasOpen, {})
  const parsed = AtlasOpenResponse.safeParse(data)
  if (!parsed.success) throw new ApiError(0, 'protocol', 'The daemon sent an Atlas address this app does not expect.')
  window.open(parsed.data.url, '_blank', 'noopener,noreferrer')
}
