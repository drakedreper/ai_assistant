import { homedir } from 'node:os'
import type { Context } from 'hono'
import { AtlasOpenResponse, MoneyRoutes, MoneySettingsPatch, type FinanceSnapshot, type IntegrationStatus, type MoneyRefreshResponse, type MoneySettings, type MoneyStatus } from '@ai-assistant/shared'
import { resolveDataDir } from '../config'
import type { DaemonFeature, FeatureDeps, SettingsFragment, SnapshotFragment } from '../features'
import { loopbackUrl } from '../net/loopback'
import { dataDirServiceSuffix } from '../secrets/store'
import type { TreeKiller } from '../terminal/kill'
import { createTreeKiller } from '../terminal/kill'
import type { WorldMarketsFeed } from '../world/service'
import { AtlasError, type FetchFn } from './atlasClient'
import { checkAtlasBuildMatches, checkAtlasInstall, chooseAtlasData, nodeInstallFs, type InstallFs, type MoneyConfig } from './config'
import { cleanupOrphans, readPidRecord, type OrphanDeps } from './orphans'
import { createMoneyService, type MoneyService } from './service'
import { createAttachedAtlas, createSidecar, type MoneySpawner, type Sidecar } from './sidecar'

export type { MoneySpawner } from './sidecar'

/**
 * Money from Atlas (plan phase 3, ADR 0013). OFF by default (MIRA_ATLAS, then the Settings switch), refused in container
 * mode. While on, the daemon runs Atlas's backend as a sidecar (sidecar.ts), reads it with GET requests only
 * (atlasClient.ts), maps it to FinanceSnapshot (mapper.ts) every 5 minutes (service.ts) and keeps a daily history for World
 * markets (history.ts).
 *
 * Routes (MoneyRoutes, all cookie-guarded like every /api route; writes need the daemon's own Origin through the guards):
 *   PUT  settings   `always`: { enabled } only. ATLAS_HOME and ATLAS_DATA_DIR can never be set over HTTP.
 *   GET  status     `whenOn`
 *   POST refresh    `whenOn`: read Atlas now (refused unless the sidecar runs)
 *   POST start      `whenOn`: start the sidecar (the owner closed Atlas.exe)
 *   POST hand-back  `whenOn`: stop the sidecar, keep the last numbers marked stale
 *   POST atlas-open `whenOn`: a one-time "Open Atlas" address, only for the daemon's own page (not the dev server)
 *
 * The sidecar starts at daemon start when Money is on, and when the user switches Money on or presses Start; never by
 * polling, and never again on its own after Atlas.exe was found holding Atlas's lock.
 *
 * Finance tools are NOT offered here (tools() is absent: the tools-mock finance handlers read finance(), so there is exactly
 * one binding per tool name). Atlas is read-only.
 */

/** kv key of the user's Settings switch ({ enabled } only). */
export const MONEY_SETTINGS_KV = 'money.settings'

export interface MoneyFeatureOptions {
  /** Force the default switch (tests). Default: config.money.defaultOn. The user's Settings switch wins; container mode refuses it. */
  enabled?: boolean
  /** Replace the process starter (tests: a fake that records what would be spawned). */
  spawner?: MoneySpawner
  /**
   * A fake Atlas server's address (test/helpers.ts starts one on 127.0.0.1, port 0). Held to the loopback rule
   * (net/loopback.ts): anything else throws when the feature is built. The sidecar then "listens" on its port.
   */
  atlasBaseUrl?: string
  // ---- test seams (never reachable from a route) ----
  /** Replace config.money.atlasHome / atlasDataDir (tests: a fake Atlas folder and a throwaway data folder). */
  atlasHome?: string
  atlasDataDir?: string
  /** Is this daemon the default install (its DATA_DIR the default one)? Default: computed. */
  daemonIsDefault?: boolean
  platform?: NodeJS.Platform
  /** The environment the sidecar's allow-list reads. Default process.env. */
  env?: NodeJS.ProcessEnv
  killer?: TreeKiller
  fetch?: FetchFn
  installFs?: InstallFs
  orphans?: Pick<OrphanDeps, 'isAlive' | 'commandLine'>
  sleep?: (ms: number) => Promise<void>
  timings?: { readyTimeoutMs?: number; pollMs?: number; stopGraceMs?: number; backoffMs?: readonly number[]; refreshEveryMs?: number }
}

