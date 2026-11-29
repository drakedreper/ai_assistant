import type { Hono } from 'hono'
import { DaemonRoutes, OnOffRequest, isValidConnectorKey, type AuditEntry, type ConnectorStatus, type ConnectorsSnapshot, type ExternalMcpServer, type ExternalToolPolicy } from '@ai-assistant/shared'
import type { DiscoveredConnector } from '@ai-assistant/agent-core'
import { HttpError } from '../context'
import type { Logger } from '../log'
import { parseBody } from '../routes'
import type { Store } from '../store'
import { KNOWN_CONNECTORS, knownConnectorFor, type KnownConnector } from './policies'

/**
 * claude.ai connectors she may use in chat (IBKR first). Nothing is on by default.
 *
 *  1. Discover: the daemon asks the user's own claude program which connectors the account has (no prompt is sent).
 *  2. Switch on: only connectors the app has a tool policy for (policies.ts). The lane then gets the connector with its
 *     allowlist: reads run freely, changes need a card, locked tools are hidden and denied, and tools the policy does not
 *     know (a connector update) are treated as locked.
 *
 * The URL and id of a connector come from discovery, never from the user, and are stored in kv (they are not secrets: the
 * connector authenticates through the user's claude.ai login).
 */

export const KV_CONNECTORS = 'connectors.state'

interface StoredState {
  discoveredAt?: string
  error?: string
  found: DiscoveredConnector[]
  enabled: string[]
}

export interface ConnectorsDeps {
  store: Store
  log: Logger
  now: () => Date
  newId: (prefix: string) => string
  /** Lists the account's connectors (agent-core probeClaudeConnectors bound to the user's claude program). */
  probe: () => Promise<DiscoveredConnector[]>
  /** Is the subscription login in use? Discovery and connectors only work with it. */
  subscription: () => boolean
  /** The lane ends its conversation after the turn in flight, so the next message sees the new set of connectors. */
  renewConversation: () => void
  /** Push Settings to the dashboards. */
  publishSettings: () => void
}

export interface ConnectorsFeature {
  /** For the lane (read when a session opens) and the broker (read on every permission request). */
  externalServers(): ExternalMcpServer[]
  snapshot(): ConnectorsSnapshot
  registerRoutes(app: Hono): void
}

const SAFE_TOOL = /^[a-z0-9_]{1,64}$/

