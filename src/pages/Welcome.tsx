import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { api, ApiError } from '../lib/api'
import { nextPath } from '../lib/nextPath'
import { PHOTO_TYPES, putToSignedUrl } from '../lib/photos'
import { useSession } from '../lib/session'
import { AuthCard } from '../components/AuthCard'
import { Avatar } from '../components/Avatar'
import { Button } from '../components/Button'
import { FilePicker } from '../components/FilePicker'
import { FormError } from '../components/FormError'
import { TextField } from '../components/TextField'
import './Welcome.css'

type Upload = { uploadUrl: string; path: string }

// Where someone new lands the first time they sign in: a name (required) and a photo (optional), then on
// to where they were going. An invitee arrives with the name the inviter typed, ready to check. Saving
// marks the photo as asked about, so the page doesn't come back.
export function Welcome() {
  const { person } = useSession()
  const navigate = useNavigate()
  const next = nextPath(useSearchParams()[0].get('next'))
  const queryClient = useQueryClient()
  const [name, setName] = useState(person?.name ?? '')
  // Read once: the intro shouldn't change while they type.
  const [invited] = useState(() => !!person?.name)
  const [file, setFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<string | null>(null)
  const [nameError, setNameError] = useState<string | null>(null)
  const [photoError, setPhotoError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const nameField = useRef<HTMLInputElement>(null)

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
        <FormError>{photoError ?? error}</FormError>
        <Button type="submit" busy={busy}>
          Continue
        </Button>
      </form>
    </AuthCard>
  )
}
