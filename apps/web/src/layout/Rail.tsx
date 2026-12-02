import { useShallow } from 'zustand/react/shallow'
import { AREA, VIEWS, type View } from '../lib/areas'
import { cn } from '../lib/cn'
import { needsYouStatuses, useStore } from '../state/store'

const ACTIVE_COLOR: Record<View, string> = {
  today: 'text-mira bg-mira/12',
  work: AREA.work.text + ' ' + AREA.work.bg,
  brain: AREA.brain.text + ' ' + AREA.brain.bg,
  life: AREA.life.text + ' ' + AREA.life.bg,
  money: AREA.money.text + ' ' + AREA.money.bg,
  world: AREA.world.text + ' ' + AREA.world.bg,
  communication: 'text-comms bg-comms/12',
  settings: 'text-fg bg-tint/10',
}

/** Left icon rail. Badges show what needs you per area. */
export function Rail() {
  const view = useStore((s) => s.view)
  const navigate = useStore((s) => s.navigate)
  // useShallow: the selector builds a new object each call, which zustand v5 would treat as a change every time.
  const badges = useStore(
    useShallow((s): Partial<Record<View, number>> => {
      const d = s.data
      if (!d) return {}
      return {
        today: d.approvals.filter((a) => a.status === 'pending').length,
        work: d.sessions.filter((x) => needsYouStatuses.includes(x.status)).length,
        brain: d.proposals.filter((p) => p.status === 'pending').length,
        // A reply is "handled" once its draft approval is decided; threads without a draft stay open.
        communication: d.mail.filter((m) => {
          if (m.triage !== 'needs_reply') return false
          const ap = m.approvalId ? d.approvals.find((a) => a.id === m.approvalId) : undefined
          return !ap || ap.status === 'pending'
        }).length,
      }
    }),
  )

  return (
    <nav aria-label="Main" className="flex w-16 shrink-0 flex-col items-center gap-1 border-r border-line bg-sink/20 py-3">
      <div className="mb-2 grid size-9 place-items-center rounded-xl bg-gradient-to-br from-mira to-brain text-xs font-black tracking-tighter text-canvas" aria-hidden>
        A12
      </div>
      {VIEWS.map((v) => {
        const active = v.id === view
        const Icon = v.icon
        const badge = badges[v.id]
        return (
          <button
            key={v.id}
            type="button"
            onClick={() => navigate(v.id)}
            title={`${v.label}: ${v.hint}`}
            aria-label={v.label}
            aria-current={active ? 'page' : undefined}
            aria-describedby={badge ? `rail-badge-${v.id}` : undefined}
            className={cn(
              'group relative grid size-11 cursor-pointer place-items-center rounded-xl text-muted transition hover:bg-tint/8 hover:text-fg',
              v.id === 'settings' && 'mt-auto',
              active && ACTIVE_COLOR[v.id],
            )}
          >
            <Icon className="size-5" />
            {active && <span className="absolute top-2 -left-[9px] h-7 w-1 rounded-r-full bg-current" />}
            {badge ? (
              <>
                <span aria-hidden className="absolute top-1 right-1 grid min-w-4 place-items-center rounded-full bg-mira px-1 text-[10px] leading-4 font-bold text-canvas">
                  {badge}
                </span>
                <span id={`rail-badge-${v.id}`} className="sr-only">
                  {badge} waiting
                </span>
              </>
            ) : null}
          </button>
        )
      })}
    </nav>
  )
}
