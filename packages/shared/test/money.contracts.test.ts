import { describe, expect, it } from 'vitest'
import { buildSnapshot } from '../src/fixtures'
import {
  AtlasOpenResponse,
  Category,
  DAEMON_ROUTE_GROUPS,
  DaemonRoutes,
  FinanceSnapshot,
  IntegrationStatus,
  MarketQuote,
  MoneyRoutes,
  MoneySettings,
  MoneySettingsPatch,
  MoneyStatus,
  NetWorthPoint,
  SettingsSnapshot,
  TOOL_SURFACE,
  WorldSourceState,
  minorDigits,
  minorToMajor,
} from '../src'

/** Wave 0b (plan phase 3): the Money contracts. Every change is additive; no enum is widened. */

const snap = buildSnapshot(new Date('2026-11-30T10:00:00.000Z'))

describe('minorDigits (one helper for every reader of amountMinor)', () => {
  it('knows the currencies Atlas and the samples use, and the odd ones', () => {
    expect(minorDigits('NOK')).toBe(2)
    expect(minorDigits('USD')).toBe(2)
    expect(minorDigits('EUR')).toBe(2)
    expect(minorDigits('JPY')).toBe(0)
    expect(minorDigits('KWD')).toBe(3)
    expect(minorDigits('nok')).toBe(2)
  })

  it('is a fixed ISO 4217 table: the whole table, and no Intl lookup (a runtime with broken Intl data agrees)', () => {
    const real = Intl.NumberFormat
    Intl.NumberFormat = function () {
      throw new Error('Intl must not be consulted')
    } as unknown as typeof Intl.NumberFormat
    try {
      for (const c of ['JPY', 'KRW', 'ISK', 'CLP', 'VND', 'UGX', 'XAF', 'XOF', 'PYG', 'RWF', 'KMF', 'GNF', 'DJF', 'BIF', 'VUV', 'XPF']) expect(minorDigits(c), c).toBe(0)
      for (const c of ['KWD', 'BHD', 'OMR', 'JOD', 'TND', 'LYD', 'IQD']) expect(minorDigits(c), c).toBe(3)
      for (const c of ['USD', 'NOK', 'EUR', 'GBP', 'CHF']) expect(minorDigits(c), c).toBe(2)
    } finally {
      Intl.NumberFormat = real
    }
  })

  it('falls back to 2 for anything that is not a currency code', () => {
    for (const bad of ['', 'US', 'DOLLARS', '12$', 'ZZZ']) expect(minorDigits(bad), bad).toBe(2)
  })

  it('minorToMajor divides by the currency, never by a fixed 100', () => {
    expect(minorToMajor('123456', 'NOK')).toBe(1234.56)
    expect(minorToMajor('1234', 'JPY')).toBe(1234)
    expect(minorToMajor('-1500', 'KWD')).toBe(-1.5)
    expect(minorToMajor('12.5', 'USD')).toBeNaN()
  })
})

