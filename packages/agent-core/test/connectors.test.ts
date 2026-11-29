import { describe, expect, it } from 'vitest'
import type { AgentBackend, AgentSession, BackendEvent, ExternalMcpServer, OpenSessionOptions, PermissionDecision, ServerEventDraft, UserTurn } from '@ai-assistant/shared'
import { buildExternalServers, createFakeBackend, createMockToolBindings, createPermissionBroker, createSdkBackend, createSwitchableBackend, probeClaudeConnectors } from '../src'
import type { PermissionRequestEvent, ProbeQueryFn } from '../src'
import { AsyncQueue } from '../src/util'
import { ManualBackend, MemoryStore, NOW, makeHarness, turnOf, until } from './helpers'
import { scriptedQueryFn } from './sdk-fixtures'

const IBKR: ExternalMcpServer = {
  key: 'ibkr',
  displayName: 'Interactive Brokers (IBKR)',
  config: { type: 'claudeai-proxy', url: 'https://api.ibkr.com/v1/api/mcp', id: 'mcpsrv_01TestIbkrConnector0001' },
  tools: [
    { name: 'get_price_snapshot', tier: 'T0', readOnly: true, description: 'Reads current prices.', label: ['checking prices', 'checked prices'], area: 'money' },
    { name: 'get_account_positions', tier: 'T0', readOnly: true, description: 'Reads your positions.', label: ['checking your positions', 'checked your positions'], area: 'money', sensitive: true },
    { name: 'create_alert', tier: 'T3', readOnly: false, description: 'Create a price alert in your IBKR account.', label: ['creating a price alert', 'created a price alert'], area: 'money' },
    { name: 'create_order_instruction', tier: 'T4', readOnly: false, locked: true, description: 'Place an order. Locked.', label: ['trying to place an order', 'tried to place an order'], area: 'money', sensitive: true },
  ],
}

describe('buildExternalServers', () => {
  it('passes a connector as claudeai-proxy, pre-approves reads, hides locked tools and maps names to the app', () => {
    const b = buildExternalServers([IBKR], 'local-login', new Set(['brain']))
    expect(b.mcpServers).toEqual({ ibkr: { type: 'claudeai-proxy', url: IBKR.config.url, id: IBKR.config.id } })
    expect(b.allowedTools.sort()).toEqual(['mcp__ibkr__get_account_positions', 'mcp__ibkr__get_price_snapshot'])
    expect(b.disallowedTools).toEqual(['mcp__ibkr__create_order_instruction'])
    expect(b.toolNames).toContainEqual(['mcp__ibkr__create_alert', 'ibkr_create_alert'])
    expect(b.toolNames.map(([s]) => s)).not.toContain('mcp__ibkr__create_order_instruction')
  })

  it('adds nothing under an API key (connectors authenticate through the claude.ai login)', () => {
    expect(buildExternalServers([IBKR], 'api-key', new Set())).toEqual({ mcpServers: {}, allowedTools: [], disallowedTools: [], toolNames: [] })
  })

  it('refuses reserved, malformed, duplicate and colliding keys, and odd configurations', () => {
    const bad = (s: Partial<ExternalMcpServer>, taken: string[] = []) => () => buildExternalServers([{ ...IBKR, ...s }], 'local-login', new Set(taken))
    expect(bad({ key: 'brain' })).toThrow(/invalid or already in use/)
    expect(bad({ key: 'IBKR' })).toThrow(/invalid/)
    expect(bad({ key: 'x' })).toThrow(/invalid/)
    expect(bad({}, ['ibkr'])).toThrow(/already in use/)
    expect(() => buildExternalServers([IBKR, IBKR], 'local-login', new Set())).toThrow(/already in use/)
    expect(bad({ config: { type: 'claudeai-proxy', url: 'http://api.ibkr.com/mcp', id: IBKR.config.id } })).toThrow(/invalid configuration/)
    expect(bad({ config: { type: 'claudeai-proxy', url: IBKR.config.url, id: 'nope' } })).toThrow(/invalid configuration/)
  })
})

