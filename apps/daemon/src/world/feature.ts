import type { Hono } from 'hono'
import { DaemonRoutes, WorldSettingsPatch, type AuditEntry } from '@ai-assistant/shared'
import { HttpError } from '../context'
import type { Logger } from '../log'
import { parseBody } from '../routes'
import type { Store } from '../store'
import { FetchError, type FetchLike } from './fetch'
import { WorldInputError, WorldService, type WorldMarketsSource } from './service'

export interface WorldFeatureDeps {
  store: Store
  log: Logger
  now: () => Date
  newId: (prefix: string) => string
  /** Push a fresh snapshot to every dashboard (a refresh changes World, Today and Settings at once). */
  announceReset: () => void
  /** Outbound fetch. Defaults to the global fetch; tests inject a fake so no test touches the network. */
  fetch?: FetchLike
  intervalMs?: number
  /** Phase 3 seam: World markets from the money feature (its Atlas holdings). Absent or undefined: the sample quotes. */
  marketsSource?: WorldMarketsSource
}

export interface WorldFeature {
  readonly service: WorldService
  registerRoutes(app: Hono): void
  start(): void
  stop(): Promise<void>
}

/**
 * The live World screen: weather and news. REST routes run after the global request gate (Host, Origin on mutations,
 * the JSON content-type rule and the session cookie), like every other /api route.
 */
export function createWorldFeature(deps: WorldFeatureDeps): WorldFeature {
  const fetchFn: FetchLike = deps.fetch ?? ((url, init) => fetch(url, init))
  const service = new WorldService({
    store: deps.store,
    log: deps.log,
    now: deps.now,
    fetch: fetchFn,
    onChange: deps.announceReset,
    ...(deps.marketsSource ? { marketsSource: deps.marketsSource } : {}),
    ...(deps.intervalMs !== undefined ? { intervalMs: deps.intervalMs } : {}),
  })

  const audit = (action: string, detail?: string): void => {
    const entry: AuditEntry = { id: deps.newId('au'), at: deps.now().toISOString(), actor: 'you', action: action.slice(0, 160), target: 'World', outcome: 'auto', ...(detail ? { detail: detail.slice(0, 200) } : {}) }
    deps.store.insertAudit(entry)
  }

  return {
    service,

    registerRoutes(app) {
      app.on(['PUT', 'POST'], DaemonRoutes.worldSettings, async (c) => {
        const patch = await parseBody(c, WorldSettingsPatch)
        let result: ReturnType<WorldService['update']>
        try {
          result = service.update(patch)
        } catch (err) {
          if (err instanceof WorldInputError) throw new HttpError(400, 'invalid_request', err.message)
          throw err
        }
        for (const change of result.changes) audit(change)
        deps.announceReset()
        // Fetch for the new settings in the background; the dashboards get another snapshot when it lands.
        void service.refresh()
        return c.json({ ok: true, settings: result.settings })
      })

      app.get(DaemonRoutes.worldPlaces, async (c) => {
        const q = (c.req.query('q') ?? '').trim()
        if (q.length < 2 || q.length > 100) throw new HttpError(400, 'invalid_request', 'Type between 2 and 100 characters.')
        try {
          return c.json({ places: await service.places(q) })
        } catch (err) {
          throw new HttpError(502, 'upstream_error', err instanceof FetchError ? `The place search failed: ${err.message}` : 'The place search failed.')
        }
      })

      app.post(DaemonRoutes.worldRefresh, async (c) => {
        if (!service.active()) throw new HttpError(409, 'world_off', 'Nothing to refresh: pick a city or turn news on first.')
        await service.refresh()
        return c.json({ ok: true })
      })
    },

    start: () => service.start(),
    stop: () => service.stop(),
  }
}
