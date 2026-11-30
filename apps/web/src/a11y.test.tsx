import { readFileSync } from 'node:fs'
import { buildSnapshot } from '@ai-assistant/shared/fixtures'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer, MicButton } from './chat/Composer'
import { isActivatable } from './chat/voice'
import { Segmented, nextTabIndex, tabKeyAction } from './components/ui/Segmented'
import { VoiceAnnouncer } from './components/VoiceAnnouncer'
import { Rail } from './layout/Rail'
import { useStore } from './state/store'
import { Tip, tipNext, type TipState } from './views/money/components/Tip'
import { MoneyStatusBanner } from './views/money/components/MockBanner'
import { bannerModel } from './views/money/lib'
import { MailList } from './views/communication/MailList'
import { featureOnLabel, NavBadge } from './views/settings'
import { AccountErrors, SyncStatus } from './views/communication'

/**
 * The minimal WCAG 2.2 AA pass over the parts built in plan phases 3 to 6 (names, roles, keyboard, live regions, and the
 * contrast of the colour tokens). No testing-library or axe is installed, so these render to markup and read the CSS.
 */

const now = new Date('2026-11-30T10:00:00.000Z')
const initial = useStore.getState()

beforeEach(() => {
  // zustand renders its INITIAL state on the server; read the live one, so the state a test sets is what renders.
  vi.spyOn(React, 'useSyncExternalStore').mockImplementation((_subscribe, getSnapshot) => getSnapshot())
  useStore.setState({ ...initial, data: buildSnapshot(now), ready: true }, true)
})
afterEach(() => {
  vi.restoreAllMocks()
  useStore.setState(initial, true)
})

// ---------------------------------------------------------------- contrast of the tokens

type Rgba = [number, number, number, number]
const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const block = (re: RegExp): Record<string, string> => {
  const m = re.exec(css)
  if (!m?.[1]) throw new Error(`styles.css: block not found ${re}`)
  return Object.fromEntries([...m[1].matchAll(/--color-([\w-]+):\s*([^;]+);/g)].map((x) => [x[1]!, x[2]!.trim()]))
}
const light = block(/@theme \{([\s\S]*?)\n\}/)
const dark = { ...light, ...block(/:root\[data-theme='dark'\] \{([\s\S]*?)\n\}/) }
const rgba = (v: string): Rgba => {
  if (v.startsWith('#')) return [0, 2, 4].map((i) => parseInt(v.slice(1 + i, 3 + i), 16)).concat(1) as Rgba
  const m = /rgb\(([\d ]+)\/\s*([\d.]+)\)/.exec(v)
  const n = m![1]!.trim().split(/\s+/).map(Number)
  return [n[0]!, n[1]!, n[2]!, Number(m![2])]
}
const over = (f: Rgba, b: Rgba, a = f[3]): Rgba => [f[0] * a + b[0] * (1 - a), f[1] * a + b[1] * (1 - a), f[2] * a + b[2] * (1 - a), 1]
const lum = (c: Rgba): number => {
  const [r, g, b] = c.slice(0, 3).map((x) => {
    const s = x / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }) as [number, number, number]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const ratio = (a: Rgba, b: Rgba): number => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05)

/** Text in a hue, on the surfaces it sits on: the page, a card, a raised well, and a 12% or 15% wash of itself on page or card. */
function worstTextRatio(t: Record<string, string>, name: string): number {
  const fg = rgba(t[name]!)
  const canvas = rgba(t.canvas!)
  const surface = rgba(t.surface!)
  const raised = rgba(t.raised!)
  const grounds: Rgba[] = [canvas, surface, raised]
  // only the hues are ever drawn on a wash of themselves (badges, banners, tinted buttons); body text is not
  if (!['fg', 'muted', 'faint'].includes(name)) for (const g of [canvas, surface]) for (const a of [0.12, 0.15]) grounds.push(over(fg, g, a))
  return Math.min(...grounds.map((g) => ratio(fg, g)))
}

describe('colour tokens: text passes 4.5:1, form edges 3:1', () => {
  for (const [theme, t] of [['light', light], ['dark', dark]] as const) {
    for (const name of ['fg', 'muted', 'faint', 'mira', 'work', 'brain', 'life', 'money', 'world', 'comms', 'ok', 'warn', 'bad']) {
      it(`${theme}: ${name} text`, () => {
        expect(worstTextRatio(t, name)).toBeGreaterThanOrEqual(4.5)
      })
    }
    it(`${theme}: the form-field edge is at least 3:1 on every surface`, () => {
      const edge = rgba(t.edge!)
      for (const s of ['canvas', 'surface', 'raised']) {
        const ground = rgba(t[s]!)
        expect(ratio(over(edge, ground), ground)).toBeGreaterThanOrEqual(3)
      }
    })
  }
})

