import { useState, type FormEvent, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../lib/api'
import { messageFor } from '../lib/errors'
import { nextPath } from '../lib/nextPath'
import { supabase } from '../lib/supabase'
import { AuthCard } from './AuthCard'
import { Button } from './Button'
import { TextField } from './TextField'

type Signed = { access_token: string; refresh_token: string; next: string; sensitiveToken?: string }

// Shown after asking for an emailed link. Each form says the same thing whatever the address, so
// neither can be used to find out who has an account: sign-in says "if that address has an account",
// and sign-up says a link is on its way (an address that already has an account gets a sign-in link
// that explains why).
//
// The mail also carries a code, typed in here. A link in mail always opens in the browser, so
// someone using Under Wraps from their iPhone's home screen, or on another device, needs it.
export function CheckEmail({ email, onBack, children }: { email: string; onBack: () => void; children?: ReactNode }) {
  const navigate = useNavigate()
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function submit(e: FormEvent) {
    e.preventDefault()
    setError(null)
    if (code.replace(/\D/g, '').length !== 6) return setError('Enter the 6-digit code from the email.')
    setBusy(true)
    try {
      const result = await api<Signed>('/api/auth/code', { method: 'POST', json: { email, code }, anonymous: true })
      const { error } = await supabase.auth.setSession({ access_token: result.access_token, refresh_token: result.refresh_token })
      if (error) throw error
      // Finishing a sign-up comes with a token the welcome page can set a password with (see EmailLink).
      navigate(nextPath(result.next), { replace: true, state: result.sensitiveToken ? { sensitiveToken: result.sensitiveToken } : null })
    } catch (err) {
      setError(messageFor(err))
      setBusy(false)
    }
  }

  return (
    <AuthCard title="Check your email">
      {children ?? (
        <>
          <p>If that address has an account, we've sent a link.</p>
          <p>Open it on this device to sign in. The link works for 30 days.</p>
        </>
      )}
      <form onSubmit={submit} noValidate>
        <TextField
          label="Or enter the code from the email"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={7}
          value={code}
          onChange={(e) => setCode(e.target.value)}
          error={error}
        />
        <Button type="submit" busy={busy}>
          Continue
        </Button>
      </form>
      <Button variant="secondary" onClick={onBack}>
        Use a different address
      </Button>
    </AuthCard>
  )
}
