import type { KeyboardEvent, ReactNode } from 'react'
import { cn } from '../../lib/cn'

/** Which tab an arrow, Home or End key moves to (wrapping), or null for any other key. */
export function nextTabIndex(key: string, current: number, count: number): number | null {
  if (count < 1) return null
  if (key === 'Home') return 0
  if (key === 'End') return count - 1
  if (key === 'ArrowRight' || key === 'ArrowDown') return (current + 1) % count
  if (key === 'ArrowLeft' || key === 'ArrowUp') return (current - 1 + count) % count
  return null
}

/**
 * What a key does in a tab strip, from the tab that has FOCUS (not the selected one: with a slow onChange the selection lags
 * behind the focus). Automatic activation selects the tab it moves to; manual activation only moves focus (Enter or Space on
 * the focused tab selects it, as for any button), for strips whose selection has side effects.
 */
export function tabKeyAction(key: string, focused: number, count: number, manual: boolean): { focus: number; select: boolean } | null {
  const next = nextTabIndex(key, focused, count)
  return next === null ? null : { focus: next, select: !manual }
}

/** Segmented control / tab strip. */
export function Segmented<T extends string>({
  value,
  onChange,
  options,
  className,
  size = 'sm',
  ariaLabel,
  manual = false,
}: {
  value: T
  onChange: (v: T) => void
  options: Array<{ value: T; label: ReactNode; title?: string }>
  className?: string
  size?: 'xs' | 'sm'
  ariaLabel?: string
  /** Arrow keys move focus only; Enter or Space selects. Use where choosing a tab starts work (a terminal, a saved setting). */
  manual?: boolean
}) {
  // Tab pattern: one stop in the strip (the selected tab), arrow keys, Home and End move and select.
  const selectedIndex = Math.max(0, options.findIndex((o) => o.value === value))
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    const tabs = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')]
    const at = tabs.indexOf((e.target as HTMLElement).closest<HTMLElement>('[role="tab"]') as HTMLElement)
    const act = tabKeyAction(e.key, at < 0 ? selectedIndex : at, options.length, manual)
    if (!act) return
    e.preventDefault()
    const o = options[act.focus]
    if (!o) return
    if (act.select) onChange(o.value)
    tabs[act.focus]?.focus()
  }
  return (
    <div role="tablist" aria-label={ariaLabel} onKeyDown={onKeyDown} className={cn('inline-flex rounded-lg border border-line bg-tint/4 p-0.5', className)}>
      {options.map((o, i) => (
        <button
          key={o.value}
          role="tab"
          type="button"
          tabIndex={i === selectedIndex ? 0 : -1}
          aria-selected={o.value === value}
          title={o.title}
          onClick={() => onChange(o.value)}
          className={cn(
            'cursor-pointer rounded-md font-medium transition',
            size === 'xs' ? 'px-2 py-0.5 text-[11px]' : 'px-2.5 py-1 text-xs',
            o.value === value ? 'bg-tint/12 text-fg shadow-sm' : 'text-muted hover:text-fg',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}
