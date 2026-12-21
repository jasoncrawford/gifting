import { useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { api } from '../../lib/api'
import { messageFor } from '../../lib/errors'
import { PHOTO_TYPES, photoProblem, putToSignedUrl } from '../../lib/photos'
import { goesByOf } from '../../lib/names'
import type { Account } from '../../lib/session'
import { useKeepDraft, useKeptDraft } from '../../lib/drafts'
import { useDraft } from '../../lib/unsaved'
import { shortNameOf } from '../../../shared/names'
import { Avatar } from '../Avatar'
import { Button } from '../Button'
import { FilePicker } from '../FilePicker'
import { FormError } from '../FormError'
import { TextField } from '../TextField'

// Where a new name or photo is kept on the device until it is saved.
const DRAFT = 'settings:profile'

// Name and photo. Both save through the account route, which keeps the server's own rules.
export function ProfileSection({ person }: { person: Account }) {
  const queryClient = useQueryClient()
  const kept = useKeptDraft<{ name: string; goesBy: string; file: File | null }>(DRAFT)
  const [name, setName] = useState(kept?.name ?? person.name)
  const [goesBy, setGoesBy] = useState(kept?.goesBy ?? goesByOf(person))
  const [nameError, setNameError] = useState<string | null>(null)
  const [nameSaved, setNameSaved] = useState(false)
  const [savingName, setSavingName] = useState(false)
  const [file, setFile] = useState<File | null>(kept?.file ?? null)
  const [photoError, setPhotoError] = useState<string | null>(null)
  const [savingPhoto, setSavingPhoto] = useState(false)
  const [photoSaved, setPhotoSaved] = useState<string | null>(null)
  // The name as last saved (or as it came), to tell whether what is in the boxes is new.
  const [savedName, setSavedName] = useState({ name: person.name, goesBy: goesByOf(person) })
  const changed = name !== savedName.name || goesBy !== savedName.goesBy || file !== null
  useDraft(changed)
  useKeepDraft(DRAFT, changed ? { name, goesBy, file } : null)

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['account'] })

  async function saveName(e: FormEvent) {
    e.preventDefault()
    setNameSaved(false)
    setNameError(null)
    if (!name.trim()) return setNameError('Enter a name.')
    setSavingName(true)
    try {
      await api('/api/account', { method: 'PATCH', json: { name, shortName: goesBy } })
      setSavedName({ name, goesBy })
      await refresh()
      setNameSaved(true)
    } catch (err) {
      setNameError(messageFor(err))
    } finally {
      setSavingName(false)
    }
  }

  async function changePhoto(next: File | null) {
    setPhotoSaved(null)
    setFile(next)
    setPhotoError(next ? photoProblem(next, 0) : null)
  }

  async function savePhoto(photo: File | null) {
    setSavingPhoto(true)
    setPhotoError(null)
    try {
      let photoPath: string | null = null
      if (photo) {
        const up = await api<{ uploadUrl: string; path: string }>('/api/account/photo', { method: 'POST', json: { contentType: photo.type } })
        await putToSignedUrl(up.uploadUrl, photo)
        photoPath = up.path
      }
      await api('/api/account', { method: 'PATCH', json: { photoPath } })
      await refresh()
      setFile(null)
      setPhotoSaved(photo ? 'Photo saved.' : 'Photo removed.')
    } catch (err) {
      setPhotoError(messageFor(err))
    } finally {
      setSavingPhoto(false)
    }
  }

  return (
    <section className="settings-section" aria-labelledby="settings-profile">
      <h2 id="settings-profile">Your name and photo</h2>
      <form onSubmit={saveName} noValidate>
        <TextField label="Name" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} error={nameError} />
        <TextField
          label="Goes by"
          autoComplete="nickname"
          placeholder={shortNameOf(name, null)}
          value={goesBy}
          onChange={(e) => setGoesBy(e.target.value)}
        />
        <div className="settings-actions">
          <Button type="submit" busy={savingName}>
            Save name
          </Button>
          {nameSaved && <p role="status">Name saved.</p>}
        </div>
      </form>
      <div className="settings-photo">
        <Avatar person={person} size={64} alone />
        <div className="settings-photo-controls">
          <FilePicker label="Choose a photo" accept={PHOTO_TYPES.join(',')} file={file} onChange={(chosen) => void changePhoto(chosen)} />
          <FormError>{photoError}</FormError>
          <div className="settings-actions">
            <Button busy={savingPhoto} disabled={!file || !!photoError} onClick={() => void savePhoto(file)}>
              Save photo
            </Button>
            {person.photoUrl && (
              <Button variant="secondary" disabled={savingPhoto} onClick={() => void savePhoto(null)}>
                Remove photo
              </Button>
            )}
            {photoSaved && <p role="status">{photoSaved}</p>}
          </div>
        </div>
      </div>
    </section>
  )
}