describe('the SDK options with a connector', () => {
  const base: OpenSessionOptions = { lane: 'secretary', systemPrompt: 'x', model: 'claude-sonnet-5-5', effort: 'medium', cwd: '/w', tools: [], authMode: 'local-login' }

  it('registers the connector, allows its reads, disallows locked tools and caps turns per message', async () => {
    const { queryFn, queries } = scriptedQueryFn()
    const backend = createSdkBackend({ queryFn, baseEnv: {}, sdk: { createSdkMcpServer: (o: { name: string }) => ({ type: 'sdk', name: o.name }) as never, tool: (() => ({})) as never } })
    await backend.open({ ...base, externalServers: [IBKR], maxTurnsPerMessage: 7 })
    const o = queries[0]!.options
    expect((o.mcpServers as Record<string, unknown>).ibkr).toEqual({ type: 'claudeai-proxy', url: IBKR.config.url, id: IBKR.config.id })
    expect(o.allowedTools).toEqual(expect.arrayContaining(['mcp__ibkr__get_price_snapshot']))
    expect(o.allowedTools).not.toContain('mcp__ibkr__create_alert')
    expect(o.disallowedTools).toEqual(['mcp__ibkr__create_order_instruction'])
    expect(o.strictMcpConfig).toBe(true)
    expect(o.maxTurns).toBe(7)
    expect(o.env?.ENABLE_CLAUDEAI_MCP_SERVERS).toBe('false')
  })

  it('a connector tool request reaches the lane under its app name', async () => {
    const { queryFn, queries } = scriptedQueryFn()
    const backend = createSdkBackend({ queryFn, baseEnv: {}, sdk: { createSdkMcpServer: (o: { name: string }) => ({ type: 'sdk', name: o.name }) as never, tool: (() => ({})) as never } })
    const session = await backend.open({ ...base, externalServers: [IBKR] })
    const it = session.events[Symbol.asyncIterator]()
    void queries[0]!.ask('mcp__ibkr__create_alert', { symbol: 'AAPL', price: 300 }, 'tu-1')
    const ev = (await it.next()).value as BackendEvent
    expect(ev).toMatchObject({ type: 'permission_request', tool: 'ibkr_create_alert', requestId: 'tu-1' })
    await session.close()
  })
})

function brokerWith(servers: () => ExternalMcpServer[]) {
  const store = new MemoryStore()
  const emitted: ServerEventDraft[] = []
  let n = 0
  const broker = createPermissionBroker({ lane: 'secretary', store, tools: createMockToolBindings({ now: () => NOW }).filter((b) => b.spec.lanes.includes('secretary') && !b.spec.locked), emit: (d) => emitted.push(d), now: () => NOW, newId: (p) => `${p}-${++n}`, cwd: '/w', assistantName: () => 'Athena', externalServers: servers })
  return { broker, store, emitted }
}
const req = (tool: string, input: unknown, requestId = `r-${tool}`): PermissionRequestEvent => ({ type: 'permission_request', requestId, tool, input })

describe('the broker and connector tools', () => {
  it('a locked connector tool is denied at once and audited, never carded', () => {
    const { broker, store, emitted } = brokerWith(() => [IBKR])
    const out = broker.request(req('ibkr_create_order_instruction', { symbol: 'AAPL', qty: 10 }))
    expect(out).toMatchObject({ kind: 'denied', reason: 'locked' })
    expect(emitted).toEqual([])
    expect(store.auditLog.at(-1)).toMatchObject({ action: 'tool:ibkr_create_order_instruction', outcome: 'blocked', sensitive: true })
  })

  it('a connector change becomes a card in Money with the policy wording', () => {
    const { broker, emitted } = brokerWith(() => [IBKR])
    const out = broker.request(req('ibkr_create_alert', { symbol: 'AAPL', price: 300 }))
    expect(out.kind).toBe('pending')
    const card = (out as { approval: { title: string; detail: string; area: string; tier: string; preview?: string } }).approval
    expect(card).toMatchObject({ title: 'Create a price alert in your IBKR account', area: 'money', tier: 'T3' })
    expect(card.detail).toContain('Athena wants to do this through your Interactive Brokers (IBKR) connector')
    expect(card.preview).toContain('AAPL')
    expect(emitted.map((e) => e.type)).toEqual(['approval.new'])
  })

  it('anything a connector offers that is not in its policy is denied, by app name or raw SDK name', () => {
    const { broker } = brokerWith(() => [IBKR])
    expect(broker.request(req('ibkr_delete_everything', {}))).toMatchObject({ kind: 'denied', reason: 'not_allowed' })
    expect(broker.request(req('mcp__ibkr__create_order_instruction', {}))).toMatchObject({ kind: 'denied', reason: 'not_allowed' })
  })

  it('a connector that is switched off (or a failing settings read) lets nothing through', () => {
    expect(brokerWith(() => []).broker.request(req('ibkr_create_alert', {}))).toMatchObject({ kind: 'denied', reason: 'not_allowed' })
    const throwing = brokerWith(() => {
      throw new Error('settings unreadable')
    })
    expect(throwing.broker.request(req('ibkr_create_alert', {}))).toMatchObject({ kind: 'denied', reason: 'not_allowed' })
  })
})

