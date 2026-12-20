import { afterEach, describe, expect, it, vi } from 'vitest'
import { app } from '../../server/app.js'
import { bearer, tokenFor } from './helpers/auth.js'
import { christmasFixture } from './helpers/fixtures.js'

const logged = () => {
  const spy = vi.spyOn(console, 'log').mockImplementation(() => {})
  return () => spy.mock.calls.map(([line]) => JSON.parse(String(line)))
}

afterEach(() => vi.restoreAllMocks())

describe('request timing', () => {
  it("logs where a slow signed-in request spent its time, with Vercel's request id", async () => {
    const fx = await christmasFixture()
    const token = await tokenFor(fx.people.alex)
    const lines = logged()
    vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValue(5000)
    const res = await app.request('/api/account', { headers: { ...bearer(token), 'x-vercel-id': 'iad1::pdx1::abc' } })
    expect(res.status).toBe(200)
    const entry = lines().find((l) => l.msg === 'request timing')
    expect(entry).toMatchObject({ route: '/api/account', requestId: 'iad1::pdx1::abc' })
    expect(Object.keys(entry.phases).sort()).toEqual(['authUser', 'claims', 'login', 'person'])
  })

  it('tells the browser nothing about its timing', async () => {
    const res = await app.request('/api/health')
    expect(res.headers.get('server-timing')).toBeNull()
  })

  it('logs a slow request by its route, never its ids', async () => {
    const lines = logged()
    const fx = await christmasFixture()
    const token = await tokenFor(fx.people.alex)
    vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValue(5000)
    const res = await app.request(`/api/events/${fx.eventId}`, { headers: bearer(token) })
    expect(res.status).toBe(200)
    const entry = lines().find((l) => l.msg === 'request timing')
    expect(entry).toMatchObject({ method: 'GET', route: '/api/events/:id', status: 200, ms: 5000 })
    expect(JSON.stringify(entry)).not.toContain(fx.eventId)
  })
})

describe('POST /api/timing', () => {
  const report = { path: '/api/events/:id', stage: 'server', pending: false, ms: 8200, status: 200, requestId: 'iad1::pdx1::abc' }

  it("logs the browser's report of a slow call", async () => {
    const lines = logged()
    const res = await app.request('/api/timing', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(report) })
    expect(res.status).toBe(204)
    expect(lines()).toContainEqual({ msg: 'slow client call', ...report })
  })

  it('refuses a report that is not one, and logs nothing', async () => {
    const lines = logged()
    for (const bad of [
      { ...report, path: 'https://elsewhere.example/' },
      { ...report, stage: 'nowhere' },
      { ...report, ms: 'slow' },
      { ...report, requestId: 'x'.repeat(1000) },
      { ...report, path: `/api/${'a'.repeat(300)}` },
    ]) {
      const res = await app.request('/api/timing', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(bad) })
      expect(res.status).toBe(400)
    }
    expect(lines().filter((l) => l.msg === 'slow client call')).toEqual([])
  })
})
