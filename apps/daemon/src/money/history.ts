import type { MarketQuote } from '@ai-assistant/shared'
import type { Store } from '../store'

/**
 * Daily Money history (plan phase 3). Atlas's IBKR Flex data is end of day and has no price history, so the daemon keeps its
 * own: one kv row per day with the net worth, the holdings value (base currency) and each symbol's quote price. That gives
 * World markets a day change and a small series. Numbers and ticker symbols only: never an account name, a quantity, a
 * description or anything else from Atlas. Kept for 400 days.
 */
export const HISTORY_KV = 'money.history.v1'
const MAX_DAYS = 400
const SERIES_POINTS = 30

export interface HistoryDay {
  date: string
  net: number
  holdingsValue: number
  prices: Record<string, number>
}

const isDay = (v: unknown): v is HistoryDay => {
  if (typeof v !== 'object' || v === null) return false
  const d = v as Record<string, unknown>
  return typeof d.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d.date) && typeof d.net === 'number' && typeof d.holdingsValue === 'number' && typeof d.prices === 'object' && d.prices !== null
}

export class MoneyHistory {
  constructor(private readonly store: Store) {}

  days(): HistoryDay[] {
    const raw = this.store.kvGet<unknown>(HISTORY_KV)
    return Array.isArray(raw) ? raw.filter(isDay).sort((a, b) => a.date.localeCompare(b.date)) : []
  }

  /** Upsert today's row. */
  record(day: HistoryDay, updatedAt: string): void {
    const prices: Record<string, number> = {}
    for (const [k, v] of Object.entries(day.prices)) if (/^[A-Za-z0-9.^=:_-]{1,40}$/.test(k) && Number.isFinite(v)) prices[k] = v
    const clean: HistoryDay = { date: day.date, net: Number.isFinite(day.net) ? day.net : 0, holdingsValue: Number.isFinite(day.holdingsValue) ? day.holdingsValue : 0, prices }
    const rest = this.days().filter((d) => d.date !== day.date)
    const all = [...rest, clean].sort((a, b) => a.date.localeCompare(b.date)).slice(-MAX_DAYS)
    this.store.kvSet(HISTORY_KV, all, updatedAt)
  }

  /**
   * World market tiles from the current quotes: day change against the last earlier day with a price for the symbol, else
   * the gain against cost (changeBasis 'cost'). Only symbol, price, change and the series: never a quantity or a value.
   */
  quotes(current: Array<{ symbol: string; name: string; price: number; gainPct: number }>, today: string, asOf: (symbol: string) => string | undefined): MarketQuote[] {
    const days = this.days().filter((d) => d.date < today)
    return current.map((q) => {
      const past = days.filter((d) => typeof d.prices[q.symbol] === 'number')
      const prev = past.at(-1)?.prices[q.symbol]
      const series = [...past.slice(-(SERIES_POINTS - 1)).map((d) => d.prices[q.symbol] as number), q.price]
      const byDay = prev !== undefined && prev !== 0
      const changePct = byDay ? ((q.price - prev) / prev) * 100 : q.gainPct
      const day = asOf(q.symbol)
      return {
        symbol: q.symbol,
        label: q.name,
        price: q.price,
        changePct: Number.isFinite(changePct) ? Math.round(changePct * 100) / 100 : 0,
        series,
        ...(day ? { asOf: day } : {}),
        changeBasis: byDay ? 'day' : 'cost',
        source: 'atlas',
      } satisfies MarketQuote
    })
  }
}
