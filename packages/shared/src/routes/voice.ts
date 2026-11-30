import { z } from 'zod'
import { SttProviderId, TtsProviderId, VoiceState, VoiceStatus } from '../schemas/voice'

/**
 * Voice and content routes (plan phase 4). Reserved in Wave 0: the daemon registers them when the voice feature lands.
 * Every route needs the session cookie (none is an open route). The voice socket authenticates like a terminal: a
 * single-use ticket in its first text frame, never in the URL.
 */
export const VoiceRoutes = {
  /** GET: ContentStatus (whether the content folder is configured and what it holds). */
  content: '/api/content',
  /** GET: one file from the content folder, streamed (ETag). Only files the manifest lists; paths are content-relative. */
  contentFile: (path: string) => `/api/content/files/${path.split('/').map(encodeURIComponent).join('/')}`,
  /** GET: ContentManifest (rooms and characters present, sizes, hashes, licence summary). */
  contentManifest: '/api/content/manifest',
  /** GET: VoiceStatus (text-to-speech and speech-to-text health, mode). */
  voice: '/api/voice',
  /** POST: a single-use, short-lived VoiceTicketResponse for /ws/voice. */
  voiceTicket: '/api/voice/ticket',
  /** GET: VoiceSpeakersResponse, the voices on the ZONOS3 server (ids and names only) and the one she uses. */
  voiceSpeakers: '/api/voice/speakers',
  /** GET (a page navigation): redirects to ZONOS3's own voice panel, the configured server's home page. 404 when none. */
  voicePanel: '/api/voice/panel',
  /** PUT a VoiceSettingsPatch. */
  voiceSettings: '/api/settings/voice',
  /** WebSocket: the browser's voice door. First text frame {type:'auth', ticket}; mic audio as binary frames (VOICE_MIC_FORMAT). */
  voiceWs: '/ws/voice',
} as const

/**
 * True for a content-relative file path: forward slashes, segments of letters, digits, space, ".", "_" and "-", no "."
 * or ".." segment, no leading slash, no drive letter, at most 300 characters. A first filter only: the daemon resolves
 * against the content folder and re-checks the real path (no symlink escape).
 */
export function isContentRelativePath(p: string): boolean {
  if (p.length < 1 || p.length > 300) return false
  return p.split('/').every((s) => /^[A-Za-z0-9 ._-]+$/.test(s) && s !== '.' && s !== '..' && s.trim() === s)
}

export const ContentPath = z.string().refine(isContentRelativePath, { message: 'must be a content-relative path like rooms/living.glb' })

export const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, 'must be a sha256 hex digest')

/** One file in the content folder. */
export const ContentFileEntry = z.object({
  path: ContentPath,
  bytes: z.number().int().nonnegative(),
  sha256: Sha256Hex,
})
export type ContentFileEntry = z.infer<typeof ContentFileEntry>

/** The licence of a character file, summarised (the full one is the catalog entry's). */
export const ContentLicenceSummary = z.object({
  id: z.string().max(128),
  personalUse: z.boolean(),
  commercialUse: z.boolean(),
  redistribution: z.boolean(),
})
export type ContentLicenceSummary = z.infer<typeof ContentLicenceSummary>

/** GET /api/content/manifest. Binary models are never in git: they live in the content folder on this PC. */
export const ContentManifest = z.object({
  generatedAt: z.string().min(10),
  rooms: z.array(ContentFileEntry.extend({ id: z.string().min(1).max(96), name: z.string().max(120).optional() })).max(64),
  characters: z
    .array(
      ContentFileEntry.extend({
        id: z.string().min(1).max(96),
        /** The catalog entry this file belongs to. */
        assetId: z.string().min(1).max(96).optional(),
        licence: ContentLicenceSummary.optional(),
      }),
    )
    .max(256),
})
export type ContentManifest = z.infer<typeof ContentManifest>

/** GET /api/content. Never carries the folder's absolute path. */
export const ContentStatus = z.object({
  configured: z.boolean(),
  found: z.boolean(),
  rooms: z.number().int().nonnegative(),
  characters: z.number().int().nonnegative(),
  error: z.string().max(200).optional(),
})
export type ContentStatus = z.infer<typeof ContentStatus>

/** GET /api/voice. */
export const VoiceStatusResponse = VoiceStatus
export type VoiceStatusResponse = VoiceStatus

/** PUT /api/settings/voice. */
export const VoiceSettingsPatch = z
  .object({
    enabled: z.boolean().optional(),
    tts: TtsProviderId.optional(),
    stt: SttProviderId.optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'send at least one field' })
export type VoiceSettingsPatch = z.infer<typeof VoiceSettingsPatch>

/** POST /api/voice/ticket. */
/** GET /api/voice/speakers. `current` is the id her setting resolves to (absent when none does). */
export const VoiceSpeaker = z.object({ id: z.string().min(1).max(200), label: z.string().max(200).optional() })
export type VoiceSpeaker = z.infer<typeof VoiceSpeaker>
export const VoiceSpeakersResponse = z.object({ speakers: z.array(VoiceSpeaker).max(500), current: z.string().max(200).optional() })
export type VoiceSpeakersResponse = z.infer<typeof VoiceSpeakersResponse>

export const VoiceTicketResponse = z.object({ ticket: z.string().min(16).max(256), expiresInSec: z.number().int().positive().max(300) })
export type VoiceTicketResponse = z.infer<typeof VoiceTicketResponse>

/** Mic audio on /ws/voice: binary frames of raw PCM in this format, only between listen.start and listen.stop. */
export const VOICE_MIC_FORMAT = Object.freeze({ format: 'pcm_s16le', sampleRate: 16_000, channels: 1 } as const)
/** The longest one listening window may run before the daemon stops it (the STT cap). */
export const VOICE_MAX_LISTEN_SEC = 30
/** The largest binary frame the daemon accepts (one second of mic audio). Bigger frames close the socket. */
export const VOICE_MAX_FRAME_BYTES = 32_000

/**
 * Text frames the browser sends on /ws/voice (the mic PCM framing lives here, not in mira-stage/1, so the engine
 * protocol is untouched). The first frame must be `auth` within a few seconds, or the socket closes. Binary frames are
 * accepted only inside a listening window.
 */
export const VoiceUplink = z.discriminatedUnion('type', [
  z.object({ type: z.literal('auth'), ticket: z.string().min(16).max(256) }),
  /** Open a listening window (push-to-talk pressed, or hands-free speech detected). */
  z.object({ type: z.literal('listen.start'), mode: z.enum(['push', 'handsFree']), sampleRate: z.literal(VOICE_MIC_FORMAT.sampleRate) }),
  /** Close the window: what was heard goes to speech-to-text. */
  z.object({ type: z.literal('listen.stop') }),
  /** Drop the window's audio unheard, or stop her reply (barge-in). */
  z.object({ type: z.literal('cancel') }),
])
export type VoiceUplink = z.infer<typeof VoiceUplink>

/** Text frames the daemon sends on /ws/voice. Reply audio is not defined here (the browser is a stage, engine 'web'). */
export const VoiceDownlink = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready') }),
  z.object({ type: z.literal('state'), state: VoiceState }),
  z.object({ type: z.literal('error'), code: z.string().max(40), message: z.string().max(200) }),
])
export type VoiceDownlink = z.infer<typeof VoiceDownlink>
