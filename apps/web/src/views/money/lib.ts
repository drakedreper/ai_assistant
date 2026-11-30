import type { Account, BalanceSnapshot, FinanceSnapshot, Money, MoneyState } from '@ai-assistant/shared'
import { currencyMark, fmtAmount, fmtMoney, moneyToNumber, numberToMoney } from '../../lib/format'

/** Chart styling from the design tokens (CSS variables, so charts follow the light or dark theme). */
export const CHART = {
  axis: 'var(--color-faint)',
  grid: 'var(--color-line)',
  fg: 'var(--color-fg)',
  muted: 'var(--color-muted)',
  money: 'var(--color-money)',
  income: 'var(--color-ok)',
  tipBg: 'var(--color-surface)',
} as const

/** The currency the sample data and any snapshot without a base currency use. */
export const DEFAULT_CURRENCY = 'USD'

/** The currency every aggregate on the screen is in: the snapshot's base currency, else its net worth, else its first account. */
export function financeCurrency(f: Pick<FinanceSnapshot, 'baseCurrency' | 'netWorth' | 'accounts'>): string {
  return f.baseCurrency ?? f.netWorth[f.netWorth.length - 1]?.net.currency ?? f.accounts[0]?.currency ?? DEFAULT_CURRENCY
}

export const toMoney = (n: number, currency: string = DEFAULT_CURRENCY): Money => numberToMoney(n, currency)
/** A number in major units to "$1,234.56" / "-$12.00" / "NOK 1,234.56" (the currency's own digits). */
export const fmt = (n: number, opts: { sign?: boolean; compact?: boolean; currency?: string } = {}) => {
  const { currency, ...rest } = opts
  return fmtMoney(toMoney(n, currency), rest)
}
/** "$1,234" with no decimals, for tight places. */
export const fmtWhole = (n: number, opts: { sign?: boolean; currency?: string } = {}) => {
  const currency = opts.currency ?? DEFAULT_CURRENCY
  const rounded = Math.round(n)
  const s = fmtAmount(Math.abs(rounded), currency, 0)
  return rounded < 0 ? `-${s}` : opts.sign && rounded > 0 ? `+${s}` : s
}
/** "$44.8k" / "NOK 1.2M" for axes. */
export const fmtK = (n: number, currency: string = DEFAULT_CURRENCY) => {
  const mark = currencyMark(currency)
  const gap = mark.length > 1 ? ' ' : ''
  const abs = Math.abs(n)
  const sign = n < 0 ? '-' : ''
  if (abs >= 1_000_000) return `${sign}${mark}${gap}${(abs / 1_000_000).toFixed(1)}M`
  return `${sign}${mark}${gap}${(abs / 1000).toFixed(abs >= 10_000 ? 0 : 1)}k`
}
export const num = moneyToNumber

/** "May" from "2026-05" or "2026-05-14". */
export function monthShort(ym: string): string {
  const [y, m] = ym.split('-').map(Number)
  return new Date(y ?? 2000, (m ?? 1) - 1, 1).toLocaleDateString([], { month: 'short' })
}
export function monthLong(ym: string): string {
  const [y, m] = ym.split('-').map(Number)
  return new Date(y ?? 2000, (m ?? 1) - 1, 1).toLocaleDateString([], { month: 'long', year: 'numeric' })
}
/** "14 Jun 2027". */
export function fmtDate(isoDate: string, withYear = true): string {
  const [y, m, d] = isoDate.split('-').map(Number)
  return new Date(y ?? 2000, (m ?? 1) - 1, d ?? 1).toLocaleDateString([], { day: 'numeric', month: 'short', ...(withYear ? { year: 'numeric' } : {}) })
}
const dayStart = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
/** Whole days from today (store "now") to a YYYY-MM-DD date; negative = overdue. */
export function daysUntil(isoDate: string, now: Date): number {
  const [y, m, d] = isoDate.split('-').map(Number)
  return Math.round((new Date(y ?? 2000, (m ?? 1) - 1, d ?? 1).getTime() - dayStart(now)) / 86_400_000)
}

export type AccountGroup = 'cash' | 'investments' | 'liabilities'
export const GROUP_LABEL: Record<AccountGroup, string> = { cash: 'Cash', investments: 'Investments', liabilities: 'Liabilities' }

export function groupOf(a: Account): AccountGroup {
  if (a.isLiability) return 'liabilities'
  return a.kind === 'investment' ? 'investments' : 'cash'
}

export interface AccountRow {
  account: Account
  balance: BalanceSnapshot | undefined
  current: number
  /** Signed change vs about 30 days ago; positive is always good (a liability moving toward zero is a gain). */
  change: number | null
}

