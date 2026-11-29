import { createHash, randomBytes } from 'node:crypto'
import type { SecretName, SecretStore } from '../secrets/store'
import type { Store } from '../store'
import { ProviderError, requestJson, type HttpFetch } from './http'

/**
 * Signing in to Google and Microsoft from a desktop app: OAuth 2.0 authorization code flow with PKCE (S256) and a loopback
 * redirect to the daemon itself. The owner registers the app once (Google Cloud: an OAuth client of type "Desktop app";
 * Azure: an app registration for personal Microsoft accounts with a "Mobile and desktop" redirect) and pastes the client
 * id here; docs/ACCOUNTS-SETUP.md walks through both.
 *
 *  - The callback arrives as a top-level navigation from Google or Microsoft, so the SameSite=Strict session cookie is not
 *    sent with it. What makes it safe is the one-time `state`: 256 random bits created when the signed-in owner pressed
 *    "Sign in", kept in memory for 10 minutes, single use and bound to the provider, plus the PKCE verifier that never
 *    leaves the daemon (a stolen authorization code is useless without it).
 *  - The refresh token goes to the OS credential store (never a file, the database or a log); access tokens stay in
 *    memory. Google's client secret (a "Desktop app" client has one; Google says it is not confidential) goes to the
 *    credential store too.
 *  - Read-only scopes, plus drafts: Gmail compose is the narrowest scope that can create a draft. The app never sends.
 */

export type Provider = 'google' | 'microsoft'

interface ProviderConfig {
  authUrl: string
  tokenUrl: string
  revokeUrl?: string
  scopes: string[]
  /** The loopback redirect for a daemon on `port` (register it exactly; Microsoft ignores the port for localhost). */
  redirectUri(port: number): string
  extraAuth: Record<string, string>
  needsSecret: boolean
  refreshSecret: SecretName
}

export const PROVIDERS: Record<Provider, ProviderConfig> = {
  google: {
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    revokeUrl: 'https://oauth2.googleapis.com/revoke',
    scopes: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.compose', 'https://www.googleapis.com/auth/calendar.readonly'],
    redirectUri: (port) => `http://127.0.0.1:${port}/oauth/google/callback`,
    // No include_granted_scopes: the grant must hold exactly these scopes, not whatever else this client was once given.
    extraAuth: { access_type: 'offline', prompt: 'consent' },
    needsSecret: true,
    refreshSecret: 'google-refresh-token',
  },
  microsoft: {
    authUrl: 'https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/consumers/oauth2/v2.0/token',
    scopes: ['offline_access', 'User.Read', 'Mail.ReadWrite', 'Calendars.Read'],
    redirectUri: (port) => `http://localhost:${port}/oauth/microsoft/callback`,
    extraAuth: { response_mode: 'query', prompt: 'select_account' },
    needsSecret: false,
    refreshSecret: 'microsoft-refresh-token',
  },
}

export const KV_CLIENTS = 'accounts.clients'
/** The scopes each provider granted at the last sign-in (not secret: names like gmail.readonly). */
export const KV_GRANTS = 'accounts.grants'
export const GOOGLE_SCOPE = {
  mail: 'https://www.googleapis.com/auth/gmail.readonly',
  drafts: 'https://www.googleapis.com/auth/gmail.compose',
  calendar: 'https://www.googleapis.com/auth/calendar.readonly',
} as const
const PENDING_TTL_MS = 10 * 60_000
const MAX_PENDING = 6

export class NeedsSignIn extends Error {
  override name = 'NeedsSignIn'
  /** True when the provider refused the refresh token and this refresh forgot it (not the owner signing out). */
  constructor(
    message: string,
    readonly revoked = false,
  ) {
    super(message)
  }
}

const b64url = (b: Buffer): string => b.toString('base64url')

export interface OAuthDeps {
  store: Store
  secrets: SecretStore
  fetch: HttpFetch
  now: () => number
  port: () => number
}

interface Pending {
  provider: Provider
  verifier: string
  created: number
  /** Where to send the browser back (the origin the owner started from). */
  returnTo: string
}

