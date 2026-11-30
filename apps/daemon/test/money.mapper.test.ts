import { describe, expect, it } from 'vitest'
import { FinanceSnapshot, minorToMajor } from '@ai-assistant/shared'
import { buildSnapshot } from '@ai-assistant/shared/fixtures'
import { mapAtlas, mapBudget, mapHoldings, mapNetWorth, mapTransactions, toMinor, type AtlasBundle } from '../src/money/mapper'
import { fixture } from './money.fakes'

/** The mapper's contract tests on the recorded synthetic Atlas fixtures (ADR 0013, amending ADR 0007 decision 6). */

const bundle = (): AtlasBundle => ({
  dashboard: fixture('dashboard.json'),
  accounts: fixture('accounts.json'),
  summary: fixture('investments-summary.json'),
  holdings: fixture('holdings.json'),
  transactions: fixture('transactions.json'),
  budgets: fixture('budgets-2026-11.json'),
  cashflow: fixture('reports-cashflow-6.json'),
  networth: fixture('reports-networth-12.json'),
  categories: fixture('categories.json'),
  connections: fixture('connections.json'),
})
const now = new Date('2026-11-30T09:00:00.000Z')

describe('toMinor', () => {
  it('rounds float noise half away from zero, per currency', () => {
    expect(toMinor(0.145, 'NOK')).toBe('15')
    expect(toMinor(-0.145, 'NOK')).toBe('-15')
    expect(toMinor(1.005, 'USD')).toBe('101')
    expect(toMinor(26153.86, 'NOK')).toBe('2615386')
    expect(toMinor(0.1 + 0.2, 'EUR')).toBe('30')
    expect(toMinor(1234.5, 'JPY')).toBe('1235')
    expect(toMinor(1.2345, 'KWD')).toBe('1235')
    expect(toMinor(-0.001, 'NOK')).toBe('0')
    expect(toMinor(Number.NaN, 'NOK')).toBe('0')
  })
})

describe('mapAtlas on the fixtures', () => {
  const snap = mapAtlas(bundle(), { now })

  it('parses as a FinanceSnapshot, live, in NOK, with no bills, no plan and no insight', () => {
    expect(FinanceSnapshot.safeParse(snap).success).toBe(true)
    expect(snap).toMatchObject({ connected: true, contractVersion: '0.1', baseCurrency: 'NOK', upcomingBills: [], capabilities: { bills: false }, source: { state: 'live', updatedAt: now.toISOString(), atlasState: 'running' } })
    expect(snap.independence).toBeUndefined()
    expect(snap.insight).toBeUndefined()
  })

  it('accounts: kinds mapped, liabilities flagged, EUR kept in EUR, no account_number or notes anywhere', () => {
    expect(snap.accounts).toHaveLength(6)
    const byName = new Map(snap.accounts.map((a) => [a.name, a]))
    expect(byName.get('Home Loan')).toMatchObject({ kind: 'loan', isLiability: true })
    expect(byName.get('Index Brokerage')).toMatchObject({ kind: 'investment', isLiability: false })
    expect(byName.get('Travel Euro Account')).toMatchObject({ currency: 'EUR' })
    const loan = snap.balances.find((b) => b.accountId === byName.get('Home Loan')?.id)
    expect(loan?.current).toEqual({ amountMinor: '-185000000', currency: 'NOK' })
    const json = JSON.stringify(snap)
    expect(json).not.toMatch(/account_number|accountNumber|inbox_folder|notes|sha256|eur-statement/)
  })

  it('net worth: history points are net only, the latest has the dashboard split', () => {
    const last = snap.netWorth.at(-1)
    expect(last).toEqual({ date: '2026-11-01', assets: { amountMinor: '42840534', currency: 'NOK' }, liabilities: { amountMinor: '-185000000', currency: 'NOK' }, net: { amountMinor: '-142159466', currency: 'NOK' } })
    const earlier = snap.netWorth.slice(0, -1)
    expect(earlier.length).toBe(11)
    expect(earlier.every((p) => p.netOnly === true && p.liabilities.amountMinor === '0' && p.assets.amountMinor === p.net.amountMinor)).toBe(true)
  })

  it('holdings: per symbol in the base currency, price = value / quantity, as-of from the holdings', () => {
    const aapl = snap.holdings?.find((h) => h.symbol === 'AAPL')
    expect(aapl).toMatchObject({ currency: 'NOK', quantity: 20, marketValue: { amountMinor: '5046700', currency: 'NOK' }, costBasis: { amountMinor: '3706000', currency: 'NOK' }, asOf: '2026-11-27' })
    expect(minorToMajor(aapl!.price.amountMinor, 'NOK')).toBeCloseTo(2523.35, 2)
    expect(snap.holdings?.map((h) => h.symbol)).toEqual(['BTC', 'AAPL', 'GEQX'])
  })

  it('budget: envelopes with money only; spend is positive actual; Atlas available is remaining', () => {
    expect(snap.budget.length).toBeGreaterThan(5)
    expect(snap.budget.every((b) => b.period === '2026-11')).toBe(true)
    const names = new Map(snap.categories.map((c) => [c.id, c.name]))
    const rent = snap.budget.find((b) => names.get(b.categoryId) === 'Rent & housing fees')
    expect(rent).toMatchObject({ planned: { amountMinor: '1390000' }, actual: { amountMinor: '1390000' } })
  })

  it('cash flow: 6 months oldest first, expenses negative', () => {
    expect(snap.cashFlow?.map((p) => p.month)).toEqual(['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11'])
    expect(snap.cashFlow?.[0]).toEqual({ month: '2026-06', income: { amountMinor: '4850000', currency: 'NOK' }, expenses: { amountMinor: '-2636700', currency: 'NOK' } })
  })

  it('transactions: at most 50, newest first, noon UTC on the Atlas date', () => {
    expect(snap.recentTransactions.length).toBeLessThanOrEqual(50)
    const dates = snap.recentTransactions.map((t) => t.postedAt)
    expect([...dates].sort().reverse()).toEqual(dates)
    expect(dates[0]).toMatch(/T12:00:00Z$/)
    expect(mapTransactions(fixture('transactions.json'), 'NOK', 10)).toHaveLength(10)
  })

  it('categories: Atlas savings become expense + savings (no widened enum)', () => {
    const atlasSavings = (fixture('categories.json') as Array<{ kind: string }>).filter((c) => c.kind === 'savings').length
    expect(snap.categories.filter((c) => c.savings).length).toBe(atlasSavings)
    expect(snap.categories.every((c) => ['income', 'expense', 'transfer'].includes(c.kind))).toBe(true)
  })

  it('no sample fixture id or text leaks into a live snapshot', () => {
    const sample = buildSnapshot(now).finance
    const ids = [...sample.accounts.map((a) => a.id), ...sample.categories.map((c) => c.id), ...sample.recentTransactions.map((t) => t.id)]
    const json = JSON.stringify(snap)
    for (const id of ids) expect(json, id).not.toContain(`"${id}"`)
    if (sample.insight) expect(json).not.toContain(sample.insight.body.slice(0, 30))
  })
})

