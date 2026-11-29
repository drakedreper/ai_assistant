import type { Context, Hono } from 'hono'
import {
  DaemonRoutes,
  LoginRequest,
  PasskeyResponseRequest,
  PasswordChangeRequest,
  PasswordConfirmRequest,
  type AuditEntry,
  type AuthState,
  type LoginResponse,
} from '@ai-assistant/shared'
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server'
import { HttpError } from '../context'
import type { Logger } from '../log'
import { parseBody } from '../routes'
import { StoredPasskey, newToken, type Security } from '../security'
import type { Store } from '../store'
import { hashPassword, passwordProblem, verifyPassword } from './password'

/**
 * Sign-in for the app (the daemon is single-user and loopback-only):
 *
 *  - Password: the first sign-in is the one-time link the daemon prints. From that browser (it holds the terminal proof the
 *    link carried) the owner sets a password; after that, POST /api/auth/login. scrypt hash in secrets.json; constant-time
 *    check; password checks run ONE AT A TIME (a burst of parallel guesses cannot slip past the limiter) and failures are
 *    limited to 8 per 5 minutes.
 *  - Passkeys (Windows Hello and the like): WebAuthn with @simplewebauthn/server. The relying party is "localhost": WebAuthn
 *    does not allow an IP address, so passkeys work when the app is opened at http://localhost:PORT. Adding or removing one
 *    needs the password (a session cookie alone is not enough: see below).
 *  - A successful sign-in from the daemon's own page returns the terminal proof of this run in the JSON body (only that page
 *    can read it: no CORS), so terminals work after a password sign-in. POST /api/auth/terminal-proof gives it again after
 *    re-entering the password. A dev origin (the Vite server) never receives it.
 *
 * Why a cookie alone must never be enough to reach the terminal proof: the cookie is scoped to the HOST, not the port, so
 * another local server the browser visits receives it, and such a server is not a browser and can fake Host and Origin. So
 * every route that could lead to the proof needs something that server cannot have: the terminal proof itself (setting the
 * first password), or the password (changing it, adding or removing a passkey, unlocking terminals). (Security review
 * 2026-11-29, finding 1.)
 *
 * Routes that work without a cookie (state, login, passkey sign-in) are classified as open in http/guards.ts: Host and
 * Origin are still checked, and POSTs need the daemon's own Origin and a JSON body.
 */

export interface AuthRouteDeps {
  security: Security
  store: Store
  log: Logger
  now: () => number
  newId: (prefix: string) => string
  /** The daemon's port (for the passkey origin). */
  port: () => number
  /** Tell the dashboards that Settings changed (password set, passkey added). */
  publishSettings: () => void
}

const LOGIN_WINDOW_MS = 5 * 60_000
const LOGIN_MAX_FAILURES = 8
/** Password checks waiting for their turn; beyond this a request is refused at once (no queue of thousands). */
const MAX_WAITING_CHECKS = 8
const CHALLENGE_TTL_MS = 5 * 60_000
const MAX_CHALLENGES = 100
/** Passkey sign-in options per minute (each one creates a challenge). */
const MAX_OPTIONS_PER_MINUTE = 30
const RP_ID = 'localhost'
const RP_NAME = 'Athena'
/** One owner: a fixed WebAuthn user handle. */
const USER_ID = new TextEncoder().encode('athena-owner')

