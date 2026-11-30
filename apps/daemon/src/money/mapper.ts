import { FinanceSnapshot, minorDigits, type Account, type BudgetLine, type CashFlowPoint, type Category, type Holding, type Money, type NetWorthPoint, type Txn } from '@ai-assistant/shared'

/**
 * Atlas JSON to FinanceSnapshot (plan phase 3; the anti-corruption layer of ADR 0013, amending ADR 0007 decision 5). Its
 * contract tests are test/money.mapper.test.ts on the recorded synthetic fixtures (test/fixtures/atlas).
 *
 * Rules:
 *   - Amounts become minor units with minorDigits(currency) (NOK, USD: 2; JPY: 0; KWD: 3), rounded half away from zero
 *     after trimming float noise (0.145 * 100 = 14.4999... is 15, not 14).
 *   - Never passed on: account_number, notes (accounts or transactions), inbox folders, import file names, hashes.
 *   - Net worth history is net only (Atlas keeps no assets/liabilities split per month): netOnly points with assets = net
 *     and liabilities = 0. Only the latest point, from /api/dashboard, carries the real split.
 *   - A live snapshot has no independence plan and no insight (those come only from the sample story), no bills
 *     (Atlas has none: upcomingBills [] and capabilities.bills false), and nothing from the sample fixtures.
 *   - Holdings are per symbol from /api/investments/summary, all in the base currency (Atlas reports cost and value in the
 *     base currency even for a USD holding; the per-unit price is value / quantity in the base currency).
 *   - Unknown extra fields are ignored; a field of the wrong type drops that row, never the snapshot.
 */

export interface AtlasBundle {
  dashboard: unknown
  accounts: unknown
  summary: unknown
  holdings: unknown
  transactions: unknown
  budgets: unknown
  cashflow: unknown
  networth: unknown
  categories: unknown
  connections: unknown
}

export interface MapOptions {
  now: Date
  /** How many recent transactions to keep (newest first). */
  maxTransactions?: number
}

type Rec = Record<string, unknown>
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)
const arr = (v: unknown): Rec[] => (Array.isArray(v) ? v.filter(isRec) : [])
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const str = (v: unknown, max = 200): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined)
const id = (v: unknown): string | undefined => (typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : undefined)
const ccy = (v: unknown, fallback: string): string => (typeof v === 'string' && /^[A-Za-z]{3}$/.test(v) ? v.toUpperCase() : fallback)
const isoDate = (v: unknown): string | undefined => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : undefined)
const isoMonth = (v: unknown): string | undefined => (typeof v === 'string' && /^\d{4}-\d{2}$/.test(v) ? v : undefined)

/** A float amount in major units to signed minor units for `currency`. */
export function toMinor(amount: number, currency: string): string {
  if (!Number.isFinite(amount)) return '0'
  const scaled = Number((Math.abs(amount) * 10 ** minorDigits(currency)).toFixed(6))
  const r = Math.round(scaled)
  return r === 0 ? '0' : `${amount < 0 ? '-' : ''}${r}`
}

export const money = (amount: number, currency: string): Money => ({ amountMinor: toMinor(amount, currency), currency })

export const atlasId = (kind: 'acct' | 'cat' | 'txn', raw: string): string => `atlas-${kind}-${raw}`

const KIND: Record<string, Account['kind']> = { checking: 'checking', savings: 'savings', brokerage: 'investment', retirement: 'investment', crypto: 'investment', credit: 'credit', loan: 'loan', cash: 'cash', other: 'other' }

export function mapAccounts(raw: unknown, base: string): { accounts: Account[]; balances: Array<{ accountId: string; balance: number; currency: string }> } {
  const accounts: Account[] = []
  const balances: Array<{ accountId: string; balance: number; currency: string }> = []
  for (const a of arr(raw)) {
    const rid = id(a.id)
    const name = str(a.name, 120)
    if (!rid || !name) continue
    const type = typeof a.type === 'string' ? a.type : 'other'
    const kind = KIND[type] ?? 'other'
    const currency = ccy(a.currency, base)
    const institution = str(a.institution, 120)
    const accountId = atlasId('acct', rid)
    accounts.push({ id: accountId, name, kind, currency, ...(institution ? { institution } : {}), isLiability: kind === 'loan' || kind === 'credit', archived: a.archived === true })
    balances.push({ accountId, balance: num(a.balance) ?? 0, currency })
  }
  return { accounts, balances }
}

