import { IsoDateTime, MarketQuote, type IntegrationStatus, type NewsItem, type WeatherNow, type WorldLocation, type WorldSettings, type WorldSettingsPatch, type WorldSnapshot, type WorldSourceState } from '@ai-assistant/shared'
import type { Logger } from '../log'
import type { Store } from '../store'
import { FetchError, isLocalAddress, type FetchLike } from './fetch'
import { fetchFeed, fetchHackerNews, rankStories, type RawStory } from './feeds'
import { fetchForecast, placeLabel, searchPlaces } from './openMeteo'

/**
 * The live World screen: real weather (Open-Meteo) and real news (Hacker News and RSS feeds), fetched by the daemon.
 *
 * Off by default. Nothing is fetched until the user picks a city (weather) or turns news on, in Settings, Integrations.
 * The settings and the last good data live in the kv table, so a restart shows the last data at once and a failed
 * refresh keeps it on screen (marked with the error) instead of falling back to samples. Markets stay sample data.
 */

export const WORLD_KV = { settings: 'world.settings', cache: 'world.cache' } as const

export const DEFAULT_FEEDS: WorldSettings['feeds'] = [
  { url: 'https://feeds.bbci.co.uk/news/world/rss.xml', topic: 'world', name: 'BBC World' },
  { url: 'https://feeds.arstechnica.com/arstechnica/index', topic: 'tech', name: 'Ars Technica' },
]

export const DEFAULT_WORLD_SETTINGS: WorldSettings = { location: null, newsEnabled: false, hackerNews: true, feeds: DEFAULT_FEEDS, interests: [] }

/** The most stories kept from one refresh (after de-duplication, before ranking). */
const MAX_STORIES = 120

/**
 * Markets from another feature (plan phase 3: the user's Atlas holdings). Undefined, or a source that throws: the sample
 * quotes. 'stale' is the last good feed after a failed refresh: shown as live with an error (WorldSourceState is not
 * widened). Each quote is re-parsed with MarketQuote, so only its known fields survive (symbol, label, price, change,
 * series, asOf, changeBasis, source): a quantity or a market value can never reach World (it has no data-sensitive blur
 * and the briefing reads it).
 */
export interface WorldMarketsFeed {
  quotes: MarketQuote[]
  state: 'live' | 'stale'
  updatedAt?: string
  error?: string
}
export type WorldMarketsSource = () => WorldMarketsFeed | undefined

/** The most market tiles World shows from a feed. */
const MAX_FEED_QUOTES = 12

interface WorldCache {
  weather?: { data: WeatherNow; at: string; key: string }
  news?: { stories: RawStory[]; at: string }
  errors?: { weather?: string; news?: string }
}

export interface WorldServiceDeps {
  store: Store
  log: Logger
  now: () => Date
  fetch: FetchLike
  /** Called after a refresh changed what the dashboards show. */
  onChange: () => void
  /** Phase 3 seam: markets from the money feature. Absent or undefined: the sample quotes (see WorldMarketsFeed). */
  marketsSource?: WorldMarketsSource
  /** How often weather and news are refetched while the daemon runs. */
  intervalMs?: number
  /** Timers (tests inject fakes). */
  setInterval?: (fn: () => void, ms: number) => { unref?: () => void }
  clearInterval?: (handle: unknown) => void
}

const locationKey = (l: WorldLocation): string => `${l.latitude.toFixed(3)},${l.longitude.toFixed(3)}`

function readable(err: unknown): string {
  if (err instanceof FetchError) return err.message
  return err instanceof Error ? err.message.slice(0, 160) : 'unknown error'
}

export class WorldService {
  private timer: unknown
  private inflight: Promise<void> | undefined
  private readonly intervalMs: number

  constructor(private readonly deps: WorldServiceDeps) {
    this.intervalMs = deps.intervalMs ?? 30 * 60_000
  }

  // ---------------------------------------------------------------- settings

  settings(): WorldSettings {
    const stored = this.deps.store.kvGet<Partial<WorldSettings>>(WORLD_KV.settings) ?? {}
    return { ...DEFAULT_WORLD_SETTINGS, ...stored }
  }

