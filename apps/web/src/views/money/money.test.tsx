import { buildSnapshot } from '@ai-assistant/shared/fixtures'
import type { FinanceSnapshot, Holding, Snapshot } from '@ai-assistant/shared'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { MoneyView } from '.'
import { AtlasSectionView } from './components/AtlasSection'
import { BillsCard } from './components/BillsCard'
import { MoneyStatusBanner } from './components/MockBanner'
import { NetWorthCard } from './components/NetWorthCard'
import { PortfolioCard, holdingTotals } from './components/PortfolioCard'
import { bannerModel, financeCurrency, fmt, fmtK, fmtWhole } from './lib'

/** Phase 3 web: the Money tab on Atlas-shaped data (NOK, net-only history, holdings), the status banner states, no USD anywhere. */

const base = buildSnapshot(new Date('2026-11-30T10:00:00.000Z'))
let current: Snapshot = base

vi.mock('../../state/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../state/store')>()),
  useSnap: <T,>(selector: (d: Snapshot) => T) => selector(current),
}))

const nok = (n: number) => ({ amountMinor: String(Math.round(n * 100)), currency: 'NOK' })

/** The sample finance with every amount turned into NOK, the way Atlas's mapper sends a Norwegian user's numbers. */
function nokFinance(extra: Partial<FinanceSnapshot> = {}): FinanceSnapshot {
  const f = JSON.parse(JSON.stringify(base.finance).replaceAll('"currency":"USD"', '"currency":"NOK"')) as FinanceSnapshot
  return { ...f, baseCurrency: 'NOK', ...extra }
}

const holding = (symbol: string, value: number, gain: number, currency = 'NOK'): Holding => ({
  symbol,
  name: `${symbol} Inc`,
  quantity: 10,
  price: { amountMinor: String(Math.round((value / 10) * 100)), currency },
  marketValue: { amountMinor: String(Math.round(value * 100)), currency },
  costBasis: { amountMinor: String(Math.round((value - gain) * 100)), currency },
  gain: { amountMinor: String(Math.round(gain * 100)), currency },
  gainPct: (gain / (value - gain)) * 100,
  currency,
  asOf: '2026-11-27',
})

function renderView(f: FinanceSnapshot, settings?: Snapshot['settings']['money']): string {
  current = { ...base, finance: f, settings: { ...base.settings, ...(settings ? { money: settings } : {}) } }
  return renderToStaticMarkup(<MoneyView />)
}

describe('money formatting follows the snapshot currency, never a hard-coded USD', () => {
  it('fmt, fmtWhole and fmtK take the currency', () => {
    expect(fmt(1234.5, { currency: 'NOK' })).toMatch(/^NOK 1\D?234\D50$/)
    expect(fmt(-12, { currency: 'JPY' })).toMatch(/^-JPY 12$/)
    expect(fmtWhole(1234.4, { currency: 'NOK' })).toMatch(/^NOK 1\D?234$/)
    expect(fmtWhole(-1234, { currency: 'NOK', sign: true })).toMatch(/^-NOK 1\D?234$/)
    expect(fmtK(44_800, 'NOK')).toBe('NOK 45k')
    expect(fmtK(1_250_000, 'NOK')).toBe('NOK 1.3M')
    expect(fmtK(4_800, 'USD')).toBe('$4.8k')
    expect(fmt(5, {})).toMatch(/^\$5\D00$/) // the sample default stays USD
    expect(fmtWhole(1234)).toMatch(/^\$1\D?234$/)
  })

  it('financeCurrency prefers the base currency, then net worth, then the first account', () => {
    const f = nokFinance()
    expect(financeCurrency(f)).toBe('NOK')
    expect(financeCurrency({ ...f, baseCurrency: 'EUR' })).toBe('EUR')
    expect(financeCurrency({ ...f, baseCurrency: undefined })).toBe('NOK')
    expect(financeCurrency({ ...f, baseCurrency: undefined, netWorth: [] })).toBe('NOK')
    expect(financeCurrency({ baseCurrency: undefined, netWorth: [], accounts: [] })).toBe('USD')
  })

  it('a NOK snapshot renders the whole Money tab without one dollar sign', () => {
    const html = renderView(nokFinance())
    expect(html).toContain('NOK')
    expect(html.match(/.{0,50}\$.{0,30}/g)).toBeNull()
  })

  it('the sample snapshot still reads in dollars', () => {
    expect(renderView(base.finance)).toContain('$')
  })
})

describe('net worth with netOnly points', () => {
  it('shows the net and hides the assets and liabilities split', () => {
    const f = nokFinance()
    const netOnly = f.netWorth.map((p) => ({ ...p, assets: p.net, liabilities: nok(0), netOnly: true }))
    const html = renderToStaticMarkup(<NetWorthCard series={netOnly} accountCount={3} currency="NOK" />)
    expect(html).toContain('Net worth')
    expect(html).not.toContain('Assets')
    expect(html).not.toContain('Liabilities')
  })

  it('shows the split when the history has it', () => {
    const f = nokFinance()
    const html = renderToStaticMarkup(<NetWorthCard series={f.netWorth} accountCount={3} currency="NOK" />)
    expect(html).toContain('Assets')
    expect(html).toContain('Liabilities')
  })
})

