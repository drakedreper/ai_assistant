import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AuthState, LoginResponse, Snapshot } from '@ai-assistant/shared'
import { hashPassword, passwordProblem, verifyPassword } from '../src/auth/password'
import { runResetPasswordCli } from '../src/cli/resetPassword'
import { classify } from '../src/http/guards'
import { isoCBOR } from '@simplewebauthn/server/helpers'
import { readSecretsFile } from '../src/security'
import { json, makeDaemon, type TestDaemon } from './helpers'

const PW = 'correct horse battery staple'

let td: TestDaemon | undefined
afterEach(async () => {
  await td?.cleanup()
  td = undefined
})

const login = (t: TestDaemon, password: string, extra: Parameters<TestDaemon['call']>[1] = {}) => t.call('/api/auth/login', { method: 'POST', json: { password }, cookie: false, ...extra })
const setPw = (t: TestDaemon, next: string, current?: string, proof: string | false = t.daemon.security.terminalProof()) =>
  t.call('/api/auth/password', { method: 'PUT', json: { next, ...(current !== undefined ? { current } : {}) }, ...(proof ? { headers: { 'X-Terminal-Proof': proof } } : {}) })
const cookieOf = (res: Response): string => (res.headers.get('set-cookie') ?? '').split(';')[0] ?? ''

describe('password hashing', () => {
  it('scrypt with a random salt; the hash never contains the password and verifies only the right one', async () => {
    const a = await hashPassword(PW)
    const b = await hashPassword(PW)
    expect(a).toMatch(/^scrypt\$32768\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/)
    expect(a).not.toBe(b)
    expect(a).not.toContain('horse')
    expect(await verifyPassword(PW, a)).toBe(true)
    expect(await verifyPassword(`${PW}!`, a)).toBe(false)
    expect(await verifyPassword('', a)).toBe(false)
  })

  it('no stored hash, a malformed one or absurd parameters never verify (and never throw)', async () => {
    expect(await verifyPassword(PW, undefined)).toBe(false)
    expect(await verifyPassword(PW, 'plain-text')).toBe(false)
    const h = await hashPassword(PW)
    expect(await verifyPassword(PW, h.replace('$32768$', '$1073741824$'))).toBe(false) // 2^30: refused, not computed
    expect(await verifyPassword(PW, h.replace('$32768$', '$1000$'))).toBe(false) // not a power of two
  })

  it('refuses a huge parallelism factor at once (it costs CPU, not memory, so only the parameter rule stops it)', async () => {
    const h = await hashPassword(PW)
    const t0 = Date.now()
    expect(await verifyPassword(PW, h.replace('$8$1$', '$8$999$'))).toBe(false)
    expect(Date.now() - t0).toBeLessThan(2000)
  })

  it('normalises Unicode so the same password typed two ways matches', async () => {
    const composed = `caf${String.fromCodePoint(0xe9)}-password`
    const decomposed = `cafe${String.fromCodePoint(0x301)}-password`
    expect(await verifyPassword(decomposed, await hashPassword(composed))).toBe(true)
  })

  it('asks for at least 8 characters and not only spaces', () => {
    expect(passwordProblem('short')).toMatch(/at least 8/)
    expect(passwordProblem('        ')).toMatch(/only spaces/)
    expect(passwordProblem('x'.repeat(257))).toMatch(/at most/)
    expect(passwordProblem(PW)).toBeUndefined()
  })
})

describe('routes that work without a cookie', () => {
  it('only the sign-in routes are open; everything else under /api needs the cookie', () => {
    for (const p of ['/api/auth/exchange', '/api/auth/state', '/api/auth/login', '/api/auth/passkey/login/options', '/api/auth/passkey/login/verify']) expect(classify(p), p).toBe('exchange')
    for (const p of ['/api/auth/password', '/api/auth/terminal-proof', '/api/auth/passkey/register/options', '/api/auth/passkey/register/verify', '/api/auth/passkeys/x', '/api/auth/signout']) expect(classify(p), p).toBe('browser')
  })

  it('the state says what the login screen needs and nothing secret', async () => {
    td = await makeDaemon()
    const res = await td.call('/api/auth/state', { cookie: false })
    expect(res.status).toBe(200)
    const s = AuthState.parse(await res.json())
    expect(s).toEqual({ signedIn: false, passwordSet: false, passkeys: 0, passkeyOrigin: `http://localhost:${td.daemon.security.getPort()}` })
    expect(AuthState.parse(await (await td.call('/api/auth/state')).json()).signedIn).toBe(true)
  })

  it('login needs the daemon Origin and a JSON body, like every other POST', async () => {
    td = await makeDaemon()
    expect((await login(td, PW, { origin: false })).status).toBe(403)
    expect((await login(td, PW, { origin: 'http://evil.example' })).status).toBe(403)
    expect((await td.call('/api/auth/login', { method: 'POST', body: `password=${PW}`, contentType: 'application/x-www-form-urlencoded', cookie: false })).status).toBe(415)
  })
})

