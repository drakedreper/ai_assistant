import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { afterEach, describe, expect, it } from 'vitest'
import { createLogger, createRotatingFileSink, parseLogFormat, LOG_FILE_LINE_CAP, type Logger } from '../src/log'
import { requestLog, routeTemplate } from '../src/http/requestLog'
import { makeDaemon, makeTmp, type TestDaemon } from './helpers'

// Plan Wave 2 (platform-logging-backups): the request access log, LOG_FORMAT=json and the rotating file sink in
// DATA_DIR/logs. The rule under test everywhere: whatever reaches the file is what the terminal logger already redacted, and
// no cookie, token, query string, transcript or note text is ever written.

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})
function tmpDir(): string {
  const t = makeTmp('log-filesink-')
  cleanups.push(t.cleanup)
  return t.dir
}
const read = (file: string): string => readFileSync(file, 'utf8')

const SESSION = 'sess-canary-9f3k2m7q1x8w4z6c'
const BEARER = 'bearer-canary-t7r2n5v8b1c4x9z3'
const CODE = 'code-canary-Qw8Er2Ty5Ui9Op3As'
const SECRET_ID = 'path-id-canary-m4n7b2v5'
const TRANSCRIPT = 'transcript canary: she said the safe code is 7731 hat'
const NOTE = 'note canary: dentist moved to the thirteenth zq81'

describe('createRotatingFileSink', () => {
  it('rotates at the size cap and keeps only `keep` older files, newest first', () => {
    const dir = tmpDir()
    const sink = createRotatingFileSink({ dir, name: 't.log', maxBytes: 300, keep: 2 })
    for (let i = 0; i < 40; i++) sink.write(`line-${String(i).padStart(3, '0')} ${'x'.repeat(40)}`)
    const names = readdirSync(dir).sort()
    expect(names).toEqual(['t.log', 't.log.1', 't.log.2'])
    for (const n of names) expect(Buffer.byteLength(read(join(dir, n))), n).toBeLessThanOrEqual(300)
    // newest line is in the active file, older ones in .1 then .2, and the oldest lines are gone
    expect(read(join(dir, 't.log'))).toContain('line-039')
    expect(read(join(dir, 't.log.1'))).not.toContain('line-039')
    const all = names.map((n) => read(join(dir, n))).join('')
    expect(all).not.toContain('line-000')
    // order: .2 holds older lines than .1
    const n1 = Number(/line-(\d+)/.exec(read(join(dir, 't.log.1')))![1])
    const n2 = Number(/line-(\d+)/.exec(read(join(dir, 't.log.2')))![1])
    expect(n2).toBeLessThan(n1)
  })

  it('creates the folder, continues an existing file after a restart, and flattens newlines and over-long lines', () => {
    const dir = join(tmpDir(), 'nested', 'logs')
    const a = createRotatingFileSink({ dir, maxBytes: 100_000 })
    a.write('first\nsecond\r\nthird')
    const b = createRotatingFileSink({ dir, maxBytes: 100_000 })
    b.write('x'.repeat(LOG_FILE_LINE_CAP + 500))
    const lines = read(a.file).split('\n')
    expect(lines[0]).toBe('first second third')
    expect(lines[1]!.length).toBe(LOG_FILE_LINE_CAP + 3)
    expect(lines[1]!.endsWith('...')).toBe(true)
    expect(lines).toHaveLength(3)
  })

  it('never throws: a log folder that cannot be created drops the line', () => {
    const dir = tmpDir()
    const blocker = join(dir, 'logs')
    writeFileSync(blocker, 'a file where the folder should be')
    const sink = createRotatingFileSink({ dir: join(blocker, 'inner') })
    expect(() => sink.write('hello')).not.toThrow()
    const log = createLogger({ sink: () => {}, fileSink: sink.write })
    expect(() => log.error('still fine')).not.toThrow()
  })
})