describe('live data never shows the sample story', () => {
  it('drops insight and independence from a live or stale snapshot, keeps them for the sample', () => {
    expect(base.finance.insight).toBeDefined()
    expect(base.finance.independence).toBeDefined()
    const sample = renderView(base.finance)
    expect(sample).toContain('Financial independence')
    const live = renderView(nokFinance({ source: { state: 'live', updatedAt: '2026-11-30T09:59:00.000Z', atlasState: 'running' } }))
    expect(live).not.toContain('Financial independence')
    expect(live).not.toContain(base.finance.insight?.body.slice(0, 40) ?? 'x-never')
    const stale = renderView(nokFinance({ source: { state: 'stale', error: 'Atlas did not answer', atlasState: 'running' } }))
    expect(stale).not.toContain('Financial independence')
  })

  it('shows the Atlas section and the portfolio only with Atlas data', () => {
    const live = renderView(nokFinance({ source: { state: 'live', atlasState: 'running' }, holdings: [holding('AAPL', 5000, 500)], capabilities: { bills: false, holdings: true } }))
    expect(live).toContain('Portfolio')
    expect(live).toContain('AAPL')
    expect(live).toContain('Open Atlas in a new tab')
    const sample = renderView(base.finance)
    expect(sample).not.toContain('Portfolio')
    expect(sample).not.toContain('Open Atlas in a new tab')
  })

  it('bills: "not available from Atlas" when the source has none, "Nothing due" when it has bills but none are due', () => {
    const unavailable = renderView(nokFinance({ upcomingBills: [], capabilities: { bills: false }, source: { state: 'live', atlasState: 'running' } }))
    expect(unavailable).toContain('Not available from Atlas')
    expect(unavailable).not.toContain('Nothing due')
    const none = renderToStaticMarkup(<BillsCard bills={[]} />)
    expect(none).toContain('Nothing due')
    expect(none).not.toContain('Not available from Atlas')
  })

  it('hides the budget and cash flow cards when the source says it has none', () => {
    const f = nokFinance({ source: { state: 'live', atlasState: 'running' }, capabilities: { bills: false, budget: false, cashFlow: false } })
    const html = renderView(f)
    expect(html).not.toContain('planned against actual')
    expect(html).not.toContain('Income vs spending')
    expect(renderView(nokFinance())).toContain('Income vs spending')
  })
})

describe('Portfolio card', () => {
  it('lists positions with value and P&L, biggest first, and totals per currency', () => {
    const hs = [holding('SMALL', 1000, -100), holding('BIG', 9000, 900), holding('USDX', 2000, 200, 'USD')]
    const html = renderToStaticMarkup(<PortfolioCard holdings={hs} ibkr={{ lastSyncAt: '2026-11-30T08:00:00.000Z', status: 'ok' }} />)
    expect(html.indexOf('BIG')).toBeLessThan(html.indexOf('SMALL'))
    expect(html).toContain('NOK 900.00')
    expect(html).toContain('(+11.1%)')
    expect(html).toContain('(-9.1%)')
    expect(html).toContain('3 positions')
    expect(html).toContain('IBKR synced')
    // data-sensitive so Guest mode blurs the values
    expect(html).toContain('data-sensitive')
    expect(holdingTotals(hs)).toEqual([
      expect.objectContaining({ currency: 'NOK', value: 10000, gain: 800, count: 2 }),
      expect.objectContaining({ currency: 'USD', value: 2000, gain: 200, count: 1 }),
    ])
  })

  it('says so with no positions and shows an IBKR error', () => {
    const empty = renderToStaticMarkup(<PortfolioCard holdings={[]} />)
    expect(empty).toContain('No positions')
    const err = renderToStaticMarkup(<PortfolioCard holdings={[holding('A', 100, 10)]} ibkr={{ error: 'Flex token expired' }} />)
    expect(err).toContain('IBKR sync problem: Flex token expired')
  })
})

describe('Atlas section', () => {
  const now = new Date('2026-11-30T10:00:00.000Z')
  const render = (f: Parameters<typeof AtlasSectionView>[0]['f'], busy: 'open' | 'refresh' | null = null) =>
    renderToStaticMarkup(<AtlasSectionView f={f} now={now} busy={busy} error={null} onOpen={() => undefined} onRefresh={() => undefined} />)
  const buttons = (h: string) => h.match(/<button[^>]*>/g) ?? []

  it('open and refresh are enabled only while Atlas runs', () => {
    const running = render({ source: { state: 'live', atlasState: 'running' } })
    expect(buttons(running).some((b) => b.includes('disabled=""'))).toBe(false)
    const handedBack = render({ source: { state: 'stale', atlasState: 'off' } })
    expect(buttons(handedBack).every((b) => b.includes('disabled=""'))).toBe(true)
  })

  it('reports the IBKR import and what Atlas lacks', () => {
    const html = render({ source: { state: 'live', atlasState: 'running' }, ibkr: { lastSyncAt: '2026-11-30T08:00:00.000Z', status: 'ok' }, capabilities: { bills: false } })
    expect(html).toContain('2 h ago, ok')
    expect(html).toContain('Atlas does not provide bills')
  })
})

