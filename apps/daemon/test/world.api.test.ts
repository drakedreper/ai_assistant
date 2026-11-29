import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Snapshot, type WorldLocation } from '@ai-assistant/shared'
import type { FetchLike } from '../src/world/fetch'
import { json, makeDaemon, makeTmp, type TestDaemon } from './helpers'

const OSLO: WorldLocation = { name: 'Oslo', country: 'Norway', latitude: 59.91273, longitude: 10.74609, timezone: 'Europe/Oslo' }
const BERGEN: WorldLocation = { name: 'Bergen', country: 'Norway', latitude: 60.39299, longitude: 5.32415, timezone: 'Europe/Oslo' }

function forecast(temp: number) {
  return {
    current: { temperature_2m: temp, apparent_temperature: temp - 3, is_day: 1, weather_code: 3, wind_speed_10m: 10 },
    daily: {
      time: ['2026-11-02', '2026-11-03', '2026-11-04'],
      weather_code: [3, 61, 0],
      temperature_2m_max: [temp + 2, 5, 6],
      temperature_2m_min: [temp - 2, 1, 2],
      sunrise: ['2026-11-02T07:40'],
      sunset: ['2026-11-02T16:20'],
      precipitation_probability_max: [20],
    },
  }
}

const RSS = `<rss><channel><title>Test Wire</title>
  <item><title>Unity ships a new renderer</title><link>https://wire.example/unity</link><pubDate>Mon, 02 Nov 2026 08:00:00 GMT</pubDate><description>Big news for game makers.</description></item>
  <item><title>Gardening in November</title><link>https://wire.example/garden</link><pubDate>Mon, 02 Nov 2026 07:00:00 GMT</pubDate></item>
</channel></rss>`

/** A scriptable network: each host answers from `routes`; flip `down` to make every call fail. */
function network() {
  const calls: string[] = []
  const state = { down: false, temp: 7 }
  const fn: FetchLike = async (url) => {
    calls.push(url)
    if (state.down) throw new Error('connect ECONNREFUSED')
    const u = new URL(url)
    const ok = (body: unknown) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200 })
    if (u.host === 'geocoding-api.open-meteo.com') return ok({ results: [{ name: 'Oslo', latitude: 59.91273, longitude: 10.74609, country: 'Norway', admin1: 'Oslo', timezone: 'Europe/Oslo' }] })
    if (u.host === 'api.open-meteo.com') return ok(forecast(state.temp))
    if (u.host === 'hn.algolia.com') return ok({ hits: [{ objectID: '1', title: 'Show HN: local-first notes', url: 'https://notes.example/', points: 50, num_comments: 4, created_at: '2026-11-02T09:00:00.000Z' }] })
    if (u.host === 'wire.example') return ok(RSS)
    if (u.host === 'broken.example') return new Response('gone', { status: 410 })
    throw new Error(`unexpected host ${u.host}`)
  }
  return { fn, calls, state }
}

let td: TestDaemon | undefined
afterEach(async () => {
  await td?.cleanup()
  td = undefined
})

async function snapshot(t: TestDaemon) {
  const res = await t.call('/api/snapshot')
  expect(res.status).toBe(200)
  return Snapshot.parse(await res.json())
}

const put = (t: TestDaemon, body: unknown) => t.call('/api/settings/world', { method: 'PUT', json: body })

describe('World: off by default', () => {
  it('fetches nothing, shows samples marked as such, and says weather and news are off', async () => {
    const net = network()
    td = await makeDaemon({ worldFetch: net.fn })
    td.daemon.world.start()
    const snap = await snapshot(td)
    expect(net.calls).toEqual([])
    expect(snap.mockSections).toContain('world')
    expect(snap.world.sources).toEqual({ weather: { state: 'sample' }, news: { state: 'sample' }, markets: { state: 'sample' } })
    expect(snap.world.weather.location).toBe('Your city')
    expect(snap.settings.world).toMatchObject({ location: null, newsEnabled: false, hackerNews: true, interests: [] })
    const rows = Object.fromEntries(snap.settings.integrations.map((i) => [i.id, i]))
    expect(rows['int-weather']).toMatchObject({ state: 'off' })
    expect(rows['int-news']).toMatchObject({ state: 'off' })
    const refresh = await td.call('/api/world/refresh', { method: 'POST', json: {} })
    expect(refresh.status).toBe(409)
    expect(net.calls).toEqual([])
  })
})

