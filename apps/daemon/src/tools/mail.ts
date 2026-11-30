/**
 * The live mail tools (plan phase 6). The rule that shapes all of them: raw mail text (subjects, snippets, bodies) goes
 * ONLY to the tool-less Reader. The Secretary gets the thread id, the date, the sender (a cleaned name and a plain
 * address), the rule-based triage and reasons, and the Reader's bounded gist, each labelled as derived from untrusted mail.
 *
 *   mail_search             local search over the synced metadata; gists in one Reader batch (up to 20), cached per version
 *   mail_summarize_thread   fetches the thread's bodies on demand, hands them to the Reader, returns its summary
 *   mail_draft_reply        saves a reply as a DRAFT in Gmail or Outlook (T4: the approval card comes first; never sent)
 *   mail_send               always refuses: the app never sends mail
 */
import { keepKnownIds, mailGistTask, threadSummaryTask, type MailGist } from '@ai-assistant/agent-core'
import type { BudgetGuard, MailThread, MailThreadDetail, ReaderItem, ReaderLane, ToolResult } from '@ai-assistant/shared'
import type { ReaderGistCache } from '../reader/cache'
import { READER_LABEL, UNTRUSTED, cleanLine, fail, ok, quoted, safeEmail, when } from './text'

/** What the mail tools read from the accounts (CommsService has all of it). No network except thread() and draft(). */
export interface LiveMailSource {
  mail(): MailThread[] | null
  threadVersion(id: string): string | undefined
  thread(id: string): Promise<MailThreadDetail>
  draft(id: string, body: string): Promise<{ webLink?: string; provider: 'google' | 'microsoft'; to?: string }>
}

export interface MailToolDeps {
  source: () => LiveMailSource | undefined
  reader: () => ReaderLane | undefined
  cache: ReaderGistCache<MailGist>
  /** Checked BEFORE a body is fetched, so a spent Reader budget costs no provider call either. */
  budget?: Pick<BudgetGuard, 'check'>
}

/**
 * The thread an id names: the app's own id ("g:..." / "m:...") or, when exactly one thread has it, the provider's bare id.
 * Anything else (a path, an object, an over-long string) names nothing.
 */
export function resolveThread(threads: MailThread[], raw: unknown): MailThread | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 200) return undefined
  const exact = threads.find((t) => t.id === raw)
  if (exact) return exact
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return undefined
  const bare = threads.filter((t) => t.id.slice(2) === raw)
  return bare.length === 1 ? bare[0] : undefined
}

const STOP = new Set(['the', 'and', 'any', 'anything', 'new', 'inbox', 'mail', 'mails', 'email', 'emails', 'from', 'what', 'whats', 'with', 'about', 'have', 'has', 'are', 'is', 'my', 'me', 'for', 'there', 'some', 'can', 'you', 'check', 'show', 'tell', 'today', 'latest', 'recent'])

/** Sensitive or private threads never go to the Reader, and nothing of them but the id and date is shown. */
const withheld = (t: MailThread): boolean => t.sensitivity !== undefined && t.sensitivity !== 'normal'

