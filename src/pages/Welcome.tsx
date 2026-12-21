import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { api, ApiError } from '../lib/api'
import { nextPath, signInPath } from '../lib/nextPath'
import { MIN_PASSWORD, PASSWORD_NOT_KEPT, savePassword } from '../lib/password'
import { PHOTO_TYPES, putToSignedUrl } from '../lib/photos'
import { useKeepDraft, useKeptDraft } from '../lib/drafts'
import { useSession } from '../lib/session'
import { useDraft } from '../lib/unsaved'
import { AuthCard } from '../components/AuthCard'
import { Avatar } from '../components/Avatar'
import { Button } from '../components/Button'
import { FilePicker } from '../components/FilePicker'
import { FormError } from '../components/FormError'
import { TextField } from '../components/TextField'
import './Welcome.css'

type Upload = { uploadUrl: string; path: string }

// Kept on the device until Continue is answered. Of a password, only that one was typed.
const DRAFT = 'welcome'
type Kept = { name: string; file: File | null; passwordTyped: boolean }

// Where someone new lands the first time they sign in: a name (required) and a photo (optional), then on
// to where they were going. An invitee arrives with the name the inviter typed, ready to check. Saving
// marks the photo as asked about, so the page doesn't come back. Someone finishing a sign-up arrives with
// a token that can set a password (see EmailLink), so they are offered one too.
export function Welcome() {
  const { person } = useSession()
  const navigate = useNavigate()
  const next = nextPath(useSearchParams()[0].get('next'))
  const queryClient = useQueryClient()
  const kept = useKeptDraft<Kept>(DRAFT)
  const [name, setName] = useState(kept?.name ?? person?.name ?? '')
  // Read once: the intro shouldn't change while they type.
  const [invited] = useState(() => !!person?.name)
  const arrivedWith = useLocation().state as { sensitiveToken?: string } | null
  // Read once, so later navigation state (a dismissed notice) can't take it away; dropped if it expires.
  const [passwordToken, setPasswordToken] = useState(() => arrivedWith?.sensitiveToken ?? null)
  const [password, setPassword] = useState('')
  const [passwordError, setPasswordError] = useState<string | null>(null)
  const passwordField = useRef<HTMLInputElement>(null)
  const [file, setFile] = useState<File | null>(kept?.file ?? null)
  const [preview, setPreview] = useState<string | null>(null)
  const [nameError, setNameError] = useState<string | null>(null)
  const [photoError, setPhotoError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const nameField = useRef<HTMLInputElement>(null)
  // Nothing here is kept until Continue.
  const started = name !== (person?.name ?? '') || file !== null || password !== ''
  useDraft(started)
  // A password typed before the page was lost isn't kept; that one was is, until it is typed again.
  const passwordLost = !!kept?.passwordTyped && password === ''
  useKeepDraft(DRAFT, started || passwordLost ? { name, file, passwordTyped: password !== '' || passwordLost } : null)

  useEffect(() => {
    if (!file) return setPreview(null)
    const url = URL.createObjectURL(file)
    setPreview(url)
    return () => URL.revokeObjectURL(url)
  }, [file])

  if (!person) return null

  async function submit(e: FormEvent) {
    e.preventDefault()
    setError(null)
    if (!name.trim()) {
      setNameError('Enter your name.')
      return nameField.current?.focus()
    }
    setNameError(null)
    const settingPassword = !!passwordToken && password !== ''
    if (settingPassword && password.length < MIN_PASSWORD) {
      setPasswordError(`Use at least ${MIN_PASSWORD} characters.`)
      return passwordField.current?.focus()
    }
    setPasswordError(null)
    if (photoError) return
    setBusy(true)
    try {
      let photoPath: string | undefined
      if (file) {
        const upload = await api<Upload>('/api/account/photo', { method: 'POST', json: { contentType: file.type } })
        await putToSignedUrl(upload.uploadUrl, file)
        photoPath = upload.path
      }
      await api('/api/account', { method: 'PATCH', json: { name, ...(photoPath ? { photoPath } : {}), photoPromptedAt: true } })
      // Last, since it replaces the session.
      if (settingPassword) {
        try {
          if ((await savePassword(passwordToken, password)) === 'signInAgain') {
            return navigate(signInPath(next === '/welcome' ? '/' : next), { replace: true, state: { passwordChanged: true } })
          }
        } catch (err) {
          // The token lasts 15 minutes. The name and photo are saved; Continue goes on without a password.
          if (err instanceof ApiError && err.status === 403) {
            setPasswordToken(null)
            return setError('It took too long to set a password here. You can set one later in Settings.')
          }
          throw err
        }
      }
      await queryClient.invalidateQueries({ queryKey: ['account'] })
      navigate(next === '/welcome' ? '/' : next, { replace: true })
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "That didn't work. Try again.")
    } finally {
      setBusy(false)
    }
  }

  return (
    <AuthCard title="Welcome to Under Wraps" intro={invited ? 'Check your name and add a photo, so your group knows it\'s you.' : 'Your email is confirmed. Tell your group who you are.'} pattern="confetti">
      <form onSubmit={submit} noValidate>
        <TextField
          ref={nameField}
          label="Your name"
          autoComplete="name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          error={nameError}
        />
        <div className="welcome-photo">
          {preview ? (
            <span className="avatar welcome-preview" aria-hidden="true">
              <img src={preview} alt="" width={64} height={64} />
            </span>
          ) : (
            <Avatar person={{ ...person, name: name || person.email }} size={64} />
          )}
          <div className="welcome-photo-pick">
            <p className="welcome-photo-label">Photo (optional)</p>
            <FilePicker
              label={file ? 'Choose a different photo' : 'Add a photo'}
              accept={PHOTO_TYPES.join(',')}
              file={file}
              onChange={(chosen) => {
                setFile(chosen)
                setPhotoError(chosen && !PHOTO_TYPES.includes(chosen.type) ? 'Photos can be JPEG, PNG, WebP or GIF.' : null)
              }}
            />
          </div>
        </div>
        {passwordToken && (
          <div>
            <TextField
              ref={passwordField}
              label="Password (optional)"
              type="password"
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              error={passwordError}
            />
            {passwordLost && <p className="welcome-hint">{PASSWORD_NOT_KEPT}</p>}
            <p className="welcome-hint">Set one to sign in without waiting for an email. You can also set it later in Settings.</p>
          </div>
        )}
        <FormError>{photoError ?? error}</FormError>
        <Button type="submit" busy={busy}>
          Continue
        </Button>
      </form>
    </AuthCard>
  )
}
