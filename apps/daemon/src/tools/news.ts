/**
 * news_briefing, live (plan phase 6): the stories WorldService ranked, when news is switched on and fetched. Feed text is
 * untrusted: titles and summaries are cleaned, quoted and labelled, and no link is passed on.
 */
import { buildSnapshot } from '@ai-assistant/shared/fixtures'
import type { ToolResult, WorldSnapshot } from '@ai-assistant/shared'
import { UNTRUSTED, ok, quoted } from './text'

export interface LiveNewsSource {
  compose(fx: WorldSnapshot): WorldSnapshot
}

/** The live news, or undefined while news is not live (the sample tool answers then). */
export function liveNews(src: LiveNewsSource | undefined, now: Date): WorldSnapshot['news'] | undefined {
  if (!src) return undefined
  const w = src.compose(buildSnapshot(now).world)
  return w.sources?.news.state === 'live' ? w.news : undefined
}

export function createNewsHandlers(deps: { source: () => LiveNewsSource | undefined; now: () => Date }) {
  return {
    async news_briefing(input: unknown): Promise<ToolResult> {
      const news = liveNews(deps.source(), deps.now()) ?? []
      const want = String((input as { topic?: unknown }).topic ?? '').trim().toLowerCase().slice(0, 40)
      const items = news.filter((n) => !want || n.topic === want || n.title.toLowerCase().includes(want)).slice(0, 5)
      if (items.length === 0) return ok(`No live news items${want ? ` for ${quoted(want, 40)}` : ''}.`)
      return ok(
        [
          UNTRUSTED,
          `Top ${items.length} live stories, ranked for the user on this PC:`,
          ...items.map((n, i) => `${i + 1}. ${quoted(n.title, 140)} (${quoted(n.source, 40)}, ${n.topic})${n.summary ? ` | ${quoted(n.summary, 200)}` : ''}`),
        ].join('\n'),
      )
    },
  }
}
