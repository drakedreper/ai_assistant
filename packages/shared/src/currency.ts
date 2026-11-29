/**
 * How many minor-unit digits a currency has: 2 for USD, EUR and NOK, 0 for JPY and KRW, 3 for KWD. Money.amountMinor is
 * counted in these units, so every reader that turns amountMinor into a number (the web formatters, the mock finance
 * tools, the Atlas mapper) must divide by 10^minorDigits(currency), never by a fixed 100.
 *
 * A fixed ISO 4217 table, not Intl, so the daemon, the browser and the Atlas mapper always agree whatever the runtime's ICU
 * data says. An unknown or malformed code falls back to 2.
 */
const ZERO = new Set(['JPY', 'KRW', 'ISK', 'CLP', 'VND', 'UGX', 'XAF', 'XOF', 'PYG', 'RWF', 'KMF', 'GNF', 'DJF', 'BIF', 'VUV', 'XPF'])
const THREE = new Set(['KWD', 'BHD', 'OMR', 'JOD', 'TND', 'LYD', 'IQD'])

export function minorDigits(currency: string): number {
  const code = typeof currency === 'string' ? currency.trim().toUpperCase() : ''
  if (ZERO.has(code)) return 0
  if (THREE.has(code)) return 3
  return 2
}

/** amountMinor (a signed integer string) to a number in major units, using minorDigits(currency). NaN for a malformed amount. */
export function minorToMajor(amountMinor: string, currency: string): number {
  if (!/^-?\d+$/.test(amountMinor)) return Number.NaN
  return Number(amountMinor) / 10 ** minorDigits(currency)
}
