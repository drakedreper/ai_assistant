import { describe, expect, it } from 'vitest'
import type { FinanceSnapshot, Money, Snapshot, ToolBinding } from '@ai-assistant/shared'
import { buildSnapshot } from '@ai-assistant/shared/fixtures'
import { cloudNote, createMockToolBindings, toolLabel } from '../src'
import { NOW } from './helpers'

/**
 * Wave 0b (plan phase 3), the finance (P3) block of tools-mock: the finance handlers read snap.finance, so they are the ONE
 * binding per finance tool once the snapshot carries Atlas data. They must be currency-aware (Atlas is NOK) and
 * finance_holdings reads snap.finance.holdings.
 */

const base = buildSnapshot(NOW)

function tools(finance: Partial<FinanceSnapshot>): Record<string, ToolBinding> {
  const snap: Snapshot = { ...base, finance: { ...base.finance, ...finance } }
  return Object.fromEntries(createMockToolBindings({ now: () => NOW, snapshot: snap }).map((b) => [b.spec.name, b]))
}

const in$ = (currency: string) => (m: Money): Money => ({ ...m, currency })

/** The sample finance with every amount re-labelled in `currency` (the same minor units). */
function relabel(currency: string): Partial<FinanceSnapshot> {
  const f = base.finance
  const c = in$(currency)
  return {
    baseCurrency: currency,
    connected: true,
    accounts: f.accounts.map((a) => ({ ...a, currency })),
    balances: f.balances.map((b) => ({ ...b, current: c(b.current), ...(b.available ? { available: c(b.available) } : {}), ...(b.previous ? { previous: c(b.previous) } : {}) })),
    budget: f.budget.map((b) => ({ ...b, planned: c(b.planned), actual: c(b.actual), remaining: c(b.remaining) })),
    netWorth: f.netWorth.map((p) => ({ ...p, assets: c(p.assets), liabilities: c(p.liabilities), net: c(p.net) })),
    upcomingBills: f.upcomingBills.map((b) => ({ ...b, expected: c(b.expected) })),
    recentTransactions: f.recentTransactions.map((t) => ({ ...t, amount: c(t.amount) })),
  }
}

const nok = (amountMinor: string): Money => ({ amountMinor, currency: 'NOK' })

describe('finance (P3): currency-aware', () => {
  it('NOK amounts are never shown as dollars: summary and transactions', async () => {
    const t = tools({ ...relabel('NOK'), independence: undefined })
    const s = (await t.finance_summary!.handler({})).text
    expect(s).toMatch(/Checking: NOK 3,846\.20/)
    expect(s).toMatch(/Credit cards: -NOK 1,284\.30/)
    expect(s).toMatch(/Budget 2026-11: planned NOK 2,650\.00, spent NOK 2,424\.00, remaining NOK 226\.00/)
    expect(s).not.toContain('$')
    const tx = (await t.finance_transactions!.handler({ limit: 100 })).text
    expect(tx).toMatch(/\| Cloud Host \| Tools and cloud \| -NOK 12\.00 \| checking$/m)
    expect(tx).not.toContain('$')
  })

  it('a zero-decimal currency gets no decimals, and a three-decimal one three', async () => {
    const jpy = (await tools(relabel('JPY')).finance_summary!.handler({})).text
    expect(jpy).toMatch(/Checking: JPY 384,620 /)
    const kwd = (await tools(relabel('KWD')).finance_summary!.handler({})).text
    expect(kwd).toMatch(/Checking: KWD 384\.620 /)
  })

  it('sums use the base currency (USD when absent, as the sample is)', async () => {
    const s = (await tools({}).finance_summary!.handler({})).text
    expect(s).toMatch(/Checking: \$3,846\.20/)
  })

  it('a net-only point shows the net worth alone, never a made-up assets/liabilities split', async () => {
    const s = (await tools({ netWorth: [{ date: '2026-11-01', assets: nok('500000'), liabilities: nok('0'), net: nok('500000'), netOnly: true }] }).finance_summary!.handler({})).text
    expect(s).toMatch(/^Net worth: NOK 5,000\.00$/m)
    expect(s).not.toMatch(/assets|liabilities/)
  })

  it('no bills from the source: says so, instead of listing none silently', async () => {
    const s = (await tools({ upcomingBills: [], capabilities: { bills: false } }).finance_summary!.handler({})).text
    expect(s).toContain('Upcoming bills: not available from this source.')
  })

  it('stale numbers are labelled as the last ones read', async () => {
    const s = (await tools({ source: { state: 'stale', updatedAt: '2026-11-30T08:15:00Z', error: 'Atlas did not answer' } }).finance_summary!.handler({})).text
    expect(s).toMatch(/last numbers read from Atlas \(2026-11-30 08:15\); the latest refresh failed/)
    expect(s).not.toContain('Atlas did not answer')
  })
})

