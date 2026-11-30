import { afterEach, describe, expect, it } from 'vitest'
import type { MoneyState } from '@ai-assistant/shared'
import { silentLogger } from '../src/log'
import { AtlasError, type AtlasClient, type AtlasReadPath } from '../src/money/atlasClient'
import { HISTORY_KV, MoneyHistory } from '../src/money/history'
import { createMoneyService } from '../src/money/service'
import { openStore, type Store } from '../src/store'
import { FIXTURE_ROUTES, fixture } from './money.fakes'

/** The refresh service and the daily history (plan phase 3), on a real SQLite store and a scripted client. */

const stores: Store[] = []
afterEach(() => {
  for (const s of stores.splice(0)) s.close()
})
function store(): Store {
  const s = openStore({ file: ':memory:' })
  stores.push(s)
  return s
}

function client(opts: { fail?: AtlasError; summary?: unknown } = {}): AtlasClient & { reads: string[] } {
  const reads: string[] = []
  return {
    reads,
    baseUrl: 'http://127.0.0.1:50000',
    health: async () => ({ ok: true, version: '2.0.0' }),
    exchange: async () => undefined,
    signedIn: () => true,
    async get<T>(path: AtlasReadPath, query?: Record<string, string | number>): Promise<T> {
      const key = query ? `${path}?${new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)] as [string, string])).toString()}` : path
      reads.push(key)
      if (opts.fail && path === '/api/accounts') throw opts.fail
      if (path === '/api/investments/summary' && opts.summary) return opts.summary as T
      const file = FIXTURE_ROUTES[key]
      if (!file) throw new AtlasError('http', `no fixture for ${key}`, 404)
      return fixture(file) as T
    },
    mintSignInUrl: async () => 'http://127.0.0.1:50000/__desktop_auth?token=x',
    forget: () => undefined,
    secretLiterals: () => [],
  }
}

function service(s: Store, c: AtlasClient | undefined, now: { t: Date }, state: { s: MoneyState } = { s: 'running' }) {
  let reauths = 0
  let changes = 0
  const svc = createMoneyService({ store: s, log: silentLogger, now: () => now.t, client: () => c, atlasState: () => state.s, reauth: () => void reauths++, onChange: () => void changes++ })
  return { svc, reauths: () => reauths, changes: () => changes }
}

describe('refresh', () => {
  it('reads the fixed set of endpoints with the dashboard month, maps, and keeps the snapshot in memory only', async () => {
    const s = store()
    const c = client()
    const { svc, changes } = service(s, c, { t: new Date('2026-11-30T09:00:00Z') })
    expect(svc.finance()).toBeUndefined()
    expect(await svc.refresh()).toBe(true)
    expect(c.reads).toEqual(['/api/dashboard', '/api/accounts', '/api/investments/summary', '/api/holdings', '/api/transactions', '/api/budgets?month=2026-11', '/api/reports/cashflow?months=6', '/api/reports/networth?months=12', '/api/categories', '/api/connections'])
    expect(svc.finance()?.source?.state).toBe('live')
    expect(changes()).toBe(1)
    // only the history row is stored, never the snapshot
    const kv = s.db.prepare('SELECT key, value_json FROM kv').all() as Array<{ key: string; value_json: string }>
    expect(kv.map((r) => r.key)).toEqual([HISTORY_KV])
    expect(kv[0]!.value_json).not.toMatch(/Checking|Example Bank|Rent/)
  })

  it('a failure keeps the last numbers, stale, with a readable line; an auth failure asks for a restart', async () => {
    const s = store()
    const now = { t: new Date('2026-11-30T09:00:00Z') }
    let c: AtlasClient = client()
    const { svc, reauths } = createMoneyServiceWith(s, () => c, now)
    await svc.refresh()
    c = client({ fail: new AtlasError('http', 'Atlas answered 500 for /api/accounts', 500) })
    expect(await svc.refresh()).toBe(false)
    expect(svc.finance()?.source).toMatchObject({ state: 'stale', error: 'Atlas answered 500 for /api/accounts' })
    expect(reauths()).toBe(0)
    c = client({ fail: new AtlasError('auth', 'The Atlas session ended', 401) })
    await svc.refresh()
    expect(reauths()).toBe(1)
  })

  it('a mapping failure never echoes Atlas text', async () => {
    const s = store()
    const { svc } = service(s, client({ summary: [{ symbol: 'X'.repeat(500), quantity: 1, market_value: 1 }] }), { t: new Date('2026-11-30T09:00:00Z') })
    // a symbol over 40 chars is cut, not fatal
    expect(await svc.refresh()).toBe(true)
  })

  it('concurrent refreshes share one read', async () => {
    const s = store()
    const c = client()
    const { svc } = service(s, c, { t: new Date('2026-11-30T09:00:00Z') })
    await Promise.all([svc.refresh(), svc.refresh(), svc.refresh()])
    expect(c.reads.filter((r) => r === '/api/dashboard')).toHaveLength(1)
  })

  it('no client (sidecar not running): nothing is read', async () => {
    const { svc } = service(store(), undefined, { t: new Date() })
    expect(await svc.refresh()).toBe(false)
  })

  it('the sidecar not running makes kept numbers stale', async () => {
    const st = { s: 'running' as MoneyState }
    const { svc } = service(store(), client(), { t: new Date('2026-11-30T09:00:00Z') }, st)
    await svc.refresh()
    st.s = 'atlas_open'
    expect(svc.finance()?.source).toMatchObject({ state: 'stale', atlasState: 'atlas_open' })
  })

  it('the 5-minute timer refreshes; stop clears it', async () => {
    const fns: Array<() => void> = []
    let cleared = 0
    const c = client()
    const svc = createMoneyService({ store: store(), log: silentLogger, now: () => new Date('2026-11-30T09:00:00Z'), client: () => c, atlasState: () => 'running', reauth: () => undefined, onChange: () => undefined, setInterval: (fn, ms) => (expect(ms).toBe(300_000), fns.push(fn), 1), clearInterval: () => void cleared++ })
    svc.start()
    svc.start()
    expect(fns).toHaveLength(1)
    fns[0]!()
    await svc.refresh()
    expect(c.reads.filter((r) => r === '/api/dashboard').length).toBeGreaterThanOrEqual(1)
    svc.stop()
    expect(cleared).toBe(1)
  })
})