describe('the app password', () => {
  it('first sign-in is the console link; then the owner sets a password and can sign in with it from another browser', async () => {
    td = await makeDaemon()
    // Nothing set yet: the login route says how to get in, and lets nobody in.
    const none = await login(td, PW)
    expect(none.status).toBe(400)
    expect((await json(none)).message).toContain('sign-in link')

    expect((await setPw(td, 'short')).status).toBe(400)
    expect((await setPw(td, PW)).status).toBe(200)
    const secrets = readFileSync(join(td.dataDir, 'secrets.json'), 'utf8')
    expect(secrets).toContain('"passwordHash": "scrypt$')
    expect(secrets).not.toContain('horse')

    const ok = await login(td, PW)
    expect(ok.status).toBe(200)
    const body = LoginResponse.parse(await ok.json())
    expect(body.terminalProof).toBe(td.daemon.security.terminalProof())
    const cookie = cookieOf(ok)
    expect(cookie).toMatch(/^aia_sid_\d+=/)
    expect(ok.headers.get('set-cookie')).toMatch(/HttpOnly; SameSite=Strict/)
    expect((await td.call('/api/snapshot', { cookie })).status).toBe(200)

    const s = Snapshot.parse(await (await td.call('/api/snapshot')).json())
    expect(s.settings.auth).toMatchObject({ passwordSet: true, passkeys: [] })
    const actions = s.settings.audit.map((a) => a.action)
    expect(actions).toContain('Set the app password')
    expect(actions).toContain('Signed in with the password')
    expect(JSON.stringify(s)).not.toContain('horse')
  })

  it('a wrong password is refused and audited; too many lock the route for a while, even for the right password', async () => {
    td = await makeDaemon()
    await setPw(td, PW)
    for (let i = 0; i < 8; i++) expect((await login(td, `wrong-${i}`)).status).toBe(400)
    const locked = await login(td, PW)
    expect(locked.status).toBe(429)
    expect(Number(locked.headers.get('retry-after'))).toBeGreaterThan(0)
    // The window passes (5 minutes): the right password works again.
    td.clock.advance(5 * 60_000 + 1000)
    expect((await login(td, PW)).status).toBe(200)
    expect(td.daemon.store.listAudit(50).filter((a) => a.action === 'Wrong password')).toHaveLength(8)
  })

  it('changing it needs the current one', async () => {
    td = await makeDaemon()
    await setPw(td, PW)
    expect((await setPw(td, 'a brand new password')).status).toBe(400)
    expect((await setPw(td, 'a brand new password', 'not it')).status).toBe(400)
    expect((await setPw(td, 'a brand new password', PW)).status).toBe(200)
    expect((await login(td, PW)).status).toBe(400)
    expect((await login(td, 'a brand new password')).status).toBe(200)
  })

  it('terminals can be unlocked again with the password (signed in only)', async () => {
    td = await makeDaemon()
    await setPw(td, PW)
    expect((await td.call('/api/auth/terminal-proof', { method: 'POST', json: { password: PW }, cookie: false })).status).toBe(401)
    expect((await td.call('/api/auth/terminal-proof', { method: 'POST', json: { password: 'nope' } })).status).toBe(400)
    const ok = await td.call('/api/auth/terminal-proof', { method: 'POST', json: { password: PW } })
    expect(ok.status).toBe(200)
    expect(LoginResponse.parse(await ok.json()).terminalProof).toBe(td.daemon.security.terminalProof())
  })

  it('the reset command removes the password, passkeys and every session; a running daemon notices at once', async () => {
    td = await makeDaemon()
    await setPw(td, PW)
    td.daemon.security.addPasskey({ id: 'cred-id-12345678', publicKey: 'cHVibGljLWtleS1ieXRlcw', counter: 0, label: 'Desk', createdAt: 0 })
    const out: string[] = []
    const io = { out: (t: string) => void out.push(t), err: (t: string) => void out.push(t), platform: process.platform, homedir: td.dataDir }
    expect(runResetPasswordCli([], { DATA_DIR: td.dataDir }, io)).toBe(0)
    expect(out.join('')).toContain('Would remove: password set, 1 passkey(s)')
    expect((await login(td, PW)).status).toBe(200) // the dry run changed nothing
    expect(runResetPasswordCli(['--yes'], { DATA_DIR: td.dataDir }, io)).toBe(0)
    expect((await td.call('/api/snapshot')).status).toBe(401)
    expect((await login(td, PW)).status).toBe(400)
    expect(td.daemon.security.passkeys()).toEqual([])
    expect(out.join('')).not.toMatch(/scrypt\$/)
  })
})