export function accountRows(accounts: Account[], balances: BalanceSnapshot[]): AccountRow[] {
  return accounts
    .filter((a) => !a.archived)
    .map((account) => {
      const balance = balances.find((b) => b.accountId === account.id)
      const current = balance ? num(balance.current) : 0
      const change = balance?.previous ? current - num(balance.previous) : null
      return { account, balance, current, change }
    })
}

// ------------------------------------------------------------------ status banner (phase 3)

export type BannerAction = 'start' | 'off' | 'handback' | 'open'
export type BannerTone = 'ok' | 'warn' | 'bad' | 'neutral'

export interface BannerModel {
  /** The label next to the title: Live (Atlas), Stale, or Sample. */
  badge: 'Live (Atlas)' | 'Stale' | 'Sample'
  tone: BannerTone
  title: string
  body: string
  /** Buttons to show, in order. `start` and `off` change the one Money setting; `handback` is `off` worded for a running Atlas. */
  actions: BannerAction[]
}

/**
 * What the status banner says, from the finance source and the Settings Money block (both optional: a daemon without
 * Phase 3 reports neither, and the screen is the sample mockup). Pure, so the states are tested without a browser.
 */
export function bannerModel(
  source: FinanceSnapshot['source'],
  settings: { enabled: boolean; state: MoneyState; atlasHomeOk?: boolean; lastError?: string } | undefined,
  connected: boolean,
): BannerModel {
  const atlas: MoneyState | undefined = source?.atlasState ?? settings?.state
  const enabled = settings?.enabled ?? (atlas !== undefined && atlas !== 'off')
  const problem = source?.error ?? settings?.lastError

  if (!source && !settings) {
    return {
      badge: 'Sample',
      tone: 'warn',
      title: connected ? 'Atlas is connected.' : 'Sample data. Atlas is not connected.',
      body: 'This screen shows a sample, so you can judge the layout and the idea. Connected, it reads your own Atlas, read-only.',
      actions: [],
    }
  }
  if (source?.state === 'live') {
    return {
      badge: 'Live (Atlas)',
      tone: 'ok',
      title: 'Live (Atlas)',
      body: 'Your numbers, read from Atlas on this PC. Athena only reads: she never writes to Atlas and never moves money.',
      actions: ['open', 'handback'],
    }
  }
  if (source?.state === 'stale') {
    const why = atlas === 'atlas_open' ? 'Atlas.exe is open, so Athena cannot read Atlas now.' : atlas === 'running' ? 'The last refresh failed.' : 'Atlas is handed back or stopped.'
    return {
      badge: 'Stale',
      tone: 'warn',
      title: 'Stale: showing the last numbers Athena read',
      body: `${why}${problem ? ` ${problem}` : ''} These are the last good numbers, not today's.`,
      actions: atlas === 'running' ? ['open', 'handback'] : ['start'],
    }
  }
  // Sample numbers, with the Atlas side reported.
  if (atlas === 'starting') {
    return { badge: 'Sample', tone: 'neutral', title: 'Starting Atlas', body: 'Athena is starting Atlas for you. The sample numbers stay until it answers.', actions: ['off'] }
  }
  if (atlas === 'atlas_open') {
    return {
      badge: 'Sample',
      tone: 'warn',
      title: 'Atlas.exe is open',
      body: 'Only one Atlas can run at a time. Close Atlas.exe, then press Start so Athena can read it. Until then this screen shows sample numbers.',
      actions: ['start', 'off'],
    }
  }
  if (atlas === 'failed') {
    return {
      badge: 'Sample',
      tone: 'bad',
      title: 'Atlas could not start',
      body: `${problem ?? 'Check Settings, Money.'} This screen shows sample numbers.`,
      actions: ['start', 'off'],
    }
  }
  if (atlas === 'running') {
    return { badge: 'Sample', tone: 'neutral', title: 'Atlas is running', body: 'Waiting for the first numbers. This screen shows sample numbers until they arrive.', actions: ['open', 'handback'] }
  }
  if (settings && settings.atlasHomeOk === false) {
    return {
      badge: 'Sample',
      tone: 'warn',
      title: 'Atlas is not set up',
      body: `${problem ?? 'The Atlas folder (ATLAS_HOME) is not set on this PC.'} This screen shows sample numbers.`,
      actions: [],
    }
  }
  return {
    badge: 'Sample',
    tone: 'warn',
    title: enabled ? 'Sample data' : 'Sample data. Money from Atlas is off.',
    body: 'Press Start to let Athena run Atlas and read your real numbers, read-only. Atlas.exe must be closed first.',
    actions: ['start'],
  }
}

/** True once the numbers come from Atlas (live, or the last good ones kept as stale): the sample story must not appear then. */
export const isFromAtlas = (source: FinanceSnapshot['source']): boolean => source?.state === 'live' || source?.state === 'stale'
