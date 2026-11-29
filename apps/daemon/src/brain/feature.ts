import type { DaemonFeature, FeatureDeps } from '../features'
import { FixtureBrainPort, type BrainPort } from '../ports/brain'
import type { BrainConfig } from './config'

/**
 * The live vault (plan phase 5): WAVE 0 NO-OP. Wired into every lifecycle point of the daemon, OFF by default, and today
 * it only holds the BrainPort over the sample notes (FixtureBrainPort). The phase 5 builder fills it in HERE: the vault
 * port, its routes (BrainRoutes), the notes, proposals, memory and brain Snapshot fragments, settings.brain and
 * settings.vault, isLive('brain'), the brain_* tools (they replace the sample ones of the same name while the vault is on),
 * and start/stop of the watcher and the index.
 */

export interface BrainFeatureOptions {
  /** Force the switch (tests). Default: config.brain.defaultOn. */
  enabled?: boolean
  /** A vault folder (test/helpers.ts makes a temporary one). Overrides config.brain.vaultDir. */
  vaultDir?: string
  /** Replace the brain port. Default: the sample notes. */
  port?: BrainPort
}

export interface BrainFeature extends DaemonFeature {
  readonly id: 'brain'
  readonly config: BrainConfig
  /** The notes as the rest of the daemon sees them. */
  readonly port: BrainPort
}

export function createBrainFeature(deps: FeatureDeps, opts: BrainFeatureOptions = {}): BrainFeature {
  const config: BrainConfig = {
    ...deps.config.brain,
    ...(opts.enabled !== undefined ? { defaultOn: opts.enabled } : {}),
    ...(opts.vaultDir ? { vaultDir: opts.vaultDir } : {}),
  }
  const port = opts.port ?? new FixtureBrainPort(deps.now)
  return {
    id: 'brain',
    config,
    port,
    enabled: () => config.defaultOn,
    start: () => undefined,
    stop: async () => undefined,
  }
}