export class OAuthManager {
  private readonly pending = new Map<string, Pending>()
  private readonly access = new Map<Provider, { token: string; expiresAt: number }>()
  private readonly refreshing = new Map<Provider, Promise<string>>()
  /**
   * Bumped by every sign-out, revoked sign-in and client change. Work that awaited the network (a token refresh, a code
   * redemption, a sync) compares it before keeping anything, so a sign-out can never be undone by a reply that lands
   * later (Microsoft returns a new refresh token with every refresh).
   */
  private readonly gens = new Map<Provider, number>()
  /** Secret values this run has seen (tokens, the client secret), for the log masker. Newest last, bounded. */
  private readonly seen: string[] = []

  constructor(private readonly d: OAuthDeps) {}

  generation(p: Provider): number {
    return this.gens.get(p) ?? 0
  }

  /** Every token and client secret this run has handled, so log lines can mask them (`Security`'s literal list). */
  secretLiterals(): string[] {
    return this.seen.slice()
  }

  private remember(value: string | undefined): string | undefined {
    if (value && value.length >= 8 && !this.seen.includes(value)) {
      this.seen.push(value)
      if (this.seen.length > 32) this.seen.shift()
    }
    return value
  }

  private secret(name: SecretName): string | undefined {
    return this.remember(this.d.secrets.get(name))
  }

  clientId(p: Provider): string | undefined {
    const v = this.d.store.kvGet<Partial<Record<Provider, string>>>(KV_CLIENTS)?.[p]
    return typeof v === 'string' && v.length > 0 ? v : undefined
  }

  clientReady(p: Provider): boolean {
    return Boolean(this.clientId(p)) && (!PROVIDERS[p].needsSecret || Boolean(this.d.secrets.get('google-client-secret')))
  }

  /** Save the app registration. A new client invalidates the old sign-in (its refresh token belongs to the old client). */
  setClient(p: Provider, clientId: string, clientSecret?: string): void {
    if (!/^[A-Za-z0-9._-]{8,200}$/.test(clientId)) throw new ProviderError('That client id has characters a client id never has.', 400)
    const all = this.d.store.kvGet<Partial<Record<Provider, string>>>(KV_CLIENTS) ?? {}
    const changed = all[p] !== clientId
    this.d.store.kvSet(KV_CLIENTS, { ...all, [p]: clientId }, new Date(this.d.now()).toISOString())
    if (p === 'google' && clientSecret) this.d.secrets.set('google-client-secret', this.remember(clientSecret)!)
    if (changed) this.forget(p)
  }

  redirectUri(p: Provider): string {
    return PROVIDERS[p].redirectUri(this.d.port())
  }

  connected(p: Provider): boolean {
    return Boolean(this.d.secrets.get(PROVIDERS[p].refreshSecret))
  }

  /** The address to open in the browser to sign in. */
  start(p: Provider, returnTo: string): string {
    const clientId = this.clientId(p)
    if (!clientId || !this.clientReady(p)) throw new ProviderError(p === 'google' ? 'Save the Google client id and client secret first.' : 'Save the Microsoft application (client) id first.', 409)
    const t = this.d.now()
    for (const [k, v] of this.pending) if (t - v.created > PENDING_TTL_MS) this.pending.delete(k)
    while (this.pending.size >= MAX_PENDING) this.pending.delete(this.pending.keys().next().value!)
    const state = b64url(randomBytes(32))
    const verifier = b64url(randomBytes(48))
    const challenge = b64url(createHash('sha256').update(verifier).digest())
    this.pending.set(state, { provider: p, verifier, created: t, returnTo })
    const cfg = PROVIDERS[p]
    const q = new URLSearchParams({
      client_id: clientId,
      redirect_uri: this.redirectUri(p),
      response_type: 'code',
      scope: cfg.scopes.join(' '),
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      ...cfg.extraAuth,
    })
    return `${cfg.authUrl}?${q.toString()}`
  }

