import { describe, expect, it } from 'vitest'
import { Note } from '@ai-assistant/shared'
import { FRONTMATTER_LIMITS, parseNote, plainExcerpt, serializeNote, toNote, updateFrontmatter } from '../src/brain/frontmatter'

const info = { hash: 'a'.repeat(64), mtime: new Date('2026-11-30T08:00:00Z') }

describe('frontmatter: strict flat YAML', () => {
  it('reads flat keys, lists and the body; keeps key order', () => {
    const p = parseNote('---\ntitle: SQLite WAL\nzeta: 1\ntags: [db, sqlite]\nalpha: true\nempty:\n---\n# Body\n')
    expect(p.error).toBeUndefined()
    expect([...p.data.keys()]).toEqual(['title', 'zeta', 'tags', 'alpha', 'empty'])
    expect(p.data.get('tags')).toEqual(['db', 'sqlite'])
    expect(p.data.get('empty')).toBeNull()
    expect(p.body).toBe('# Body\n')
  })

  it.each([
    ['anchors', '---\na: &x hi\nb: *x\n---\nbody'],
    ['an anchor alone', '---\na: &x hi\n---\nbody'],
    ['explicit tags', '---\na: !!binary aGk=\n---\nbody'],
    ['nested objects', '---\na:\n  b: 1\n---\nbody'],
    ['nested lists', '---\na:\n  - [1, 2]\n---\nbody'],
    ['objects in lists', '---\na:\n  - b: 1\n---\nbody'],
    ['duplicate keys', '---\na: 1\na: 2\n---\nbody'],
    ['a list at the top', '---\n- a\n- b\n---\nbody'],
    ['invalid YAML', '---\na: [unclosed\n---\nbody'],
    ['a merge key bomb', '---\nbase: &b {x: 1}\nother:\n  <<: *b\n---\nbody'],
  ])('refuses %s: body-only note with an error, never thrown', (_name, text) => {
    const p = parseNote(text)
    expect(p.hasFrontmatter).toBe(true)
    expect(p.error).toBeTruthy()
    expect(p.data.size).toBe(0)
    expect(p.body).toBe('body')
  })

  it('caps the size, the key count and value length', () => {
    expect(parseNote('---\na: ' + 'x'.repeat(FRONTMATTER_LIMITS.bytes) + '\n---\nb').error).toMatch(/too large/)
    expect(parseNote('---\n' + Array.from({ length: 65 }, (_, i) => `k${i}: 1`).join('\n') + '\n---\nb').error).toMatch(/too many keys/)
    expect(parseNote('---\na: ' + 'x'.repeat(FRONTMATTER_LIMITS.valueLength + 1) + '\n---\nb').error).toMatch(/too long/)
  })

  it('a file without a fence (or never closed) is all body', () => {
    expect(parseNote('# Just a note').hasFrontmatter).toBe(false)
    expect(parseNote('---\ntitle: x\nno close').body).toBe('---\ntitle: x\nno close')
  })

  it('keeps CRLF files CRLF and the body byte for byte when a property changes', () => {
    const text = '---\r\ntitle: Old\r\ncustom: keep me\r\ntags:\r\n  - a\r\n---\r\n# Body\r\nline two\r\n'
    const out = updateFrontmatter(text, { title: 'New', status: 'active' })
    expect(out).toBe('---\r\ntitle: New\r\ncustom: keep me\r\ntags:\r\n  - a\r\nstatus: active\r\n---\r\n# Body\r\nline two\r\n')
    expect(out.replace(/\r\n/g, '')).not.toContain('\n')
    const lf = updateFrontmatter('---\ntitle: a\n---\nbody\n', { title: undefined, x: 1 })
    expect(lf).toBe('---\nx: 1\n---\nbody\n')
  })

  it('round-trips: serialize(parse(x)) keeps unknown keys, values and order', () => {
    const text = '---\nid: n1\nweird_key: "quoted: colon"\nn: 3\nlist:\n  - one\n  - 2\n---\nbody\n'
    const p = parseNote(text)
    const again = parseNote(serializeNote(p))
    expect([...again.data.entries()]).toEqual([...p.data.entries()])
    expect(again.body).toBe(p.body)
  })

  it('refuses to update a note whose frontmatter it could not read', () => {
    expect(() => updateFrontmatter('---\na: &x 1\n---\nb', { title: 'x' })).toThrow(/cannot update/)
  })
})

describe('toNote', () => {
  it('maps to a schema-valid shared Note; the folder decides the layer, not the frontmatter', () => {
    const p = parseNote('---\ntitle: Persona\nlayer: semantic\ntype: core\nimportance: 5\nsensitivity: private\ntags: [a, "#b"]\naliases: [Mira]\ncreated: 2026-01-01\n---\n# Heading\ntext [[x]]\n')
    const n = toNote('00-core/persona.md', p, info)
    expect(Note.safeParse(n).success).toBe(true)
    expect(n.layer).toBe('core')
    expect(n).toMatchObject({ title: 'Persona', type: 'core', importance: 5, sensitivity: 'private', tags: ['a', 'b'], aliases: ['Mira'], hash: info.hash })
    expect(n.created).toBe('2026-01-01T00:00:00.000Z')
    expect(n.updated).toBe(info.mtime.toISOString())
  })

  it('falls back to defaults on bad values; title from the heading, then the file name', () => {
    const n = toNote('30-knowledge/sqlite.md', parseNote('---\nimportance: 9\nstatus: weird\nsensitivity: shh\n---\n# SQLite notes\n'), info)
    expect(n).toMatchObject({ importance: 3, status: 'active', sensitivity: 'normal', title: 'SQLite notes', type: 'concept' })
    expect(toNote('50-inbox/raw-idea.md', parseNote('no heading'), info).title).toBe('raw-idea')
  })

  it('a quarantined path is always quarantined', () => {
    expect(toNote('50-inbox/_quarantine/m.md', parseNote('---\nquarantined: false\n---\nx'), info).quarantined).toBe(true)
    expect(toNote('50-inbox/m.md', parseNote('x'), info).quarantined).toBeUndefined()
  })

  it('excerpts are plain text', () => {
    expect(plainExcerpt('# T\n> [!note] Callout\n> quoted **bold** [[a/b|Alias]] [link](http://x)\n```\ncode\n```\nend')).toBe('T quoted bold Alias link end')
    expect(plainExcerpt('x'.repeat(400)).length).toBe(280)
  })
})