describe('passkeys', () => {
  it('registration is offered only on http://localhost (WebAuthn cannot use an IP address)', async () => {
    td = await makeDaemon()
    await setPw(td, PW)
    const res = await td.call('/api/auth/passkey/register/options', { method: 'POST', json: { password: PW } })
    expect(res.status).toBe(409)
    expect((await json(res)).message).toContain('http://localhost:')
    const port = td.daemon.security.getPort()
    const there = await td.call('/api/auth/passkey/register/options', { method: 'POST', json: { password: PW }, origin: `http://localhost:${port}`, host: `localhost:${port}` })
    expect(there.status).toBe(200)
    const body = await json<{ challengeId: string; options: { rp: { id: string }; authenticatorSelection: { userVerification: string } } }>(there)
    expect(body.options.rp.id).toBe('localhost')
    expect(body.options.authenticatorSelection.userVerification).toBe('required')
  })

  it('sign-in needs a registered passkey, a fresh single-use challenge and a response that verifies', async () => {
    td = await makeDaemon()
    expect((await td.call('/api/auth/passkey/login/options', { method: 'POST', json: {}, cookie: false })).status).toBe(409)
    td.daemon.security.addPasskey({ id: 'cred-id-12345678', publicKey: 'cHVibGljLWtleS1ieXRlcw', counter: 0, label: 'Desk', createdAt: 0 })
    const opt = await json<{ challengeId: string }>(await td.call('/api/auth/passkey/login/options', { method: 'POST', json: {}, cookie: false }))
    const fake = { id: 'cred-id-12345678', rawId: 'cred-id-12345678', type: 'public-key', response: { clientDataJSON: 'e30', authenticatorData: 'AAAA', signature: 'AAAA' }, clientExtensionResults: {} }
    const bad = await td.call('/api/auth/passkey/login/verify', { method: 'POST', json: { challengeId: opt.challengeId, response: fake }, cookie: false })
    expect(bad.status).toBe(400)
    expect(bad.headers.get('set-cookie')).toBeNull()
    // The challenge was used up by the failed attempt.
    const again = await td.call('/api/auth/passkey/login/verify', { method: 'POST', json: { challengeId: opt.challengeId, response: fake }, cookie: false })
    expect((await json(again)).error).toBe('challenge_expired')
    expect((await td.call('/api/auth/passkey/login/verify', { method: 'POST', json: { challengeId: 'made-up-challenge', response: fake }, cookie: false })).status).toBe(400)
  })

  it('removing a passkey needs a session AND the password, and is audited', async () => {
    td = await makeDaemon()
    await setPw(td, PW)
    td.daemon.security.addPasskey({ id: 'cred-id-12345678', publicKey: 'cHVibGljLWtleS1ieXRlcw', counter: 0, label: 'Desk', createdAt: 0 })
    expect((await td.call('/api/auth/passkeys/cred-id-12345678', { method: 'DELETE', json: { password: PW }, cookie: false })).status).toBe(401)
    expect((await td.call('/api/auth/passkeys/cred-id-12345678', { method: 'DELETE' })).status).toBe(400)
    expect((await td.call('/api/auth/passkeys/cred-id-12345678', { method: 'DELETE', json: { password: 'wrong one' } })).status).toBe(400)
    expect(td.daemon.security.passkeys()).toHaveLength(1)
    expect((await td.call('/api/auth/passkeys/cred-id-12345678', { method: 'DELETE', json: { password: PW } })).status).toBe(204)
    expect((await td.call('/api/auth/passkeys/cred-id-12345678', { method: 'DELETE', json: { password: PW } })).status).toBe(404)
    expect(td.daemon.store.listAudit(10).map((a) => a.action)).toContain('Removed the passkey "Desk"')
  })
})

