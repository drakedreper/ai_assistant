import { z } from 'zod'
import { IsoDateTime } from '../schemas/common'
import { FinanceSource, MoneyState } from '../schemas/money'

/**
 * Money from Atlas (plan phase 3). Reserved in Wave 0b: the money feature registers them when Phase 3 lands (the Wave 0b
 * feature is a no-op and registers none, so each answers 404 today). Every route needs the session cookie (none is an open
 * route) and every write needs the daemon's own Origin. Money is OFF by default.
 *
 * Atlas is READ-ONLY from Mira: nothing here writes to Atlas, moves money or changes where Atlas lives. ATLAS_HOME comes
 * from the environment only; no route can set it (MoneySettingsPatch is strict and has `enabled` alone).
 */
export const MoneyRoutes = {
  /** GET MoneyStatus. */
  moneyStatus: '/api/money/status',
  /** PUT a MoneySettingsPatch ({ enabled } only). */
  moneySettings: '/api/money/settings',
  /** POST: read Atlas again now (MoneyRefreshResponse). Refused while Money is off or the sidecar is not running. */
  moneyRefresh: '/api/money/refresh',
  /** POST: the address that opens Atlas's own screens in a new tab (AtlasOpenResponse). Only the daemon's page gets it. */
  atlasOpen: '/api/money/atlas-open',
  /**
   * Phase 3 (additive). POST: start the Atlas sidecar now (MoneyRefreshResponse), e.g. after closing Atlas.exe. It never
   * starts while Atlas.exe holds Atlas's lock (state atlas_open); it never retries on its own in that state.
   */
  moneyStart: '/api/money/start',
  /** Phase 3 (additive). POST: hand Atlas back to Atlas.exe: stop the sidecar and keep the last numbers, marked stale. */
  moneyHandBack: '/api/money/hand-back',
} as const

export const MoneyStatus = z.object({
  enabled: z.boolean(),
  state: MoneyState,
  atlasHomeOk: z.boolean(),
  source: FinanceSource.optional(),
  lastError: z.string().max(300).optional(),
  updatedAt: IsoDateTime.optional(),
})
export type MoneyStatus = z.infer<typeof MoneyStatus>

/** The ONE thing the Money settings route accepts. Anything else (an ATLAS_HOME, a port, a data folder) is refused. */
export const MoneySettingsPatch = z.object({ enabled: z.boolean() }).strict()
export type MoneySettingsPatch = z.infer<typeof MoneySettingsPatch>

export const MoneyRefreshResponse = z.object({ accepted: z.boolean(), reason: z.string().max(200).optional() })
export type MoneyRefreshResponse = z.infer<typeof MoneyRefreshResponse>

/** Atlas's own sign-in address on loopback (plain http to 127.0.0.1 with an explicit port, nothing else). */
export const AtlasOpenResponse = z.object({
  url: z
    .string()
    .max(2000)
    .refine((u) => /^http:\/\/127\.0\.0\.1:\d{2,5}\//.test(u), { message: 'Atlas lives on http://127.0.0.1:<port>/ only' }),
})
export type AtlasOpenResponse = z.infer<typeof AtlasOpenResponse>
