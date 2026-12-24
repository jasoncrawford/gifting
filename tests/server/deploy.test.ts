import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import handler from '../../api/index.js'
import { sql } from '../../server/db.js'
import { loadEnv } from '../../server/env.js'

const read = (path: string) => readFile(new URL(`../../${path}`, import.meta.url), 'utf8')

describe('the Vercel entry', () => {
  it('exports a handler with .fetch, which @vercel/node calls with a web Request', async () => {
    // A bare default function is called as listener(req, res) instead, and a Response it returns is never written.
    expect(typeof (handler as { fetch?: unknown }).fetch).toBe('function')
    const res = await handler.fetch(new Request('https://example.test/api/health'))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
  })
})

describe('what Vercel can run', () => {
  it('uses Node 22 everywhere', async () => {
    expect(JSON.parse(await read('package.json')).engines.node).toBe('22.x')
    expect((await read('.nvmrc')).trim()).toBe('22')
    expect(await read('.github/workflows/test.yml')).toMatch(/node-version: 22\b/)
  })

  it('stays on TypeScript 5, whose compiler API @vercel/node needs', async () => {
    expect(JSON.parse(await read('package.json')).devDependencies.typescript).toMatch(/^[~^]?5\./)
  })

  it('sets the basic security headers on every path', async () => {
    const vercel = JSON.parse(await read('vercel.json'))
    const all = vercel.headers.find((h: { source: string }) => h.source === '/(.*)')
    expect(Object.fromEntries(all.headers.map((h: { key: string; value: string }) => [h.key, h.value]))).toEqual({
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
    })
  })

  it('runs the functions in Portland, beside the Supabase project in AWS us-west-2', async () => {
    expect(JSON.parse(await read('vercel.json')).regions).toEqual(['pdx1'])
  })
})

