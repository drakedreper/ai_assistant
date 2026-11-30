import { VoiceRoutes, VoiceSettingsPatch, type Persona, type VoiceServiceHealth, type VoiceSettings, type VoiceState, type VoiceStatus, type VoiceSpeakersResponse } from '@ai-assistant/shared'
import type { DaemonFeature, FeatureDeps, FeatureSocket } from '../features'
import { loopbackUrl } from '../net/loopback'
import type { StageHub } from '../stage/hub'
import { TicketStore } from '../terminal/tickets'
import type { VoiceConfig } from './config'
import { startVoiceSession, VOICE_CLOSE, type Utterance, type VoiceSession } from './session'
import { createUtteranceHandler, SpeachesSttProvider, type SttProvider } from './stt'
import { ZonosTtsProvider } from './zonos'

/**
 * The voice feature (plan phase 4), OFF by default (MIRA_VOICE=1 or the Settings switch turns it on):
 *
 *   PUT  /api/settings/voice   (always)   the switch and providers; persisted in kv `settings.voice` (answers while off)
 *   GET  /api/voice            (whenOn)   VoiceStatus: state and the health of the local servers
 *   POST /api/voice/ticket     (whenOn)   a single-use ticket (30 s, bound to the asking session) for /ws/voice
 *   /ws/voice                  (whenOn)   the browser's voice door (session cookie at the upgrade, then the ticket in the
 *                                         first frame; src/voice/session.ts): mic audio up, and a mira-stage/1 session
 *                                         with engine 'web' that the stage hub's voice slot speaks through
 *   speech                                while on, the hub's sentences are spoken by ZONOS3 (VOICE_TTS_URL, loopback only)
 *                                         instead of the fake voice; off, the hub is exactly as before
 *   listening                             a closed push-to-talk window goes to the speaches server (VOICE_STT_URL, loopback
 *                                         only, src/voice/stt.ts) and the transcript to the chat handed over with attachChat,
 *                                         as a voice message. Never stored or logged here.
 *
 * app.ts hands the stage hub over once it exists (attachStage). Without it the mic half still works and the stage half is
 * dropped (no slot).
 * Nothing here stores or logs audio, transcripts or spoken text.
 */

export const VOICE_KV = { settings: 'settings.voice' } as const

/** The ZONOS3 voice panel for a server address: its origin's home page. Undefined for anything that is not plain http(s). */
export function zonosPanelUrl(ttsUrl: string): string | undefined {
  try {
    const u = new URL(ttsUrl)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined
    return `${u.origin}/`
  } catch {
    return undefined
  }
}

/** What tests (and later the real engines) may set. Everything is optional; nothing happens unless the feature is on. */
export interface VoiceFeatureOptions {
  /** Force the switch (tests). Default: config.voice.defaultOn. */
  enabled?: boolean
  /**
   * A fake text-to-speech server's address (test/helpers.ts starts one on 127.0.0.1). Overrides config.voice.ttsUrl. Held to
   * the same loopback rule as VOICE_TTS_URL (net/loopback.ts): anything else throws when the feature is built.
   */
  ttsUrl?: string
  /** A fake speech-to-text server's address. Overrides config.voice.sttUrl. The same loopback rule as ttsUrl. */
  sttUrl?: string
  /** Replace the speech-to-text provider. Default: the speaches server at sttUrl (or VOICE_STT_URL), when one is set. */
  stt?: SttProvider
  /**
   * Replace what happens to a closed listening window with audio. Default: the provider transcribes it and the transcript
   * goes to the chat handed over with attachChat (src/voice/stt.ts createUtteranceHandler).
   */
  onUtterance?: (u: Utterance) => Promise<void>
  /** Socket timing (tests). */
  socket?: { authTimeoutMs?: number; heartbeatMs?: number; maxBufferedBytes?: number; textPerSec?: number; maxListenMs?: number }
  /** Ticket lifetime (tests). Default 30 s. */
  ticketTtlMs?: number
}

