/**
 * WebStage: the browser as a STAGE of the backend (engine 'web', protocol mira-stage/1), for everything that is not
 * drawing: it answers every command exactly once (done or failed), keeps the little state the Room shows, plays her voice
 * through an audio sink (the AudioWorklet player, see audioOut.ts) and reports speak.started / speak.ended from what the
 * sink says it actually played.
 *
 * Pure and DOM free, like playerCore.ts: it speaks over an abstract text/binary transport and takes its clock and its
 * audio sink as parameters, so apps/daemon/test/webstage.conformance.test.ts runs the shared stage conformance suite
 * (packages/stage-core, runStageConformance) against it with a virtual clock and the real PlayerCore as the sink.
 *
 * What it declares (honestly, like draftStage.ts): one character on a vrm1 rig, backend face frames accepted, the stage
 * computes the mouth from the audio itself (audioToFaceOnStage), no constructs, no cloth or strand hair, no tracking.
 *
 * Drawing is the view's business: the optional StageView callbacks tell the Room what changed. A view failure never
 * fails a command (when the VRM cannot be loaded the diorama is drawn, so the character IS shown: a stage must succeed
 * character.load whenever its base model loads, otherwise the daemon would treat her as absent and she would never speak).
 */
import { ARKIT_52, BinaryFrameKind, StageCommand, StageEvent, STAGE_PROTOCOL, WardrobeSlot } from '@ai-assistant/shared'
import type { Affect, Asset, CharacterProfile, GazeTarget, Posture, Scene, StageCapabilities, StageCommand as Command, StageEvent as Event } from '@ai-assistant/shared'
import type { PlayerBegin, PlayerEvent } from './playerCore'

/** The transport shape of packages/stage-core's StageTransport that a stage needs (a WebSocket adapter fits it). */
export interface WebStageTransport {
  sendText(data: string): void
  onText(handler: (data: string) => void): () => void
  onBinary(handler: (data: Uint8Array) => void): () => void
}

/** Where her voice goes. The worklet player implements it; tests use PlayerCore directly. */
export interface AudioSink {
  begin(b: PlayerBegin): boolean
  push(id: string, pcm: Int16Array, tStartMs: number): void
  cancel(id: string, fadeMs: number): void
}

/** What the Room is told. Every callback is optional and may throw: it is isolated. */
export interface StageView {
  character?(e: { profile: CharacterProfile; assets: Asset[] }): void
  equipped?(characterId: string, equipped: Record<string, string | null>): void
  params?(characterId: string, params: Record<string, number | string>): void
  scene?(scene: Scene): void
  camera?(cameraId: string, blendMs: number): void
  affect?(affect: Affect, blendMs: number): void
  gaze?(target: GazeTarget, speed: number, saccades: boolean): void
  posture?(posture: Posture): void
  idle?(profile: string): void
  gesture?(clip: string, intensity: number): void
  /** The utterance now audible, or null when she stopped. */
  speaking?(utteranceId: string | null): void
}

export interface WebStageOptions {
  transport: WebStageTransport
  /** The stage clock, ms (the browser uses Date.now: the daemon syncs to it from hello). */
  clock: { now(): number }
  sink: AudioSink
  view?: StageView
  /** Send hello on start() (default true). */
  autoHello?: boolean
}

export const WEB_STAGE_CAPABILITIES: StageCapabilities = {
  engine: 'web',
  engineVersion: 'browser stage (three-vrm, AudioWorklet)',
  rigFamilies: ['vrm1'],
  face: { arkit52: true, visemes: false, audioToFaceOnStage: true },
  render: { strandHair: false, clothSim: false, runtimeAssetLoading: true, embeddedStream: false },
  tracking: { face: false, body: false },
  constructs: [],
  maxCharacters: 1,
}

// ---------------------------------------------------------------------------------------------------- frames

const HEADER = 13
const FACE_FRAME_BYTES = ARKIT_52.length * 4
const MAX_AUDIO_PAYLOAD = 96_000
const MAX_FACE_FRAMES = 300
const FACE_FPS = 30

/** FNV-1a 32 over UTF-8 (the utterance id hash of the binary protocol; stage-core's utteranceIdHash is the reference). */
export function utteranceHash(id: string): number {
  const bytes = new TextEncoder().encode(id)
  let h = 0x811c9dc5
  for (const b of bytes) h = Math.imul(h ^ b, 0x01000193) >>> 0
  return h >>> 0
}