export function createConnectorsFeature(deps: ConnectorsDeps): ConnectorsFeature {
  const read = (): StoredState => {
    const s = deps.store.kvGet<Partial<StoredState>>(KV_CONNECTORS) ?? {}
    return { found: Array.isArray(s.found) ? s.found : [], enabled: Array.isArray(s.enabled) ? s.enabled.filter((k) => typeof k === 'string') : [], ...(s.discoveredAt ? { discoveredAt: s.discoveredAt } : {}), ...(s.error ? { error: s.error } : {}) }
  }
  const write = (s: StoredState): void => deps.store.kvSet(KV_CONNECTORS, s, deps.now().toISOString())

  const audit = (action: string, detail?: string): void => {
    const entry: AuditEntry = { id: deps.newId('au'), at: deps.now().toISOString(), actor: 'you', action: action.slice(0, 160), target: 'Connectors', outcome: 'auto', ...(detail ? { detail: detail.slice(0, 200) } : {}) }
    deps.store.insertAudit(entry)
  }

  const foundFor = (k: KnownConnector, s: StoredState): DiscoveredConnector | undefined => s.found.find((f) => knownConnectorFor(f.url)?.key === k.key)

  /** The policy plus every discovered tool the policy does not know, as locked (hidden and denied). */
  const policyWithUnknown = (k: KnownConnector, f: DiscoveredConnector | undefined): { tools: ExternalToolPolicy[]; unknown: number } => {
    const known = new Set(k.tools.map((t) => t.name))
    const extra = (f?.tools ?? []).filter((t) => SAFE_TOOL.test(t) && !known.has(t))
    return {
      tools: [...k.tools, ...extra.map((name): ExternalToolPolicy => ({ name, tier: 'T4', readOnly: false, locked: true, description: 'A tool this app has no policy for.', label: [`trying ${name}`, `tried ${name}`], area: 'money', sensitive: true }))],
      unknown: extra.length,
    }
  }

  const feature: ConnectorsFeature = {
    externalServers() {
      if (!deps.subscription()) return []
      const s = read()
      const out: ExternalMcpServer[] = []
      for (const key of s.enabled) {
        const k = KNOWN_CONNECTORS.find((c) => c.key === key)
        if (!k || !isValidConnectorKey(k.key)) continue
        const f = foundFor(k, s)
        // Only a connector that was found connected, with the id claude.ai gave it, is ever passed on.
        if (!f || f.status !== 'connected' || !f.url || !f.id || !/^mcpsrv_[A-Za-z0-9]{8,64}$/.test(f.id)) continue
        out.push({ key: k.key, displayName: k.displayName, config: { type: 'claudeai-proxy', url: f.url, id: f.id }, tools: policyWithUnknown(k, f).tools })
      }
      return out
    },

    snapshot() {
      const s = read()
      const items: ConnectorStatus[] = KNOWN_CONNECTORS.map((k) => {
        const f = foundFor(k, s)
        const enabled = s.enabled.includes(k.key)
        const { tools, unknown } = policyWithUnknown(k, f)
        const counts = {
          read: tools.filter((t) => !t.locked && (t.tier === 'T0' || t.tier === 'T1')).length,
          approval: tools.filter((t) => !t.locked && t.tier !== 'T0' && t.tier !== 'T1').length,
          locked: tools.filter((t) => t.locked).length - unknown,
          unknown,
        }
        const state: ConnectorStatus['state'] = !f ? 'not_found' : f.status === 'needs-auth' ? 'needs_auth' : f.status !== 'connected' ? 'failed' : enabled ? 'enabled' : 'available'
        const note = !deps.subscription()
          ? 'Connectors work only with the subscription login.'
          : !f
            ? s.discoveredAt
              ? 'Not on your claude.ai account. Add it at claude.ai, Settings, Connectors, then look again.'
              : 'Look for your connectors first.'
            : f.status === 'needs-auth'
              ? 'Sign in to it at claude.ai, Settings, Connectors.'
              : f.status !== 'connected'
                ? `The connector reported "${f.status}".`
                : unknown > 0
                  ? `${unknown} tool${unknown === 1 ? '' : 's'} this app does not know yet: hidden and denied.`
                  : undefined
        return { key: k.key, displayName: k.displayName, state, enabled: enabled && state === 'enabled', tools: counts, ...(note ? { note } : {}) }
      })
      const others = s.found.filter((f) => !knownConnectorFor(f.url)).map((f) => f.name.replace(/^claude\.ai\s+/i, '').slice(0, 60))
      return { canDiscover: deps.subscription(), ...(s.discoveredAt ? { discoveredAt: s.discoveredAt } : {}), ...(s.error ? { error: s.error } : {}), items, ...(others.length ? { others } : {}) }
    },

    registerRoutes(app) {
      let discovering: Promise<void> | undefined

      app.get(DaemonRoutes.connectors, (c) => c.json(feature.snapshot()))

      app.post(DaemonRoutes.connectorsDiscover, async (c) => {
        if (!deps.subscription()) throw new HttpError(409, 'needs_subscription', 'Connectors are found through your Claude subscription login. Switch the Claude connection to it first.')
        discovering ??= (async () => {
          const before = read()
          try {
            const found = await deps.probe()
            write({ found, enabled: before.enabled, discoveredAt: deps.now().toISOString() })
            audit('Looked for claude.ai connectors', `${found.length} found`)
          } catch (err) {
            const message = err instanceof Error ? err.message.slice(0, 200) : 'unknown error'
            write({ ...before, error: message })
            deps.log.warn('connector discovery failed', { error: message })
            throw new HttpError(502, 'discovery_failed', `Could not list your connectors: ${message}`)
          }
        })().finally(() => {
          discovering = undefined
        })
        await discovering
        deps.publishSettings()
        return c.json(feature.snapshot())
      })

      app.on(['PUT', 'POST'], '/api/connectors/:key', async (c) => {
        const key = c.req.param('key')
        const { on } = await parseBody(c, OnOffRequest)
        const k = KNOWN_CONNECTORS.find((x) => x.key === key)
        if (!k) throw new HttpError(404, 'not_found', 'This app has no tool policy for that connector, so it cannot be switched on.')
        const s = read()
        if (on) {
          if (!deps.subscription()) throw new HttpError(409, 'needs_subscription', 'Connectors work only with the subscription login.')
          const f = foundFor(k, s)
          if (!f) throw new HttpError(409, 'not_found_on_account', `${k.displayName} was not found on your claude.ai account. Look for your connectors again.`)
          if (f.status !== 'connected') throw new HttpError(409, 'not_connected', `${k.displayName} is "${f.status}" on claude.ai. Sign in to it there first.`)
        }
        const enabled = on ? [...new Set([...s.enabled, k.key])] : s.enabled.filter((x) => x !== k.key)
        const changed = enabled.length !== s.enabled.length
        write({ ...s, enabled })
        if (changed) {
          audit(on ? `Switched on the ${k.displayName} connector for chat` : `Switched off the ${k.displayName} connector`, on ? 'Reads run freely; alerts and watchlists need your approval; orders are locked.' : undefined)
          deps.renewConversation()
        }
        deps.publishSettings()
        return c.json(feature.snapshot())
      })
    },
  }
  return feature
}
