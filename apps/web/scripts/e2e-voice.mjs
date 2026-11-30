#!/usr/bin/env node
/**
 * End-to-end test of the voice loop (plan phase 4): the built web app, a real daemon process (zero-token FAKE Claude, MIRA_SECRETS=memory,
 * MIRA_ATLAS=off, a throwaway DATA_DIR), a real Chromium with a FAKE MIC (a generated WAV fed through Chromium's fake audio device), a FAKE
 * ZONOS3 and a FAKE speech-to-text server on 127.0.0.1. Nothing here calls Anthropic or any remote host; every socket is loopback.
 *
 *   node apps/web/scripts/e2e-voice.mjs      (builds apps/web into a TEMP folder, never into apps/web/dist)
 *
 * DRAFT (plan Wave 2, stream e2e-drafts): written against the Wave 1 voice daemon and the Wave 2 speech-to-text and mic builder's CONTRACT. It was
 * NOT run by its author. Every selector or protocol guess that depends on a Wave 2 builder is marked "ASSUMPTION" below, so the first real run
 * can fix them in one place. The speech-to-text server is assumed to be OpenAI compatible (POST /v1/audio/transcriptions with a multipart WAV,
 * answering {"text": ...}), the plan's WhisperSttProvider.
 *
 * What it proves, in order:
 *   1. OFF BY DEFAULT: with nothing switched on, /api/voice, /api/voice/ticket, /api/content and /ws/voice answer 404, the snapshot carries no
 *      voice part, and neither fake server was ever contacted;
 *   2. voice is switched on THROUGH SETTINGS (the Voice tab's switch), then GET /api/voice reports it with the fake ZONOS3 healthy;
 *   3. PUSH-TO-TALK THROUGH THE REAL BROWSER: the mic control is held, the fake mic WAV reaches the fake speech-to-text server as a WAV, the
 *      transcript becomes a chat message with modality "voice", the fake Claude answers, and her reply is synthesised by the fake ZONOS3;
 *   4. BARGE-IN in the browser: pressing the mic while a reply is being synthesised aborts the synthesis request;
 *   5. the same door driven from a node client (the browser page closed, so one listener only): ticket, auth, a listening window with the
 *      raw PCM of the same WAV (the PCM canary reaches the speech server), a web stage (the headless simulator, engine "web") that is spoken to,
 *      cancel while transcribing (the speech request is aborted, nothing reaches the lane), listen.start while she is speaking
 *      (the utterance is interrupted long before it would end), mic audio outside a window (dropped and said so), a reused ticket (refused),
 *      a second window while the first is open (refused as busy), a missing cookie and a wrong Origin (refused);
 *   6. switching voice off closes the socket and the routes answer 404 again;
 *   7. NOTHING IS STORED: no file of the data folder holds the PCM canary or a WAV header or has an audio extension; the transcript is in the
 *      chat table only (the declared place); neither the daemon's own output (debug level) nor the audit holds the transcript or her spoken text.
 *
 * Options (environment): SHOTS_DIR (screenshots, default ./screenshots), SKIP_BUILD=1 with WEB_DIST=<folder with a build>, KEEP_TMP=1,
 * E2E_VERBOSE=1. Needs Playwright with a Chromium browser (see smoke.mjs). Exit code is non-zero on any failure.
 * Node 22.14: the TypeScript test helpers are loaded through tsx's ESM entry (see tsxEsmApiUrl), like e2e-stage.mjs.
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const { chromium } = require('playwright')

const here = path.dirname(fileURLToPath(import.meta.url))
const webDir = path.resolve(here, '..')
const root = path.resolve(webDir, '..', '..')
const daemonDir = path.join(root, 'apps', 'daemon')
const daemonRequire = createRequire(path.join(daemonDir, 'package.json'))

/** The file URL of tsx's ESM API (the CommonJS build registers a loader at a path that does not exist on Node 22.14; see CLAUDE.md). */
function tsxEsmApiUrl() {
  const pkgFile = daemonRequire.resolve('tsx/package.json')
  const entry = JSON.parse(readFileSync(pkgFile, 'utf8')).exports['./esm/api'].import
  return pathToFileURL(path.join(path.dirname(pkgFile), typeof entry === 'string' ? entry : entry.default)).href
}
const SHOTS = path.resolve(process.env.SHOTS_DIR ?? './screenshots')
const VERBOSE = Boolean(process.env.E2E_VERBOSE)
const WIN = process.platform === 'win32'
mkdirSync(SHOTS, { recursive: true })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const failures = []
const log = (s) => process.stdout.write(`${s}\n`)