export type WebFrame =
  | { kind: 'audio'; hash: number; tStartMs: number; pcm: Int16Array }
  | { kind: 'face'; hash: number; tStartMs: number; frames: Float32Array[] }
  | { kind: 'body'; hash: number; tStartMs: number }

/** Decode one binary frame; null for anything malformed (never throws). Same rules as stage-core's decodeFrame. */
export function decodeWebFrame(data: unknown): WebFrame | null {
  try {
    if (!(data instanceof Uint8Array) || data.byteLength <= HEADER) return null
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
    const kind = view.getUint8(0)
    const hash = view.getUint32(1, true)
    const t = view.getFloat64(5, true)
    if (!Number.isFinite(t) || t < 0 || t > Number.MAX_SAFE_INTEGER) return null
    const len = data.byteLength - HEADER
    if (kind === BinaryFrameKind.audio) {
      if (len > MAX_AUDIO_PAYLOAD || len % 2 !== 0) return null
      const pcm = new Int16Array(len >> 1)
      for (let i = 0; i < pcm.length; i++) pcm[i] = view.getInt16(HEADER + i * 2, true)
      return { kind: 'audio', hash, tStartMs: t, pcm }
    }
    if (kind === BinaryFrameKind.face) {
      if (len % FACE_FRAME_BYTES !== 0 || len / FACE_FRAME_BYTES > MAX_FACE_FRAMES) return null
      const frames: Float32Array[] = []
      for (let f = 0; f < len / FACE_FRAME_BYTES; f++) {
        const w = new Float32Array(ARKIT_52.length)
        for (let i = 0; i < w.length; i++) {
          const v = view.getFloat32(HEADER + (f * ARKIT_52.length + i) * 4, true)
          if (!Number.isFinite(v) || v < 0 || v > 1) return null
          w[i] = v
        }
        frames.push(w)
      }
      return { kind: 'face', hash, tStartMs: t, frames }
    }
    if (kind === BinaryFrameKind.body) return { kind: 'body', hash, tStartMs: t }
    return null
  } catch {
    return null
  }
}

// ----------------------------------------------------------------------------------------------------- stage

type Done = (r: { ok: true } | { ok: false; reason: string }) => void
const OK = { ok: true } as const
const NO = (reason: string): { ok: false; reason: string } => ({ ok: false, reason })

interface Utt {
  id: string
  hash: number
  ended: boolean
}

export interface WebStageState {
  characters: string[]
  assistantId: string | undefined
  affect: Affect | undefined
  posture: Posture | undefined
  gaze: GazeTarget | undefined
  idle: string | undefined
  activeCameraId: string | undefined
  speaking: string | null
  loadedAssets: string[]
}

export class WebStage {
  /** Binary frames that were malformed or belonged to no active utterance (for tests and the Settings card). */
  rejectedFrames = 0
  orphanFrames = 0
  underruns = 0

  private readonly caps = WEB_STAGE_CAPABILITIES
  private readonly queue: Command[] = []
  private busy = false
  private started = false
  private stopped = false
  private readonly unsubs: Array<() => void> = []

  private readonly characters = new Map<string, CharacterProfile>()
  private assistantId: string | undefined
  private scene: Scene | null = null
  private readonly loaded = new Map<string, Asset>()
  private affect: Affect | undefined
  private posture: Posture | undefined
  private gaze: GazeTarget | undefined
  private idle: string | undefined
  private activeCameraId: string | undefined
  private readonly utterances = new Map<string, Utt>()
  private speaking: string | null = null
  private face: Array<{ t: number; w: Float32Array }> = []

  constructor(private readonly o: WebStageOptions) {}

  capabilities(): StageCapabilities {
    return structuredClone(this.caps)
  }

  start(): void {
    if (this.started) return
    this.started = true
    this.unsubs.push(this.o.transport.onText((d) => this.handleText(d)))
    this.unsubs.push(this.o.transport.onBinary((d) => this.handleBinary(d)))
    if (this.o.autoHello !== false) this.sendHello()
  }

  sendHello(): void {
    this.emit({ type: 'hello', protocol: STAGE_PROTOCOL, capabilities: this.caps, stageClockMs: this.o.clock.now() })
  }

