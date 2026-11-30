import { DaemonRoutes, VoiceRoutes, VoiceSpeakersResponse, VoiceStatus } from '@ai-assistant/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { zonosPanelUrl } from '../src/voice/feature'
import { fakeZonosHandler } from '../src/voice/testing'
import { makeDaemon, type TestDaemon } from './helpers'

/**
 * Settings, Voice links to ZONOS3's own voice panel. The voice status only says that a panel exists (it never carries a
 * model server's URL or port: voice.ws.blind.test.ts); the link goes through a redirect to the configured server's home page.
 */

const open: TestDaemon[] = []
afterEach(async () => {
  for (const d of open.splice(0)) await d.cleanup()
})

describe('the ZONOS3 voice panel', () => {
  it('is the home page of the configured server, nothing else', () => {
    expect(zonosPanelUrl('http://127.0.0.1:1919')).toBe('http://127.0.0.1:1919/')
    expect(zonosPanelUrl('http://127.0.0.1:1919/v2/')).toBe('http://127.0.0.1:1919/')
    expect(zonosPanelUrl('file:///C:/x')).toBeUndefined()
    expect(zonosPanelUrl('not a url')).toBeUndefined()
  })

  it('voice on with ZONOS3: the status says panel (no address) and the route redirects to the server home page', async () => {
    const d = await makeDaemon({ voice: { enabled: true, fakeTts: true } })
    open.push(d)
    const res = await d.call(VoiceRoutes.voice)
    const text = await res.text()
    expect(VoiceStatus.parse(JSON.parse(text)).tts.panel).toBe(true)
    expect(text).not.toMatch(/https?:\/\//)
    const r = await d.call(VoiceRoutes.voicePanel, { redirect: 'manual' } as never)
    expect(r.status).toBe(302)
    expect(r.headers.get('location')).toBe(`${new URL(d.fakeTts!.url).origin}/`)
  })

  it('the redirect target never comes from the request', async () => {
    const d = await makeDaemon({ voice: { enabled: true, fakeTts: true } })
    open.push(d)
    const r = await d.call(`${VoiceRoutes.voicePanel}?to=http://evil.example/`, { redirect: 'manual' } as never)
    expect(r.headers.get('location')).toBe(`${new URL(d.fakeTts!.url).origin}/`)
  })

  it('no panel when the voice is not ZONOS3, or no speech server is configured', async () => {
    const d = await makeDaemon({ voice: { enabled: true, fakeTts: true } })
    open.push(d)
    expect((await d.call(VoiceRoutes.voiceSettings, { method: 'PUT', json: { tts: 'off' } })).status).toBe(200)
    expect(VoiceStatus.parse(await (await d.call(VoiceRoutes.voice)).json()).tts.panel).toBeUndefined()
    expect((await d.call(VoiceRoutes.voicePanel, { redirect: 'manual' } as never)).status).toBe(404)
    const bare = await makeDaemon({ voice: { enabled: true } })
    open.push(bare)
    expect(VoiceStatus.parse(await (await bare.call(VoiceRoutes.voice)).json()).tts.panel).toBeUndefined()
    expect((await bare.call(VoiceRoutes.voicePanel, { redirect: 'manual' } as never)).status).toBe(404)
  })

  it('needs the signed-in cookie like every /api route', async () => {
    const d = await makeDaemon({ voice: { enabled: true, fakeTts: true } })
    open.push(d)
    const r = await d.call(VoiceRoutes.voicePanel, { cookie: false, redirect: 'manual' } as never)
    expect(r.status).toBe(401)
  })
})

describe('choosing her ZONOS3 voice', () => {
  it('lists the server voices (ids and names, no address) and which one she uses; the persona choice changes it', async () => {
    const d = await makeDaemon({ voice: { enabled: true, fakeTts: fakeZonosHandler() as never } })
    open.push(d)
    const res = await d.call(VoiceRoutes.voiceSpeakers)
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toMatch(/https?:\/\//)
    const first = VoiceSpeakersResponse.parse(JSON.parse(text))
    expect(first.speakers.map((s) => s.label)).toEqual(['Imogen', 'Savannah'])
    expect(first.current).toBe('spk-imogen') // nothing chosen yet: the server's first voice
    const persona = (await (await d.call('/api/snapshot')).json()) as { settings: { persona: { voice: Record<string, unknown> } } }
    const put = await d.call(DaemonRoutes.persona, { method: 'PUT', json: { voice: { ...persona.settings.persona.voice, zonosVoice: 'spk-savannah' } } })
    expect(put.status).toBe(200)
    const after = VoiceSpeakersResponse.parse(await (await d.call(VoiceRoutes.voiceSpeakers)).json())
    expect(after.current).toBe('spk-savannah')
  })

  it('404 while ZONOS3 is not her voice', async () => {
    const d = await makeDaemon({ voice: { enabled: true, fakeTts: fakeZonosHandler() as never } })
    open.push(d)
    expect((await d.call(VoiceRoutes.voiceSettings, { method: 'PUT', json: { tts: 'off' } })).status).toBe(200)
    expect((await d.call(VoiceRoutes.voiceSpeakers)).status).toBe(404)
  })
})
