import { useEffect, useId, useState, type ReactNode } from 'react'
import { cn } from '../../../lib/cn'

/** The tooltip's open/dismissed state (WCAG 1.4.13): hover or focus opens it, Escape hides it without moving focus. */
export interface TipState {
  hover: boolean
  focus: boolean
  dismissed: boolean
}
export type TipEvent = 'enter' | 'leave' | 'focus' | 'blur' | 'escape'

export function tipNext(s: TipState, e: TipEvent): TipState {
  if (e === 'escape') return s.hover || s.focus ? { ...s, dismissed: true } : s
  const n = { ...s, hover: e === 'enter' ? true : e === 'leave' ? false : s.hover, focus: e === 'focus' ? true : e === 'blur' ? false : s.focus }
  // Dismissed lasts until the pointer and focus have both left: then the next hover or focus shows it again.
  return n.hover || n.focus ? n : { ...n, dismissed: false }
}

const TIP_SHOWN =
  'group-hover/tip:pointer-events-auto group-hover/tip:opacity-100 group-hover/tip:delay-200 group-focus-within/tip:pointer-events-auto group-focus-within/tip:opacity-100'

/**
 * Small CSS tooltip that shows on hover and on keyboard focus. Disabled buttons cannot take focus or fire
 * hover reliably, so `focusable` wraps them in a focusable span that carries the description.
 */
export function Tip({
  text,
  children,
  side = 'bottom',
  align = 'center',
  focusable,
  className,
}: {
  text: ReactNode
  children: ReactNode
  side?: 'top' | 'bottom'
  align?: 'start' | 'center' | 'end'
  focusable?: boolean
  className?: string
}) {
  const id = useId()
  const [st, setSt] = useState<TipState>({ hover: false, focus: false, dismissed: false })
  const open = st.hover || st.focus
  // Escape works wherever the focus is, so the listener lives on the document while the tooltip is showing.
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setSt((s) => tipNext(s, 'escape'))
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open])
  return (
    <span
      className={cn('group/tip relative inline-flex', className)}
      data-tip-dismissed={st.dismissed ? 'true' : undefined}
      onMouseEnter={() => setSt((s) => tipNext(s, 'enter'))}
      onMouseLeave={() => setSt((s) => tipNext(s, 'leave'))}
      onFocus={() => setSt((s) => tipNext(s, 'focus'))}
      onBlur={() => setSt((s) => tipNext(s, 'blur'))}
    >
      <span tabIndex={focusable ? 0 : undefined} aria-describedby={id} className="inline-flex rounded-lg">
        {children}
      </span>
      <span
        id={id}
        role="tooltip"
        className={cn(
          "pointer-events-none absolute z-40 before:absolute before:inset-x-0 before:-top-2 before:-bottom-2 before:content-[''] w-max max-w-[260px] rounded-lg border border-line-strong bg-raised px-2.5 py-1.5 text-left text-[11px] leading-snug font-normal whitespace-normal text-muted opacity-0 shadow-xl transition-opacity duration-150",
          // Hoverable (WCAG 1.4.13): while shown, the tooltip takes the pointer and a ::before bridges the gap, so moving onto it keeps it open.
          // Dismissed (Escape): the show classes are left out until the pointer and focus have both left.
          !st.dismissed && TIP_SHOWN,
          side === 'top' ? 'bottom-full mb-1.5' : 'top-full mt-1.5',
          align === 'end' ? 'right-0' : align === 'start' ? 'left-0' : 'left-1/2 -translate-x-1/2',
        )}
      >
        {text}
      </span>
    </span>
  )
}