  stop(): void {
    this.stopped = true
    for (const u of this.unsubs.splice(0)) u()
  }

  /** The sink reports what it played (worklet messages, or PlayerCore events in tests). */
  sinkEvent(e: PlayerEvent): void {
    if (this.stopped) return
    const u = this.utterances.get(e.id)
    if (!u) return
    if (e.type === 'started') {
      this.speaking = u.id
      this.view((v) => v.speaking?.(u.id))
      this.emit({ type: 'speak.started', utteranceId: u.id, stageMs: e.stageMs })
    } else if (e.type === 'ended') {
      u.ended = true
      this.utterances.delete(u.id)
      if (this.speaking === u.id) {
        this.speaking = null
        this.face = []
        this.view((v) => v.speaking?.(null))
      }
      this.emit({ type: 'speak.ended', utteranceId: u.id, stageMs: e.stageMs, interrupted: e.interrupted })
    } else this.underruns++
  }

  /** Barge-in from the browser itself (the user spoke over her): fade out every active utterance. */
  cancelAll(fadeMs: number): void {
    for (const u of [...this.utterances.values()]) if (!u.ended) this.o.sink.cancel(u.id, fadeMs)
  }

  /** The newest backend face frame (52 ARKit weights) due at `stageMs`, or undefined when none (the mouth then follows the audio). */
  faceAt(stageMs: number): Float32Array | undefined {
    let at = -1
    for (let i = 0; i < this.face.length && this.face[i]!.t <= stageMs; i++) at = i
    if (at < 0) return undefined
    const pick = this.face[at]!
    if (at > 0) this.face.splice(0, at) // older frames will never be asked for again
    // a frame older than a quarter second is stale (the face stream ended or fell behind): the mouth follows the audio again
    return stageMs - pick.t > 250 ? undefined : pick.w
  }

  state(): WebStageState {
    return {
      characters: [...this.characters.keys()],
      assistantId: this.assistantId,
      affect: this.affect ? structuredClone(this.affect) : undefined,
      posture: this.posture,
      gaze: this.gaze ? structuredClone(this.gaze) : undefined,
      idle: this.idle,
      activeCameraId: this.activeCameraId,
      speaking: this.speaking,
      loadedAssets: [...this.loaded.keys()].sort(),
    }
  }

  // ------------------------------------------------------------------------------------------------ plumbing

  private emit(ev: Event): void {
    if (this.stopped) return
    this.o.transport.sendText(JSON.stringify(StageEvent.parse(ev))) // the stage must itself speak valid protocol
  }

  private view(fn: (v: StageView) => void): void {
    try {
      if (this.o.view) fn(this.o.view)
    } catch {
      /* the view's failure never fails a command */
    }
  }

  private handleText(raw: string): void {
    if (this.stopped) return
    let obj: unknown
    try {
      obj = JSON.parse(raw)
    } catch {
      this.emit({ type: 'error', message: 'invalid JSON', fatal: false })
      return
    }
    const id = obj !== null && typeof obj === 'object' && typeof (obj as { id?: unknown }).id === 'string' ? (obj as { id: string }).id : undefined
    const parsed = StageCommand.safeParse(obj)
    if (!parsed.success) {
      const i = parsed.error.issues[0]
      const reason = `invalid command: ${i ? `${i.path.join('.')} ${i.message}`.slice(0, 160) : 'invalid'}`
      if (id) this.emit({ type: 'command.failed', id, reason })
      else this.emit({ type: 'error', message: reason, fatal: false })
      return
    }
    this.queue.push(parsed.data)
    this.drain()
  }

  private drain(): void {
    if (this.busy) return
    const cmd = this.queue.shift()
    if (!cmd) return
    this.busy = true
    let finished = false
    const finish: Done = (r) => {
      if (finished) return
      finished = true
      if (r.ok) this.emit({ type: 'command.done', id: cmd.id })
      else this.emit({ type: 'command.failed', id: cmd.id, reason: r.reason })
      this.busy = false
      this.drain()
    }
    try {
      this.execute(cmd, finish)
    } catch (e) {
      finish(NO(`internal error: ${(e as Error).message}`.slice(0, 160)))
    }
  }

  private charOf(cmd: { characterId?: string }): CharacterProfile | undefined {
    return this.characters.get(cmd.characterId ?? this.assistantId ?? '')
  }

