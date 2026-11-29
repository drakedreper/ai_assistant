import { Construction } from 'lucide-react'
import type { ReactNode } from 'react'
import { Badge } from '../../../components/ui'
import { Callout, SettingRow } from './Atoms'
import { Switch } from './Switch'

/**
 * Small pieces for the Settings sections of features that are not built yet (voice, the live vault, proactive jobs and
 * notifications). They say so plainly and show what the daemon reports, with every control disabled.
 */

/** The callout at the top of a placeholder section. */
export function NotBuiltCallout({ phase, children }: { phase: number; children: ReactNode }) {
  return (
    <Callout tone="info" icon={Construction} title={`Not built yet (plan phase ${phase})`}>
      {children}
    </Callout>
  )
}

/** The badge a placeholder section shows next to its main switch. */
export function NotBuiltBadge() {
  return <Badge tone="neutral">Not built yet</Badge>
}

/**
 * A switch the user cannot use yet. `saved` is the value the daemon reports (undefined when it reports none, shown as
 * off); the row says that it has no effect.
 */
export function PlannedSwitchRow({ label, hint, saved, switchLabel }: { label: string; hint: ReactNode; saved: boolean | undefined; switchLabel: string }) {
  const on = saved === true
  return (
    <SettingRow
      label={label}
      hint={
        <>
          {hint}{' '}
          <span className="text-faint">
            {saved === undefined ? 'Not reported by this daemon: off.' : `Saved as ${on ? 'on' : 'off'}; it has no effect until this is built.`}
          </span>
        </>
      }
    >
      <Switch checked={on} onChange={() => undefined} label={`${switchLabel} (not built yet)`} disabled />
    </SettingRow>
  )
}

/** A read-only value row. */
export function ReadoutRow({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <SettingRow label={label} hint={hint}>
      <span className="text-[12.5px] text-muted">{children}</span>
    </SettingRow>
  )
}
