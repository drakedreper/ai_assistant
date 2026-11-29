import { describe, expect, it } from 'vitest'
import { fetchText, isLocalAddress, safeHttpUrl, type FetchLike } from '../src/world/fetch'
import { fetchHackerNews, parseFeed, plainText, rankStories, type RawStory } from '../src/world/feeds'
import { fetchForecast, searchPlaces, wmoToCondition } from '../src/world/openMeteo'

const NOW = new Date('2026-11-29T12:00:00.000Z')

/** A fake fetch that answers from a table of URL prefixes. Unknown URLs are a test failure. */
function fakeFetch(table: Record<string, () => Response>): FetchLike & { calls: string[] } {
  const calls: string[] = []
  const fn: FetchLike = async (url) => {
    calls.push(url)
    const key = Object.keys(table).find((k) => url.startsWith(k))
    if (!key) throw new Error(`unexpected fetch ${url}`)
    return table[key]!()
  }
  return Object.assign(fn, { calls })
}

const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

describe('plainText', () => {
  it('unwraps CDATA, strips tags and scripts, decodes entities once escaped HTML is undone', () => {
    expect(plainText('<![CDATA[<p>Hello <b>there</b></p>]]>', 100)).toBe('Hello there')
    expect(plainText('&lt;p&gt;Fish &amp;amp; chips&lt;/p&gt;', 100)).toBe('Fish & chips')
    expect(plainText('a<script>alert(1)</script>b<style>x{}</style>c', 100)).toBe('a b c')
    expect(plainText('&#x41;&#66;&quot;&nbsp;x', 100)).toBe('AB" x')
  })

  it('drops control, zero-width and bidirectional characters (built from code points)', () => {
    const zw = String.fromCodePoint(0x200b)
    const rlo = String.fromCodePoint(0x202e)
    const bom = String.fromCodePoint(0xfeff)
    const bell = String.fromCodePoint(7)
    expect(plainText(`a${zw}b${rlo}c${bell}d${bom}e`, 100)).toBe('a b c d e')
  })

  it('keeps ordinary non-ASCII letters', () => {
    const e = String.fromCodePoint(0xe9)
    expect(plainText(`Caf${e}`, 100)).toBe(`Caf${e}`)
  })

  it('caps the length on a word boundary', () => {
    const out = plainText('one two three four five six seven', 15)
    expect(out.length).toBeLessThanOrEqual(15)
    expect(out.endsWith('...')).toBe(true)
  })

  it('refuses out-of-range numeric entities instead of throwing', () => {
    expect(plainText('a&#xD800;b&#1114112;c', 100)).toBe('abc')
  })
})

describe('safeHttpUrl and isLocalAddress', () => {
  it('keeps plain http and https links only', () => {
    expect(safeHttpUrl('https://example.com/a?b=1')).toBe('https://example.com/a?b=1')
    expect(safeHttpUrl('  http://example.com  ')).toBe('http://example.com/')
    expect(safeHttpUrl('javascript:alert(1)')).toBeUndefined()
    expect(safeHttpUrl('data:text/html,hi')).toBeUndefined()
    expect(safeHttpUrl('file:///C:/Windows')).toBeUndefined()
    expect(safeHttpUrl('https://user:pw@example.com/')).toBeUndefined()
    expect(safeHttpUrl('not a url')).toBeUndefined()
    expect(safeHttpUrl(undefined)).toBeUndefined()
  })

  it('recognises addresses on this machine in their usual spellings', () => {
    for (const u of ['http://localhost/x', 'http://LOCALHOST:7421/', 'http://app.localhost/', 'http://127.0.0.1:7421/api', 'http://127.9.9.9/', 'http://2130706433/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://0.0.0.0/', 'nonsense']) {
      expect(isLocalAddress(u), u).toBe(true)
    }
    for (const u of ['https://feeds.bbci.co.uk/news/world/rss.xml', 'https://example.com/', 'http://10.0.0.5/feed']) {
      expect(isLocalAddress(u), u).toBe(false)
    }
  })
})