export function mapCategories(raw: unknown): Category[] {
  const out: Category[] = []
  for (const c of arr(raw)) {
    const rid = id(c.id)
    const name = str(c.name, 120)
    if (!rid || !name || c.archived === true) continue
    const k = c.kind
    const kind: Category['kind'] = k === 'income' ? 'income' : k === 'transfer' ? 'transfer' : 'expense'
    const parent = id(c.parent_id)
    out.push({ id: atlasId('cat', rid), name, ...(parent ? { parentId: atlasId('cat', parent) } : {}), kind, ...(k === 'savings' ? { savings: true } : {}) })
  }
  return out
}

export function mapTransactions(raw: unknown, base: string, max: number): Txn[] {
  const rows: Array<{ t: Txn; key: string }> = []
  for (const t of arr(raw)) {
    const rid = id(t.id)
    const acct = id(t.account_id)
    const date = isoDate(t.date)
    const amount = num(t.amount)
    if (!rid || !acct || !date || amount === undefined) continue
    const currency = ccy(t.currency, base)
    const merchant = str(t.payee, 120)
    const cat = id(t.category_id)
    rows.push({
      key: `${date}#${String(rid).padStart(12, '0')}`,
      t: {
        id: atlasId('txn', rid),
        accountId: atlasId('acct', acct),
        // Atlas dates have no time; noon UTC keeps the same calendar day in every time zone the owner is likely in.
        postedAt: `${date}T12:00:00Z`,
        amount: money(amount, currency),
        status: t.status === 'pending' ? 'pending' : 'posted',
        ...(merchant ? { merchant } : {}),
        description: str(t.description, 200) ?? '',
        ...(cat ? { categoryId: atlasId('cat', cat) } : {}),
        tags: [],
      },
    })
  }
  return rows.sort((a, b) => b.key.localeCompare(a.key)).slice(0, max).map((r) => r.t)
}

export function mapBudget(raw: unknown, base: string): BudgetLine[] {
  if (!isRec(raw)) return []
  const period = isoMonth(raw.month)
  if (!period) return []
  const out: BudgetLine[] = []
  for (const r of arr(raw.rows)) {
    const cat = id(r.category_id)
    const assigned = num(r.assigned) ?? 0
    const activity = num(r.activity) ?? 0
    if (!cat || r.kind === 'income') continue
    // Only envelopes with money in them (Atlas lists every category, most with zeros).
    if (assigned === 0 && activity === 0 && r.budget_id == null) continue
    out.push({ categoryId: atlasId('cat', cat), period, planned: money(assigned, base), actual: money(-activity, base), remaining: money(num(r.available) ?? assigned + activity, base) })
  }
  return out
}

export function mapCashFlow(raw: unknown, base: string): CashFlowPoint[] {
  if (!isRec(raw)) return []
  const out: CashFlowPoint[] = []
  for (const r of arr(raw.rows)) {
    const month = isoMonth(r.month)
    if (!month) continue
    const expense = num(r.expense) ?? 0
    out.push({ month, income: money(num(r.income) ?? 0, base), expenses: money(expense > 0 ? -expense : expense, base) })
  }
  return out.sort((a, b) => a.month.localeCompare(b.month)).slice(-6)
}

export function mapNetWorth(raw: unknown, dashboard: unknown, base: string): NetWorthPoint[] {
  const out: NetWorthPoint[] = []
  if (isRec(raw)) {
    for (const p of arr(raw.points)) {
      const month = isoMonth(p.month)
      const v = num(p.value)
      if (!month || v === undefined) continue
      out.push({ date: `${month}-01`, assets: money(v, base), liabilities: money(0, base), net: money(v, base), netOnly: true })
    }
  }
  out.sort((a, b) => a.date.localeCompare(b.date))
  if (isRec(dashboard)) {
    const month = isoMonth(dashboard.month)
    const net = num(dashboard.net_worth)
    const assets = num(dashboard.assets)
    const liabilities = num(dashboard.liabilities)
    if (month && net !== undefined && assets !== undefined && liabilities !== undefined) {
      const latest: NetWorthPoint = { date: `${month}-01`, assets: money(assets, base), liabilities: money(liabilities > 0 ? -liabilities : liabilities, base), net: money(net, base) }
      const i = out.findIndex((p) => p.date === latest.date)
      if (i >= 0) out[i] = latest
      else out.push(latest)
    }
  }
  return out
}

