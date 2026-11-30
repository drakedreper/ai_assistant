import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { buildSnapshot } from '../src/fixtures'
import { buildSettings } from '../src/fixtures/settings'
import {
  AppNotification,
  Asset,
  BrainCommit,
  BrainHistoryQuery,
  BrainJobKind,
  BrainLayer,
  BrainNoteQuery,
  BrainQuarantineRequest,
  BrainSearchQuery,
  BrainSettingsPatch,
  Briefing,
  BriefingThread,
  CaptureRequest,
  ContentManifest,
  ContentPath,
  DAEMON_ROUTE_GROUPS,
  DEFAULT_JOBS_SWITCHES,
  DaemonRoutes,
  JobsSettingsPatch,
  MemoryEntry,
  Note,
  NoteDetail,
  NoteSaveRequest,
  NotificationsSettingsPatch,
  OutfitVariants,
  PERFECT_SYNC_MINIMUM,
  Persona,
  PersonaPatchRequest,
  Proposal,
  STAGE_TOOL_SURFACE,
  ServerEvent,
  SettingsSnapshot,
  Snapshot,
  TOOL_SURFACE,
  VAULT_LAYER_FOLDERS,
  VRM1_PRESETS,
  VaultPath,
  VaultStatus,
  VoiceDownlink,
  VoiceProfile,
  VoiceSettingsPatch,
  VoiceStatus,
  VoiceTicketResponse,
  VoiceUplink,
  VrmMeta,
  buildExpressionMap,
  isContentRelativePath,
  isVaultRelativePath,
  jobMayUseClaude,
  journalNotePath,
  parseWikiLinks,
  presetWeightsFromAffect,
  resolveLink,
} from '../src'
import * as shared from '../src'

const NOW = new Date('2026-11-02T08:15:00')
const ISO = '2026-11-02T08:15:00.000Z'
const ok = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) => schema.safeParse(v).success

// ---------------------------------------------------------------------------------------------------------------
// Routes: every name reserved in Wave 0 exists exactly once, with stub schemas next to it
// ---------------------------------------------------------------------------------------------------------------

/** design.contract_first item 1: the route names Wave 0 reserves, per group, and the schemas each group exports. */
const RESERVED = {
  voice: ['content', 'contentFile', 'contentManifest', 'voice', 'voiceTicket', 'voiceSettings', 'voiceWs', 'voicePanel', 'voiceSpeakers'],
  brain: ['brainSettings', 'brainNote', 'brainSearch', 'brainHistory', 'brainDiff', 'brainRevert', 'brainCapture', 'brainReindex', 'brainJobRun', 'brainQuarantine'],
  jobs: ['jobsSettings', 'jobRun', 'notificationsSettings', 'notificationAck'],
} as const

const SCHEMAS_NEXT_TO_ROUTES = [
  'ContentStatus', 'ContentManifest', 'VoiceStatusResponse', 'VoiceSettingsPatch', 'VoiceTicketResponse', 'VoiceUplink', 'VoiceDownlink',
  'BrainSettingsPatch', 'BrainNoteQuery', 'BrainNoteResponse', 'BrainNoteSaveRequest', 'BrainNoteSaveResponse', 'BrainSearchQuery', 'BrainSearchResponse',
  'BrainHistoryQuery', 'BrainHistoryResponse', 'BrainDiffQuery', 'BrainDiffResponse', 'BrainRevertRequest', 'BrainRevertResponse', 'BrainCaptureRequest',
  'BrainCaptureResponse', 'BrainReindexResponse', 'BrainJobRunResponse', 'BrainQuarantineRequest', 'BrainQuarantineResponse',
  'JobsSettingsPatch', 'JobRunResponse', 'NotificationsSettingsPatch', 'NotificationAckResponse',
] as const

/** A concrete path for every route (functions get a sample argument). */
function concrete(routes: Record<string, unknown>): Array<[string, string]> {
  return Object.entries(routes).map(([k, v]) => [k, typeof v === 'function' ? (v as (a: string) => string)(k === 'accountClient' || k === 'accountConnect' || k === 'account' || k === 'oauthCallback' ? 'google' : 'sample') : String(v)])
}