describe('World: weather', () => {
  it('picking a city fetches the forecast, makes World live, audits the change and pushes a snapshot', async () => {
    const net = network()
    td = await makeDaemon({ worldFetch: net.fn })
    const res = await put(td, { location: OSLO })
    expect(res.status).toBe(200)
    await td.daemon.world.service.refresh()
    const snap = await snapshot(td)
    expect(snap.world.weather).toMatchObject({ location: 'Oslo, Norway', tempC: 7, condition: 'cloudy', sunrise: '07:40', attribution: expect.stringContaining('Open-Meteo') })
    expect(snap.world.sources?.weather).toMatchObject({ state: 'live', updatedAt: expect.any(String) })
    expect(snap.world.sources?.news.state).toBe('sample')
    expect(snap.mockSections).not.toContain('world')
    expect(snap.settings.integrations.find((i) => i.id === 'int-weather')).toMatchObject({ state: 'connected', detail: expect.stringContaining('Oslo, Norway') })
    expect(snap.settings.audit.map((a) => a.action)).toContain('Weather city set to Oslo, Norway')
    expect(td.events.filter((e) => e.type === 'snapshot.reset').length).toBeGreaterThanOrEqual(2)
    // Only the forecast service was asked, with coordinates (no city name).
    expect(net.calls.every((u) => u.startsWith('https://api.open-meteo.com/'))).toBe(true)
  })

  it('a failed refresh keeps the last forecast on screen and reports the error', async () => {
    const net = network()
    td = await makeDaemon({ worldFetch: net.fn })
    await put(td, { location: OSLO })
    await td.daemon.world.service.refresh()
    net.state.down = true
    await td.daemon.world.service.refresh()
    const snap = await snapshot(td)
    expect(snap.world.weather.location).toBe('Oslo, Norway')
    expect(snap.world.sources?.weather).toMatchObject({ state: 'live', error: expect.stringContaining('not reachable') })
    expect(snap.settings.integrations.find((i) => i.id === 'int-weather')?.detail).toContain('Last refresh failed')
  })

  it('changing the city drops the old forecast at once, so another city is never shown under the new name', async () => {
    const net = network()
    td = await makeDaemon({ worldFetch: net.fn })
    await put(td, { location: OSLO })
    await td.daemon.world.service.refresh()
    net.state.down = true
    await put(td, { location: BERGEN })
    await td.daemon.world.service.refresh()
    const snap = await snapshot(td)
    expect(snap.world.sources?.weather.state).toBe('sample')
    expect(snap.world.weather.location).toBe('Your city')
    expect(snap.world.sources?.weather.error).toContain('not reachable')
    // Guard 1: the stored forecast for the old city is deleted when the city changes.
    expect(td.daemon.store.kvGet<{ weather?: unknown }>('world.cache')?.weather).toBeUndefined()
  })

  it('a stored forecast for other coordinates is never shown, even if it is still in the cache', async () => {
    const net = network()
    td = await makeDaemon({ worldFetch: net.fn })
    await put(td, { location: OSLO })
    await td.daemon.world.service.refresh()
    // Guard 2: plant Oslo's forecast under Bergen's settings, as a crash between two writes could leave it.
    const cache = td.daemon.store.kvGet<Record<string, unknown>>('world.cache')!
    td.daemon.store.kvSet('world.settings', { ...td.daemon.world.service.settings(), location: BERGEN })
    td.daemon.store.kvSet('world.cache', cache)
    const snap = await snapshot(td)
    expect(snap.world.sources?.weather.state).toBe('sample')
    expect(snap.world.weather.location).toBe('Your city')
  })

  it('turning weather off returns to the sample and stops fetching it', async () => {
    const net = network()
    td = await makeDaemon({ worldFetch: net.fn })
    await put(td, { location: OSLO })
    await td.daemon.world.service.refresh()
    await put(td, { location: null })
    const before = net.calls.length
    await td.daemon.world.service.refresh()
    expect(net.calls.length).toBe(before)
    const snap = await snapshot(td)
    expect(snap.world.sources?.weather).toEqual({ state: 'sample' })
    expect(snap.mockSections).toContain('world')
  })

  it('the place search goes through the daemon and validates the query', async () => {
    const net = network()
    td = await makeDaemon({ worldFetch: net.fn })
    const ok = await td.call('/api/world/places?q=Oslo')
    expect(ok.status).toBe(200)
    expect((await json<{ places: WorldLocation[] }>(ok)).places[0]).toMatchObject({ name: 'Oslo', country: 'Norway' })
    expect((await td.call('/api/world/places?q=x')).status).toBe(400)
    net.state.down = true
    const down = await td.call('/api/world/places?q=Oslo')
    expect(down.status).toBe(502)
    expect((await json(down)).error).toBe('upstream_error')
  })
})