export interface VoiceFeature extends DaemonFeature {
  readonly id: 'voice'
  /** The effective configuration (config.voice with the options applied). */
  readonly config: VoiceConfig
  /** Hand over the stage hub (app.ts, right after the stage feature is built). Optional so test doubles may omit it. */
  attachStage?(hub: StageHub): void
  /**
   * Hand over the chat (app.ts, once Commands exists): `send` posts a transcript to the Secretary lane as a voice message,
   * i.e. `(text) => commands.sendChat({ text, modality: 'voice' })`. Until then a transcript has nowhere to go and the
   * browser is told so. Optional so test doubles may omit it.
   */
  attachChat?(send: (text: string) => Promise<void>): void
  /** The speech-to-text provider when one is configured (tests, health). */
  readonly stt?: SttProvider
  /** The ZONOS3 provider when a TTS address is configured (tests, health). */
  readonly tts?: ZonosTtsProvider
  /** The open browser sessions (tests). */
  sessions?(): VoiceSession[]
}

/** An override address must pass the same SSRF boundary as the environment's (the message names the option, never the value). */
function loopbackOverride(name: 'ttsUrl' | 'sttUrl', raw: string | undefined, containerMode: boolean): string | undefined {
  if (raw === undefined) return undefined
  const r = loopbackUrl(raw, { containerMode })
  if (!r.ok) throw new Error(`voice: the ${name} option must be a local address like http://127.0.0.1:PORT (${r.reason})`)
  return r.url
}

const SOCKET_MAX_PAYLOAD = 64 * 1024