  /** Apply a patch, persist it, and say what changed (for the audit log). Refused feeds throw. */
  update(patch: WorldSettingsPatch): { settings: WorldSettings; changes: string[] } {
    const before = this.settings()
    const next: WorldSettings = { ...before }
    const changes: string[] = []
    if (patch.location !== undefined) {
      next.location = patch.location
      changes.push(patch.location ? `Weather city set to ${placeLabel(patch.location)}` : 'Weather turned off')
    }
    if (patch.newsEnabled !== undefined && patch.newsEnabled !== before.newsEnabled) {
      next.newsEnabled = patch.newsEnabled
      changes.push(patch.newsEnabled ? 'News turned on' : 'News turned off')
    }
    if (patch.hackerNews !== undefined && patch.hackerNews !== before.hackerNews) {
      next.hackerNews = patch.hackerNews
      changes.push(patch.hackerNews ? 'Hacker News turned on' : 'Hacker News turned off')
    }
    if (patch.feeds !== undefined) {
      const local = patch.feeds.find((f) => isLocalAddress(f.url))
      if (local) throw new WorldInputError(`A feed cannot point at this PC (${local.url.slice(0, 80)}).`)
      const seen = new Set<string>()
      next.feeds = patch.feeds.filter((f) => (seen.has(f.url) ? false : (seen.add(f.url), true)))
      changes.push(`Feeds set (${next.feeds.length})`)
    }
    if (patch.interests !== undefined) {
      const seen = new Set<string>()
      next.interests = patch.interests.map((t) => t.trim()).filter((t) => t.length > 0 && !seen.has(t.toLowerCase()) && (seen.add(t.toLowerCase()), true))
      changes.push(`Interests set (${next.interests.length})`)
    }
    this.deps.store.kvSet(WORLD_KV.settings, next, this.deps.now().toISOString())
    // Data for a source that is now off (or a different city) is dropped, so the screen never shows a stale city's weather.
    const cache = this.cache()
    let dirty = false
    if (cache.weather && (!next.location || cache.weather.key !== locationKey(next.location))) {
      delete cache.weather
      if (cache.errors) delete cache.errors.weather
      dirty = true
    }
    if (!next.newsEnabled && (cache.news || cache.errors?.news)) {
      delete cache.news
      if (cache.errors) delete cache.errors.news
      dirty = true
    }
    if (dirty) this.saveCache(cache)
    return { settings: next, changes }
  }

  /** Places for what the user typed (Open-Meteo place search). */
  async places(query: string): Promise<WorldLocation[]> {
    return searchPlaces(this.deps.fetch, query)
  }

  // ---------------------------------------------------------------- data

  private cache(): WorldCache {
    return this.deps.store.kvGet<WorldCache>(WORLD_KV.cache) ?? {}
  }

  private saveCache(c: WorldCache): void {
    this.deps.store.kvSet(WORLD_KV.cache, c, this.deps.now().toISOString())
  }

  /** Is anything switched on (so there is something to fetch)? */
  active(): boolean {
    const s = this.settings()
    return s.location !== null || (s.newsEnabled && (s.hackerNews || s.feeds.length > 0))
  }

  /** Refetch whatever is switched on. Concurrent calls share one run. Never throws: errors are kept per source. */
  refresh(): Promise<void> {
    this.inflight ??= this.run().finally(() => {
      this.inflight = undefined
    })
    return this.inflight
  }

