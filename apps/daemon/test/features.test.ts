import { afterEach, describe, expect, it } from 'vitest'
import { BrainRoutes, JobsRoutes, TOOL_SURFACE, VoiceRoutes, type ToolBinding, type ToolSpec, type VaultStatus } from '@ai-assistant/shared'
import { createMockToolBindings } from '@ai-assistant/agent-core'
import type { FeatureFactories } from '../src/app'
import { createBrainFeature } from '../src/brain/feature'
import {
  assertFeaturePath,
  collectFeatureTools,
  composeLaneTools,
  featureOffResult,
  featureSituation,
  mergeToolBindings,
  secretaryLaneOptions,
  type DaemonFeature,
  type FeatureToolBinding,
} from '../src/features'
import { NOT_WIRED_YET, guardSampleAccountTools } from '../src/accounts/toolGuard'
import { createLogger } from '../src/log'
import { json, makeDaemon, type TestDaemon } from './helpers'

const open: TestDaemon[] = []
afterEach(async () => {
  for (const d of open.splice(0)) await d.cleanup()
})
async function daemon(opts: Parameters<typeof makeDaemon>[0] = {}): Promise<TestDaemon> {
  const d = await makeDaemon(opts)
  open.push(d)
  return d
}

interface Switch {
  on: boolean
}
type Extra = Omit<Partial<DaemonFeature>, 'id' | 'enabled'>

/** A voice feature for the seam tests: switched by `sw`, with whatever lifecycle members the test gives it. */
function voice(sw: Switch, extra: Extra = {}): FeatureFactories {
  return { voice: (deps) => ({ id: 'voice', config: deps.config.voice, enabled: () => sw.on, start: () => undefined, stop: async () => undefined, ...extra }) }
}

const VAULT: VaultStatus = { enabled: true, path: 'D:\\vault', state: 'ready', notes: 1, commits: 2, lastCommitAt: null, index: { notes: 1, updatedAt: null } }

/** Every reserved Wave 0 feature route, as concrete paths. */
/**
 * A feature's own Settings route answers while the feature is off, so the owner can switch it back on (integrator
 * decision, Wave 1: registerRoutes 'always' for settings only). Every other reserved route stays 404 while off.
 */
const ALWAYS_SETTINGS_ROUTES: readonly string[] = [VoiceRoutes.voiceSettings, BrainRoutes.brainSettings, JobsRoutes.jobsSettings, JobsRoutes.notificationsSettings]

function reservedRoutes(): string[] {
  const out: string[] = []
  for (const group of [VoiceRoutes, BrainRoutes, JobsRoutes] as Array<Record<string, string | ((x: string) => string)>>) {
    for (const v of Object.values(group)) {
      const path = typeof v === 'function' ? v('x') : v
      if (path.startsWith('/api/') && !ALWAYS_SETTINGS_ROUTES.includes(path)) out.push(path)
    }
  }
  return out
}

const spec = (name: string): ToolSpec => {
  const s = TOOL_SURFACE.find((t) => t.name === name)
  if (!s) throw new Error(`no tool ${name}`)
  return s
}
const answer = (text: string): ToolBinding['handler'] => async () => ({ text })

