import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handBackToAtlas, startMoney } from '../../api/moneyClient'
import { runBannerAction, type BannerApi } from './components/MockBanner'

/**
 * Integrator wiring (Wave 1, batch 2): the Money banner uses the daemon's Start and Hand back routes (p3d), not the Money
 * switch, for the two actions whose meaning is not "switch Money on or off".
 */

function fakeApi(start = { accepted: true } as { accepted: boolean; reason?: string }, back = { accepted: true } as { accepted: boolean; reason?: string }) {
  const calls: string[] = []
  const api: BannerApi = {
    openAtlas: async () => void calls.push('open'),
    saveMoneySettings: async (on) => void calls.push(on ? 'settings:on' : 'settings:off'),
    startMoney: async () => (calls.push('start'), start),
    handBackToAtlas: async () => (calls.push('handback'), back),
  }
  return { api, calls }
}

describe('runBannerAction', () => {
  it('Start with Money on asks the daemon to start Atlas again, not the switch', async () => {
    const f = fakeApi()
    expect(await runBannerAction('start', true, f.api)).toBeNull()
    expect(f.calls).toEqual(['start'])
  })

  it('Start with Money off switches Money on (that starts Atlas)', async () => {
    const f = fakeApi()
    expect(await runBannerAction('start', false, f.api)).toBeNull()
    expect(f.calls).toEqual(['settings:on'])
  })

  it('Hand back stops Atlas through the hand-back route and leaves Money on', async () => {
    const f = fakeApi()
    expect(await runBannerAction('handback', true, f.api)).toBeNull()
    expect(f.calls).toEqual(['handback'])
  })

  it('Off switches Money off and Open opens Atlas', async () => {
    const f = fakeApi()
    await runBannerAction('off', true, f.api)
    await runBannerAction('open', true, f.api)
    expect(f.calls).toEqual(['settings:off', 'open'])
  })

  it('a refused start or hand back shows the daemon reason', async () => {
    expect(await runBannerAction('start', true, fakeApi({ accepted: false, reason: 'Atlas.exe is open' }).api)).toBe('Atlas.exe is open')
    expect(await runBannerAction('handback', true, fakeApi(undefined, { accepted: false }).api)).toBe('Atlas could not be handed back.')
  })
})

describe('moneyClient: start and hand back', () => {
  let calls: Array<{ url: string; method: string; body: unknown }>
  let answer: { status: number; json: unknown }
  beforeEach(() => {
    calls = []
    answer = { status: 200, json: { accepted: true } }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { method: string; body?: string }) => {
        calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : undefined })
        return { status: answer.status, text: async () => JSON.stringify(answer.json) }
      }),
    )
  })
  afterEach(() => vi.unstubAllGlobals())

  it('POSTs an empty JSON body to /api/money/start and /api/money/hand-back', async () => {
    expect(await startMoney()).toEqual({ accepted: true })
    expect(await handBackToAtlas()).toEqual({ accepted: true })
    expect(calls).toMatchObject([
      { method: 'POST', url: '/api/money/start', body: {} },
      { method: 'POST', url: '/api/money/hand-back', body: {} },
    ])
  })

  it('an answer it does not understand is a refusal, not a success', async () => {
    answer.json = { ok: 1 }
    expect((await startMoney()).accepted).toBe(false)
    expect((await handBackToAtlas()).accepted).toBe(false)
  })
})