describe('fetchText', () => {
  it('reports a non-2xx answer with the host', async () => {
    const f = fakeFetch({ 'https://a.example/': () => new Response('nope', { status: 404 }) })
    await expect(fetchText(f, 'https://a.example/feed')).rejects.toThrow('a.example answered HTTP 404')
  })

  it('refuses a body over the cap, declared or streamed', async () => {
    const big = 'x'.repeat(5000)
    const declared = fakeFetch({ 'https://a.example/': () => new Response(big, { headers: { 'content-length': '5000' } }) })
    await expect(fetchText(declared, 'https://a.example/', { maxBytes: 1000 })).rejects.toThrow('more than')
    const streamed = fakeFetch({
      'https://a.example/': () =>
        new Response(
          new ReadableStream({
            start(c) {
              for (let i = 0; i < 5; i++) c.enqueue(new TextEncoder().encode('x'.repeat(400)))
              c.close()
            },
          }),
        ),
    })
    await expect(fetchText(streamed, 'https://a.example/', { maxBytes: 1000 })).rejects.toThrow('more than')
  })

  it('gives up after the timeout', async () => {
    const hang: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')))
      })
    await expect(fetchText(hang, 'https://slow.example/', { timeoutMs: 20 })).rejects.toThrow('slow.example did not answer')
  })

  it('sends a generic User-Agent and nothing else about the user', async () => {
    let seen: Record<string, string> = {}
    const f: FetchLike = async (_u, init) => {
      seen = init.headers
      return new Response('ok')
    }
    await fetchText(f, 'https://a.example/')
    expect(Object.keys(seen).sort()).toEqual(['Accept', 'User-Agent'])
    expect(seen['User-Agent']).toMatch(/^Mira-daemon\//)
  })
})

describe('parseFeed', () => {
  const feed = { url: 'https://news.example/rss', topic: 'world' as const }

  it('reads RSS 2.0 items: title, link, date, description; channel title as the source', () => {
    const xml = `<?xml version="1.0"?><rss><channel><title>Example News</title><link>https://news.example/</link>
      <item><title><![CDATA[Big <i>story</i>]]></title><link>https://news.example/a</link><pubDate>Sat, 28 Nov 2026 10:00:00 GMT</pubDate>
        <description>&lt;p&gt;What happened &amp;amp; why.&lt;/p&gt;</description></item>
      <item><title>Second</title><guid isPermaLink="true">https://news.example/b</guid></item>
    </channel></rss>`
    const out = parseFeed(xml, feed, NOW)
    expect(out).toHaveLength(2)
    expect(out[0]).toMatchObject({ title: 'Big story', url: 'https://news.example/a', source: 'Example News', publishedAt: '2026-11-28T10:00:00.000Z', topic: 'world', via: 'rss', snippet: 'What happened & why.' })
    expect(out[1]).toMatchObject({ title: 'Second', url: 'https://news.example/b', publishedAt: NOW.toISOString() })
  })

  it('reads Atom entries and prefers the alternate link', () => {
    const xml = `<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom Blog</title>
      <entry><title type="html">Post &amp; more</title><link rel="self" href="https://blog.example/self"/><link rel="alternate" href="https://blog.example/post"/>
        <updated>2026-11-27T08:00:00Z</updated><summary>Short.</summary></entry></feed>`
    const out = parseFeed(xml, { ...feed, name: 'My blog' }, NOW)
    expect(out).toEqual([{ title: 'Post & more', url: 'https://blog.example/post', source: 'My blog', publishedAt: '2026-11-27T08:00:00.000Z', topic: 'world', via: 'rss', snippet: 'Short.' }])
  })

  it('drops items whose link is not plain http(s), and items without a title', () => {
    const xml = `<rss><channel><item><title>Evil</title><link>javascript:alert(1)</link></item><item><link>https://x.example/</link></item>
      <item><title>Fine</title><link>https://x.example/ok</link></item></channel></rss>`
    expect(parseFeed(xml, feed, NOW).map((s) => s.title)).toEqual(['Fine'])
  })

  it('survives garbage', () => {
    expect(parseFeed('<html><body>not a feed</body></html>', feed, NOW)).toEqual([])
    expect(parseFeed('', feed, NOW)).toEqual([])
  })
})

