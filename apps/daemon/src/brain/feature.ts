import { realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import * as nodePath from 'node:path'
import type { Context } from 'hono'
import {
  BrainCaptureRequest,
  BrainDiffQuery,
  BrainHistoryQuery,
  BrainNoteQuery,
  BrainNoteSaveRequest,
  BrainQuarantineRequest,
  BrainRevertRequest,
  BrainRoutes,
  BrainSearchQuery,
  BrainSettingsPatch,
  type BrainSettings,
  type Note,
  type NoteDetail,
  type Proposal,
  type VaultStatus,
} from '@ai-assistant/shared'
import { HttpError } from '../context'
import type { DaemonFeature, FeatureDeps, SettingsFragment, SnapshotFragment } from '../features'
import { FixtureBrainPort, type BrainPort } from '../ports/brain'
import { parseBody } from '../routes'
import { writeCapture } from './capture'
import type { BrainConfig } from './config'
import { areaOf } from './paths'
import { isProposalPath, ProposalService } from './proposals'
import { IndexBrainPort, searchIndex } from './search'
import { createBrainTools } from './tools'
import { Vault, VaultError } from './vaultFs'

/**
 * The live vault (plan phase 5). OFF by default (src/features.ts): while off it reads, watches and writes nothing, its
 * routes answer 404 and its tools refuse (or fall back to the sample tools they replace).
 *
 *   settings   PUT /api/settings/brain (answers while off): the switch and the folder, kv `brain.settings`; the folder is
 *              checked (absolute, exists, a folder, not a drive root, not UNC, not inside or around the app's data folder)
 *   vault      opened lazily once the switch is on AND a folder is set (Vault.open: git, index, reconcile scan), watched for
 *              outside edits (vault.watch), closed in stop() and whenever the switch or the folder changes
 *   routes     note (GET, PUT with 409 on a stale baseHash), search, history, diff, revert, capture, reindex, quarantine;
 *              paths travel in the query or the body only and go through the Vault's jail and policy as the 'user' actor
 *   tools      the real brain_* tools (tools.ts) as the 'assistant' actor; core and strategy through proposals only
 *   snapshot   brain (VaultStatus), notes (metadata only: no bodies, bodies come from GET note), proposals (from the vault);
 *              settings.brain and settings.vault; isLive('brain'); 'brain.update' events carry the status and paths only
 *
 * Privacy: no note, capture, rationale or proposal text goes to a log, the audit, the app database, an event or a commit
 * message. Errors are logged by code only.
 */

/** kv key of the Settings choice. Never holds note text. */
export const KV_BRAIN_SETTINGS = 'brain.settings'

interface StoredBrainSettings {
  enabled?: boolean
  folder?: string
}

export interface BrainFeatureOptions {
  /** Force the switch (tests). Default: config.brain.defaultOn. A choice made in Settings wins over it. */
  enabled?: boolean
  /** A vault folder (test/helpers.ts makes a temporary one). Overrides config.brain.vaultDir; Settings win over it. */
  vaultDir?: string
  /** Replace the brain port used while no vault is open. Default: the sample notes. */
  port?: BrainPort
  /** Watcher debounce (tests). Default 250 ms. */
  watchDebounceMs?: number
}

/** What the core proposal route asks the brain feature (Commands.brainProposals, wired by app.ts). */
export interface BrainProposalDecider {
  /** The live proposal with this id, or undefined (then the fixture proposals answer). */
  get(id: string): Proposal | undefined
  decide(id: string, status: 'approved' | 'rejected'): Promise<Proposal>
}

export interface BrainFeature extends DaemonFeature {
  readonly id: 'brain'
  readonly config: BrainConfig
  /** The notes as the rest of the daemon sees them: the live vault's index while it is open, else the sample notes. */
  readonly port: BrainPort
  /** The live proposals while the vault is open (Commands.decideProposal), else undefined. */
  proposalDecider(): BrainProposalDecider | undefined
  /** The open vault, opening it if needed (tests, jobs). Rejects with VaultError('unavailable') while off or without a folder. */
  vault(): Promise<Vault>
}

interface OpenEntry {
  folder: string
  promise: Promise<Vault>
  vault?: Vault
  error?: string
  port?: IndexBrainPort
}

/** Answer a VaultError as JSON with its status; anything else goes to the app's error handler (logged without text). */
async function guarded(c: Context, fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn()
  } catch (err) {
    if (err instanceof VaultError) return c.json({ error: err.code, message: err.message }, err.status as 400)
    throw err
  }
}

