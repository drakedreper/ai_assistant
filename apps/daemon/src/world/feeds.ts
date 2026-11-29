import { createHash } from 'node:crypto'
import type { NewsItem, NewsTopic, WorldFeed } from '@ai-assistant/shared'
import { fetchJson, fetchText, safeHost, safeHttpUrl, type FetchLike } from './fetch'

/**
 * News for the World screen: Hacker News (its public Algolia API, no key) and any RSS or Atom feeds the user added.
 *
 * Feed text is untrusted. It is reduced to plain text here (tags stripped, entities decoded, length capped), links are
 * only kept when they are plain http or https, and the UI renders all of it as text. Nothing here is ever handed to a
 * Claude lane with tools.
 */

/** A story before ranking. */
export interface RawStory {
  title: string
  url: string
  source: string
  publishedAt: string
  topic: NewsTopic
  via: 'rss' | 'hn'
  snippet: string
  points?: number
  comments?: number
}

const MAX_TITLE = 300
const MAX_SNIPPET = 280

// ------------------------------------------------------------------------------------------------ text clean-up

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '-', mdash: '-', hellip: '...', rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', laquo: '"', raquo: '"', copy: '(c)', reg: '(R)', trade: '(TM)', eacute: 'e', egrave: 'e', aacute: 'a', agrave: 'a', ouml: 'o', uuml: 'u', auml: 'a', oslash: 'o', aring: 'a', aelig: 'ae' }

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return ''
      return String.fromCodePoint(cp)
    }
    return NAMED[e.toLowerCase()] ?? m
  })
}

/**
 * Control, zero-width, bidirectional and BOM characters, built from code points (never typed literally: an invisible
 * character in source is easy to lose or corrupt).
 */
const INVISIBLE_RANGES: Array<[number, number]> = [
  [0x00, 0x1f],
  [0x7f, 0x9f],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x2069],
  [0xfeff, 0xfeff],
]
const INVISIBLE = new RegExp(`[${INVISIBLE_RANGES.map(([a, b]) => `${String.fromCodePoint(a)}-${String.fromCodePoint(b)}`).join('')}]`, 'gu')

/** Plain, single-line text: CDATA unwrapped, tags removed, entities decoded, control and invisible characters dropped. */
export function plainText(raw: string | undefined, max: number): string {
  if (!raw) return ''
  let s = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  // Feeds often escape their HTML once (&lt;p&gt;): decode, then strip tags, then decode what was inside the tags' text.
  s = decodeEntities(s)
  s = s.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]*>/g, ' ')
  s = decodeEntities(s)
  s = s.replace(INVISIBLE, ' ')
  s = s.replace(/\s+/g, ' ').trim()
  if (s.length > max) s = `${s.slice(0, max - 3).replace(/\s+\S*$/, '')}...`
  return s
}

// ------------------------------------------------------------------------------------------------ RSS and Atom

function tag(block: string, names: string[]): string | undefined {
  for (const n of names) {
    const re = new RegExp(`<${n}(?:\\s[^>]*)?>([\\s\\S]*?)</${n}>`, 'i')
    const m = re.exec(block)
    if (m?.[1] !== undefined && m[1].trim() !== '') return m[1]
  }
  return undefined
}

function attr(tagText: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i').exec(tagText)
  return m ? (m[2] ?? m[3]) : undefined
}

/** Atom: <link rel="alternate" href="..."/> (or the first link without rel). RSS: <link>text</link>. */
function linkOf(block: string): string | undefined {
  const atomLinks = block.match(/<link\b[^>]*\/?>/gi) ?? []
  let fallback: string | undefined
  for (const l of atomLinks) {
    const href = attr(l, 'href')
    if (!href) continue
    const rel = attr(l, 'rel')
    if (!rel || rel === 'alternate') return decodeEntities(href)
    fallback ??= decodeEntities(href)
  }
  const text = tag(block, ['link'])
  if (text) return plainText(text, 2000)
  const guid = tag(block, ['guid'])
  if (guid && /^https?:/i.test(guid.trim())) return plainText(guid, 2000)
  return fallback
}

function dateOf(block: string): string | undefined {
  const raw = tag(block, ['pubDate', 'published', 'updated', 'dc:date', 'date'])
  if (!raw) return undefined
  const t = Date.parse(plainText(raw, 100))
  return Number.isFinite(t) ? new Date(t).toISOString() : undefined
}

/** Parse an RSS 2.0, RSS 1.0 (RDF) or Atom document into stories. Tolerant: a malformed item is skipped, not fatal. */
export function parseFeed(xml: string, feed: WorldFeed, now: Date): RawStory[] {
  const doc = xml.replace(/<!--[\s\S]*?-->/g, '')
  const channelTitle = plainText(tag(doc.replace(/<(item|entry)\b[\s\S]*?<\/\1>/gi, ''), ['title']), 60)
  const source = feed.name?.trim() || channelTitle || safeHost(feed.url)
  const blocks = doc.match(/<(item|entry)\b[\s\S]*?<\/(item|entry)>/gi) ?? []
  const out: RawStory[] = []
  for (const b of blocks.slice(0, 60)) {
    const title = plainText(tag(b, ['title']), MAX_TITLE)
    const url = safeHttpUrl(linkOf(b))
    if (!title || !url) continue
    out.push({
      title,
      url,
      source,
      publishedAt: dateOf(b) ?? now.toISOString(),
      topic: feed.topic,
      via: 'rss',
      snippet: plainText(tag(b, ['description', 'summary', 'content:encoded', 'content']), MAX_SNIPPET),
    })
  }
  return out
}