describe('World: news', () => {
  it('turning news on fetches Hacker News and the feeds, ranks by interests, and drops the sample signals', async () => {
    const net = network()
    td = await makeDaemon({ worldFetch: net.fn })
    const res = await put(td, { newsEnabled: true, feeds: [{ url: 'https://wire.example/rss', topic: 'tech', name: 'Test Wire' }], interests: ['Unity'] })
    expect(res.status).toBe(200)
    await td.daemon.world.service.refresh()
    const snap = await snapshot(td)
    expect(snap.world.sources?.news.state).toBe('live')
    expect(snap.world.news.map((n) => n.title)).toEqual(['Unity ships a new renderer', 'Show HN: local-first notes', 'Gardening in November'])
    expect(snap.world.news[0]).toMatchObject({ source: 'Test Wire', summary: 'Big news for game makers.', summaryBy: 'source', relevance: { why: 'Mentions "Unity" from your interests.' } })
    expect(snap.world.signals).toEqual([])
    expect(snap.mockSections).not.toContain('world')

    // New interests re-rank the stored stories without another fetch.
    const calls = net.calls.length
    await put(td, { interests: ['local-first'] })
    const again = await snapshot(td)
    expect(again.world.news[0]!.title).toBe('Show HN: local-first notes')
    await td.daemon.world.service.refresh()
    expect(net.calls.length).toBeGreaterThan(calls)
  })

  it('one broken feed is reported without hiding the others; all broken keeps the last stories', async () => {
    const net = network()
    td = await makeDaemon({ worldFetch: net.fn })
    await put(td, { newsEnabled: true, feeds: [{ url: 'https://wire.example/rss', topic: 'tech' }, { url: 'https://broken.example/rss', topic: 'world', name: 'Broken' }] })
    await td.daemon.world.service.refresh()
    let snap = await snapshot(td)
    expect(snap.world.news.length).toBe(3)
    expect(snap.world.sources?.news.error).toBe('1 of 3 sources failed. Broken: broken.example answered HTTP 410')

    net.state.down = true
    await td.daemon.world.service.refresh()
    snap = await snapshot(td)
    expect(snap.world.news.length).toBe(3)
    expect(snap.world.sources?.news).toMatchObject({ state: 'live', error: expect.stringContaining('All 3 sources failed') })
  })

  it('refuses a feed on this PC, bad addresses and unknown fields, and changes nothing', async () => {
    const net = network()
    td = await makeDaemon({ worldFetch: net.fn })
    for (const url of ['http://127.0.0.1:7421/api/snapshot', 'http://localhost/feed', 'http://[::1]/']) {
      const res = await put(td, { newsEnabled: true, feeds: [{ url, topic: 'tech' }] })
      expect(res.status, url).toBe(400)
      expect((await json(res)).message).toContain('cannot point at this PC')
    }
    expect((await put(td, { feeds: [{ url: 'javascript:alert(1)', topic: 'tech' }] })).status).toBe(400)
    expect((await put(td, { feeds: [{ url: 'https://ok.example/', topic: 'sports' }] })).status).toBe(400)
    expect((await put(td, { nonsense: true })).status).toBe(400)
    expect((await put(td, {})).status).toBe(400)
    expect((await put(td, { interests: ['x'.repeat(41)] })).status).toBe(400)
    const snap = await snapshot(td)
    expect(snap.settings.world?.newsEnabled).toBe(false)
    expect(net.calls).toEqual([])
  })

  it('turning news off removes the live stories and their error', async () => {
    const net = network()
    td = await makeDaemon({ worldFetch: net.fn })
    await put(td, { newsEnabled: true, hackerNews: true, feeds: [] })
    await td.daemon.world.service.refresh()
    await put(td, { newsEnabled: false })
    const snap = await snapshot(td)
    expect(snap.world.sources?.news).toEqual({ state: 'sample' })
    expect(snap.world.news.some((n) => n.id.startsWith('nw-'))).toBe(false)
  })
})

describe('World: guards and persistence', () => {
  it('the settings route needs the session cookie and the own Origin, like every other mutation', async () => {
    td = await makeDaemon({ worldFetch: network().fn })
    expect((await td.call('/api/settings/world', { method: 'PUT', json: { newsEnabled: true }, cookie: false })).status).toBe(401)
    expect((await td.call('/api/settings/world', { method: 'PUT', json: { newsEnabled: true }, origin: 'http://evil.example' })).status).toBe(403)
    expect((await td.call('/api/world/places?q=Oslo', { cookie: false })).status).toBe(401)
    expect((await td.call('/api/world/refresh', { method: 'POST', json: {}, origin: 'http://evil.example' })).status).toBe(403)
  })

  it('settings and the last data survive a restart, and the next start does not refetch fresh data', async () => {
    const net = network()
    const tmp = makeTmp('world-restart-')
    const dbFile = join(tmp.dir, 'ops.db')
    try {
      const first = await makeDaemon({ worldFetch: net.fn, dataDir: tmp.dir, config: { dbFile } })
      await put(first, { location: OSLO, newsEnabled: true, feeds: [] })
      await first.daemon.world.service.refresh()
      await first.cleanup()

      const calls = net.calls.length
      const second = await makeDaemon({ worldFetch: net.fn, dataDir: tmp.dir, config: { dbFile } })
      try {
        second.daemon.world.start()
        const snap = await snapshot(second)
        expect(snap.world.sources?.weather.state).toBe('live')
        expect(snap.world.sources?.news.state).toBe('live')
        expect(snap.settings.world?.location?.name).toBe('Oslo')
        expect(net.calls.length).toBe(calls)
      } finally {
        await second.cleanup()
      }
    } finally {
      // Last in, first out: the databases are closed above before the folder goes (Windows cannot remove an open file).
      tmp.cleanup()
    }
  })
})
