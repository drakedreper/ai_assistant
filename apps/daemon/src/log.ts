import { appendFileSync, chmodSync, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isSensitiveKey, redactText } from './store/redact'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent'
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 }

export interface Logger {
  debug(msg: string, meta?: Record<string, unknown>): void
  info(msg: string, meta?: Record<string, unknown>): void
  warn(msg: string, meta?: Record<string, unknown>): void
  error(msg: string, meta?: Record<string, unknown>): void
}

export interface LoggerOptions {
  level?: LogLevel
  sink?: (line: string) => void
  /** Extra exact-match secrets to mask: every secret value the daemon holds (hook and stage tokens, the pending sign-in code, issued session tokens, the API key). */
  literals?: () => string[]
  /** `text` (the default, one readable line) or `json` (one JSON object per line: time, level, msg and the primitive meta). LOG_FORMAT. */
  format?: LogFormat
  /**
   * A second destination for the SAME redacted line (the rotating file, `createRotatingFileSink().write`). It receives exactly
   * what `sink` received, so the file can never hold more than the terminal does. A throwing file sink is swallowed: a full
   * disk must not take a feature down.
   */
  fileSink?: (line: string) => void
}

export type LogFormat = 'text' | 'json'

/** LOG_FORMAT: absent or empty is `text`; anything but `text` or `json` throws (the config layer turns it into a ConfigError). */
export function parseLogFormat(raw: string | undefined): LogFormat {
  const v = (raw ?? '').trim().toLowerCase()
  if (v === '' || v === 'text') return 'text'
  if (v === 'json') return 'json'
  throw new Error('LOG_FORMAT must be text or json')
}

/**
 * Credentials that have a recognisable SHAPE are masked on top of the exact literals, so one from an earlier run (a session
 * cookie in a pasted header) or from another source never reaches a line: the session cookie `aia_sid_<port>=<token>` and the
 * one-time sign-in code in a URL (`?code=...`). Phase 3 (Atlas): the Atlas session cookie `atlas_session=<value>` (a browser
 * that used "Open Atlas" sends it to every 127.0.0.1 port, the daemon's too, and its value differs from the daemon's own
 * copy, so the literals cannot catch it) and any `?token=` / `&token=` in a URL (the Atlas `/__desktop_auth?token=` address).
 */
