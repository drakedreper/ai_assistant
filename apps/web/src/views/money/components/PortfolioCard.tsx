import type { Holding, IbkrSync } from '@ai-assistant/shared'
import { Briefcase } from 'lucide-react'
import { useMemo } from 'react'
import { Panel } from '../../../components/ui'
import { cn } from '../../../lib/cn'
import { fmtMoney, moneyToNumber, numberToMoney, timeAgo } from '../../../lib/format'
import { useStore } from '../../../state/store'
import { fmtDate } from '../lib'

const pct = (p: number) => `${p > 0 ? '+' : p < 0 ? '-' : ''}${Math.abs(p).toFixed(1)}%`

interface Total {
  currency: string
  value: number
  cost: number
  gain: number
  count: number
}

/** Totals per currency: holdings in different currencies are never added together (that would need an exchange rate Mira does not invent). */
export function holdingTotals(holdings: Holding[]): Total[] {
  const by = new Map<string, Total>()
  for (const h of holdings) {
    const t = by.get(h.currency) ?? { currency: h.currency, value: 0, cost: 0, gain: 0, count: 0 }
    t.value += moneyToNumber(h.marketValue)
    t.cost += moneyToNumber(h.costBasis)
    t.gain += moneyToNumber(h.gain)
    t.count += 1
    by.set(h.currency, t)
  }
  return [...by.values()].sort((a, b) => b.value - a.value)
}

/** Investment positions and profit and loss, from Atlas's IBKR import (end of day prices). Read-only. */
export function PortfolioCard({ holdings, ibkr, className }: { holdings: Holding[]; ibkr?: IbkrSync | undefined; className?: string }) {
  const now = useStore((s) => s.now)
  const rows = useMemo(() => holdings.slice().sort((a, b) => moneyToNumber(b.marketValue) - moneyToNumber(a.marketValue)), [holdings])
  const totals = useMemo(() => holdingTotals(holdings), [holdings])
  const asOf = rows.map((h) => h.asOf).sort().pop()
  const sync = ibkr?.lastSyncAt ? `IBKR synced ${timeAgo(ibkr.lastSyncAt, now)}` : undefined

  return (
    <Panel
      title="Portfolio"
      subtitle={rows.length ? [`${rows.length} positions`, asOf ? `prices from ${fmtDate(asOf)}` : undefined, sync].filter(Boolean).join(', ') : 'No positions'}
      icon={Briefcase}
      area="money"
      className={className}
    >
      {ibkr?.error && (
        <p role="alert" className="mb-2 rounded-lg border border-warn/30 bg-warn/10 px-3 py-2 text-[12px] text-warn">
          IBKR sync problem: {ibkr.error}
        </p>
      )}
      {rows.length === 0 ? (
        <p className="text-[12.5px] text-muted">Atlas has no investment positions yet. Import from IBKR in Atlas and they appear here.</p>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[520px] text-left text-[12.5px]" data-sensitive>
              <caption className="sr-only">Positions, value and profit or loss</caption>
              <thead>
                <tr className="border-b border-line text-[11px] tracking-wide text-faint uppercase">
                  <th scope="col" className="py-1.5 pr-3 font-semibold">Position</th>
                  <th scope="col" className="px-2 py-1.5 text-right font-semibold">Qty</th>
                  <th scope="col" className="px-2 py-1.5 text-right font-semibold">Price</th>
                  <th scope="col" className="px-2 py-1.5 text-right font-semibold">Value</th>
                  <th scope="col" className="py-1.5 pl-2 text-right font-semibold">P&amp;L</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {rows.map((h) => {
                  const up = moneyToNumber(h.gain) >= 0
                  return (
                    <tr key={`${h.symbol}/${h.currency}`}>
                      <th scope="row" className="py-2 pr-3 font-normal">
                        <span className="font-mono font-semibold text-fg">{h.symbol}</span>
                        <span className="ml-2 text-[11px] text-faint">{h.name}</span>
                      </th>
                      <td className="px-2 py-2 text-right text-muted tabular-nums">{h.quantity.toLocaleString(undefined, { maximumFractionDigits: 4 })}</td>
                      <td className="px-2 py-2 text-right text-muted tabular-nums">{fmtMoney(h.price)}</td>
                      <td className="px-2 py-2 text-right font-semibold text-fg tabular-nums">{fmtMoney(h.marketValue)}</td>
                      <td className={cn('py-2 pl-2 text-right font-medium tabular-nums', up ? 'text-ok' : 'text-bad')}>
                        {fmtMoney(h.gain, { sign: true })} <span className="text-[11px]">({pct(h.gainPct)})</span>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          <ul className="mt-3 flex flex-col gap-1.5" aria-label="Portfolio totals" data-sensitive>
            {totals.map((t) => (
              <li key={t.currency} className="flex flex-wrap items-baseline justify-between gap-x-4 rounded-xl border border-line bg-tint/[0.025] px-3 py-2 text-[12px]">
                <span className="text-muted">
                  Total <span className="text-[15px] font-semibold text-fg tabular-nums">{fmtMoney(numberToMoney(t.value, t.currency))}</span>
                </span>
                <span className={cn('font-medium tabular-nums', t.gain >= 0 ? 'text-ok' : 'text-bad')}>
                  {fmtMoney(numberToMoney(t.gain, t.currency), { sign: true })}
                  {t.cost ? ` (${pct((t.gain / Math.abs(t.cost)) * 100)})` : ''} since cost
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </Panel>
  )
}
