import { describe, expect, it } from 'vitest'
import { ConfigError } from '../src/config'
import { loopbackUrl, loopbackUrlFromEnv } from '../src/net/loopback'

/** Build strings with characters that must never be typed as escapes into a file (CLAUDE.md): from code points. */
const cp = (...points: number[]): string => String.fromCodePoint(...points)

const GOOD: Array<[string, string]> = [
  ['http://127.0.0.1', 'http://127.0.0.1'],
  ['http://127.0.0.1/', 'http://127.0.0.1'],
  ['http://127.0.0.1:8000', 'http://127.0.0.1:8000'],
  ['http://localhost:9000', 'http://localhost:9000'],
  ['https://localhost:8443', 'https://localhost:8443'],
  ['http://LOCALHOST:9000', 'http://localhost:9000'],
  ['HTTP://127.0.0.1:1', 'http://127.0.0.1:1'],
  ['http://127.0.0.1:65535', 'http://127.0.0.1:65535'],
  ['http://127.0.0.1:8000/v1', 'http://127.0.0.1:8000/v1'],
  ['http://127.0.0.1:8000/v1/', 'http://127.0.0.1:8000/v1'],
  ['http://localhost:5002/api/tts-1.0_x~y', 'http://localhost:5002/api/tts-1.0_x~y'],
]

const BAD: Array<[string, string]> = [
  // other hosts
  ['http://example.com', 'another host'],
  ['http://127.0.0.1.example.com', 'a name that starts like loopback'],
  ['http://localhost.example.com:80', 'a subdomain of a public name'],
  ['http://127.0.0.2:8000', 'another loopback address'],
  ['http://0.0.0.0:8000', 'the any address'],
  ['http://10.0.0.5:8000', 'a private address'],
  ['http://docker.internal:8000', 'a part of the container name'],
  // userinfo
  ['http://user@127.0.0.1:8000', 'a user name'],
  ['http://user:pw@127.0.0.1:8000', 'a user name and password'],
  ['http://127.0.0.1:8000@evil.com', 'userinfo that hides the real host'],
  ['http://evil.com#@127.0.0.1', 'a fragment that hides the real host'],
  ['http://evil.com?@127.0.0.1', 'a query that hides the real host'],
  // IPv6
  ['http://[::1]:8000', 'IPv6 loopback'],
  ['http://[::ffff:127.0.0.1]:8000', 'IPv4-mapped IPv6'],
  ['http://[0:0:0:0:0:0:0:1]', 'long-form IPv6'],
  // other spellings of 127.0.0.1 that a URL parser normalises
  ['http://2130706433:8000', 'decimal IPv4'],
  ['http://0x7f000001:8000', 'hex IPv4'],
  ['http://0x7f.0.0.1:8000', 'hex octet'],
  ['http://0177.0.0.1:8000', 'octal octet'],
  ['http://127.1:8000', 'short IPv4'],
  ['http://127.000.000.001:8000', 'zero-padded IPv4'],
  // trailing dot, encodings, look-alikes
  ['http://localhost.:8000', 'a trailing-dot name'],
  ['http://127.0.0.1.:8000', 'a trailing-dot address'],
  ['http://%6cocalhost:8000', 'a percent-encoded host'],
  ['http://127.0.0.1:8000/%2e%2e/x', 'a percent-encoded path'],
  [`http://127${cp(0x3002)}0${cp(0x3002)}0${cp(0x3002)}1:8000`, 'ideographic full stops'],
  [`http://${cp(0xff11, 0xff12, 0xff17)}.0.0.1:8000`, 'full-width digits'],
  [`http://local${cp(0x200b)}host:8000`, 'a zero-width space'],
  // ports
  ['http://127.0.0.1:0', 'port 0'],
  ['http://127.0.0.1:65536', 'a port above 65535'],
  ['http://127.0.0.1:99999', 'a five-digit port above 65535'],
  ['http://127.0.0.1:08000', 'a leading zero'],
  ['http://127.0.0.1:', 'an empty port'],
  ['http://127.0.0.1:80:90', 'two ports'],
  ['http://127.0.0.1:abc', 'a port that is not a number'],
  // scheme, shape, path
  ['ftp://127.0.0.1', 'another scheme'],
  ['file:///etc/passwd', 'a file URL'],
  ['javascript:alert(1)', 'not a URL with an authority'],
  ['//127.0.0.1:8000', 'no scheme'],
  ['127.0.0.1:8000', 'no scheme at all'],
  ['http:/127.0.0.1', 'one slash'],
  ['http://', 'no host'],
  ['http://127.0.0.1:8000/a/../b', 'a dot-dot segment'],
  ['http://127.0.0.1:8000/./b', 'a dot segment'],
  ['http://127.0.0.1:8000//b', 'an empty segment'],
  ['http://127.0.0.1:8000?x=1', 'a query'],
  ['http://127.0.0.1:8000#x', 'a fragment'],
  ['http://127.0.0.1\\@evil.com', 'a backslash'],
  ['http://127.0.0.1:8000/a b', 'a space in the path'],
  [' http://127.0.0.1:8000', 'leading whitespace'],
  ['http://127.0.0.1:8000 ', 'trailing whitespace'],
  [`http://127.0.0.1:8000${cp(0x0a)}`, 'a trailing newline'],
  [`http://127.0.0.1${cp(0x09)}:8000`, 'a tab'],
  ['', 'empty'],
  [`http://127.0.0.1/${'a'.repeat(2100)}`, 'too long'],
]

