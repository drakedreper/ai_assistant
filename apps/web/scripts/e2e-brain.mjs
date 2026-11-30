#!/usr/bin/env node
/**
 * End-to-end test of the live vault (plan phase 5): the built web app, a real daemon process (zero-token FAKE Claude, MIRA_SECRETS=memory,
 * MIRA_ATLAS=off, a throwaway DATA_DIR) and a real Chromium, with a THROWAWAY vault folder (seeded Markdown notes in a temp folder). The owner's
 * real vault is never named, read or written. Nothing here calls Anthropic or any remote host; every socket is 127.0.0.1.
 *
 *   node apps/web/scripts/e2e-brain.mjs      (builds apps/web into a TEMP folder, never into apps/web/dist)
 *
 * DRAFT (plan Wave 2, stream e2e-drafts): written against the Wave 1 vault core (src/brain) and the routes of packages/shared/src/routes/brain.ts.
 * It was NOT run by its author. The Wave 2 builder of the brain tools, proposals and capture wiring (p5-tools-proposals-capture-wiring) decides the
 * fake Claude's proposal trigger and the final shapes: every guess that depends on it is marked "ASSUMPTION", so the first real run can fix it in one
 * place (the proposal prompt can be set with E2E_PROPOSE_PROMPT).
 *
 * What it proves, in order:
 *   1. OFF BY DEFAULT: with nothing switched on, every /api/brain route except the settings route answers 404, the settings route answers (so it
 *      can be switched on), the Brain screen is still on samples (mockSections), and the vault folder is not touched (no git repository, no file
 *      created or changed, in a daemon that has been up for a while);
 *   2. the folder picker refuses a relative path, a folder that does not exist, a file, and a folder inside the app's data folder;
 *   3. THE VAULT IS SWITCHED ON THROUGH SETTINGS (folder, then the "Live vault" switch): it becomes ready, it gets a git repository, and the owner's
 *      seeded notes are not rewritten (byte for byte);
 *   4. CAPTURE through the Brain screen lands in the inbox layer as a file and as a git commit; SEARCH finds it (UI and API; limit, layer filter and
 *      bad queries); OPENING a note shows it (UI and API);
 *   5. the PATH JAIL through HTTP: traversal, encoded traversal, absolute, drive letter, device name, hidden folder, backslash and a symlink out of
 *      the vault are all refused and never leak the outside file;
 *   6. EDIT, STALE SAVE, HISTORY and REVERT: a save with the current hash commits; a save with an old hash is 409 and changes nothing; a revert
 *      is a new commit that restores the file; an edit made outside the app (Obsidian) is picked up by the watcher;
 *   7. A PROPOSAL IS APPROVED in the Brain screen (the file changes, one commit by the assistant) and another REJECTED (nothing changes);
 *   8. a daemon restart: the vault is still on and ready, the index finds the capture again;
 *   9. NOTHING LEAKS: the capture text is in no log line, no audit entry, no table of the app database and no file of the data folder other than the
 *      search index; the index folder (.brain) is never committed;
 *  10. switching the vault off: routes answer 404 again, the Brain screen goes back to samples and the daemon stops touching the folder.
 *
 * Options (environment): SHOTS_DIR (screenshots, default ./screenshots), SKIP_BUILD=1 with WEB_DIST=<folder with a build>, KEEP_TMP=1, E2E_VERBOSE=1,
 * E2E_PROPOSE_PROMPT (what is typed in chat to make the fake Claude propose a change). Needs Playwright with a Chromium browser (see smoke.mjs).
 * Exit code is non-zero on any failure.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { chromium } = require('playwright')

const here = path.dirname(fileURLToPath(import.meta.url))
const webDir = path.resolve(here, '..')
const root = path.resolve(webDir, '..', '..')
const daemonDir = path.join(root, 'apps', 'daemon')
const daemonRequire = createRequire(path.join(daemonDir, 'package.json'))
const SHOTS = path.resolve(process.env.SHOTS_DIR ?? './screenshots')
const VERBOSE = Boolean(process.env.E2E_VERBOSE)
const WIN = process.platform === 'win32'
mkdirSync(SHOTS, { recursive: true })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const failures = []
const log = (s) => process.stdout.write(`${s}\n`)

async function until(label, fn, { timeout = 15_000, interval = 120 } = {}) {
  const start = Date.now()
  let last
  for (;;) {
    try {
      const v = await fn()
      if (v) return v
    } catch (e) {
      last = e
    }
    if (Date.now() - start > timeout) throw new Error(`timed out after ${timeout} ms waiting for: ${label}${last ? ` (${String(last.message ?? last).slice(0, 160)})` : ''}`)
    await sleep(interval)
  }
}

let page
let shotN = 0
async function shot(name, p = page) {
  if (!p) return
  const file = path.join(SHOTS, `e2e-brain-${String(++shotN).padStart(2, '0')}-${name.replace(/\W+/g, '-').toLowerCase()}.png`)
  await p.screenshot({ path: file }).catch(() => undefined)
}

async function check(name, fn, { fatal = false } = {}) {
  try {
    const detail = await fn()
    log(`PASS  ${name}${typeof detail === 'string' && detail ? `  (${detail})` : ''}`)
  } catch (e) {
    const msg = String(e?.message ?? e).split('\n')[0].slice(0, 300)
    log(`FAIL  ${name}  (${msg})`)
    failures.push(name)
    await shot(`FAIL ${name}`)
    if (fatal) throw new Error(`fatal check failed: ${name}`)
  }
}

// ------------------------------------------------------------------------------------------------ processes and helpers

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })
}

/** node:http (not fetch) so Host, Origin and Cookie can be set freely and the URL is sent exactly as written. */
function raw({ port, method = 'GET', url = '/', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers, timeout: 8000 }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8'), headers: res.headers }))
    })
    req.on('timeout', () => req.destroy(new Error('request timed out')))
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