// ---------------------------------------------------------------- reduced motion

describe('reduced motion', () => {
  it('stops the Tailwind animation utilities the new spinners and dots use, not only the app classes', () => {
    const m = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(css)
    expect(m).not.toBeNull()
    for (const cls of ['.pulse-dot', '.fade-up', '.animate-spin', '.animate-bounce', '.animate-pulse']) expect(m![1]).toContain(cls)
    expect(m![1]).toContain('animation: none')
  })
})

// ---------------------------------------------------------------- names, roles, keyboard

describe('Segmented (the mail filter and the other tab strips)', () => {
  const options = [
    { value: 'a', label: 'Alpha' },
    { value: 'b', label: 'Beta' },
    { value: 'c', label: 'Gamma' },
  ]
  it('has one tab stop: the selected tab', () => {
    const html = renderToStaticMarkup(<Segmented value="b" onChange={() => undefined} options={options} ariaLabel="Filter" />)
    const tabs = html.match(/<button[^>]*role="tab"[^>]*>/g) ?? []
    expect(tabs).toHaveLength(3)
    expect(tabs.filter((t) => t.includes('tabindex="0"'))).toHaveLength(1)
    expect(tabs.filter((t) => t.includes('tabindex="-1"'))).toHaveLength(2)
    expect(tabs[1]).toContain('tabindex="0"')
    expect(html).toContain('aria-label="Filter"')
  })
  it('arrow keys, Home and End pick the next tab, wrapping', () => {
    expect(nextTabIndex('ArrowRight', 2, 3)).toBe(0)
    expect(nextTabIndex('ArrowLeft', 0, 3)).toBe(2)
    expect(nextTabIndex('Home', 1, 3)).toBe(0)
    expect(nextTabIndex('End', 1, 3)).toBe(2)
    expect(nextTabIndex('Enter', 1, 3)).toBeNull()
    expect(nextTabIndex('ArrowRight', 0, 0)).toBeNull()
  })
})

describe('the mic button', () => {
  it('keeps one stable name while it is held (the state is aria-pressed and a live status, not a new name)', () => {
    const d = buildSnapshot(now)
    useStore.setState({ data: { ...d, settings: { ...d.settings, voice: { enabled: true, tts: 'zonos', stt: 'whisper' } } }, micOn: false })
    const idle = renderToStaticMarkup(<MicButton />)
    useStore.setState({ micOn: true })
    const held = renderToStaticMarkup(<MicButton />)
    const name = (h: string): string | undefined => /aria-label="([^"]*)"/.exec(h)?.[1]
    expect(name(idle)).toBe('Hold to talk to Athena')
    expect(name(held)).toBe(name(idle))
    expect(idle).toContain('aria-pressed="false"')
    expect(held).toContain('aria-pressed="true"')
    expect(held).toContain('aria-keyshortcuts="Space"')
  })
})

