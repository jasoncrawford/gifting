import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { api, ApiError } from '../../lib/api'

type Phase = { kind: 'working' } | { kind: 'done' } | { kind: 'failed'; message: string }

// Opening the link mailed to a new address: the signed-in person confirms the change from here, in the
// browser, so a mail scanner that only fetches the page changes nothing.
export function ConfirmEmail({ token }: { token: string }) {
  const queryClient = useQueryClient()
  const [phase, setPhase] = useState<Phase>({ kind: 'working' })
  const started = useRef(false)

  useEffect(() => {
    if (started.current) return
    started.current = true
    void (async () => {
      try {
        await api('/api/account/email/confirm', { method: 'POST', json: { token } })
        await queryClient.invalidateQueries({ queryKey: ['account'] })
        setPhase({ kind: 'done' })
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          setPhase({ kind: 'failed', message: "This link is for a different account. Sign in as the person who asked for the change, then open it again." })
        } else if (err instanceof ApiError && err.status < 500) {
          setPhase({ kind: 'failed', message: err.message })
        } else {
          setPhase({ kind: 'failed', message: "That didn't work. Try opening the link again in a moment." })
        }
      }
    })()
  }, [token, queryClient])

  if (phase.kind === 'working') return <p role="status">Confirming your new email…</p>
  if (phase.kind === 'done') return <p role="status">Your email address is changed.</p>
  return <p role="alert">{phase.message}</p>
}