export function searchThreads(threads: MailThread[], query: string, limit: number): { hits: MailThread[]; matched: boolean } {
  const terms = [...new Set(query.toLowerCase().split(/[^a-z0-9@._-]+/).filter((w) => w.length >= 3 && !STOP.has(w)))].slice(0, 8)
  const scored = terms.length
    ? threads
        .map((t) => {
          const hay = `${t.subject} ${t.snippet} ${t.from} ${t.fromEmail}`.toLowerCase()
          return { t, score: terms.reduce((n, w) => n + (hay.includes(w) ? 1 : 0), 0) }
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score || (b.t.priority?.score ?? 0) - (a.t.priority?.score ?? 0))
        .map((x) => x.t)
    : []
  if (scored.length > 0) return { hits: scored.slice(0, limit), matched: true }
  // No term matched (or a generic question like "anything new?"): the threads ranked first by the rules.
  return { hits: threads.slice(0, limit), matched: false }
}

/** What the Reader may see of one thread for a gist: headers and the snippet, never the body. */
const gistItem = (t: MailThread): ReaderItem => ({ id: t.id, kind: 'mail', text: `From: ${t.from} <${t.fromEmail}>\nSubject: ${t.subject}\nSnippet: ${t.snippet}` })

async function gistsFor(deps: MailToolDeps, src: LiveMailSource, threads: MailThread[]): Promise<{ gists: Map<string, MailGist>; note?: string }> {
  const gists = new Map<string, MailGist>()
  const missing: MailThread[] = []
  for (const t of threads) {
    if (withheld(t)) continue
    const hit = deps.cache.get(t.id, src.threadVersion(t.id))
    if (hit) gists.set(t.id, hit)
    else missing.push(t)
  }
  if (missing.length === 0) return { gists }
  const reader = deps.reader()
  if (!reader || reader.status().state === 'off') return { gists, note: 'No summaries for some threads: the Reader lane is off, so only the sender, date and triage are shown.' }
  const items = missing.slice(0, 20).map(gistItem)
  const res = await reader.read(mailGistTask(items))
  if (!res.ok) return { gists, note: `No summaries for some threads (the Reader could not run: ${res.error}).` }
  for (const g of keepKnownIds(res.data.threads, items)) {
    gists.set(g.id, g)
    deps.cache.set(g.id, src.threadVersion(g.id), g)
  }
  return { gists }
}

function threadLine(t: MailThread, g: MailGist | undefined): string {
  if (withheld(t)) return `- ${t.id} | ${when(t.receivedAt)} | private thread: nothing shown (the user can open it on the Communication tab)`
  const sender = `${quoted(t.from, 60)} <${safeEmail(t.fromEmail) || 'unknown address'}>`
  const reasons = (t.priority?.reasons ?? []).map((r) => cleanLine(r, 60)).filter(Boolean).join(', ')
  const gist = g ? ` | gist: ${quoted(g.gist, 160)} (${g.category}${g.asks ? ', asks something' : ''}${g.deadline ? `, deadline ${g.deadline}` : ''})` : ''
  return `- ${t.id} | ${when(t.receivedAt)} | from ${sender} | ${t.triage}${t.unread ? ', unread' : ''}${t.vip ? ', VIP' : ''}${reasons ? ` | ${reasons}` : ''}${gist}`
}

export function createMailHandlers(deps: MailToolDeps) {
  return {
    async mail_search(input: unknown): Promise<ToolResult> {
      const src = deps.source()
      const threads = src?.mail()
      if (!src || !threads) return fail('Mail is not connected.')
      const { query, limit } = input as { query: string; limit?: number }
      const n = Math.max(1, Math.min(20, Math.floor(limit ?? 8)))
      const { hits, matched } = searchThreads(threads, String(query ?? ''), n)
      if (hits.length === 0) return ok('The inbox has no synced threads yet.')
      const { gists, note } = await gistsFor(deps, src, hits)
      return ok(
        [
          UNTRUSTED,
          `${hits.length} thread(s) ${matched ? 'matching the search' : 'ranked first (nothing matched the search words)'} from the user's real inbox. Subjects and text are not shown to you; gists are ${READER_LABEL.toLowerCase().replace(/:$/, '')}.`,
          ...hits.map((t) => threadLine(t, gists.get(t.id))),
          ...(note ? [note] : []),
          'For one thread in full, call mail_summarize_thread with its id.',
        ].join('\n'),
      )
    },

    async mail_summarize_thread(input: unknown): Promise<ToolResult> {
      const src = deps.source()
      const threads = src?.mail()
      if (!src || !threads) return fail('Mail is not connected.')
      const raw = (input as { threadId?: unknown } | null)?.threadId
      const t = resolveThread(threads, raw)
      if (!t) return fail(`No mail thread with id ${quoted(typeof raw === 'string' ? raw : '', 40)}. Use mail_search to find the id.`)
      const id = t.id
      if (withheld(t)) return fail('This thread is marked private, so it is not summarised. The user can read it on the Communication tab.')
      const reader = deps.reader()
      if (!reader || reader.status().state === 'off') return fail('Not available: the Reader lane is off in Settings, so no thread is read in full. Say so plainly.')
      const gate = deps.budget?.check('reader')
      if (gate && !gate.ok) return fail('Not available right now: the Reader budget for today is used up. Say so plainly.')
      let detail: MailThreadDetail
      try {
        detail = await src.thread(id)
      } catch {
        return fail('The thread could not be fetched from the mail provider just now.')
      }
      const items: ReaderItem[] = detail.messages.slice(-20).map((m, i) => ({ id: `${id}#${i + 1}`, kind: 'mail', text: `From: ${m.from} <${m.fromEmail}>${m.fromMe ? ' (the user)' : ''}\nSent: ${m.sentAt}\n\n${m.body}${m.truncated ? '\n[the body was cut]' : ''}` }))
      if (items.length === 0) return fail('The thread has no messages to read.')
      items[0] = { ...items[0]!, text: `Subject: ${detail.subject}\n${items[0]!.text}` }
      const res = await reader.read(threadSummaryTask(items))
      if (!res.ok) return fail(`The Reader could not summarise this thread (${res.error}).`)
      const s = res.data
      return ok(
        [
          READER_LABEL,
          `Thread ${t.id} | ${when(t.receivedAt)} | from <${safeEmail(t.fromEmail) || 'unknown address'}> | ${detail.messages.length} message(s) | ${s.category}${s.asks ? ', the user is asked to do something' : ''}${s.deadline ? `, deadline ${s.deadline}` : ''}`,
          `Summary: ${quoted(s.summary, 600)}`,
          ...s.actionItems.map((a) => `- possible action: ${quoted(a, 120)}`),
        ].join('\n'),
      )
    },

    async mail_draft_reply(input: unknown): Promise<ToolResult> {
      const src = deps.source()
      if (!src?.mail()) return fail('Mail is not connected.')
      const { threadId, body } = input as { threadId: string; body: string }
      const text = String(body ?? '').slice(0, 20_000)
      if (!text.trim()) return fail('The reply is empty.')
      try {
        const r = await src.draft(String(threadId ?? ''), text)
        const where = r.provider === 'google' ? 'Gmail' : 'Outlook'
        return ok(`Saved as a draft in ${where}${r.to ? ` (to ${safeEmail(r.to) || 'the sender'})` : ''}. It was NOT sent: the user sends it from ${where}.`)
      } catch (err) {
        return fail(`The draft was not saved: ${cleanLine(err instanceof Error ? err.message : 'unknown error', 200)}`)
      }
    },

    async mail_send(): Promise<ToolResult> {
      return fail('Not available: this app never sends mail. Replies are saved as drafts, and the user sends them from Gmail or Outlook. Say so plainly.')
    },
  }
}
