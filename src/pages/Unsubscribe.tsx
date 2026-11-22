import { useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { api, ApiError } from '../lib/api'
import { AuthCard } from '../components/AuthCard'
import { Button } from '../components/Button'
import { FormError } from '../components/FormError'

type Preview = { kind: 'idea'; ideaTitle?: string } | { kind: 'digest'; eventTitle?: string } | { kind: 'all' }
type Phase = 'loading' | 'ready' | 'invalid' | 'failed' | 'done'

// What the link would switch off, in the words the server allowed: a title only if the person can still see it.
function question(preview: Preview): string {
  if (preview.kind === 'idea') return preview.ideaTitle ? `Stop emails about “${preview.ideaTitle}”?` : 'Stop emails about this idea?'
  if (preview.kind === 'digest') return preview.eventTitle ? `Stop the daily digest for ${preview.eventTitle}?` : 'Stop this daily digest?'
  return 'Stop all email from Under Wraps?'
}

function result(preview: Preview): string {
  if (preview.kind === 'idea') return "You won't get emails about this idea."
  if (preview.kind === 'digest') return "You won't get this daily digest."
  return "You won't get email from Under Wraps, apart from sign-in links you ask for."
}

// Opened from the link in an email. It needs no sign-in and shows nothing about the account. Opening the page
// changes nothing, so a mail scanner that fetches the link can't unsubscribe anyone; the button does.
export function Unsubscribe() {
  const token = useSearchParams()[0].get('t')
  const [phase, setPhase] = useState<Phase>(token ? 'loading' : 'invalid')
  const [preview, setPreview] = useState<Preview | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const url = `/api/unsubscribe?t=${encodeURIComponent(token ?? '')}`

  useEffect(() => {
    if (!token) return
    let current = true
    api<Preview>(url, { anonymous: true })
      .then((p) => {
        if (!current) return
        setPreview(p)
        setPhase('ready')
      })
      .catch((err) => current && setPhase(err instanceof ApiError && err.status === 404 ? 'invalid' : 'failed'))
    return () => {
      current = false
    }
  }, [token, url])

  async function confirm() {
    setBusy(true)
    setError(null)
    try {
      await api(url, { method: 'POST', anonymous: true })
      setPhase('done')
    } catch {
      setError("That didn't work. Try again in a moment.")
    } finally {
      setBusy(false)
    }
  }

  if (phase === 'loading') {
    return (
      <AuthCard title="Email settings">
        <p role="status">One moment…</p>
      </AuthCard>
    )
  }
  if (phase === 'invalid') {
    return (
      <AuthCard title="This link doesn't work">
        <p>It may be incomplete. You can change what we email you in your <Link to="/settings">settings</Link>.</p>
      </AuthCard>
    )
  }
  if (phase === 'failed' || !preview) {
    return (
      <AuthCard title="Something went wrong">
        <p role="alert">We couldn't load that link. Try again in a moment.</p>
        <Button onClick={() => window.location.reload()}>Try again</Button>
      </AuthCard>
    )
  }
  if (phase === 'done') {
    return (
      <AuthCard title="Done">
        <p role="status">{result(preview)}</p>
        <p>You can change this any time in your <Link to="/settings">settings</Link>.</p>
      </AuthCard>
    )
  }
  return (
    <AuthCard title={question(preview)} intro="Nothing changes until you press the button.">
      <FormError>{error}</FormError>
      <Button busy={busy} onClick={confirm}>
        Stop these emails
      </Button>
    </AuthCard>
  )
}
