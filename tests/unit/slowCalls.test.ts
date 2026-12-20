import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { redactPath, watchCall, type SlowCall } from '../../src/lib/slowCalls'

describe('redactPath', () => {
  it('replaces ids and drops the query, so a report names a route and not a thing', () => {
    expect(redactPath('/api/events/0b7e2c1a-1f2d-4c3b-9a8e-7d6c5b4a3f21/ideas?x=1')).toBe('/api/events/:id/ideas')
    expect(redactPath('/api/account')).toBe('/api/account')
  })
})

describe('watchCall', () => {
  let reports: SlowCall[]
  beforeEach(() => {
    vi.useFakeTimers()
    reports = []
  })
  afterEach(() => vi.useRealTimers())

  it('says nothing about a quick call', () => {
    const call = watchCall('/api/account', (r) => reports.push(r))
    vi.advanceTimersByTime(300)
    call.end(200, 'iad1::pdx1::abc')
    vi.advanceTimersByTime(10_000)
    expect(reports).toEqual([])
  })

  it('reports a call still waiting after five seconds, and the stage it is stuck in', () => {
    const call = watchCall('/api/events/0b7e2c1a-1f2d-4c3b-9a8e-7d6c5b4a3f21', (r) => reports.push(r))
    call.stage('server')
    vi.advanceTimersByTime(5000)
    expect(reports).toEqual([{ path: '/api/events/:id', stage: 'server', pending: true, ms: 5000 }])
  })

  it('reports a slow call again when it finishes, with Vercel\'s id for the request', () => {
    const call = watchCall('/api/account', (r) => reports.push(r))
    vi.advanceTimersByTime(6000)
    call.stage('server')
    vi.advanceTimersByTime(1000)
    call.end(200, 'iad1::pdx1::abc')
    expect(reports).toEqual([
      { path: '/api/account', stage: 'session', pending: true, ms: 5000 },
      { path: '/api/account', stage: 'server', pending: false, ms: 7000, status: 200, requestId: 'iad1::pdx1::abc' },
    ])
  })
})