  /** Make assets available (provided in the command or already loaded) and report asset.loaded for the new ones. */
  private loadAssets(provided: readonly Asset[], needed: readonly string[], done: Done, then: () => void): void {
    const byId = new Map<string, Asset>(provided.map((a) => [a.id, a]))
    const toLoad: Asset[] = []
    for (const id of new Set(needed)) {
      if (this.loaded.has(id)) continue
      const a = byId.get(id)
      if (!a) return done(NO(`asset "${id}" was not provided and is not loaded`))
      toLoad.push(a)
    }
    for (const a of toLoad) {
      this.loaded.set(a.id, structuredClone(a))
      this.emit({ type: 'asset.loaded', assetId: a.id, ms: 0 })
    }
    then()
  }

  private assetOf(id: string, provided?: readonly Asset[]): Asset | undefined {
    return this.loaded.get(id) ?? provided?.find((a) => a.id === id)
  }

  private slotsOk(equipped: Record<string, string | null | undefined>, provided: readonly Asset[]): string | undefined {
    for (const [slot, id] of Object.entries(equipped)) {
      if (!id) continue
      const a = this.assetOf(id, provided)
      if (!a) return `equipped asset "${id}" is not provided`
      if (!a.slots.includes(slot as never)) return `asset "${id}" cannot occupy the ${slot} slot`
    }
    return undefined
  }

  // ------------------------------------------------------------------------------------------------ execute