export function registerAuthRoutes(app: Hono, d: AuthRouteDeps): { state(signedIn: boolean): AuthState } {
  let failures: number[] = []
  let optionTimes: number[] = []
  /** Pending WebAuthn challenges by id: { challenge, kind, expires }. Bounded. */
  const challenges = new Map<string, { challenge: string; kind: 'register' | 'login'; expires: number }>()

  const passkeyOrigin = (): string => `http://localhost:${d.port()}`
  const state = (signedIn: boolean): AuthState => ({ signedIn, passwordSet: Boolean(d.security.passwordHash()), passkeys: d.security.passkeys().length, passkeyOrigin: passkeyOrigin() })

  const audit = (action: string, outcome: AuditEntry['outcome'] = 'auto', detail?: string): void => {
    const entry: AuditEntry = { id: d.newId('au'), at: new Date(d.now()).toISOString(), actor: 'you', action, target: 'Sign-in', outcome, ...(detail ? { detail } : {}) }
    try {
      d.store.insertAudit(entry)
    } catch {
      /* an audit failure must not change the outcome */
    }
  }

  const signedIn = (c: Context): boolean => d.security.validateSession(d.security.parseSessionCookie(c.req.header('cookie')))
  const ownOrigin = (c: Context): boolean => d.security.isOwnOrigin(c.req.header('origin'))

  const limited = (): number | undefined => {
    const t = d.now()
    failures = failures.filter((f) => t - f < LOGIN_WINDOW_MS)
    if (failures.length < LOGIN_MAX_FAILURES) return undefined
    return Math.max(1, Math.ceil((LOGIN_WINDOW_MS - (t - failures[0]!)) / 1000))
  }

  // ---------------------------------------------------------------- password checks, one at a time
  let chain: Promise<unknown> = Promise.resolve()
  let waiting = 0
  /**
   * Check `password` against the stored hash, serialised: the limiter is consulted inside the turn, after every earlier
   * check has recorded its failure, so parallel requests cannot all pass the check before the first failure is counted.
   * Throws 429 when limited (or when too many checks are already waiting) and 400 when wrong.
   */
  const checkPassword = (c: Context, password: string, onWrong: string, wrongMessage: string): Promise<void> => {
    if (waiting >= MAX_WAITING_CHECKS) return Promise.reject(new HttpError(429, 'rate_limited', 'Too many sign-in attempts at once. Try again in a moment.'))
    waiting++
    const turn = chain.then(async () => {
      const wait = limited()
      if (wait !== undefined) {
        c.header('Retry-After', String(wait))
        throw new HttpError(429, 'rate_limited', `Too many wrong passwords. Try again in ${wait} s.`)
      }
      const hash = d.security.passwordHash()
      // Always run the hash, even with no password set: the time taken says nothing either way.
      const ok = await verifyPassword(password, hash)
      if (!ok || !hash) {
        failures.push(d.now())
        audit(onWrong, 'denied')
        throw new HttpError(400, 'wrong_password', hash ? wrongMessage : 'No password is set yet. Open the sign-in link the daemon printed, then set one in Settings.')
      }
    })
    chain = turn.catch(() => undefined)
    return turn.finally(() => {
      waiting--
    })
  }

  const succeed = (c: Context, how: string): Response => {
    const { token, maxAgeSec } = d.security.issueSession()
    failures = []
    c.header('Set-Cookie', d.security.setCookieHeader(token, maxAgeSec))
    c.header('Cache-Control', 'no-store')
    audit(`Signed in with ${how}`)
    // The proof only for the daemon's own page: a dev origin (the Vite server) never gets it.
    const body: LoginResponse = { ok: true, ...(ownOrigin(c) ? { terminalProof: d.security.terminalProof() } : {}) }
    return c.json(body)
  }

  const putChallenge = (challenge: string, kind: 'register' | 'login'): string => {
    const t = d.now()
    for (const [k, v] of challenges) if (v.expires <= t) challenges.delete(k)
    while (challenges.size >= MAX_CHALLENGES) challenges.delete(challenges.keys().next().value!)
    const id = newToken(16)
    challenges.set(id, { challenge, kind, expires: t + CHALLENGE_TTL_MS })
    return id
  }
  const takeChallenge = (id: string, kind: 'register' | 'login'): string => {
    const v = challenges.get(id)
    challenges.delete(id) // single use, whatever happens next
    if (!v || v.kind !== kind || v.expires <= d.now()) throw new HttpError(400, 'challenge_expired', 'That request expired. Try again.')
    return v.challenge
  }

  // ---------------------------------------------------------------- open routes
  app.get(DaemonRoutes.authState, (c) => {
    c.header('Cache-Control', 'no-store')
    return c.json(state(signedIn(c)))
  })

  app.post(DaemonRoutes.authLogin, async (c) => {
    const { password } = await parseBody(c, LoginRequest)
    await checkPassword(c, password, 'Wrong password', 'That password is not right.')
    return succeed(c, 'the password')
  })

  app.post(DaemonRoutes.passkeyLoginOptions, async (c) => {
    const t = d.now()
    optionTimes = optionTimes.filter((x) => t - x < 60_000)
    if (optionTimes.length >= MAX_OPTIONS_PER_MINUTE) throw new HttpError(429, 'rate_limited', 'Too many sign-in attempts. Try again in a minute.')
    optionTimes.push(t)
    const keys = d.security.passkeys()
    if (keys.length === 0) throw new HttpError(409, 'no_passkeys', 'No passkey is registered yet.')
    const options = await generateAuthenticationOptions({
      rpID: RP_ID,
      userVerification: 'required',
      allowCredentials: keys.map((k) => ({ id: k.id, ...(k.transports ? { transports: k.transports as never } : {}) })),
    })
    return c.json({ challengeId: putChallenge(options.challenge, 'login'), options })
  })

  // A passkey answer is a signature: it cannot be guessed, so it is not held back by the password limiter (a flood of wrong
  // passwords must not lock Windows Hello out too). Each challenge is single use and the options route is rate limited.
  app.post(DaemonRoutes.passkeyLoginVerify, async (c) => {
    const body = await parseBody(c, PasskeyResponseRequest)
    const expectedChallenge = takeChallenge(body.challengeId, 'login')
    const id = typeof body.response.id === 'string' ? body.response.id : ''
    const key = d.security.passkeys().find((k) => k.id === id)
    let verified = false
    let newCounter = 0
    if (key) {
      try {
        const r = await verifyAuthenticationResponse({
          response: body.response as never,
          expectedChallenge,
          expectedOrigin: passkeyOrigin(),
          expectedRPID: RP_ID,
          requireUserVerification: true,
          credential: { id: key.id, publicKey: Buffer.from(key.publicKey, 'base64url'), counter: key.counter, ...(key.transports ? { transports: key.transports as never } : {}) },
        })
        verified = r.verified
        newCounter = r.authenticationInfo.newCounter
      } catch (err) {
        d.log.warn('passkey sign-in refused', { error: err instanceof Error ? err.message.slice(0, 120) : 'unknown' })
      }
    }
    if (!verified || !key) {
      audit('Passkey sign-in refused', 'denied')
      throw new HttpError(400, 'passkey_refused', 'That passkey was not accepted.')
    }
    d.security.updatePasskey(key.id, { counter: newCounter, lastUsedAt: d.now() })
    return succeed(c, `the passkey "${key.label}"`)
  })

  // ---------------------------------------------------------------- signed in (the guard already checked the cookie)
  app.on(['PUT', 'POST'], DaemonRoutes.authPassword, async (c) => {
    const { current, next } = await parseBody(c, PasswordChangeRequest)
    const problem = passwordProblem(next)
    if (problem) throw new HttpError(400, 'weak_password', problem)
    const existing = d.security.passwordHash()
    if (existing) {
      await checkPassword(c, current ?? '', 'Password change refused: wrong current password', 'The current password is not right.')
    } else if (!d.security.verifyTerminalProof(c.req.header('x-terminal-proof'))) {
      // The first password: only from the browser that opened the console link (it holds the proof); a cookie is not enough.
      audit('Setting the first password refused: no terminal proof', 'denied')
      throw new HttpError(403, 'proof_required', 'Set the first password from the browser where you opened the sign-in link the daemon printed (or open that link again).')
    }
    d.security.setPasswordHash(await hashPassword(next))
    audit(existing ? 'Changed the app password' : 'Set the app password')
    d.publishSettings()
    return c.json({ ok: true })
  })

  app.post(DaemonRoutes.authTerminalProof, async (c) => {
    const { password } = await parseBody(c, PasswordConfirmRequest)
    if (!ownOrigin(c)) throw new HttpError(403, 'own_origin_only', 'Terminals can only be unlocked from the app itself, not from the development server.')
    await checkPassword(c, password, 'Terminal unlock refused: wrong password', 'That password is not right.')
    audit('Unlocked terminals for this browser')
    c.header('Cache-Control', 'no-store')
    return c.json({ ok: true, terminalProof: d.security.terminalProof() })
  })

  app.post(DaemonRoutes.passkeyRegisterOptions, async (c) => {
    const { password } = await parseBody(c, PasswordConfirmRequest)
    const origin = c.req.header('origin') ?? ''
    if (origin.toLowerCase() !== passkeyOrigin()) throw new HttpError(409, 'wrong_origin', `Passkeys work when the app is open at ${passkeyOrigin()}.`)
    await checkPassword(c, password, 'Adding a passkey refused: wrong password', 'That password is not right.')
    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID: RP_ID,
      userID: USER_ID,
      userName: 'owner',
      userDisplayName: 'Owner',
      attestationType: 'none',
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
      excludeCredentials: d.security.passkeys().map((k) => ({ id: k.id, ...(k.transports ? { transports: k.transports as never } : {}) })),
    })
    return c.json({ challengeId: putChallenge(options.challenge, 'register'), options })
  })

  app.post(DaemonRoutes.passkeyRegisterVerify, async (c) => {
    const body = await parseBody(c, PasskeyResponseRequest)
    const expectedChallenge = takeChallenge(body.challengeId, 'register')
    let info: Awaited<ReturnType<typeof verifyRegistrationResponse>>
    try {
      info = await verifyRegistrationResponse({ response: body.response as never, expectedChallenge, expectedOrigin: passkeyOrigin(), expectedRPID: RP_ID, requireUserVerification: true })
    } catch (err) {
      throw new HttpError(400, 'passkey_refused', `The passkey could not be registered: ${err instanceof Error ? err.message.slice(0, 120) : 'unknown error'}`)
    }
    if (!info.verified) throw new HttpError(400, 'passkey_refused', 'The passkey could not be verified.')
    const cred = info.registrationInfo.credential
    const label = (body.label ?? '').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Windows Hello'
    const transports = Array.isArray(cred.transports) ? cred.transports.filter((t): t is NonNullable<typeof t> => typeof t === 'string' && t.length <= 32).slice(0, 8) : undefined
    // Validate against the stored schema BEFORE storing: a value the schema would reject at the next start would make the
    // whole secrets file unreadable (it would be set aside, and the password, passkeys and tokens lost). (Review finding 4.)
    const candidate = StoredPasskey.safeParse({ id: cred.id, publicKey: Buffer.from(cred.publicKey).toString('base64url'), counter: cred.counter, ...(transports?.length ? { transports } : {}), label, createdAt: d.now() })
    if (!candidate.success) throw new HttpError(400, 'passkey_refused', 'That passkey is not one this app can store.')
    d.security.addPasskey(candidate.data)
    audit(`Added a passkey: ${label}`)
    d.publishSettings()
    return c.json({ ok: true })
  })

  app.delete('/api/auth/passkeys/:id', async (c) => {
    const { password } = await parseBody(c, PasswordConfirmRequest)
    const id = c.req.param('id')
    const key = d.security.passkeys().find((k) => k.id === id)
    if (!key) throw new HttpError(404, 'not_found', 'No such passkey.')
    await checkPassword(c, password, 'Removing a passkey refused: wrong password', 'That password is not right.')
    if (!d.security.removePasskey(id)) throw new HttpError(404, 'not_found', 'No such passkey.')
    audit(`Removed the passkey "${key.label}"`)
    d.publishSettings()
    return c.body(null, 204)
  })

  return { state }
}
