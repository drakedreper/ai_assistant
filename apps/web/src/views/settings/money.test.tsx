import { buildSnapshot } from '@ai-assistant/shared/fixtures'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { fmtMoney, moneyToNumber, numberToMoney } from '../../lib/format'
import { moneyPulseDelta, moneyPulseStats } from '../today/Pulses'
import { MoneySectionView } from './components/MoneySection'
import { SECTIONS, toSection } from './ui'

/** Wave 0b (plan phase 3): the Money settings placeholder, and the currency fixes in the shared formatters and on Today. */

const snap = buildSnapshot(new Date('2026-11-30T10:00:00.000Z'))

function switches(html: string): string[] {
  return html.match(/<button[^>]*role="switch"[^>]*>/g) ?? []
}

describe('Settings, Money (placeholder)', () => {
  it('is in the navigation once, right after Integrations, and reachable by its friendly names', () => {
    expect(SECTIONS.filter((s) => s === 'money')).toHaveLength(1)
    expect(SECTIONS[SECTIONS.indexOf('integrations') + 1]).toBe('money')
    expect(toSection('money')).toBe('money')
    expect(toSection('atlas')).toBe('money')
    expect(toSection('finance')).toBe('money')
  })

  it('says it is not built, shows what the daemon reports, and every control is disabled', () => {
    const bare = renderToStaticMarkup(<MoneySectionView />)
    expect(bare).toContain('Not built yet (plan phase 3)')
    expect(bare).toContain('Not reported by this daemon: off.')
    expect(switches(bare)).toHaveLength(1)
    for (const s of switches(bare)) expect(s).toContain('disabled=""')

    const reported = renderToStaticMarkup(<MoneySectionView settings={{ enabled: false, state: 'atlas_open', atlasHomeOk: false, lastError: 'ATLAS_HOME must be an absolute folder path' }} />)
    expect(reported).toContain('Atlas.exe is open: close it to let Mira read Atlas')
    expect(reported).toContain('Not set up (ATLAS_HOME)')
    expect(reported).toContain('ATLAS_HOME must be an absolute folder path')
    expect(reported).toContain('Samples')
    for (const s of switches(reported)) expect(s).toContain('disabled=""')
  })

  it('renders the sample Settings as off', () => {
    const html = renderToStaticMarkup(<MoneySectionView settings={snap.settings.money} source={snap.finance.source} />)
    expect(html).toContain('aria-checked="false"')
    expect(html).toContain('Saved as off')
  })
})

describe('money formatting divides by the currency, never by a fixed 100', () => {
  it('moneyToNumber and numberToMoney', () => {
    expect(moneyToNumber({ amountMinor: '123456', currency: 'NOK' })).toBe(1234.56)
    expect(moneyToNumber({ amountMinor: '1234', currency: 'JPY' })).toBe(1234)
    expect(moneyToNumber({ amountMinor: '-1500', currency: 'KWD' })).toBe(-1.5)
    expect(numberToMoney(1234.567, 'NOK')).toEqual({ amountMinor: '123457', currency: 'NOK' })
    expect(numberToMoney(1234.4, 'JPY')).toEqual({ amountMinor: '1234', currency: 'JPY' })
  })

  it('fmtMoney shows a zero-decimal currency without decimals and keeps USD and NOK at two', () => {
    expect(fmtMoney({ amountMinor: '1234', currency: 'JPY' })).toMatch(/^JPY 1\D?234$/)
    expect(fmtMoney({ amountMinor: '123456', currency: 'NOK' })).toMatch(/^NOK 1\D?234\D56$/)
    expect(fmtMoney({ amountMinor: '-1200', currency: 'USD' })).toMatch(/^-\$12\D00$/)
  })
})

describe('Today, Money pulse: the change is in the net worth currency', () => {
  it('NOK net worth: the change line says NOK, never $', () => {
    const nok = (n: string) => ({ amountMinor: n, currency: 'NOK' })
    const finance = {
      ...snap.finance,
      baseCurrency: 'NOK',
      netWorth: [
        { date: '2026-10-01', assets: nok('100000'), liabilities: nok('0'), net: nok('100000'), netOnly: true },
        { date: '2026-11-01', assets: nok('150000'), liabilities: nok('0'), net: nok('150000'), netOnly: true },
      ],
    }
    const stats = moneyPulseStats(finance)
    expect(stats.currency).toBe('NOK')
    expect(stats.delta).toBe(500)
    const line = moneyPulseDelta(stats)
    expect(line).toMatch(/^NOK 500\D00 vs last month$/)
    expect(line).not.toContain('$')
  })

  it('the sample (USD) is unchanged', () => {
    expect(moneyPulseDelta(moneyPulseStats(snap.finance))).toMatch(/^\$[\d.,]+ vs last month$/)
  })
})
