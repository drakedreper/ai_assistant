import { buildSnapshot } from '@ai-assistant/shared/fixtures'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { Snapshot } from '@ai-assistant/shared'
import { MarketsCard } from './MarketsCard'

/** Atlas tiles are the user's own positions: Guest mode blurs them through data-sensitive. Sample tiles stay unmarked. */

const base = buildSnapshot(new Date('2026-11-30T10:00:00.000Z'))
let current: Snapshot = base

// Server rendering reads the store's initial (empty) state, so useSnap is pointed at the snapshot under test.
vi.mock('../../../state/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../state/store')>()),
  useSnap: <T,>(selector: (d: Snapshot) => T) => selector(current),
}))

function render(sources: Array<'atlas' | 'sample' | undefined>): string {
  const markets = sources.map((source, i) => ({ symbol: `S${i}`, label: `Label ${i}`, price: 10 + i, changePct: 1, series: [1, 2, 3], ...(source ? { source } : {}) }))
  current = { ...base, world: { ...base.world, markets } }
  return renderToStaticMarkup(<MarketsCard />)
}

describe('MarketsCard data-sensitive', () => {
  it('marks atlas tiles and only atlas tiles', () => {
    const html = render(['atlas', 'sample', undefined])
    const tiles = html.match(/<li[^>]*>/g) ?? []
    expect(tiles).toHaveLength(3)
    expect(tiles[0]).toContain('data-sensitive')
    expect(tiles[1]).not.toContain('data-sensitive')
    expect(tiles[2]).not.toContain('data-sensitive')
  })
})
