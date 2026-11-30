import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig, type Plugin } from 'vite'
import { viteSingleFile } from 'vite-plugin-singlefile'
import { ICONS, iconPng } from './src/pwa/icons'

// The local daemon (apps/daemon). In development the browser talks to the Vite server only and Vite forwards /api and
// /ws, so the app, the REST calls, the WebSocket and the daemon's session cookie are all one origin (the daemon sends
// no CORS headers on purpose). Override with DAEMON_URL, e.g. `set DAEMON_URL=http://127.0.0.1:7500` (cmd) or
// `$env:DAEMON_URL = 'http://127.0.0.1:7500'` (PowerShell). /hooks is not proxied: Claude Code talks to the daemon directly.
const DAEMON_URL = (process.env.DAEMON_URL ?? '').trim() || 'http://127.0.0.1:7421'

// The installable app's icons (public/manifest.webmanifest lists them): drawn in code at build time, never committed.
function pwaIcons(): Plugin {
  return {
    name: 'athena-pwa-icons',
    apply: 'build',
    generateBundle() {
      for (const spec of ICONS) this.emitFile({ type: 'asset', fileName: spec.file, source: iconPng(spec) })
    },
  }
}

// `vite build --mode single` produces one self-contained index.html (a clickable copy of the mockup).
// A mode flag instead of an env var keeps the script working in PowerShell and cmd on Windows.
export default defineConfig(({ mode }) => ({
  plugins: [react(), tailwindcss(), pwaIcons(), ...(mode === 'single' ? [viteSingleFile()] : [])],
  resolve: { dedupe: ['react', 'react-dom', 'three'] },
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      // changeOrigin rewrites Host to the daemon's own (it only accepts 127.0.0.1:PORT and localhost:PORT).
      // The browser's Origin (http://127.0.0.1:5173) passes through; the daemon allows it as a dev origin.
      '/api': { target: DAEMON_URL, changeOrigin: true },
      '/ws': { target: DAEMON_URL, ws: true, changeOrigin: true },
    },
  },
  // 1000 KB: only three.js (the lazy room chunk, about 914 KB) is that big; the entry budget is enforced by scripts/check-bundle-budget.mjs.
  build: { chunkSizeWarningLimit: 1000 },
}))
