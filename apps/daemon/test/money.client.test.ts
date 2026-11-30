import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { ATLAS_READ_PATHS, AtlasError, createAtlasClient, type AtlasReadPath } from '../src/money/atlasClient'
import { startFakeAtlas, type FakeAtlas } from './money.fakes'

/**
 * The GET-only Atlas client (plan phase 3), against a fake Atlas on 127.0.0.1 port 0 that records a violation for any
 * non-GET, any path off the read list and any X-Atlas header outside minting.
 */

const open: Array<{ close: () => Promise<void> }> = []
afterEach(async () => {
  for (const s of open.splice(0)) await s.close()
})
async function atlas(): Promise<FakeAtlas> {
  const a = await startFakeAtlas()
  open.push(a)
  return a
}
const TOKEN = 'T'.repeat(43)

describe('read-only by construction', () => {
  it('signs in once with the launch token, reads every listed endpoint with GET only, never sends X-Atlas', async () => {
    const a = await atlas()
    a.expectToken(TOKEN)
    const c = createAtlasClient({ baseUrl: a.url })
    expect(await c.health()).toEqual({ ok: true, version: '2.0.0' })
    await c.exchange(TOKEN)
    expect(c.signedIn()).toBe(true)
    expect(await c.get<{ base_currency: string }>('/api/dashboard')).toMatchObject({ base_currency: 'NOK' })
    await c.get('/api/budgets', { month: '2026-11' })
    await c.get('/api/reports/cashflow', { months: 6 })
    expect(a.violations).toEqual([])
    expect(a.requests.every((r) => r.method === 'GET')).toBe(true)
    expect(a.requests.some((r) => r.headers['x-atlas'] !== undefined)).toBe(false)
    // the session cookie goes on the reads, and never anything of the daemon's own
    expect(a.requests.at(-1)?.headers.cookie).toBe(`atlas_session=${a.issuedCookies[0]}`)
  })

  it('refuses a path off the read list and a query key off the list before any request is made', async () => {
    const a = await atlas()
    a.expectToken(TOKEN)
    const c = createAtlasClient({ baseUrl: a.url })
    await c.exchange(TOKEN)
    const before = a.requests.length
    for (const p of ['/api/about', '/api/connections/enablebanking/banks', '/api/documents/1/file', '/api/assistant/chat', '/api/wipe', '/api/dashboard/../wipe']) {
      await expect(c.get(p as AtlasReadPath)).rejects.toMatchObject({ kind: 'refused' })
    }
    await expect(c.get('/api/transactions', { account_id: 1 })).rejects.toMatchObject({ kind: 'refused' })
    expect(a.requests.length).toBe(before)
    expect(ATLAS_READ_PATHS).not.toContain('/api/about')
  })

  it('the client has no write method at all', () => {
    const c = createAtlasClient({ baseUrl: 'http://127.0.0.1:12345' })
    expect(Object.keys(c).sort()).toEqual(['baseUrl', 'exchange', 'forget', 'get', 'health', 'mintSignInUrl', 'secretLiterals', 'signedIn'])
  })

  it('only a loopback http base address is accepted', () => {
    for (const bad of ['http://localhost:5000', 'http://10.0.0.2:5000', 'https://127.0.0.1:5000', 'http://127.0.0.1:5000/x', 'http://127.0.0.1.evil:5000']) expect(() => createAtlasClient({ baseUrl: bad }), bad).toThrow(AtlasError)
  })
})

describe('sign-in and re-auth', () => {
  it('the launch token works once (a second exchange is refused); a 401 drops the session and says auth', async () => {
    const a = await atlas()
    a.expectToken(TOKEN)
    const c = createAtlasClient({ baseUrl: a.url })
    await c.exchange(TOKEN)
    const c2 = createAtlasClient({ baseUrl: a.url })
    await expect(c2.exchange(TOKEN)).rejects.toMatchObject({ kind: 'auth' })
    a.dropSessions()
    await expect(c.get('/api/accounts')).rejects.toMatchObject({ kind: 'auth', status: 401 })
    expect(c.signedIn()).toBe(false)
    await expect(c.get('/api/accounts')).rejects.toMatchObject({ kind: 'auth' })
  })

  it('mints a one-time Open Atlas address with the cookie and X-Atlas: 1 (the only header-bearing call), and it works once', async () => {
    const a = await atlas()
    a.expectToken(TOKEN)
    const c = createAtlasClient({ baseUrl: a.url })
    await c.exchange(TOKEN)
    const url = await c.mintSignInUrl()
    expect(url).toMatch(new RegExp(`^${a.url}/__desktop_auth\\?token=mint`))
    const mint = a.requests.find((r) => r.url === '/__desktop_token')
    expect(mint).toMatchObject({ method: 'POST' })
    expect(mint?.headers['x-atlas']).toBe('1')
    expect(a.violations).toEqual([])
    expect((await fetch(url, { redirect: 'manual' })).status).toBe(303)
    expect((await fetch(url, { redirect: 'manual' })).status).toBe(403)
    // never the launch token
    expect(url).not.toContain(TOKEN)
  })

  it('secretLiterals has the launch token and the cookie, and forget drops them', async () => {
    const a = await atlas()
    a.expectToken(TOKEN)
    const c = createAtlasClient({ baseUrl: a.url })
    await c.exchange(TOKEN)
    expect(c.secretLiterals().sort()).toEqual([a.issuedCookies[0], TOKEN].sort())
    c.forget()
    expect(c.secretLiterals()).toEqual([])
  })
})

describe('size cap and timeout', () => {
  async function server(handler: Parameters<typeof createServer>[1]): Promise<string> {
    const s = createServer(handler)
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()))
    open.push({ close: () => new Promise<void>((r) => s.close(() => r())) })
    return `http://127.0.0.1:${(s.address() as AddressInfo).port}`
  }

  it('a body over the cap is refused (declared or streamed)', async () => {
    const declared = await server((_q, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '5000' })
      res.end('x'.repeat(5000))
    })
    await expect(createAtlasClient({ baseUrl: declared, maxBytes: 1000 }).health()).rejects.toMatchObject({ kind: 'too_large' })
    const chunked = await server((_q, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      for (let i = 0; i < 10; i++) res.write('y'.repeat(500))
      res.end()
    })
    await expect(createAtlasClient({ baseUrl: chunked, maxBytes: 1000 }).health()).rejects.toMatchObject({ kind: 'too_large' })
  })

  it('a slow Atlas times out, and the error names no URL with a token', async () => {
    const slow = await server(() => undefined)
    const c = createAtlasClient({ baseUrl: slow, timeoutMs: 150 })
    const err = await c.exchange(TOKEN).catch((e: unknown) => e as AtlasError)
    expect(err).toMatchObject({ kind: 'timeout' })
    expect(String((err as Error).message)).not.toContain(TOKEN)
  })
})