describe('status banner states', () => {
  const money = (state: 'off' | 'starting' | 'running' | 'atlas_open' | 'failed', enabled = true, extra = {}) => ({ enabled, state, atlasHomeOk: true, ...extra })

  it('maps every state to a badge and the right buttons', () => {
    const table: Array<[string, ReturnType<typeof bannerModel>, string, string[]]> = [
      ['no phase 3', bannerModel(undefined, undefined, false), 'Sample', []],
      ['live', bannerModel({ state: 'live', atlasState: 'running' }, money('running'), true), 'Live (Atlas)', ['open', 'handback']],
      ['stale, running', bannerModel({ state: 'stale', atlasState: 'running', error: 'x' }, money('running'), true), 'Stale', ['open', 'handback']],
      ['stale, atlas open', bannerModel({ state: 'stale', atlasState: 'atlas_open' }, money('atlas_open'), true), 'Stale', ['start']],
      ['stale, handed back', bannerModel({ state: 'stale', atlasState: 'off' }, money('off', false), true), 'Stale', ['start']],
      ['sample, atlas.exe open', bannerModel({ state: 'sample', atlasState: 'atlas_open' }, money('atlas_open'), false), 'Sample', ['start', 'off']],
      ['sample, starting', bannerModel({ state: 'sample', atlasState: 'starting' }, money('starting'), false), 'Sample', ['off']],
      ['sample, failed', bannerModel({ state: 'sample', atlasState: 'failed' }, money('failed', true, { lastError: 'boom' }), false), 'Sample', ['start', 'off']],
      ['sample, off', bannerModel({ state: 'sample' }, money('off', false), false), 'Sample', ['start']],
      ['not set up', bannerModel({ state: 'sample' }, money('off', false, { atlasHomeOk: false }), false), 'Sample', []],
    ]
    for (const [name, m, badge, actions] of table) {
      expect(m.badge, name).toBe(badge)
      expect(m.actions, name).toEqual(actions)
    }
    expect(bannerModel({ state: 'live' }, money('running'), true).tone).toBe('ok')
    expect(bannerModel({ state: 'sample', atlasState: 'failed' }, money('failed'), false).tone).toBe('bad')
  })

  it('Atlas.exe open tells the owner to close it; a failure shows the reason', () => {
    expect(bannerModel({ state: 'sample', atlasState: 'atlas_open' }, money('atlas_open'), false).body).toContain('Close Atlas.exe')
    expect(bannerModel({ state: 'sample', atlasState: 'failed' }, money('failed', true, { lastError: 'Atlas exited early' }), false).body).toContain('Atlas exited early')
    expect(bannerModel({ state: 'stale', error: 'Atlas did not answer', atlasState: 'running' }, money('running'), true).body).toContain('Atlas did not answer')
  })

  it('renders the labelled buttons and disables them while busy', () => {
    const model = bannerModel({ state: 'live', atlasState: 'running' }, money('running'), true)
    const html = renderToStaticMarkup(<MoneyStatusBanner model={model} contractVersion="0.1" busy={null} error={null} onAction={() => undefined} />)
    expect(html).toContain('Open Atlas in a new tab')
    expect(html).toContain('Hand back to Atlas')
    expect(html).toContain('Live (Atlas)')
    expect(html).not.toContain('>Start<')
    const busy = renderToStaticMarkup(<MoneyStatusBanner model={model} contractVersion="0.1" busy="open" error="Atlas is not running." onAction={() => undefined} />)
    const actionButtons = busy.match(/<button[^>]*data-action[^>]*>/g) ?? []
    expect(actionButtons.length).toBe(2)
    for (const b of actionButtons) expect(b).toContain('disabled')
    expect(busy).toContain('Atlas is not running.')
  })

  it('the full view puts the banner for the reported state on screen', () => {
    const html = renderView(nokFinance({ source: { state: 'sample', atlasState: 'atlas_open' } }), { enabled: true, state: 'atlas_open', atlasHomeOk: true })
    expect(html).toContain('Atlas.exe is open')
    expect(html).toContain('data-action="start"')
    const live = renderView(nokFinance({ source: { state: 'live', atlasState: 'running' } }), { enabled: true, state: 'running', atlasHomeOk: true })
    expect(live).toContain('data-banner="Live (Atlas)"')
    expect(live).toContain('data-action="handback"')
  })
})