/** A backend whose sessions play a script on every message: what a real SDK session would emit for connector tools. */
function scriptedBackend(play: (push: (e: BackendEvent) => void, waitDecision: (id: string) => Promise<PermissionDecision>) => Promise<void>) {
  const opened: OpenSessionOptions[] = []
  const backend: AgentBackend & { opened: OpenSessionOptions[] } = {
    kind: 'sdk',
    opened,
    async open(o) {
      opened.push(o)
      const q = new AsyncQueue<BackendEvent>()
      const waiting = new Map<string, (d: PermissionDecision) => void>()
      const session: AgentSession = {
        id: `s-${opened.length}`,
        events: q,
        send(_turn: UserTurn) {
          void play((e) => q.push(e), (id) => new Promise((r) => waiting.set(id, r)))
        },
        async interrupt() {},
        resolvePermission(id, d) {
          waiting.get(id)?.(d)
        },
        async close() {
          q.end()
        },
      }
      return session
    },
  }
  return backend
}

describe('the lane with a connector', () => {
  it('opens sessions with the switched-on connectors and the per-message turn cap', async () => {
    const h = makeHarness({ mode: 'local-login', externalServers: () => [IBKR], lane: { maxTurnsPerMessage: 9 } })
    await h.lane.start()
    await h.lane.send({ text: 'hi', modality: 'text' })
    await h.lane.whenIdle()
    const o = h.backend.opened[0]!
    expect(o.externalServers?.map((s) => s.key)).toEqual(['ibkr'])
    expect(o.maxTurnsPerMessage).toBe(9)
    await h.lane.stop()
  })

  it('a read runs without a card, with the policy label and an audit entry marked sensitive when the policy says so', async () => {
    const backend = scriptedBackend(async (push) => {
      push({ type: 'tool_start', toolUseId: 't1', tool: 'ibkr_get_account_positions', input: {} })
      push({ type: 'tool_end', toolUseId: 't1', ok: true })
      push({ type: 'text_delta', text: '[happy] All good.' })
      push({ type: 'turn_end', costUsd: 0 })
    })
    const h = makeHarness({ backend, mode: 'local-login', externalServers: () => [IBKR] })
    await h.lane.start()
    await h.lane.send({ text: 'positions?', modality: 'text' })
    await h.lane.whenIdle()
    const chips = h.store.messages().flatMap((m) => m.parts).filter((p) => p.type === 'tool')
    expect(chips).toEqual([expect.objectContaining({ tool: 'ibkr_get_account_positions', summary: 'checked your positions', status: 'done' })])
    expect(h.store.auditLog.find((a) => a.action === 'tool:ibkr_get_account_positions')).toMatchObject({ outcome: 'auto', sensitive: true, sentToCloud: expect.stringContaining('Interactive Brokers') })
    expect(h.of('approval.new')).toEqual([])
    await h.lane.stop()
  })

  it('a change waits for the card and the decision goes back to the session', async () => {
    let decided: PermissionDecision | undefined
    const backend = scriptedBackend(async (push, wait) => {
      push({ type: 'tool_start', toolUseId: 't2', tool: 'ibkr_create_alert', input: { symbol: 'AAPL' } })
      push({ type: 'permission_request', requestId: 't2', tool: 'ibkr_create_alert', input: { symbol: 'AAPL' } })
      decided = await wait('t2')
      push({ type: 'tool_end', toolUseId: 't2', ok: decided.behavior === 'allow' })
      push({ type: 'turn_end', costUsd: 0 })
    })
    const h = makeHarness({ backend, mode: 'local-login', externalServers: () => [IBKR] })
    await h.lane.start()
    await h.lane.send({ text: 'alert me', modality: 'text' })
    await until(() => h.of('approval.new').length === 1, 'the card')
    const card = h.of('approval.new')[0]!.approval
    expect(card).toMatchObject({ title: 'Create a price alert in your IBKR account', area: 'money' })
    expect(h.lane.decideApproval(card.id, 'approved')).toBe(true)
    await h.lane.whenIdle()
    expect(decided).toEqual({ behavior: 'allow' })
    await h.lane.stop()
  })

  it('startFresh keeps the recent-chat seed only when asked (settings changes), never after Forget', async () => {
    const mb = new ManualBackend()
    const h = makeHarness({ backend: mb, mode: 'local-login' })
    await h.lane.start()
    await h.lane.send(turnOf('first message about the garden'))
    mb.last.push({ type: 'turn_end' })
    await h.lane.whenIdle()
    // A settings change: a new conversation that still knows what you were doing.
    await h.lane.startFresh({ keepSeed: true })
    await h.lane.send(turnOf('second'))
    mb.last.push({ type: 'turn_end' })
    await h.lane.whenIdle()
    expect(mb.opened).toHaveLength(2)
    expect(mb.last.sent[0]?.context).toContain('Earlier in this conversation')
    // Forget: no seed, it would quote what she was just made to forget.
    await h.lane.startFresh()
    await h.lane.send(turnOf('third'))
    expect(mb.opened).toHaveLength(3)
    expect(mb.last.sent[0]?.context ?? '').not.toContain('Earlier in this conversation')
    mb.last.push({ type: 'turn_end' })
    await h.lane.whenIdle()
    await h.lane.stop()
  })
})

