import { afterEach, describe, expect, it } from 'vitest'
import { claudeBackendChooser } from '../src/backendChoice'
import { makeDaemon, type TestDaemon } from './helpers'

let td: TestDaemon | undefined
afterEach(async () => {
  await td?.cleanup()
  td = undefined
})

describe('claudeBackendChooser (the shared backend selector)', () => {
  it('falls back to the configured backend while there is no source yet', () => {
    expect(claudeBackendChooser(() => undefined, 'sdk')()).toBe('sdk')
    expect(claudeBackendChooser(() => ({}) as never, 'fake')()).toBe('fake')
  })

  it('reads the Claude setting on every call, with no lane factory involved', async () => {
    td = await makeDaemon({ config: { backend: 'fake' } })
    const choose = claudeBackendChooser(() => td?.daemon.ctx.snapshots.claude(), 'fake')
    expect(choose()).toBe('fake')
    const res = await td.call('/api/settings/claude-backend', { method: 'PUT', json: { backend: 'sdk' } })
    expect(res.status).toBe(200)
    expect(choose()).toBe('sdk')
  })
})

describe('the chooser wired the way main.ts wires it, with the REAL Secretary lane', () => {
  it('asks the backend setting once per question, never recursively (snapshots.claude() used to loop until the stack overflowed)', async () => {
    const { createBudgetGuard, createFakeBackend, createMockToolBindings, createSecretaryLane, createSwitchableBackend } = await import('@ai-assistant/agent-core')
    const { createDaemon } = await import('../src/app')
    const { createMemorySecretStore } = await import('../src/secrets/store')
    const { makeTmp, testConfig } = await import('./helpers')
    const tmp = makeTmp('chooser-')
    let reads = 0
    let daemonRef: ReturnType<typeof createDaemon> | undefined
    // Exactly the read main.ts uses.
    const read = () => {
      reads++
      return daemonRef ? { backend: daemonRef.ctx.snapshots.backend() } : undefined
    }
    const backends = { fake: createFakeBackend(), sdk: createFakeBackend() }
    const backend = createSwitchableBackend(backends, claudeBackendChooser(read, 'fake'))
    let lane: ReturnType<typeof createSecretaryLane> | undefined
    daemonRef = createDaemon({
      secrets: createMemorySecretStore(),
      config: testConfig(tmp.dir, { logLevel: 'silent' }),
      budget: createBudgetGuard({ lanes: [{ lane: 'secretary', dailyBudgetUsd: 1 }], globalDailyCapUsd: 1 }),
      lane: (ctx) => (lane = createSecretaryLane({ ...ctx, backend, tools: createMockToolBindings() })),
    })
    try {
      await lane!.start()
      reads = 0
      daemonRef.ctx.snapshots.claude()
      expect(reads).toBeLessThanOrEqual(3)
      reads = 0
      void backend.kind
      expect(reads).toBe(1)
    } finally {
      await daemonRef.stop()
      tmp.cleanup()
    }
  })
})
