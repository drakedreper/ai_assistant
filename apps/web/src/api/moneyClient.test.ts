import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadMoneyStatus, openAtlas, refreshMoney, saveMoneySettings } from './moneyClient'

/** The Money client talks to the daemon's reserved routes; answers are checked against the shared schemas. */

function fakeFetch(answers: Array<{ status?: number; body: unknown }>) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    const a = answers.shift() ?? { body: {} }
    const status = a.status ?? 200
    return { status, text: async () => JSON.stringify(a.body) } as unknown as Response
  })
  return calls
}

afterEach(() => vi.unstubAllGlobals())

describe('moneyClient', () => {
  it('saves only { enabled }', async () => {
    const calls = fakeFetch([{ body: {} }])
    await saveMoneySettings(true)
    expect(calls[0]?.url).toBe('/api/money/settings')
    expect(calls[0]?.init.method).toBe('PUT')
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ enabled: true })
  })

  it('reads the status through the schema', async () => {
    fakeFetch([{ body: { enabled: true, state: 'atlas_open', atlasHomeOk: true } }])
    expect((await loadMoneyStatus()).state).toBe('atlas_open')
    fakeFetch([{ body: { enabled: true, state: 'bogus', atlasHomeOk: true } }])
    await expect(loadMoneyStatus()).rejects.toThrow(/does not understand/)
  })

  it('refresh falls back to a refusal for an answer it does not understand', async () => {
    fakeFetch([{ body: { accepted: 'yes' } }])
    expect((await refreshMoney()).accepted).toBe(false)
  })

  it('opens Atlas in a new tab with noopener, and only for a 127.0.0.1 address', async () => {
    const open = vi.fn()
    vi.stubGlobal('window', { open })
    fakeFetch([{ body: { url: 'http://127.0.0.1:7600/login' } }])
    await openAtlas()
    expect(open).toHaveBeenCalledWith('http://127.0.0.1:7600/login', '_blank', 'noopener,noreferrer')
    fakeFetch([{ body: { url: 'https://evil.example/' } }])
    await expect(openAtlas()).rejects.toThrow(/does not expect/)
    expect(open).toHaveBeenCalledTimes(1)
  })
})
