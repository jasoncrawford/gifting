import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// Playwright runs its own Vite and API on fixed ports of their own (see
// playwright.config.ts), so these come from the environment.
const port = Number(process.env.WEB_PORT ?? 3000)
const api = process.env.API_PROXY_TARGET ?? 'http://localhost:3001'

export default defineConfig({
  plugins: [react()],
  server: {
    port,
    strictPort: true,
    proxy: { '/api': { target: api, changeOrigin: true } },
  },
})