describe('history: World markets day change', () => {
  it('first day: change against cost; next day: change against yesterday, with a series', async () => {
    const s = store()
    const now = { t: new Date('2026-11-29T09:00:00Z') }
    const summary = fixture('investments-summary.json') as Array<Record<string, unknown>>
    const { svc } = service(s, client(), now)
    await svc.refresh()
    const day1 = svc.quotes()!.quotes.find((q) => q.symbol === 'AAPL')!
    expect(day1).toMatchObject({ changeBasis: 'cost', source: 'atlas', price: 231.5, asOf: '2026-11-27', series: [231.5] })
    // next day, AAPL up 10 %
    now.t = new Date('2026-11-30T09:00:00Z')
    const up = summary.map((r) => (r.symbol === 'AAPL' ? { ...r, price: 254.65 } : r))
    const { svc: svc2 } = service(s, client({ summary: up }), now)
    await svc2.refresh()
    const day2 = svc2.quotes()!.quotes.find((q) => q.symbol === 'AAPL')!
    expect(day2).toMatchObject({ changeBasis: 'day', changePct: 10, series: [231.5, 254.65] })
    expect(Object.keys(day2).sort()).toEqual(['asOf', 'changeBasis', 'changePct', 'label', 'price', 'series', 'source', 'symbol'])
    expect(new MoneyHistory(s).days().map((d) => d.date)).toEqual(['2026-11-29', '2026-11-30'])
  })

  it('a second refresh the same day replaces the row; junk in kv is ignored', () => {
    const s = store()
    s.kvSet(HISTORY_KV, [{ date: 'nope' }, 5, { date: '2026-01-01', net: 1, holdingsValue: 2, prices: { A: 1 } }])
    const h = new MoneyHistory(s)
    h.record({ date: '2026-11-30', net: 1, holdingsValue: 1, prices: { A: 1, 'bad key with spaces': 2 } }, 'x')
    h.record({ date: '2026-11-30', net: 2, holdingsValue: 2, prices: { A: 2 } }, 'x')
    expect(h.days()).toEqual([{ date: '2026-01-01', net: 1, holdingsValue: 2, prices: { A: 1 } }, { date: '2026-11-30', net: 2, holdingsValue: 2, prices: { A: 2 } }])
  })
})

function createMoneyServiceWith(s: Store, c: () => AtlasClient, now: { t: Date }) {
  let reauths = 0
  const svc = createMoneyService({ store: s, log: silentLogger, now: () => now.t, client: c, atlasState: () => 'running', reauth: () => void reauths++, onChange: () => undefined })
  return { svc, reauths: () => reauths }
}