export function createVoiceFeature(deps: FeatureDeps, opts: VoiceFeatureOptions = {}): VoiceFeature {
  const ttsUrl = loopbackOverride('ttsUrl', opts.ttsUrl, deps.config.containerMode)
  const sttUrl = loopbackOverride('sttUrl', opts.sttUrl, deps.config.containerMode)
  const config: VoiceConfig = {
    ...deps.config.voice,
    ...(opts.enabled !== undefined ? { defaultOn: opts.enabled } : {}),
    ...(ttsUrl ? { ttsUrl } : {}),
    ...(sttUrl ? { sttUrl } : {}),
  }
  const { store, log, security } = deps
  let hub: StageHub | undefined
  const open = new Set<{ ws: import('ws').WebSocket; session: VoiceSession }>()
  let voiceState: VoiceState = 'idle'
  let holder: VoiceSession | undefined
  let holderEntry: { ws: import('ws').WebSocket; session: VoiceSession } | undefined
  const tickets = new TicketStore({ ttlMs: opts.ticketTtlMs ?? 30_000, now: deps.clock, maxPending: 16 })

  const zonos = config.ttsUrl
    ? new ZonosTtsProvider({
        baseUrl: config.ttsUrl,
        containerMode: deps.config.containerMode,
        timeoutMs: config.requestTimeoutMs,
        now: deps.now,
        voice: () => store.kvGet<Persona>('settings.persona')?.voice?.zonosVoice,
      })
    : undefined

  const stt: SttProvider | undefined =
    opts.stt ??
    (config.sttUrl
      ? new SpeachesSttProvider({ baseUrl: config.sttUrl, containerMode: deps.config.containerMode, timeoutMs: config.requestTimeoutMs, now: deps.now })
      : undefined)
  let sttHealth: VoiceServiceHealth = { state: 'starting' }
  const probeStt = async (): Promise<void> => {
    if (!stt) return
    try {
      sttHealth = await stt.health()
    } catch {
      sttHealth = { state: 'down', detail: 'no answer from the speech-to-text server' }
    }
  }
  let chat: ((text: string) => Promise<void>) | undefined

  const stored = (): Partial<VoiceSettings> => {
    const v = store.kvGet<Partial<VoiceSettings>>(VOICE_KV.settings)
    return v && typeof v === 'object' ? v : {}
  }
  const enabled = (): boolean => {
    const v = stored().enabled
    return typeof v === 'boolean' ? v : config.defaultOn
  }
  const settings = (): VoiceSettings => {
    const s = stored()
    return { enabled: enabled(), tts: s.tts ?? 'zonos', stt: s.stt ?? 'whisper' }
  }
  /** ZONOS3 speaks only while voice is on, ZONOS3 is the chosen provider and an address is configured. */
  const activeTts = (): ZonosTtsProvider | undefined => (zonos && enabled() && settings().tts === 'zonos' ? zonos : undefined)
  /** Speech-to-text runs only while voice is on, Whisper is the chosen provider and one is configured. */
  const activeStt = (): SttProvider | undefined => (stt && enabled() && settings().stt === 'whisper' ? stt : undefined)
  const onUtterance = opts.onUtterance ?? (stt ? createUtteranceHandler({ stt: activeStt, deliver: () => chat, log }) : undefined)

  /** ZONOS3's voice panel (its home page) while it is the voice: only ever the configured loopback address (VOICE_TTS_URL). */
  const panelUrl = (): string | undefined => (enabled() && settings().tts === 'zonos' && zonos && config.ttsUrl ? zonosPanelUrl(config.ttsUrl) : undefined)

  const closeAll = (code: number, reason: string): void => {
    for (const o of [...open]) o.session.close(code, reason)
  }

  const status = (): VoiceStatus => {
    const on = enabled()
    const s = settings()
    const ttsHealth = !on || s.tts === 'off' ? { state: 'off' as const } : zonos ? zonos.cachedHealth() : { state: 'off' as const, detail: 'No speech server is configured (VOICE_TTS_URL).' }
    const sttNow = !on || s.stt === 'off' ? { state: 'off' as const } : stt ? sttHealth : { state: 'off' as const, detail: 'No speech-to-text server is configured (VOICE_STT_URL).' }
    // only whether the panel exists: the address stays in the redirect of VoiceRoutes.voicePanel
    const panel = panelUrl() !== undefined
    return { enabled: on, state: on ? voiceState : 'off', tts: { provider: s.tts, ...ttsHealth, ...(panel ? { panel } : {}) }, stt: { provider: s.stt, ...sttNow } }
  }

  const setState = (s: VoiceState): void => {
    if (s === voiceState) return
    voiceState = s
    deps.bus.publish({ type: 'voice.state', state: s })
  }

  const socket: FeatureSocket = {
    path: VoiceRoutes.voiceWs,
    auth: 'session',
    maxPayload: SOCKET_MAX_PAYLOAD,
    maxClients: 2,
    onConnection(ws, info) {
      // Another app on a dev origin (Vite's port) passes the Origin allowlist and carries the cookie: only the daemon's own origin may use voice, unless TERMINAL_ALLOW_DEV_ORIGINS is set (as for terminals).
      if (!info.ownOrigin && !deps.config.terminals.allowDevOrigins) {
        ws.close(VOICE_CLOSE.policy, 'origin not allowed')
        return
      }
      const entry = { ws, session: undefined as unknown as VoiceSession }
      // the callbacks below run after the ticket, long after this assignment
      const session: VoiceSession = startVoiceSession(ws, info, {
        tickets,
        log,
        attachStage: (transport) => {
          // ONE listener: a second window that authenticates while the first holds the voice is refused
          if (holder && holder !== session && open.has(holderEntry!)) return { ok: false, code: 'voice_busy', message: 'Voice is already open in another window.' }
          holder = session
          holderEntry = entry
          if (!hub) return { ok: true, stage: false }
          const may = hub.canAcceptWebVoice()
          if (!may.ok && may.code === 'voice_busy') return may
          if (!may.ok) return { ok: true, stage: false }
          hub.acceptWebVoice(transport)
          return { ok: true, stage: true }
        },
        bargeIn: () => void hub?.bargeIn(),
        ...(onUtterance ? { onUtterance } : {}),
        onState: setState,
        ...(opts.socket?.authTimeoutMs !== undefined ? { authTimeoutMs: opts.socket.authTimeoutMs } : {}),
        ...(opts.socket?.heartbeatMs !== undefined ? { heartbeatMs: opts.socket.heartbeatMs } : {}),
        ...(opts.socket?.maxBufferedBytes !== undefined ? { maxBufferedBytes: opts.socket.maxBufferedBytes } : {}),
        ...(opts.socket?.textPerSec !== undefined ? { textPerSec: opts.socket.textPerSec } : {}),
        ...(opts.socket?.maxListenMs !== undefined ? { maxListenMs: opts.socket.maxListenMs } : {}),
      })
      entry.session = session
      open.add(entry)
      ws.on('close', () => {
        open.delete(entry)
        if (holderEntry === entry) {
          holder = undefined
          holderEntry = undefined
        }
      })
    },
  }

  return {
    id: 'voice',
    config,
    ...(zonos ? { tts: zonos } : {}),
    ...(stt ? { stt } : {}),
    enabled,
    sessions: () => [...open].map((o) => o.session),
    attachStage(h) {
      hub = h
      // Asked per sentence: while voice is off (or no server is configured) the hub keeps its own provider.
      h.setTtsSource(() => activeTts())
    },
    attachChat(send) {
      chat = send
    },
    registerRoutes({ always, whenOn }) {
      // 'always' (integrator decision, Wave 1): the switch answers while voice is off, so the owner can switch it back on
      // from Settings. Every other voice route, and the /ws/voice door, stays whenOn: 404 while off.
      always.put(VoiceRoutes.voiceSettings, async (c) => {
        let body: unknown
        try {
          body = await c.req.json()
        } catch {
          return c.json({ error: 'bad_request', message: 'Send a JSON body' }, 400)
        }
        const p = VoiceSettingsPatch.safeParse(body)
        if (!p.success) return c.json({ error: 'bad_request', message: p.error.issues[0]?.message ?? 'invalid voice settings' }, 400)
        const was = enabled()
        const next: VoiceSettings = { ...settings(), ...p.data }
        store.kvSet(VOICE_KV.settings, next, deps.now().toISOString())
        if (was && !next.enabled) {
          closeAll(VOICE_CLOSE.off, 'voice was switched off')
          setState('idle')
        }
        if (!was && next.enabled && zonos) void zonos.health()
        deps.publishSettings()
        return c.json(next)
      })
      whenOn.get(VoiceRoutes.voice, async (c) => {
        if (zonos && settings().tts === 'zonos') await zonos.health()
        // speech-to-text is probed only here (Settings asks): never in the background, never DELETE /api/ps (the spike)
        if (settings().stt === 'whisper') await probeStt()
        return c.json(status())
      })
      // Settings, Voice: the voices to choose her ZONOS3 voice from (ids and names only, never the server's address).
      whenOn.get(VoiceRoutes.voiceSpeakers, async (c) => {
        if (!zonos || settings().tts !== 'zonos') return c.json({ error: 'not_found', message: 'ZONOS3 is not her voice' }, 404)
        try {
          const list = await zonos.listSpeakers()
          const current = await zonos.currentSpeaker()
          const body: VoiceSpeakersResponse = {
            speakers: list.slice(0, 500).map((s) => ({ id: s.id, ...(s.label ? { label: s.label } : {}) })),
            ...(current ? { current: current.id } : {}),
          }
          return c.json(body)
        } catch {
          return c.json({ error: 'unavailable', message: 'The speech server did not list its voices' }, 502)
        }
      })
      // Settings, Voice: "Open the ZONOS3 voice panel". A fixed target (the configured server's home page), never one taken
      // from the request, so it cannot be turned into an open redirect.
      whenOn.get(VoiceRoutes.voicePanel, (c) => {
        const url = panelUrl()
        if (!url) return c.json({ error: 'not_found', message: 'No ZONOS3 voice panel is configured' }, 404)
        c.header('cache-control', 'no-store')
        return c.redirect(url, 302)
      })
      whenOn.post(VoiceRoutes.voiceTicket, (c) => {
        if (!security.isOwnOrigin(c.req.header('origin')) && !deps.config.terminals.allowDevOrigins) return c.json({ error: 'forbidden', message: 'Voice opens only from the daemon page itself' }, 403)
        const token = security.parseSessionCookie(c.req.header('cookie'))
        if (!token) return c.json({ error: 'unauthorized', message: 'Sign in required' }, 401)
        return c.json(tickets.mint({ terminalId: 'voice', sessionKey: security.sessionKey(token) }))
      })
    },
    sockets: () => [socket],
    situation: () => (open.size > 0 ? 'Voice is on: the user can talk to you, and your replies are spoken aloud. Keep spoken replies short.' : undefined),
    snapshotFragment: () => ({ voice: status() }),
    // Present once voice is on or the user has set it: a fresh install's Settings are byte for byte the default ones.
    settingsFragment: () => (enabled() || store.kvGet(VOICE_KV.settings) !== undefined ? { voice: settings() } : {}),
    start: async () => {
      if (enabled() && zonos) await zonos.health()
    },
    stop: async () => {
      closeAll(1001, 'daemon shutting down')
      tickets.clear()
      hub?.setTtsSource(undefined)
    },
  }
}
