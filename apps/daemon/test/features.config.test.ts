import { describe, expect, it } from 'vitest'
import { ConfigError, loadConfig } from '../src/config'
import { ConfigError as ConfigErrorDirect } from '../src/configError'
import { parseBrainConfig } from '../src/brain/config'
import { parseJobsConfig } from '../src/jobs/config'
import { parseVoiceConfig } from '../src/voice/config'
import { parseAvatarConfig } from '../src/avatar/config'
import { createVoiceFeature } from '../src/voice/feature'
import type { FeatureDeps } from '../src/features'

const ctx = { platform: 'linux' as const, homedir: '/home/u', exists: () => false, moduleDir: '/nowhere' }

describe('feature config: everything off by default', () => {
  it('loadConfig with an empty environment has voice, brain and jobs off and nothing configured', () => {
    const c = loadConfig({}, ctx)
    expect(c.voice).toEqual({ defaultOn: false, requestTimeoutMs: 15_000 })
    expect(c.brain).toEqual({ defaultOn: false })
    expect(c.avatar).toEqual({ defaultOn: false })
    expect(c.jobs).toEqual({ defaultOn: false, tickMs: 60_000, maxRunMs: 600_000 })
  })

  it('the parsers are the ones loadConfig uses (same result for the same environment)', () => {
    const env = { MIRA_VOICE: '1', VOICE_TTS_URL: 'http://127.0.0.1:8000', MIRA_BRAIN: 'yes', MIRA_VAULT_DIR: '/v', MIRA_JOBS: 'on', JOBS_TICK_SECONDS: '30' }
    const c = loadConfig(env, ctx)
    expect(c.voice).toEqual(parseVoiceConfig(env, 'linux'))
    expect(c.avatar).toEqual(parseAvatarConfig(env))
    expect(c.brain).toEqual(parseBrainConfig(env, 'linux'))
    expect(c.jobs).toEqual(parseJobsConfig(env, 'linux'))
  })

  it('the config carries no "enabled" anywhere, whatever the environment (the feature switches are defaultOn)', () => {
    const c = loadConfig({ MIRA_VOICE: '1', MIRA_BRAIN: '1', MIRA_JOBS: '1', VOICE_ENABLED: '1', BRAIN_ENABLED: '1' }, ctx)
    expect(JSON.stringify(c)).not.toMatch(/enabled/i)
    expect([c.voice.defaultOn, c.brain.defaultOn, c.jobs.defaultOn]).toEqual([true, true, true])
  })

  it('ConfigError is one class whether imported from config.ts or configError.ts', () => {
    expect(ConfigError).toBe(ConfigErrorDirect)
    expect(() => loadConfig({ VOICE_TTS_URL: 'http://example.com' }, ctx)).toThrow(ConfigError)
  })
})

describe('parseVoiceConfig', () => {
  it('switches on only with MIRA_VOICE', () => {
    expect(parseVoiceConfig({}, 'win32').defaultOn).toBe(false)
    expect(parseVoiceConfig({ MIRA_VOICE: '0' }, 'win32').defaultOn).toBe(false)
    expect(parseVoiceConfig({ MIRA_VOICE: 'true' }, 'win32').defaultOn).toBe(true)
  })

  it('takes loopback server addresses only', () => {
    expect(parseVoiceConfig({ VOICE_TTS_URL: 'http://localhost:8000/', VOICE_STT_URL: 'http://127.0.0.1:9000' }, 'linux')).toMatchObject({ ttsUrl: 'http://localhost:8000', sttUrl: 'http://127.0.0.1:9000' })
    expect(() => parseVoiceConfig({ VOICE_TTS_URL: 'http://192.168.1.10:8000' }, 'linux')).toThrow(ConfigError)
    expect(() => parseVoiceConfig({ VOICE_STT_URL: 'http://[::1]:9000' }, 'linux')).toThrow(/VOICE_STT_URL/)
  })

  it('accepts host.docker.internal only with MIRA_CONTAINER=1', () => {
    expect(() => parseVoiceConfig({ VOICE_TTS_URL: 'http://host.docker.internal:8000' }, 'linux')).toThrow(ConfigError)
    expect(parseVoiceConfig({ MIRA_CONTAINER: '1', VOICE_TTS_URL: 'http://host.docker.internal:8000' }, 'linux').ttsUrl).toBe('http://host.docker.internal:8000')
  })

  it('bounds the request timeout', () => {
    expect(parseVoiceConfig({ VOICE_TIMEOUT_MS: '2000' }, 'linux').requestTimeoutMs).toBe(2000)
    expect(() => parseVoiceConfig({ VOICE_TIMEOUT_MS: '10' }, 'linux')).toThrow(ConfigError)
    expect(() => parseVoiceConfig({ VOICE_TIMEOUT_MS: '1.5e3x' }, 'linux')).toThrow(ConfigError)
  })
})

