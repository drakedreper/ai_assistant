/**
 * Raised for an invalid environment. The message never contains secret values.
 *
 * It lives in its own module so the feature folders (voice/config.ts, brain/config.ts, jobs/config.ts) can raise it
 * without importing config.ts, which imports them (no import cycle). config.ts re-exports it, so `instanceof ConfigError`
 * is the same class everywhere.
 */
export class ConfigError extends Error {
  override name = 'ConfigError'
}

/** The same boolean rule as config.ts: 1, true, yes or on (any case) is true; anything else, or nothing, is false. */
export function parseEnvBool(raw: string | undefined): boolean {
  if (!raw) return false
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase())
}

/** An integer environment value in [min, max], or the fallback when unset or blank. Throws ConfigError otherwise. */
export function parseEnvInteger(name: string, raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) throw new ConfigError(`${name} must be an integer between ${min} and ${max}`)
  return n
}