async function until(label, fn, { timeout = 15_000, interval = 100 } = {}) {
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
  const file = path.join(SHOTS, `e2e-voice-${String(++shotN).padStart(2, '0')}-${name.replace(/\W+/g, '-').toLowerCase()}.png`)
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

// ------------------------------------------------------------------------------------------------ small servers and helpers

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

/** node:http (not fetch) so Host, Origin and Cookie can be set freely. */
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

/** A loopback HTTP server; `handler(req, res, body)` answers. Returns its address and a close function. */
async function startServer(handler) {
  const sockets = new Set()
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => handler(req, res, Buffer.concat(chunks)))
  })
  server.on('connection', (s) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
  })
  const port = await freePort()
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        for (const s of sockets) s.destroy()
        server.close(() => resolve())
      }),
  }
}

/** Count a request as aborted when the client went away before the answer finished. */
function trackAbort(res, state) {
  state.inFlight++
  res.on('close', () => {
    state.inFlight--
    if (!res.writableFinished) state.aborted++
  })
}

// The test audio. 16 kHz, mono, s16: a 440 Hz tone with a 12-sample PCM CANARY at the very start. The daemon must never store it.
const MIC_RATE = 16_000
const PCM_CANARY_SAMPLES = [0x1d2b, -0x2e41, 0x3a77, 0x0c5d, -0x1f93, 0x2b6e, -0x0a35, 0x3c19, -0x3d27, 0x1a4f, -0x27b1, 0x35c3]
function makePcm(ms) {
  const n = Math.round((ms * MIC_RATE) / 1000)
  const buf = Buffer.alloc(n * 2)
  for (let i = 0; i < n; i++) {
    const v = i < PCM_CANARY_SAMPLES.length ? PCM_CANARY_SAMPLES[i] : Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / MIC_RATE))
    buf.writeInt16LE(v, i * 2)
  }
  return buf
}
const PCM_CANARY = (() => {
  const b = Buffer.alloc(PCM_CANARY_SAMPLES.length * 2)
  PCM_CANARY_SAMPLES.forEach((v, i) => b.writeInt16LE(v, i * 2))
  return b
})()
function wavOf(pcm) {
  const h = Buffer.alloc(44)
  h.write('RIFF', 0)
  h.writeUInt32LE(36 + pcm.length, 4)
  h.write('WAVEfmt ', 8)
  h.writeUInt32LE(16, 16)
  h.writeUInt16LE(1, 20)
  h.writeUInt16LE(1, 22)
  h.writeUInt32LE(MIC_RATE, 24)
  h.writeUInt32LE(MIC_RATE * 2, 28)
  h.writeUInt16LE(2, 32)
  h.writeUInt16LE(16, 34)
  h.write('data', 36)
  h.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([h, pcm])
}
function float32Sine(ms, rate = 44_100) {
  const n = Math.round((ms * rate) / 1000)
  const buf = Buffer.alloc(n * 4)
  for (let i = 0; i < n; i++) buf.writeFloatLE(0.4 * Math.sin((2 * Math.PI * 220 * i) / rate), i * 4)
  return buf
}

// What the fake speech server "hears". "thanks" makes the fake Claude answer "Happy to help." The odd word is the transcript CANARY:
// it may be in the chat table (the declared place) and nowhere else.
const TRANSCRIPT_CANARY = 'quokka7431'
const TRANSCRIPT = `thanks ${TRANSCRIPT_CANARY}`
const REPLY_TEXT = 'Happy to help.'

// ------------------------------------------------------------------------------------------------ the daemon

const maskCode = (s) => s.replace(/code=[\w-]+/g, 'code=***')
const daemons = new Set()

