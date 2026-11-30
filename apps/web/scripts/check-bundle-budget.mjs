// Fails when the entry chunk of a web build is over the budget (default 500 KB, i.e. 500 * 1000 bytes).
// Usage: node scripts/check-bundle-budget.mjs [distDir] [budgetKB]   (run after `vite build`, wired into verify.sh).
// The entry chunk is the module script named by dist/index.html: the code every first screen pays for. Views, three.js,
// xterm and the charts are lazy chunks and are not counted here.
import { readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

const dist = resolve(process.argv[2] ?? 'dist')
const budgetKB = Number(process.argv[3] ?? 500)
if (!Number.isFinite(budgetKB) || budgetKB <= 0) {
  console.error('bundle budget: the budget must be a positive number of KB')
  process.exit(2)
}

let html
try {
  html = readFileSync(join(dist, 'index.html'), 'utf8')
} catch {
  console.error(`bundle budget: no index.html in ${dist} (run the build first)`)
  process.exit(2)
}
const m = /<script[^>]*type="module"[^>]*src="([^"]+)"/.exec(html) ?? /<script[^>]*src="([^"]+)"[^>]*type="module"/.exec(html)
if (!m) {
  console.error('bundle budget: index.html names no module script')
  process.exit(2)
}
const bytes = statSync(join(dist, m[1].replace(/^\//, ''))).size
const kb = bytes / 1000
console.log(`bundle budget: entry ${m[1]} is ${kb.toFixed(1)} KB (budget ${budgetKB} KB)`)
if (kb > budgetKB) {
  console.error('bundle budget: FAILED. Lazy-load the new heavy code (React.lazy / import()) instead of raising the budget.')
  process.exit(1)
}
