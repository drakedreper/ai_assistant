import { afterEach, describe, expect, it } from 'vitest'
import { MoneyRoutes } from '@ai-assistant/shared'
import { createLogger } from '../src/log'
import { createMoneyFeature } from '../src/money/feature'
import { HISTORY_KV } from '../src/money/history'
import { makeDaemon } from './helpers'
import { fakeSpawner, fixture, makeAtlasHome, recordingKiller, startFakeAtlas } from './money.fakes'

/**
 * Money privacy (plan phase 3): a canary account name, payee and description from Atlas, and the Atlas launch token and
 * session cookie, never reach the daemon log or any database row (the daily history holds numbers and ticker symbols
 * only), through a full live run, a refresh, a failed refresh, Open Atlas, hand back and Money off.
 */

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

const CANARY_ACCOUNT = 'Zeta Canary Holdings 4471'
const CANARY_PAYEE = 'Canary Payee Qx81'
const CANARY_DESC = 'CANARYDESC9 private memo'

describe('canaries stay out of logs and the database', () => {
  it('a full live run', async () => {
    const atlas = await startFakeAtlas()
    cleanups.push(() => atlas.close())
    const accounts = fixture('accounts.json') as Array<Record<string, unknown>>
    atlas.override('/api/accounts', { status: 200, body: [...accounts, { id: 77, name: CANARY_ACCOUNT, type: 'savings', currency: 'NOK', balance: 1, account_number: '9999.88.77777', notes: CANARY_DESC }] })
    const txns = fixture('transactions.json') as Array<Record<string, unknown>>
    atlas.override('/api/transactions', { status: 200, body: [{ ...txns[0], id: 999, date: '2026-11-29', payee: CANARY_PAYEE, description: CANARY_DESC, notes: CANARY_DESC }, ...txns] })
    const home = makeAtlasHome()
    cleanups.push(home.cleanup)
    const spawn = fakeSpawner(atlas)
    const lines: string[] = []
    const d = await makeDaemon({
      log: createLogger({ level: 'debug', sink: (l) => void lines.push(l) }),
      featureFactories: { money: (deps, opts) => createMoneyFeature(deps, { ...opts, enabled: true, atlasBaseUrl: atlas.url, spawner: spawn.spawner, atlasHome: home.home, atlasDataDir: home.dataDir, daemonIsDefault: false, killer: recordingKiller().killer, timings: { pollMs: 10, stopGraceMs: 200 } }) },
    })
    cleanups.push(() => d.cleanup())
    const m = d.daemon.features.money
    await m.start()
    await m.settled()
    for (let i = 0; i < 300 && m.finance()?.source?.state !== 'live'; i++) await new Promise((r) => setTimeout(r, 10))
    // the canaries ARE in the live snapshot (that is the Money screen), except the account number and notes
    const snap = JSON.stringify(d.daemon.ctx.snapshots.build().finance)
    expect(snap).toContain(CANARY_ACCOUNT)
    expect(snap).not.toContain('9999.88.77777')
    await d.call(MoneyRoutes.moneyRefresh, { method: 'POST', json: {} })
    const open = await (await d.call(MoneyRoutes.atlasOpen, { method: 'POST', json: {} })).json() as { url: string }
    atlas.override('/api/dashboard', { status: 500, body: { detail: `boom ${CANARY_ACCOUNT}` } })
    await d.call(MoneyRoutes.moneyRefresh, { method: 'POST', json: {} })
    await d.call(MoneyRoutes.moneyHandBack, { method: 'POST', json: {} })
    await d.call(MoneyRoutes.moneySettings, { method: 'PUT', json: { enabled: false } })

    const secrets = [CANARY_ACCOUNT, CANARY_PAYEE, 'CANARYDESC9', '9999.88.77777', spawn.calls[0]!.launch!.token, spawn.calls[0]!.launch!.secretKey, ...atlas.issuedCookies, open.url.split('token=')[1]!]
    const log = lines.join('\n')
    for (const s of secrets) expect(log, s).not.toContain(s)

    const db = d.daemon.store.db
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((t) => t.name)
    for (const t of tables) {
      const dump = JSON.stringify(db.prepare(`SELECT * FROM "${t}"`).all())
      for (const s of secrets) expect(dump, `${t}: ${s}`).not.toContain(s)
    }
    // the only Money kv rows: the switch and the numbers-only history
    const moneyKeys = (db.prepare("SELECT key FROM kv WHERE key LIKE 'money.%'").all() as Array<{ key: string }>).map((r) => r.key).sort()
    expect(moneyKeys).toEqual(['money.history.v1', 'money.settings'])
    const history = d.daemon.store.kvGet<Array<Record<string, unknown>>>(HISTORY_KV)!
    expect(Object.keys(history[0]!).sort()).toEqual(['date', 'holdingsValue', 'net', 'prices'])
    // the pid record (if any) holds no secret either: it is removed on stop
    expect(m.secretLiterals()).toEqual([])
  })
})