  private async run(): Promise<void> {
    const s = this.settings()
    if (!this.active()) return
    const { fetch: f, now, log } = this.deps
    const at = () => now().toISOString()

    const weatherJob = s.location
      ? fetchForecast(f, s.location).then(
          (data) => ({ ok: true as const, data, key: locationKey(s.location!) }),
          (err: unknown) => ({ ok: false as const, error: readable(err) }),
        )
      : undefined

    const newsJob = s.newsEnabled
      ? (async () => {
          const jobs: Array<{ label: string; p: Promise<RawStory[]> }> = []
          if (s.hackerNews) jobs.push({ label: 'Hacker News', p: fetchHackerNews(f) })
          for (const feed of s.feeds) jobs.push({ label: feed.name ?? feed.url, p: fetchFeed(f, feed, now()) })
          const results = await Promise.allSettled(jobs.map((j) => j.p))
          const stories: RawStory[] = []
          const failed: string[] = []
          results.forEach((r, i) => {
            if (r.status === 'fulfilled') stories.push(...r.value)
            else failed.push(`${jobs[i]!.label}: ${readable(r.reason)}`)
          })
          return { stories, failed, total: jobs.length }
        })()
      : undefined

    const [w, n] = await Promise.all([weatherJob, newsJob])
    // Settings may have changed while the requests were out: re-read, and only keep what still applies.
    const cur = this.settings()
    const cache = this.cache()
    cache.errors ??= {}

    if (w && cur.location) {
      if (w.ok && w.key === locationKey(cur.location)) {
        cache.weather = { data: w.data, at: at(), key: w.key }
        delete cache.errors.weather
      } else if (!w.ok) {
        cache.errors.weather = w.error
        log.warn('weather refresh failed', { error: w.error })
      }
    }

    if (n && cur.newsEnabled) {
      if (n.total > 0 && n.failed.length === n.total) {
        cache.errors.news = n.failed.length === 1 ? n.failed[0]! : `All ${n.total} sources failed. ${n.failed[0]!}`
        log.warn('news refresh failed', { sources: n.total })
      } else {
        cache.news = { stories: n.stories.slice(0, MAX_STORIES * 2), at: at() }
        if (n.failed.length > 0) {
          cache.errors.news = `${n.failed.length} of ${n.total} sources failed. ${n.failed[0]!}`
          log.warn('some news sources failed', { failed: n.failed.length, total: n.total })
        } else delete cache.errors.news
      }
    }

    this.saveCache(cache)
    this.deps.onChange()
  }

  // ---------------------------------------------------------------- timers

  start(): void {
    if (this.timer !== undefined) return
    const si = this.deps.setInterval ?? ((fn, ms) => setInterval(fn, ms))
    const handle = si(() => void this.refresh(), this.intervalMs)
    handle.unref?.()
    this.timer = handle
    // Fetch once at start when something is on and the last data is older than one interval (or missing).
    if (this.active()) {
      const c = this.cache()
      const s = this.settings()
      const old = (iso: string | undefined) => !iso || this.deps.now().getTime() - Date.parse(iso) > this.intervalMs
      if ((s.location && old(c.weather?.at)) || (s.newsEnabled && old(c.news?.at))) void this.refresh()
    }
  }

  async stop(): Promise<void> {
    if (this.timer !== undefined) {
      ;(this.deps.clearInterval ?? ((h) => clearInterval(h as NodeJS.Timeout)))(this.timer)
      this.timer = undefined
    }
    await this.inflight?.catch(() => undefined)
  }

  // ---------------------------------------------------------------- what the snapshot shows

  /** The World part of the snapshot: live parts replace the samples, and `sources` says which is which. */
  compose(fx: WorldSnapshot): WorldSnapshot {
    const s = this.settings()
    const c = this.cache()
    const now = this.deps.now()

    const weatherLive = !!(s.location && c.weather && c.weather.key === locationKey(s.location))
    const newsLive = !!(s.newsEnabled && c.news)
    const state = (live: boolean, at: string | undefined, error: string | undefined, on: boolean): WorldSourceState => ({
      state: live ? 'live' : 'sample',
      ...(live && at ? { updatedAt: at } : {}),
      ...(on && error ? { error } : {}),
    })

    let news: NewsItem[] = fx.news
    if (newsLive) news = rankStories(c.news!.stories, s.interests, now).slice(0, MAX_STORIES)

    // --- markets (P3 seam): the money feature's feed when it has one, else the samples. P3 never edits this file. ---
    const feed = this.marketsFeed()
    const markets: WorldSourceState = feed
      ? { state: 'live', ...(feed.updatedAt ? { updatedAt: feed.updatedAt } : {}), ...(feed.state === 'stale' ? { error: feed.error ?? 'The last refresh failed; these are the last prices read.' } : feed.error ? { error: feed.error } : {}) }
      : { state: 'sample' }
    // --- end markets (P3 seam) ---

    return {
      news,
      weather: weatherLive ? c.weather!.data : fx.weather,
      markets: feed ? feed.quotes : fx.markets,
      // The sample signals point at sample stories; with live news there are none until the Reader lane finds real ones.
      ...(newsLive ? { signals: [] } : fx.signals ? { signals: fx.signals } : {}),
      sources: {
        weather: state(weatherLive, c.weather?.at, c.errors?.weather, s.location !== null),
        news: state(newsLive, c.news?.at, c.errors?.news, s.newsEnabled),
        markets,
      },
    }
  }