export function maskCredentialShapes(line: string): string {
  return line
    .replace(/(aia_sid_\d+=)[^\s;,"']+/gi, '$1***')
    .replace(/([?&]code=)[A-Za-z0-9_-]{16,}/g, '$1***')
    .replace(/(atlas_session=)[^\s;,"']+/gi, '$1***')
    .replace(/([?&]token=)[^\s&#;,"']+/gi, '$1***')
}

function metaToString(meta: Record<string, unknown> | undefined, literals: string[]): string {
  if (!meta) return ''
  const parts: string[] = []
  for (const [k, v] of Object.entries(meta)) {
    // Only primitives are logged, and strings are cut short: logs are not a place for payloads. A string is masked BEFORE the
    // cut (a secret that straddles it would no longer match whole), and a key that names a secret drops its value (as in JSON).
    if (v === undefined || v === null) continue
    if (typeof v === 'string') parts.push(`${k}=${JSON.stringify(isSensitiveKey(k) ? '***' : redactText(maskCredentialShapes(v), 120, literals))}`)
    else if (typeof v === 'number' || typeof v === 'boolean') parts.push(`${k}=${v}`)
  }
  return parts.length ? ` ${parts.join(' ')}` : ''
}

/**
 * One JSON object per line. Every string (the message and each meta value) is masked on its own BEFORE it is serialized, so
 * a mask can never break the JSON; a meta key that names a secret (token, cookie, authorization...) drops its value.
 */
function jsonLine(level: string, msg: string, meta: Record<string, unknown> | undefined, literals: string[]): string {
  const clean = (v: string, max: number): string => redactText(maskCredentialShapes(v), max, literals)
  const o: Record<string, unknown> = { time: new Date().toISOString(), level, msg: clean(msg, 600) }
  for (const [k, v] of Object.entries(meta ?? {})) {
    if (v === undefined || v === null || k === 'time' || k === 'level' || k === 'msg') continue
    if (typeof v === 'string') o[k] = isSensitiveKey(k) ? '***' : clean(v, 120)
    else if (typeof v === 'number' || typeof v === 'boolean') o[k] = v
  }
  return JSON.stringify(o)
}

/** A tiny structured logger. Every line goes through the redactor first. */
export function createLogger(opts: LoggerOptions = {}): Logger {
  const threshold = ORDER[opts.level ?? 'info']
  const sink = opts.sink ?? ((line: string) => process.stderr.write(`${line}\n`))
  const json = opts.format === 'json'
  const emit = (level: Exclude<LogLevel, 'silent'>, msg: string, meta?: Record<string, unknown>) => {
    if (ORDER[level] < threshold) return
    const literals = opts.literals?.() ?? []
    const out = json
      ? jsonLine(level, msg, meta, literals)
      : redactText(maskCredentialShapes(`${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${msg}${metaToString(meta, literals)}`), 600, literals)
    sink(out)
    if (opts.fileSink) {
      try {
        opts.fileSink(out)
      } catch {
        // the file is a convenience; never let it break the caller
      }
    }
  }
  return {
    debug: (m, x) => emit('debug', m, x),
    info: (m, x) => emit('info', m, x),
    warn: (m, x) => emit('warn', m, x),
    error: (m, x) => emit('error', m, x),
  }
}

export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} }

export interface RotatingFileSinkOptions {
  /** The folder (DATA_DIR/logs). Created on the first write. */
  dir: string
  /** The active file name inside `dir`. */
  name?: string
  /** The size at which the active file is rotated (default 2 MiB). */
  maxBytes?: number
  /** How many rotated files are kept next to the active one: name.1 is the newest (default 3). The total is bounded by maxBytes * (keep + 1). */
  keep?: number
}

export interface RotatingFileSink {
  write(line: string): void
  /** The active file's path. */
  readonly file: string
}

/** A line longer than this is cut in the file (a log line is never a payload). */
export const LOG_FILE_LINE_CAP = 4000

/**
 * A size-capped rotating log file. Synchronous and never throws (a log that cannot be written is dropped, not an error for
 * the caller). It writes only the lines it is given: hand it the logger's already redacted output (LoggerOptions.fileSink).
 * Rotation shifts name.(n-1) to name.n, deleting the oldest, then name to name.1, so the disk use stays bounded.
 */
export function createRotatingFileSink(opts: RotatingFileSinkOptions): RotatingFileSink {
  const name = opts.name ?? 'mira.log'
  const maxBytes = Math.max(256, Math.trunc(opts.maxBytes ?? 2 * 1024 * 1024))
  const keep = Math.max(0, Math.trunc(opts.keep ?? 3))
  const file = join(opts.dir, name)
  let size = -1
  const rotate = (): void => {
    if (keep === 0) {
      writeFileSync(file, '')
      return
    }
    rmSync(`${file}.${keep}`, { force: true })
    for (let i = keep - 1; i >= 1; i--) {
      if (existsSync(`${file}.${i}`)) renameSync(`${file}.${i}`, `${file}.${i + 1}`)
    }
    renameSync(file, `${file}.1`)
  }
  return {
    file,
    write(line: string): void {
      try {
        const flat = line.replace(/[\r\n]+/g, ' ')
        const text = (flat.length > LOG_FILE_LINE_CAP ? flat.slice(0, LOG_FILE_LINE_CAP) + '...' : flat) + '\n'
        if (size < 0) {
          mkdirSync(opts.dir, { recursive: true })
          size = existsSync(file) ? statSync(file).size : 0
        }
        const add = Buffer.byteLength(text)
        if (size > 0 && size + add > maxBytes) {
          rotate()
          size = 0
        }
        const fresh = size === 0 && !existsSync(file)
        appendFileSync(file, text, 'utf8')
        if (fresh) {
          try {
            chmodSync(file, 0o600)
          } catch {
            // Windows has no POSIX modes
          }
        }
        size += add
      } catch {
        size = -1 // re-read the size next time (the folder may have been removed)
      }
    },
  }
}
