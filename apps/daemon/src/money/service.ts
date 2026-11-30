import { minorToMajor, type FinanceSnapshot, type MarketQuote, type MoneyState } from '@ai-assistant/shared'
import type { Logger } from '../log'
import type { Store } from '../store'
import { AtlasError, type AtlasClient } from './atlasClient'
import { MoneyHistory } from './history'
import { mapAtlas, quotePrices, type AtlasBundle } from './mapper'

/**
 * The Money refresh service (plan phase 3). Reads Atlas every 5 minutes while the sidecar runs, and on demand; keeps the last
 * good snapshot in memory only (never in kv or the database: account names and transactions stay in Atlas), and marks it
 * stale with one readable line when a refresh fails. A lost session (401) asks for a sidecar restart: Atlas's launch token
 * works once, so a new launch is the only way back in.
 */
export const REFRESH_EVERY_MS = 5 * 60_000

export interface MoneyServiceDeps {
  store: Store
  log: Logger
  now: () => Date
  /** The signed-in client while the sidecar runs. */
  client: () => AtlasClient | undefined
  /** The sidecar state, for the snapshot's source. */
  atlasState: () => MoneyState
  /** The session ended: restart the sidecar (new token). */
  reauth: () => void
  /** New numbers (or a new stale mark): push a snapshot. */
  onChange: () => void
  setInterval?: (fn: () => void, ms: number) => unknown
  clearInterval?: (h: unknown) => void
  intervalMs?: number
}

export interface MoneyService {
  /** The last good finance, with its source state now (live / stale). Undefined before the first good read. */
  finance(): FinanceSnapshot | undefined
  /** World market tiles from the last good holdings (symbol, price, change only). */
  quotes(): { quotes: MarketQuote[]; state: 'live' | 'stale'; updatedAt?: string; error?: string } | undefined
  /** Read Atlas now. Resolves true when the numbers were refreshed. Concurrent calls share one read. */
  refresh(): Promise<boolean>
  /** Mark the numbers stale (hand back to Atlas, Money stopped) without dropping them. */
  markStale(reason: string): void
  start(): void
  stop(): void
}

const readable = (err: unknown): string => {
  if (err instanceof AtlasError) return err.message.slice(0, 200)
  // A zod failure or anything else: never echo its text (it could carry Atlas field values).
  return 'Atlas sent numbers Mira could not read'
}

export function createMoneyService(d: MoneyServiceDeps): MoneyService {
  const history = new MoneyHistory(d.store)
  const setIv = d.setInterval ?? ((fn: () => void, ms: number) => {
    const h = setInterval(fn, ms)
    h.unref?.()
    return h
  })
  const clearIv = d.clearInterval ?? ((h: unknown) => clearInterval(h as NodeJS.Timeout))
  let last: FinanceSnapshot | undefined
  let lastQuotes: Array<{ symbol: string; name: string; price: number; gainPct: number }> = []
  let staleError: string | undefined
  let inFlight: Promise<boolean> | undefined
  let timer: unknown

  const read = async (c: AtlasClient): Promise<{ bundle: AtlasBundle }> => {
    const dashboard = await c.get<Record<string, unknown>>('/api/dashboard')
    const month = typeof dashboard?.month === 'string' && /^\d{4}-\d{2}$/.test(dashboard.month) ? dashboard.month : d.now().toISOString().slice(0, 7)
    const bundle: AtlasBundle = {
      dashboard,
      accounts: await c.get('/api/accounts'),
      summary: await c.get('/api/investments/summary'),
      holdings: await c.get('/api/holdings'),
      transactions: await c.get('/api/transactions'),
      budgets: await c.get('/api/budgets', { month }),
      cashflow: await c.get('/api/reports/cashflow', { months: 6 }),
      networth: await c.get('/api/reports/networth', { months: 12 }),
      categories: await c.get('/api/categories'),
      connections: await c.get('/api/connections'),
    }
    return { bundle }
  }

  const doRefresh = async (): Promise<boolean> => {
    const c = d.client()
    if (!c) return false
    try {
      const { bundle } = await read(c)
      const now = d.now()
      const snap = mapAtlas(bundle, { now })
      const prices = quotePrices(bundle.summary)
      const base = snap.baseCurrency ?? 'NOK'
      const latestNet = snap.netWorth.at(-1)
      try {
        history.record(
          {
            date: now.toISOString().slice(0, 10),
            net: latestNet ? minorToMajor(latestNet.net.amountMinor, latestNet.net.currency) : 0,
            holdingsValue: (snap.holdings ?? []).reduce((s, h) => s + minorToMajor(h.marketValue.amountMinor, base), 0),
            prices: Object.fromEntries(prices.map((p) => [p.symbol, p.price])),
          },
          now.toISOString(),
        )
      } catch {
        d.log.warn('money: could not save the daily history row')
      }
      last = snap
      lastQuotes = prices
      staleError = undefined
      d.onChange()
      return true
    } catch (err) {
      staleError = readable(err)
      d.log.warn('money: Atlas refresh failed', { reason: staleError })
      if (err instanceof AtlasError && err.kind === 'auth') d.reauth()
      d.onChange()
      return false
    }
  }

  const svc: MoneyService = {
    finance() {
      if (!last) return undefined
      const atlasState = d.atlasState()
      const stale = staleError !== undefined || atlasState !== 'running'
      return {
        ...last,
        source: {
          state: stale ? 'stale' : 'live',
          ...(last.source?.updatedAt ? { updatedAt: last.source.updatedAt } : {}),
          ...(stale && staleError ? { error: staleError } : stale ? { error: 'Atlas is not running; these are the last numbers read.' } : {}),
          atlasState,
        },
      }
    },
    quotes() {
      const f = svc.finance()
      if (!f || lastQuotes.length === 0) return undefined
      const today = d.now().toISOString().slice(0, 10)
      const asOf = new Map((f.holdings ?? []).map((h) => [h.symbol, h.asOf]))
      return {
        quotes: history.quotes(lastQuotes, today, (s) => asOf.get(s)),
        state: f.source?.state === 'live' ? 'live' : 'stale',
        ...(f.source?.updatedAt ? { updatedAt: f.source.updatedAt } : {}),
        ...(f.source?.error ? { error: f.source.error } : {}),
      }
    },
    refresh() {
      if (!inFlight) inFlight = doRefresh().finally(() => (inFlight = undefined))
      return inFlight
    },
    markStale(reason) {
      if (last) staleError = reason.slice(0, 200)
      d.onChange()
    },
    start() {
      if (timer === undefined) timer = setIv(() => void svc.refresh(), d.intervalMs ?? REFRESH_EVERY_MS)
    },
    stop() {
      if (timer !== undefined) clearIv(timer)
      timer = undefined
    },
  }
  return svc
}
