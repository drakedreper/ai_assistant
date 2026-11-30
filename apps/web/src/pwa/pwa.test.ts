import { readFileSync } from 'node:fs'
import { inflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { ICONS, iconPng, renderIcon } from './icons'
import { shouldRegisterServiceWorker, type RegisterEnv } from './register'

const webRoot = new URL('../../', import.meta.url)
const manifest = JSON.parse(readFileSync(new URL('public/manifest.webmanifest', webRoot), 'utf8')) as {
  name: string
  short_name: string
  start_url: string
  scope: string
  display: string
  theme_color: string
  background_color: string
  icons: Array<{ src: string; sizes: string; type: string; purpose: string }>
}
const styles = readFileSync(new URL('src/styles.css', webRoot), 'utf8')
const indexHtml = readFileSync(new URL('index.html', webRoot), 'utf8')

/** A light theme token from the @theme block of styles.css (the dark values live under :root[data-theme='dark']). */
function lightToken(name: string): string {
  const root = /@theme\s*\{([\s\S]*?)\}/.exec(styles)?.[1] ?? ''
  return new RegExp(`--${name}:\\s*([^;]+);`).exec(root)?.[1]?.trim() ?? ''
}

describe('web app manifest', () => {
  it('is the installable Athena app on this origin, standalone, scoped to /', () => {
    expect(manifest.name).toBe('Athena')
    expect(manifest.short_name.length).toBeGreaterThan(0)
    expect(manifest.short_name.length).toBeLessThanOrEqual(12)
    expect(manifest.start_url).toBe('/')
    expect(manifest.scope).toBe('/')
    expect(manifest.display).toBe('standalone')
  })

  it('takes its colours from the light theme tokens', () => {
    expect(manifest.background_color).toBe(lightToken('color-canvas'))
    expect(manifest.theme_color).toBe(lightToken('color-surface'))
    expect(indexHtml).toContain(`<meta name="theme-color" content="${manifest.theme_color}" />`)
  })

  it('lists 192 and 512 icons plus a maskable one, each one the build draws', () => {
    const sizes = manifest.icons.map((i) => `${i.sizes}/${i.purpose}`)
    expect(sizes).toEqual(expect.arrayContaining(['192x192/any', '512x512/any', '512x512/maskable']))
    for (const icon of manifest.icons) {
      expect(icon.type).toBe('image/png')
      const spec = ICONS.find((s) => `/${s.file}` === icon.src)
      expect(spec, icon.src).toBeDefined()
      expect(`${spec?.size}x${spec?.size}`).toBe(icon.sizes)
      expect(spec?.maskable).toBe(icon.purpose === 'maskable')
    }
  })

  it('gives the page the same name, so the app window title says Athena like the taskbar', () => {
    expect(indexHtml).toContain(`<title>${manifest.name}</title>`)
  })

  it('is linked from index.html', () => {
    expect(indexHtml).toContain('<link rel="manifest" href="/manifest.webmanifest" />')
  })
})

describe('icons', () => {
  it('are valid PNGs of the right size', () => {
    for (const spec of ICONS) {
      const png = iconPng(spec)
      expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      expect(png.subarray(12, 16).toString('ascii')).toBe('IHDR')
      expect(png.readUInt32BE(16)).toBe(spec.size)
      expect(png.readUInt32BE(20)).toBe(spec.size)
      // The pixel data inflates to exactly one filter byte plus RGBA per row.
      const idatAt = png.indexOf('IDAT')
      const len = png.readUInt32BE(idatAt - 4)
      expect(inflateSync(png.subarray(idatAt + 4, idatAt + 4 + len)).length).toBe((spec.size * 4 + 1) * spec.size)
    }
  })

  it('a maskable icon is opaque edge to edge; the regular ones have transparent corners and an opaque centre', () => {
    for (const spec of ICONS) {
      const px = renderIcon(spec)
      const alphaAt = (x: number, y: number) => px[(y * spec.size + x) * 4 + 3]
      const mid = Math.floor(spec.size / 2)
      expect(alphaAt(mid, mid)).toBe(255)
      expect(alphaAt(0, 0)).toBe(spec.maskable ? 255 : 0)
    }
  })
})

describe('service worker registration', () => {
  const daemon: RegisterEnv = { prod: true, buildMode: 'production', apiMode: 'daemon', protocol: 'http:', hostname: '127.0.0.1', hasServiceWorker: true }

  it('registers in a production build served by the daemon, on either loopback name', () => {
    expect(shouldRegisterServiceWorker(daemon)).toBe(true)
    expect(shouldRegisterServiceWorker({ ...daemon, hostname: 'localhost' })).toBe(true)
  })

  it('never in the Vite dev server, the single-file mockup, the fixtures, another host or protocol', () => {
    expect(shouldRegisterServiceWorker({ ...daemon, prod: false })).toBe(false)
    expect(shouldRegisterServiceWorker({ ...daemon, buildMode: 'single' })).toBe(false)
    expect(shouldRegisterServiceWorker({ ...daemon, apiMode: 'fixtures' })).toBe(false)
    expect(shouldRegisterServiceWorker({ ...daemon, hostname: '192.168.1.5' })).toBe(false)
    expect(shouldRegisterServiceWorker({ ...daemon, protocol: 'file:' })).toBe(false)
    expect(shouldRegisterServiceWorker({ ...daemon, hasServiceWorker: false })).toBe(false)
  })
})