describe('parseBrainConfig', () => {
  it('switches on only with MIRA_BRAIN and needs an absolute vault folder for the platform', () => {
    expect(parseBrainConfig({}, 'win32')).toEqual({ defaultOn: false })
    expect(parseBrainConfig({ MIRA_BRAIN: '1', MIRA_VAULT_DIR: 'D:\\Mira\\brain\\' }, 'win32')).toEqual({ defaultOn: true, vaultDir: 'D:\\Mira\\brain' })
    expect(parseBrainConfig({ MIRA_VAULT_DIR: '/home/u/brain/' }, 'linux')).toEqual({ defaultOn: false, vaultDir: '/home/u/brain' })
    expect(() => parseBrainConfig({ MIRA_VAULT_DIR: 'brain' }, 'linux')).toThrow(ConfigError)
    // A POSIX path is not absolute for Windows, and the reverse: the platform argument decides, not the machine.
    expect(() => parseBrainConfig({ MIRA_VAULT_DIR: 'D:\\brain' }, 'linux')).toThrow(ConfigError)
  })
})

describe('parseJobsConfig', () => {
  it('switches on only with MIRA_JOBS and bounds the tick and the run time', () => {
    expect(parseJobsConfig({}, 'linux').defaultOn).toBe(false)
    expect(parseJobsConfig({ MIRA_JOBS: '1', JOBS_TICK_SECONDS: '5', JOBS_MAX_RUN_MINUTES: '120' }, 'linux')).toEqual({ defaultOn: true, tickMs: 5000, maxRunMs: 7_200_000 })
    expect(() => parseJobsConfig({ JOBS_TICK_SECONDS: '1' }, 'linux')).toThrow(ConfigError)
    expect(() => parseJobsConfig({ JOBS_MAX_RUN_MINUTES: '0' }, 'linux')).toThrow(ConfigError)
  })
})

describe('voice feature options: the test overrides obey the loopback rule too', () => {
  const deps = (env: Record<string, string> = {}) => ({ config: loadConfig(env, ctx) }) as unknown as FeatureDeps

  it('refuses a non-loopback ttsUrl or sttUrl with a message that names the option, not the value', () => {
    for (const bad of ['http://example.com', 'http://example.com:8000', 'http://127.0.0.2:8000', 'http://user:pw@127.0.0.1:8000', 'http://[::1]:8000', 'file:///etc/passwd', 'http://host.docker.internal:8000', '']) {
      expect(() => createVoiceFeature(deps(), { ttsUrl: bad }), bad).toThrow(/voice: the ttsUrl option must be a local address/)
      expect(() => createVoiceFeature(deps(), { sttUrl: bad }), bad).toThrow(/voice: the sttUrl option must be a local address/)
    }
    try {
      createVoiceFeature(deps(), { ttsUrl: 'http://secret-host.example.com' })
    } catch (err) {
      expect((err as Error).message).not.toContain('secret-host')
    }
  })

  it('accepts and normalises a loopback address; host.docker.internal only in container mode', () => {
    const f = createVoiceFeature(deps(), { ttsUrl: 'http://127.0.0.1:8123/', sttUrl: 'http://localhost:9000' })
    expect(f.config).toMatchObject({ ttsUrl: 'http://127.0.0.1:8123', sttUrl: 'http://localhost:9000' })
    expect(createVoiceFeature(deps({ MIRA_CONTAINER: '1' }), { ttsUrl: 'http://host.docker.internal:8000' }).config.ttsUrl).toBe('http://host.docker.internal:8000')
    expect(createVoiceFeature(deps()).config).toEqual(loadConfig({}, ctx).voice)
  })
})

describe('parseAvatarConfig', () => {
  it('is off unless MIRA_AVATAR says on (the room and Athena stay off by default)', () => {
    expect(parseAvatarConfig({}).defaultOn).toBe(false)
    expect(parseAvatarConfig({ MIRA_AVATAR: '0' }).defaultOn).toBe(false)
    for (const v of ['1', 'true', 'yes', 'on']) expect(parseAvatarConfig({ MIRA_AVATAR: v }).defaultOn).toBe(true)
  })
})