describe('Hacker News', () => {
  it('reads the front page, falls back to the discussion link, and refuses unsafe links', async () => {
    const f = fakeFetch({
      'https://hn.algolia.com/': json({
        hits: [
          { objectID: '101', title: 'Show HN: a thing', url: 'https://thing.example/x', points: 120, num_comments: 30, created_at: '2026-11-29T10:00:00.000Z' },
          { objectID: '102', title: 'Ask HN: what now?', url: null, points: 5, num_comments: 2, created_at: '2026-11-29T11:00:00.000Z' },
          { objectID: '103', title: 'Sneaky', url: 'javascript:alert(1)', points: 1 },
          { objectID: 'not-a-number', title: 'Bad id' },
          { objectID: '104', title: 'New LLM agents beat benchmarks', url: 'https://www.ai.example/p' },
        ],
      }),
    })
    const out = await fetchHackerNews(f)
    expect(out.map((s) => s.url)).toEqual(['https://thing.example/x', 'https://news.ycombinator.com/item?id=102', 'https://news.ycombinator.com/item?id=103', 'https://www.ai.example/p'])
    expect(out[0]).toMatchObject({ source: 'thing.example', points: 120, comments: 30, topic: 'tech', via: 'hn' })
    expect(out[1]!.source).toBe('Hacker News')
    expect(out[3]).toMatchObject({ source: 'ai.example', topic: 'ai' })
  })
})

describe('rankStories', () => {
  const story = (title: string, extra: Partial<RawStory> = {}): RawStory => ({ title, url: `https://x.example/${encodeURIComponent(title)}`, source: 'X', publishedAt: '2026-11-28T00:00:00.000Z', topic: 'tech', via: 'rss', snippet: '', ...extra })

  it('puts stories that mention an interest first and says which words matched', () => {
    const out = rankStories([story('Gardening tips'), story('Unity 7 ships a new renderer'), story('Rust and Unity, together', { snippet: 'local-first too' })], ['Unity', 'local-first'], NOW)
    expect(out.map((n) => n.title)).toEqual(['Rust and Unity, together', 'Unity 7 ships a new renderer', 'Gardening tips'])
    expect(out[0]!.relevance.why).toBe('Mentions "Unity", "local-first" from your interests.')
    expect(out[2]!.relevance.why).toBe('Nothing from your interests. Filed, not pushed.')
    // A story with no match stays below the UI's "low match" line (0.35), one with a match lands above it.
    expect(out[2]!.relevance.score).toBeLessThan(0.35)
    expect(out[1]!.relevance.score).toBeGreaterThan(0.35)
  })

  it('matches whole words only, case-insensitive', () => {
    const out = rankStories([story('Community news'), story('unity is here')], ['Unity'], NOW)
    expect(out[0]!.title).toBe('unity is here')
    expect(out.find((n) => n.title === 'Community news')!.relevance.why).toContain('Nothing from your interests')
  })

  it('asks for interests when there are none, de-duplicates by link, and marks summaries as the source text', () => {
    const a = story('Same story', { url: 'https://x.example/s?utm=1', snippet: 'From the feed.' })
    const b = story('Same story again', { url: 'https://x.example/s/' })
    const out = rankStories([a, b], [], NOW)
    expect(out).toHaveLength(1)
    expect(out[0]!.relevance.why).toContain('add a few interests')
    expect(out[0]).toMatchObject({ summary: 'From the feed.', summaryBy: 'source' })
    expect(out[0]!.id).toMatch(/^nw-[0-9a-f]{16}$/)
  })

  it('treats interest words as text, never as a pattern', () => {
    expect(() => rankStories([story('C++ (and more)')], ['C++', '(', '.*'], NOW)).not.toThrow()
    expect(rankStories([story('C++ (and more)')], ['C++'], NOW)[0]!.relevance.why).toContain('"C++"')
  })
})