describe('features: off by default', () => {
  it('voice, avatar, brain, jobs and money exist, are off, and add nothing to the snapshot or Settings', async () => {
    const d = await daemon()
    expect(d.daemon.features.all.map((f) => [f.id, f.enabled()])).toEqual([
      ['voice', false],
      ['avatar', false],
      ['brain', false],
      ['jobs', false],
      ['briefing', false],
      ['money', false],
      ['live-tools', false],
    ])
    const snap = d.daemon.ctx.snapshots.build()
    expect(snap.mockSections).toEqual(['briefing', 'brain', 'life', 'money', 'world'])
    for (const k of ['brain', 'notifications', 'voice'] as const) expect(k in snap).toBe(false)
    // jobs and notifications show their switches in Settings while off (integrator decision, Wave 1): without them the
    // owner could never switch either on from Settings. Both must say they are off.
    for (const k of ['voice', 'avatar', 'vault'] as const) expect(k in snap.settings).toBe(false)
    // The vault switch shows while off too (Wave 2, like jobs): the owner picks the folder and switches it on there.
    expect(snap.settings.brain).toMatchObject({ enabled: false, folder: null })
    expect(snap.settings.jobs?.enabled).toBe(false)
    expect(snap.settings.notifications?.enabled).toBe(false)
    // The live-tools feature (Wave 1) offers bindings even while off: each replaces a sample tool of the same name and
    // hands the call to it while off. So: every feature tool is off, and none adds a new tool to the lane.
    // The brain feature (Wave 2) likewise lists its brain_* bindings while off; they replace the sample tools only while on.
    // The briefing (Wave 2) lists worklog_status the same way: the sample answers until the jobs switch is on.
    expect(d.laneExtras.featureTools.every((t) => (t.feature === 'live-tools' || t.feature === 'brain' || t.feature === 'briefing') && !t.enabled())).toBe(true)
    expect(mergeToolBindings([], d.laneExtras.featureTools)).toEqual([])
    expect(d.laneExtras.situation?.()).toBeUndefined()
  })

  it('an off feature is never consulted: the snapshot is byte for byte the default one', async () => {
    const calls: string[] = []
    const sw = { on: false }
    const loud: Extra = {
      snapshotFragment: () => (calls.push('snapshotFragment'), { notes: [], brain: VAULT, briefing: undefined }),
      isLive: () => (calls.push('isLive'), true),
      integrations: () => (calls.push('integrations'), []),
      situation: () => (calls.push('situation'), 'voice is listening'),
    }
    const plain = await daemon()
    const off = await daemon({ featureFactories: voice(sw, loud) })
    // Audit ids carry a random part (the sign-in wrote one): compare everything else byte for byte.
    const stable = (v: unknown): string => JSON.stringify(v).replace(/"au-[a-z0-9-]+"/g, '"au"')
    expect(stable(off.daemon.ctx.snapshots.build())).toBe(stable(plain.daemon.ctx.snapshots.build()))
    expect(stable(off.daemon.ctx.snapshots.settings())).toBe(stable(plain.daemon.ctx.snapshots.settings()))
    expect(off.laneExtras.situation?.()).toBeUndefined()
    expect(calls).toEqual([])
  })

  it('no reserved feature route is reachable: each answers exactly like a route that does not exist', async () => {
    const d = await daemon()
    const routes = reservedRoutes()
    // 20 reserved /api routes minus the 4 Settings routes that answer while off (ALWAYS_SETTINGS_ROUTES).
    expect(routes.length).toBeGreaterThanOrEqual(16)
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
      const init = method === 'GET' ? { method } : { method, json: {} }
      const nope = await d.call('/api/no-such-route-at-all', init)
      const nopeBody = await nope.text()
      expect(nope.status).toBe(404)
      for (const path of routes) {
        const res = await d.call(path, init)
        expect([method, path, res.status]).toEqual([method, path, 404])
        expect(await res.text()).toBe(nopeBody)
      }
    }
    // The settings routes exempted above really answer while their feature is off (an empty patch is a 400, not a 404),
    // and still need the cookie.
    for (const path of ALWAYS_SETTINGS_ROUTES) {
      expect([path, (await d.call(path, { method: 'PUT', json: {} })).status]).toEqual([path, 400])
      expect([path, (await d.call(path, { method: 'PUT', json: {}, cookie: false })).status]).toEqual([path, 401])
    }
  })
})

