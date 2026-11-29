import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { ConfigError, loadConfig } from '../config'
import { readSecretsFile, writeSecretsFile } from '../security'

/**
 * `tsx src/cli/resetPassword.ts`: the way back in after a forgotten app password. It removes the password and every
 * registered passkey from DATA_DIR/secrets.json and signs every browser out (the hook and stage tokens are not touched).
 * Restart the daemon afterwards: it prints a one-time sign-in link; open it and set a new password in Settings.
 *
 * Running it needs access to this user's files on this PC, which is the same trust the daemon already gives the console.
 * It never prints a hash or a token.
 */

export interface ResetIo {
  out(text: string): void
  err(text: string): void
  platform: NodeJS.Platform
  homedir: string
}

const HELP = `Usage: pnpm --filter @ai-assistant/daemon exec tsx src/cli/resetPassword.ts [--yes]

Removes the app password and all passkeys, and signs every browser out. Restart the daemon afterwards and open the
sign-in link it prints, then set a new password in Settings.

Options
  --yes    Do it (without it, the command only says what it would change).
  --help   This text.
`

export function runResetPasswordCli(argv: string[], env: NodeJS.ProcessEnv, io: ResetIo): number {
  let values: { yes?: boolean; help?: boolean }
  try {
    values = parseArgs({ args: argv, options: { yes: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } }).values
  } catch (err) {
    io.err(`${err instanceof Error ? err.message : 'bad arguments'}\n\n${HELP}`)
    return 2
  }
  if (values.help) {
    io.out(HELP)
    return 0
  }
  let dataDir: string
  try {
    dataDir = loadConfig(env, { platform: io.platform, homedir: io.homedir, exists: () => false, moduleDir: '/nowhere' }).dataDir
  } catch (err) {
    io.err(`Configuration error: ${err instanceof ConfigError ? err.message : 'unknown'}\n`)
    return 2
  }
  const secrets = readSecretsFile(dataDir)
  if (!secrets) {
    io.err(`No usable secrets file in ${dataDir}. Nothing to reset.\n`)
    return 1
  }
  const summary = `password ${secrets.passwordHash ? 'set' : 'not set'}, ${secrets.passkeys?.length ?? 0} passkey(s), ${secrets.sessions.length} browser session(s)`
  if (!values.yes) {
    io.out(`Would remove: ${summary}.\nRun again with --yes to do it.\n`)
    return 0
  }
  const { passwordHash: _p, passkeys: _k, ...rest } = secrets
  void _p
  void _k
  writeSecretsFile(dataDir, { ...rest, sessions: [] })
  io.out(`Removed: ${summary}.\nRestart the daemon and open the sign-in link it prints, then set a new password in Settings.\n`)
  return 0
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = runResetPasswordCli(process.argv.slice(2), process.env, {
    out: (t) => process.stdout.write(t),
    err: (t) => process.stderr.write(t),
    platform: process.platform,
    homedir: homedir(),
  })
}