/** The query as an object; a key sent twice is refused (no "first one wins" surprises). */
function queryOf(c: Context, keys: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const k of keys) {
    const all = c.req.queries(k)
    if (!all || all.length === 0) continue
    if (all.length > 1) throw new HttpError(400, 'invalid_request', `The query parameter ${k} is given more than once`)
    out[k] = all[0] ?? ''
  }
  return out
}

function parseQuery<T>(c: Context, schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } }, keys: readonly string[]): T {
  const parsed = schema.safeParse(queryOf(c, keys))
  if (!parsed.success) throw new HttpError(400, 'invalid_request', 'The query does not match the expected shape')
  return parsed.data
}

const sameOrInside = (parent: string, child: string): boolean => {
  const fold = (s: string): string => (process.platform === 'win32' || process.platform === 'darwin' ? s.toLowerCase() : s)
  const rel = nodePath.relative(fold(parent), fold(child))
  return rel === '' || (!rel.startsWith('..') && !nodePath.isAbsolute(rel))
}

/** Check a folder the user picked. Returns its resolved path; refusals never echo the path. */
export function validateVaultFolder(raw: string, dataDir: string): string {
  const bad = (why: string): never => {
    throw new HttpError(400, 'invalid_folder', why)
  }
  if (raw.startsWith('\\\\') || raw.startsWith('//')) bad('Network (UNC) folders are not allowed for the vault')
  if (!nodePath.isAbsolute(raw)) bad('The vault folder must be an absolute path')
  const resolved = nodePath.resolve(raw)
  if (nodePath.parse(resolved).root === resolved) bad('A drive or filesystem root cannot be the vault')
  let real: string
  try {
    if (!statSync(resolved).isDirectory()) bad('The vault must be a folder')
    real = realpathSync(resolved)
  } catch (err) {
    if (err instanceof HttpError) throw err
    return bad('That folder does not exist')
  }
  let data = dataDir
  try {
    data = realpathSync(dataDir)
  } catch {
    /* not created yet */
  }
  if (sameOrInside(data, real) || sameOrInside(real, data)) bad("The vault cannot be the app's data folder, inside it, or around it")
  return resolved
}