export async function fetchFeed(fetchFn: FetchLike, feed: WorldFeed, now: Date): Promise<RawStory[]> {
  const xml = await fetchText(fetchFn, feed.url, { accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5' })
  return parseFeed(xml, feed, now)
}

// ------------------------------------------------------------------------------------------------ Hacker News

const HN_FRONT_PAGE = 'https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=30'
const AI_WORDS = /\b(ai|llm|llms|gpt|claude|gemini|openai|anthropic|neural|machine learning|deep learning|transformer|diffusion|agents?)\b/i

export async function fetchHackerNews(fetchFn: FetchLike): Promise<RawStory[]> {
  const data = (await fetchJson(fetchFn, HN_FRONT_PAGE)) as { hits?: unknown }
  const hits = Array.isArray(data?.hits) ? data.hits : []
  const out: RawStory[] = []
  for (const h of hits as Array<Record<string, unknown>>) {
    if (!h || typeof h !== 'object') continue
    const id = typeof h.objectID === 'string' && /^\d{1,12}$/.test(h.objectID) ? h.objectID : undefined
    const title = plainText(typeof h.title === 'string' ? h.title : '', MAX_TITLE)
    if (!id || !title) continue
    const discussion = `https://news.ycombinator.com/item?id=${id}`
    const url = safeHttpUrl(typeof h.url === 'string' ? h.url : undefined) ?? discussion
    const points = typeof h.points === 'number' && Number.isInteger(h.points) ? h.points : undefined
    const comments = typeof h.num_comments === 'number' && Number.isInteger(h.num_comments) ? h.num_comments : undefined
    const t = typeof h.created_at === 'string' ? Date.parse(h.created_at) : NaN
    out.push({
      title,
      url,
      source: url === discussion ? 'Hacker News' : safeHost(url).replace(/^www\./, ''),
      publishedAt: Number.isFinite(t) ? new Date(t).toISOString() : new Date().toISOString(),
      topic: AI_WORDS.test(title) ? 'ai' : 'tech',
      via: 'hn',
      snippet: '',
      ...(points !== undefined ? { points } : {}),
      ...(comments !== undefined ? { comments } : {}),
    })
  }
  return out
}

// ------------------------------------------------------------------------------------------------ ranking

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Rank on this PC, without Claude: a story scores by how many of the user's interest words it mentions (title counts
 * more than snippet), plus a little for Hacker News points and freshness. The "why" says plainly what matched, or that
 * nothing did. When the Reader lane exists it replaces this with note-aware ranking.
 */
export function rankStories(stories: RawStory[], interests: string[], now: Date): NewsItem[] {
  const terms = interests
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .map((t) => ({ t, re: new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(t)}($|[^\\p{L}\\p{N}])`, 'iu') }))

  const seen = new Set<string>()
  const items: NewsItem[] = []
  for (const s of stories) {
    const key = s.url.replace(/[#?].*$/, '').replace(/\/$/, '').toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const inTitle = terms.filter((x) => x.re.test(s.title)).map((x) => x.t)
    const inSnippet = terms.filter((x) => !inTitle.includes(x.t) && x.re.test(s.snippet)).map((x) => x.t)
    const ageH = Math.max(0, (now.getTime() - Date.parse(s.publishedAt)) / 3_600_000)
    const fresh = ageH < 6 ? 0.08 : ageH < 24 ? 0.04 : 0
    const pop = s.points !== undefined ? Math.min(0.12, Math.log10(1 + s.points) * 0.04) : 0
    const match = Math.min(0.75, inTitle.length * 0.35 + inSnippet.length * 0.15)
    const score = Math.round(Math.min(1, 0.1 + match + fresh + pop) * 100) / 100
    const matched = [...inTitle, ...inSnippet]
    const why =
      matched.length > 0
        ? `Mentions ${matched.slice(0, 3).map((m) => `"${m}"`).join(', ')} from your interests.`
        : terms.length === 0
          ? 'Not ranked for you yet: add a few interests in Settings, Integrations.'
          : 'Nothing from your interests. Filed, not pushed.'
    const summary = s.snippet || (s.via === 'hn' ? `${s.points ?? 0} points and ${s.comments ?? 0} comments on Hacker News.` : '')
    items.push({
      id: `nw-${createHash('sha256').update(key).digest('hex').slice(0, 16)}`,
      title: s.title,
      source: s.source,
      url: s.url,
      publishedAt: s.publishedAt,
      topic: s.topic,
      via: s.via,
      ...(s.points !== undefined ? { points: s.points } : {}),
      ...(s.comments !== undefined ? { comments: s.comments } : {}),
      summary,
      summaryBy: 'source',
      relevance: { score, why },
    })
  }
  return items.sort((a, b) => b.relevance.score - a.relevance.score || b.publishedAt.localeCompare(a.publishedAt))
}
