import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { app } from '../../server/app.js'
import { sql } from '../../server/db.js'
import { previewReview } from '../../server/review/preview.js'

// The review hub on a Vercel preview, at /api/review. What lets it run is checked in
// tests/unit/review-guard.test.ts; here, what it does once it does or doesn't.
const staging = 'stagingref0000000000'
const preview = {
  VERCEL_ENV: 'preview',
  REVIEW_DB_REF: staging,
  DATABASE_URL: `postgresql://postgres.${staging}:pw@aws-0-us-west-2.pooler.supabase.com:6543/postgres`,
  SUPABASE_URL: `https://${staging}.supabase.co`,
  MAIL_DRIVER: 'database',
}
const HOST = 'gifting-git-x-me.vercel.app'

function mounted(source: Record<string, string | undefined>) {
  const review = previewReview(source)
  if (!review) return null
  return new Hono().basePath('/api').route('/review', review)
}

const request = (api: Hono, path: string, init: RequestInit = {}) =>
  api.request(`https://${HOST}/api/review${path}`, { ...init, headers: { host: HOST, ...init.headers } })

describe('the review hub on a preview', () => {
  it('is not there at all without REVIEW_DB_REF, as in production and in these tests', async () => {
    expect(previewReview({ ...preview, REVIEW_DB_REF: undefined })).toBeNull()
    expect((await app.request('/api/review')).status).toBe(404)
  })

  it('says what is wrong, and does nothing else, when REVIEW_DB_REF is set somewhere unsafe', async () => {
    const api = mounted({ ...preview, VERCEL_ENV: 'production' })!
    const page = await request(api, '')
    expect(page.status).toBe(503)
    expect(await page.text()).toMatch(/not a Vercel preview/)
    const [person] = await sql`insert into people (name, email) values ('Hub', ${`hub-${randomUUID()}@example.test`}) returning id`
    expect((await request(api, `/sign-in/${person.id}`)).status).toBe(503)
    expect((await request(api, '/state')).status).toBe(503)
  })

  it("serves its page with links under /api/review", async () => {
    const page = await request(mounted(preview)!, '')
    expect(page.status).toBe(200)
    const html = await page.text()
    expect(html).toContain(`'/api/review/state'`)
    expect(html).toContain(`'/api/review/sign-in/'`)
    expect(html).toContain(`'/api/review/actions/'`)
  })

  it('lists people and signs in as one on the same address the hub is on', async () => {
    const api = mounted(preview)!
    const email = `hub-${randomUUID()}@example.test`
    const [person] = await sql`insert into people (name, email) values ('Hub', ${email}) returning id`
    const state = await (await request(api, '/state')).json()
    expect(state.people.map((p: { email: string }) => p.email)).toContain(email)

    const res = await request(api, `/sign-in/${person.id}`, { redirect: 'manual' })
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toMatch(/^\/l\/[^/?]+\?next=%2F$/)
  })

  it('takes actions only from its own page', async () => {
    const api = mounted(preview)!
    const reminders = (headers: Record<string, string>) => request(api, '/actions/reminders', { method: 'POST', headers })
    expect((await reminders({})).status).toBe(403)
    expect((await reminders({ origin: 'https://evil.example' })).status).toBe(403)
    expect((await reminders({ origin: `https://${HOST}.evil.example` })).status).toBe(403)
    expect((await reminders({ origin: `https://${HOST}` })).status).toBe(200)
  })
})