export function createBrainFeature(deps: FeatureDeps, opts: BrainFeatureOptions = {}): BrainFeature {
  const config: BrainConfig = {
    ...deps.config.brain,
    ...(opts.enabled !== undefined ? { defaultOn: opts.enabled } : {}),
    ...(opts.vaultDir ? { vaultDir: opts.vaultDir } : {}),
  }
  const fixturePort = opts.port ?? new FixtureBrainPort(deps.now)
  const proposals = new ProposalService({ store: deps.store, now: deps.now, newId: deps.newId })

  const stored = (): StoredBrainSettings => deps.store.kvGet<StoredBrainSettings>(KV_BRAIN_SETTINGS) ?? {}
  const enabled = (): boolean => stored().enabled ?? config.defaultOn
  const folder = (): string | undefined => stored().folder ?? config.vaultDir
  const defaultFolder = (): string => nodePath.join(homedir(), 'Mira', 'brain').slice(0, 400)

  let current: OpenEntry | undefined
  let stopped = false

  const warn = (what: string, err: unknown): void => {
    // Codes only: an error message can carry a path on this PC, never note text, but keep the log lean.
    const code = err instanceof VaultError ? err.code : ((err as NodeJS.ErrnoException | undefined)?.code ?? 'error')
    deps.log.warn(`vault: ${what}`, { code: String(code).slice(0, 40) })
  }

  const offStatus = (): VaultStatus => {
    const f = folder()
    const state: VaultStatus['state'] = !f ? 'off' : current?.error ? 'error' : 'starting'
    return {
      enabled: enabled(),
      path: f ? f.slice(0, 400) : null,
      state,
      notes: 0,
      commits: 0,
      lastCommitAt: null,
      index: { notes: 0, updatedAt: null, state: 'empty' },
      ...(state === 'error' && current?.error ? { error: current.error } : !f && enabled() ? { error: 'Pick a vault folder in Settings' } : {}),
    }
  }

  const status = (): VaultStatus => (current?.vault ? { ...current.vault.status(), enabled: enabled() } : offStatus())

  const publish = (paths: readonly string[]): void => {
    try {
      deps.bus.publish({ type: 'brain.update', status: status(), ...(paths.length ? { paths: paths.slice(0, 200) } : {}) })
    } catch (err) {
      warn('publishing the update failed', err)
    }
  }

  const close = async (): Promise<void> => {
    const entry = current
    current = undefined
    if (!entry) return
    const v = entry.vault ?? (await entry.promise.catch(() => undefined))
    await v?.close().catch(() => undefined)
  }

  const open = (): Promise<Vault> => {
    if (stopped) return Promise.reject(new VaultError('unavailable', 'the daemon is stopping'))
    if (!enabled()) return Promise.reject(new VaultError('unavailable', 'the vault is switched off'))
    const f = folder()
    if (!f) return Promise.reject(new VaultError('unavailable', 'pick a vault folder in Settings first'))
    if (current && current.folder === f && !current.error) return current.promise
    if (current) void close()
    const entry: OpenEntry = { folder: f, promise: Promise.resolve(undefined as unknown as Vault) }
    current = entry
    entry.promise = Vault.open({ dir: f, now: deps.now }).then(
      async (v) => {
        if (current !== entry || stopped || !enabled()) {
          await v.close()
          throw new VaultError('unavailable', 'the vault was switched off while it opened')
        }
        entry.vault = v
        entry.port = new IndexBrainPort(v.index, { status, now: deps.now })
        v.watch({
          ...(opts.watchDebounceMs !== undefined ? { debounceMs: opts.watchDebounceMs } : {}),
          onChanged: () => publish([]),
          onError: (err) => warn('watching the folder failed', err),
        })
        publish([])
        return v
      },
      (err) => {
        if (current === entry) entry.error = 'Opening the vault folder failed'
        warn('opening failed', err)
        throw err instanceof VaultError ? new VaultError('unavailable', 'the vault folder could not be opened') : new VaultError('unavailable', 'the vault folder could not be opened')
      },
    )
    entry.promise.catch(() => undefined)
    return entry.promise
  }

  /** The vault only if it is open right now (for the synchronous snapshot); starts opening it otherwise. */
  const openNow = (): Vault | undefined => {
    if (current?.vault && current.folder === folder()) return current.vault
    if (enabled() && folder() && !current?.error) void open().catch(() => undefined)
    return undefined
  }

  const brainSettings = (): BrainSettings => {
    const f = folder()
    return { enabled: enabled(), folder: f ? f.slice(0, 400) : null, defaultFolder: defaultFolder() }
  }

  const tools = createBrainTools({ enabled, vault: open, proposals, now: deps.now, changed: (paths) => publish(paths) })

  /** Snapshot notes: metadata only. Bodies (and excerpts, which quote them) come from GET /api/brain/note on demand. */
  const listNotes = (v: Vault): Note[] =>
    v.index
      .notes()
      .filter((n) => !isProposalPath(n.path))
      .map((n) => {
        const { excerpt: _excerpt, ...rest } = n
        void _excerpt
        return { ...rest, body: '', bodyTruncated: true }
      })

  const feature: BrainFeature = {
    id: 'brain',
    config,
    get port(): BrainPort {
      const v = current?.vault
      return v && current?.port ? current.port : fixturePort
    },
    enabled,
    vault: open,

    proposalDecider() {
      const v = enabled() ? current?.vault : undefined
      if (!v) return undefined
      return {
        get: (id) => proposals.get(v.index, id),
        decide: async (id, decision) => {
          const p = await proposals.decide(v, id, decision)
          publish(p.commit ? [p.targetPath] : [])
          return p
        },
      }
    },

    registerRoutes({ always, whenOn }) {
      // ---------------------------------------------------------------- settings (answers while off)
      always.put(BrainRoutes.brainSettings, async (c) => {
        const patch = await parseBody(c, BrainSettingsPatch)
        const next: StoredBrainSettings = { ...stored() }
        if (patch.folder !== undefined) next.folder = validateVaultFolder(patch.folder, deps.config.dataDir)
        if (patch.enabled !== undefined) next.enabled = patch.enabled
        const before = { on: enabled(), folder: folder() }
        deps.store.kvSet(KV_BRAIN_SETTINGS, next, deps.now().toISOString())
        if (!enabled() || folder() !== before.folder) await close()
        if (enabled() && folder()) void open().catch(() => undefined)
        deps.publishSettings()
        if (before.on !== enabled()) deps.announceReset()
        return c.json(brainSettings())
      })

      // ---------------------------------------------------------------- notes
      whenOn.get(BrainRoutes.brainNote, (c) =>
        guarded(c, async () => {
          const { path } = parseQuery(c, BrainNoteQuery, ['path'])
          const v = await open()
          const r = await v.read(path, 'user')
          if (!r) throw new HttpError(404, 'not_found', 'No note at that path')
          const detail: NoteDetail = { note: r.note, hash: r.hash, backlinks: v.index.backlinks(r.note.path), history: await v.log({ path: r.note.path, limit: 10 }) }
          return c.json(detail)
        }),
      )
      whenOn.put(BrainRoutes.brainNote, (c) =>
        guarded(c, async () => {
          const req = await parseBody(c, BrainNoteSaveRequest)
          // _system/ is the app's own folder (templates, proposals): the editor never writes there, whatever the policy allows.
          const kind = areaOf(req.path).kind
          if (kind === 'proposals' || kind === 'system') throw new HttpError(403, 'denied', "_system/ is the app's own folder; proposals are decided in the proposals queue")
          const v = await open()
          const res = await v.save(req.path, req.body, req.baseHash, { actor: 'user', tool: 'save' })
          publish([res.path])
          return c.json({ ok: true, hash: res.hash, ...(res.sha ? { commit: res.sha } : {}) })
        }),
      )

      whenOn.get(BrainRoutes.brainSearch, (c) =>
        guarded(c, async () => {
          const query = parseQuery(c, BrainSearchQuery, ['q', 'limit', 'layer'])
          const v = await open()
          const hits = searchIndex(v.index, query.q, { audience: 'user', limit: Math.min(50, query.limit + 5), now: deps.now(), ...(query.layer ? { layers: [query.layer] } : {}) })
            .filter((h) => !isProposalPath(h.path))
            .slice(0, query.limit)
          return c.json({ hits })
        }),
      )

      // ---------------------------------------------------------------- history
      whenOn.get(BrainRoutes.brainHistory, (c) =>
        guarded(c, async () => {
          const query = parseQuery(c, BrainHistoryQuery, ['path', 'limit'])
          const v = await open()
          return c.json({ commits: await v.log({ ...(query.path ? { path: query.path } : {}), limit: query.limit }) })
        }),
      )
      whenOn.get(BrainRoutes.brainDiff, (c) =>
        guarded(c, async () => {
          const query = parseQuery(c, BrainDiffQuery, ['sha', 'path'])
          const v = await open()
          const diff = await v.diff(query.sha, query.path)
          return c.json({ sha: query.sha, diff, ...(diff.length >= 5000 ? { truncated: true } : {}) })
        }),
      )
      whenOn.post(BrainRoutes.brainRevert, (c) =>
        guarded(c, async () => {
          const { sha } = await parseBody(c, BrainRevertRequest)
          const v = await open()
          const res = await v.revert(sha)
          if (!res.sha) throw new HttpError(409, 'nothing_to_revert', 'That commit changes nothing that can be undone')
          publish(res.paths)
          return c.json({ ok: true, commit: res.sha })
        }),
      )

      // ---------------------------------------------------------------- capture, reindex, quarantine
      whenOn.post(BrainRoutes.brainCapture, (c) =>
        guarded(c, async () => {
          const req = await parseBody(c, BrainCaptureRequest)
          const v = await open()
          const res = await writeCapture(v, { text: req.text, source: req.source, ...(req.ref !== undefined ? { ref: req.ref } : {}), actor: 'user', now: deps.now(), tool: 'capture' })
          publish([res.path])
          return c.json({ ok: true, path: res.path })
        }),
      )
      whenOn.post(BrainRoutes.brainReindex, (c) =>
        guarded(c, async () => {
          const v = await open()
          // Outside edits first (indexed and committed as 'external'), then a clean rebuild of the index.
          const scan = await v.rescan()
          const notes = await v.reindex()
          publish([...scan.updated, ...scan.removed])
          return c.json({ ok: true, notes })
        }),
      )
      whenOn.post(BrainRoutes.brainQuarantine, (c) =>
        guarded(c, async () => {
          const req = await parseBody(c, BrainQuarantineRequest)
          if (areaOf(req.path).kind !== 'quarantine') throw new HttpError(400, 'invalid_request', 'That note is not in the quarantine')
          const v = await open()
          if (req.action === 'discard') {
            const res = await v.remove(req.path, { actor: 'user', tool: 'discard quarantined' })
            publish([req.path])
            return c.json({ ok: true, ...(res.sha ? { commit: res.sha } : {}) })
          }
          if (!req.targetPath) throw new HttpError(400, 'invalid_request', 'Filing needs a targetPath')
          const target = areaOf(req.targetPath)
          if (target.kind !== 'layer') throw new HttpError(403, 'denied', 'A quarantined note can be filed into a layer folder only')
          const r = await v.read(req.path, 'user')
          if (!r) throw new HttpError(404, 'not_found', 'No note at that path')
          const filed = await v.create(req.targetPath, r.text, { actor: 'user', tool: 'file quarantined' })
          await v.remove(req.path, { actor: 'user', tool: 'file quarantined' })
          publish([req.path, filed.path])
          return c.json({ ok: true, path: filed.path, ...(filed.sha ? { commit: filed.sha } : {}) })
        }),
      )
    },

    tools: () => tools,

    situation() {
      const v = openNow()
      if (!v) return undefined
      const pending = proposals.list(v.index).filter((p) => p.status === 'pending').length
      return `Your vault is live (${v.index.size} notes${pending ? `, ${pending} proposals waiting for review` : ''}); the brain_* tools read and write it.`
    },

    snapshotFragment(): SnapshotFragment {
      const v = openNow()
      if (!v) return { brain: status(), notes: [], proposals: [] }
      return { brain: status(), notes: listNotes(v), proposals: proposals.list(v.index) }
    },

    settingsFragment(): SettingsFragment {
      const v = current?.vault
      const s = v?.status()
      return { brain: brainSettings(), ...(s && s.lastCommitAt && s.path ? { vault: { path: s.path, commits: s.commits, lastCommitAt: s.lastCommitAt } } : {}) }
    },

    isLive: (section) => section === 'brain' && Boolean(current?.vault) && enabled(),

    start: async () => {
      if (enabled() && folder()) await open().catch(() => undefined)
    },

    stop: async () => {
      stopped = true
      await close()
    },
  }
  return feature
}