describe('money routes', () => {
  it('are their own group, spread into DaemonRoutes, and cookie routes under /api (never /api/auth)', () => {
    expect(DAEMON_ROUTE_GROUPS.money).toBe(MoneyRoutes)
    expect(Object.keys(MoneyRoutes).sort()).toEqual(['atlasOpen', 'moneyHandBack', 'moneyRefresh', 'moneySettings', 'moneyStart', 'moneyStatus'])
    for (const [k, p] of Object.entries(MoneyRoutes)) {
      expect((DaemonRoutes as Record<string, unknown>)[k]).toBe(p)
      expect(p).toMatch(/^\/api\/money\//)
    }
  })

  it('the settings route takes { enabled } and nothing else: ATLAS_HOME can never be set over HTTP', () => {
    expect(MoneySettingsPatch.safeParse({ enabled: true }).success).toBe(true)
    for (const bad of [{}, { enabled: 'yes' }, { enabled: true, atlasHome: 'C:\\evil' }, { enabled: true, ATLAS_HOME: 'C:\\x' }, { enabled: false, dataDir: '/tmp' }, { enabled: true, port: 1 }]) {
      expect(MoneySettingsPatch.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
    }
  })

  it('the Atlas address is plain http on 127.0.0.1 with a port, nothing else', () => {
    expect(AtlasOpenResponse.safeParse({ url: 'http://127.0.0.1:51234/__desktop_auth?token=abc' }).success).toBe(true)
    for (const url of ['https://127.0.0.1:5000/', 'http://localhost:5000/', 'http://127.0.0.1/', 'http://127.0.0.1.evil.com:80/', 'javascript:alert(1)', 'http://10.0.0.1:5000/']) {
      expect(AtlasOpenResponse.safeParse({ url }).success, url).toBe(false)
    }
  })

  it('status parses the off state', () => {
    expect(MoneyStatus.parse({ enabled: false, state: 'off', atlasHomeOk: false }).state).toBe('off')
    expect(MoneyStatus.safeParse({ enabled: false, state: 'live', atlasHomeOk: false }).success).toBe(false)
  })
})

describe('FinanceSnapshot (additive phase 3 fields)', () => {
  it('the sample still parses and has none of the new fields; contractVersion stays 0.1', () => {
    const f = FinanceSnapshot.parse(snap.finance)
    expect(f.contractVersion).toBe('0.1')
    for (const k of ['source', 'baseCurrency', 'holdings', 'ibkr', 'capabilities'] as const) expect(k in snap.finance, k).toBe(false)
    expect(FinanceSnapshot.safeParse({ ...snap.finance, contractVersion: '0.2' }).success).toBe(false)
  })

  it('a live Atlas-shaped snapshot parses: NOK, holdings, netOnly points, no bills, savings flag', () => {
    const nok = (n: string) => ({ amountMinor: n, currency: 'NOK' })
    const live = {
      ...snap.finance,
      connected: true,
      independence: undefined,
      insight: undefined,
      upcomingBills: [],
      netWorth: [{ date: '2026-11-01', assets: nok('100000'), liabilities: nok('0'), net: nok('100000'), netOnly: true }],
      categories: [{ id: 'c-save', name: 'Savings', kind: 'expense', savings: true }],
      source: { state: 'live', updatedAt: '2026-11-30T09:00:00Z', atlasState: 'running' },
      baseCurrency: 'NOK',
      holdings: [{ symbol: 'EQNR', name: 'Equinor', quantity: 10, price: nok('30000'), marketValue: nok('300000'), costBasis: nok('250000'), gain: nok('50000'), gainPct: 20, currency: 'NOK', asOf: '2026-11-28', assetClass: 'STK' }],
      ibkr: { lastSyncAt: '2026-11-29T06:00:00Z', status: 'ok' },
      capabilities: { bills: false, holdings: true },
    }
    const r = FinanceSnapshot.safeParse(live)
    expect(r.success, JSON.stringify(r.error?.issues)).toBe(true)
    expect(FinanceSnapshot.safeParse({ ...live, source: { state: 'broken' } }).success).toBe(false)
  })

  it('no enum is widened: Category.kind has no savings, NetWorthPoint still needs assets and liabilities', () => {
    expect(Category.safeParse({ id: 'c', name: 'S', kind: 'savings' }).success).toBe(false)
    expect(NetWorthPoint.safeParse({ date: '2026-11-01', net: { amountMinor: '1', currency: 'NOK' }, netOnly: true }).success).toBe(false)
  })
})

describe('World and Settings (additive)', () => {
  it('MarketQuote takes asOf, changeBasis and source; the World source state is NOT widened (stale goes in error)', () => {
    const q = { symbol: 'EQNR', label: 'Equinor', price: 300, changePct: 2, series: [1, 2], asOf: '2026-11-28', changeBasis: 'cost', source: 'atlas' }
    expect(MarketQuote.safeParse(q).success).toBe(true)
    expect(MarketQuote.safeParse({ ...q, source: 'ibkr' }).success).toBe(false)
    expect(WorldSourceState.safeParse({ state: 'stale' }).success).toBe(false)
    expect(WorldSourceState.safeParse({ state: 'live', error: 'Atlas refresh failed' }).success).toBe(true)
  })

  it('the int-atlas row keeps the existing states (no live or error state); Settings carries money? off in the sample', () => {
    const row = snap.settings.integrations.find((i) => i.id === 'int-atlas')
    expect(row?.state).toBe('mock')
    for (const state of ['live', 'error', 'stale']) expect(IntegrationStatus.safeParse({ ...row, state }).success, state).toBe(false)
    expect(snap.settings.money).toEqual({ enabled: false, state: 'off', atlasHomeOk: false })
    expect(SettingsSnapshot.safeParse(snap.settings).success).toBe(true)
    const { money: _m, ...withoutMoney } = snap.settings
    expect(SettingsSnapshot.safeParse(withoutMoney).success).toBe(true)
    expect(MoneySettings.safeParse({ enabled: true, state: 'running', atlasHomeOk: true, atlasHome: 'C:\\x' }).data).toEqual({ enabled: true, state: 'running', atlasHomeOk: true })
  })
})

describe('finance tools', () => {
  const spec = (n: string) => TOOL_SURFACE.find((t) => t.name === n)

  it('finance_holdings: secretary only, T1, read-only, limit 1..50 default 20', () => {
    const h = spec('finance_holdings')
    expect(h).toMatchObject({ server: 'finance', lanes: ['secretary'], tier: 'T1', readOnly: true })
    expect(h?.locked).toBeFalsy()
    expect(h?.input.parse({})).toEqual({ limit: 20 })
    expect(h?.input.parse({ symbol: 'EQNR', limit: 50 })).toEqual({ symbol: 'EQNR', limit: 50 })
    expect(h?.input.safeParse({ limit: 51 }).success).toBe(false)
    expect(h?.input.safeParse({ limit: 0 }).success).toBe(false)
  })

  it('money movement is still locked and offered to no lane; one spec per tool name', () => {
    expect(spec('finance_move_money')).toMatchObject({ lanes: [], tier: 'T4', locked: true, readOnly: false })
    const names = TOOL_SURFACE.map((t) => t.name)
    expect(new Set(names).size).toBe(names.length)
  })
})
