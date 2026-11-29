/**
 * Discover the claude.ai connectors on the user's account, through the user's own Claude login, without sending a prompt
 * (no tokens are used): open a streaming query whose input never yields, ask the CLI for its MCP server status, close it.
 *
 * Only connectors (source "claudeai", type claudeai-proxy) are reported; the user's own MCP settings are not loaded at all
 * (settingSources: []). Verified against the owner's account on 2026-11-29: IBKR, Gmail, Google Calendar, Drive,
 * Secondbrain and others appear here with their URL, id and tool names.
 */
import type { Options, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { buildSdkEnv } from './sdk-backend'
import { errorText, oneLine, redactSecrets, truncate } from './util'

export interface DiscoveredConnector {
  /** The display name claude.ai gives it ("claude.ai Interactive Brokers (IBKR)"). Untrusted text: show it escaped. */
  name: string
  status: 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled'
  url?: string
  id?: string
  /** Tool names the connector offers (when connected). */
  tools: string[]
}

export type ProbeQueryFn = (params: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => Query

export interface ProbeOptions {
  /** The user's own claude binary (local-login). Undefined: the SDK-bundled one. */
  claudeExecutable?: string
  cwd: string
  baseEnv?: Record<string, string | undefined>
  /** Tests inject a fake. */
  queryFn?: ProbeQueryFn
  /** Give up after this long. Default 60 s. */
  timeoutMs?: number
  /** Wait between status polls while connectors are still pending. Default 2 s. */
  pollMs?: number
}

export class ConnectorProbeError extends Error {
  override name = 'ConnectorProbeError'
}

export async function probeClaudeConnectors(opts: ProbeOptions): Promise<DiscoveredConnector[]> {
  const timeoutMs = opts.timeoutMs ?? 60_000
  const pollMs = opts.pollMs ?? 2000
  const env = buildSdkEnv({ authMode: 'local-login', baseEnv: opts.baseEnv ?? process.env })
  env.ENABLE_CLAUDEAI_MCP_SERVERS = 'true' // only here: listing them is the point
  const queryFn: ProbeQueryFn = opts.queryFn ?? ((await import('@anthropic-ai/claude-agent-sdk')).query as ProbeQueryFn)

  let release: () => void = () => undefined
  const held = new Promise<void>((r) => (release = r))
  async function* never(): AsyncGenerator<SDKUserMessage> {
    await held // never yields: no message is ever sent to the model
  }
  const abort = new AbortController()
  const q = queryFn({
    prompt: never(),
    options: {
      cwd: opts.cwd,
      env,
      tools: [],
      settingSources: [],
      permissionMode: 'default',
      abortController: abort,
      canUseTool: async () => ({ behavior: 'deny', message: 'Discovery only.' }),
      ...(opts.claudeExecutable ? { pathToClaudeCodeExecutable: opts.claudeExecutable } : {}),
    },
  })

  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ConnectorProbeError(`Claude did not answer within ${Math.round(timeoutMs / 1000)} s.`)), timeoutMs)
    timer.unref?.()
  })
  try {
    return await Promise.race([collect(q, pollMs), timeout])
  } catch (err) {
    if (err instanceof ConnectorProbeError) throw err
    throw new ConnectorProbeError(truncate(redactSecrets(oneLine(errorText(err))), 200))
  } finally {
    if (timer) clearTimeout(timer)
    try {
      q.close()
    } catch {
      /* already closed */
    }
    abort.abort()
    release()
  }
}

async function collect(q: Query, pollMs: number): Promise<DiscoveredConnector[]> {
  await q.initializationResult()
  let status: Awaited<ReturnType<Query['mcpServerStatus']>> = []
  // Connectors are fetched after start-up: poll until the list is non-empty and nothing is pending (or 15 tries).
  for (let i = 0; i < 15; i++) {
    status = await q.mcpServerStatus()
    if (status.length > 0 && status.every((s) => s.status !== 'pending')) break
    await new Promise((r) => setTimeout(r, pollMs))
  }
  const out: DiscoveredConnector[] = []
  for (const s of status) {
    const source = (s as { source?: string }).source ?? s.scope
    if (source !== 'claudeai') continue
    const cfg = (s.config ?? {}) as { type?: string; url?: string; id?: string }
    if (cfg.type !== undefined && cfg.type !== 'claudeai-proxy') continue
    out.push({
      name: truncate(oneLine(String(s.name)), 120),
      status: s.status,
      ...(typeof cfg.url === 'string' ? { url: cfg.url } : {}),
      ...(typeof cfg.id === 'string' ? { id: cfg.id } : {}),
      tools: (s.tools ?? []).map((t) => String(t.name)).filter((n) => /^[A-Za-z0-9_.-]{1,64}$/.test(n)),
    })
  }
  return out
}
