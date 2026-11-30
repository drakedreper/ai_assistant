import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createFakeBackend } from '@ai-assistant/agent-core'
import { afterEach, describe, expect, it } from 'vitest'
import { makeDaemon, type TestDaemon } from './helpers'

/**
 * The Reader runs Claude in an empty scratch folder (DATA_DIR/reader). On the owner's PC that folder did not exist, so every
 * Reader session failed at start and every mail summary was blocked as "backend". The daemon now creates it.
 */

const open: TestDaemon[] = []
afterEach(async () => {
  for (const d of open.splice(0)) await d.cleanup()
})

describe('the Reader scratch folder', () => {
  it('exists as soon as the daemon has a Claude backend', async () => {
    const d = await makeDaemon({ backend: createFakeBackend({ latencyMs: 0 }) })
    open.push(d)
    const dir = join(d.dataDir, 'reader')
    expect(existsSync(dir)).toBe(true)
    expect(statSync(dir).isDirectory()).toBe(true)
  })

  it('is not made without a backend (no Reader at all)', async () => {
    const d = await makeDaemon({})
    open.push(d)
    expect(existsSync(join(d.dataDir, 'reader'))).toBe(false)
  })
})
