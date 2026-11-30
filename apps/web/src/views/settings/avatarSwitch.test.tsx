import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AvatarSwitchView } from './components/AvatarSwitch'

/** "Show Athena in her room": off by default, usable only against the daemon. */

const switches = (html: string): string[] => html.match(/<button[^>]*role="switch"[^>]*>/g) ?? []

describe('AvatarSwitchView', () => {
  it('in the mockup: off and disabled', () => {
    const sw = switches(renderToStaticMarkup(<AvatarSwitchView />))
    expect(sw).toHaveLength(1)
    expect(sw[0]).toContain('aria-label="Show Athena in her room"')
    expect(sw[0]).toContain('aria-checked="false"')
    expect(sw[0]).toContain('disabled=""')
  })

  it('against a daemon that reports nothing yet: off, and the switch can turn it on', () => {
    const sw = switches(renderToStaticMarkup(<AvatarSwitchView canEdit />))[0]!
    expect(sw).toContain('aria-checked="false"')
    expect(sw).not.toContain('disabled=""')
  })

  it('against the daemon with the avatar on: checked', () => {
    const sw = switches(renderToStaticMarkup(<AvatarSwitchView canEdit settings={{ enabled: true }} />))[0]!
    expect(sw).toContain('aria-checked="true"')
  })
})