export function mapHoldings(summary: unknown, holdings: unknown, base: string, today: string): Holding[] {
  const asOf = new Map<string, string>()
  for (const h of arr(holdings)) {
    const sym = str(h.symbol, 40)
    const d = isoDate(h.as_of)
    if (sym && d && (asOf.get(sym) ?? '') < d) asOf.set(sym, d)
  }
  const out: Holding[] = []
  for (const r of arr(summary)) {
    const symbol = str(r.symbol, 40)
    const quantity = num(r.quantity)
    const value = num(r.market_value)
    if (!symbol || quantity === undefined || value === undefined) continue
    const currency = ccy(r.base_currency, base)
    const cost = num(r.cost_basis) ?? 0
    const gain = num(r.gain) ?? value - cost
    const gainPct = num(r.gain_pct) ?? (cost !== 0 ? (gain / cost) * 100 : 0)
    const assetClass = str(r.asset_class, 40)
    out.push({
      symbol,
      name: str(r.name, 200) ?? symbol,
      quantity,
      price: money(quantity !== 0 ? value / quantity : 0, currency),
      marketValue: money(value, currency),
      costBasis: money(cost, currency),
      gain: money(gain, currency),
      gainPct,
      currency,
      asOf: asOf.get(symbol) ?? today,
      ...(assetClass ? { assetClass } : {}),
    })
  }
  return out
}

/** The quote price of each symbol in its own currency (the price Atlas shows), for World markets. */
export function quotePrices(summary: unknown): Array<{ symbol: string; name: string; price: number; currency: string; gainPct: number }> {
  const out: Array<{ symbol: string; name: string; price: number; currency: string; gainPct: number }> = []
  for (const r of arr(summary)) {
    const symbol = str(r.symbol, 40)
    const price = num(r.price)
    if (!symbol || price === undefined) continue
    out.push({ symbol, name: str(r.name, 80) ?? symbol, price, currency: ccy(r.currency, 'USD'), gainPct: num(r.gain_pct) ?? 0 })
  }
  return out
}

/**
 * Atlas's last_error is free text (often str(exc) of an HTTP error, which can carry the request URL and with it the Flex
 * token). Only one of these fixed lines ever leaves this function; the original text is never copied.
 */
export function ibkrErrorCategory(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  const t = raw.toLowerCase()
  if (/\b(401|403)\b|auth|token|credential|unauthori[sz]ed|forbidden|expired|invalid/.test(t)) return 'IBKR refused the sign-in (check the Flex token in Atlas)'
  if (/\b429\b|rate|throttl|too many|\b1018\b|\b1019\b/.test(t)) return 'IBKR is limiting requests (try again later)'
  if (/timed? ?out|timeout|connect|network|dns|resolve|getaddrinfo|ssl|tls|unreachable|\b5\d\d\b|reset by peer/.test(t)) return 'Atlas could not reach IBKR'
  return 'The IBKR sync failed (see Atlas)'
}

export function mapIbkr(raw: unknown): FinanceSnapshot['ibkr'] | undefined {
  if (!isRec(raw)) return undefined
  const c = arr(raw.connections).find((x) => x.provider === 'ibkr')
  if (!c) return undefined
  const last = typeof c.last_sync_at === 'string' && /^\d{4}-\d{2}-\d{2}/.test(c.last_sync_at) ? c.last_sync_at.slice(0, 40) : undefined
  const status = str(c.status, 40)
  const error = ibkrErrorCategory(c.last_error)
  return { ...(last ? { lastSyncAt: last } : {}), ...(status ? { status } : {}), ...(error ? { error } : {}) }
}

/** The whole snapshot. Throws (zod) when the result does not match the contract: the caller keeps the last good one. */
export function mapAtlas(b: AtlasBundle, opts: MapOptions): FinanceSnapshot {
  const dash = isRec(b.dashboard) ? b.dashboard : {}
  const base = ccy(dash.base_currency, 'NOK')
  const updatedAt = opts.now.toISOString()
  const today = updatedAt.slice(0, 10)
  const { accounts, balances } = mapAccounts(b.accounts, base)
  const ibkr = mapIbkr(b.connections)
  const snap: FinanceSnapshot = {
    connected: true,
    contractVersion: '0.1',
    accounts,
    balances: balances.map((x) => ({ accountId: x.accountId, asOf: updatedAt, current: money(x.balance, x.currency) })),
    categories: mapCategories(b.categories),
    recentTransactions: mapTransactions(b.transactions, base, opts.maxTransactions ?? 50),
    budget: mapBudget(b.budgets, base),
    netWorth: mapNetWorth(b.networth, b.dashboard, base),
    upcomingBills: [],
    cashFlow: mapCashFlow(b.cashflow, base),
    source: { state: 'live', updatedAt, atlasState: 'running' },
    baseCurrency: base,
    holdings: mapHoldings(b.summary, b.holdings, base, today),
    ...(ibkr ? { ibkr } : {}),
    capabilities: { bills: false, holdings: true, budget: true, cashFlow: true },
  }
  return FinanceSnapshot.parse(snap)
}
