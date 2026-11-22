import { useRef, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../lib/api'
import { messageFor } from '../lib/errors'
import { markPhotoOffer } from '../lib/photoOffer'
import { AuthCard } from '../components/AuthCard'
import { Button } from '../components/Button'
import { CheckEmail } from '../components/CheckEmail'
import { FormError } from '../components/FormError'
import { GoogleButton, googleEnabled } from '../components/GoogleButton'
import { TextField } from '../components/TextField'

export function Signup() {
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [nameError, setNameError] = useState<string | null>(null)
  const [emailError, setEmailError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState(false)
  const nameField = useRef<HTMLInputElement>(null)
  const emailField = useRef<HTMLInputElement>(null)

  async function submit(e: FormEvent) {
    e.preventDefault()
    setError(null)
    setNameError(name.trim() ? null : 'Enter your name.')
    setEmailError(email.trim() ? null : 'Enter your email address.')
    if (!name.trim()) return nameField.current?.focus()
    if (!email.trim()) return emailField.current?.focus()
    setBusy(true)
    try {
      await api('/api/auth/signup', { method: 'POST', json: { name, email }, anonymous: true })
      markPhotoOffer(email)
      setSent(true)
    } catch (err) {
      setError(messageFor(err))
    } finally {
      setBusy(false)
    }
  }

  if (sent) return <CheckEmail onBack={() => setSent(false)} />

  return (
    <AuthCard title="Create your account" intro="Tell us your name and we'll email you a link to get started." pattern="confetti">
      <form onSubmit={submit} noValidate>
        <TextField
          ref={nameField}
          label="Name"
          autoComplete="name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          error={nameError}
        />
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