describe('tolerant of odd input', () => {
  it('a row of the wrong type is dropped, not the snapshot; unknown fields are ignored', () => {
    const b = bundle()
    b.accounts = [...(b.accounts as unknown[]), { id: 'x y', name: 5 }, { id: 99, name: 'Extra', type: 'mystery', currency: 'jpy', balance: 1234.5, account_number: '1234.56.78901', notes: 'private note', surprise: { deep: true } }]
    const snap = mapAtlas(b, { now })
    const extra = snap.accounts.find((a) => a.name === 'Extra')
    expect(extra).toMatchObject({ kind: 'other', currency: 'JPY' })
    expect(snap.balances.find((x) => x.accountId === extra?.id)?.current).toEqual({ amountMinor: '1235', currency: 'JPY' })
    expect(JSON.stringify(snap)).not.toMatch(/1234\.56\.78901|private note|surprise/)
  })

  it('empty Atlas (a fresh install) still gives a valid snapshot', () => {
    const snap = mapAtlas({ dashboard: { base_currency: 'NOK' }, accounts: [], summary: [], holdings: [], transactions: [], budgets: { month: '2026-11', rows: [] }, cashflow: { rows: [] }, networth: { points: [] }, categories: [], connections: { connections: [] } }, { now })
    expect(FinanceSnapshot.safeParse(snap).success).toBe(true)
    expect(snap.netWorth).toEqual([])
  })

  it('pieces: networth without a dashboard stays net only; a budget without month is empty; holdings without as_of use today', () => {
    expect(mapNetWorth({ points: [{ month: '2026-10', value: 1.005 }] }, undefined, 'USD')).toEqual([{ date: '2026-10-01', assets: { amountMinor: '101', currency: 'USD' }, liabilities: { amountMinor: '0', currency: 'USD' }, net: { amountMinor: '101', currency: 'USD' }, netOnly: true }])
    expect(mapBudget({ rows: [{ category_id: 1, assigned: 5 }] }, 'NOK')).toEqual([])
    expect(mapHoldings([{ symbol: 'X', quantity: 2, market_value: 10, base_currency: 'NOK' }], [], 'NOK', '2026-11-30')[0]?.asOf).toBe('2026-11-30')
  })

  it('IBKR freshness comes from the ibkr connection, one line, capped', () => {
    const b = bundle()
    b.connections = { connections: [{ provider: 'ibkr', status: 'error', last_sync_at: '2026-11-29T06:00:00', last_error: 'Flex\nthrottled 1018 '.repeat(40) }] }
    const snap = mapAtlas(b, { now })
    expect(snap.ibkr?.status).toBe('error')
    expect(snap.ibkr?.error?.length).toBeLessThanOrEqual(300)
    expect(snap.ibkr?.error).not.toContain('\n')
  })

  it('IBKR last_error never reaches the snapshot as text: a URL with the Flex token becomes a fixed line', () => {
    const mapped = (e: unknown) => {
      const b = bundle()
      b.connections = { connections: [{ provider: 'ibkr', status: 'error', last_error: e }] }
      return mapAtlas(b, { now }).ibkr?.error
    }
    const leak = mapped('Client error 400 for url https://ndcdyn.interactivebrokers.com/Universal/servlet/FlexStatementService.SendRequest?t=SECRET123&q=987&v=3')
    expect(leak).toBeDefined()
    expect(leak).not.toMatch(/SECRET123|https?:|SendRequest|987/)
    expect(mapped('401 Unauthorized token=SECRET123')).toMatch(/refused the sign-in/)
    expect(mapped('Flex throttled 1018')).toMatch(/limiting/)
    expect(mapped('ConnectTimeout: timed out')).toMatch(/could not reach/)
    expect(mapped('weird SECRET123')).toBe('The IBKR sync failed (see Atlas)')
    expect(mapped('   ')).toBeUndefined()
    expect(mapped(42)).toBeUndefined()
  })
})
