import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { buildSnapshot } from '@ai-assistant/shared/fixtures'
import type { Snapshot } from '@ai-assistant/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { useStore } from '../state/store'
import { avatarEnabled } from './vrm/LazyCharacter'

/**
 * Wave 1 wiring (p4-web): the Room draws her through the lazy avatar, which keeps the diorama figure and makes no request
 * until voice is switched on. No jsdom or react-three-fiber renderer is in the repo, so the RoomScene line is checked in
 * its source and the switch (the selector useAvatarEnabled reads) against the real store.
 */

const roomScene = readFileSync(fileURLToPath(new URL('./RoomScene.tsx', import.meta.url)), 'utf8')

const withVoice = (voice: Snapshot['voice'] | undefined): Snapshot => {
  const s = buildSnapshot(new Date('2026-11-30T10:00:00.000Z'))
  const { voice: _drop, ...rest } = s as Snapshot & { voice?: unknown }
  return (voice === undefined ? rest : { ...rest, voice }) as Snapshot
}

afterEach(() => useStore.setState({ data: null }))

describe('the Room draws her through the lazy avatar', () => {
  it('RoomScene renders <AvatarCharacter>, never the bare diorama <Character>', () => {
    expect(roomScene).toMatch(/import \{ AvatarCharacter(, useAvatarEnabled)? \} from '\.\/vrm\/LazyCharacter'/)
    expect(roomScene).toMatch(/<AvatarCharacter\s/)
    expect(roomScene).not.toMatch(/<Character\s/)
  })

  it('the avatar is off without a snapshot, without voice, and with voice switched off; on only while voice is on', () => {
    expect(avatarEnabled(useStore.getState())).toBe(false)
    useStore.setState({ data: withVoice(undefined) })
    expect(avatarEnabled(useStore.getState())).toBe(false)
    const voiceOn = { enabled: true } as unknown as NonNullable<Snapshot['voice']>
    const voiceOff = { enabled: false } as unknown as NonNullable<Snapshot['voice']>
    useStore.setState({ data: withVoice(voiceOff) })
    expect(avatarEnabled(useStore.getState())).toBe(false)
    useStore.setState({ data: withVoice(voiceOn) })
    expect(avatarEnabled(useStore.getState())).toBe(true)
  })
})