describe('daemon routes', () => {
  it('reserves every Wave 0 route name in its own group, and DaemonRoutes carries each one', () => {
    for (const [group, names] of Object.entries(RESERVED)) {
      const g = DAEMON_ROUTE_GROUPS[group as keyof typeof RESERVED] as Record<string, unknown>
      expect(Object.keys(g).sort(), group).toEqual([...names].sort())
      for (const n of names) {
        expect((DaemonRoutes as Record<string, unknown>)[n], n).toBe(g[n])
        expect(['string', 'function']).toContain(typeof g[n])
      }
    }
  })

  it('no group overrides another group key (a spread would hide it)', () => {
    const seen = new Map<string, string>()
    for (const [group, routes] of Object.entries(DAEMON_ROUTE_GROUPS)) {
      for (const k of Object.keys(routes)) {
        expect(seen.get(k), `${k} is in ${seen.get(k)} and ${group}`).toBeUndefined()
        seen.set(k, group)
      }
    }
    expect(Object.keys(DaemonRoutes).length).toBe(seen.size)
  })

  it('every route path is unique', () => {
    const paths = concrete(DaemonRoutes as Record<string, unknown>)
    const byPath = new Map<string, string[]>()
    for (const [k, p] of paths) byPath.set(p, [...(byPath.get(p) ?? []), k])
    const dupes = [...byPath.entries()].filter(([, ks]) => ks.length > 1)
    expect(dupes).toEqual([])
  })

  it('the reserved routes are cookie routes: under /api or /ws, never /oauth or /hooks (the open doors)', () => {
    for (const group of ['voice', 'brain', 'jobs'] as const) {
      for (const [k, p] of concrete(DAEMON_ROUTE_GROUPS[group])) {
        expect(p, k).toMatch(/^\/(api|ws)\//)
        expect(p, k).not.toMatch(/^\/api\/auth\//)
      }
    }
  })

  it('keeps every existing route value (the split is additive)', () => {
    expect(DaemonRoutes.health).toBe('/api/health')
    expect(DaemonRoutes.stageWs).toBe('/ws/stage')
    expect(DaemonRoutes.terminalWs('a b')).toBe('/ws/terminal/a%20b')
    expect(DaemonRoutes.hook('Stop')).toBe('/hooks/Stop')
    expect(DaemonRoutes.stageMemoryItem('x')).toBe('/api/stage/memory/x')
    expect(Object.keys(DAEMON_ROUTE_GROUPS.core).length).toBeGreaterThanOrEqual(69) // the 69 routes that existed before Wave 0
  })

  it('path parameters are encoded, so a "../" never reaches the router as a segment', () => {
    expect(DaemonRoutes.brainJobRun('../x')).toBe('/api/brain/jobs/..%2Fx/run')
    expect(DaemonRoutes.jobRun('a/b')).toBe('/api/jobs/a%2Fb/run')
    expect(DaemonRoutes.notificationAck('n 1')).toBe('/api/notifications/n%201/ack')
    expect(DaemonRoutes.contentFile('rooms/living room.glb')).toBe('/api/content/files/rooms/living%20room.glb')
    expect(DaemonRoutes.voiceWs).toBe('/ws/voice')
    expect(DaemonRoutes.brainNote).toBe('/api/brain/note') // the note path goes in the query
  })

  it('each reserved route has its stub request/response schemas exported next to it', () => {
    for (const name of SCHEMAS_NEXT_TO_ROUTES) {
      const s = (shared as Record<string, unknown>)[name] as { safeParse?: unknown } | undefined
      expect(typeof s?.safeParse, name).toBe('function')
    }
  })
})

// ---------------------------------------------------------------------------------------------------------------
// Fixtures still validate with the new fields
// ---------------------------------------------------------------------------------------------------------------

describe('fixtures with the phase 4 to 6 settings', () => {
  it('the settings fixture validates and carries the new sub-objects, all off by default', () => {
    const s = buildSettings(NOW)
    const r = SettingsSnapshot.safeParse(s)
    if (!r.success) console.error(JSON.stringify(r.error.issues.slice(0, 5), null, 2))
    expect(r.success).toBe(true)
    expect(s.voice?.enabled).toBe(false)
    expect(s.jobs?.enabled).toBe(false)
    expect(s.jobs?.claudeAllowed).toBe(false)
    expect(s.notifications?.enabled).toBe(false)
    expect(s.brain).toBeDefined()
  })

  it('the whole snapshot still validates, and its persona voice did not change (the daemon defaults to it)', () => {
    const snap = buildSnapshot(NOW)
    expect(Snapshot.safeParse(snap).success).toBe(true)
    expect(snap.settings.persona.voice).toEqual({ provider: 'kokoro', voiceName: 'af_heart', pushToTalk: true })
    expect(snap.brain).toBeUndefined()
    expect(snap.briefing.origin).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------------------------------------------
// New schemas: good input parses, bad input is refused
// ---------------------------------------------------------------------------------------------------------------

describe('vault paths', () => {
  it.each(['30-knowledge/note.md', '00-core/values.md', '20-journal/2026/2026-11-02.md', 'a b/c d.md', '_system/proposals/p-1.md', 'console.md', 'com10.md', 'auxiliary/nul-notes.md', 'v1.2/x.md'])('accepts %s', (p) => {
    expect(isVaultRelativePath(p)).toBe(true)
    expect(ok(VaultPath, p)).toBe(true)
  })

  it.each([
    ['a parent segment', '../secrets.md'],
    ['a parent segment inside', '30-knowledge/../../x.md'],
    ['a dot segment', './30-knowledge/x.md'],
    ['an absolute path', '/etc/passwd.md'],
    ['a drive letter', 'C:/Users/x.md'],
    ['a backslash', '30-knowledge\\x.md'],
    ['an empty segment', '30-knowledge//x.md'],
    ['a trailing space in a segment', '30-knowledge /x.md'],
    ['not markdown', '30-knowledge/x.txt'],
    ['a control character', `30-knowledge/x${String.fromCharCode(0)}.md`],
    ['a newline', `30-knowledge/x${String.fromCharCode(10)}.md`],
    ['too long', `${'a/'.repeat(200)}x.md`],
    ['too short', '.md'],
    // Windows device names open the device, not a file, whatever the case, folder or extra extension.
    ['a device name CON', '30-knowledge/CON.md'],
    ['a device name in lower case', '30-knowledge/nul.md'],
    ['a device name AUX', '30-knowledge/AUX.md'],
    ['a device name PRN', '30-knowledge/prn.md'],
    ['a device name COM1', '30-knowledge/COM1.md'],
    ['a device name LPT9', '30-knowledge/lpt9.md'],
    ['a device name with a superscript digit', `30-knowledge/COM${String.fromCharCode(0xb9)}.md`],
    ['a device name as a folder', 'CON/x.md'],
    ['a device name with a second extension', '30-knowledge/CON.txt.md'],
    ['a device name with a space before the dot', '30-knowledge/NUL .md'],
    ['a folder ending in a dot (Windows drops it)', '30-knowledge./x.md'],
    ['a character Windows refuses', '30-knowledge/a?b.md'],
    ['a C1 control character', `30-knowledge/x${String.fromCharCode(0x85)}.md`],
  ])('refuses %s', (_n, p) => {
    expect(isVaultRelativePath(p)).toBe(false)
    expect(ok(VaultPath, p)).toBe(false)
  })
})

describe('content paths', () => {
  it('accepts content-relative files and refuses traversal, absolute paths and odd characters', () => {
    for (const p of ['rooms/living.glb', 'bases/vrm1/athena/Athena.uniform.vrm', 'a b/c-d_e.json']) expect(isContentRelativePath(p), p).toBe(true)
    for (const p of ['../x.glb', 'rooms/../../x', '/rooms/x.glb', 'C:/x.glb', 'rooms\\x.glb', 'rooms//x.glb', '.', 'rooms/%2e%2e/x', '', 'x'.repeat(301)]) {
      expect(isContentRelativePath(p), p).toBe(false)
      expect(ok(ContentPath, p), p).toBe(false)
    }
  })

  it('a manifest parses, and one with a traversing path or a bad hash does not', () => {
    const file = { id: 'living', path: 'rooms/living.glb', bytes: 1234, sha256: 'a'.repeat(64) }
    const m = { generatedAt: ISO, rooms: [file], characters: [{ ...file, id: 'athena', path: 'bases/athena.vrm', licence: { id: 'vrm-1.0', personalUse: true, commercialUse: false, redistribution: false } }] }
    expect(ok(ContentManifest, m)).toBe(true)
    expect(ok(ContentManifest, { ...m, rooms: [{ ...file, path: '../outside.glb' }] })).toBe(false)
    expect(ok(ContentManifest, { ...m, rooms: [{ ...file, sha256: 'xyz' }] })).toBe(false)
  })
})

describe('brain schemas', () => {
  const note = buildSnapshot(NOW).notes[0]!

  it('Note, Proposal and MemoryEntry take the optional phase 5 fields and still parse without them', () => {
    expect(ok(Note, { ...note, links: ['00-core/values.md'], excerpt: 'x', bodyTruncated: true, hash: 'f'.repeat(64), aliases: ['Me'], quarantined: false })).toBe(true)
    expect(ok(Note, { ...note, quarantined: 'yes' })).toBe(false)
    const p = buildSnapshot(NOW).proposals[0]!
    expect(ok(Proposal, { ...p, baseHash: 'abc', stale: true, source: 'job' })).toBe(true)
    expect(ok(Proposal, { ...p, source: 'web' })).toBe(false)
    const m = buildSnapshot(NOW).memory[0]!
    expect(ok(MemoryEntry, { ...m, state: 'running' })).toBe(true)
    expect(ok(MemoryEntry, { ...m, state: 'paused' })).toBe(false)
  })

  it('NoteDetail, BrainCommit and VaultStatus parse good input and refuse bad', () => {
    const commit = { sha: 'abc1234', at: ISO, actor: 'mira', message: 'Edit note', paths: ['30-knowledge/x.md'] }
    expect(ok(BrainCommit, commit)).toBe(true)
    expect(ok(BrainCommit, { ...commit, sha: 'HEAD' })).toBe(false)
    expect(ok(BrainCommit, { ...commit, actor: 'root' })).toBe(false)
    expect(ok(NoteDetail, { note, hash: 'h', backlinks: [{ path: 'a.md', title: 'A', context: 'see [[x]]' }], history: [commit] })).toBe(true)
    expect(ok(NoteDetail, { note, backlinks: [] })).toBe(false)
    const status = { enabled: true, path: 'C:\\Users\\you\\Mira\\brain', state: 'ready', notes: 3, commits: 2, lastCommitAt: ISO, index: { notes: 3, updatedAt: ISO } }
    expect(ok(VaultStatus, status)).toBe(true)
    expect(ok(VaultStatus, { ...status, path: null, lastCommitAt: null, state: 'off' })).toBe(true)
    expect(ok(VaultStatus, { ...status, state: 'broken' })).toBe(false)
    expect(ok(VaultStatus, { ...status, notes: -1 })).toBe(false)
  })

  it('CaptureRequest and NoteSaveRequest are strict and bounded', () => {
    expect(ok(CaptureRequest, { text: 'an idea', source: 'hotkey' })).toBe(true)
    expect(ok(CaptureRequest, { text: 'an idea', source: 'mail', ref: 'm-priya' })).toBe(true)
    expect(ok(CaptureRequest, { text: '', source: 'chat' })).toBe(false)
    expect(ok(CaptureRequest, { text: 'x', source: 'web' })).toBe(false)
    expect(ok(CaptureRequest, { text: 'x', source: 'chat', extra: 1 })).toBe(false)
    expect(ok(CaptureRequest, { text: 'x'.repeat(20_001), source: 'chat' })).toBe(false)
    expect(ok(NoteSaveRequest, { path: '30-knowledge/x.md', body: '# x', baseHash: 'h' })).toBe(true)
    expect(ok(NoteSaveRequest, { path: '../x.md', body: '# x', baseHash: 'h' })).toBe(false)
    expect(ok(NoteSaveRequest, { path: '30-knowledge/x.md', body: '# x' })).toBe(false)
  })

  it('the brain route schemas take queries as strings and refuse a traversing path', () => {
    expect(BrainSearchQuery.parse({ q: 'runway', limit: '5' }).limit).toBe(5)
    expect(BrainSearchQuery.parse({ q: 'runway' }).limit).toBe(10)
    expect(ok(BrainSearchQuery, { q: 'runway', limit: '500' })).toBe(false)
    expect(ok(BrainNoteQuery, { path: '../../x.md' })).toBe(false)
    expect(ok(BrainHistoryQuery, {})).toBe(true)
    expect(ok(BrainQuarantineRequest, { path: '_system/quarantine/a.md', action: 'file', targetPath: '30-knowledge/a.md' })).toBe(true)
    expect(ok(BrainQuarantineRequest, { path: '_system/quarantine/a.md', action: 'delete' })).toBe(false)
    expect(ok(BrainSettingsPatch, {})).toBe(false)
    expect(ok(BrainSettingsPatch, { enabled: false })).toBe(true)
    expect(BrainJobKind.options).toContain('dream')
  })

  it('the vault layout covers every layer, and the fixture notes live under their layer folder', () => {
    expect(Object.keys(VAULT_LAYER_FOLDERS).sort()).toEqual([...BrainLayer.options].sort())
    for (const n of buildSnapshot(NOW).notes.filter((x) => x.source === 'vault')) {
      expect(n.path.startsWith(`${VAULT_LAYER_FOLDERS[n.layer]}/`), n.path).toBe(true)
    }
  })
})

describe('briefing (phase 6 fields)', () => {
  it('takes origin and sources, and a thread still needs at least one cited note', () => {
    const b = buildSnapshot(NOW).briefing
    const t = b.threads[0]!
    expect(ok(Briefing, { ...b, origin: 'rules' })).toBe(true)
    expect(ok(Briefing, { ...b, origin: 'claude' })).toBe(false)
    expect(ok(BriefingThread, { ...t, sources: [{ kind: 'mail', id: 'm-priya', label: 'Priya, about the contract' }] })).toBe(true)
    expect(ok(BriefingThread, { ...t, sources: [{ kind: 'sms', id: 'x', label: 'x' }] })).toBe(false)
    expect(ok(BriefingThread, { ...t, cites: [] })).toBe(false)
  })
})

describe('settings and persona (phases 4 to 6)', () => {
  const persona = buildSettings(NOW).persona

  it('the persona voice takes zonos and the optional hands-free, fillers and ZONOS voice', () => {
    expect(ok(Persona, { ...persona, voice: { provider: 'zonos', voiceName: 'Imogen', pushToTalk: true, handsFree: false, fillers: true, zonosVoice: 'Imogen' } })).toBe(true)
    expect(ok(Persona, { ...persona, voice: { ...persona.voice, provider: 'siri' } })).toBe(false)
    expect(ok(Persona, { ...persona, voice: { ...persona.voice, zonosVoice: '' } })).toBe(false)
    expect(ok(PersonaPatchRequest, { voice: { provider: 'zonos', voiceName: 'Sakura', pushToTalk: true } })).toBe(true)
  })

  it('SettingsSnapshot sub-objects are optional, and a wrong one is refused', () => {
    const s = buildSettings(NOW)
    const { voice: _v, brain: _b, jobs: _j, notifications: _n, ...without } = s
    expect(ok(SettingsSnapshot, without)).toBe(true)
    expect(ok(SettingsSnapshot, { ...s, jobs: { enabled: true, list: [] } })).toBe(false) // claudeAllowed is required
    expect(ok(SettingsSnapshot, { ...s, notifications: { enabled: true, urgentSenders: [], categories: { mail: 'yes' } } })).toBe(false)
    expect(ok(SettingsSnapshot, { ...s, voice: { enabled: true, tts: 'polly', stt: 'whisper' } })).toBe(false)
  })

  it('jobs and notifications patches use string keys (any job id) and refuse an empty patch', () => {
    expect(ok(JobsSettingsPatch, { jobs: { 'any-new-job': { enabled: true }, 'nightly-dream': { schedule: 'daily 03:00' } } })).toBe(true)
    expect(ok(JobsSettingsPatch, {})).toBe(false)
    expect(ok(JobsSettingsPatch, { claudeAllowed: true, extra: 1 })).toBe(false)
    expect(ok(JobsSettingsPatch, { jobs: { x: { enabled: true, run: true } } })).toBe(false)
    const tooMany = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`j${i}`, { enabled: true }]))
    expect(ok(JobsSettingsPatch, { jobs: tooMany })).toBe(false)
    expect(ok(NotificationsSettingsPatch, { categories: { mail: true, 'brand-new-category': false } })).toBe(true)
    expect(ok(NotificationsSettingsPatch, {})).toBe(false)
  })

  it('jobs are off by default and may call Claude only when the user allowed it, under either login', () => {
    expect(DEFAULT_JOBS_SWITCHES).toEqual({ enabled: false, claudeAllowed: false })
    expect(Object.isFrozen(DEFAULT_JOBS_SWITCHES)).toBe(true)
    for (const mode of ['api-key', 'local-login'] as const) {
      expect(jobMayUseClaude(DEFAULT_JOBS_SWITCHES, mode), mode).toBe(false)
      expect(jobMayUseClaude({ enabled: true, claudeAllowed: false }, mode), mode).toBe(false)
      expect(jobMayUseClaude({ enabled: false, claudeAllowed: true }, mode), mode).toBe(false)
      expect(jobMayUseClaude({ enabled: true, claudeAllowed: true }, mode), mode).toBe(true)
    }
  })
})

describe('snapshot and events (phases 4 to 6)', () => {
  const notification = { id: 'n-1', priority: 'P1', title: 'Priya replied', area: 'comms', at: ISO, view: 'comms', source: 'mail' }
  const vault = { enabled: true, path: null, state: 'indexing', notes: 0, commits: 0, lastCommitAt: null, index: { notes: 0, updatedAt: null, state: 'building' } }
  const voice = { enabled: true, state: 'idle', tts: { provider: 'zonos', state: 'ok' }, stt: { provider: 'whisper', state: 'down', detail: 'no answer' } }

  it('the snapshot takes brain, notifications and voice, and refuses a wrong one', () => {
    const snap = buildSnapshot(NOW)
    expect(ok(Snapshot, { ...snap, brain: vault, notifications: [notification], voice })).toBe(true)
    expect(ok(Snapshot, { ...snap, notifications: [{ ...notification, priority: 'P9' }] })).toBe(false)
    expect(ok(Snapshot, { ...snap, voice: { ...voice, state: 'singing' } })).toBe(false)
  })

  it('ServerEvent has notification, voice.state and brain.update, each validated', () => {
    const base = { seq: 1, ts: ISO }
    expect(ok(ServerEvent, { ...base, type: 'notification', notification })).toBe(true)
    expect(ok(ServerEvent, { ...base, type: 'notification', notification: { ...notification, title: '' } })).toBe(false)
    expect(ok(ServerEvent, { ...base, type: 'voice.state', state: 'listening' })).toBe(true)
    expect(ok(ServerEvent, { ...base, type: 'voice.state', state: 'shouting' })).toBe(false)
    expect(ok(ServerEvent, { ...base, type: 'brain.update', status: vault, paths: ['30-knowledge/x.md'] })).toBe(true)
    expect(ok(ServerEvent, { ...base, type: 'brain.update' })).toBe(false)
    expect(ok(AppNotification, { ...notification, body: 'x'.repeat(501) })).toBe(false)
  })

  it('voice status, settings patch, ticket and socket frames', () => {
    expect(ok(VoiceStatus, voice)).toBe(true)
    expect(ok(VoiceSettingsPatch, { enabled: true })).toBe(true)
    expect(ok(VoiceSettingsPatch, {})).toBe(false)
    expect(ok(VoiceSettingsPatch, { enabled: true, url: 'http://evil' })).toBe(false) // URLs are config, never settable from a page
    expect(ok(VoiceTicketResponse, { ticket: 't'.repeat(32), expiresInSec: 30 })).toBe(true)
    expect(ok(VoiceUplink, { type: 'auth', ticket: 't'.repeat(32) })).toBe(true)
    expect(ok(VoiceUplink, { type: 'listen.start', mode: 'push', sampleRate: 16000 })).toBe(true)
    expect(ok(VoiceUplink, { type: 'listen.start', mode: 'push', sampleRate: 48000 })).toBe(false)
    expect(ok(VoiceUplink, { type: 'listen.stop' })).toBe(true)
    expect(ok(VoiceUplink, { type: 'cancel' })).toBe(true)
    expect(ok(VoiceUplink, { type: 'speak', text: 'x' })).toBe(false)
    expect(ok(VoiceDownlink, { type: 'state', state: 'transcribing' })).toBe(true)
  })
})

describe('stage contract (phase 4, no mira-stage/1 change)', () => {
  const base = { id: 'athena', kind: 'character_base', name: 'Athena', locator: 'bases/vrm1/athena/Athena.uniform.vrm', license: { id: 'vrm-1.0', personalUse: true, commercialUse: false, redistribution: false } }

  it('VoiceProfile takes zonos', () => {
    expect(ok(VoiceProfile, { provider: 'zonos', voiceId: 'Imogen' })).toBe(true)
    expect(ok(VoiceProfile, { provider: 'siri', voiceId: 'x' })).toBe(false)
  })

  it('an asset still parses without the new fields, and takes outfit variants with any string id', () => {
    expect(ok(Asset, base)).toBe(true)
    expect(ok(Asset, { ...base, outfitVariants: { uniform: 'bases/a.vrm', 'casual-2': 'bases/b.vrm', 'brand new outfit id': 'bases/c.vrm' } })).toBe(true)
    expect(ok(OutfitVariants, { '': 'x' })).toBe(false)
    expect(ok(OutfitVariants, { a: '' })).toBe(false)
    expect(ok(OutfitVariants, Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`o${i}`, 'x.vrm'])))).toBe(false)
  })

  it('vrmMeta takes the VRM 1.0 licence vocabulary and refuses others', () => {
    const meta = { name: 'Athena', avatarPermission: 'onlyAuthor', commercialUsage: 'personalNonProfit', allowRedistribution: false, allowExcessivelySexualUsage: false, modification: 'prohibited', creditNotation: 'required' }
    expect(ok(VrmMeta, meta)).toBe(true)
    expect(ok(Asset, { ...base, vrmMeta: meta })).toBe(true)
    expect(ok(VrmMeta, { ...meta, commercialUsage: 'allow' })).toBe(false) // a VRM 0.x value
    expect(ok(VrmMeta, { ...meta, allowRedistribution: 'yes' })).toBe(false)
  })
})

