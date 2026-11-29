import { ConfigError } from '../configError'

/**
 * The address check for every local model server the daemon talks to (the ZONOS3 speech server, Whisper, any later
 * one). It is an SSRF boundary: a URL that passes can only reach this PC.
 *
 * Accepted: `http://` or `https://`, then EXACTLY `127.0.0.1` or `localhost` (any case), optionally `:PORT` (1 to 65535,
 * no leading zero), optionally a plain path. In container mode (MIRA_CONTAINER=1) `host.docker.internal` is accepted as
 * well, because there the model servers run on the Docker host, not in the daemon's container.
 *
 * Refused, all of them on the RAW text before any URL parser can normalise it: userinfo (`user@`, `user:pw@`), every other
 * host name, IPv6 in any form (`[::1]`, `[::ffff:127.0.0.1]`), other spellings of an IPv4 address that a parser would turn
 * into 127.0.0.1 (`2130706433`, `0x7f000001`, `0x7f.0.0.1`, `0177.0.0.1`, `127.1`, `127.000.000.001`), other loopback
 * addresses (`127.0.0.2`), trailing-dot names (`localhost.`), percent-encoding, backslashes, a query or a fragment,
 * whitespace, control and non-ASCII characters (full-width digits, ideographic dots).
 *
 * The parsed URL is checked against the raw text afterwards, so the two can never disagree about the host.
 */

export type LoopbackHost = '127.0.0.1' | 'localhost' | 'host.docker.internal'

export type LoopbackUrlResult =
  | { ok: true; /** Normalised: scheme, host, port if given, path without a trailing slash. */ url: string; host: LoopbackHost; port: number | undefined; protocol: 'http:' | 'https:' }
  | { ok: false; reason: string }

export interface LoopbackUrlOptions {
  /** Container mode (MIRA_CONTAINER=1): host.docker.internal is accepted as well. Default false. */
  containerMode?: boolean
}

const MAX_LENGTH = 2048
const SHAPE = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)$/
const AUTHORITY = /^([^:]+)(?::([0-9]+))?$/
const PATH = /^(?:\/[A-Za-z0-9._~-]*)*$/

function no(reason: string): LoopbackUrlResult {
  return { ok: false, reason }
}

export function loopbackUrl(raw: unknown, opts: LoopbackUrlOptions = {}): LoopbackUrlResult {
  if (typeof raw !== 'string') return no('not a string')
  if (raw.length === 0) return no('empty')
  if (raw.length > MAX_LENGTH) return no('too long')
  // Printable ASCII only: no whitespace, no control characters, nothing a parser might fold into an ASCII look-alike.
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i)
    if (c < 0x21 || c > 0x7e) return no('only printable ASCII characters are allowed')
  }
  if (raw.includes('\\')) return no('backslashes are not allowed')
  if (raw.includes('%')) return no('percent-encoding is not allowed')
  if (raw.includes('?') || raw.includes('#')) return no('a query or fragment is not allowed')
  const shape = SHAPE.exec(raw)
  if (!shape) return no('must look like http://127.0.0.1:PORT')
  const scheme = (shape[1] ?? '').toLowerCase()
  if (scheme !== 'http' && scheme !== 'https') return no('only http and https are allowed')
  const authority = shape[2] ?? ''
  const path = shape[3] ?? ''
  if (authority.includes('@')) return no('a user name or password is not allowed')
  if (authority.includes('[') || authority.includes(']')) return no('IPv6 addresses are not allowed')
  const auth = AUTHORITY.exec(authority)
  if (!auth) return no('the host is not allowed')
  const host = (auth[1] ?? '').toLowerCase()
  const portText = auth[2]
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== 'host.docker.internal') return no('the host must be 127.0.0.1 or localhost')
  if (host === 'host.docker.internal' && opts.containerMode !== true) return no('host.docker.internal is only allowed in container mode')
  let port: number | undefined
  if (portText !== undefined) {
    if (!/^[1-9][0-9]{0,4}$/.test(portText)) return no('the port must be a number from 1 to 65535')
    port = Number(portText)
    if (port > 65535) return no('the port must be a number from 1 to 65535')
  }
  if (!PATH.test(path)) return no('the path may only hold letters, digits and . _ ~ -')
  const segments = path.split('/').slice(1)
  if (segments.some((s, i) => s === '.' || s === '..' || (s === '' && i < segments.length - 1))) return no('the path must not hold empty, "." or ".." segments')

  // Belt and braces: the WHATWG parser must agree with the raw reading.
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return no('not a valid URL')
  }
  if (parsed.username !== '' || parsed.password !== '') return no('a user name or password is not allowed')
  if (parsed.hostname !== host) return no('the host must be 127.0.0.1 or localhost')
  const protocol = parsed.protocol === 'https:' ? 'https:' : parsed.protocol === 'http:' ? 'http:' : undefined
  if (!protocol) return no('only http and https are allowed')
  const defaultPort = protocol === 'https:' ? 443 : 80
  const parsedPort = parsed.port === '' ? defaultPort : Number(parsed.port)
  if (parsedPort !== (port ?? defaultPort)) return no('the port is not valid')

  const cleanPath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '')
  return { ok: true, url: `${protocol}//${host}${port !== undefined ? `:${port}` : ''}${cleanPath}`, host: host as LoopbackHost, port, protocol }
}

/**
 * An environment value that must be a loopback URL: undefined when unset or blank, the normalised URL when valid, and a
 * ConfigError otherwise. The message names the variable and the rule, never the value (it might hold a password).
 */
export function loopbackUrlFromEnv(name: string, raw: string | undefined, containerMode: boolean): string | undefined {
  const value = raw?.trim()
  if (!value) return undefined
  const r = loopbackUrl(value, { containerMode })
  if (!r.ok) throw new ConfigError(`${name} must be a local address like http://127.0.0.1:PORT (${r.reason})`)
  return r.url
}