describe('production deploys', () => {
  it("leave main to Vercel's Git integration", async () => {
    const vercel = JSON.parse(await read('vercel.json'))
    expect(vercel.git?.deploymentEnabled?.main).not.toBe(false)
  })

  it("give Supabase's GitHub integration migrations only: no config or seed data for production", async () => {
    // A [remotes] section is what lets the integration push config.toml (localhost auth URLs and all) to a project.
    const config = await read('supabase/config.toml')
    expect(config).not.toMatch(/^\[remotes/m)
    expect(config).toMatch(/^\[db\.seed\]\s*(?:#.*\s*)*enabled = false/m)
  })
})

describe('CI', () => {
  it('builds, on pull requests to main, with room to finish', async () => {
    const ci = await read('.github/workflows/test.yml')
    expect(ci).toMatch(/pull_request:\s+branches: \[main\]/)
    expect(ci).toMatch(/run: .*npm run build/)
    expect(ci).toMatch(/timeout-minutes: 20\b/)
  })

  it("downloads Playwright's system packages with a time limit and retries, so a slow mirror can't eat the e2e time", async () => {
    const ci = await read('.github/workflows/test.yml')
    expect(ci).not.toMatch(/playwright install --with-deps/)
    // Download-only, as root (so a timeout reaches apt-get), and only then the install, which isn't cut short.
    const download = ci.match(/- name: Download Playwright's system packages\n\s+timeout-minutes: [1-5]\n\s+run: \|\n([\s\S]*?)\n\s+- name: Install Playwright's system packages\n\s+timeout-minutes: \d+\n\s+run: npx playwright install-deps chromium webkit\n/)
    expect(download).not.toBeNull()
    const lines = download![1].split('\n').map((l) => l.trim())
    expect(lines[0]).toMatch(/APT::Get::Download-Only "true".*sudo tee \/etc\/apt\/apt\.conf\.d\/(\S+)/)
    expect(lines[1]).toMatch(/^sudo env "PATH=\$PATH" node_modules\/\.bin\/tsx scripts\/retry\.ts .*-- node_modules\/\.bin\/playwright install-deps chromium webkit$/)
    expect(lines[2]).toMatch(/^sudo rm \/etc\/apt\/apt\.conf\.d\//)
  })

  it('caches the Playwright browsers, keyed on the version installed', async () => {
    const ci = await read('.github/workflows/test.yml')
    expect(ci).toMatch(/path: ~\/\.cache\/ms-playwright/)
    expect(ci).toMatch(/key: .*playwright.*steps\.playwright\.outputs\.version/)
  })
})

describe('the production bundle', () => {
  it('keeps local Supabase values out of the files a production build reads', async () => {
    expect(await read('.env')).not.toMatch(/^VITE_/m)
    const dev = await read('.env.development')
    expect(dev).toMatch(/^VITE_SUPABASE_URL=/m)
    expect(dev).toMatch(/^VITE_SUPABASE_ANON_KEY=/m)
  })

  it('refuses to build without them, and says which', async () => {
    const stripped = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('VITE_')))
    const failure = await promisify(execFile)('npx', ['vite', 'build', '--outDir', '.tmp/never-built'], {
      cwd: new URL('../../', import.meta.url).pathname,
      env: stripped,
    }).then(() => null, (err: { stderr: string; stdout: string }) => err)
    expect(failure).not.toBeNull()
    expect(`${failure!.stdout}${failure!.stderr}`).toMatch(/VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY/)
  }, 60_000)
})

describe('settings needed at startup', () => {
  const base = {
    DATABASE_URL: 'postgres://x', SUPABASE_URL: 'http://x', SUPABASE_ANON_KEY: 'a', SUPABASE_SERVICE_KEY: 's',
    APP_URL: 'https://x.test', MAIL_DOMAIN: 'x.test', MAIL_DRIVER: 'file', CRON_SECRET: 'c', LINK_SECRET: 'l',
  }
  const resend = { ...base, MAIL_DRIVER: 'resend', RESEND_API_KEY: 'k', RESEND_WEBHOOK_SECRET: 'w' }
  const without = (source: Record<string, string>, name: string) =>
    Object.fromEntries(Object.entries(source).filter(([k]) => k !== name))

  it('needs both Resend settings for the resend driver, and neither for the file driver', () => {
    expect(() => loadEnv(resend)).not.toThrow()
    expect(() => loadEnv(base)).not.toThrow()
    expect(() => loadEnv(without(resend, 'RESEND_API_KEY'))).toThrow(/RESEND_API_KEY/)
    expect(() => loadEnv(without(resend, 'RESEND_WEBHOOK_SECRET'))).toThrow(/RESEND_WEBHOOK_SECRET/)
    expect(() => loadEnv({ ...resend, RESEND_API_KEY: '' })).toThrow(/RESEND_API_KEY/)
  })

  it('always needs the cron and link secrets', () => {
    for (const source of [base, resend]) {
      expect(() => loadEnv(without(source, 'CRON_SECRET'))).toThrow(/CRON_SECRET/)
      expect(() => loadEnv(without(source, 'LINK_SECRET'))).toThrow(/LINK_SECRET/)
    }
  })

  it('rejects an unknown mail driver', () => {
    expect(() => loadEnv({ ...base, MAIL_DRIVER: 'carrier-pigeon' })).toThrow(/MAIL_DRIVER/)
  })

  it("builds links from a preview's own branch address, whatever APP_URL says", () => {
    const preview = { ...base, APP_URL: 'https://production.example', VERCEL_ENV: 'preview', VERCEL_BRANCH_URL: 'gifting-git-x-me.vercel.app' }
    expect(loadEnv(preview).APP_URL).toBe('https://gifting-git-x-me.vercel.app')
    expect(loadEnv(without(preview, 'APP_URL')).APP_URL).toBe('https://gifting-git-x-me.vercel.app')
  })

  it('keeps APP_URL in production and everywhere else', () => {
    const production = { ...base, VERCEL_ENV: 'production', VERCEL_BRANCH_URL: 'gifting-git-main-me.vercel.app' }
    expect(loadEnv(production).APP_URL).toBe('https://x.test')
    expect(loadEnv(base).APP_URL).toBe('https://x.test')
    expect(() => loadEnv(without(production, 'APP_URL'))).toThrow(/APP_URL/)
  })

  it('defaults the pool to 10 and takes DB_POOL_MAX, refusing nonsense', () => {
    expect(loadEnv(base).DB_POOL_MAX).toBe(10)
    expect(loadEnv({ ...base, DB_POOL_MAX: '2' }).DB_POOL_MAX).toBe(2)
    expect(() => loadEnv({ ...base, DB_POOL_MAX: 'lots' })).toThrow(/DB_POOL_MAX/)
    expect(() => loadEnv({ ...base, DB_POOL_MAX: '0' })).toThrow(/DB_POOL_MAX/)
  })
})

describe('the database pool', () => {
  it('gives up on a stuck connection well before the function times out, so a retry can get a fresh one', () => {
    expect(sql.options.connect_timeout).toBeLessThanOrEqual(10)
  })
})