const maskCode = (s) => s.replace(/code=[\w-]+/g, 'code=***')
const daemons = new Set()

async function startDaemon({ port, dataDir, webDist }) {
  // MIRA_SECRETS=memory and MIRA_ATLAS=off: a throwaway daemon never opens the owner's Credential Manager or an Atlas folder.
  // MIRA_BRAIN and MIRA_VAULT_DIR are removed: the vault must be off until THIS script switches it on in Settings.
  const env = { ...process.env, DAEMON_PORT: String(port), DATA_DIR: dataDir, CLAUDE_BACKEND: 'fake', LOG_LEVEL: 'debug', WEB_DIST: webDist, MIRA_SECRETS: 'memory', MIRA_ATLAS: 'off' }
  for (const k of ['ANTHROPIC_API_KEY', 'DEMO', 'MIRA_CONTAINER', 'MIRA_VOICE', 'MIRA_AVATAR', 'MIRA_BRAIN', 'MIRA_JOBS', 'MIRA_VAULT_DIR', 'VOICE_TTS_URL', 'VOICE_STT_URL']) delete env[k]
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], { cwd: daemonDir, env, stdio: ['ignore', 'pipe', 'pipe'] })
  const d = { child, out: '', all: '', exited: false }
  daemons.add(d)
  const onData = (buf) => {
    const t = buf.toString('utf8')
    d.out = (d.out + t).slice(-20_000)
    d.all = (d.all + t).slice(-4_000_000)
    if (VERBOSE) process.stderr.write(maskCode(t))
  }
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)
  child.once('exit', () => (d.exited = true))
  d.exchangeUrl = await until(
    'the daemon to print its sign-in link',
    () => {
      if (d.exited) throw new Error(`the daemon exited early:\n${maskCode(d.out).slice(-1500)}`)
      return /Sign in\s+(http:\/\/127\.0\.0\.1:\d+\/\?code=[\w-]+)/.exec(d.out)?.[1]
    },
    { timeout: 40_000 },
  )
  return d
}

async function stopDaemon(d, signal = 'SIGTERM') {
  if (!d || d.exited) return
  const gone = new Promise((r) => d.child.once('exit', r))
  d.child.kill(signal)
  await Promise.race([gone, sleep(12_000)])
  if (!d.exited) d.child.kill('SIGKILL')
  daemons.delete(d)
}

function buildWeb(outDir) {
  if (process.env.SKIP_BUILD && process.env.WEB_DIST) return path.resolve(process.env.WEB_DIST)
  log('building apps/web into a temp folder (the shared apps/web/dist is not touched)')
  const q = (s) => (WIN && / /.test(s) ? `"${s}"` : s)
  const bin = (name) => q(path.join(webDir, 'node_modules', '.bin', WIN ? `${name}.cmd` : name))
  const typecheck = spawnSync(bin('tsc'), ['-p', 'tsconfig.json'], { cwd: webDir, stdio: 'inherit', shell: WIN })
  if (typecheck.status !== 0) throw new Error('the web typecheck failed')
  const r = spawnSync(bin('vite'), ['build', '--outDir', q(outDir), '--emptyOutDir'], { cwd: webDir, stdio: VERBOSE ? 'inherit' : 'ignore', shell: WIN })
  if (r.status !== 0) throw new Error('the web build failed (run with E2E_VERBOSE=1 to see why)')
  return outDir
}

/** Every file under `dir` as {rel, abs, size, mtimeMs}; `skip` drops a top-level folder name. */
function walk(dir, { skip = [] } = {}, base = dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (skip.includes(e.name) && dir === base) continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, { skip }, base, out)
    else if (e.isFile()) {
      const st = statSync(p)
      out.push({ rel: path.relative(base, p).split(path.sep).join('/'), abs: p, size: st.size, mtimeMs: st.mtimeMs })
    }
  }
  return out
}
const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
const listing = (dir) => JSON.stringify(walk(dir).map((f) => [f.rel, f.size, f.mtimeMs]))

// ------------------------------------------------------------------------------------------------ the throwaway vault

