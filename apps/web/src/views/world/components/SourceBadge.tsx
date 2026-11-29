import type { WorldSourceState } from '@ai-assistant/shared'
import { Badge } from '../../../components/ui'
import { timeAgo } from '../../../lib/format'
import { useStore } from '../../../state/store'

/**
 * Says whether a World card shows the user's real data or samples. Absent `src` means the mockup, which is all sample
 * data, so nothing is shown there (the mockup banner already says it). A failed refresh marks live data as stale.
 */
export function SourceBadge({ src }: { src: WorldSourceState | undefined }) {
  const now = useStore((s) => s.now)
  if (!src) return null
  if (src.state === 'sample') {
    return (
      <Badge tone="warn" title={src.error ? `Sample data. ${src.error}` : 'Sample data: set this up in Settings, Integrations'}>
        Sample
      </Badge>
    )
  }
  const when = src.updatedAt ? timeAgo(src.updatedAt, now) : undefined
  return src.error ? (
    <Badge tone="warn" title={`Last refresh failed: ${src.error}`}>
      Stale{when ? ` · ${when}` : ''}
    </Badge>
  ) : (
    <Badge tone="ok" title="Your real data, fetched by the daemon">
      Live{when ? ` · ${when}` : ''}
    </Badge>
  )
}