describe('the rail', () => {
  it('says how many are waiting to a screen reader, not only in the painted badge', () => {
    const html = renderToStaticMarkup(<Rail />)
    const badged = [...html.matchAll(/<button[^>]*aria-describedby="(rail-badge-[a-z]+)"/g)].map((m) => m[1]!)
    expect(badged.length).toBeGreaterThan(0)
    for (const id of badged) expect(html).toMatch(new RegExp(`<span id="${id}" class="sr-only">\\d+ waiting</span>`))
    expect(html).not.toMatch(/<span class="absolute top-1 right-1[^>]*>/) // the painted number is hidden from the tree
  })
})

describe('the Money banner tooltips', () => {
  it('the two explanation badges can be reached with the keyboard', () => {
    const model = bannerModel({ state: 'live', atlasState: 'running' }, { enabled: true, state: 'running' }, true)
    const html = renderToStaticMarkup(<MoneyStatusBanner model={model} contractVersion="0.1" busy={null} error={null} onAction={() => undefined} />)
    const tips = html.match(/<span[^>]*aria-describedby=[^>]*>/g) ?? []
    expect(tips).toHaveLength(2)
    for (const t of tips) expect(t).toContain('tabindex="0"')
  })
})

describe('the mail list', () => {
  it('the unread dot has a role, so its label is read', () => {
    const html = renderToStaticMarkup(<MailList filter="all" onFilter={() => undefined} selected={null} onSelect={() => undefined} />)
    const dots = html.match(/<span[^>]*aria-label="Unread"[^>]*>/g) ?? []
    expect(dots.length).toBeGreaterThan(0)
    for (const d of dots) expect(d).toContain('role="img"')
  })
})

describe('the Settings navigation', () => {
  it('says on or off from the real switch, not "off" for ever', () => {
    expect(featureOnLabel(true)).toBe('on')
    expect(featureOnLabel(false)).toBe('off')
    expect(featureOnLabel(undefined)).toBe('off')
  })
})

// ---------------------------------------------------------------- review follow-ups

describe('Segmented keys follow the focused tab', () => {
  it('automatic activation selects the tab it moves to, from the focused tab, not the selected one', () => {
    expect(tabKeyAction('ArrowRight', 1, 3, false)).toEqual({ focus: 2, select: true })
    // two quick presses with a slow onChange: the focus (not the stale selection) decides the next tab
    expect(tabKeyAction('ArrowRight', 2, 3, false)).toEqual({ focus: 0, select: true })
  })
  it('manual activation moves focus only (no terminal attached, no setting saved by an arrow)', () => {
    expect(tabKeyAction('ArrowLeft', 0, 3, true)).toEqual({ focus: 2, select: false })
    expect(tabKeyAction('End', 0, 3, true)).toEqual({ focus: 2, select: false })
    expect(tabKeyAction('Enter', 0, 3, true)).toBeNull()
  })
  it('the Work sections and the Voice provider strips are manual', () => {
    for (const f of ['views/work/index.tsx', 'views/settings/components/PersonaSection.tsx']) {
      const src = readFileSync(new URL(`./${f}`, import.meta.url), 'utf8')
      expect(src).toMatch(/ariaLabel="(Work sections|Voice provider)"\r?\n\s+manual\r?\n/)
    }
  })
})

describe('Money: the runway info icon is one tab stop', () => {
  it('is not wrapped in a second focusable span', () => {
    const src = readFileSync(new URL('./views/money/components/IndependenceCard.tsx', import.meta.url), 'utf8')
    expect(src).not.toMatch(/<Tip focusable/)
  })
})

describe('Communication announcements', () => {
  it('a failed account is an alert naming the account', () => {
    const html = renderToStaticMarkup(<AccountErrors accounts={[{ provider: 'google', state: 'error', error: 'token expired' }, { provider: 'microsoft', state: 'connected' }]} />)
    expect(html).toContain('role="alert"')
    expect(html).toContain('Gmail: token expired')
    expect(html).not.toContain('Outlook')
    expect(renderToStaticMarkup(<AccountErrors accounts={[{ provider: 'google', state: 'connected' }]} />)).toBe('')
  })
  it('a running sync is announced in a status region, and an idle one says nothing', () => {
    expect(renderToStaticMarkup(<SyncStatus busy />)).toMatch(/role="status"[^>]*>Syncing your mail</)
    expect(renderToStaticMarkup(<SyncStatus busy={false} />)).toMatch(/role="status"[^>]*><\/span>/)
  })
})

describe('Settings navigation badges', () => {
  it('render on for an enabled feature and off for a disabled one', () => {
    const d = buildSnapshot(now)
    const set = (v: boolean): void =>
      useStore.setState({ data: { ...d, settings: { ...d.settings, voice: { enabled: v, tts: 'zonos', stt: 'whisper' } } } })
    set(true)
    expect(renderToStaticMarkup(<NavBadge id="voice" />)).toContain('>on<')
    set(false)
    expect(renderToStaticMarkup(<NavBadge id="voice" />)).toContain('>off<')
  })
})

describe('contrast fixes that are easy to undo', () => {
  it('Claude lanes that are off are not dimmed (dimming drops the text under 4.5:1)', () => {
    const src = readFileSync(new URL('./views/settings/components/ClaudeSection.tsx', import.meta.url), 'utf8')
    expect(src).not.toMatch(/opacity-\d+/)
  })
  it('the composer shows focus with the 3:1 edge token, a border and a ring on its container', () => {
    const html = renderToStaticMarkup(<Composer />)
    expect(html).toContain('border-edge')
    expect(html).toContain('focus-within:border-mira')
    expect(html).toContain('focus-within:ring-2')
  })
})

describe('the mic button takes the Space shortcut, other controls keep Space', () => {
  const el = (tagName: string, attrs: Record<string, string> = {}) => ({ tagName, getAttribute: (n: string) => attrs[n] ?? null }) as unknown as EventTarget
  it('a focused button, tab, switch or link activates normally', () => {
    expect(isActivatable(el('BUTTON'))).toBe(true)
    expect(isActivatable(el('DIV', { role: 'tab' }))).toBe(true)
    expect(isActivatable(el('BUTTON', { role: 'switch' }))).toBe(true)
    expect(isActivatable(el('A'))).toBe(true)
  })
  it('the page body, the room and the mic button itself are not', () => {
    expect(isActivatable(el('BODY'))).toBe(false)
    expect(isActivatable(el('DIV'))).toBe(false)
    expect(isActivatable(el('BUTTON', { 'data-ptt': 'true' }))).toBe(false)
    expect(isActivatable(null)).toBe(false)
  })
  it('the mic button carries the marker', () => {
    expect(renderToStaticMarkup(<MicButton />)).toContain('data-ptt="true"')
  })
})

describe('the voice live region', () => {
  const region = (): string => /<div[^>]*data-testid="voice-announcer"[^>]*>([^<]*)<\/div>/.exec(renderToStaticMarkup(<VoiceAnnouncer />))?.[1] ?? 'MISSING'

  it('is one persistent polite status node whose text follows the voice state', () => {
    const html = renderToStaticMarkup(<VoiceAnnouncer />)
    expect(html).toMatch(/role="status"[^>]*aria-live="polite"|aria-live="polite"[^>]*role="status"/)
    expect(html).toContain('sr-only')
    expect(region()).toBe('')
    useStore.setState({ micOn: true })
    expect(region()).toBe('Listening')
    useStore.setState({ micOn: false, voiceLive: { state: 'transcribing' } })
    expect(region()).toBe('Transcribing')
    useStore.setState({ voiceLive: { state: 'idle' }, assistantState: 'speaking' })
    expect(region()).toBe('Speaking')
    useStore.setState({ voiceLive: { state: 'error', detail: 'The microphone is blocked.' }, assistantState: 'idle' })
    expect(region()).toBe('The microphone is blocked.')
    useStore.setState({ voiceLive: { state: 'idle' } })
    expect(region()).toBe('')
  })

  it('the visible strips are not live regions of their own (no double announcement)', () => {
    for (const f of ['chat/Composer.tsx', 'room/RoomHud.tsx']) {
      const src = readFileSync(new URL(`./${f}`, import.meta.url), 'utf8')
      expect(src, f).not.toMatch(/role="(status|alert)"[^>]*data-voice-phase|data-voice-phase[^>]*role="(status|alert)"/)
    }
  })
})

describe('Tip (WCAG 1.4.13)', () => {
  it('Escape dismisses it while hovered or focused, and it stays dismissed until pointer and focus have both left', () => {
    let s: TipState = { hover: false, focus: false, dismissed: false }
    expect(tipNext(s, 'escape').dismissed).toBe(false) // nothing showing: nothing to dismiss
    s = tipNext(s, 'enter')
    expect(s).toEqual({ hover: true, focus: false, dismissed: false }) // stays open while hovered
    s = tipNext(s, 'escape')
    expect(s.dismissed).toBe(true)
    expect(s.hover).toBe(true) // focus is not touched
    s = tipNext(s, 'focus')
    s = tipNext(s, 'leave')
    expect(s.dismissed).toBe(true) // focus is still inside
    s = tipNext(s, 'blur')
    expect(s.dismissed).toBe(false)
    expect(tipNext(s, 'focus')).toEqual({ hover: false, focus: true, dismissed: false })
  })

  it('markup: shown on hover and focus, the pointer may move onto it, and Escape handling is wired', () => {
    const html = renderToStaticMarkup(<Tip text="Why">x</Tip>)
    expect(html).toContain('group-hover/tip:opacity-100')
    expect(html).toContain('group-hover/tip:pointer-events-auto')
    expect(html).toContain('role="tooltip"')
    const src = readFileSync(new URL('./views/money/components/Tip.tsx', import.meta.url), 'utf8')
    expect(src).toMatch(/e\.key === 'Escape'/)
    expect(src).toMatch(/!st\.dismissed && TIP_SHOWN/)
  })
})