describe('features: routes', () => {
  const routed = (sw: Switch, hits: string[]): Extra => ({
    registerRoutes({ always, whenOn }) {
      always.put(VoiceRoutes.voiceSettings, (c) => (hits.push('settings'), c.json({ ok: true, on: sw.on })))
      whenOn.get(VoiceRoutes.voice, (c) => (hits.push('status'), c.json({ live: true })))
      whenOn.post(VoiceRoutes.voiceTicket, (c) => (hits.push('ticket'), c.json({ ticket: 'x'.repeat(16), expiresInSec: 30 })))
    },
  })

  it('a whenOn route answers only while the feature is on; its Settings route always; the cookie is still required', async () => {
    const sw = { on: false }
    const hits: string[] = []
    const d = await daemon({ featureFactories: voice(sw, routed(sw, hits)) })
    const unknown = await (await d.call('/api/no-such-route-at-all')).text()

    let res = await d.call(VoiceRoutes.voice)
    expect(res.status).toBe(404)
    expect(await res.text()).toBe(unknown)
    expect((await d.call(VoiceRoutes.voiceTicket, { json: {} })).status).toBe(404)
    res = await d.call(VoiceRoutes.voiceSettings, { method: 'PUT', json: { enabled: true } })
    expect(res.status).toBe(200)
    expect(await json(res)).toEqual({ ok: true, on: false })

    sw.on = true
    res = await d.call(VoiceRoutes.voice)
    expect(res.status).toBe(200)
    expect(await json(res)).toEqual({ live: true })
    expect((await d.call(VoiceRoutes.voiceTicket, { json: {} })).status).toBe(200)
    // The global gate still runs first: no cookie, a foreign Host or a cross-site Origin never reach the handler.
    expect((await d.call(VoiceRoutes.voice, { cookie: false })).status).toBe(401)
    expect((await d.call(VoiceRoutes.voice, { host: 'evil.example:7421' })).status).toBe(403)
    expect((await d.call(VoiceRoutes.voiceTicket, { json: {}, origin: 'http://evil.example' })).status).toBe(403)

    sw.on = false
    expect((await d.call(VoiceRoutes.voice)).status).toBe(404)
    expect(hits).toEqual(['settings', 'status', 'ticket'])
  })

  it('feature routes must be cookie-guarded /api routes', () => {
    for (const bad of ['/hooks/x', '/api/auth/login', '/api/auth', '/oauth/google/callback', '/ws/voice', '/', '/x', '/api', '/apix', '/api/../hooks/x', '/api/*', '']) {
      expect(() => assertFeaturePath('voice', bad), bad).toThrow(/not allowed/)
    }
    for (const good of ['/api/voice', '/api/settings/voice', '/api/brain/jobs/:kind/run']) expect(() => assertFeaturePath('voice', good)).not.toThrow()
  })

  it('a feature that registers a forbidden path stops the daemon from being built', async () => {
    const sw = { on: false }
    await expect(makeDaemon({ featureFactories: voice(sw, { registerRoutes: ({ always }) => always.get('/hooks/voice', (c) => c.json({})) }) })).rejects.toThrow(/not allowed/)
  })
})

describe('features: snapshot', () => {
  it('a feature that is on supplies its own fields and makes its section real; other keys are ignored', async () => {
    const sw = { on: true }
    const note = { ...(await daemon()).daemon.ctx.snapshots.build().notes[0]!, title: 'From the vault' }
    const d = await daemon({
      featureFactories: voice(sw, {
        // `chat` is not a feature key: it must be ignored.
        snapshotFragment: (fx) => ({ notes: [note], brain: VAULT, proposals: fx.proposals.slice(0, 1), chat: [] }) as never,
        settingsFragment: () => ({ voice: { enabled: true, tts: 'zonos', stt: 'whisper' }, persona: undefined }) as never,
        integrations: (list) => list.map((i) => (i.id === 'int-mail' ? { ...i, dataLeaves: 'feature text' } : i)),
        isLive: (s) => s === 'brain',
      }),
    })
    const snap = d.daemon.ctx.snapshots.build()
    expect(snap.mockSections).toEqual(['briefing', 'life', 'money', 'world'])
    expect(snap.notes).toEqual([note])
    expect(snap.brain).toEqual(VAULT)
    expect(snap.proposals).toHaveLength(1)
    expect(snap.chat.length).toBeGreaterThan(0) // the greeting: the core owns chat
    expect(snap.settings.voice).toEqual({ enabled: true, tts: 'zonos', stt: 'whisper' })
    expect(snap.settings.persona.name.length).toBeGreaterThan(0)
    expect(snap.settings.integrations.find((i) => i.id === 'int-mail')?.dataLeaves).toBe('feature text')

    sw.on = false
    const after = d.daemon.ctx.snapshots.build()
    expect(after.mockSections).toEqual(['briefing', 'brain', 'life', 'money', 'world'])
    expect('brain' in after).toBe(false)
    expect(after.settings.integrations.find((i) => i.id === 'int-mail')?.dataLeaves).not.toBe('feature text')
    // Settings fragments are read while off too (Settings shows the switch).
    expect(after.settings.voice).toEqual({ enabled: true, tts: 'zonos', stt: 'whisper' })
  })

  it('when two features supply the same field, the first one (voice, brain, jobs order) keeps it', async () => {
    const d = await daemon({
      featureFactories: {
        ...voice({ on: true }, { snapshotFragment: () => ({ brain: { ...VAULT, notes: 1 } }) }),
        brain: (deps, opts) => ({ ...createBrainFeature(deps, opts), enabled: () => true, snapshotFragment: () => ({ brain: { ...VAULT, notes: 99 }, voice: { enabled: true, state: 'idle', tts: { state: 'ok', provider: 'zonos' }, stt: { state: 'ok', provider: 'whisper' } } }) }),
      },
    })
    const snap = d.daemon.ctx.snapshots.build()
    expect(snap.brain?.notes).toBe(1)
    expect(snap.voice?.state).toBe('idle')
  })

  it("a feature's error stays inside it: the snapshot builds without that fragment and the error is logged", async () => {
    const lines: string[] = []
    const log = createLogger({ level: 'warn', sink: (l) => void lines.push(l) })
    const boom = (): never => {
      throw new Error('fragment exploded')
    }
    const d = await daemon({ log, featureFactories: voice({ on: true }, { snapshotFragment: boom, settingsFragment: boom, isLive: boom, integrations: boom }) })
    const snap = d.daemon.ctx.snapshots.build()
    expect(snap.mockSections).toEqual(['briefing', 'brain', 'life', 'money', 'world'])
    expect(snap.settings.integrations.length).toBeGreaterThan(0)
    expect(lines.some((l) => l.includes('feature callback failed') && l.includes('voice') && l.includes('snapshotFragment'))).toBe(true)
    expect(lines.some((l) => l.includes('isLive'))).toBe(true)
  })
})