describe('Forget stays forgotten (security review finding 3)', () => {
  it('a settings change after Forget, before the next message, does not bring the recent-chat seed back', async () => {
    const mb = new ManualBackend()
    const h = makeHarness({ backend: mb, mode: 'local-login' })
    await h.lane.start()
    await h.lane.send(turnOf('something she was later made to forget'))
    mb.last.push({ type: 'turn_end' })
    await h.lane.whenIdle()
    await h.lane.startFresh() // Forget
    await h.lane.startFresh({ keepSeed: true }) // then a connector or backend change
    await h.lane.send(turnOf('next'))
    expect(mb.opened).toHaveLength(2)
    expect(mb.last.sent[0]?.context ?? '').not.toContain('Earlier in this conversation')
    mb.last.push({ type: 'turn_end' })
    await h.lane.whenIdle()
    await h.lane.stop()
  })
})

describe('createSwitchableBackend', () => {
  it('opens on the backend chosen at that moment and reports it as its kind', async () => {
    const fake = createFakeBackend()
    let opened = ''
    const sdk: AgentBackend = { kind: 'sdk', open: async (o) => ((opened = 'sdk'), fake.open(o)) }
    let choice: 'fake' | 'sdk' = 'fake'
    const b = createSwitchableBackend({ fake, sdk }, () => choice)
    expect(b.kind).toBe('fake')
    const base: OpenSessionOptions = { lane: 'secretary', systemPrompt: 'x', model: 'm', effort: 'low', cwd: '/w', tools: [], authMode: 'local-login' }
    await b.open(base)
    expect(opened).toBe('')
    choice = 'sdk'
    expect(b.kind).toBe('sdk')
    await b.open(base)
    expect(opened).toBe('sdk')
  })

  it('a failing settings read falls back to the stand-in, never to a paid session', () => {
    const b = createSwitchableBackend({ fake: createFakeBackend(), sdk: { kind: 'sdk', open: async () => { throw new Error('must not open') } } }, () => {
      throw new Error('kv broken')
    })
    expect(b.kind).toBe('fake')
  })
})

describe('probeClaudeConnectors', () => {
  function fakeProbe(statuses: unknown[][], opts: { hang?: boolean } = {}) {
    const calls = { status: 0, closed: false, sentMessages: 0, options: undefined as unknown }
    const queryFn: ProbeQueryFn = ({ prompt, options }) => {
      calls.options = options
      void (async () => {
        for await (const _m of prompt) calls.sentMessages++
      })()
      return {
        initializationResult: async () => (opts.hang ? new Promise(() => {}) : {}),
        mcpServerStatus: async () => statuses[Math.min(calls.status++, statuses.length - 1)],
        close: () => void (calls.closed = true),
      } as never
    }
    return { queryFn, calls }
  }

  it('reports only claude.ai connectors, waits while they are pending, sends no message and closes the query', async () => {
    const ibkr = { name: 'claude.ai Interactive Brokers (IBKR)', status: 'connected', scope: 'claudeai', source: 'claudeai', config: { type: 'claudeai-proxy', url: 'https://api.ibkr.com/v1/api/mcp', id: 'mcpsrv_01TestIbkrConnector0001' }, tools: [{ name: 'get_price_snapshot' }, { name: 'bad name!' }] }
    const userServer = { name: 'meshy', status: 'connected', scope: 'user', source: 'user', config: { type: 'stdio' }, tools: [{ name: 'x' }] }
    const { queryFn, calls } = fakeProbe([[], [{ ...ibkr, status: 'pending' }, userServer], [ibkr, userServer]])
    const out = await probeClaudeConnectors({ cwd: '/w', baseEnv: { ANTHROPIC_API_KEY: 'sk-ant-should-be-removed' }, queryFn, pollMs: 1 })
    expect(out).toEqual([{ name: 'claude.ai Interactive Brokers (IBKR)', status: 'connected', url: ibkr.config.url, id: ibkr.config.id, tools: ['get_price_snapshot'] }])
    expect(calls.sentMessages).toBe(0)
    expect(calls.closed).toBe(true)
    const o = calls.options as { settingSources: unknown; env: Record<string, string | undefined>; tools: unknown }
    expect(o.settingSources).toEqual([])
    expect(o.tools).toEqual([])
    expect(o.env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe('true')
    expect(o.env.ANTHROPIC_API_KEY).toBeUndefined()
  })

  it('gives up with a readable error when claude does not answer', async () => {
    const { queryFn, calls } = fakeProbe([[]], { hang: true })
    await expect(probeClaudeConnectors({ cwd: '/w', baseEnv: {}, queryFn, timeoutMs: 30 })).rejects.toThrow(/did not answer/)
    expect(calls.closed).toBe(true)
  })
})
