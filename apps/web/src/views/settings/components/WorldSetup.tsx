import { NewsTopic, type WorldFeed, type WorldLocation, type WorldSettings } from '@ai-assistant/shared'
import { CloudSun, Globe, MapPin, Newspaper, Plus, RefreshCw, Search, Tag, Trash2, X } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { describeWorldError, placeLabel, refreshWorld, saveWorldSettings, searchPlaces } from '../../../api/worldClient'
import { Badge, Button, Panel } from '../../../components/ui'
import { timeAgo } from '../../../lib/format'
import { useSnap, useStore } from '../../../state/store'
import { TOPICS } from '../../world/lib'
import { INPUT_CLS } from './Atoms'
import { Switch } from './Switch'

const TOPIC_VALUES = NewsTopic.options
/** The settings input style without its fixed full width: these fields size themselves in a wrapping row. */
const FIELD = INPUT_CLS.replace('w-full ', '')

/**
 * WORLD SETUP (daemon mode): the city for the weather, news on or off, the feeds and the interest words that rank them.
 * Each change is saved at once; the daemon refetches and every screen updates when the new data lands.
 */
export function WorldSetup({ world }: { world: WorldSettings }) {
  const sources = useSnap((d) => d.world.sources)
  const now = useStore((s) => s.now)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const run = async (label: string, fn: () => Promise<void>): Promise<boolean> => {
    setBusy(label)
    setError(null)
    try {
      await fn()
      return true
    } catch (err) {
      setError(describeWorldError(err))
      return false
    } finally {
      setBusy(null)
    }
  }

  const anyOn = world.location !== null || world.newsEnabled
  const updated = [sources?.weather.updatedAt, sources?.news.updatedAt].filter((x): x is string => !!x).sort().pop()

  return (
    <Panel
      title="Live World"
      subtitle="Real weather and news for the World and Today screens. Off until you set them up."
      icon={Globe}
      area="world"
      actions={
        anyOn ? (
          <Button size="xs" variant="ghost" disabled={busy !== null} onClick={() => void run('refresh', refreshWorld)}>
            <RefreshCw className={busy === 'refresh' ? 'size-3 animate-spin' : 'size-3'} aria-hidden /> Refresh now
          </Button>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-5">
        <WeatherSetup location={world.location} busy={busy} run={run} error={sources?.weather.error} />
        <NewsSetup world={world} busy={busy} run={run} error={sources?.news.error} />
        {error && (
          <p role="alert" className="rounded-lg border border-bad/30 bg-bad/10 px-3 py-2 text-[12px] text-bad">
            {error}
          </p>
        )}
        {updated && <p className="text-[11px] text-faint">Last fetched {timeAgo(updated, now)}. Refreshed every 30 minutes while the daemon runs.</p>}
      </div>
    </Panel>
  )
}

type Run = (label: string, fn: () => Promise<void>) => Promise<boolean>

function WeatherSetup({ location, busy, run, error }: { location: WorldLocation | null; busy: string | null; run: Run; error: string | undefined }) {
  const [query, setQuery] = useState('')
  const [places, setPlaces] = useState<WorldLocation[] | null>(null)

  const search = async (e: FormEvent) => {
    e.preventDefault()
    if (query.trim().length < 2) return
    await run('search', async () => setPlaces(await searchPlaces(query)))
  }
  const pick = async (p: WorldLocation) => {
    if (await run('pick', () => saveWorldSettings({ location: p }))) {
      setPlaces(null)
      setQuery('')
    }
  }

  return (
    <section aria-labelledby="world-weather" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <CloudSun className="size-4 text-world" aria-hidden />
        <h3 id="world-weather" className="text-[13px] font-semibold text-fg">Weather</h3>
        {location ? <Badge tone="ok">{placeLabel(location)}</Badge> : <Badge>Off</Badge>}
        {location && (
          <Button size="xs" variant="ghost" className="ml-auto" disabled={busy !== null} onClick={() => void run('off', () => saveWorldSettings({ location: null }))}>
            Turn off
          </Button>
        )}
      </div>
      {error && <p className="text-[12px] text-warn">Last refresh failed: {error}</p>}
      <form onSubmit={(e) => void search(e)} className="flex flex-wrap gap-2">
        <input
          className={`${FIELD} min-w-[200px] flex-1`}
          placeholder={location ? 'Change city, e.g. Bergen' : 'Your city, e.g. Oslo'}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="City"
          maxLength={100}
        />
        <Button type="submit" variant="outline" disabled={busy !== null || query.trim().length < 2}>
          <Search className="size-3.5" aria-hidden /> Find
        </Button>
      </form>
      {places && (
        <ul className="flex flex-col gap-1" aria-label="Matching places">
          {places.length === 0 && <li className="text-[12px] text-faint">No place by that name. Try the spelling in English.</li>}
          {places.map((p) => (
            <li key={`${p.latitude},${p.longitude}`}>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void pick(p)}
                className="flex w-full cursor-pointer items-center gap-2 rounded-lg border border-line px-3 py-1.5 text-left text-[12.5px] text-fg transition hover:border-world/50 hover:bg-world/10 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <MapPin className="size-3.5 shrink-0 text-world" aria-hidden />
                {placeLabel(p)}
                <span className="ml-auto text-[11px] text-faint tabular-nums">
                  {p.latitude.toFixed(2)}, {p.longitude.toFixed(2)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="text-[11px] leading-snug text-faint">The city name you search for and its coordinates go to Open-Meteo (free, no account). Nothing else.</p>
    </section>
  )
}

function NewsSetup({ world, busy, run, error }: { world: WorldSettings; busy: string | null; run: Run; error: string | undefined }) {
  const [url, setUrl] = useState('')
  const [topic, setTopic] = useState<WorldFeed['topic']>('tech')
  const [interest, setInterest] = useState('')

  const addFeed = async (e: FormEvent) => {
    e.preventDefault()
    const u = url.trim()
    if (!u) return
    if (await run('feed', () => saveWorldSettings({ feeds: [...world.feeds, { url: u, topic }] }))) setUrl('')
  }
  const removeFeed = (f: WorldFeed) => void run('feed', () => saveWorldSettings({ feeds: world.feeds.filter((x) => x.url !== f.url) }))

  const addInterests = async (e: FormEvent) => {
    e.preventDefault()
    const words = interest
      .split(',')
      .map((w) => w.trim())
      .filter((w) => w.length > 0)
    if (words.length === 0) return
    if (await run('interest', () => saveWorldSettings({ interests: [...world.interests, ...words].slice(0, 30) }))) setInterest('')
  }
  const removeInterest = (w: string) => void run('interest', () => saveWorldSettings({ interests: world.interests.filter((x) => x !== w) }))

  return (
    <section aria-labelledby="world-news" className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <Newspaper className="size-4 text-world" aria-hidden />
        <h3 id="world-news" className="text-[13px] font-semibold text-fg">News</h3>
        <Badge tone={world.newsEnabled ? 'ok' : 'neutral'}>{world.newsEnabled ? 'On' : 'Off'}</Badge>
        <Switch className="ml-auto" checked={world.newsEnabled} disabled={busy !== null} label="News" onChange={(v) => void run('news', () => saveWorldSettings({ newsEnabled: v }))} />
      </div>
      {error && world.newsEnabled && <p className="text-[12px] text-warn">{error}</p>}

      <div className="flex items-center gap-2 rounded-lg border border-line bg-white/[0.02] px-3 py-2">
        <span className="min-w-0 flex-1 text-[12.5px] text-fg">
          Hacker News front page <span className="text-faint">(top 30 stories)</span>
        </span>
        <Switch checked={world.hackerNews} disabled={busy !== null} label="Hacker News front page" onChange={(v) => void run('hn', () => saveWorldSettings({ hackerNews: v }))} />
      </div>

      <ul className="flex flex-col gap-1" aria-label="RSS feeds">
        {world.feeds.map((f) => {
          const T = TOPICS[f.topic]
          return (
            <li key={f.url} className="flex items-center gap-2 rounded-lg border border-line bg-white/[0.02] px-3 py-1.5">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[12.5px] text-fg">{f.name ?? f.url}</span>
                {f.name && <span className="block truncate text-[11px] text-faint">{f.url}</span>}
              </span>
              <Badge>
                <T.icon className="size-3" aria-hidden /> {T.label}
              </Badge>
              <Button size="xs" variant="ghost" aria-label={`Remove feed ${f.name ?? f.url}`} disabled={busy !== null} onClick={() => removeFeed(f)}>
                <Trash2 className="size-3" aria-hidden />
              </Button>
            </li>
          )
        })}
      </ul>
      <form onSubmit={(e) => void addFeed(e)} className="flex flex-wrap gap-2">
        <input className={`${FIELD} min-w-[220px] flex-1`} placeholder="RSS or Atom address, https://..." value={url} onChange={(e) => setUrl(e.target.value)} aria-label="Feed address" maxLength={500} />
        <select className={`${FIELD} w-auto`} value={topic} onChange={(e) => setTopic(e.target.value as WorldFeed['topic'])} aria-label="Feed topic">
          {TOPIC_VALUES.map((t) => (
            <option key={t} value={t}>
              {TOPICS[t].label}
            </option>
          ))}
        </select>
        <Button type="submit" variant="outline" disabled={busy !== null || url.trim().length === 0 || world.feeds.length >= 20}>
          <Plus className="size-3.5" aria-hidden /> Add feed
        </Button>
      </form>

      <div className="mt-1 flex flex-col gap-1.5">
        <div className="flex items-center gap-1.5 text-[12px] font-medium text-fg">
          <Tag className="size-3.5 text-world" aria-hidden /> Interests
          <span className="font-normal text-faint">rank stories that mention them higher; matched on this PC only</span>
        </div>
        {world.interests.length > 0 && (
          <ul className="flex flex-wrap gap-1.5" aria-label="Interests">
            {world.interests.map((w) => (
              <li key={w}>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => removeInterest(w)}
                  aria-label={`Remove interest ${w}`}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-world/40 bg-world/10 px-2.5 py-0.5 text-[12px] text-fg transition hover:border-bad/50 hover:bg-bad/10 disabled:cursor-not-allowed"
                >
                  {w} <X className="size-3 text-faint" aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        )}
        <form onSubmit={(e) => void addInterests(e)} className="flex flex-wrap gap-2">
          <input className={`${FIELD} min-w-[220px] flex-1`} placeholder="Words, separated by commas: Unity, local-first, Rust" value={interest} onChange={(e) => setInterest(e.target.value)} aria-label="Add interests" maxLength={300} />
          <Button type="submit" variant="outline" disabled={busy !== null || interest.trim().length === 0 || world.interests.length >= 30}>
            <Plus className="size-3.5" aria-hidden /> Add
          </Button>
        </form>
      </div>
      <p className="text-[11px] leading-snug text-faint">The daemon downloads the feeds itself. Nothing about you goes with the requests, but each feed host sees your IP address.</p>
    </section>
  )
}
