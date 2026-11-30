import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createBudgetGuard, createFakeBackend, createMockToolBindings, createSdkBackend, createSecretaryLane, createSwitchableBackend } from '@ai-assistant/agent-core'
import { createDaemon, type Daemon } from './app'
import { claudeBackendChooser } from './backendChoice'
import { formatBanner } from './banner'
import { ConfigError, describeConfig, loadConfig } from './config'
import { composeLaneTools, secretaryLaneOptions } from './features'
import { createLogger } from './log'
import { looksLikeContainer } from './net/peer'
import { ensurePrivateDir } from './security'
import { openBrowser } from './openBrowser'

async function main(): Promise<void> {
  // When the console that started the daemon goes away (SIGHUP) its streams start failing with EIO or EPIPE: that must not
  // turn the graceful shutdown that follows into a crash.
  process.stdout.on('error', () => undefined)
  process.stderr.on('error', () => undefined)
  let config
  try {
    config = loadConfig()
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`Configuration error: ${err.message}\n`)
      process.exit(2)
    }
    throw err
  }
  // The data folder is private (POSIX: 0700); the database and secrets files inside it are 0600.
  ensurePrivateDir(config.dataDir)
  // Only the first line is logged before the daemon exists; once it does, ITS logger is used (it masks every secret the
  // daemon holds: the hook and stage tokens, the sign-in code, session tokens, the API key), not this API-key-only one.
  createLogger({ level: config.logLevel, format: config.logFormat, literals: () => (config.apiKey ? [config.apiKey] : []) }).info('starting', describeConfig(config))

  const backends = { fake: createFakeBackend(), sdk: createSdkBackend() }
  // The ONE Claude backend of this process: the stand-in or real Claude, chosen when each session opens (Settings can switch).
  // The Secretary lane opens on it, and createDaemon hands the same object to the features (FeatureDeps.backend), so the
  // phase 6 Reader opens its tool-less sessions here too instead of building a second backend. The choice reads the lane
  // daemon's Claude settings directly (the same source the lane context reads), else config.backend, so it is right even
  // before the lane factory has run. `daemonRef` is set right after createDaemon; a session only opens after that.
  let daemonRef: Daemon | undefined
  const backend = createSwitchableBackend(backends, claudeBackendChooser(() => (daemonRef ? { backend: daemonRef.ctx.snapshots.backend() } : undefined), config.backend))
  // The finance tools read the money feature's live Atlas finance while Money is on (phase 3), else the samples: ONE binding
  // per tool name.
  const tools = createMockToolBindings({
    // worklog_status and world_today read the live dashboard (sessions, weather, markets), not the samples.
    live: () => daemonRef?.ctx.snapshots.build(),
    finance: () => {
      const money = daemonRef?.features.money
      return money?.enabled() ? money.finance() : undefined
    },
  })
  const { budgets } = config
  const budget = createBudgetGuard({
    lanes: [
      { lane: 'secretary', dailyBudgetUsd: budgets.secretaryDailyUsd },
      { lane: 'reader', dailyBudgetUsd: budgets.readerDailyUsd },
      { lane: 'voice', dailyBudgetUsd: budgets.voiceDailyUsd },
    ],
    globalDailyCapUsd: budgets.globalDailyUsd,
  })

  const daemon = createDaemon({
    config,
    budget,
    backend,
    // The stage tools (outfit, scene, gesture, camera, memory, state) join the lane's tools; the lane filters by lane and tier.
    // Her persistent character memory goes into the persona prompt too, for the cloud audience only (never private or sensitive items).
    // The backend is chosen when each conversation opens (Settings can switch between the stand-in and real Claude).
    // With a real mail account connected, the sample mail, calendar and contacts tools say they are not wired yet.
    // The features (voice, brain, jobs; src/features.ts) add their tools to the same ONE list: a feature tool takes the place
    // of the sample tool of the same name while its feature is on. With every feature off the list is exactly the old one.
    lane: (ctx, { stageTools, memoryDigest, accountsLive, featureTools, situation, backend: shared }) => {
      return createSecretaryLane(
        { ...ctx, backend: shared ?? backend, tools: composeLaneTools(tools, { stageTools, accountsLive, featureTools }) },
        // Her memory digest in the stable prompt; the features' situation per turn in the dynamic block (LaneOptions.situation).
        secretaryLaneOptions(memoryDigest, situation, config.conversation),
      )
    },
  })
  daemonRef = daemon

  const log = daemon.ctx.log
  const info = await daemon.start()
  for (const line of formatBanner({
    version: config.version,
    port: info.port,
    exchangeUrl: info.exchangeUrl,
    exchangeTtlMinutes: Math.round(config.exchangeCodeTtlMs / 60_000),
    dataDir: config.dataDir,
    backend: daemon.claude.backend(),
    authMode: daemon.ctx.snapshots.claudeMode(),
    apiKeyPresent: daemon.claude.apiKeyInfo().set,
    demo: config.demo,
    webBuilt: Boolean(config.webDist),
    containerMode: config.containerMode,
    containerDetected: looksLikeContainer(existsSync),
  })) {
    process.stdout.write(`${line}\n`)
  }

  // The stage socket: where it is and where the token lives. The token itself is NEVER printed.
  process.stdout.write(
    `${[
      daemon.stage.hub.enabled()
        ? `  Stage       ws://127.0.0.1:${info.port}/ws/stage  (for an engine or the simulator)`
        : '  Stage       off (Settings, Stage)',
      config.containerMode
        ? '              the stage token is in the data volume ("stageToken" in secrets.json); to print it, run: docker compose exec daemon node --import tsx src/stage/cli.ts token'
        : `              the stage token is in ${join(config.dataDir, 'secrets.json')} ("stageToken"), or run: pnpm --filter @ai-assistant/daemon exec tsx src/stage/cli.ts token`,
      '',
    ].join('\n')}\n`,
  )

  // start.cmd and scripts/start.sh set OPEN_BROWSER=1: open the sign-in link in the default browser (best effort, the link is printed anyway).
  if (process.env.OPEN_BROWSER === '1') openBrowser(info.exchangeUrl)

  let shuttingDown = false
  const shutdown = (signal: string): void => {
    if (shuttingDown) {
      process.stderr.write('Forced exit.\n')
      process.exit(1)
    }
    shuttingDown = true
    log.info('shutting down', { signal })
    const watchdog = setTimeout(() => {
      process.stderr.write('Shutdown took too long, forcing exit.\n')
      process.exit(1)
    }, 10_000)
    watchdog.unref()
    daemon.stop().then(
      () => process.exit(0),
      (err: unknown) => {
        process.stderr.write(`Shutdown error: ${err instanceof Error ? err.message : 'unknown'}\n`)
        process.exit(1)
      },
    )
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  // SIGHUP is what a closed terminal window sends on POSIX, and what Node reports for a closed console on Windows: the same
  // graceful stop (it used to end the process on the spot, with the terminals' trees untouched by the daemon).
  process.on('SIGHUP', () => shutdown('SIGHUP'))
  if (process.platform === 'win32') process.on('SIGBREAK', () => shutdown('SIGBREAK'))
  process.on('unhandledRejection', (reason) => log.error('unhandled rejection', { error: reason instanceof Error ? reason.message : String(reason) }))
}

main().catch((err: unknown) => {
  process.stderr.write(`The daemon could not start: ${err instanceof Error ? err.message : 'unknown error'}\n`)
  process.exit(1)
})
