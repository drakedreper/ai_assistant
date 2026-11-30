import { defineConfig } from 'vitest/config'

// A vitest.config.ts replaces vite.config.ts for tests, so the dev proxy and the Tailwind plugin are not loaded here.
// The existing web tests are plain TypeScript and renderToStaticMarkup (no DOM), hence the node environment. Run them
// with `pnpm --filter @ai-assistant/web exec vitest run`.
export default defineConfig({
  resolve: { dedupe: ['react', 'react-dom', 'three'] },
  test: {
    environment: 'node',
    include: ['src/**/*.test.{ts,tsx}'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/dist-single/**', '**/.worktrees/**'],
  },
})
