import { useEffect, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { api, ApiError } from '../lib/api'
import { nextPath } from '../lib/nextPath'
import { queryClient } from '../lib/queryClient'
import { accountQuery } from '../lib/session'
import { supabase } from '../lib/supabase'
import { AuthCard } from '../components/AuthCard'
import { Button } from '../components/Button'
import { NotFound } from '../components/NotFound'

type Exchange = { next: string } & (
  | { sameUser: true }
  | { sameUser?: undefined; access_token: string; refresh_token: string; sensitiveToken?: string }
)
type Phase = 'working' | 'expired' | 'resent' | 'missing' | 'failed'

// The page an emailed link opens. The exchange is called from here, in the
// browser, so a mail scanner that only fetches the page does nothing.
export function EmailLink() {
  const { token = '' } = useParams()
  const navigate = useNavigate()
  const [phase, setPhase] = useState<Phase>('working')
  const [busy, setBusy] = useState(false)
  const started = useRef(false)

  useEffect(() => {
    if (started.current) return
    started.current = true
    void (async () => {
      try {
        // Sent with the current session, if any: the owner of the link needs no new one.
        const result = await api<Exchange>('/api/auth/exchange', { method: 'POST', json: { token } })
        if (result.sameUser) return navigate(nextPath(result.next), { replace: true })
        const before = (await supabase.auth.getSession()).data.session?.user.id
        const { data, error } = await supabase.auth.setSession({ access_token: result.access_token, refresh_token: result.refresh_token })
        if (error || !data.session) throw error ?? new Error('No session')
        // A different person was signed in: say so on the page we land on.
        let switchedTo: string | undefined
        if (before && before !== data.session.user.id) {
          switchedTo = (await queryClient.fetchQuery(accountQuery)).name
        }
        // Finishing a sign-up comes with a token the welcome page can set a password with. It travels
        // in history state, never in the address.
        const state = { ...(switchedTo ? { switchedTo } : {}), ...(result.sensitiveToken ? { sensitiveToken: result.sensitiveToken } : {}) }
        navigate(nextPath(result.next), { replace: true, state: Object.keys(state).length ? state : null })
      } catch (err) {
        if (err instanceof ApiError && err.status === 410) setPhase('expired')
        else if (err instanceof ApiError && err.status === 404) setPhase('missing')
        else setPhase('failed')
      }
    })()
  }, [token, navigate])

  async function resend() {
    setBusy(true)
    try {
      await api('/api/auth/resend', { method: 'POST', json: { token }, anonymous: true })
      setPhase('resent')
    } catch {
      setPhase('failed')
    } finally {
      setBusy(false)
    }
  }

  if (phase === 'missing') return <NotFound />
  if (phase === 'working') {
    return (
      <AuthCard title="Signing you in">
        <p role="status">One moment…</p>
      </AuthCard>
    )
  }
  if (phase === 'expired') {
    return (
      <AuthCard title="Let's get you in">
        <p>This link has expired. We can email you a new one.</p>
        <Button busy={busy} onClick={resend}>
          Email me a new link
        </Button>
      </AuthCard>
    )
  }
  if (phase === 'resent') {
    return (
      <AuthCard title="Check your email">
        <p role="status">A new link is on its way. It will open the same page.</p>
      </AuthCard>
    )
  }
  return (
    <AuthCard title="Something went wrong">
      <p role="alert">We couldn't sign you in with that link. Try again in a moment.</p>
      <Button onClick={() => window.location.reload()}>Try again</Button>
    </AuthCard>
  )
}
