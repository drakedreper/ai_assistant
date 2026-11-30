import { minorDigits, type Money } from '@ai-assistant/shared'

/** "4 min ago", "2 h ago", "3 d ago". `now` defaults to the real clock. */
export function timeAgo(iso: string, now: Date = new Date()): string {
  const diff = Math.round((now.getTime() - new Date(iso).getTime()) / 1000)
  const abs = Math.abs(diff)
  const fut = diff < 0
  const unit = (n: number, s: string) => (fut ? `in ${n} ${s}` : `${n} ${s} ago`)
  // Items created by the live simulator carry the real clock while `now` ticks every 30 s, so tiny future offsets mean "just now".
  if (abs < 90) return 'just now'
  if (abs < 3600) return unit(Math.round(abs / 60), 'min')
  if (abs < 86400) return unit(Math.round(abs / 3600), 'h')
  return unit(Math.round(abs / 86400), 'd')
}

/** "14:05" in the viewer's local time. */
export function fmtTime(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
}

/** "Mon 2 Nov". */
export function fmtDay(iso: string): string {
  return new Date(iso).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })
}

export function fmtUsd(n: number, digits = 2): string {
  return `$${n.toFixed(digits)}`
}

/** Intl number formatters, one per currency and digit count (building them is slow, and a list calls this per row). */
const nf = new Map<string, Intl.NumberFormat>()
function formatter(currency: string, digits: number): Intl.NumberFormat | null {
  const key = `${currency}/${digits}`
  const hit = nf.get(key)
  if (hit) return hit
  try {
    // USD and EUR read as $ and the euro sign; every other currency shows its ISO code ("NOK 1,234.56"), never a guessed symbol.
    const f = new Intl.NumberFormat(undefined, {
      style: 'currency',
      currency,
      currencyDisplay: currency === 'USD' || currency === 'EUR' ? 'narrowSymbol' : 'code',
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    })
    nf.set(key, f)
    return f
  } catch {
    return null // a malformed currency code
  }
}

/** The no-break space Intl puts between a currency code and the number, as a plain space (built from its code point). */
const NBSP = new RegExp(String.fromCharCode(160), 'g')

/** The currency symbol or code on its own ("$", "NOK"), for compact axis labels. */
export function currencyMark(currency: string): string {
  const parts = formatter(currency, 0)?.formatToParts(0) ?? []
  const mark = parts.find((p) => p.type === 'currency')?.value
  return mark ?? `${currency}`
}

/** An unsigned amount in major units with the currency, using exactly `digits` decimals ("$1,234.56", "NOK 1,234.56"). */
export function fmtAmount(abs: number, currency: string, digits: number): string {
  const f = formatter(currency, digits)
  if (!f) return `${currency} ${abs.toFixed(digits)}`
  return f.format(abs).replace(NBSP, ' ')
}

/**
 * Money (signed minor units) to "$1,234.56" / "-$12.00" / "NOK 1,234.56" / "JPY 1,234", through Intl.NumberFormat. The minor
 * units are divided by the currency's own digits (minorDigits from @ai-assistant/shared: 2 for USD and NOK, 0 for JPY),
 * never by a fixed 100.
 */
export function fmtMoney(m: Money, opts: { sign?: boolean; compact?: boolean } = {}): string {
  const digits = minorDigits(m.currency)
  const v = moneyToNumber(m)
  const abs = Math.abs(v)
  const sign = v < 0 ? '-' : opts.sign && v > 0 ? '+' : ''
  if (opts.compact && abs >= 10_000) return `${sign}${currencyMark(m.currency)}${m.currency === 'USD' || m.currency === 'EUR' ? '' : ' '}${(abs / 1000).toFixed(1)}k`
  return `${sign}${fmtAmount(abs, m.currency, digits)}`
}

/** Money to a number in major units (amountMinor divided by 10^minorDigits(currency)). */
export function moneyToNumber(m: Money): number {
  return Number(m.amountMinor) / 10 ** minorDigits(m.currency)
}

/** A number in major units back to Money in `currency` (rounded to the currency's minor unit). */
export function numberToMoney(n: number, currency: string): Money {
  return { amountMinor: String(Math.round(n * 10 ** minorDigits(currency))), currency }
}

export function greeting(now: Date = new Date()): string {
  const h = now.getHours()
  if (h < 5) return 'Still up?'
  if (h < 12) return 'Good morning'
  if (h < 18) return 'Good afternoon'
  return 'Good evening'
}

export function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n))
}
