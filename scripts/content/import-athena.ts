/**
 * Copy Athena's outfit VRMs (uniform, bathrobe, loosejacket) into the content folder. Never the base model.
 *
 *   pnpm --filter @ai-assistant/daemon exec tsx ../../scripts/content/import-athena.ts [--src <dir>] [--dest <dir>] [--dry-run]
 *
 * --src   the folder with Athena.*.vrm (default: the NeuMoon Vroid folder, read only; ATHENA_SRC overrides)
 * --dest  the content folder (default: MIRA_CONTENT_DIR, else %USERPROFILE%\Mira\content)
 * Exit code 1 when any outfit was refused (no usable licence) or missing.
 */
import { homedir } from 'node:os'
import { importAthena } from '../../apps/daemon/src/content/athenaImport'
import { resolveContentDir } from '../../apps/daemon/src/content/service'

const DEFAULT_SRC = 'D:/Unityprojects/NeuMoon Beta01/Project Assets/Vroid models/spacewifu'

export function parseArgs(argv: string[], env: Record<string, string | undefined>): { src: string; dest: string; dryRun: boolean } {
  let src = env.ATHENA_SRC?.trim() || DEFAULT_SRC
  let dest = resolveContentDir(env, homedir())
  let dryRun = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry-run') dryRun = true
    else if (a === '--src' || a === '--dest') {
      const v = argv[++i]
      if (!v) throw new Error(`${a} needs a folder`)
      if (a === '--src') src = v
      else dest = v
    } else throw new Error(`unknown argument ${String(a)}`)
  }
  return { src, dest, dryRun }
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2), process.env)
  const results = await importAthena(args)
  for (const r of results) console.log(`${r.outfit.padEnd(12)} ${r.status}${r.reason ? ` (${r.reason})` : ''}${r.bytes !== undefined ? ` ${r.bytes} bytes` : ''}`)
  return results.some((r) => r.status === 'refused' || r.status === 'missing') ? 1 : 0
}

if (process.argv[1] && /import-athena\.ts$/.test(process.argv[1].split('\\').join('/'))) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(e instanceof Error ? e.message : String(e))
      process.exit(1)
    },
  )
}
