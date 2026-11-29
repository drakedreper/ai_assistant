import { useSyncExternalStore } from 'react'

/**
 * Light or dark. Light is the default; 'system' follows Windows. The choice is a property of this browser (localStorage),
 * applied as data-theme="dark" on <html> (styles.css holds both token sets). public/theme-init.js applies it before the
 * first paint; this module keeps it in step afterwards.
 */
export type ThemeChoice = 'light' | 'dark' | 'system'

const KEY = 'aia.theme'
const listeners = new Set<() => void>()

function read(): ThemeChoice {
  try {
    const t = localStorage.getItem(KEY)
    return t === 'dark' || t === 'system' ? t : 'light'
  } catch {
    return 'light'
  }
}

let choice: ThemeChoice = typeof window === 'undefined' ? 'light' : read()
const media = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : undefined

export function resolvedTheme(c: ThemeChoice = choice): 'light' | 'dark' {
  return c === 'dark' || (c === 'system' && media?.matches === true) ? 'dark' : 'light'
}

function apply(): void {
  if (typeof document === 'undefined') return
  if (resolvedTheme() === 'dark') document.documentElement.setAttribute('data-theme', 'dark')
  else document.documentElement.removeAttribute('data-theme')
  for (const l of [...listeners]) l()
}

media?.addEventListener?.('change', () => {
  if (choice === 'system') apply()
})

export function setTheme(next: ThemeChoice): void {
  choice = next
  try {
    localStorage.setItem(KEY, next)
  } catch {
    /* storage blocked: the choice lasts for this page */
  }
  apply()
}

/** light, then dark, then system, then light. */
export function nextTheme(c: ThemeChoice): ThemeChoice {
  return c === 'light' ? 'dark' : c === 'dark' ? 'system' : 'light'
}

export function useTheme(): { choice: ThemeChoice; resolved: 'light' | 'dark' } {
  const c = useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => choice,
    () => 'light' as ThemeChoice,
  )
  return { choice: c, resolved: resolvedTheme(c) }
}

if (typeof document !== 'undefined') apply()