export interface MoneyFeature extends DaemonFeature {
  readonly id: 'money'
  /** The effective configuration (config.money with the options applied). */
  readonly config: MoneyConfig
  /** The loopback address of a fake Atlas (tests), when one was given. */
  readonly atlasBaseUrl: string | undefined
  /** The live (or stale) finance from Atlas; undefined while off or before the first good read. */
  finance(): FinanceSnapshot | undefined
  /** The World markets from Atlas holdings (symbol, price, change only); undefined: World shows the samples. */
  marketsFeed(): WorldMarketsFeed | undefined
  /** Called synchronously from process.on('exit') while the daemon runs: kill the sidecar tree. Must not throw. */
  onProcessExit(): void
  /** The status the routes return. */
  status(): MoneyStatus
  /** Exact secrets held now (Atlas launch token, session cookie), for the daemon logger's literals. */
  secretLiterals(): string[]
  /** Resolves when the current sidecar start attempt has settled (tests). */
  settled(): Promise<void>
}

function isDefaultDaemon(dataDir: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): boolean {
  try {
    const def = resolveDataDir({ ...env, DATA_DIR: '' }, platform, homedir())
    return dataDirServiceSuffix({ dataDir, defaultDataDir: def, platform }) === undefined
  } catch {
    return false
  }
}