describe('the logger with a file sink and LOG_FORMAT', () => {
  it('parseLogFormat: text by default, json on request, anything else is refused', () => {
    expect(parseLogFormat(undefined)).toBe('text')
    expect(parseLogFormat('')).toBe('text')
    expect(parseLogFormat(' JSON ')).toBe('json')
    expect(() => parseLogFormat('xml')).toThrow(/LOG_FORMAT/)
  })

  function capture(format: 'text' | 'json') {
    const dir = tmpDir()
    const file = createRotatingFileSink({ dir })
    const lines: string[] = []
    const log = createLogger({ level: 'debug', format, sink: (l) => lines.push(l), fileSink: file.write, literals: () => [SESSION] })
    return { log, lines, file: file.file }
  }

  for (const format of ['text', 'json'] as const) {
    it(`${format}: the file gets exactly the redacted line the terminal got (literal, cookie, code, token, key shapes)`, () => {
      const { log, lines, file } = capture(format)
      log.info(`cookie aia_sid_7421=${SESSION} and sk-ant-api03-abcdefghijklmnop`, {
        url: `/auth?code=${CODE}&x=1`,
        header: `Bearer ${BEARER}`,
        token: 'plain-token-value-12345678',
        n: 3,
        ok: true,
      })
      log.warn('literal alone', { note: SESSION })
      const text = read(file)
      expect(text.split('\n').filter(Boolean)).toEqual(lines)
      for (const canary of [SESSION, CODE, BEARER, 'plain-token-value-12345678', 'abcdefghijklmnop']) {
        expect(text, `${format} file holds ${canary}`).not.toContain(canary)
      }
    })
  }

  it('json: one parseable object per line with time, level, msg and the primitive meta only', () => {
    const { log, file } = capture('json')
    log.info('http', { id: 'abc', status: 200, ok: true, nested: { a: 1 } as unknown as string, none: undefined, token: 'zzzzzzzz-secret-value' })
    const rows = read(file).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ level: 'info', msg: 'http', id: 'abc', status: 200, ok: true, token: '***' })
    expect(typeof rows[0]!.time).toBe('string')
    expect(rows[0]).not.toHaveProperty('nested')
    expect(rows[0]).not.toHaveProperty('none')
  })

  it('json: a masked secret never breaks the JSON of a line', () => {
    const { log, file } = capture('json')
    log.info(`password="hunter2hunter2" and "quoted" ${SESSION}`, { error: `api_key: 'sk-abcdefghijklmnopqrstuvwx' "x"` })
    const row = JSON.parse(read(file).trim()) as { msg: string; error: string }
    expect(row.msg).not.toContain(SESSION)
    expect(row.error).not.toContain('sk-abcdefghijklmnopqrstuvwx')
  })
})

describe('routeTemplate', () => {
  it('shows a matched template and hides the catch-alls', () => {
    expect(routeTemplate('/api/tasks/:id')).toBe('/api/tasks/:id')
    expect(routeTemplate('/*')).toBe('(other)')
    expect(routeTemplate('*')).toBe('(other)')
    expect(routeTemplate(undefined)).toBe('(other)')
  })
})