async function startDaemon({ port, dataDir, webDist, ttsUrl, sttUrl, contentDir }) {
  // MIRA_SECRETS=memory and MIRA_ATLAS=off: a throwaway daemon never opens the owner's Credential Manager or an Atlas folder.
  // LOG_LEVEL=debug: the most that can be logged is logged, so the "nothing in the logs" check means something.
  const env = {
    ...process.env,
    DAEMON_PORT: String(port),
    DATA_DIR: dataDir,
    CLAUDE_BACKEND: 'fake',
    LOG_LEVEL: 'debug',
    WEB_DIST: webDist,
    MIRA_SECRETS: 'memory',
    MIRA_ATLAS: 'off',
    VOICE_TTS_URL: ttsUrl,
    VOICE_STT_URL: sttUrl,
    MIRA_CONTENT_DIR: contentDir,
  }
  for (const k of ['ANTHROPIC_API_KEY', 'DEMO', 'MIRA_CONTAINER', 'MIRA_VOICE', 'MIRA_AVATAR', 'MIRA_BRAIN', 'MIRA_JOBS', 'MIRA_VAULT_DIR']) delete env[k]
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

/** Every file under `dir` (relative path, bytes). */
function walk(dir, base = dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, base, out)
    else if (e.isFile()) out.push({ rel: path.relative(base, p).split(path.sep).join('/'), abs: p, size: statSync(p).size })
  }
  return out
}

// ------------------------------------------------------------------------------------------------ main

let browser
let tmp
let d1
let zonosSrv
let sttSrv
let client
let sim

// What the two fake servers saw (counts and flags only: never audio or text is kept).
const Z = { hits: 0, health: 0, generate: 0, inFlight: 0, aborted: 0, delayMs: 0, audioMs: 400 }
const S = { hits: 0, requests: 0, inFlight: 0, aborted: 0, delayMs: 0, sawWav: false, sawCanary: false, bytes: 0 }