export function createMoneyFeature(deps: FeatureDeps, opts: MoneyFeatureOptions = {}): MoneyFeature {
  let atlasBaseUrl: string | undefined
  let fakePort: number | undefined
  if (opts.atlasBaseUrl !== undefined) {
    const r = loopbackUrl(opts.atlasBaseUrl, { containerMode: false })
    if (!r.ok) throw new Error(`money: the atlasBaseUrl option must be a local address like http://127.0.0.1:PORT (${r.reason})`)
    atlasBaseUrl = r.url
    const m = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)/.exec(r.url)
    fakePort = m ? Number(m[1]) : undefined
  }
  const platform = opts.platform ?? process.platform
  const env = opts.env ?? process.env
  const base = deps.config.money
  const config: MoneyConfig = {
    ...base,
    ...(opts.atlasHome !== undefined ? { atlasHome: opts.atlasHome, atlasHomeProblem: undefined } : {}),
    ...(opts.atlasDataDir !== undefined ? { atlasDataDir: opts.atlasDataDir, atlasDataDirProblem: undefined } : {}),
    // Container mode refuses Money whatever the option or the environment says.
    defaultOn: base.containerRefused ? false : (opts.enabled ?? base.defaultOn),
  }
  const daemonIsDefault = opts.daemonIsDefault ?? isDefaultDaemon(deps.config.dataDir, platform, env)
  const installFs = opts.installFs ?? nodeInstallFs
  const killer = opts.killer ?? createTreeKiller({ platform, systemRoot: env.SystemRoot ?? env.SYSTEMROOT })

  const userSwitch = (): boolean | undefined => {
    try {
      const v = deps.store.kvGet<{ enabled?: unknown }>(MONEY_SETTINGS_KV)
      return typeof v?.enabled === 'boolean' ? v.enabled : undefined
    } catch {
      return undefined
    }
  }
  const enabled = (): boolean => !config.containerRefused && (userSwitch() ?? config.defaultOn)

  const install = () => checkAtlasInstall(config, platform, installFs)

  let service: MoneyService | undefined
  const changed = (): void => {
    deps.publishSettings()
    deps.announceReset()
  }

  // Attached mode (tests only): a fake Atlas address and no process starter means no process at all.
  const attached = atlasBaseUrl !== undefined && opts.spawner === undefined
  const sidecar: Sidecar = attached
    ? createAttachedAtlas({ baseUrl: `http://127.0.0.1:${fakePort ?? 0}`, log: deps.log, ...(opts.fetch ? { fetch: opts.fetch } : {}), onChange: () => changed(), onReady: () => void service?.refresh() })
    : createSidecar({
    log: deps.log,
    platform,
    dataDir: deps.config.dataDir,
    env,
    // A test's own spawner never gets the real tree killer (its pids are fake); see sidecar.ts.
    ...(opts.killer ? { killer: opts.killer } : opts.spawner ? {} : { killer }),
    ...(opts.spawner ? { spawner: opts.spawner } : {}),
    ...(fakePort !== undefined ? { pickPort: async () => fakePort as number } : {}),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.sleep ? { sleep: opts.sleep } : {}),
    ...(opts.timings?.readyTimeoutMs !== undefined ? { readyTimeoutMs: opts.timings.readyTimeoutMs } : {}),
    ...(opts.timings?.pollMs !== undefined ? { pollMs: opts.timings.pollMs } : {}),
    ...(opts.timings?.stopGraceMs !== undefined ? { stopGraceMs: opts.timings.stopGraceMs } : {}),
    ...(opts.timings?.backoffMs !== undefined ? { backoffMs: opts.timings.backoffMs } : {}),
    plan: () => {
      if (config.containerRefused) return { ok: false, reason: 'Money from Atlas cannot run in container mode.' }
      const inst = install()
      if (!inst.ok) return inst
      const data = chooseAtlasData(config, { platform, daemonIsDefault, daemonDataDir: deps.config.dataDir })
      if (!data.ok) return data
      const build = checkAtlasBuildMatches(config.atlasHome as string, platform, installFs)
      if (!build.ok) return build
      return { ok: true, plan: { python: inst.python, backendDir: inst.backendDir, frontendDir: inst.frontendDir, dataDir: data.dataDir, inboxDir: data.inboxDir, real: data.real } }
    },
    onChange: changed,
    onReady: () => void service?.refresh(),
  })

  service = createMoneyService({
    store: deps.store,
    log: deps.log,
    now: deps.now,
    client: () => sidecar.client(),
    atlasState: () => sidecar.status().state,
    reauth: () => {
      if (!enabled()) return
      deps.log.info('money: the Atlas session ended; restarting the sidecar for a new one')
      void sidecar.restart()
    },
    onChange: changed,
    ...(opts.timings?.refreshEveryMs !== undefined ? { intervalMs: opts.timings.refreshEveryMs } : {}),
  })
  const svc = service

  let attempt: Promise<void> = Promise.resolve()
  const startSidecar = (): Promise<void> => {
    attempt = sidecar.start()
    return attempt
  }

  const lastError = (): string | undefined => {
    if (config.containerRefused) return 'Money from Atlas cannot run in container mode.'
    const s = sidecar.status()
    if (s.lastError) return s.lastError
    if (!enabled()) return config.atlasHomeProblem
    if (attached) return undefined
    const inst = install()
    if (!inst.ok) return inst.reason
    return s.versionWarning
  }

  const settings = (): MoneySettings => {
    const err = lastError()
    return { enabled: enabled(), state: sidecar.status().state, atlasHomeOk: config.atlasHome !== undefined && install().ok, ...(err ? { lastError: err.slice(0, 300) } : {}) }
  }

  const status = (): MoneyStatus => {
    const f = svc.finance()
    return { ...settings(), ...(f?.source ? { source: f.source } : {}), ...(f?.source?.updatedAt ? { updatedAt: f.source.updatedAt } : {}) }
  }

  const finance = (): FinanceSnapshot | undefined => (enabled() ? svc.finance() : undefined)

  const answer = (c: Context, r: MoneyRefreshResponse, status: 200 | 409 = 200): Response => c.json(r, status)

  const feature: MoneyFeature = {
    id: 'money',
    config,
    atlasBaseUrl,
    enabled,
    finance,
    status,
    settled: () => attempt,
    secretLiterals: () => sidecar.secretLiterals(),
    marketsFeed: () => (enabled() ? svc.quotes() : undefined),
    onProcessExit: () => {
      try {
        sidecar.killSync()
      } catch {
        /* exiting anyway */
      }
    },
    registerRoutes({ always, whenOn }) {
      always.put(MoneyRoutes.moneySettings, async (c) => {
        let raw: unknown
        try {
          raw = await c.req.json()
        } catch {
          return c.json({ error: 'invalid_json', message: 'The request body is not valid JSON.' }, 400)
        }
        const parsed = MoneySettingsPatch.safeParse(raw)
        if (!parsed.success) return c.json({ error: 'invalid_request', message: 'Only { "enabled": true | false } can be set here.' }, 400)
        if (parsed.data.enabled && config.containerRefused) return c.json({ error: 'refused', message: 'Money from Atlas cannot run in container mode.' }, 409)
        const was = enabled()
        deps.store.kvSet(MONEY_SETTINGS_KV, { enabled: parsed.data.enabled }, deps.now().toISOString())
        if (parsed.data.enabled && !was) {
          svc.start()
          void startSidecar()
        } else if (!parsed.data.enabled && was) {
          svc.stop()
          svc.markStale('Money is off.')
          await sidecar.stop()
        }
        changed()
        return c.json(status())
      })
      whenOn.get(MoneyRoutes.moneyStatus, (c) => c.json(status()))
      whenOn.post(MoneyRoutes.moneyRefresh, async (c) => {
        if (sidecar.status().state !== 'running') return answer(c, { accepted: false, reason: 'Atlas is not running.' }, 409)
        const ok = await svc.refresh()
        return answer(c, ok ? { accepted: true } : { accepted: false, reason: (svc.finance()?.source?.error ?? 'The refresh failed.').slice(0, 200) })
      })
      whenOn.post(MoneyRoutes.moneyStart, async (c) => {
        const s = sidecar.status().state
        if (s === 'running' || s === 'starting') return answer(c, { accepted: true })
        svc.start()
        await startSidecar()
        const now = sidecar.status()
        if (now.state === 'running') return answer(c, { accepted: true })
        return answer(c, { accepted: false, reason: (now.lastError ?? 'Atlas did not start.').slice(0, 200) }, 409)
      })
      whenOn.post(MoneyRoutes.moneyHandBack, async (c) => {
        svc.stop()
        await sidecar.stop()
        svc.markStale('Handed back to Atlas.exe; these are the last numbers read.')
        changed()
        return answer(c, { accepted: true })
      })
      whenOn.post(MoneyRoutes.atlasOpen, async (c) => {
        // Only the daemon's own page gets a sign-in address (not the Vite dev server, not another origin).
        if (!deps.security.isOwnOrigin(c.req.header('origin'))) return c.json({ error: 'forbidden', message: 'Open Atlas from the app itself.' }, 403)
        const client = sidecar.client()
        if (!client) return c.json({ error: 'not_running', message: 'Atlas is not running.' }, 409)
        try {
          const url = await client.mintSignInUrl()
          return c.json(AtlasOpenResponse.parse({ url }))
        } catch (err) {
          if (err instanceof AtlasError && err.kind === 'auth' && enabled()) void sidecar.restart()
          return c.json({ error: 'atlas_error', message: 'Atlas would not make a sign-in link. Try again in a moment.' }, 503)
        }
      })
    },
    // Only read while on (features.ts): no fragment until Atlas has given good numbers, so the sample finance stays.
    snapshotFragment: (): SnapshotFragment => {
      const f = finance()
      return f ? { finance: f } : {}
    },
    // Read whether on or off: Settings, Money shows the switch.
    settingsFragment: (): SettingsFragment => ({ money: settings() }),
    integrations: (list: IntegrationStatus[]): IntegrationStatus[] =>
      list.map((i) => {
        if (i.id !== 'int-atlas') return i
        const f = svc.finance()
        const s = sidecar.status()
        if (f?.source?.state === 'live') return { ...i, state: 'connected', detail: `Live from Atlas (${f.baseCurrency ?? 'NOK'})` }
        if (f) return { ...i, state: 'connected', detail: `Stale: ${(f.source?.error ?? 'the last refresh failed').slice(0, 160)}` }
        const why = s.state === 'starting' ? 'Atlas is starting' : s.state === 'atlas_open' ? 'Atlas.exe is open: close it, then press Start' : (lastError() ?? 'Atlas is not running')
        return { ...i, state: 'mock', detail: `Sample data. ${why.slice(0, 160)}` }
      }),
    isLive: (section) => section === 'money' && finance() !== undefined,
    situation: () => {
      const s = sidecar.status().state
      const f = svc.finance()
      if (f?.source?.state === 'live') return `Money is live from Atlas (${f.baseCurrency ?? 'NOK'}, read-only, end-of-day positions).`
      if (f) return 'Money shows the last numbers read from Atlas (stale).'
      if (s === 'atlas_open') return 'Money is paused: Atlas.exe is open.'
      return undefined
    },
    async start() {
      // A sidecar left by a daemon that crashed: end it first (only when a record exists, and only a real atlas_sidecar.py).
      if (readPidRecord(deps.config.dataDir, platform)) {
        const killed = await cleanupOrphans({ dataDir: deps.config.dataDir, platform, killTree: (pid) => killer.forceKill(pid), ...(opts.orphans ?? {}) }).catch(() => [])
        if (killed.length) deps.log.warn('money: ended an Atlas sidecar left by an earlier run', { count: killed.length })
      }
      if (!enabled()) return
      svc.start()
      if (attached) {
        // Attached mode (tests): no process to wait for, so settle the sign-in and the first read here.
        await startSidecar()
        await svc.refresh()
        return
      }
      // Not awaited: Atlas can take up to 30 s on its first start; the daemon is up meanwhile.
      void startSidecar()
    },
    async stop() {
      svc.stop()
      await sidecar.stop()
    },
  }
  return feature
}
