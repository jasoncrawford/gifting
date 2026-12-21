import { supabase } from './supabase'
import { signInPath } from './nextPath'
import { watchCall, type SlowCall } from './slowCalls'
import { holdSave, leaveOnPurpose } from './unsaved'

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {
    super(messageOf(body) ?? `Request failed (${status})`)
  }
}

function messageOf(body: unknown): string | null {
  const error = (body as { error?: unknown } | null)?.error
  return typeof error === 'string' ? error : null
}

type ApiInit = Omit<RequestInit, 'body'> & {
  // Sent as JSON.
  json?: unknown
  // For the sign-in calls, which never carry a session: a 401 there is an answer, not an expiry.
  anonymous?: boolean
}

// Calls the server. A 401 on a signed-in call means the session is gone: clear it
// and go to sign-in, keeping this page as `next`.
export async function api<T>(path: string, init: ApiInit = {}): Promise<T> {
  const { json, anonymous, headers, ...rest } = init
  const merged = new Headers(headers)
  if (json !== undefined) merged.set('content-type', 'application/json')
  const watch = watchCall(path, reportSlowCall)
  // A change on its way to the server is lost if the page goes before it arrives.
  const method = (rest.method ?? 'GET').toUpperCase()
  const release = method === 'GET' || method === 'HEAD' ? () => {} : holdSave()
  let token: string | undefined
  let res: Response
  let text: string
  try {
    if (!anonymous) {
      token = (await supabase.auth.getSession()).data.session?.access_token
      if (token) merged.set('authorization', `Bearer ${token}`)
    }
    watch.stage('server')
    res = await fetch(path, { ...rest, headers: merged, body: json === undefined ? undefined : JSON.stringify(json) })
    text = await res.text()
  } catch (e) {
    watch.end()
    throw e
  } finally {
    release()
  }
  watch.end(res.status, res.headers.get('x-vercel-id'))
  let body: unknown = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = text
  }
  if (res.ok) return body as T
  // Only if the person who made the call is still the one signed in: a late answer to someone else's
  // request says nothing about this session.
  if (res.status === 401 && token && (await supabase.auth.getSession()).data.session?.access_token === token) await endSession()
  throw new ApiError(res.status, body)
}

// The current session's token, kept as it changes, for requests that can't wait for getSession().
let currentToken: string | undefined
supabase.auth.onAuthStateChange((_event, session) => {
  currentToken = session?.access_token
})

// Sends a signed-in request as the page goes away. It is built at once, since there's no time to wait
// for the session, and outlives the page (keepalive). Best effort: nothing hears the answer.
export function sendWhileLeaving(path: string, init: { method: string; json: unknown }): void {
  const headers = new Headers({ 'content-type': 'application/json' })
  if (currentToken) headers.set('authorization', `Bearer ${currentToken}`)
  void fetch(path, { method: init.method, headers, body: JSON.stringify(init.json), keepalive: true }).catch(() => {})
}

// Set while the person is ending their own session on purpose (deleting the account, or changing the
// password, which ends every session). Other requests then fail as signed out, and are left alone:
// signing out here would send the person off to sign in. The flow that ended the session signs out
// itself, once it has taken them where they belong with its message.
let endingOnPurpose = false
export function setEndingSessionOnPurpose(on: boolean): void {
  endingOnPurpose = on
}

async function endSession(): Promise<void> {
  if (endingOnPurpose) return
  await supabase.auth.signOut({ scope: 'local' })
  const { pathname, search } = window.location
  // The page an emailed link opens is signing someone in already; leaving would abandon that.
  if (pathname === '/sign-in' || pathname.startsWith('/l/')) return
  // Nothing on the page can be saved now, so leaving doesn't ask. What was being written is kept on the
  // device (drafts.ts) and comes back once the same person signs in again.
  leaveOnPurpose()
  window.location.replace(signInPath(pathname + search))
}

// Sends a slow call's report to the server's log. Best effort: a report that fails is dropped.
function reportSlowCall(call: SlowCall): void {
  void fetch('/api/timing', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(call),
    keepalive: true,
  }).catch(() => {})
}