/** A software passkey (P-256, attestation "none", user verified): what Windows Hello does, so the whole path is tested. */
function softPasskey(origin: string) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string }
  const credId = randomBytes(16)
  const rpIdHash = createHash('sha256').update('localhost').digest()
  const u8 = (b: Buffer) => new Uint8Array(b)
  const b64 = (b: Buffer | Uint8Array) => Buffer.from(b).toString('base64url')
  const u32 = (n: number) => {
    const b = Buffer.alloc(4)
    b.writeUInt32BE(n)
    return b
  }
  let counter = 0
  const cose = new Map<number, number | Uint8Array>([
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, u8(Buffer.from(jwk.x, 'base64url'))],
    [-3, u8(Buffer.from(jwk.y, 'base64url'))],
  ])
  return {
    id: b64(credId),
    register(challenge: string, transports: string[] = ['internal']) {
      const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge, origin, crossOrigin: false }))
      const lenBuf = Buffer.alloc(2)
      lenBuf.writeUInt16BE(credId.length)
      const authData = Buffer.concat([rpIdHash, Buffer.from([0x01 | 0x04 | 0x40]), u32(0), Buffer.alloc(16), lenBuf, credId, Buffer.from(isoCBOR.encode(cose as never))])
      const attestationObject = isoCBOR.encode(
        new Map<string, unknown>([
          ['fmt', 'none'],
          ['attStmt', new Map()],
          ['authData', u8(authData)],
        ]) as never,
      )
      return { id: b64(credId), rawId: b64(credId), type: 'public-key', response: { clientDataJSON: b64(clientDataJSON), attestationObject: b64(attestationObject), transports }, clientExtensionResults: {} }
    },
    login(challenge: string) {
      counter++
      const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false }))
      const authData = Buffer.concat([rpIdHash, Buffer.from([0x01 | 0x04]), u32(counter)])
      const signature = createSign('SHA256').update(Buffer.concat([authData, createHash('sha256').update(clientDataJSON).digest()])).sign(privateKey)
      return { id: b64(credId), rawId: b64(credId), type: 'public-key', response: { clientDataJSON: b64(clientDataJSON), authenticatorData: b64(authData), signature: b64(signature) }, clientExtensionResults: {} }
    },
  }
}

