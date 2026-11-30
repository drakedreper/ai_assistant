import { describe, expect, it } from 'vitest'
import type { Snapshot } from '@ai-assistant/shared'
import { buildSnapshot } from '@ai-assistant/shared/fixtures'
import { createMockToolBindings } from '../src'
import { NOW } from './helpers'

/**
 * The tools that show what the dashboard shows read the LIVE dashboard (MockToolOptions.live): world_today (weather and
 * market tiles, each marked live or sample) and worklog_status (the real sessions), never the samples while a live one exists.
 */

const call = async (live: (() => Snapshot | undefined) | undefined, name: string, input: unknown = {}) => {
  const b = createMockToolBindings({ now: () => NOW, ...(live ? { live } : {}) }).find((t) => t.spec.name === name)!
  return b.handler(input)
}

function liveDash(): Snapshot {
  const s = buildSnapshot(NOW)
  return {
    ...s,
    world: {
      ...s.world,
      weather: { ...s.world.weather, location: 'Oslo', tempC: 4.2, condition: 'rain', highC: 6, lowC: 2 },
      markets: [{ symbol: 'NVDA', label: 'NVIDIA', price: 141.2, changePct: 2.5, series: [1, 2], source: 'atlas', changeBasis: 'day', asOf: '2026-11-29' }],
      sources: { weather: { state: 'live' }, news: { state: 'live' }, markets: { state: 'live' } },
    },
    sessions: [{ ...s.sessions[0]!, id: 'live-session', title: 'The real session', status: 'waiting_input' }],
  } as Snapshot
}

describe('world_today', () => {
  it('reads the live weather and market tiles and says they are live', async () => {
    const r = await call(liveDash, 'world_today')
    expect(r.isError).toBeFalsy()
    expect(r.text).toContain('Weather (live): Oslo, 4°C rain')
    expect(r.text).toContain('Market tiles (live')
    expect(r.text).toContain('NVDA (NVIDIA): 141.2 | +2.50% on the day | as of 2026-11-29')
  })

  it('sample tiles are labelled as not real, so she never presents them as the markets today', async () => {
    const sample = (): Snapshot => {
      const s = liveDash()
      return { ...s, world: { ...s.world, markets: [{ symbol: 'SPX', label: 'S&P 500', price: 5000, changePct: 0.4, series: [], source: 'sample' }], sources: { ...s.world.sources!, markets: { state: 'sample' } } } }
    }
    const r = await call(sample, 'world_today')
    expect(r.text).toContain('SAMPLE quotes, not real market data')
    expect(r.text).not.toContain('Market tiles (live')
  })

  it('without a live dashboard it uses the samples and says so', async () => {
    const r = await call(undefined, 'world_today')
    expect(r.text).toContain('SAMPLE')
  })
})

describe('worklog_status', () => {
  it('reads the live sessions, not the sample ones', async () => {
    const r = await call(liveDash, 'worklog_status')
    expect(r.text).toContain('The real session')
    expect(r.text).toContain('1 need you')
    const sample = await call(undefined, 'worklog_status')
    expect(sample.text).not.toContain('The real session')
  })

  it('a live source that throws falls back to the samples instead of failing', async () => {
    const r = await call(() => {
      throw new Error('snapshot failed')
    }, 'worklog_status')
    expect(r.isError).toBeFalsy()
  })
})
