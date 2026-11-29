import type { QuickLink } from '@ai-assistant/shared'
import { ExternalLink, Link2, Plus, Star, Trash2, X } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { saveCommsSettings, safeMailLink } from '../../api/commsClient'
import { describeApiError } from '../../api/http'
import { Badge, Button, Panel } from '../../components/ui'
import { useSnap } from '../../state/store'
import { INPUT_CLS } from '../settings/components/Atoms'

const FIELD = INPUT_CLS.replace('w-full ', '')

const MOCK_LINKS: QuickLink[] = [
  { id: 'gmail', label: 'Gmail', url: 'https://mail.google.com/' },
  { id: 'outlook', label: 'Outlook', url: 'https://outlook.live.com/mail/' },
  { id: 'gcal', label: 'Google Calendar', url: 'https://calendar.google.com/' },
]

/** Links to the services you use, opened in your browser. Editable in daemon mode. */
export function QuickLinksPanel() {
  const comms = useSnap((d) => d.comms)
  const links = comms?.quickLinks ?? MOCK_LINKS
  const [editing, setEditing] = useState(false)
  const [label, setLabel] = useState('')
  const [url, setUrl] = useState('')
  const [error, setError] = useState<string | null>(null)

  const save = async (next: QuickLink[]) => {
    setError(null)
    try {
      await saveCommsSettings({ quickLinks: next })
      return true
    } catch (err) {
      setError(describeApiError(err))
      return false
    }
  }
  const add = async (e: FormEvent) => {
    e.preventDefault()
    const id = `${label.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 30) || 'link'}-${Date.now().toString(36)}`
    if (await save([...links, { id, label: label.trim(), url: url.trim() }])) {
      setLabel('')
      setUrl('')
    }
  }

  return (
    <Panel
      title="Quick links"
      subtitle="Open in your browser"
      icon={Link2}
      area="life"
      actions={
        comms ? (
          <Button size="xs" variant="ghost" onClick={() => setEditing((v) => !v)}>
            {editing ? 'Done' : 'Edit'}
          </Button>
        ) : undefined
      }
    >
      <ul className="grid grid-cols-2 gap-2">
        {links.map((l) => {
          const href = safeMailLink(l.url)
          return (
            <li key={l.id} className="flex min-w-0 items-center gap-1">
              {href ? (
                <a href={href} target="_blank" rel="noopener noreferrer" className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-line px-2.5 py-1.5 text-[12px] font-semibold text-fg transition hover:bg-tint/6">
                  <ExternalLink className="size-3.5 shrink-0 text-comms" aria-hidden />
                  <span className="truncate">{l.label}</span>
                </a>
              ) : (
                <span className="flex-1 truncate text-[12px] text-faint">{l.label}</span>
              )}
              {editing && (
                <Button size="xs" variant="ghost" aria-label={`Remove ${l.label}`} onClick={() => void save(links.filter((x) => x.id !== l.id))}>
                  <Trash2 className="size-3" aria-hidden />
                </Button>
              )}
            </li>
          )
        })}
      </ul>
      {editing && (
        <form onSubmit={(e) => void add(e)} className="mt-3 flex flex-wrap gap-2">
          <input className={`${FIELD} min-w-[110px] flex-1`} placeholder="Label" value={label} onChange={(e) => setLabel(e.target.value)} aria-label="Link label" maxLength={40} />
          <input className={`${FIELD} min-w-[160px] flex-[2]`} placeholder="https://..." value={url} onChange={(e) => setUrl(e.target.value)} aria-label="Link address" maxLength={500} />
          <Button type="submit" variant="outline" disabled={!label.trim() || !url.trim() || links.length >= 20}>
            <Plus className="size-3.5" aria-hidden /> Add
          </Button>
        </form>
      )}
      {error && <p className="mt-2 text-[12px] text-bad">{error}</p>}
    </Panel>
  )
}

/** People and domains that always rank high. */
export function VipsPanel() {
  const vips = useSnap((d) => d.comms?.vips ?? [])
  const [value, setValue] = useState('')
  const [error, setError] = useState<string | null>(null)
  const save = async (next: string[]) => {
    setError(null)
    try {
      await saveCommsSettings({ vips: next })
      return true
    } catch (err) {
      setError(describeApiError(err))
      return false
    }
  }
  const add = async (e: FormEvent) => {
    e.preventDefault()
    const v = value.trim().toLowerCase()
    if (v && (await save([...vips, v]))) setValue('')
  }
  return (
    <Panel title="VIPs" subtitle="Always ranked high, never filed as bulk" icon={Star} area="life">
      {vips.length > 0 ? (
        <ul className="flex flex-wrap gap-1.5" aria-label="VIPs">
          {vips.map((v) => (
            <li key={v}>
              <button type="button" onClick={() => void save(vips.filter((x) => x !== v))} aria-label={`Remove VIP ${v}`} className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-comms/40 bg-comms/10 px-2.5 py-0.5 text-[12px] text-fg transition hover:border-bad/50 hover:bg-bad/10">
                {v} <X className="size-3 text-faint" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-[12px] text-faint">No VIPs yet.</p>
      )}
      <form onSubmit={(e) => void add(e)} className="mt-3 flex flex-wrap gap-2">
        <input className={`${FIELD} min-w-[180px] flex-1`} placeholder="name@example.com or @example.com" value={value} onChange={(e) => setValue(e.target.value)} aria-label="Add a VIP" maxLength={120} />
        <Button type="submit" variant="outline" disabled={!value.trim() || vips.length >= 100}>
          <Plus className="size-3.5" aria-hidden /> Add
        </Button>
      </form>
      {error && <p className="mt-2 text-[12px] text-bad">{error}</p>}
      {vips.length > 0 && <Badge className="mt-2">{vips.length} VIP{vips.length === 1 ? '' : 's'}</Badge>}
    </Panel>
  )
}