describe('features: lifecycle', () => {
  it('start runs after the server listens, stop runs newest first, and a failing start keeps the daemon up', async () => {
    const order: string[] = []
    const track = (id: 'voice' | 'brain' | 'jobs', failStart = false) => ({
      start: () => {
        order.push(`start ${id}`)
        if (failStart) throw new Error('no model server')
      },
      stop: async () => void order.push(`stop ${id}`),
    })
    const d = await makeDaemon({
      signIn: false,
      config: { port: 0 },
      featureFactories: {
        ...voice({ on: false }, track('voice', true)),
        brain: (deps, opts) => ({ ...createBrainFeature(deps, opts), ...track('brain') }),
        jobs: (deps, opts) => {
          const base = createBrainFeature(deps, {})
          return { id: 'jobs', config: deps.config.jobs, registry: { register: () => undefined, get: () => undefined, has: () => false, list: () => [] }, clock: { now: deps.now, setTimeout: () => 0, clearTimeout: () => undefined }, enabled: () => base.enabled(), ...track('jobs') } as never
        },
      },
    })
    const info = await d.daemon.start()
    expect(info.port).toBeGreaterThan(0)
    expect(order).toEqual(['start voice', 'start brain', 'start jobs'])
    await d.cleanup()
    expect(order.slice(3)).toEqual(['stop jobs', 'stop brain', 'stop voice'])
  })
})