  /** The money feature's markets, cleaned (known fields only, valid quotes only, at most 12); undefined on any problem. */
  private marketsFeed(): WorldMarketsFeed | undefined {
    let raw: WorldMarketsFeed | undefined
    try {
      raw = this.deps.marketsSource?.()
    } catch (err) {
      this.deps.log.warn('world markets source failed', { error: readable(err) })
      return undefined
    }
    if (!raw || !Array.isArray(raw.quotes) || (raw.state !== 'live' && raw.state !== 'stale')) return undefined
    const quotes: MarketQuote[] = []
    for (const q of raw.quotes) {
      const parsed = MarketQuote.safeParse(q)
      if (parsed.success) quotes.push(parsed.data)
      if (quotes.length >= MAX_FEED_QUOTES) break
    }
    if (quotes.length === 0) return undefined
    const text = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined)
    const stamp = text(raw.updatedAt, 40)
    const updatedAt = stamp && IsoDateTime.safeParse(stamp).success ? stamp : undefined
    const error = text(raw.error, 200)
    return { quotes, state: raw.state, ...(updatedAt ? { updatedAt } : {}), ...(error ? { error } : {}) }
  }

  /** True when at least one World part shows the user's real data. */
  anyLive(): boolean {
    const s = this.settings()
    const c = this.cache()
    return !!(s.location && c.weather && c.weather.key === locationKey(s.location)) || !!(s.newsEnabled && c.news)
  }

  /** The Settings rows for news and weather, telling the truth about what is on and what leaves the PC. */
  integrations(list: IntegrationStatus[]): IntegrationStatus[] {
    const s = this.settings()
    const c = this.cache()
    return list.map((i) => {
      if (i.id === 'int-weather') {
        if (!s.location) return { ...i, name: 'Weather (Open-Meteo)', state: 'off', detail: 'Pick your city to see the real forecast.', dataLeaves: 'Nothing until you pick a city. Then: the city name you search for, and its coordinates, to Open-Meteo' }
        return {
          ...i,
          name: 'Weather (Open-Meteo)',
          state: 'connected',
          detail: c.errors?.weather ? `${placeLabel(s.location)}. Last refresh failed: ${c.errors.weather}` : `${placeLabel(s.location)}, refreshed every ${Math.round(this.intervalMs / 60_000)} minutes`,
          dataLeaves: "Your city's coordinates, to Open-Meteo (no account, no key)",
        }
      }
      if (i.id === 'int-news') {
        const sources = (s.hackerNews ? 1 : 0) + s.feeds.length
        if (!s.newsEnabled) return { ...i, name: 'News (Hacker News, RSS)', state: 'off', detail: 'Turn news on to read real headlines, ranked on this PC.', dataLeaves: 'Nothing while news is off' }
        return {
          ...i,
          name: 'News (Hacker News, RSS)',
          state: 'connected',
          detail: c.errors?.news ? `${sources} sources. ${c.errors.news}` : `${sources} source${sources === 1 ? '' : 's'}, ${s.interests.length} interest${s.interests.length === 1 ? '' : 's'}; ranked on this PC`,
          dataLeaves: 'Nothing about you: the daemon downloads public feeds (each feed host sees your IP address). Your interests stay on this PC',
        }
      }
      return i
    })
  }
}

/** A setting the user sent that cannot be applied (maps to HTTP 400). */
export class WorldInputError extends Error {
  override name = 'WorldInputError'
}
