import type { FinanceSnapshot, MoneySettings } from '@ai-assistant/shared'
import type { DaemonFeature, FeatureDeps, SettingsFragment, SnapshotFragment } from '../features'
import { loopbackUrl } from '../net/loopback'
import type { WorldMarketsFeed } from '../world/service'
import type { MoneyConfig } from './config'

/**
 * Money from Atlas (plan phase 3): WAVE 0B NO-OP. Wired into every lifecycle point of the daemon through the feature list
 * (app.ts builds it with voice, brain and jobs; snapshot.ts reads it through the generic feature seams; main.ts gets its
 * finance for the ONE set of finance tool bindings), OFF by default, and today it does nothing: no route is registered (so
 * every MoneyRoutes path answers 404), no process is started, isLive is false, and the snapshot keeps the sample finance.
 *
 * The Phase 3 builder fills it in HERE and in the rest of apps/daemon/src/money/** only: the sidecar supervisor, the
 * GET-only Atlas client and mapper, the refresh service and history, the routes (MoneyRoutes: settings `always`, the others
 * `whenOn`), `finance()` (it becomes Snapshot.finance through snapshotFragment), `marketsFeed()` (World markets),
 * settings.money, the int-atlas Integrations row, isLive('money'), the situation line, and `onProcessExit` (a synchronous
 * tree-kill of the sidecar when the daemon process exits without a clean stop).
 *
 * Rules that hold already: finance tools are NOT offered here (tools() is absent: the tools-mock finance handlers read
 * snap.finance, so there is exactly one binding per tool name); Atlas is read-only; ATLAS_HOME is never settable by a route.
 */

/** A sidecar process starter (tests pass a fake). The Wave 0b stub never calls it; Phase 3 gives it its real signature. */
export type MoneySpawner = (...args: never[]) => unknown

export interface MoneyFeatureOptions {
  /** Force the switch (tests). Default: config.money.defaultOn. Container mode refuses it whatever this says. */
  enabled?: boolean
  /** Replace the process starter (tests: a fake that records what would be spawned). Unused by the Wave 0b stub. */
  spawner?: MoneySpawner
  /**
   * A fake Atlas server's address (test/helpers.ts starts one on 127.0.0.1, port 0). Held to the loopback rule
   * (net/loopback.ts): anything else throws when the feature is built. Unused by the Wave 0b stub.
   */
  atlasBaseUrl?: string
}

export interface MoneyFeature extends DaemonFeature {
  readonly id: 'money'
  /** The effective configuration (config.money with the options applied). */
  readonly config: MoneyConfig
  /** The loopback address of a fake Atlas (tests), when one was given. */
  readonly atlasBaseUrl: string | undefined
  /** The live (or stale) finance from Atlas; undefined while off or before the first good read. Stub: always undefined. */
  finance(): FinanceSnapshot | undefined
  /** The World markets from Atlas holdings (symbol, price, change only); undefined: World shows the samples. Stub: undefined. */
  marketsFeed(): WorldMarketsFeed | undefined
  /** Called synchronously from process.on('exit') while the daemon runs: kill the sidecar tree. Must not throw. Stub: nothing. */
  onProcessExit(): void
}

export function createMoneyFeature(deps: FeatureDeps, opts: MoneyFeatureOptions = {}): MoneyFeature {
  let atlasBaseUrl: string | undefined
  if (opts.atlasBaseUrl !== undefined) {
    const r = loopbackUrl(opts.atlasBaseUrl, { containerMode: false })
    if (!r.ok) throw new Error(`money: the atlasBaseUrl option must be a local address like http://127.0.0.1:PORT (${r.reason})`)
    atlasBaseUrl = r.url
  }
  const base = deps.config.money
  const config: MoneyConfig = {
    ...base,
    // Container mode refuses Money whatever the option or the environment says.
    defaultOn: base.containerRefused ? false : (opts.enabled ?? base.defaultOn),
  }
  const enabled = (): boolean => config.defaultOn && !config.containerRefused

  const settings = (): MoneySettings => {
    const lastError = config.containerRefused ? 'Money from Atlas cannot run in container mode.' : config.atlasHomeProblem
    // atlasHomeOk stays false until Phase 3 checks the install (backend\atlas\app.py, .venv\Scripts\python.exe).
    return { enabled: enabled(), state: 'off', atlasHomeOk: false, ...(lastError ? { lastError } : {}) }
  }

  const finance = (): FinanceSnapshot | undefined => undefined

  return {
    id: 'money',
    config,
    atlasBaseUrl,
    enabled,
    finance,
    marketsFeed: () => undefined,
    onProcessExit: () => undefined,
    // Only read while on (features.ts): no fragment until Atlas has given good numbers, so the sample finance stays.
    snapshotFragment: (): SnapshotFragment => {
      const f = finance()
      return f ? { finance: f } : {}
    },
    // Read whether on or off: Settings, Money shows the switch.
    settingsFragment: (): SettingsFragment => ({ money: settings() }),
    // The sample screens stay sample until Phase 3 makes Money live.
    isLive: () => false,
    start: () => undefined,
    stop: async () => undefined,
  }
}
