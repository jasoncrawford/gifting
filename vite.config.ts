import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'

// Playwright runs its own Vite and API on fixed ports of their own (see
// playwright.config.ts), so these come from the environment.
const port = Number(process.env.WEB_PORT ?? 3000)
const api = process.env.API_PROXY_TARGET ?? 'http://localhost:3001'

// A build bakes these in. Local values live in .env.development, which a production build doesn't
// read, so a build missing them stops here rather than shipping a bundle that can't sign anyone in.
const REQUIRED_FOR_BUILD = ['VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY']

export default defineConfig(({ command, mode }) => {
  if (command === 'build') {
    const values = loadEnv(mode, process.cwd(), 'VITE_')
    const missing = REQUIRED_FOR_BUILD.filter((name) => !values[name])
    if (missing.length > 0) throw new Error(`Set ${missing.join(', ')} to build for production.`)
  }
  return {
    plugins: [react()],
    server: {
      port,
      strictPort: true,
      proxy: { '/api': { target: api, changeOrigin: true } },
    },
  }
})