  /**
   * The redirect came back. Checks the one-time state (exists, this provider, not expired, used once), then redeems the
   * code with the PKCE verifier. Returns where to send the browser.
   */
  async finish(p: Provider, code: string, state: string): Promise<{ returnTo: string }> {
    const pend = this.take(p, state)
    if (!pend) throw new ProviderError('This sign-in link is not one this app started, or it expired. Start again from Settings.', 400, 'bad_state')
    const clientId = this.clientId(p)
    if (!clientId) throw new ProviderError('The app registration was removed while signing in.', 409)
    const gen = this.generation(p)
    const form: Record<string, string> = { grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: this.redirectUri(p), code_verifier: pend.verifier }
    if (p === 'google') form.client_secret = this.secret('google-client-secret') ?? ''
    if (p === 'microsoft') form.scope = PROVIDERS.microsoft.scopes.join(' ')
    const tok = await requestJson<{ access_token?: string; refresh_token?: string; expires_in?: number; scope?: string }>(this.d.fetch, PROVIDERS[p].tokenUrl, { form })
    this.remember(tok.access_token)
    this.remember(tok.refresh_token)
    if (!tok.access_token || !tok.refresh_token) throw new ProviderError(`${p === 'google' ? 'Google' : 'Microsoft'} did not give a long-lived sign-in (no refresh token). Try again.`, 502)
    const granted = p === 'google' ? this.checkGoogleScopes(tok.scope, tok.refresh_token) : PROVIDERS[p].scopes
    if (this.generation(p) !== gen) throw new ProviderError('Signed out or the app registration changed while signing in. Start again from Settings.', 409, 'superseded')
    // A new sign-in (perhaps another account): work begun for the previous one keeps nothing.
    this.gens.set(p, gen + 1)
    this.setGrants(p, granted)
    this.d.secrets.set(PROVIDERS[p].refreshSecret, tok.refresh_token)
    this.access.set(p, { token: tok.access_token, expiresAt: this.d.now() + Math.max(60, tok.expires_in ?? 3600) * 1000 })
    return { returnTo: pend.returnTo }
  }

  /** The one-time state: removed at once (single use, before any await), valid only for this provider and 10 minutes. */
  private take(p: Provider, state: string): Pending | undefined {
    const pend = this.pending.get(state)
    this.pending.delete(state)
    return pend && pend.provider === p && this.d.now() - pend.created <= PENDING_TTL_MS ? pend : undefined
  }

  /** The provider came back without a code (declined, or an error): use up the state. True when it was one this app started. */
  abandon(p: Provider, state: string): boolean {
    return state.length > 0 && this.take(p, state) !== undefined
  }

  /**
   * Google returns the scopes it granted (its consent screen lets each box be unticked). Reading mail is required;
   * drafts and the calendar are optional and simply stay off when left unticked (`can`). More than requested (an older
   * grant to this client) is refused: the app must never hold powers it did not ask for. A refused grant is revoked at
   * Google (best effort), so nothing is left behind. Returns the granted scopes.
   */
  private checkGoogleScopes(scope: string | undefined, refreshToken: string): string[] {
    const wanted = PROVIDERS.google.scopes
    if (scope === undefined) return wanted
    const granted = new Set(scope.split(/\s+/).filter(Boolean))
    const extra = [...granted].filter((s) => !wanted.includes(s))
    const refuse = (message: string, code: string): never => {
      void requestJson(this.d.fetch, PROVIDERS.google.revokeUrl!, { form: { token: refreshToken }, timeoutMs: 8000 }).catch(() => undefined)
      throw new ProviderError(message, 400, code)
    }
    if (extra.length > 0) refuse("This Google sign-in carries more permissions than this app asks for. Remove the app's access at myaccount.google.com/connections, then sign in again.", 'scope_extra')
    if (!granted.has(GOOGLE_SCOPE.mail)) refuse('Google did not let the app read your mail (the box "Read your email messages" was left unticked). Sign in again and tick it; drafts and calendar are optional.', 'scope_missing')
    return wanted.filter((s) => granted.has(s))
  }

  /** What the owner allowed at sign-in. Mail is always there for a connected account; drafts and calendar may be off. */
  can(p: Provider, what: 'mail' | 'drafts' | 'calendar'): boolean {
    if (p === 'microsoft') return true
    const grants = this.d.store.kvGet<Partial<Record<Provider, string[]>>>(KV_GRANTS)?.[p]
    // An account signed in before grants were recorded was refused unless it held every scope.
    if (!grants) return this.connected(p)
    return grants.includes(GOOGLE_SCOPE[what])
  }