// ---------------------------------------------------------------------------------------------------------------
// Tool surface (phases 5 and 6)
// ---------------------------------------------------------------------------------------------------------------

describe('tool surface', () => {
  const spec = (name: string) => {
    const s = TOOL_SURFACE.find((t) => t.name === name)
    if (!s) throw new Error(`missing ${name}`)
    return s
  }

  it('the brain tools that write her text have private input, and only those (plus character_remember)', () => {
    const priv = [...TOOL_SURFACE, ...STAGE_TOOL_SURFACE].filter((t) => t.privateInput).map((t) => t.name).sort()
    expect(priv).toEqual(['brain_capture', 'brain_journal_append', 'brain_propose', 'brain_upsert_note', 'character_remember'])
  })

  it('brain_propose takes replacements or diff lines (at least one) and stays a zod object with the same tier', () => {
    const p = spec('brain_propose')
    expect(p.tier).toBe('T3')
    expect(p.lanes).toEqual(['secretary'])
    const input = p.input as unknown as { shape?: Record<string, unknown> }
    expect(Object.keys(input.shape ?? {}).sort()).toEqual(['diff', 'rationale', 'replacements', 'targetPath']) // the SDK backend needs .shape
    expect(ok(p.input, { targetPath: 'a.md', rationale: 'r', diff: ['+x'] })).toBe(true)
    expect(ok(p.input, { targetPath: 'a.md', rationale: 'r', diff: [] })).toBe(true) // the old input still parses
    expect(ok(p.input, { targetPath: 'a.md', rationale: 'r', replacements: [{ old: 'a', new: 'b' }] })).toBe(true)
    expect(ok(p.input, { targetPath: 'a.md', rationale: 'r' })).toBe(false)
    expect(ok(p.input, { targetPath: 'a.md', rationale: 'r', replacements: [] })).toBe(false)
    expect(ok(p.input, { targetPath: 'a.md', rationale: 'r', replacements: [{ old: 'a' }] })).toBe(false)
  })

  it('mail_summarize_thread is a read-only T1 secretary tool on the mail server', () => {
    const m = spec('mail_summarize_thread')
    expect(m).toMatchObject({ server: 'mail', tier: 'T1', readOnly: true, lanes: ['secretary'] })
    expect(m.locked).toBeUndefined()
    expect(m.privateInput).toBeUndefined()
    expect(ok(m.input, { threadId: 'm-priya' })).toBe(true)
    expect(ok(m.input, { threadId: '' })).toBe(false)
    expect(ok(m.input, {})).toBe(false)
  })
})