describe('the request log over a real HTTP socket', () => {
  async function start(log: Logger, ids = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6']) {
    const app = new Hono()
    let n = 0
    app.use('*', requestLog(log, { newId: () => ids[n++] ?? `r${n}`, now: (() => { let t = 0; return () => (t += 7) })() }))
    app.use('*', async (c, next) => {
      if (c.req.path === '/api/blocked') return c.text('no', 403)
      await next()
    })
    app.get('/api/tasks/:id', (c) => c.json({ id: c.req.param('id') }))
    app.post('/api/chat', async (c) => {
      const body = (await c.req.json()) as { text: string }
      return c.json({ echoed: body.text.length })
    })
    app.get('/api/boom', () => {
      throw new Error(`boom with ${NOTE}`)
    })
    app.get('*', (c) => c.text('static'))
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' })
    await new Promise<void>((r) => server.once('listening', () => r()))
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())))
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  it('logs id, method, route template, status and ms, and nothing a request carries', async () => {
    const dir = tmpDir()
    const file = createRotatingFileSink({ dir })
    const log = createLogger({ sink: () => {}, fileSink: file.write, literals: () => [SESSION] })
    const base = await start(log)

    const r1 = await fetch(`${base}/api/tasks/${SECRET_ID}?code=${CODE}&token=${BEARER}`, {
      headers: { Cookie: `aia_sid_7421=${SESSION}; atlas_session=${SESSION}x`, Authorization: `Bearer ${BEARER}`, 'X-Request-Id': 'attacker-id-canary' },
    })
    await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: `aia_sid_7421=${SESSION}` }, body: JSON.stringify({ text: TRANSCRIPT }) })
    await fetch(`${base}/api/blocked?x=${NOTE}`)
    await fetch(`${base}/some/where/${SECRET_ID}.js`)
    await fetch(`${base}/api/boom`)

    expect(r1.headers.get('x-request-id')).toBe('r1')
    const lines = read(file.file).trim().split('\n')
    expect(lines).toHaveLength(5)
    const body = lines.map((l) => l.replace(/^\S+\s+/, ''))
    expect(body[0]).toMatch(/^INFO\s+http id="r1" method="GET" route="\/api\/tasks\/:id" status=200 ms=7$/)
    expect(body[1]).toMatch(/method="POST" route="\/api\/chat" status=200 ms=7$/)
    expect(body[2]).toMatch(/route="\(other\)" status=403/)
    expect(body[3]).toMatch(/route="\(other\)" status=200/)
    expect(body[4]).toMatch(/^WARN\s+http .*route="\/api\/boom" status=500/)

    const everything = read(file.file)
    for (const canary of [SESSION, BEARER, CODE, SECRET_ID, TRANSCRIPT, NOTE, 'attacker-id-canary', 'aia_sid', 'atlas_session', 'Cookie', 'Authorization', '/some/where']) {
      expect(everything, `the request log holds ${canary}`).not.toContain(canary)
    }
  })

  it('json format: the same five fields as an object', async () => {
    const dir = tmpDir()
    const file = createRotatingFileSink({ dir })
    const log = createLogger({ format: 'json', sink: () => {}, fileSink: file.write })
    const base = await start(log)
    await fetch(`${base}/api/tasks/${SECRET_ID}?code=${CODE}`)
    const row = JSON.parse(read(file.file).trim()) as Record<string, unknown>
    expect(row).toMatchObject({ level: 'info', msg: 'http', id: 'r1', method: 'GET', route: '/api/tasks/:id', status: 200, ms: 7 })
    expect(Object.keys(row).sort()).toEqual(['id', 'level', 'method', 'ms', 'msg', 'route', 'status', 'time'])
  })
})

describe('the real daemon behind the request log: nothing private reaches the file', () => {
  it('chat text, a hook payload, cookies and the hook token are absent from DATA_DIR/logs', async () => {
    const dir = tmpDir()
    const file = createRotatingFileSink({ dir: join(dir, 'logs') })
    let d!: TestDaemon
    const log = createLogger({ level: 'debug', format: 'json', sink: () => {}, fileSink: file.write })
    d = await makeDaemon({ log })
    cleanups.push(() => d.cleanup())
    // app.ts mounts requestLog first, before the guards, so the daemon's own app is driven here (this proves the wiring).
    const outer = d.daemon.app
    const p = d.daemon.security.getPort()
    const h = { Host: `127.0.0.1:${p}`, Origin: `http://127.0.0.1:${p}`, Cookie: d.cookie!, 'Content-Type': 'application/json' }

    const res = await outer.request('/api/chat', { method: 'POST', headers: h, body: JSON.stringify({ text: TRANSCRIPT }) })
    expect(res.status).toBe(202)
    await outer.request('/api/snapshot', { headers: { Host: h.Host, Cookie: h.Cookie } })
    await outer.request(`/hooks/Stop?token=${d.daemon.security.hookToken()}`, {
      method: 'POST',
      headers: { Host: h.Host, 'Content-Type': 'application/json', Authorization: `Bearer ${d.daemon.security.hookToken()}` },
      body: JSON.stringify({ session_id: 's1', transcript_path: 'x', note: NOTE }),
    })
    await outer.request('/api/snapshot', { headers: { Host: h.Host } }) // no cookie: refused
    await outer.request('/nowhere/' + SECRET_ID + '?code=' + SESSION, { headers: { Host: h.Host, Cookie: h.Cookie } })
    // The guards turn these away and log why: the route class, never the concrete path.
    const badHost = await outer.request('/api/tasks/' + SECRET_ID, { headers: { Host: 'evil.example', Cookie: h.Cookie } })
    expect(badHost.status).toBeGreaterThanOrEqual(400)
    const badOrigin = await outer.request('/api/tasks/' + SECRET_ID, { method: 'POST', headers: { ...h, Origin: 'http://evil.example' }, body: '{}' })
    expect(badOrigin.status).toBeGreaterThanOrEqual(400)

    const text = read(file.file)
    expect(text.trim().split('\n').length).toBeGreaterThanOrEqual(5)
    const rows = text.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
    const http = rows.filter((r) => r.msg === 'http')
    expect(http.map((r) => r.route)).toContain('/api/chat')
    expect(http.some((r) => r.status === 401 || r.status === 403)).toBe(true)
    expect(rows.filter((r) => typeof r.msg === 'string' && r.msg.startsWith('rejected request')).map((r) => r.msg)).toEqual(['rejected request: bad host', 'rejected request: bad origin'])
    for (const canary of [TRANSCRIPT, NOTE, SECRET_ID, d.cookie!.split('=')[1]!, d.daemon.security.hookToken(), 'transcript_path']) {
      expect(text, `the file log holds ${canary}`).not.toContain(canary)
    }
    expect(existsSync(join(dir, 'logs', 'mira.log'))).toBe(true)
  })
})