describe('finance (P3): the live finance source (main.ts passes the money feature)', () => {
  it('the finance tools read the source while it has data, and the snapshot (samples) when it has none or throws', async () => {
    let live: FinanceSnapshot | undefined
    let throws = false
    const by = Object.fromEntries(
      createMockToolBindings({
        now: () => NOW,
        snapshot: base,
        finance: () => {
          if (throws) throw new Error('money feature broke')
          return live
        },
      }).map((b) => [b.spec.name, b]),
    )
    expect((await by.finance_summary!.handler({})).text).toMatch(/Mock data: Atlas is not connected/)
    live = { ...base.finance, ...relabel('NOK'), holdings: [{ symbol: 'EQNR', name: 'Equinor', quantity: 1, price: nok('100'), marketValue: nok('100'), costBasis: nok('50'), gain: nok('50'), gainPct: 100, currency: 'NOK', asOf: '2026-11-28' }] }
    expect((await by.finance_summary!.handler({})).text).toMatch(/^Finance summary \(aggregates only\):\nBalances by kind:\n- Checking: NOK 3,846\.20/)
    expect((await by.finance_holdings!.handler({})).text).toContain('- EQNR | Equinor | 1 | value NOK 1.00')
    expect((await by.finance_transactions!.handler({})).text).toContain('-NOK 12.00')
    throws = true
    expect((await by.finance_summary!.handler({})).text).toMatch(/Mock data: Atlas is not connected/)
    expect((await by.finance_holdings!.handler({})).isError).toBeFalsy()
  })
})

describe('finance_holdings (P3)', () => {
  const h = (symbol: string, value: string, extra: Partial<NonNullable<FinanceSnapshot['holdings']>[number]> = {}) => ({
    symbol,
    name: `${symbol} Corp`,
    quantity: 10,
    price: nok('10000'),
    marketValue: nok(value),
    costBasis: nok('50000'),
    gain: nok(String(Number(value) - 50000)),
    gainPct: ((Number(value) - 50000) / 50000) * 100,
    currency: 'NOK',
    asOf: '2026-11-28',
    ...extra,
  })

  it('without holdings in the data it answers plainly (no error)', async () => {
    const r = await tools({}).finance_holdings!.handler({})
    expect(r.isError).toBeFalsy()
    expect(r.text).toMatch(/No investment positions in this data \(mock data: Atlas is not connected\)/)
  })

  it('lists positions by value, audited, with gain against cost; filters by symbol and honours the limit', async () => {
    const t = tools({ connected: true, baseCurrency: 'NOK', holdings: [h('AAA', '60000'), h('BBB', '90000'), h('CCC', '40000')] })
    const all = (await t.finance_holdings!.handler({})).text
    expect(all).toMatch(/^AUDITED READ: investment positions/)
    const rows = all.split('\n').filter((l) => l.startsWith('- '))
    expect(rows.map((r) => r.slice(2, 5))).toEqual(['BBB', 'AAA', 'CCC'])
    expect(rows[0]).toBe('- BBB | BBB Corp | 10 | value NOK 900.00 | gain NOK 400.00 (+80.0%) | as of 2026-11-28')
    expect(rows[2]).toContain('gain -NOK 100.00 (-20.0%)')
    const one = (await t.finance_holdings!.handler({ symbol: 'aaa' })).text
    expect(one.split('\n').filter((l) => l.startsWith('- '))).toHaveLength(1)
    expect((await t.finance_holdings!.handler({ limit: 2 })).text.split('\n').filter((l) => l.startsWith('- '))).toHaveLength(2)
    expect((await t.finance_holdings!.handler({ symbol: 'ZZZ' })).text).toMatch(/^No position in ZZZ/)
    expect((await t.finance_holdings!.handler({ limit: 99 })).isError).toBe(true)
  })

  it('has a chip label and an audit note of what reaches the model', () => {
    expect(toolLabel('finance_holdings', {}, 'running')).toBe('checking your positions')
    expect(toolLabel('finance_holdings', {})).toBe('checked your positions')
    expect(cloudNote('finance_holdings')).toMatch(/no account numbers/)
  })

  it('money movement stays locked next to it', async () => {
    const r = await tools({ holdings: [h('AAA', '1')] }).finance_move_money!.handler({ amount: 1 })
    expect(r.isError).toBe(true)
    expect(r.text).toMatch(/^Locked/)
  })
})
