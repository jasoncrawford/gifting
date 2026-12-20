import { Hono } from 'hono'
import { badRequest, readJson } from '../http.js'

// The browser's report of an API call that kept a page waiting (see src/lib/slowCalls.ts). It is
// written to the log as it came, so its fields are checked strictly and kept short.
export const timingRoutes = new Hono()

const STAGES = ['session', 'server']
const isMs = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 3_600_000

timingRoutes.post('/', async (c) => {
  const body = await readJson(c)
  const { path, stage, pending, ms, status, requestId } = body
  const bad = () => badRequest('Send a slow-call report.')
  if (typeof path !== 'string' || path.length > 200 || !/^\/api\/[\w/:.-]*$/.test(path)) throw bad()
  if (typeof stage !== 'string' || !STAGES.includes(stage)) throw bad()
  if (typeof pending !== 'boolean' || !isMs(ms)) throw bad()
  if (status !== undefined && !(Number.isInteger(status) && (status as number) >= 100 && (status as number) < 600)) throw bad()
  if (requestId !== undefined && (typeof requestId !== 'string' || !/^[\w:-]{1,100}$/.test(requestId))) throw bad()
  console.log(JSON.stringify({
    msg: 'slow client call', path, stage, pending, ms,
    ...(status === undefined ? {} : { status }),
    ...(requestId === undefined ? {} : { requestId }),
  }))
  return c.body(null, 204)
})
