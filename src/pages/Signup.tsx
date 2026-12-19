import { useRef, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../lib/api'
import { messageFor } from '../lib/errors'
import { AuthCard } from '../components/AuthCard'
import { Button } from '../components/Button'
import { CheckEmail } from '../components/CheckEmail'
import { FormError } from '../components/FormError'
import { GoogleButton, googleEnabled } from '../components/GoogleButton'
import { TextField } from '../components/TextField'

// Only an email address here. The link we send confirms it, and the welcome page that follows
// asks for a name and photo.
export function Signup() {
  const [email, setEmail] = useState('')
  const [emailError, setEmailError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [sentTo, setSentTo] = useState<string | null>(null)
  const emailField = useRef<HTMLInputElement>(null)

  async function submit(e: FormEvent) {
    e.preventDefault()
    setError(null)
    setEmailError(email.trim() ? null : 'Enter your email address.')
    if (!email.trim()) return emailField.current?.focus()
    setBusy(true)
    try {
      await api('/api/auth/signup', { method: 'POST', json: { email }, anonymous: true })
      setSentTo(email.trim())
    } catch (err) {
      setError(messageFor(err))
    } finally {
      setBusy(false)
    }
  }

  if (sentTo) {
    return (
      <CheckEmail email={sentTo} onBack={() => setSentTo(null)}>
        <p>
          We've sent a link to <strong>{sentTo}</strong>.
        </p>
        <p>Open it on this device to confirm your address and finish creating your account.</p>
      </CheckEmail>
    )
  }

  return (
    <AuthCard title="Create your account" intro="Enter your email and we'll send you a link to confirm it." pattern="confetti">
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
        <FormError>{error}</FormError>
        <Button type="submit" busy={busy}>
          Create account
        </Button>
      </form>
      {googleEnabled && <GoogleButton next="/" />}
      <p className="auth-card-switch">
        Already have an account? <Link to="/sign-in">Sign in</Link>
      </p>
    </AuthCard>
  )
}
