import { decodeEntities } from '../world/feeds'

/**
 * Mail text is untrusted: it is shown as plain text only (never HTML), with control and invisible characters removed and
 * a length cap. Line breaks are kept for message bodies (they carry meaning there); snippets are one line.
 */

const INVISIBLE_RANGES: Array<[number, number]> = [
  [0x00, 0x08],
  [0x0b, 0x0c],
  [0x0e, 0x1f],
  [0x7f, 0x9f],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x2069],
  [0xfeff, 0xfeff],
]
const INVISIBLE = new RegExp(`[${INVISIBLE_RANGES.map(([a, b]) => `${String.fromCodePoint(a)}-${String.fromCodePoint(b)}`).join('')}]`, 'gu')

/**
 * Anyone can send the owner mail, so every helper here must run in time linear in its input, and the input is cut before
 * any parsing (a regex that backtracks on "<<<<..." once froze the daemon's event loop for seconds per 80 KB).
 */
export const MAX_HTML_CHARS = 256 * 1024
export const MAX_HEADER_CHARS = 8 * 1024

/** One line: entities decoded, invisible characters dropped, whitespace collapsed, capped. */
export function oneLineText(raw: string | undefined, max: number): string {
  if (!raw) return ''
  const src = raw.length > max * 8 + 64 ? raw.slice(0, max * 8 + 64) : raw
  let s = decodeEntities(src).replace(INVISIBLE, ' ').replace(/\s+/g, ' ').trim()
  if (s.length > max) s = `${s.slice(0, max - 3).replace(/\s+\S*$/, '')}...`
  return s
}

const DROPPED_BLOCKS = ['script', 'style', 'head']
const ENDS_TAG_NAME = (c: string | undefined): boolean => c === undefined || c === '>' || c === '/' || c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f'

/** Remove <script>, <style> and <head> blocks with one forward scan (an unclosed one drops the rest). */
function dropBlocks(html: string): string {
  const lower = html.toLowerCase()
  const out: string[] = []
  let i = 0
  while (i < html.length) {
    const lt = lower.indexOf('<', i)
    if (lt < 0) {
      out.push(html.slice(i))
      break
    }
    const tag = DROPPED_BLOCKS.find((t) => lower.startsWith(t, lt + 1) && ENDS_TAG_NAME(lower[lt + 1 + t.length]))
    if (!tag) {
      out.push(html.slice(i, lt + 1))
      i = lt + 1
      continue
    }
    out.push(html.slice(i, lt), ' ')
    const close = lower.indexOf(`</${tag}`, lt + 1)
    const end = close < 0 ? -1 : lower.indexOf('>', close)
    i = end < 0 ? html.length : end + 1
  }
  return out.join('')
}

/** HTML to readable text: block ends become line breaks, tags and scripts go, entities are decoded. */
export function htmlToText(html: string): string {
  return decodeEntities(
    dropBlocks(html.length > MAX_HTML_CHARS ? html.slice(0, MAX_HTML_CHARS) : html)
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, '\n')
      // [^<>]: a failed match stops at the next "<", so the scan stays linear.
      .replace(/<[^<>]*>/g, ' '),
  )
}

/** A message body as plain text: line breaks kept (at most two in a row), invisible characters dropped, capped. */
export function bodyText(raw: string, max = 20_000): { text: string; truncated: boolean } {
  const cut = raw.length > max * 4
  let s = (cut ? raw.slice(0, max * 4) : raw).replace(/\r\n?/g, '\n').replace(INVISIBLE, '')
  s = s
    .split('\n')
    .map((l) => l.replace(/[ \t]+/g, ' ').trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (s.length <= max && !cut) return { text: s, truncated: false }
  return { text: `${s.slice(0, max)}\n...`, truncated: true }
}

/** "Name <a@b.c>", "\"Last, First\" <a@b.c>" or "a@b.c" to {name, email}. Lower-cased email; the name falls back to it. */
export function parseAddress(raw: string | undefined): { name: string; email: string } {
  const s = oneLineText(raw ?? '', 300)
  const m = /^\s*"?([^"<]*?)"?\s*<([^<>\s]+@[^<>\s]+)>\s*$/.exec(s)
  if (m) {
    const email = m[2]!.toLowerCase()
    return { name: m[1]!.trim() || email, email }
  }
  const e = /([^\s<>",;]+@[^\s<>",;]+)/.exec(s)
  const email = (e?.[1] ?? '').toLowerCase()
  return { name: email || s || 'Unknown sender', email }
}

/** Every address in a To or Cc header ("a <x@y>, b@z"): split on separators (linear), keep the parts with an inner "@". */
export function parseAddressList(raw: string | undefined): string[] {
  if (!raw) return []
  const out: string[] = []
  for (const part of raw.slice(0, MAX_HEADER_CHARS).split(/[\s<>",;:]+/)) {
    const at = part.indexOf('@')
    if (at > 0 && part.lastIndexOf('@') < part.length - 1) out.push(part.toLowerCase())
    if (out.length === 50) break
  }
  return out
}

/** A plausible single mail address with nothing that could break a header (no spaces, quotes, CR or LF). */
export const isHeaderSafeAddress = (s: string): boolean => /^[A-Za-z0-9._%+'-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,63}$/.test(s)
