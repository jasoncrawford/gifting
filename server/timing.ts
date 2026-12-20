import { AsyncLocalStorage } from 'node:async_hooks'
import type { MiddlewareHandler } from 'hono'
import { routePath } from 'hono/route'

// Where a slow request's time goes, so a slow page can be traced to its cause. Cold starts and slow
// requests are logged as one JSON line each, with the time spent in each timed phase.
//
// The timings stay in the log. A Server-Timing header would hand the browser exact durations, which
// would sharpen the timing difference between a hidden thing and a missing one.

export type Phases = Record<string, number>

const store = new AsyncLocalStorage<Phases>()

// Adds the time `fn` takes to the current request's phase `name`. Outside a request it just runs.
export async function timed<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const phases = store.getStore()
  if (!phases) return fn()
  const start = performance.now()
  try {
    return await fn()
  } finally {
    phases[name] = (phases[name] ?? 0) + performance.now() - start
  }
}

export async function timePhases<T>(fn: () => Promise<T>): Promise<{ result: T; phases: Phases }> {
  const phases: Phases = {}
  const result = await store.run(phases, fn)
  return { result, phases }
}

export const SLOW_REQUEST_MS = 1000

export function shouldLog(totalMs: number, cold: boolean): boolean {
  return cold || totalMs >= SLOW_REQUEST_MS
}

// The first request this function instance serves is a cold start.
let servedOne = false

export const requestTiming: MiddlewareHandler = async (c, next) => {
  const cold = !servedOne
  servedOne = true
  const start = performance.now()
  const { phases } = await timePhases(next)
  const totalMs = performance.now() - start
  if (!shouldLog(totalMs, cold)) return
  console.log(JSON.stringify({
    msg: 'request timing',
    method: c.req.method,
    // The route's pattern, never the ids in the path.
    route: routePath(c, -1),
    status: c.res.status,
    ms: Math.round(totalMs),
    cold,
    // On a cold start, how long the process had been up: mostly the time it took to load the app.
    ...(cold ? { uptimeMs: Math.round(process.uptime() * 1000) } : {}),
    phases: Object.fromEntries(Object.entries(phases).map(([k, v]) => [k, Math.round(v)])),
    // Vercel's id for the request, which its own request log and the browser's report also carry.
    requestId: c.req.header('x-vercel-id') ?? null,
  }))
}
