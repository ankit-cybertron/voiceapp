import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

// GapShap frontend build + local dev setup.
//
// In local development the frontend (Vite, default port 5173) and the
// Cloudflare Worker (Wrangler, default port 8787) run as two processes.
// The proxy below forwards API and WebSocket traffic to the Worker so the
// browser only ever talks to one origin, matching production.
const { version } = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
);

export default defineConfig({
  plugins: [svelte()],
  define: {
    __APP_VERSION__: JSON.stringify(version),
  },
  server: {
    proxy: {
      '/api': {
        target: 'http://localhost:8787',
        changeOrigin: true,
        // Required for the matchmaking/signalling WebSocket upgrade.
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
  },
});
