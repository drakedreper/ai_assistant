import type { AppNotification } from '@ai-assistant/shared'
import { buildSnapshot } from '@ai-assistant/shared/fixtures'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useStore } from '../state/store'
import { Shell } from './Shell'

// The shell's other parts use browser-only hooks (useSyncExternalStore without a server snapshot, three.js); they are
// stubbed so the shell itself, and the real <Notifications />, render on the server.
vi.mock('./ConnectionBanner', () => ({ ConnectionBanner: () => null, useLinkDown: () => false }))
vi.mock('./HerSpace', () => ({ HerSpace: () => null, MiniDock: () => null }))
vi.mock('./Rail', () => ({ Rail: () => null }))
vi.mock('./TopBar', () => ({ TopBar: () => null }))
vi.mock('./CommandPalette', () => ({ CommandPalette: () => null }))
vi.mock('./ViewBoundary', () => ({ ViewBoundary: ({ children }: { children: React.ReactNode }) => <div data-testid="view-boundary">{children}</div> }))
vi.mock('../views/settings', () => ({ SettingsView: () => null }))

/** Integrator wiring (Wave 1, batch 2): the shell mounts the toast stack once, and it draws nothing while nothing waits. */

const ts = new Date('2026-11-30T10:00:00.000Z')
const initial = useStore.getState()
const toast = (id: string, title: string): AppNotification => ({ id, priority: 'P0', title, area: 'comms', at: ts.toISOString() })

beforeEach(() => {
  // zustand renders its INITIAL state on the server; read the live one, so the state a test sets is what renders.
  vi.spyOn(React, 'useSyncExternalStore').mockImplementation((_subscribe, getSnapshot) => getSnapshot())
  useStore.setState({ ...initial, data: buildSnapshot(ts), ready: true, view: 'settings', roomMode: 'mini' }, true)
})
afterEach(() => {
  vi.restoreAllMocks()
  useStore.setState(initial, true)
})

const count = (html: string, needle: string): number => html.split(needle).length - 1

describe('Shell: notifications', () => {
  it('renders no toast stack while there are no notifications', () => {
    expect(useStore.getState().toasts).toEqual([])
    const html = renderToStaticMarkup(<Shell />)
    expect(html).not.toContain('data-testid="toasts"')
  })

  it('wraps the view stage in the load-failure boundary, so a failed chunk cannot unmount the shell', () => {
    expect(count(renderToStaticMarkup(<Shell />), 'data-testid="view-boundary"')).toBe(1)
  })

  it('draws a raised toast exactly once', () => {
    useStore.setState({ toasts: [toast('n1', 'Canary-toast-title-7Q')] })
    const html = renderToStaticMarkup(<Shell />)
    expect(count(html, 'data-testid="toasts"')).toBe(1)
    expect(count(html, 'Canary-toast-title-7Q')).toBe(1)
  })
})
