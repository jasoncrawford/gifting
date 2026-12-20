import { describe, expect, it } from 'vitest'
import { shouldLog, timed, timePhases } from '../../server/timing.js'

describe('shouldLog', () => {
  it('logs cold starts and slow requests, not quick warm ones', () => {
    expect(shouldLog(20, true)).toBe(true)
    expect(shouldLog(1000, false)).toBe(true)
    expect(shouldLog(999, false)).toBe(false)
  })
})

describe('timed', () => {
  it('adds the time spent in each phase to the request it runs in', async () => {
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
    const { result, phases } = await timePhases(async () => {
      await timed('claims', () => pause(20))
      await timed('claims', () => pause(20))
      return timed('login', async () => 'ok')
    })
    expect(result).toBe('ok')
    expect(phases.claims).toBeGreaterThanOrEqual(35)
    expect(phases.login).toBeLessThan(20)
  })

  it('still times a phase that throws', async () => {
    const { phases } = await timePhases(() => timed('claims', async () => { throw new Error('no') }).catch(() => null))
    expect(phases.claims).toBeGreaterThanOrEqual(0)
  })

  it('runs outside a request without recording anything', async () => {
    expect(await timed('claims', async () => 7)).toBe(7)
  })
})