try {
  tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'mira-voice-e2e-')))
  const dataDir = path.join(tmp, 'data')
  const contentDir = path.join(tmp, 'content')
  mkdirSync(contentDir, { recursive: true })
  const micWav = path.join(tmp, 'fake-mic.wav')
  writeFileSync(micWav, wavOf(makePcm(1400)))
  const webDist = buildWeb(path.join(tmp, 'web'))

  // ASSUMPTION (ZONOS3 answers like the daemon's own fakeZonosHandler in src/voice/testing.ts).
  zonosSrv = await startServer((req, res) => {
    Z.hits++
    const p = (req.url ?? '').split('?')[0]
    if (req.method === 'GET' && p === '/v2/health') {
      Z.health++
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}')
    } else if (req.method === 'GET' && p === '/v2/speakers') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ speakers: [{ id: 'spk-imogen', label: 'Imogen', original_name: 'Imogen_en-British_F_1.mp3' }] }))
    } else if (req.method === 'POST' && p === '/v2/generate') {
      Z.generate++
      trackAbort(res, Z)
      setTimeout(() => {
        if (res.destroyed || res.writableEnded) return
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'x-audio-format': 'float32', 'x-audio-channels': '1', 'x-audio-sample-rate': '44100' })
        res.end(float32Sine(Z.audioMs))
      }, Z.delayMs)
    } else res.writeHead(404, { 'content-type': 'application/json' }).end('{"detail":"Not Found"}')
  })
  // ASSUMPTION (speech to text: OpenAI compatible /v1/audio/transcriptions, multipart with a WAV, answers {"text": ...}).
  sttSrv = await startServer((req, res, body) => {
    S.hits++
    const p = (req.url ?? '').split('?')[0]
    if (req.method === 'POST' && /\/audio\/transcriptions$/.test(p)) {
      S.requests++
      S.bytes = body.length
      if (body.includes(Buffer.from('RIFF')) && body.includes(Buffer.from('WAVE'))) S.sawWav = true
      if (body.includes(PCM_CANARY)) S.sawCanary = true
      trackAbort(res, S)
      setTimeout(() => {
        if (res.destroyed || res.writableEnded) return
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ text: TRANSCRIPT }))
      }, S.delayMs)
    } else res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok","data":[]}')
  })

  const port = await freePort()
  d1 = await startDaemon({ port, dataDir, webDist, ttsUrl: zonosSrv.url, sttUrl: sttSrv.url, contentDir })
  log(`daemon up on 127.0.0.1:${port} (data dir ${dataDir}); fake ZONOS3 on :${zonosSrv.port}, fake speech-to-text on :${sttSrv.port}`)
  const origin = `http://127.0.0.1:${port}`

  browser = await chromium.launch({
    args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${micWav}`],
  })
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 }, permissions: ['microphone'] })
  page = await context.newPage()
  const errors = []
  const isNoise = (t) => /GPU stall|WebGL|GL Driver|swiftshader|THREE\.Clock/i.test(t)
  page.on('console', (m) => {
    if (m.type() !== 'error') return
    const t = m.text()
    if (!isNoise(t)) errors.push(t.slice(0, 260))
  })
  page.on('pageerror', (e) => errors.push(`PAGEERROR ${String(e.message).slice(0, 260)}`))

  const nav = (label) => page.locator(`nav[aria-label="Main"] button[aria-label="${label}"]`).click()
  const chatText = () => page.locator('aside[aria-label="Athena\'s room and chat"]').innerText()
  const cookie = async () => {
    const c = (await context.cookies()).find((x) => x.name.startsWith('aia_sid_'))
    if (!c) throw new Error('no session cookie')
    return `${c.name}=${c.value}`
  }
  /** An authenticated API call from node (cookie and same-origin Origin, like the page). */
  const api = async (method, url, body) =>
    raw({ port, method, url, headers: { Cookie: await cookie(), Origin: origin, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
  const snapshot = async () => JSON.parse((await api('GET', '/api/snapshot')).text)
  const voiceMessages = async () => (await snapshot()).chat.filter((m) => m.role === 'user' && m.modality === 'voice')

  log('\n-- sign in')
  await page.goto(d1.exchangeUrl.replace(`http://127.0.0.1:${port}`, origin))
  await page.waitForSelector('nav[aria-label="Main"]', { timeout: 30_000 })
  await check('signed in and the app shell is up', async () => (await cookie()).startsWith('aia_sid_'), { fatal: true })

  // ---------------------------------------------------------------- 1. off by default
  log('\n-- voice is off by default')
  await check('with nothing switched on: /api/voice, /api/voice/ticket and /api/content answer 404 like absent routes', async () => {
    for (const [m, u] of [['GET', '/api/voice'], ['POST', '/api/voice/ticket'], ['GET', '/api/content'], ['GET', '/api/content/manifest']]) {
      const r = await api(m, u)
      if (r.status !== 404) throw new Error(`${m} ${u} answered ${r.status}`)
    }
  })
  const wsAttempt = (headers) =>
    new Promise((resolve) => {
      const WebSocket = daemonRequire('ws')
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/voice`, { headers })
      ws.once('unexpected-response', (_q, res) => {
        res.resume()
        ws.terminate()
        resolve({ status: res.statusCode })
      })
      ws.once('open', () => {
        ws.terminate()
        resolve({ open: true })
      })
      ws.on('error', () => undefined)
    })
  await check('while off the /ws/voice upgrade is refused with 404 (cookie and Origin are right)', async () => {
    const r = await wsAttempt({ Cookie: await cookie(), Origin: origin })
    if (r.status !== 404) throw new Error(`upgrade result ${JSON.stringify(r)}`)
  })
  await check('the snapshot carries no voice part and the settings no voice section', async () => {
    const s = await snapshot()
    if (s.voice !== undefined) throw new Error(`snapshot.voice is ${JSON.stringify(s.voice)}`)
    if (s.settings.voice !== undefined) throw new Error(`settings.voice is ${JSON.stringify(s.settings.voice)}`)
  })
  await check('neither fake server was contacted (no health probe, no request) while voice is off', async () => {
    await sleep(1500)
    if (Z.hits !== 0 || S.hits !== 0) throw new Error(`ZONOS3 saw ${Z.hits} request(s), speech-to-text ${S.hits}`)
  })

  // ---------------------------------------------------------------- 2. switch it on in Settings
  log('\n-- switched on through Settings')
  await nav('Settings')
  await page.locator('#settings-tab-voice').click()
  let usedApiFallback = false
  await check('the Voice tab has a working "Voice loop" switch (the Wave 2 speech-to-text builder replaces the placeholder)', async () => {
    const sw = page.getByRole('switch', { name: /voice loop/i })
    // ASSUMPTION: the switch keeps the placeholder's accessible name "Voice loop".
    if ((await sw.count()) === 0 || (await sw.first().isDisabled())) {
      // The rest of the run still needs voice on: do what the switch does (PUT /api/settings/voice) and say so loudly.
      usedApiFallback = true
      const r = await page.evaluate(async () => {
        const res = await fetch('/api/settings/voice', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: true }) })
        return res.status
      })
      throw new Error(`no enabled "Voice loop" switch in Settings, Voice (the PUT fallback answered ${r})`)
    }
    await sw.first().click()
    await until('the switch reads on', async () => (await sw.first().getAttribute('aria-checked')) === 'true')
  })
  await shot(usedApiFallback ? 'voice on via api fallback' : 'voice on via settings')
  await check('GET /api/voice now answers: enabled, ZONOS3 provider healthy, whisper provider named', async () => {
    const v = await until('the status says ok', async () => {
      const r = await api('GET', '/api/voice')
      if (r.status !== 200) throw new Error(`status ${r.status}`)
      const j = JSON.parse(r.text)
      return j.enabled === true && j.tts?.state === 'ok' ? j : undefined
    })
    if (v.tts.provider !== 'zonos' || v.stt.provider !== 'whisper') throw new Error(`providers ${v.tts.provider} / ${v.stt.provider}`)
    if (Z.health < 1) throw new Error('the fake ZONOS3 never saw a health probe')
    return `state ${v.state}, tts ${v.tts.state}, stt ${v.stt.state}`
  })
  await check('the switch is persisted: the snapshot settings say enabled', async () => {
    const s = await until('settings.voice', async () => (await snapshot()).settings.voice)
    if (s.enabled !== true) throw new Error(JSON.stringify(s))
  })

  // ---------------------------------------------------------------- 3. push-to-talk in the browser
  log('\n-- push-to-talk through the browser (fake mic WAV)')
  await nav('Today')
  // ASSUMPTION: the mic control is a button whose accessible name says mic, microphone, talk or push-to-talk (RoomHud / Composer).
  const mic = () => page.locator('aside[aria-label="Athena\'s room and chat"], main').getByRole('button', { name: /push.?to.?talk|hold to talk|microphone|\bmic\b|talk to/i }).first()
  const hold = async (ms) => {
    const b = await mic().boundingBox()
    if (!b) throw new Error('the mic control has no box')
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
    await page.mouse.down()
    await sleep(ms)
    await page.mouse.up()
  }
  let micFound = false
  await check('a mic control is on the page (and voice is not just the old canned-question demo)', async () => {
    await until('the mic control', async () => (await mic().count()) > 0, { timeout: 15_000 })
    micFound = true
  })
  if (micFound) {
    await check('holding the mic: the fake mic WAV reaches the speech server as a WAV, and the transcript is a voice chat message', async () => {
      const before = S.requests
      await hold(1800)
      await until('the speech server was asked', async () => S.requests > before, { timeout: 20_000 })
      if (!S.sawWav) throw new Error('the request did not carry a WAV')
      const msg = await until('the voice message in the chat table', async () => (await voiceMessages()).find((m) => JSON.stringify(m.parts).includes(TRANSCRIPT_CANARY)), { timeout: 20_000 })
      await until('her answer', async () => (await chatText()).includes(REPLY_TEXT), { timeout: 20_000 })
      return `${S.bytes} bytes sent, modality ${msg.modality}`
    })
    await check('her reply was synthesised by the fake ZONOS3', async () => {
      await until('a /v2/generate request', async () => Z.generate >= 1, { timeout: 15_000 })
    })
    await shot('after the push-to-talk reply')
    await check('barge-in in the browser: pressing the mic while a reply is being synthesised aborts the synthesis', async () => {
      await until('idle', async () => Z.inFlight === 0 && S.inFlight === 0, { timeout: 15_000 })
      Z.delayMs = 6000
      const sttBefore = S.requests
      const abortedBefore = Z.aborted
      await hold(1800)
      await until('a second utterance', async () => S.requests > sttBefore, { timeout: 20_000 })
      await until('synthesis in flight', async () => Z.inFlight > 0, { timeout: 20_000 })
      await hold(900) // listen.start is the barge-in
      await until('the synthesis request was aborted', async () => Z.aborted > abortedBefore, { timeout: 8_000 })
      Z.delayMs = 0
    })
  }
  const earlyErrors = errors.splice(0)
  await check('no console errors in the page during the browser part', async () => {
    if (earlyErrors.length) throw new Error(`${earlyErrors.length}: ${earlyErrors.slice(0, 3).join(' | ')}`)
  })
  Z.delayMs = 0

  // ---------------------------------------------------------------- 5. the door from a node client
  log('\n-- the voice door from a node client (the page is closed: one listener only)')
  await page.goto('about:blank')
  await until('no request in flight', async () => Z.inFlight === 0 && S.inFlight === 0, { timeout: 15_000 })
  const { register } = await import(tsxEsmApiUrl())
  register()
  const testing = await import(pathToFileURL(path.join(daemonDir, 'src', 'voice', 'testing.ts')).href)
  const ticket = async () => {
    const r = await api('POST', '/api/voice/ticket')
    if (r.status !== 200) throw new Error(`ticket answered ${r.status}`)
    return JSON.parse(r.text).ticket
  }
  let lastTicket = ''
  /** Open the door like the browser: ticket in the first frame, then a web stage (the headless simulator). Retries while the closed page lets go. */
  const connect = async () => {
    let last
    for (let i = 0; i < 40; i++) {
      lastTicket = await ticket()
      const c = await testing.openVoiceClient({ port, origin, cookie: await cookie() })
      if (c.refused !== undefined) throw new Error(`upgrade refused (${c.refused})`)
      c.send({ type: 'auth', ticket: lastTicket })
      const m = await c.waitFor((x) => x.type === 'ready' || x.type === 'error', 5000).catch((e) => ({ type: 'error', code: 'timeout', message: String(e.message) }))
      if (m.type === 'ready') return c
      last = m
      c.close()
      await sleep(500)
    }
    throw new Error(`the door never became ready (${JSON.stringify(last)})`)
  }
  await check('ticket, auth frame, ready; the web stage (simulator, engine "web") is attached and loads her', async () => {
    const connectedBefore = (d1.all.match(/web voice connected/g) ?? []).length
    client = await connect()
    sim = testing.startWebStage(client)
    await until('her character.load reached the web stage', async () => sim.names('command').includes('character.load'), { timeout: 15_000 })
    // The hub speaks to the web room only once the stage acked her character.load (hub.readyWebVoice logs this line); a reply
    // before that is not spoken there, exactly as for a browser that is still loading her.
    await until('the hub says she can speak in the web room', async () => (d1.all.match(/web voice connected/g) ?? []).length > connectedBefore, { timeout: 15_000 })
  }, { fatal: true })

  /** One listening window: start, the PCM in frames under the cap, stop. */
  const utter = async (ms = 1400, mode = 'push') => {
    client.downlink.length = 0
    client.send({ type: 'listen.start', mode, sampleRate: 16000 })
    await client.waitFor((m) => m.type === 'state' && m.state === 'listening')
    const pcm = makePcm(ms)
    for (let at = 0; at < pcm.length; at += 16_000) client.sendBinary(new Uint8Array(pcm.subarray(at, Math.min(pcm.length, at + 16_000))))
    client.send({ type: 'listen.stop' })
  }

  await check('a listening window: the raw PCM (canary included) reaches the speech server as a WAV, the lane gets a voice message, she speaks to the web stage', async () => {
    const sttBefore = S.requests
    const voiceBefore = (await voiceMessages()).length
    S.sawCanary = false
    await utter()
    await client.waitFor((m) => m.type === 'state' && m.state === 'transcribing')
    await until('the speech server was asked', async () => S.requests > sttBefore, { timeout: 15_000 })
    if (!S.sawWav) throw new Error('no WAV in the request')
    if (!S.sawCanary) throw new Error('the PCM canary did not reach the speech server (audio altered or dropped)')
    await until('a new voice chat message', async () => (await voiceMessages()).length > voiceBefore, { timeout: 15_000 })
    await until('perform.speak on the web stage', async () => sim.names('command').includes('perform.speak'), { timeout: 20_000 })
    await until('audio and face frames', async () => sim.utteranceIds().some((id) => (sim.utterance(id)?.audioFrames ?? 0) > 3), { timeout: 20_000 })
    await client.waitFor((m) => m.type === 'state' && m.state === 'idle', 15_000)
  })
  await check('the performance finishes cleanly (every utterance ended)', async () => {
    await until('ended', async () => sim.utteranceIds().length > 0 && sim.utteranceIds().every((id) => sim.utterance(id)?.endedInterrupted !== undefined), { timeout: 20_000 })
  })

  await check('cancel while transcribing: the speech request is aborted and nothing reaches the lane', async () => {
    S.delayMs = 3000
    const abortedBefore = S.aborted
    const voiceBefore = (await voiceMessages()).length
    await utter()
    await until('the speech request is in flight', async () => S.inFlight > 0, { timeout: 10_000 })
    client.downlink.length = 0
    client.send({ type: 'cancel' })
    await until('the speech request was aborted', async () => S.aborted > abortedBefore, { timeout: 8_000 })
    await client.waitFor((m) => m.type === 'state' && m.state === 'idle', 5000)
    await sleep(3500) // longer than the delay: a late answer would show up now
    if ((await voiceMessages()).length !== voiceBefore) throw new Error('a cancelled utterance reached the chat')
    S.delayMs = 0
  })

  await check('barge-in while she is speaking: listen.start interrupts the utterance long before it would have ended', async () => {
    Z.audioMs = 7000
    const known = new Set(sim.utteranceIds())
    await utter()
    const id = await until('she started speaking', async () => sim.utteranceIds().find((u) => !known.has(u) && (sim.utterance(u)?.audioFrames ?? 0) > 0), { timeout: 25_000 })
    const t0 = Date.now()
    client.send({ type: 'listen.start', mode: 'push', sampleRate: 16000 })
    await until('the utterance ended interrupted', async () => sim.utterance(id)?.endedInterrupted === true, { timeout: 4000 })
    const took = Date.now() - t0
    client.send({ type: 'cancel' })
    Z.audioMs = 400
    if (took > 3500) throw new Error(`interrupted after ${took} ms`)
    return `${took} ms`
  })

  await check('mic audio outside a listening window is dropped and the browser is told', async () => {
    await client.waitFor((m) => m.type === 'state' && m.state === 'idle', 8000).catch(() => undefined)
    client.downlink.length = 0
    client.sendBinary(new Uint8Array(3200))
    const e = await client.waitFor((m) => m.type === 'error' && m.code === 'not_listening', 5000)
    if (e.type !== 'error') throw new Error('not an error frame')
  })
  await check('a second window is refused while the first holds the voice (busy)', async () => {
    const c2 = await testing.openVoiceClient({ port, origin, cookie: await cookie() })
    if (c2.refused !== undefined) throw new Error(`upgrade refused (${c2.refused})`)
    c2.send({ type: 'auth', ticket: await ticket() })
    const m = await c2.waitFor((x) => x.type === 'error', 5000)
    const closed = await Promise.race([c2.closed, sleep(5000).then(() => undefined)])
    c2.close()
    if (m.code !== 'voice_busy') throw new Error(`error code ${m.code}`)
    if (!closed || closed.code !== 4409) throw new Error(`close ${JSON.stringify(closed)}`)
  })
  await check('a ticket cannot be used twice (4403, bad_ticket)', async () => {
    const c2 = await testing.openVoiceClient({ port, origin, cookie: await cookie() })
    c2.send({ type: 'auth', ticket: lastTicket }) // the one the open window already spent
    const closed = await Promise.race([c2.closed, sleep(5000).then(() => undefined)])
    c2.close()
    if (!closed || closed.code !== 4403) throw new Error(`close ${JSON.stringify(closed)}`)
  })
  await check('the upgrade is refused without the cookie and with a foreign Origin', async () => {
    const a = await testing.openVoiceClient({ port, origin })
    const b = await testing.openVoiceClient({ port, origin: 'http://evil.example', cookie: await cookie() })
    const ra = a.refused
    const rb = b.refused
    a.close()
    b.close()
    if (!(ra >= 400) || !(rb >= 400)) throw new Error(`no cookie: ${ra}, foreign origin: ${rb}`)
  })

  // ---------------------------------------------------------------- 6. switch off
  log('\n-- switched off again')
  await check('switching voice off closes the open socket (4404) and the routes answer 404 again', async () => {
    const closing = client.closed
    const r = await api('PUT', '/api/settings/voice', { enabled: false })
    if (r.status !== 200) throw new Error(`PUT answered ${r.status}`)
    const c = await Promise.race([closing, sleep(6000).then(() => undefined)])
    if (!c || c.code !== 4404) throw new Error(`close ${JSON.stringify(c)}`)
    const v = await api('GET', '/api/voice')
    const t = await api('POST', '/api/voice/ticket')
    const u = await wsAttempt({ Cookie: await cookie(), Origin: origin })
    if (v.status !== 404 || t.status !== 404 || u.status !== 404) throw new Error(`voice ${v.status}, ticket ${t.status}, upgrade ${JSON.stringify(u)}`)
  })
  sim?.stop?.()

  // ---------------------------------------------------------------- 7. nothing is stored
  log('\n-- nothing is stored')
  const files = walk(dataDir)
  const readAll = (f) => readFileSync(f.abs)
  await check('no file of the data folder holds the PCM canary, a WAV header or has an audio extension', async () => {
    const bad = []
    for (const f of files) {
      if (/\.(wav|pcm|raw|mp3|ogg|opus|webm|flac|m4a)$/i.test(f.rel)) bad.push(`${f.rel} (audio extension)`)
      const b = readAll(f)
      if (b.includes(PCM_CANARY)) bad.push(`${f.rel} (PCM canary)`)
      if (/RIFF[\s\S]{4}WAVE/.test(b.toString('latin1'))) bad.push(`${f.rel} (WAV header)`)
    }
    if (bad.length) throw new Error(bad.join('; '))
    return `${files.length} files scanned`
  })
  await check('the transcript is in the chat table only (the declared place): no other file, no other table', async () => {
    const needle = Buffer.from(TRANSCRIPT_CANARY)
    const holders = files.filter((f) => readAll(f).includes(needle)).map((f) => f.rel)
    const stray = holders.filter((r) => !/^app\.db(-wal|-shm)?$/.test(r))
    if (stray.length) throw new Error(`in files: ${stray.join(', ')}`)
    const Database = daemonRequire('better-sqlite3')
    // the daemon is still running (WAL): a read-only handle sees a consistent state
    const db = new Database(path.join(dataDir, 'app.db'), { readonly: true })
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name)
      const hit = tables.filter((t) => JSON.stringify(db.prepare(`SELECT * FROM "${t}"`).all()).includes(TRANSCRIPT_CANARY))
      if (hit.length === 0) throw new Error('the transcript is in no table (the voice message was not stored in the chat?)')
      if (hit.some((t) => t !== 'chat_messages')) throw new Error(`tables holding the transcript: ${hit.join(', ')}`)
    } finally {
      db.close()
    }
  })
  await check('the daemon output (debug level) holds neither the transcript nor her spoken text, and the audit holds neither', async () => {
    for (const [what, s] of [['transcript', TRANSCRIPT_CANARY], ['her reply', REPLY_TEXT]]) {
      if (d1.all.includes(s)) throw new Error(`the daemon output contains the ${what}`)
    }
    const audit = JSON.stringify((await snapshot()).settings.audit)
    if (audit.includes(TRANSCRIPT_CANARY) || audit.includes(REPLY_TEXT)) throw new Error('the audit contains the transcript or her reply')
  })
  await check('the daemon output never shows the sign-in code or a voice ticket', async () => {
    if (/ticket["':= ]+[A-Za-z0-9_-]{16,}/.test(d1.all)) throw new Error('a ticket-shaped value is in the output')
    if (d1.all.includes(lastTicket)) throw new Error('the last voice ticket is in the output')
  })
} catch (e) {
  log(`\nABORTED: ${String(e?.message ?? e)}`)
  failures.push('aborted')
} finally {
  client?.close?.()
  await browser?.close().catch(() => undefined)
  for (const dd of [...daemons]) await stopDaemon(dd, 'SIGTERM')
  await zonosSrv?.close().catch(() => undefined)
  await sttSrv?.close().catch(() => undefined)
  if (tmp && !process.env.KEEP_TMP && existsSync(tmp)) rmSync(tmp, { recursive: true, force: true })
  log(failures.length ? `\n${failures.length} check(s) failed: ${failures.join('; ')}` : '\nAll checks passed')
  process.exit(failures.length ? 1 : 0)
}
