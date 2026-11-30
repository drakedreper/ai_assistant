import type { Context, Hono } from 'hono'
import { AccountClientRequest, CommsSettingsPatch, DaemonRoutes, DraftRequest, type AuditEntry, type DraftResponse } from '@ai-assistant/shared'
import { HttpError } from '../context'
import type { Logger } from '../log'
import { parseBody } from '../routes'
import type { SecretStore } from '../secrets/store'
import type { Security } from '../security'
import type { Store } from '../store'
import { ProviderError, type HttpFetch } from './http'
import { OAuthManager, type Provider } from './oauth'
import { CommsService } from './service'

export interface AccountsFeatureDeps {
  store: Store
  log: Logger
  now: () => Date
  newId: (prefix: string) => string
  security: Security
  secrets: SecretStore
  announceReset: () => void
  publishSettings: () => void
  /**
   * End the Secretary's Claude conversation WITHOUT the recent-chat seed (app.ts: lane.startFresh(), as Forget does; her
   * recent replies may quote gists), called when mail text Claude may have read must leave it
   * (CommsService.onReadsRevoked). Undefined: nothing to end.
   */
  renewConversation?: () => void
  /** Outbound requests (Google, Microsoft). Defaults to the global fetch; tests inject a fake (never the network). */
  fetch?: HttpFetch
  mailIntervalMs?: number
  calendarIntervalMs?: number
}

export interface AccountsFeature {
  readonly oauth: OAuthManager
  readonly service: CommsService
  registerRoutes(app: Hono): void
  start(): void
  stop(): Promise<void>
}

const isProvider = (p: string): p is Provider => p === 'google' || p === 'microsoft'

/** The error codes OAuth 2.0 (RFC 6749 4.1.2.1) and OpenID Connect define for the authorization redirect. */
const OAUTH_ERRORS = new Set(['access_denied', 'invalid_request', 'unauthorized_client', 'unsupported_response_type', 'invalid_scope', 'server_error', 'temporarily_unavailable', 'interaction_required', 'login_required', 'consent_required', 'account_selection_required'])

