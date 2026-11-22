import { useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { api, ApiError, setEndingSessionOnPurpose } from '../../lib/api'
import { messageFor } from '../../lib/errors'
import { signInPath } from '../../lib/nextPath'
import type { Account } from '../../lib/session'
import { supabase } from '../../lib/supabase'
import { Button } from '../Button'
import { FormError } from '../FormError'
import { googleEnabled } from '../GoogleButton'
import { TextField } from '../TextField'

const MIN_PASSWORD = 8

// The server says "expired or already used" with a 403 and nothing else; other failures leave the link good.
const isSpent = (err: unknown) => err instanceof ApiError && err.status === 403

type Tokens = { access_token: string; refresh_token: string }

// Asks for the single-use link that changes the email or password or deletes the account.
function LinkRequest({ intro }: { intro: string }) {
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState(false)
  const [error, setError] = useState<string | null>(null)
  async function request() {
    setBusy(true)
    setError(null)
    try {
      await api('/api/account/sensitive-link', { method: 'POST' })
      setSent(true)
    } catch (err) {
      setError(messageFor(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="settings-block">
      <p>{intro}</p>
      {sent ? (
        <p role="status">We've sent you a link. It works once and expires in 15 minutes.</p>
      ) : (
        <Button busy={busy} onClick={request}>
          Email me a link
        </Button>
      )}
      <FormError>{error}</FormError>
    </div>
  )
}

type ChangeProps = { token: string; person: Account; onSpent: (message: string) => void; onExpired: () => void }

// Runs one change with the link's token. A refused change (a short password, an address that is taken)
// leaves the link good; a spent link sends the person to ask for another.
function useChange({ onExpired }: Pick<ChangeProps, 'onExpired'>) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  async function run<T>(work: () => Promise<T>): Promise<T | null> {
    setBusy(true)
    setError(null)
    try {
      return await work()
    } catch (err) {
      if (isSpent(err)) onExpired()
      else setError(messageFor(err))
      return null
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, run }
}

function EmailChange({ token, person, onSpent, onExpired }: ChangeProps) {
  const { busy, error, run } = useChange({ onExpired })
  const [email, setEmail] = useState('')
  const [fieldError, setFieldError] = useState<string | null>(null)
  async function submit(e: FormEvent) {
    e.preventDefault()
    setFieldError(null)
    if (!email.trim()) return setFieldError('Enter the new email address.')
    const done = await run(() => api('/api/account/email', { method: 'POST', json: { sensitiveToken: token, email } }))
    if (done) onSpent(`We've sent a confirmation link to ${email.trim()}. Your email changes when you open it.`)
  }
  return (
    <form onSubmit={submit} noValidate aria-labelledby="change-email">
      <h3 id="change-email">Change your email</h3>
      <p className="settings-note">Now {person.email}. We'll email the new address to confirm it.</p>
      <TextField label="New email address" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} error={fieldError} />
      <FormError>{error}</FormError>
      <Button type="submit" busy={busy}>
        Send confirmation
      </Button>
    </form>
  )
}

function PasswordChange({ token, person, onSpent, onExpired }: ChangeProps) {
  const { busy, error, run } = useChange({ onExpired })
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [password, setPassword] = useState('')
  const [fieldError, setFieldError] = useState<string | null>(null)
  async function submit(e: FormEvent) {
    e.preventDefault()
    setFieldError(null)
    if (password.length < MIN_PASSWORD) return setFieldError(`Use at least ${MIN_PASSWORD} characters.`)
    // Changing the password ends every session; the new ones arrive with the answer.
    setEndingSessionOnPurpose(true)
    const result = await run(() =>
      api<Partial<Tokens> & { signInAgain?: boolean }>('/api/account/password', { method: 'POST', json: { sensitiveToken: token, password } }),
    )
    if (!result) return setEndingSessionOnPurpose(false)
    if (result.access_token && result.refresh_token) {
      const { error: sessionError } = await supabase.auth.setSession({ access_token: result.access_token, refresh_token: result.refresh_token })
      if (!sessionError) {
        setEndingSessionOnPurpose(false)
        await queryClient.invalidateQueries({ queryKey: ['account'] })
        return onSpent('Your password is saved.')
      }
    }
    // The sign-in page ends the old session once it is showing (see SignIn).
    navigate(signInPath('/settings'), { replace: true, state: { passwordChanged: true } })
  }
  return (
    <form onSubmit={submit} noValidate aria-labelledby="change-password">
      <h3 id="change-password">{person.hasPassword ? 'Change your password' : 'Set a password'}</h3>
      <p className="settings-note">Other devices will be signed out.</p>
      <TextField
        label="New password"
        type="password"
        autoComplete="new-password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        error={fieldError}
      />
      <FormError>{error}</FormError>
      <Button type="submit" busy={busy}>
        {person.hasPassword ? 'Change password' : 'Set password'}
      </Button>
    </form>
  )
}

function DeleteAccount({ token, onExpired }: ChangeProps) {
  const { busy, error, run } = useChange({ onExpired })
  const navigate = useNavigate()
  const [asking, setAsking] = useState(false)
  async function remove() {
    setEndingSessionOnPurpose(true)
    const done = await run(() => api('/api/account', { method: 'DELETE', json: { sensitiveToken: token } }))
    if (!done) return setEndingSessionOnPurpose(false)
    // The sign-in page ends the session once it is showing (see SignIn).
    navigate('/sign-in', { replace: true, state: { accountDeleted: true } })
  }
  return (
    <div className="settings-block" role="group" aria-labelledby="delete-account">
      <h3 id="delete-account">Delete your account</h3>
      {asking ? (
        <>
          <p>
            This deletes your name, email, photo and sign-in, and takes you out of every event. The comments and ideas you added stay, under the
            name “Former member”. This can't be undone.
          </p>
          <FormError>{error}</FormError>
          <div className="settings-actions">
            <Button busy={busy} onClick={remove}>
              Yes, delete my account
            </Button>
            <Button variant="secondary" disabled={busy} onClick={() => setAsking(false)}>
              Keep my account
            </Button>
          </div>
        </>
      ) : (
        <Button variant="secondary" onClick={() => setAsking(true)}>
          Delete my account…
        </Button>
      )}
    </div>
  )
}

function GoogleStatus({ person }: { person: Account }) {
  return (
    <div className="settings-block">
      <h3>Google</h3>
      {person.googleConnected ? (
        <p>Connected. You can sign in with Google.</p>
      ) : (
        <p>
          Not connected. To connect it, sign out and choose “Continue with Google” with the account for {person.email}. It's connected when the
          addresses match.
        </p>
      )}
    </div>
  )
}

type Props = { person: Account; token: string | null; onSpent: (message: string) => void; onExpired: () => void; expired: boolean }

// Email, password and Google. Changing the email or password, or deleting the account, first needs a link
// emailed to the account (single use, 15 minutes), so a forwarded notification can't take the account over.
export function SignInSection({ person, token, expired, onSpent, onExpired }: Props) {
  const change = { person, onSpent, onExpired }
  return (
    <section className="settings-section" aria-labelledby="settings-sign-in">
      <h2 id="settings-sign-in">Sign-in and account</h2>
      <p>Your email is {person.email}.</p>
      {googleEnabled && <GoogleStatus person={person} />}
      {token ? (
        <>
          <EmailChange token={token} {...change} />
          <PasswordChange token={token} {...change} />
          <DeleteAccount token={token} {...change} />
          <p className="settings-note">The link works for one change, so you'll ask for another after this one.</p>
        </>
      ) : (
        <LinkRequest
          intro={
            expired
              ? 'That link has expired or was already used. We can email you a new one.'
              : `To change your email or password, or to delete your account, we email a link to ${person.email} first. It works once and expires in 15 minutes.`
          }
        />
      )}
    </section>
  )
}
