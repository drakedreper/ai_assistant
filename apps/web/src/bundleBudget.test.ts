import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const script = fileURLToPath(new URL('../scripts/check-bundle-budget.mjs', import.meta.url))
const made: string[] = []
afterEach(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }) })

/** A fake dist with an entry chunk of `entryKB` KB and a big lazy chunk that must not count. */
function fakeDist(entryKB: number): string {
  const d = mkdtempSync(join(tmpdir(), 'budget-'))
  made.push(d)
  mkdirSync(join(d, 'assets'))
  writeFileSync(join(d, 'index.html'), '<html><head><script type="module" crossorigin src="/assets/index-x.js"></script></head></html>')
  writeFileSync(join(d, 'assets', 'index-x.js'), 'x'.repeat(entryKB * 1000))
  writeFileSync(join(d, 'assets', 'three-y.js'), 'y'.repeat(2000 * 1000))
  return d
}
const run = (dist: string, budget?: string) => spawnSync(process.execPath, [script, dist, ...(budget ? [budget] : [])], { encoding: 'utf8' })

describe('bundle budget check', () => {
  it('passes an entry chunk within the budget, ignoring lazy chunks', () => {
    expect(run(fakeDist(400)).status).toBe(0)
  })
  it('fails an entry chunk over the default 500 KB budget', () => {
    const r = run(fakeDist(600))
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('FAILED')
  })
  it('honours an explicit budget', () => {
    expect(run(fakeDist(400), '300').status).toBe(1)
  })
  it('fails loudly without a build', () => {
    expect(run(join(tmpdir(), 'no-such-dist-p7perf')).status).toBe(2)
  })
})