  private setGrants(p: Provider, scopes: string[] | undefined): void {
    const all = { ...(this.d.store.kvGet<Partial<Record<Provider, string[]>>>(KV_GRANTS) ?? {}) }
    if (scopes) all[p] = scopes
    else delete all[p]
    this.d.store.kvSet(KV_GRANTS, all, new Date(this.d.now()).toISOString())
  }

  /** A valid access token, refreshed when it is about to expire. Concurrent callers share one refresh. */
  async accessToken(p: Provider): Promise<string> {
    const cached = this.access.get(p)
    if (cached && cached.expiresAt - this.d.now() > 60_000) return cached.token
    const inflight = this.refreshing.get(p)
    if (inflight) return inflight
    const run = this.refresh(p).finally(() => this.refreshing.delete(p))
    this.refreshing.set(p, run)
    return run
  }

  private async refresh(p: Provider): Promise<string> {
    const refreshToken = this.secret(PROVIDERS[p].refreshSecret)
    const clientId = this.clientId(p)
    if (!refreshToken || !clientId) throw new NeedsSignIn(`Not signed in to ${p === 'google' ? 'Google' : 'Microsoft'}.`)
    const gen = this.generation(p)
    const form: Record<string, string> = { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId }
    if (p === 'google') form.client_secret = this.secret('google-client-secret') ?? ''
    if (p === 'microsoft') form.scope = PROVIDERS.microsoft.scopes.join(' ')
    let tok: { access_token?: string; refresh_token?: string; expires_in?: number }
    try {
      tok = await requestJson(this.d.fetch, PROVIDERS[p].tokenUrl, { form })
    } catch (err) {
      if (err instanceof ProviderError && (err.code === 'invalid_grant' || err.status === 400 || err.status === 401)) {
        // Revoked, expired (Google "Testing" apps expire refresh tokens after 7 days) or the client changed: sign in again.
        if (this.generation(p) !== gen) throw new NeedsSignIn(`Signed out of ${p === 'google' ? 'Google' : 'Microsoft'}.`)
        this.forget(p)
        throw new NeedsSignIn(`The ${p === 'google' ? 'Google' : 'Microsoft'} sign-in expired or was revoked. Sign in again in Settings.`, true)
      }
      throw err
    }
    this.remember(tok.access_token)
    this.remember(tok.refresh_token)
    // Signed out (or a new sign-in or client) while the refresh was on the wire: keep nothing from it.
    if (this.generation(p) !== gen) throw new NeedsSignIn(`Signed out of ${p === 'google' ? 'Google' : 'Microsoft'}.`)
    if (!tok.access_token) throw new ProviderError('The token endpoint gave no access token.', 502)
    // Microsoft rotates refresh tokens: keep the newest.
    if (tok.refresh_token) this.d.secrets.set(PROVIDERS[p].refreshSecret, tok.refresh_token)
    this.access.set(p, { token: tok.access_token, expiresAt: this.d.now() + Math.max(60, tok.expires_in ?? 3600) * 1000 })
    return tok.access_token
  }

  /** The provider said the token is no longer good (HTTP 401): drop the cached access token so the next call refreshes. */
  invalidate(p: Provider): void {
    this.access.delete(p)
  }

  /** Sign out: revoke at Google (best effort), forget the tokens here. */
  async disconnect(p: Provider): Promise<void> {
    const refreshToken = this.secret(PROVIDERS[p].refreshSecret)
    const revokeUrl = PROVIDERS[p].revokeUrl
    // Forget first, revoke after: nothing that lands during the revoke call can bring the sign-in back.
    this.forget(p)
    if (refreshToken && revokeUrl) {
      try {
        await requestJson(this.d.fetch, revokeUrl, { form: { token: refreshToken }, timeoutMs: 8000 })
      } catch {
        /* best effort: the token is forgotten here either way */
      }
    }
  }

  private forget(p: Provider): void {
    this.gens.set(p, this.generation(p) + 1)
    this.d.secrets.delete(PROVIDERS[p].refreshSecret)
    this.access.delete(p)
    this.setGrants(p, undefined)
  }
}