describe('features: tools', () => {
  const brainSearch = spec('brain_search')
  const feature = (id: string, sw: Switch, bindings: ToolBinding[]): DaemonFeature => ({ id, enabled: () => sw.on, tools: () => bindings, start: () => undefined, stop: async () => undefined })

  it('with no feature tools the merged list is the base list itself', () => {
    const base = createMockToolBindings()
    const merged = mergeToolBindings(base, [])
    expect(merged).toHaveLength(base.length)
    merged.forEach((b, i) => expect(b).toBe(base[i]))
  })

  it('a feature tool replaces the sample tool of the same name while on, and hands the call back while off', async () => {
    const sw = { on: false }
    const base: ToolBinding[] = [{ spec: brainSearch, handler: answer('sample') }]
    const ft = collectFeatureTools([feature('brain', sw, [{ spec: brainSearch, handler: answer('vault') }])])
    const merged = mergeToolBindings(base, ft)
    expect(merged.map((b) => b.spec.name)).toEqual(['brain_search'])
    expect((await merged[0]!.handler({})).text).toBe('sample')
    sw.on = true
    expect((await merged[0]!.handler({})).text).toBe('vault')
  })

  it('a new feature tool is offered only when its feature is on, and refuses if switched off later', async () => {
    const newSpec: ToolSpec = { ...brainSearch, name: 'voice_say' }
    const sw = { on: false }
    const ft = collectFeatureTools([feature('voice', sw, [{ spec: newSpec, handler: answer('spoken') }])])
    expect(mergeToolBindings([], ft)).toEqual([])
    sw.on = true
    const merged = mergeToolBindings([], ft)
    expect(merged.map((b) => b.spec.name)).toEqual(['voice_say'])
    expect((await merged[0]!.handler({})).text).toBe('spoken')
    sw.on = false
    expect(await merged[0]!.handler({})).toEqual(featureOffResult('voice'))
  })

  it('two features offering one tool name is refused', () => {
    const b = { spec: brainSearch, handler: answer('x') }
    expect(() => collectFeatureTools([feature('brain', { on: true }, [b]), feature('jobs', { on: true }, [b])])).toThrow(/both brain and jobs/)
  })

  it('composeLaneTools keeps the accountsLive guard: a replaced mail tool falls back to the GUARDED sample while off', async () => {
    const sample = createMockToolBindings()
    let accounts = true
    const sw = { on: false }
    const ft: FeatureToolBinding[] = collectFeatureTools([feature('jobs', sw, [{ spec: spec('mail_search'), handler: answer('real mail') }])])
    const tools = composeLaneTools(sample, { stageTools: [], accountsLive: () => accounts, featureTools: ft })
    // Same names, same order as the old composition (guard + stage tools).
    expect(tools.map((t) => t.spec.name)).toEqual(guardSampleAccountTools(sample, () => accounts).map((t) => t.spec.name))
    const mail = tools.find((t) => t.spec.name === 'mail_search')!
    expect(await mail.handler({ query: 'x' })).toEqual({ text: NOT_WIRED_YET, isError: true })
    accounts = false
    expect((await mail.handler({ query: 'x' })).isError).not.toBe(true)
    sw.on = true
    expect((await mail.handler({ query: 'x' })).text).toBe('real mail')
  })

  it('the lane factory receives the tools of a feature that is on (and none from one that is off)', async () => {
    const newSpec: ToolSpec = { ...brainSearch, name: 'voice_say' }
    const on = await daemon({ featureFactories: voice({ on: true }, { tools: () => [{ spec: newSpec, handler: answer('spoken') }], situation: () => 'Voice is on: keep replies short.' }) })
    // live-tools, brain and briefing bindings are always listed (off by default, they defer to the sample tools); leave them out here.
    expect(on.laneExtras.featureTools.filter((t) => t.feature !== 'live-tools' && t.feature !== 'brain' && t.feature !== 'briefing').map((t) => [t.spec.name, t.feature, t.enabled()])).toEqual([['voice_say', 'voice', true]])
    expect(on.laneExtras.situation?.()).toBe('Voice is on: keep replies short.')
    const off = await daemon({ featureFactories: voice({ on: false }, { tools: () => [{ spec: newSpec, handler: answer('spoken') }] }) })
    expect(mergeToolBindings([], off.laneExtras.featureTools)).toEqual([])
  })
})

describe('features: situation and digest', () => {
  it('featureSituation joins the lines of the features that are on, and reports a throwing one', () => {
    const errs: string[] = []
    const f = (id: string, on: boolean, s: () => string | undefined): DaemonFeature => ({ id, enabled: () => on, situation: s, start: () => undefined, stop: async () => undefined })
    expect(featureSituation([])).toBeUndefined()
    expect(featureSituation([f('voice', false, () => 'listening')])).toBeUndefined()
    expect(
      featureSituation(
        [
          f('voice', true, () => '  Voice   is on. '),
          f('brain', true, () => {
            throw new Error('x')
          }),
          f('jobs', true, () => undefined),
        ],
        (id) => void errs.push(id),
      ),
    ).toBe('Voice is on.')
    expect(errs).toEqual(['brain'])
  })

  it('secretaryLaneOptions keeps the situation out of the stable digest and hands it to the per-turn context', () => {
    let situation: string | undefined = 'Voice is on.'
    const o = secretaryLaneOptions(() => 'She likes tea.', () => situation, 'fresh-daily')
    // The digest is her memory only, byte for byte, whatever the situation says (a changing situation must not invalidate
    // the stable prompt); the situation is read through LaneOptions.situation every turn.
    expect(o.digest?.()).toBe('She likes tea.')
    expect(o.situation?.()).toBe('Voice is on.')
    situation = '2 mails need a reply.'
    expect(o.digest?.()).toBe('She likes tea.')
    expect(o.situation?.()).toBe('2 mails need a reply.')
    expect(o.conversation).toBe('fresh-daily')
    expect(secretaryLaneOptions(() => undefined, undefined, undefined)).toEqual({ digest: expect.any(Function) })
  })

})
