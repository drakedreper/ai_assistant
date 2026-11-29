import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto'

/**
 * The app password, hashed with scrypt (Node's standard library, no dependency). Format:
 *   scrypt$<N>$<r>$<p>$<salt base64url>$<key base64url>
 * N = 2^15, r = 8, p = 1: about 32 MiB and ~0.1 s per check on a desktop CPU, which makes guessing from a stolen secrets
 * file expensive while a sign-in stays instant. The parameters travel with the hash, so they can be raised later.
 */

const N = 2 ** 15
const R = 8
const P = 1
const KEYLEN = 32
const MAXMEM = 128 * 1024 * 1024

export const PASSWORD_MIN = 8
export const PASSWORD_MAX = 256

function scrypt(password: string, salt: Buffer, n: number, r: number, p: number, keylen: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCb(password.normalize('NFKC'), salt, keylen, { N: n, r, p, maxmem: MAXMEM }, (err, key) => (err ? reject(err) : resolve(key)))
  })
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  const key = await scrypt(password, salt, N, R, P, KEYLEN)
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64url')}$${key.toString('base64url')}`
}

/** A random hash with the same parameters, so a check without a stored password costs the same time as a real one. */
const DUMMY = `scrypt$${N}$${R}$${P}$${randomBytes(16).toString('base64url')}$${randomBytes(KEYLEN).toString('base64url')}`

/**
 * Constant-time check. A missing or malformed stored hash is checked against a dummy (same cost) and never matches, so
 * the time a request takes does not say whether a password is set.
 */
export async function verifyPassword(password: string, stored: string | undefined): Promise<boolean> {
  const parsed = parse(stored ?? '') ?? parse(DUMMY)!
  const usable = stored !== undefined && parse(stored) !== undefined
  let key: Buffer
  try {
    key = await scrypt(password, parsed.salt, parsed.n, parsed.r, parsed.p, parsed.key.length)
  } catch {
    return false
  }
  const same = key.length === parsed.key.length && timingSafeEqual(key, parsed.key)
  return same && usable
}

function parse(s: string): { n: number; r: number; p: number; salt: Buffer; key: Buffer } | undefined {
  const m = /^scrypt\$(\d{1,8})\$(\d{1,3})\$(\d{1,3})\$([A-Za-z0-9_-]{16,64})\$([A-Za-z0-9_-]{32,128})$/.exec(s)
  if (!m) return undefined
  const n = Number(m[1])
  const r = Number(m[2])
  const p = Number(m[3])
  // Refuse absurd parameters (a tampered file must not make a sign-in eat all memory or hang).
  if (n < 2 ** 14 || n > 2 ** 20 || (n & (n - 1)) !== 0 || r < 1 || r > 32 || p < 1 || p > 4) return undefined
  return { n, r, p, salt: Buffer.from(m[4]!, 'base64url'), key: Buffer.from(m[5]!, 'base64url') }
}

/** A password the owner may set: long enough, not absurdly long, not only spaces. */
export function passwordProblem(password: string): string | undefined {
  if (password.length < PASSWORD_MIN) return `Use at least ${PASSWORD_MIN} characters.`
  if (password.length > PASSWORD_MAX) return `Use at most ${PASSWORD_MAX} characters.`
  if (password.trim().length === 0) return 'A password cannot be only spaces.'
  return undefined
}