describe('Open-Meteo', () => {
  it('folds WMO codes into the six conditions', () => {
    const cases: Array<[number, string]> = [[0, 'clear'], [1, 'clear'], [2, 'cloudy'], [3, 'cloudy'], [45, 'fog'], [48, 'fog'], [51, 'rain'], [65, 'rain'], [81, 'rain'], [71, 'snow'], [77, 'snow'], [86, 'snow'], [95, 'storm'], [99, 'storm'], [42, 'cloudy']]
    for (const [code, cond] of cases) expect(wmoToCondition(code), String(code)).toBe(cond)
  })

  it('searches places and keeps region and country to tell them apart', async () => {
    const f = fakeFetch({
      'https://geocoding-api.open-meteo.com/': json({
        results: [
          { name: 'Paris', latitude: 48.85, longitude: 2.35, country: 'France', admin1: 'Ile-de-France', timezone: 'Europe/Paris' },
          { name: 'Paris', latitude: 33.66, longitude: -95.55, country: 'United States', admin1: 'Texas', timezone: 'America/Chicago' },
          { name: 'Broken', latitude: 'x' },
          { name: 'Off the map', latitude: 120, longitude: 0 },
        ],
      }),
    })
    const out = await searchPlaces(f, '  Paris ')
    expect(out).toEqual([
      { name: 'Paris', admin: 'Ile-de-France', country: 'France', latitude: 48.85, longitude: 2.35, timezone: 'Europe/Paris' },
      { name: 'Paris', admin: 'Texas', country: 'United States', latitude: 33.66, longitude: -95.55, timezone: 'America/Chicago' },
    ])
    expect(f.calls[0]).toContain('name=Paris&')
    expect(await searchPlaces(f, 'x')).toEqual([])
  })

  it('turns a forecast into the weather card, sends only the coordinates, and refuses one without a temperature', async () => {
    const forecast = {
      current: { temperature_2m: 3.46, apparent_temperature: -1.2, is_day: 1, weather_code: 61, wind_speed_10m: 14.6 },
      daily: {
        time: ['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'],
        weather_code: [61, 3, 0, 95, 71, 45],
        temperature_2m_max: [5.2, 6, 7, 8, 1, 2],
        temperature_2m_min: [-0.6, 1, 2, 3, -4, -3],
        sunrise: ['2026-11-29T08:47', '2026-11-30T08:49'],
        sunset: ['2026-11-29T15:23', '2026-11-30T15:22'],
        precipitation_probability_max: [80, 10],
      },
    }
    const f = fakeFetch({ 'https://api.open-meteo.com/': json(forecast) })
    const w = await fetchForecast(f, { name: 'Oslo', country: 'Norway', latitude: 59.91273, longitude: 10.74609, timezone: 'Europe/Oslo' })
    expect(w).toEqual({
      location: 'Oslo, Norway',
      tempC: 3.5,
      condition: 'rain',
      isDay: true,
      highC: 5,
      lowC: -1,
      sunrise: '08:47',
      sunset: '15:23',
      attribution: 'Weather data by Open-Meteo.com (CC BY 4.0)',
      feelsLikeC: -1,
      windKph: 15,
      precipPct: 80,
      daily: [
        { date: '2026-11-30', condition: 'cloudy', highC: 6, lowC: 1 },
        { date: '2026-12-01', condition: 'clear', highC: 7, lowC: 2 },
        { date: '2026-12-02', condition: 'storm', highC: 8, lowC: 3 },
        { date: '2026-12-03', condition: 'snow', highC: 1, lowC: -4 },
        { date: '2026-12-04', condition: 'fog', highC: 2, lowC: -3 },
      ],
    })
    const q = new URL(f.calls[0]!).searchParams
    expect(q.get('latitude')).toBe('59.9127')
    expect(q.get('longitude')).toBe('10.7461')
    expect(q.get('timezone')).toBe('Europe/Oslo')
    expect(new URL(f.calls[0]!).search).not.toContain('Oslo,')

    const empty = fakeFetch({ 'https://api.open-meteo.com/': json({ current: {}, daily: {} }) })
    await expect(fetchForecast(empty, { name: 'X', latitude: 0, longitude: 0 })).rejects.toThrow('without the current temperature')
  })
})
