// Spots an API call that keeps the page waiting, and says where it is stuck: getting the session
// (signing in, refreshing the token) or waiting for the server. The report goes to the server's log.

export type Stage = 'session' | 'server'

export type SlowCall = {
  path: string
  stage: Stage
  pending: boolean
  ms: number
  status?: number
  // Vercel's id for the request, to find the server's side of it in the logs.
  requestId?: string
}

export const SLOW_CALL_MS = 5000

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi

// The route, without the ids or query that would say which thing was asked for.
export function redactPath(path: string): string {
  return path.split('?')[0].replace(UUID, ':id')
}

// Reports once if the call is still waiting after SLOW_CALL_MS, and again when a slow call ends.
export function watchCall(path: string, report: (call: SlowCall) => void) {
  const started = Date.now()
  const route = redactPath(path)
  let stage: Stage = 'session'
  const timer = setTimeout(() => report({ path: route, stage, pending: true, ms: Date.now() - started }), SLOW_CALL_MS)
  return {
    stage(next: Stage) {
      stage = next
    },
    end(status?: number, requestId?: string | null) {
      clearTimeout(timer)
      const ms = Date.now() - started
      if (ms < SLOW_CALL_MS) return
      report({ path: route, stage, pending: false, ms, ...(status === undefined ? {} : { status }), ...(requestId ? { requestId } : {}) })
    },
  }
}
