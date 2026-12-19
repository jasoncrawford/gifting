import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useLocation, useNavigate, useSearchParams, Link } from 'react-router-dom'
import { api, setEndingSessionOnPurpose } from '../lib/api'
import { messageFor } from '../lib/errors'
import { nextPath } from '../lib/nextPath'
import { signOut } from '../lib/session'
import { supabase } from '../lib/supabase'
import { AuthCard } from '../components/AuthCard'
import { Button } from '../components/Button'
import { CheckEmail } from '../components/CheckEmail'
import { FormError } from '../components/FormError'
import { GoogleButton, googleEnabled } from '../components/GoogleButton'
import { TextField } from '../components/TextField'

type Tokens = { access_token: string; refresh_token: string }

export function SignIn() {
  const next = nextPath(useSearchParams()[0].get('next'))
  const navigate = useNavigate()
  const arrivedWith = (useLocation().state ?? {}) as { accountDeleted?: boolean; passwordChanged?: boolean }
  // Deleting the account or changing the password ended the session on the server, and the old one is
  // signed out here, only once this page shows. Signing out on the way, while settings was still on
  // screen, could send the person to sign in from there instead, without this page's message.
  const endsSession = !!(arrivedWith.accountDeleted || arrivedWith.passwordChanged)
  useEffect(() => {
    if (endsSession) void signOut().finally(() => setEndingSessionOnPurpose(false))
  }, [endsSession])
  const [usePassword, setUsePassword] = useState(false)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [emailError, setEmailError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState(false)
  const emailField = useRef<HTMLInputElement>(null)

  async function submit(e: FormEvent) {
    e.preventDefault()
    setError(null)
    setEmailError(null)
    if (!email.trim()) {
      setEmailError('Enter your email address.')
      emailField.current?.focus()
      return
    }
    setBusy(true)
    try {
      if (usePassword) {
        const tokens = await api<Tokens>('/api/auth/password', { method: 'POST', json: { email, password }, anonymous: true })
        const { error } = await supabase.auth.setSession(tokens)
        if (error) throw error
        navigate(next, { replace: true })
      } else {
        await api('/api/auth/request-link', { method: 'POST', json: { email, next }, anonymous: true })
        setSent(true)
      }
    } catch (err) {
      setError(messageFor(err))
    } finally {
      setBusy(false)
    }
  }

  if (sent) return <CheckEmail email={email} onBack={() => setSent(false)} />

  return (
    <AuthCard title="Welcome back" intro="Sign in to see what your group is planning.">
      {arrivedWith.accountDeleted && <p role="status">Your account has been deleted.</p>}
      {arrivedWith.passwordChanged && <p role="status">Your password is saved. Sign in again with it.</p>}
      <form onSubmit={submit} noValidate>
        <TextField
          ref={emailField}
          label="Email"
          type="email"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          error={emailError}
        />
        {usePassword && (
          <TextField
            label="Password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        )}
        <FormError>{error}</FormError>
        <Button type="submit" busy={busy}>
          {usePassword ? 'Sign in' : 'Email me a sign-in link'}
        </Button>
        <Button variant="quiet" onClick={() => setUsePassword(!usePassword)}>
          {usePassword ? 'Email me a link instead' : 'Use a password instead'}
        </Button>
      </form>
      {googleEnabled && <GoogleButton next={next} />}
      <p className="auth-card-switch">
        New here? <Link to="/signup">Create an account</Link>
      </p>
    </AuthCard>
  )
}