describe('security review fixes (2026-11-29)', () => {
  const at = (t: TestDaemon) => {
    const port = t.daemon.security.getPort()
    return { origin: `http://localhost:${port}`, host: `localhost:${port}` }
  }

  it('finding 1: a session cookie alone cannot set the first password (it needs the proof from the console link)', async () => {
    td = await makeDaemon()
    const res = await setPw(td, PW, undefined, false)
    expect(res.status).toBe(403)
    expect((await json(res)).error).toBe('proof_required')
    expect((await setPw(td, PW, undefined, 'not-the-proof-but-long-enough')).status).toBe(403)
    expect(AuthState.parse(await (await td.call('/api/auth/state')).json()).passwordSet).toBe(false)
    expect(td.daemon.store.listAudit(10).map((a) => a.action)).toContain('Setting the first password refused: no terminal proof')
    expect((await setPw(td, PW)).status).toBe(200)
  })

  it('finding 1: a session cookie alone cannot register a passkey (it needs the password)', async () => {
    td = await makeDaemon()
    await setPw(td, PW)
    expect((await td.call('/api/auth/passkey/register/options', { method: 'POST', json: {}, ...at(td) })).status).toBe(400)
    expect((await td.call('/api/auth/passkey/register/options', { method: 'POST', json: { password: 'guess' }, ...at(td) })).status).toBe(400)
    expect(td.daemon.security.passkeys()).toHaveLength(0)
  })

  it('a software passkey registers with the password and then signs in without one; the counter is kept', async () => {
    td = await makeDaemon()
    await setPw(td, PW)
    const pk = softPasskey(at(td).origin)
    const reg = await json<{ challengeId: string; options: { challenge: string } }>(await td.call('/api/auth/passkey/register/options', { method: 'POST', json: { password: PW }, ...at(td) }))
    const done = await td.call('/api/auth/passkey/register/verify', { method: 'POST', json: { challengeId: reg.challengeId, response: pk.register(reg.options.challenge), label: 'Test key' }, ...at(td) })
    expect(done.status).toBe(200)
    expect(td.daemon.security.passkeys()).toEqual([expect.objectContaining({ id: pk.id, label: 'Test key', counter: 0, transports: ['internal'] })])

    const opt = await json<{ challengeId: string; options: { challenge: string } }>(await td.call('/api/auth/passkey/login/options', { method: 'POST', json: {}, cookie: false, ...at(td) }))
    const ok = await td.call('/api/auth/passkey/login/verify', { method: 'POST', json: { challengeId: opt.challengeId, response: pk.login(opt.options.challenge) }, cookie: false, ...at(td) })
    expect(ok.status).toBe(200)
    expect(cookieOf(ok)).toMatch(/^aia_sid_\d+=/)
    expect(LoginResponse.parse(await ok.json()).terminalProof).toBe(td.daemon.security.terminalProof())
    expect(td.daemon.security.passkeys()[0]).toMatchObject({ counter: 1, lastUsedAt: expect.any(Number) })
  })

  it('finding 4: an odd transport list is cleaned before storing, so the secrets file stays readable', async () => {
    td = await makeDaemon()
    await setPw(td, PW)
    const pk = softPasskey(at(td).origin)
    const reg = await json<{ challengeId: string; options: { challenge: string } }>(await td.call('/api/auth/passkey/register/options', { method: 'POST', json: { password: PW }, ...at(td) }))
    const res = await td.call('/api/auth/passkey/register/verify', { method: 'POST', json: { challengeId: reg.challengeId, response: pk.register(reg.options.challenge, ['x'.repeat(100), 'internal', 'usb']) }, ...at(td) })
    expect(res.status).toBe(200)
    expect(td.daemon.security.passkeys()[0]?.transports).toEqual(['internal', 'usb'])
    expect(readSecretsFile(td.dataDir)?.passkeys).toHaveLength(1)
  })

  it('finding 2: a burst of parallel wrong passwords is still limited to 8 real checks', async () => {
    td = await makeDaemon()
    await setPw(td, PW)
    const results = await Promise.all(Array.from({ length: 30 }, (_, i) => login(td!, `wrong-${i}`)))
    const statuses = results.map((r) => r.status)
    expect(statuses.filter((x) => x === 400).length).toBeLessThanOrEqual(8)
    expect(statuses.filter((x) => x === 429).length).toBeGreaterThanOrEqual(22)
    expect(td.daemon.store.listAudit(100).filter((a) => a.action === 'Wrong password').length).toBeLessThanOrEqual(8)
  })

  it('finding 2: checks run one at a time, so a burst after 5 failures gets exactly 3 real checks, not 8', async () => {
    td = await makeDaemon()
    await setPw(td, PW)
    for (let i = 0; i < 5; i++) expect((await login(td, `wrong-${i}`)).status).toBe(400)
    const statuses = (await Promise.all(Array.from({ length: 8 }, (_, i) => login(td!, `burst-${i}`)))).map((r) => r.status)
    expect(statuses.filter((x) => x === 400)).toHaveLength(3)
    expect(statuses.filter((x) => x === 429)).toHaveLength(5)
    expect(td.daemon.store.listAudit(100).filter((a) => a.action === 'Wrong password')).toHaveLength(8)
  })

  it('finding 5: a flood of wrong passwords does not lock Windows Hello out; passkey options are rate limited', async () => {
    td = await makeDaemon()
    await setPw(td, PW)
    const pk = softPasskey(at(td).origin)
    const reg = await json<{ challengeId: string; options: { challenge: string } }>(await td.call('/api/auth/passkey/register/options', { method: 'POST', json: { password: PW }, ...at(td) }))
    await td.call('/api/auth/passkey/register/verify', { method: 'POST', json: { challengeId: reg.challengeId, response: pk.register(reg.options.challenge) }, ...at(td) })
    for (let i = 0; i < 8; i++) await login(td, `wrong-${i}`)
    expect((await login(td, PW)).status).toBe(429)
    const opt = await json<{ challengeId: string; options: { challenge: string } }>(await td.call('/api/auth/passkey/login/options', { method: 'POST', json: {}, cookie: false, ...at(td) }))
    expect((await td.call('/api/auth/passkey/login/verify', { method: 'POST', json: { challengeId: opt.challengeId, response: pk.login(opt.options.challenge) }, cookie: false, ...at(td) })).status).toBe(200)
    let last = 200
    for (let i = 0; i < 31; i++) last = (await td.call('/api/auth/passkey/login/options', { method: 'POST', json: {}, cookie: false, ...at(td) })).status
    expect(last).toBe(429)
  })

  it('finding 6: the development origin signs in but never receives the terminal proof', async () => {
    td = await makeDaemon()
    await setPw(td, PW)
    const res = await login(td, PW, { origin: 'http://127.0.0.1:5173' })
    expect(res.status).toBe(200)
    const body = LoginResponse.parse(await res.json())
    expect(body.terminalProof).toBeUndefined()
    expect((await td.call('/api/auth/terminal-proof', { method: 'POST', json: { password: PW }, origin: 'http://127.0.0.1:5173' })).status).toBe(403)
  })
})