const SEED_STRATEGY = '10-strategy/e2e-positioning.md'
const SEED_KNOWLEDGE = '30-knowledge/e2e-seed.md'
const SEEDS = {
  [SEED_STRATEGY]: '---\ntitle: E2E positioning\ntype: strategy\nstatus: active\nimportance: 4\n---\n# E2E positioning\n\nWe sell calm. The pelican paragraph lives here.\n',
  [SEED_KNOWLEDGE]: '---\ntitle: E2E seed note\ntype: concept\nstatus: active\nimportance: 3\n---\n# E2E seed note\n\nA concept about marmots, linking to [[e2e-positioning]].\n',
  '40-projects/e2e-project.md': '---\ntitle: E2E project\ntype: project\nstatus: active\nimportance: 3\n---\n# E2E project\n\nShip the vault test.\n',
}
const OUTSIDE_CANARY = 'OUTSIDE-SECRET-CANARY-0042'
const CAPTURE_CANARY = 'zebra5521'
const CAPTURE_TEXT = `Remember the ${CAPTURE_CANARY} idea: ship the calm theme first.`
// ASSUMPTION (Wave 2 fake-backend trigger): a chat message the fake Claude answers with a brain proposal. The builder of the brain
// tools wires it; set E2E_PROPOSE_PROMPT to whatever the fake backend really listens for.
const PROPOSE_PROMPT = process.env.E2E_PROPOSE_PROMPT ?? 'propose a change: add a line about e2e proposal alpha to my strategy note'
const PROPOSE_PROMPT_2 = process.env.E2E_PROPOSE_PROMPT_2 ?? 'propose a change: add a line about e2e proposal beta to my strategy note'

// ------------------------------------------------------------------------------------------------ main

let browser
let tmp
let d1
let d2

