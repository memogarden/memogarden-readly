import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import { readlyPrecache } from './precache-plugin.js'

// Dev mode proxies the readly server (default port); in production the built
// bundle is served by `readly serve` itself — same origin, like tada.
export default defineConfig({
  plugins: [react(), readlyPrecache()],
  server: {
    proxy: {
      '/api': 'http://127.0.0.1:7428',
      '/health': 'http://127.0.0.1:7428',
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./test/setup.ts'],
  },
})
