import type { WeatherNow, WorldLocation } from '@ai-assistant/shared'
import { FetchError, fetchJson, type FetchLike } from './fetch'

/**
 * Open-Meteo (https://open-meteo.com): free, no key, no account. Data under CC BY 4.0, so the attribution below is shown
 * on the weather card. Two calls only: the place search (the city name the user types) and the forecast (the chosen
 * place's coordinates). Nothing else about the user goes with either.
 */
export const OPEN_METEO_ATTRIBUTION = 'Weather data by Open-Meteo.com (CC BY 4.0)'
const GEOCODE_URL = 'https://geocoding-api.open-meteo.com/v1/search'
const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast'

type Condition = WeatherNow['condition']

/** WMO weather interpretation codes (Open-Meteo's `weather_code`) folded into the six conditions the UI draws. */
export function wmoToCondition(code: number): Condition {
  if (code === 0 || code === 1) return 'clear'
  if (code === 2 || code === 3) return 'cloudy'
  if (code === 45 || code === 48) return 'fog'
  if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) return 'rain'
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow'
  if (code >= 95 && code <= 99) return 'storm'
  return 'cloudy'
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined)
const obj = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

/** Places matching what the user typed, best first. The typed text is the only thing sent. */
export async function searchPlaces(fetchFn: FetchLike, query: string, count = 6): Promise<WorldLocation[]> {
  const q = query.trim().slice(0, 100)
  if (q.length < 2) return []
  const url = `${GEOCODE_URL}?name=${encodeURIComponent(q)}&count=${count}&language=en&format=json`
  const data = obj(await fetchJson(fetchFn, url))
  const out: WorldLocation[] = []
  for (const r of arr(data.results)) {
    const o = obj(r)
    const name = str(o.name)
    const latitude = num(o.latitude)
    const longitude = num(o.longitude)
    if (!name || latitude === undefined || longitude === undefined) continue
    if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) continue
    const admin = str(o.admin1)
    const country = str(o.country)
    const timezone = str(o.timezone)
    out.push({
      name: name.slice(0, 120),
      ...(admin && admin !== name ? { admin: admin.slice(0, 120) } : {}),
      ...(country ? { country: country.slice(0, 80) } : {}),
      latitude,
      longitude,
      ...(timezone ? { timezone: timezone.slice(0, 64) } : {}),
    })
  }
  return out
}

/** "2026-11-29T08:41" -> "08:41" (Open-Meteo already gives local time with timezone=auto). */
function clock(iso: unknown): string {
  const s = str(iso)
  const m = s ? /T(\d{2}:\d{2})/.exec(s) : null
  return m?.[1] ?? '--:--'
}

/** One-line place label: "Oslo, Norway" or "Paris, Texas, United States". */
export function placeLabel(loc: WorldLocation): string {
  return [loc.name, loc.admin, loc.country].filter((p): p is string => !!p).join(', ')
}

/** The current weather and the next five days for one place. */
export async function fetchForecast(fetchFn: FetchLike, loc: WorldLocation): Promise<WeatherNow> {
  const params = new URLSearchParams({
    latitude: loc.latitude.toFixed(4),
    longitude: loc.longitude.toFixed(4),
    current: 'temperature_2m,apparent_temperature,is_day,weather_code,wind_speed_10m',
    daily: 'weather_code,temperature_2m_max,temperature_2m_min,sunrise,sunset,precipitation_probability_max',
    timezone: loc.timezone ?? 'auto',
    forecast_days: '6',
    wind_speed_unit: 'kmh',
  })
  const data = obj(await fetchJson(fetchFn, `${FORECAST_URL}?${params.toString()}`))
  const cur = obj(data.current)
  const daily = obj(data.daily)
  const tempC = num(cur.temperature_2m)
  const code = num(cur.weather_code)
  if (tempC === undefined || code === undefined) throw new FetchError('The weather service sent a forecast without the current temperature')

  const days = arr(daily.time)
  const codes = arr(daily.weather_code)
  const highs = arr(daily.temperature_2m_max)
  const lows = arr(daily.temperature_2m_min)
  const precip = arr(daily.precipitation_probability_max)
  const next: NonNullable<WeatherNow['daily']> = []
  for (let i = 1; i < days.length && next.length < 5; i++) {
    const date = str(days[i])
    const c = num(codes[i])
    const hi = num(highs[i])
    const lo = num(lows[i])
    if (!date || c === undefined || hi === undefined || lo === undefined) continue
    next.push({ date, condition: wmoToCondition(c), highC: Math.round(hi), lowC: Math.round(lo) })
  }

  const feels = num(cur.apparent_temperature)
  const wind = num(cur.wind_speed_10m)
  const rainPct = num(precip[0])
  return {
    location: placeLabel(loc),
    tempC: Math.round(tempC * 10) / 10,
    condition: wmoToCondition(code),
    isDay: num(cur.is_day) !== 0,
    highC: Math.round(num(highs[0]) ?? tempC),
    lowC: Math.round(num(lows[0]) ?? tempC),
    sunrise: clock(arr(daily.sunrise)[0]),
    sunset: clock(arr(daily.sunset)[0]),
    attribution: OPEN_METEO_ATTRIBUTION,
    ...(feels !== undefined ? { feelsLikeC: Math.round(feels) } : {}),
    ...(wind !== undefined ? { windKph: Math.round(wind) } : {}),
    ...(rainPct !== undefined ? { precipPct: Math.round(rainPct) } : {}),
    ...(next.length > 0 ? { daily: next } : {}),
  }
}