  private execute(cmd: Command, done: Done): void {
    switch (cmd.type) {
      case 'character.load': {
        const c = cmd.character
        if (!this.caps.rigFamilies.includes(c.rigFamily)) return done(NO(`rig family ${c.rigFamily} is not supported`))
        if (!this.characters.has(c.id) && this.characters.size >= this.caps.maxCharacters) return done(NO('too many characters'))
        const slotErr = this.slotsOk(c.equipped, cmd.assets)
        if (slotErr) return done(NO(slotErr))
        const needed = [c.baseAssetId, ...Object.values(c.equipped).filter((v): v is string => !!v)]
        return this.loadAssets(cmd.assets, needed, done, () => {
          this.characters.set(c.id, structuredClone(c))
          if (c.role === 'assistant' || !this.assistantId) this.assistantId = c.id
          this.view((v) => v.character?.({ profile: structuredClone(c), assets: cmd.assets.map((a) => structuredClone(a)) }))
          done(OK)
        })
      }
      case 'character.params': {
        const c = this.characters.get(cmd.characterId)
        if (!c) return done(NO(`unknown character "${cmd.characterId}"`))
        c.params = { ...c.params, ...cmd.params }
        this.view((v) => v.params?.(c.id, { ...c.params }))
        return done(OK)
      }
      case 'character.equip': {
        const c = this.characters.get(cmd.characterId)
        if (!c) return done(NO(`unknown character "${cmd.characterId}"`))
        if (cmd.assetId === null) {
          c.equipped = { ...c.equipped, [cmd.slot]: null }
          this.view((v) => v.equipped?.(c.id, { ...c.equipped }))
          return done(OK)
        }
        const a = this.assetOf(cmd.assetId, cmd.asset ? [cmd.asset] : [])
        if (!a) return done(NO(`asset "${cmd.assetId}" is not provided and is not loaded`))
        if (!a.slots.includes(cmd.slot)) return done(NO(`asset "${cmd.assetId}" cannot occupy the ${cmd.slot} slot`))
        if (a.rigFamilies.length > 0 && !a.rigFamilies.includes(c.rigFamily)) return done(NO(`asset "${cmd.assetId}" does not fit a ${c.rigFamily} rig`))
        return this.loadAssets(cmd.asset ? [cmd.asset] : [], [cmd.assetId], done, () => {
          c.equipped = { ...c.equipped, [cmd.slot]: cmd.assetId }
          this.view((v) => v.equipped?.(c.id, { ...c.equipped }))
          done(OK)
        })
      }
      case 'character.outfit': {
        const c = this.characters.get(cmd.characterId)
        if (!c) return done(NO(`unknown character "${cmd.characterId}"`))
        const slotErr = this.slotsOk(cmd.preset.equipped, cmd.assets)
        if (slotErr) return done(NO(slotErr))
        const needed = Object.values(cmd.preset.equipped).filter((v): v is string => !!v)
        return this.loadAssets(cmd.assets, needed, done, () => {
          // a full replace, except an identity slot (hair) the preset leaves empty keeps what she has
          const next = { ...c.equipped } as Record<string, string | null>
          for (const s of WardrobeSlot.options) next[s] = (cmd.preset.equipped as Record<string, string | null | undefined>)[s] ?? null
          if (!next.hair) next.hair = (c.equipped as Record<string, string | null>).hair ?? null
          c.equipped = next as CharacterProfile['equipped']
          this.view((v) => v.equipped?.(c.id, { ...next }))
          done(OK)
        })
      }
      case 'scene.load': {
        const s = cmd.scene
        const ids = new Set<string>()
        for (const x of [...s.objects.map((o) => o.id), ...s.constructs.map((k) => k.id)]) {
          if (ids.has(x)) return done(NO(`duplicate id "${x}" in the scene`))
          ids.add(x)
        }
        for (const o of s.objects) if (o.parentId !== null && !s.objects.some((p) => p.id === o.parentId)) return done(NO(`object "${o.id}" has a missing parent`))
        if (!s.cameras.some((c) => c.id === s.activeCameraId)) return done(NO(`active camera "${s.activeCameraId}" is not in the scene`))
        for (const k of s.constructs) if (!this.caps.constructs.includes(k.kind)) return done(NO(`construct kind ${k.kind} is not supported`))
        return this.loadAssets(cmd.assets, [s.environmentAssetId, ...s.objects.map((o) => o.assetId)], done, () => {
          this.scene = structuredClone(s)
          this.activeCameraId = s.activeCameraId
          this.view((v) => v.scene?.(structuredClone(s)))
          done(OK)
        })
      }
      case 'scene.object': {
        const sc = this.scene
        if (!sc) return done(NO('no scene is loaded'))
        const o = cmd.object
        if (cmd.op === 'remove') {
          if (!sc.objects.some((x) => x.id === o.id)) return done(NO(`unknown object "${o.id}"`))
          sc.objects = sc.objects.filter((x) => x.id !== o.id)
          return done(OK)
        }
        if (cmd.op === 'add' && sc.objects.some((x) => x.id === o.id)) return done(NO(`id "${o.id}" already exists`))
        if (cmd.op === 'update' && !sc.objects.some((x) => x.id === o.id)) return done(NO(`unknown object "${o.id}"`))
        if (o.parentId !== null && !sc.objects.some((x) => x.id === o.parentId)) return done(NO(`parent "${o.parentId}" does not exist`))
        return this.loadAssets(cmd.asset ? [cmd.asset] : [], [o.assetId], done, () => {
          if (cmd.op === 'add') sc.objects.push(structuredClone(o))
          else sc.objects = sc.objects.map((x) => (x.id === o.id ? structuredClone(o) : x))
          done(OK)
        })
      }
      case 'scene.construct': {
        if (!this.scene) return done(NO('no scene is loaded'))
        const k = cmd.construct
        if (cmd.op === 'remove') return done(NO(`unknown construct "${k.id}"`))
        return done(NO(`construct kind ${k.kind} is not supported`))
      }
      case 'scene.data':
        return done(NO(`unknown construct "${cmd.constructId}"`))
      case 'construct.terminal.write':
        return done(NO(`unknown construct "${cmd.constructId}"`))
      case 'scene.camera': {
        const sc = this.scene
        if (!sc) return done(NO('no scene is loaded'))
        if (!sc.cameras.some((c) => c.id === cmd.cameraId)) return done(NO(`unknown camera "${cmd.cameraId}"`))
        this.activeCameraId = cmd.cameraId
        sc.activeCameraId = cmd.cameraId
        this.view((v) => v.camera?.(cmd.cameraId, cmd.blendMs))
        return done(OK)
      }
      case 'scene.lighting': {
        if (!this.scene) return done(NO('no scene is loaded'))
        this.scene.lighting = structuredClone(cmd.lighting)
        return done(OK)
      }
      case 'perform.speak':
        return this.speak(cmd, done)
      case 'perform.cancel': {
        const u = this.utterances.get(cmd.utteranceId)
        if (u && !u.ended) this.o.sink.cancel(u.id, cmd.fadeMs)
        return done(OK)
      }
      case 'perform.affect': {
        if (!this.charOf(cmd)) return done(NO('no character is loaded'))
        this.affect = structuredClone(cmd.affect)
        this.view((v) => v.affect?.(cmd.affect, cmd.blendMs))
        return done(OK)
      }
      case 'perform.gesture': {
        if (!this.charOf(cmd)) return done(NO('no character is loaded'))
        if (cmd.targetObjectId && !this.scene?.objects.some((o) => o.id === cmd.targetObjectId)) return done(NO(`unknown object "${cmd.targetObjectId}"`))
        this.view((v) => v.gesture?.(cmd.clip, cmd.intensity))
        return done(OK)
      }
      case 'perform.gaze': {
        if (!this.charOf(cmd)) return done(NO('no character is loaded'))
        if (cmd.target.kind === 'object' && !this.scene?.objects.some((o) => o.id === (cmd.target as { objectId: string }).objectId)) return done(NO(`unknown object "${cmd.target.objectId}"`))
        this.gaze = structuredClone(cmd.target)
        this.view((v) => v.gaze?.(cmd.target, cmd.speed, cmd.saccades))
        return done(OK)
      }
      case 'perform.posture': {
        if (!this.charOf(cmd)) return done(NO('no character is loaded'))
        if (cmd.anchorObjectId) {
          const obj = this.scene?.objects.find((o) => o.id === cmd.anchorObjectId)
          if (!obj) return done(NO(`unknown object "${cmd.anchorObjectId}"`))
          if (cmd.anchorId && !obj.anchors.some((a) => a.id === cmd.anchorId)) return done(NO(`unknown anchor "${cmd.anchorId}"`))
        }
        this.posture = cmd.posture
        this.view((v) => v.posture?.(cmd.posture))
        return done(OK)
      }
      case 'perform.idle': {
        if (!this.charOf(cmd)) return done(NO('no character is loaded'))
        this.idle = cmd.profile
        this.view((v) => v.idle?.(cmd.profile))
        return done(OK)
      }
      case 'perform.interact': {
        if (!this.charOf(cmd)) return done(NO('no character is loaded'))
        if (!this.scene?.objects.some((o) => o.id === cmd.objectId)) return done(NO(`unknown object "${cmd.objectId}"`))
        return done(OK)
      }
    }
  }