describe('text mode masks before it cuts, and drops sensitive keys (Wave 3)', () => {
  const LIT = 'literal-canary-Zx9Qw3Er5Ty7Ui1Op'
  for (const format of ['text', 'json'] as const) {
    it(`${format}: a literal, a session cookie and a ?code= that start near the 120-char cut never reach the line`, () => {
      const lines: string[] = []
      const log = createLogger({ format, sink: (l) => lines.push(l), literals: () => [LIT] })
      log.error('x', {
        a: 'a'.repeat(100) + LIT,
        b: 'b'.repeat(95) + 'https://x/?code=ABCDEFGHIJKLMNOPQRSTUVWXYZ',
        c: 'c'.repeat(105) + 'aia_sid_7421=sessionvalue12345678',
        d: 'd'.repeat(110) + 'https://x/?token=tokenvalue9876543210',
      })
      const out = lines.join('\n')
      for (const part of [LIT.slice(0, 8), 'code=ABCDEF', 'sessionvalue', 'tokenvalue', 'ABCDEFGHI']) {
        expect(out, `${format} line holds ${part}`).not.toContain(part)
      }
    })
  }

  it('text: a value under a sensitive meta key is dropped, as in json', () => {
    const lines: string[] = []
    const log = createLogger({ format: 'text', sink: (l) => lines.push(l) })
    log.info('x', { cookie: 'plain-cookie-canary-1', authorization: 'plain-session-canary-2', note: 'visible-note' })
    expect(lines[0]).not.toContain('plain-cookie-canary-1')
    expect(lines[0]).not.toContain('plain-session-canary-2')
    expect(lines[0]).toContain('visible-note')
  })
})

describe('an unhandled route error logs the route template only (Wave 3)', () => {
  it('a 500 with a canary id in the URL leaves the id out of the log file', async () => {
    const dir = tmpDir()
    const d = await makeDaemon({ dataDir: dir, keepDir: true, config: { logLevel: 'info', logFile: true, logFormat: 'json' } })
    cleanups.push(() => d.cleanup())
    // a closed database makes the next route that touches it throw a plain Error (not an HttpError)
    d.daemon.store.close()
    const r = await d.call('/api/tasks/path-canary-id-k4m8v2', { method: 'DELETE' })
    expect(r.status).toBe(500)
    const text = read(join(dir, 'logs', 'mira.log'))
    expect(text).toContain('unhandled error in route')
    expect(text).toContain('/api/tasks/:id')
    expect(text).not.toContain('path-canary-id-k4m8v2')
  })
})
