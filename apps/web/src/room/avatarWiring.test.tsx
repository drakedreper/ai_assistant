import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { buildSnapshot } from '@ai-assistant/shared/fixtures'
import type { Snapshot } from '@ai-assistant/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { useStore } from '../state/store'
import { avatarEnabled } from './vrm/LazyCharacter'

/**
 * Wave 1 wiring (p4-web): the Room draws her through the lazy avatar, which keeps the diorama figure and makes no request
 * until the avatar is switched on (its own switch, not voice). No jsdom or react-three-fiber renderer is in the repo, so the RoomScene line is checked in
 * its source and the switch (the selector useAvatarEnabled reads) against the real store.
 */

const roomScene = readFileSync(fileURLToPath(new URL('./RoomScene.tsx', import.meta.url)), 'utf8')

const withSettings = (patch: { voice?: { enabled: boolean }; avatar?: { enabled: boolean } }): Snapshot => {
  const s = buildSnapshot(new Date('2026-11-30T10:00:00.000Z'))
  return { ...s, settings: { ...s.settings, ...patch } } as unknown as Snapshot
}

afterEach(() => useStore.setState({ data: null }))

describe('the Room draws her through the lazy avatar', () => {
  it('RoomScene renders <AvatarCharacter>, never the bare diorama <Character>', () => {
    expect(roomScene).toMatch(/import \{ AvatarCharacter(, useAvatarEnabled)? \} from '\.\/vrm\/LazyCharacter'/)
    expect(roomScene).toMatch(/<AvatarCharacter\s/)
    expect(roomScene).not.toMatch(/<Character\s/)
  })

  it('the avatar is off without a snapshot and without the switch; on only while settings.avatar.enabled is true, whatever voice says', () => {
    expect(avatarEnabled(useStore.getState())).toBe(false)
    useStore.setState({ data: withSettings({}) })
    expect(avatarEnabled(useStore.getState())).toBe(false)
    useStore.setState({ data: withSettings({ avatar: { enabled: false } }) })
    expect(avatarEnabled(useStore.getState())).toBe(false)
    useStore.setState({ data: withSettings({ avatar: { enabled: true } }) })
    expect(avatarEnabled(useStore.getState())).toBe(true)
    // independent of voice: voice on does not show her, voice off does not hide her
    useStore.setState({ data: withSettings({ voice: { enabled: true } }) })
    expect(avatarEnabled(useStore.getState())).toBe(false)
    useStore.setState({ data: withSettings({ voice: { enabled: false }, avatar: { enabled: true } }) })
    expect(avatarEnabled(useStore.getState())).toBe(true)
  })
})