  // ---------------------------------------------------------------------------------------------- speech

  private speak(cmd: Extract<Command, { type: 'perform.speak' }>, done: Done): void {
    if (!this.charOf(cmd)) return done(NO('no character is loaded'))
    const a = cmd.audio
    if (!Number.isInteger(a.sampleRate) || a.sampleRate < 8000 || a.sampleRate > 96_000) return done(NO('unsupported sample rate'))
    if (a.totalMs !== undefined && (!Number.isFinite(a.totalMs) || a.totalMs < 0)) return done(NO('invalid totalMs'))
    if (this.utterances.has(cmd.utteranceId)) return done(NO(`utterance "${cmd.utteranceId}" is already active`))
    const begun = this.o.sink.begin({ id: cmd.utteranceId, sampleRate: a.sampleRate, ...(a.totalMs !== undefined ? { totalMs: a.totalMs } : {}), ...(cmd.atMs !== undefined ? { atMs: cmd.atMs } : {}) })
    if (!begun) return done(NO('the audio player refused the utterance'))
    this.utterances.set(cmd.utteranceId, { id: cmd.utteranceId, hash: utteranceHash(cmd.utteranceId), ended: false })
    done(OK)
  }

  private handleBinary(data: Uint8Array): void {
    if (this.stopped) return
    const f = decodeWebFrame(data)
    if (!f) {
      this.rejectedFrames++
      return
    }
    let u: Utt | undefined
    for (const x of this.utterances.values()) if (x.hash === f.hash && !x.ended) u = x
    if (!u) {
      this.orphanFrames++
      return
    }
    if (f.kind === 'audio') this.o.sink.push(u.id, f.pcm, f.tStartMs)
    else if (f.kind === 'face') {
      f.frames.forEach((w, i) => this.face.push({ t: f.tStartMs + (i * 1000) / FACE_FPS, w }))
      if (this.face.length > 900) this.face.splice(0, this.face.length - 900)
    }
  }
}

export function createWebStage(opts: WebStageOptions): WebStage {
  return new WebStage(opts)
}
