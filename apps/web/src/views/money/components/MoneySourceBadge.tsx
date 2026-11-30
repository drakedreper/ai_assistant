import { Badge } from '../../../components/ui'
import { timeAgo } from '../../../lib/format'
import { useStore } from '../../../state/store'

/** Live (Atlas), Stale (the last good numbers after a failed refresh) or Sample, with how old the numbers are. */
export function MoneySourceBadge({ state, updatedAt }: { state: 'live' | 'stale' | 'sample'; updatedAt?: string | undefined }) {
  const now = useStore((s) => s.now)
  const when = updatedAt && state !== 'sample' ? ` · ${timeAgo(updatedAt, now)}` : ''
  if (state === 'sample') {
    return (
      <Badge tone="warn" title="Sample data, not your numbers">
        Sample
      </Badge>
    )
  }
  return state === 'stale' ? (
    <Badge tone="warn" title="The last good numbers from Atlas, not today's">
      Stale{when}
    </Badge>
  ) : (
    <Badge tone="ok" title="Your real numbers, read from Atlas">
      Live{when}
    </Badge>
  )
}
