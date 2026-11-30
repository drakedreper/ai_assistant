// Fails when the first-screen JavaScript of a web build is over the budget (default 700 KB, i.e. 700 * 1000 bytes).
// Usage: node scripts/check-bundle-budget.mjs [distDir] [budgetKB]   (run after `vite build`, wired into verify.sh).
// First-screen JS = the module script named by dist/index.html plus every <link rel="modulepreload"> chunk it lists (the
// entry's static imports). Views, three.js, xterm and the charts are lazy chunks and are not counted here.
import { readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

const dist = resolve(process.argv[2] ?? 'dist')
const budgetKB = Number(process.argv[3] ?? 700)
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
const sizeOf = (href) => statSync(join(dist, href.replace(/^\//, ''))).size
const entryKB = sizeOf(m[1]) / 1000
// The first screen also downloads every chunk the entry imports statically, which index.html lists as modulepreload.
const preloads = [...html.matchAll(/<link[^>]*>/g)]
  .map((l) => l[0])
  .filter((tag) => /rel="modulepreload"/.test(tag))
  .map((tag) => /href="([^"]+)"/.exec(tag)?.[1])
  .filter(Boolean)
const kb = (sizeOf(m[1]) + preloads.reduce((n, h) => n + sizeOf(h), 0)) / 1000
console.log(`bundle budget: entry ${m[1]} is ${entryKB.toFixed(1)} KB; first-screen JS with ${preloads.length} preloaded chunks is ${kb.toFixed(1)} KB (budget ${budgetKB} KB)`)
if (kb > budgetKB) {
  console.error('bundle budget: FAILED. Lazy-load the new heavy code (React.lazy / import()) instead of raising the budget.')
  process.exit(1)
}