/** A tiny page for the browser tab the sign-in happened in. No script (the CSP allows none inline); text is escaped. */
function donePage(ok: boolean, provider: Provider, detail: string): string {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
  const name = provider === 'google' ? 'Google' : 'Microsoft'
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${ok ? `Signed in to ${name}` : 'Sign-in did not finish'}</title>
<style>body{font:15px/1.5 "Segoe UI",system-ui,sans-serif;background:#f4f5f9;color:#141a2e;display:grid;place-items:center;height:100vh;margin:0}main{background:#fff;border:1px solid rgb(15 23 42/.09);border-radius:16px;padding:28px 32px;max-width:420px;box-shadow:0 12px 30px -16px rgb(15 23 42/.22)}h1{font-size:18px;margin:0 0 8px}p{margin:0;color:#4a5470}</style></head>
<body><main><h1>${ok ? `Signed in to ${name}` : 'Sign-in did not finish'}</h1><p>${esc(detail)}</p></main></body></html>`
}

/**
 * Google and Microsoft accounts: the app registration, signing in and out, sync, the Communication tab's settings, one
 * thread's messages, and saving a reply as a draft. Every /api route needs the session cookie (the global guard). The
 * OAuth callback (/oauth/...) is open: it is a redirect from Google or Microsoft, so the SameSite=Strict cookie is not
 * sent; the one-time state and the PKCE verifier (src/accounts/oauth.ts) are what make it safe.
 */
export function createAccountsFeature(d: AccountsFeatureDeps): AccountsFeature {
  const fetchFn: HttpFetch = d.fetch ?? ((url, init) => fetch(url, init))
  const oauth = new OAuthManager({ store: d.store, secrets: d.secrets, fetch: fetchFn, now: () => d.now().getTime(), port: () => d.security.getPort() })
  const service = new CommsService({
    store: d.store,
    log: d.log,
    now: d.now,
    oauth,
    fetch: fetchFn,
    onChange: d.announceReset,
    ...(d.mailIntervalMs !== undefined ? { mailIntervalMs: d.mailIntervalMs } : {}),
    ...(d.calendarIntervalMs !== undefined ? { calendarIntervalMs: d.calendarIntervalMs } : {}),
  })
  if (d.renewConversation) service.onReadsRevoked(d.renewConversation)

  const audit = (action: string, target: string, detail?: string, outcome: AuditEntry['outcome'] = 'auto'): void => {
    const entry: AuditEntry = { id: d.newId('au'), at: d.now().toISOString(), actor: 'you', action: action.slice(0, 160), target, outcome, ...(detail ? { detail: detail.slice(0, 200) } : {}) }
    try {
      d.store.insertAudit(entry)
    } catch {
      /* never let an audit failure change the outcome */
    }
  }

  const provider = (c: Context): Provider => {
    const p = c.req.param('provider') ?? ''
    if (!isProvider(p)) throw new HttpError(404, 'not_found', 'Unknown account type.')
    return p
  }

  const asHttp = (err: unknown, fallback: string): never => {
    if (err instanceof HttpError) throw err
    if (err instanceof ProviderError) {
      const status = err.status === 400 || err.status === 404 || err.status === 409 ? err.status : 502
      throw new HttpError(status, err.code ?? 'provider_error', err.message)
    }
    throw new HttpError(502, 'provider_error', fallback)
  }

  return {
    oauth,
    service,

    registerRoutes(app) {
      app.on(['PUT', 'POST'], '/api/accounts/:provider/client', async (c) => {
        const p = provider(c)
        const { clientId, clientSecret } = await parseBody(c, AccountClientRequest)
        if (p === 'google' && !clientSecret && !d.secrets.get('google-client-secret')) throw new HttpError(400, 'secret_required', 'A Google "Desktop app" client also has a client secret: paste it too.')
        try {
          const before = oauth.clientId(p)
          oauth.setClient(p, clientId.trim(), clientSecret?.trim())
          if (before && before !== clientId.trim()) service.drop(p)
        } catch (err) {
          asHttp(err, 'The app registration could not be saved.')
        }
        audit(`Saved the ${p === 'google' ? 'Google' : 'Microsoft'} app registration`, 'Accounts', p === 'google' && clientSecret ? 'The client secret is in the credential store' : undefined)
        d.publishSettings()
        return c.json({ ok: true })
      })

      app.post('/api/accounts/:provider/connect', (c) => {
        const p = provider(c)
        // Back to where the owner started (the daemon's own page or the dev server), never anywhere else.
        const origin = c.req.header('origin') ?? ''
        const returnTo = d.security.allowedOrigins().some((o) => o.toLowerCase() === origin.toLowerCase()) ? origin : `http://127.0.0.1:${d.security.getPort()}`
        try {
          return c.json({ authUrl: oauth.start(p, returnTo) })
        } catch (err) {
          return asHttp(err, 'Signing in could not start.')
        }
      })

      app.delete('/api/accounts/:provider', async (c) => {
        const p = provider(c)
        await oauth.disconnect(p)
        service.drop(p)
        audit(`Signed out of ${p === 'google' ? 'Google' : 'Microsoft'}`, 'Accounts', 'Tokens forgotten; synced mail and calendar removed from this PC')
        d.announceReset()
        return c.body(null, 204)
      })

      // Open route (see the class comment): GET only, checked by the one-time state.
      app.get('/oauth/:provider/callback', async (c) => {
        const p = provider(c)
        c.header('Cache-Control', 'no-store')
        c.header('Referrer-Policy', 'no-referrer')
        // The done page's own inline style may apply; no script, no other source, no form, never framed.
        c.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
        const code = c.req.query('code') ?? ''
        const state = c.req.query('state') ?? ''
        const error = c.req.query('error')
        const name = p === 'google' ? 'Google' : 'Microsoft'
        // Any web page can navigate here: only a sign-in this app started (its one-time state) is audited, and the
        // provider's error is recorded only as one of the codes OAuth defines, never as text from the address.
        if (error || !code) {
          if (oauth.abandon(p, state)) {
            const known = error && OAUTH_ERRORS.has(error) ? error : undefined
            audit(`Signing in to ${name} did not finish`, 'Accounts', known ? `The provider said: ${known}` : error ? 'The provider returned an error' : 'No code in the redirect', 'denied')
          }
          return c.html(donePage(false, p, error === 'access_denied' ? 'You declined the permissions. Nothing was connected.' : 'The sign-in was not completed. Start again from Settings, Integrations.'), 400)
        }
        try {
          await oauth.finish(p, code, state)
        } catch (err) {
          const msg = err instanceof ProviderError ? err.message : 'The sign-in could not be completed.'
          if (!(err instanceof ProviderError && err.code === 'bad_state')) audit(`Signing in to ${name} failed`, 'Accounts', msg, 'denied')
          return c.html(donePage(false, p, msg), 400)
        }
        // Perhaps another account than before: nothing of the previous one may stay (its address, threads, links).
        service.drop(p)
        audit(`Signed in to ${name}`, 'Accounts', 'Read access to mail and calendar, and drafts; the app never sends')
        void service.refresh(true)
        d.publishSettings()
        return c.html(donePage(true, p, 'You can close this tab and go back to the app. Mail and calendar will appear in a moment.'))
      })

      app.post(DaemonRoutes.commsRefresh, async (c) => {
        if (service.connectedProviders().length === 0) throw new HttpError(409, 'not_connected', 'No account is signed in yet.')
        await service.refresh(true)
        return c.json({ ok: true })
      })

      app.post(DaemonRoutes.commsVisited, (c) => {
        service.markVisited()
        return c.json({ ok: true })
      })

      app.on(['PUT', 'POST'], DaemonRoutes.commsSettings, async (c) => {
        const patch = await parseBody(c, CommsSettingsPatch)
        let changes: string[] = []
        try {
          changes = service.updateSettings(patch)
        } catch (err) {
          asHttp(err, 'The settings could not be saved.')
        }
        for (const ch of changes) audit(ch, 'Communication')
        d.announceReset()
        return c.json({ ok: true })
      })

      app.get('/api/comms/threads/:id', async (c) => {
        try {
          return c.json(await service.thread(c.req.param('id')))
        } catch (err) {
          return asHttp(err, 'The thread could not be loaded.')
        }
      })

      app.post('/api/comms/threads/:id/draft', async (c) => {
        const { body } = await parseBody(c, DraftRequest)
        const id = c.req.param('id')
        let r: Awaited<ReturnType<CommsService['draft']>>
        try {
          r = await service.draft(id, body)
        } catch (err) {
          return asHttp(err, 'The draft could not be saved.')
        }
        // The audit says a draft was saved and where, never its text.
        audit(`Saved a reply draft in ${r.provider === 'google' ? 'Gmail' : 'Outlook'}`, 'Communication', `${body.length} characters; not sent`)
        const out: DraftResponse = { ok: true, ...(r.webLink ? { webLink: r.webLink } : {}), ...(r.to ? { to: r.to } : {}) }
        return c.json(out)
      })
    },

    start: () => service.start(),
    stop: () => service.stop(),
  }
}