// ---------------------------------------------------------------------------------------------------------------
// Stub files exist, are exported from the index, and throw until a builder fills them in
// ---------------------------------------------------------------------------------------------------------------

describe('Wave 0 stubs', () => {
  it('vrmExpressions: the presets match the C# list (the functions are filled in: see vrmExpressions.golden.test.ts)', () => {
    const cs = readFileSync(fileURLToPath(new URL('../../../unity/Packages/com.mira.stage/Runtime/Vrm1Expressions.cs', import.meta.url)), 'utf8')
    const block = /Presets\s*=\s*\{([^}]*)\}/.exec(cs)?.[1] ?? ''
    const csPresets = [...block.matchAll(/"([A-Za-z]+)"/g)].map((m) => m[1])
    expect([...VRM1_PRESETS]).toEqual(csPresets)
    expect(PERFECT_SYNC_MINIMUM).toBe(Number(/PerfectSyncMinimum\s*=\s*(\d+)/.exec(cs)?.[1]))
    expect(buildExpressionMap(['happy']).driven).toEqual(['happy'])
    expect(presetWeightsFromAffect({ valence: 0, arousal: 0, dominance: 0, label: 'happy' })).toEqual({ happy: 0.35 })
  })

  it('brain/links: filled in by phase 5 (full tests: apps/daemon/test/brain.links.test.ts)', () => {
    expect(parseWikiLinks('[[a]]').map((l) => l.target)).toEqual(['a'])
    expect(resolveLink('a', ['a.md'])).toBe('a.md')
    expect(journalNotePath(NOW)).toMatch(/^20-journal\/\d{4}\/\d{4}-\d{2}-\d{2}\.md$/)
  })
})
