import { describe, expect, it } from 'vitest'
import { journalNotePath, parseWikiLinks, resolveLink, VAULT_LAYER_FOLDERS } from '@ai-assistant/shared'
import { buildSnapshot } from '@ai-assistant/shared/fixtures'
import { journalPath } from '@ai-assistant/shared/fixtures'

describe('parseWikiLinks', () => {
  it('reads target, heading, alias, embed and offset', () => {
    const body = 'See [[30-knowledge/sqlite-wal#Good to remember|WAL notes]] and ![[diagram]] then [[people/dana.md]].'
    const links = parseWikiLinks(body)
    expect(links).toEqual([
      { raw: '[[30-knowledge/sqlite-wal#Good to remember|WAL notes]]', target: '30-knowledge/sqlite-wal', heading: 'Good to remember', alias: 'WAL notes', index: 4, embed: false },
      { raw: '![[diagram]]', target: 'diagram', index: 63, embed: true },
      { raw: '[[people/dana.md]]', target: 'people/dana', index: 81, embed: false },
    ])
    expect(body.slice(links[1]!.index, links[1]!.index + links[1]!.raw.length)).toBe('![[diagram]]')
  })

  it('ignores links in fenced code and inline code, and same-note heading links', () => {
    const body = ['real [[a]]', '```', '[[in-fence]]', '```', 'inline `[[in-span]]` and ``[[double `tick`]]``', '~~~md', '[[tilde-fence]]', '~~~', '[[#heading only]] [[b]]'].join('\n')
    expect(parseWikiLinks(body).map((l) => l.target)).toEqual(['a', 'b'])
  })

  it('an unclosed fence hides the rest of the note (like a markdown renderer)', () => {
    expect(parseWikiLinks('[[a]]\n```\n[[b]]').map((l) => l.target)).toEqual(['a'])
  })

  it('keeps offsets right across CRLF and code blanking', () => {
    const body = 'x `code`\r\n[[target|t]]'
    const [l] = parseWikiLinks(body)
    expect(body.slice(l!.index)).toBe('[[target|t]]')
  })

  it('refuses nested brackets, newlines and empty targets; caps the length', () => {
    expect(parseWikiLinks('[[a\nb]] [[]] [[ |x]] [[' + 'y'.repeat(301) + ']]')).toEqual([])
  })
})

describe('resolveLink', () => {
  const paths = ['30-knowledge/people/dana-reyes.md', '40-projects/atlas/README.md', '40-projects/site/README.md', '30-knowledge/sqlite-wal.md', '10-strategy/q4.md', '20-journal/q4.md']

  it('exact path with or without .md, case-insensitive', () => {
    expect(resolveLink('30-knowledge/sqlite-wal', paths)).toBe('30-knowledge/sqlite-wal.md')
    expect(resolveLink('30-Knowledge/SQLite-WAL.md', paths)).toBe('30-knowledge/sqlite-wal.md')
    expect(resolveLink('/30-knowledge/sqlite-wal', paths)).toBe('30-knowledge/sqlite-wal.md')
  })

  it('bare names and path suffixes; ties go to the nearest note, then the shortest path', () => {
    expect(resolveLink('dana-reyes', paths)).toBe('30-knowledge/people/dana-reyes.md')
    expect(resolveLink('people/dana-reyes', paths)).toBe('30-knowledge/people/dana-reyes.md')
    expect(resolveLink('README', paths, { fromPath: '40-projects/site/notes.md' })).toBe('40-projects/site/README.md')
    expect(resolveLink('README', paths, { fromPath: '40-projects/atlas/x.md' })).toBe('40-projects/atlas/README.md')
    expect(resolveLink('q4', paths, { fromPath: '20-journal/2026/x.md' })).toBe('20-journal/q4.md')
    // Same result whatever order the paths come in.
    expect(resolveLink('README', [...paths].reverse())).toBe(resolveLink('README', paths))
    expect(resolveLink('ople/dana-reyes', paths)).toBeUndefined()
  })

  it('aliases after paths; unknown targets are undefined', () => {
    const aliases = new Map([['dana', '30-knowledge/people/dana-reyes.md']])
    expect(resolveLink('Dana', paths, { aliases })).toBe('30-knowledge/people/dana-reyes.md')
    expect(resolveLink('nobody', paths, { aliases })).toBeUndefined()
    expect(resolveLink('   ', paths)).toBeUndefined()
  })

  it('every [[link]] in the fixture notes resolves (the fixtures promise it)', () => {
    const notes = buildSnapshot(new Date('2026-11-30T10:00:00Z')).notes
    const all = notes.map((n) => n.path)
    const unresolved = notes.flatMap((n) => parseWikiLinks(n.body).filter((l) => !resolveLink(l.target, all, { fromPath: n.path })).map((l) => `${n.path}: ${l.target}`))
    expect(unresolved).toEqual([])
  })
})

describe('journalNotePath and the layout', () => {
  it('uses the local calendar day, like the fixtures', () => {
    const d = new Date(2026, 0, 5, 23, 30)
    expect(journalNotePath(d)).toBe('20-journal/2026/2026-01-05.md')
    expect(journalNotePath(d)).toBe(journalPath(d))
    expect(() => journalNotePath(new Date('nope'))).toThrow()
  })

  it('the layer folders match the fixture paths', () => {
    expect(Object.values(VAULT_LAYER_FOLDERS)).toEqual(['00-core', '10-strategy', '20-journal', '30-knowledge', '40-projects', '50-inbox'])
  })
})