try {
  tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'mira-brain-e2e-')))
  const dataDir = path.join(tmp, 'data')
  const vault = path.join(tmp, 'vault')
  const outside = path.join(tmp, 'outside-secret.md')
  mkdirSync(vault, { recursive: true })
  for (const [rel, text] of Object.entries(SEEDS)) {
    mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true })
    writeFileSync(path.join(vault, rel), text)
  }
  writeFileSync(outside, `# outside\n${OUTSIDE_CANARY}\n`)
  const seedHashes = Object.fromEntries(Object.keys(SEEDS).map((rel) => [rel, sha(path.join(vault, rel))]))
  const notAFile = path.join(tmp, 'a-file.txt')
  writeFileSync(notAFile, 'not a folder')
  const webDist = buildWeb(path.join(tmp, 'web'))

  const port = await freePort()
  d1 = await startDaemon({ port, dataDir, webDist })
  log(`daemon up on 127.0.0.1:${port} (data dir ${dataDir}); throwaway vault ${vault}`)
  const origin = `http://127.0.0.1:${port}`
  const vaultBefore = listing(vault)

  browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] })
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } })
  page = await context.newPage()
  const errors = []
  let expectRefusals = false
  const isNoise = (t) => /GPU stall|WebGL|GL Driver|swiftshader|THREE\.Clock/i.test(t)
  const isRefusal = (t) => /status of (4\d\d)|Failed to load resource|WebSocket connection to|ERR_CONNECTION/i.test(t)
  page.on('console', (m) => {
    if (m.type() !== 'error') return
    const t = m.text()
    if (isNoise(t) || (expectRefusals && isRefusal(t))) return
    errors.push(t.slice(0, 260))
  })
  page.on('pageerror', (e) => errors.push(`PAGEERROR ${String(e.message).slice(0, 260)}`))

  const nav = (label) => page.locator(`nav[aria-label="Main"] button[aria-label="${label}"]`).click()
  const cookie = async () => {
    const c = (await context.cookies()).find((x) => x.name.startsWith('aia_sid_'))
    if (!c) throw new Error('no session cookie')
    return `${c.name}=${c.value}`
  }
  const api = async (method, url, body) =>
    raw({ port, method, url, headers: { Cookie: await cookie(), Origin: origin, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
  const getJson = async (url) => {
    const r = await api('GET', url)
    if (r.status !== 200) throw new Error(`GET ${url} answered ${r.status}`)
    return JSON.parse(r.text)
  }
  const snapshot = () => getJson('/api/snapshot')
  const history = async () => (await getJson('/api/brain/history?limit=200')).commits
  const noteUrl = (p) => `/api/brain/note?path=${encodeURIComponent(p)}`

  log('\n-- sign in')
  await page.goto(d1.exchangeUrl.replace(`http://127.0.0.1:${port}`, origin))
  await page.waitForSelector('nav[aria-label="Main"]', { timeout: 30_000 })
  await check('signed in and the app shell is up', async () => (await cookie()).startsWith('aia_sid_'), { fatal: true })

  // ---------------------------------------------------------------- 1. off by default
  log('\n-- the vault is off by default')
  await check('with nothing switched on, every /api/brain route answers 404 like an absent route', async () => {
    const routes = [
      ['GET', '/api/brain/search?q=marmots'],
      ['GET', noteUrl(SEED_KNOWLEDGE)],
      ['PUT', '/api/brain/note', { path: SEED_KNOWLEDGE, body: 'x', baseHash: 'x' }],
      ['GET', '/api/brain/history'],
      ['GET', '/api/brain/diff?sha=abcdef1'],
      ['POST', '/api/brain/revert', { sha: 'abcdef1' }],
      ['POST', '/api/brain/capture', { text: 'x', source: 'hotkey' }],
      ['POST', '/api/brain/reindex'],
      ['POST', '/api/brain/jobs/daily/run'],
      ['POST', '/api/brain/quarantine', { path: SEED_KNOWLEDGE, action: 'discard' }],
    ]
    for (const [m, u, b] of routes) {
      const r = await api(m, u, b)
      if (r.status !== 404) throw new Error(`${m} ${u} answered ${r.status}`)
    }
  })
  await check('the settings route answers while off (so it can be switched on): an empty patch is a 400, not a 404', async () => {
    const r = await api('PUT', '/api/settings/brain', {})
    if (r.status !== 400) throw new Error(`answered ${r.status}`)
  })
  await check('the Brain screen is still on samples (mockSections) and no vault status is reported as on', async () => {
    const s = await snapshot()
    if (!(s.mockSections ?? []).includes('brain')) throw new Error(`mockSections ${JSON.stringify(s.mockSections)}`)
    if (s.brain && s.brain.enabled === true) throw new Error('snapshot.brain says enabled')
    if (s.settings.brain && s.settings.brain.enabled !== false) throw new Error(`settings.brain ${JSON.stringify(s.settings.brain)}`)
  })
  await check('the vault folder is untouched after the daemon has been up a while: no git repository, no file created or changed', async () => {
    await sleep(2000)
    if (existsSync(path.join(vault, '.git'))) throw new Error('a .git folder appeared')
    if (listing(vault) !== vaultBefore) throw new Error('the folder changed')
  })

  // ---------------------------------------------------------------- 2. folder checks
  log('\n-- the folder picker refuses bad folders')
  await check('a relative path, a missing folder, a file and a folder inside the data folder are all refused (4xx) and the vault stays off', async () => {
    const bad = [
      ['relative', 'notes/vault'],
      ['missing', path.join(tmp, 'does-not-exist')],
      ['a file', notAFile],
      ['inside the data folder', path.join(dataDir, 'vault')],
    ]
    for (const [what, folder] of bad) {
      const r = await api('PUT', '/api/settings/brain', { folder })
      if (r.status < 400 || r.status >= 500) throw new Error(`${what}: answered ${r.status}`)
      if (r.text.includes(tmp)) throw new Error(`${what}: the answer quotes a path`)
    }
    const s = await snapshot()
    if (s.settings.brain?.folder) throw new Error(`a folder was saved: ${s.settings.brain.folder}`)
    if (existsSync(path.join(dataDir, 'vault'))) throw new Error('a folder was created inside the data folder')
  })

  // ---------------------------------------------------------------- 3. switch on through Settings
  log('\n-- switched on through Settings')
  await nav('Settings')
  await page.locator('#settings-tab-brain').click()
  await check('Settings, Second brain: pick the folder, then the "Live vault" switch, and the vault becomes ready', async () => {
    await page.getByLabel('Vault folder').fill(vault)
    await page.getByRole('button', { name: 'Use this folder' }).click()
    await until('the folder is saved', async () => {
      const f = (await snapshot()).settings.brain?.folder
      return f && path.resolve(f).toLowerCase() === path.resolve(vault).toLowerCase()
    })
    const sw = page.getByRole('switch', { name: 'Live vault' })
    await until('the switch is enabled', async () => !(await sw.isDisabled()))
    await sw.click()
    await until('the vault is ready', async () => (await snapshot()).brain?.state === 'ready', { timeout: 45_000 })
    await until('the Settings readout says Ready', async () => /Ready/.test(await page.locator('[data-testid="settings-brain"]').innerText()), { timeout: 10_000 })
  }, { fatal: true })
  await shot('vault on')
  await check('the vault has a git repository, reports its notes, and the Brain screen left the samples', async () => {
    if (!existsSync(path.join(vault, '.git'))) throw new Error('no .git folder')
    const s = await snapshot()
    if ((s.mockSections ?? []).includes('brain')) throw new Error('brain is still in mockSections')
    if (!(s.brain.notes >= Object.keys(SEEDS).length)) throw new Error(`notes ${s.brain.notes}`)
    return `${s.brain.notes} notes, ${s.brain.commits} commit(s)`
  })
  await check('the owner\'s seeded notes were not rewritten (byte for byte)', async () => {
    for (const [rel, h] of Object.entries(seedHashes)) if (sha(path.join(vault, rel)) !== h) throw new Error(`${rel} changed`)
  })

  // ---------------------------------------------------------------- 4. capture, search, open
  log('\n-- capture, search, open a note')
  await nav('Brain')
  await page.getByRole('heading', { name: 'Second brain' }).waitFor({ timeout: 15_000 })
  let capturedPath = ''
  const commitsBeforeCapture = (await history()).length
  await check('capture a thought in the Brain screen: it lands in the inbox layer as a file and as a git commit', async () => {
    // The form and its textarea share the label 'Capture a thought': fill the textbox.
    await page.getByRole('textbox', { name: 'Capture a thought' }).fill(CAPTURE_TEXT)
    await page.getByRole('button', { name: 'Capture', exact: true }).click()
    await page.locator('form[aria-label="Capture a thought"] [role="status"]').waitFor({ timeout: 15_000 })
    const files = walk(vault, { skip: ['.git', '.brain'] }).filter((f) => f.rel.startsWith('50-inbox/') && readFileSync(f.abs, 'utf8').includes(CAPTURE_CANARY))
    if (files.length !== 1) throw new Error(`${files.length} inbox file(s) hold the capture`)
    capturedPath = files[0].rel
    const after = await history()
    if (after.length <= commitsBeforeCapture) throw new Error('no new commit')
    if (!after.some((c) => c.paths.includes(capturedPath))) throw new Error('no commit names the captured file')
    return capturedPath
  })
  await check('capture through the API: a bad body is a 400 and writes nothing', async () => {
    const before = listing(vault)
    for (const body of [{ text: '', source: 'hotkey' }, { text: 'x', source: 'carrier-pigeon' }, { text: 'x', source: 'hotkey', extra: 1 }, { source: 'hotkey' }]) {
      const r = await api('POST', '/api/brain/capture', body)
      if (r.status !== 400) throw new Error(`${JSON.stringify(body).slice(0, 40)} answered ${r.status}`)
    }
    if (listing(vault) !== before) throw new Error('the vault changed')
  })
  await check('search through the API finds the capture (inbox layer), honours limit and layer, and refuses bad queries', async () => {
    const hits = (await until('the index has the capture', async () => {
      const j = await getJson(`/api/brain/search?q=${CAPTURE_CANARY}`)
      return j.hits.length > 0 ? j.hits : undefined
    }, { timeout: 15_000 }))
    if (hits[0].path !== capturedPath || hits[0].layer !== 'inbox') throw new Error(`first hit ${hits[0].path} (${hits[0].layer})`)
    if (!hits[0].snippet.includes(CAPTURE_CANARY)) throw new Error('the snippet does not show the match')
    const strategy = await getJson(`/api/brain/search?q=${CAPTURE_CANARY}&layer=strategy`)
    if (strategy.hits.length !== 0) throw new Error('the layer filter let the inbox hit through')
    const one = await getJson('/api/brain/search?q=e2e&limit=1')
    if (one.hits.length > 1) throw new Error('limit=1 returned more than one hit')
    for (const u of ['/api/brain/search?q=', '/api/brain/search', '/api/brain/search?q=x&limit=500', '/api/brain/search?q=x&layer=nope']) {
      const r = await api('GET', u)
      if (r.status !== 400) throw new Error(`${u} answered ${r.status}`)
    }
  })
  await check('search in the UI shows the result with its snippet, and opening it shows the note', async () => {
    const box = page.getByLabel('Search the vault')
    await box.fill('marmots')
    const results = page.locator('section[aria-label="Search results"]')
    await results.waitFor({ timeout: 15_000 })
    await until('the seeded note is a result', async () => /E2E seed note/.test(await results.innerText()), { timeout: 15_000 })
    await results.getByText('E2E seed note').first().click()
    const note = page.locator('section[aria-label="Note: E2E seed note"]')
    await note.waitFor({ timeout: 15_000 })
    // The snapshot carries metadata only; the reader loads the body from GET /api/brain/note ("Loading the whole note").
    await until('the opened note shows its text', async () => /marmots/.test(await note.innerText()), { timeout: 15_000 })
    await box.fill('')
  })
  await check('GET /api/brain/note returns the note with its hash and who links to it', async () => {
    const j = await getJson(noteUrl(SEED_STRATEGY))
    if (j.note.title !== 'E2E positioning' || !j.hash) throw new Error(`note ${j.note.title}, hash ${j.hash}`)
    if (!j.note.body.includes('pelican')) throw new Error('no body')
    if (!j.backlinks.some((b) => b.path === SEED_KNOWLEDGE)) throw new Error(`backlinks ${JSON.stringify(j.backlinks.map((b) => b.path))}`)
  })

  // ---------------------------------------------------------------- 5. path jail through HTTP
  log('\n-- the path jail through HTTP')
  let linked = false
  try {
    symlinkSync(outside, path.join(vault, '30-knowledge', 'e2e-link.md'))
    linked = true
  } catch {
    log('NOTE  could not create a symlink here (needs privilege on Windows): the symlink case is skipped')
  }
  await check('traversal, encoded traversal, absolute, drive letter, device name, hidden folder, backslash and a symlink out are refused and never leak the outside file', async () => {
    const enc = encodeURIComponent
    const urls = [
      `/api/brain/note?path=${enc('../outside-secret.md')}`,
      `/api/brain/note?path=${enc('30-knowledge/../../outside-secret.md')}`,
      '/api/brain/note?path=..%2foutside-secret.md',
      '/api/brain/note?path=%2e%2e/outside-secret.md',
      '/api/brain/note?path=%252e%252e/outside-secret.md',
      `/api/brain/note?path=${enc('/outside-secret.md')}`,
      `/api/brain/note?path=${enc(outside.split(path.sep).join('/'))}`,
      `/api/brain/note?path=${enc('C:/outside-secret.md')}`,
      `/api/brain/note?path=${enc('\\\\localhost\\c$\\x.md')}`,
      `/api/brain/note?path=${enc('30-knowledge\\e2e-seed.md')}`,
      `/api/brain/note?path=${enc('con.md')}`,
      `/api/brain/note?path=${enc('30-knowledge/NUL.md')}`,
      `/api/brain/note?path=${enc('.git/config.md')}`,
      `/api/brain/note?path=${enc('.brain/index.md')}`,
      `/api/brain/note?path=${enc('30-knowledge/e2e-seed.md ')}`,
      `/api/brain/note?path=${enc('30-knowledge/e2e-seed.md:stream')}`,
      '/api/brain/note?path=' + enc('x'.repeat(500) + '.md'),
      ...(linked ? [`/api/brain/note?path=${enc('30-knowledge/e2e-link.md')}`] : []),
    ]
    for (const u of urls) {
      const r = await api('GET', u)
      if (r.status === 200) throw new Error(`${u.slice(0, 80)} answered 200`)
      if (r.status < 400 || r.status >= 500) throw new Error(`${u.slice(0, 80)} answered ${r.status}`)
      if (r.text.includes(OUTSIDE_CANARY)) throw new Error(`${u.slice(0, 80)} leaked the outside file`)
    }
    // the same refusals on the write side: nothing is created outside the vault
    for (const p of ['../e2e-escape.md', '30-knowledge/../../e2e-escape.md', '/e2e-escape.md', 'C:/e2e-escape.md']) {
      const r = await api('PUT', '/api/brain/note', { path: p, body: 'x', baseHash: 'x' })
      if (r.status < 400 || r.status >= 500) throw new Error(`PUT ${p} answered ${r.status}`)
    }
    if (existsSync(path.join(tmp, 'e2e-escape.md')) || existsSync(path.join(vault, 'e2e-escape.md'))) throw new Error('a file was written by a refused path')
    return `${urls.length} read paths, 4 write paths`
  })
  await check('a request without the cookie, and one with a foreign Origin, never reach the vault', async () => {
    const a = await raw({ port, method: 'GET', url: noteUrl(SEED_KNOWLEDGE), headers: { Origin: origin } })
    const b = await raw({ port, method: 'POST', url: '/api/brain/capture', headers: { Cookie: await cookie(), Origin: 'http://evil.example', 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'evil-capture', source: 'hotkey' }) })
    if (a.status !== 401 && a.status !== 403) throw new Error(`no cookie: ${a.status}`)
    if (b.status < 400) throw new Error(`foreign origin: ${b.status}`)
    if (walk(vault, { skip: ['.git', '.brain'] }).some((f) => readFileSync(f.abs, 'utf8').includes('evil-capture'))) throw new Error('the foreign capture was written')
  })

  // ---------------------------------------------------------------- 6. edit, stale save, history, revert, watcher
  log('\n-- edit, stale save, history, revert, an edit outside the app')
  let firstHash = ''
  let editedHash = ''
  let editCommit = ''
  await check('a save with the current hash commits (actor "you") and changes the file', async () => {
    const j = await getJson(noteUrl(SEED_KNOWLEDGE))
    firstHash = j.hash
    const body = `${j.note.body.trimEnd()}\n\nEdited by the e2e test.\n`
    const r = await api('PUT', '/api/brain/note', { path: SEED_KNOWLEDGE, body, baseHash: firstHash })
    if (r.status !== 200) throw new Error(`answered ${r.status}: ${r.text.slice(0, 120)}`)
    const out = JSON.parse(r.text)
    editedHash = out.hash
    editCommit = out.commit
    if (!readFileSync(path.join(vault, SEED_KNOWLEDGE), 'utf8').includes('Edited by the e2e test.')) throw new Error('the file did not change')
    const h = await history()
    const c = h.find((x) => x.paths.includes(SEED_KNOWLEDGE) && x.actor === 'you')
    if (!c) throw new Error('no commit by "you" names the note')
    if (!editCommit) editCommit = c.sha
  })
  await check('a save with the OLD hash is a 409 and the file keeps the first edit', async () => {
    const before = sha(path.join(vault, SEED_KNOWLEDGE))
    const r = await api('PUT', '/api/brain/note', { path: SEED_KNOWLEDGE, body: 'a lost update that must not land', baseHash: firstHash })
    if (r.status !== 409) throw new Error(`answered ${r.status}`)
    if (sha(path.join(vault, SEED_KNOWLEDGE)) !== before) throw new Error('the file changed')
  })
  await check('the diff of that commit shows the added line', async () => {
    const j = await getJson(`/api/brain/diff?sha=${editCommit}&path=${encodeURIComponent(SEED_KNOWLEDGE)}`)
    if (!j.diff.some((l) => l.startsWith('+') && l.includes('Edited by the e2e test.'))) throw new Error('no added line in the diff')
  })
  await check('a revert is a NEW commit that restores the file', async () => {
    const before = (await history()).length
    const r = await api('POST', '/api/brain/revert', { sha: editCommit })
    if (r.status !== 200) throw new Error(`answered ${r.status}: ${r.text.slice(0, 120)}`)
    if (sha(path.join(vault, SEED_KNOWLEDGE)) !== seedHashes[SEED_KNOWLEDGE]) throw new Error('the file is not back to the seeded text')
    const after = await history()
    if (after.length !== before + 1) throw new Error(`${before} -> ${after.length} commits`)
    void editedHash
  })
  await check('an edit made outside the app (like Obsidian) is picked up by the watcher and found by search', async () => {
    writeFileSync(path.join(vault, '30-knowledge', 'e2e-external.md'), '---\ntitle: E2E external\ntype: concept\nstatus: active\nimportance: 2\n---\nWritten by another program about narwhals.\n')
    await until('search finds the external note', async () => (await getJson('/api/brain/search?q=narwhals')).hits.some((h) => h.path === '30-knowledge/e2e-external.md'), { timeout: 20_000 })
  })

  // ---------------------------------------------------------------- 7. proposals
  log('\n-- a proposal is approved, another rejected')
  const pendingIds = async () => (await snapshot()).proposals.filter((p) => p.status === 'pending').map((p) => p.id)
  const knownBefore = new Set((await snapshot()).proposals.map((p) => p.id))
  const composer = () => page.locator('aside[aria-label="Athena\'s room and chat"] textarea').first()
  const ask = async (text) => {
    await composer().fill(text)
    await composer().press('Enter')
  }
  // brain_propose is a T3 tool: the chat asks first (an approval card), and only then does the proposal reach the queue.
  const approveToolCall = async () => {
    const approve = page.locator('aside').getByRole('button', { name: 'Approve', exact: true }).first()
    await approve.waitFor({ timeout: 20_000 })
    await approve.click()
  }
  const newProposal = async () =>
    until('a pending proposal from the fake Claude', async () => (await snapshot()).proposals.find((p) => p.status === 'pending' && !knownBefore.has(p.id)), { timeout: 30_000 })
  const openProposals = async () => {
    await nav('Brain')
    await page.locator('[aria-label="Brain sections"]').getByText('Proposals').first().click()
  }
  await check('the fake Claude proposes a change to a note and it shows up as pending in the Proposals tab', async () => {
    await nav('Today')
    await ask(PROPOSE_PROMPT)
    await approveToolCall()
    const p = await newProposal()
    knownBefore.add(p.id)
    globalThis.__p1 = p
    await openProposals()
    await page.getByRole('button', { name: `Approve: ${p.title}` }).waitFor({ timeout: 15_000 })
    return `${p.targetPath}: ${p.title}`
  })
  await check('approving it in the UI changes the target note and adds one commit by the assistant', async () => {
    const p = globalThis.__p1
    const target = path.join(vault, p.targetPath)
    const fileBefore = existsSync(target) ? sha(target) : ''
    const commitsBefore = (await history()).length
    await page.getByRole('button', { name: `Approve: ${p.title}` }).click()
    const done = await until('the proposal is approved with a commit', async () => (await snapshot()).proposals.find((x) => x.id === p.id && x.status === 'approved' && x.commit), { timeout: 20_000 })
    if (!existsSync(target) || sha(target) === fileBefore) throw new Error('the target file did not change')
    const added = p.diff.filter((l) => l.startsWith('+') && !l.startsWith('+++')).map((l) => l.slice(1).trim()).filter(Boolean)
    const text = readFileSync(target, 'utf8')
    if (added.length > 0 && !added.some((l) => text.includes(l))) throw new Error('none of the proposed lines are in the file')
    const h = await history()
    if (h.length !== commitsBefore + 1) throw new Error(`${commitsBefore} -> ${h.length} commits`)
    const c = h.find((x) => x.sha.startsWith(done.commit.slice(0, 7)) || done.commit.startsWith(x.sha.slice(0, 7)))
    // The owner applies an approved proposal (the assistant may not write core or strategy notes), so the commit is 'you'.
    if (!c || c.actor !== 'you') throw new Error(`commit actor ${c?.actor}`)
  })
  await shot('proposal approved')
  await check('a second proposal that is REJECTED leaves the file and the history alone', async () => {
    await nav('Today')
    await ask(PROPOSE_PROMPT_2)
    await approveToolCall()
    const p = await newProposal()
    knownBefore.add(p.id)
    const target = path.join(vault, p.targetPath)
    const fileBefore = sha(target)
    const commitsBefore = (await history()).length
    await openProposals()
    await page.getByRole('button', { name: `Reject: ${p.title}` }).click()
    await until('the proposal is rejected', async () => (await snapshot()).proposals.find((x) => x.id === p.id && x.status === 'rejected'), { timeout: 15_000 })
    await sleep(500)
    if (sha(target) !== fileBefore) throw new Error('the file changed')
    if ((await history()).length !== commitsBefore) throw new Error('a commit was made')
    if ((await pendingIds()).includes(p.id)) throw new Error('still pending')
  })

  // ---------------------------------------------------------------- 8. restart
  log('\n-- a daemon restart')
  const notesBefore = (await snapshot()).brain.notes
  const errorsBeforeRestart = errors.splice(0)
  expectRefusals = true
  await stopDaemon(d1, 'SIGTERM')
  d2 = await startDaemon({ port, dataDir, webDist })
  await check('after a restart on the same data folder the vault is still on and ready with the same notes, and search finds the capture', async () => {
    const s = await until('ready again', async () => {
      const r = await api('GET', '/api/snapshot').catch(() => undefined)
      if (!r || r.status !== 200) return undefined
      const j = JSON.parse(r.text)
      return j.brain?.state === 'ready' ? j : undefined
    }, { timeout: 60_000 })
    if (s.brain.notes < notesBefore) throw new Error(`${notesBefore} -> ${s.brain.notes} notes`)
    await until('search finds the capture', async () => (await getJson(`/api/brain/search?q=${CAPTURE_CANARY}`)).hits.length > 0, { timeout: 20_000 })
  })

  // ---------------------------------------------------------------- 9. nothing leaks
  log('\n-- nothing leaks')
  await check('the capture text is in no log line (debug level) and no audit entry', async () => {
    for (const d of [d1, d2]) if (d.all.includes(CAPTURE_CANARY)) throw new Error('the daemon output contains the capture text')
    const audit = JSON.stringify((await snapshot()).settings.audit)
    if (audit.includes(CAPTURE_CANARY)) throw new Error('the audit contains the capture text')
  })
  await check('the capture text is in no table of the app database and no file of the data folder except the search index', async () => {
    const needle = Buffer.from(CAPTURE_CANARY)
    const files = walk(dataDir)
    const holders = files.filter((f) => readFileSync(f.abs).includes(needle)).map((f) => f.rel)
    // The search index is the declared exception (it holds the text it indexes); anything else is a leak.
    const stray = holders.filter((r) => !/(^|\/)(brain|index)[^/]*$/i.test(r) && !/(^|\/)brain\//i.test(r))
    if (stray.length) throw new Error(`in files: ${stray.join(', ')}`)
    const Database = daemonRequire('better-sqlite3')
    const db = new Database(path.join(dataDir, 'app.db'), { readonly: true })
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name)
      const hit = tables.filter((t) => JSON.stringify(db.prepare(`SELECT * FROM "${t}"`).all()).includes(CAPTURE_CANARY))
      if (hit.length) throw new Error(`tables holding the capture text: ${hit.join(', ')}`)
    } finally {
      db.close()
    }
    return holders.length ? `only in ${holders.join(', ')}` : 'not in the data folder at all'
  })
  await check('the index folder (.brain) is never committed to the vault history', async () => {
    const bad = (await history()).filter((c) => c.paths.some((p) => p === '.brain' || p.startsWith('.brain/')))
    if (bad.length) throw new Error(`${bad.length} commit(s) touch .brain`)
    // The app keeps .brain out of git through .git/info/exclude and adds no .gitignore to the owner's vault folder.
    if (existsSync(path.join(vault, '.gitignore'))) throw new Error('the app wrote a .gitignore into the vault folder')
    const exclude = readFileSync(path.join(vault, '.git', 'info', 'exclude'), 'utf8')
    if (!/^\.brain\/?$/m.test(exclude)) throw new Error('.git/info/exclude does not ignore .brain')
  })

  // ---------------------------------------------------------------- 10. switch off
  log('\n-- switched off again')
  await check('switching the vault off: the routes answer 404 again, the Brain screen goes back to samples', async () => {
    const r = await api('PUT', '/api/settings/brain', { enabled: false })
    if (r.status !== 200) throw new Error(`PUT answered ${r.status}`)
    for (const u of ['/api/brain/search?q=marmots', '/api/brain/history', noteUrl(SEED_KNOWLEDGE)]) {
      const g = await api('GET', u)
      if (g.status !== 404) throw new Error(`${u} answered ${g.status}`)
    }
    const s = await until('mockSections has brain again', async () => {
      const j = await snapshot()
      return (j.mockSections ?? []).includes('brain') ? j : undefined
    }, { timeout: 10_000 })
    if (s.brain && s.brain.enabled === true) throw new Error('snapshot.brain still says enabled')
  })
  await check('after it is off the daemon no longer touches the folder (an outside edit stays the only change)', async () => {
    await sleep(1000)
    const before = listing(vault)
    writeFileSync(path.join(vault, '30-knowledge', 'e2e-after-off.md'), 'written after the switch was turned off\n')
    await sleep(3000)
    const after = walk(vault).map((f) => f.rel)
    const added = after.filter((r) => !JSON.parse(before).some((x) => x[0] === r))
    if (added.length !== 1 || added[0] !== '30-knowledge/e2e-after-off.md') throw new Error(`new files: ${added.join(', ')}`)
    if (existsSync(path.join(vault, '30-knowledge', 'e2e-after-off.md.tmp'))) throw new Error('a temp file appeared')
  })

  const lateErrors = [...errorsBeforeRestart, ...errors]
  await check('no console errors or page errors during the whole run (CSP included)', async () => {
    if (lateErrors.length) throw new Error(`${lateErrors.length}: ${lateErrors.slice(0, 3).join(' | ')}`)
  })
} catch (e) {
  log(`\nABORTED: ${String(e?.message ?? e)}`)
  failures.push('aborted')
} finally {
  await browser?.close().catch(() => undefined)
  for (const dd of [...daemons]) await stopDaemon(dd, 'SIGTERM')
  if (tmp && !process.env.KEEP_TMP && existsSync(tmp)) rmSync(tmp, { recursive: true, force: true })
  log(failures.length ? `\n${failures.length} check(s) failed: ${failures.join('; ')}` : '\nAll checks passed')
  process.exit(failures.length ? 1 : 0)
}