describe('loopbackUrl', () => {
  it.each(GOOD)('accepts %s', (raw, normalised) => {
    const r = loopbackUrl(raw)
    expect(r).toMatchObject({ ok: true, url: normalised })
  })

  it.each(BAD)('refuses %j (%s)', (raw) => {
    const r = loopbackUrl(raw)
    expect(r.ok).toBe(false)
    expect(loopbackUrl(raw, { containerMode: true }).ok).toBe(false)
  })

  it('refuses anything that is not a string', () => {
    for (const v of [undefined, null, 42, {}, ['http://127.0.0.1']]) expect(loopbackUrl(v).ok).toBe(false)
  })

  it('accepts host.docker.internal only in container mode, and only that exact name', () => {
    expect(loopbackUrl('http://host.docker.internal:8000').ok).toBe(false)
    expect(loopbackUrl('http://host.docker.internal:8000', { containerMode: true })).toMatchObject({ ok: true, url: 'http://host.docker.internal:8000', host: 'host.docker.internal', port: 8000 })
    for (const raw of ['http://host.docker.internal.:8000', 'http://x.host.docker.internal:8000', 'http://host.docker.internal.evil.com', 'http://user@host.docker.internal:8000']) {
      expect(loopbackUrl(raw, { containerMode: true }).ok, raw).toBe(false)
    }
  })

  it('each layer refuses for its own reason (so no check hides behind a later one)', () => {
    const reason = (raw: string): string | undefined => {
      const r = loopbackUrl(raw)
      return r.ok ? undefined : r.reason
    }
    expect(reason('http://user@127.0.0.1:8000')).toBe('a user name or password is not allowed')
    expect(reason('http://127.0.0.1:65536')).toBe('the port must be a number from 1 to 65535')
    expect(reason('http://127.0.0.1:0')).toBe('the port must be a number from 1 to 65535')
    expect(reason('http://[::1]:8000')).toBe('IPv6 addresses are not allowed')
    expect(reason('http://2130706433')).toBe('the host must be 127.0.0.1 or localhost')
    expect(reason('http://127.0.0.1/a/../b')).toBe('the path must not hold empty, "." or ".." segments')
    expect(reason('http://127.0.0.1?x')).toBe('a query or fragment is not allowed')
    expect(reason('http://127.0.0.1/%2e')).toBe('percent-encoding is not allowed')
    expect(reason('http://127.0.0.1\\x')).toBe('backslashes are not allowed')
    expect(reason(' http://127.0.0.1')).toBe('only printable ASCII characters are allowed')
  })

  it('reports the parts of an accepted URL', () => {
    expect(loopbackUrl('https://localhost')).toEqual({ ok: true, url: 'https://localhost', host: 'localhost', port: undefined, protocol: 'https:' })
    expect(loopbackUrl('http://127.0.0.1:7000/x')).toEqual({ ok: true, url: 'http://127.0.0.1:7000/x', host: '127.0.0.1', port: 7000, protocol: 'http:' })
  })
})

describe('loopbackUrlFromEnv', () => {
  it('is undefined when unset or blank, and normalised when valid', () => {
    expect(loopbackUrlFromEnv('X_URL', undefined, false)).toBeUndefined()
    expect(loopbackUrlFromEnv('X_URL', '   ', false)).toBeUndefined()
    expect(loopbackUrlFromEnv('X_URL', ' http://127.0.0.1:8000/ ', false)).toBe('http://127.0.0.1:8000')
  })

  it('throws a ConfigError that names the variable but never echoes the value (it may hold a password)', () => {
    let caught: unknown
    try {
      loopbackUrlFromEnv('VOICE_TTS_URL', 'http://admin:hunter2@example.com', false)
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(ConfigError)
    const msg = (caught as Error).message
    expect(msg).toContain('VOICE_TTS_URL')
    expect(msg).not.toContain('hunter2')
    expect(msg).not.toContain('example.com')
  })
})
