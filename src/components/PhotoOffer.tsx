import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { api, ApiError } from '../lib/api'
import { PHOTO_TYPES, putToSignedUrl } from '../lib/photos'
import { useKeepDraft, useKeptDraft } from '../lib/drafts'
import { useDraft } from '../lib/unsaved'
import { Button } from './Button'
import { FilePicker } from './FilePicker'
import { FormError } from './FormError'
import './PhotoOffer.css'

type Upload = { uploadUrl: string; path: string }

type Props = {
  // Which "asked already" mark either answer sets: the first offer, or the one made when an event is created.
  prompt?: 'photoPromptedAt' | 'eventPhotoPromptedAt'
  onDone?: () => void
}

// Asks once for a photo, with Skip. Either answer is remembered by the server,
// so it isn't asked again.
export function PhotoOffer({ prompt = 'photoPromptedAt', onDone }: Props) {
  const queryClient = useQueryClient()
  const draftKey = `photo-offer:${prompt}`
  const [file, setFile] = useState<File | null>(useKeptDraft<File>(draftKey) ?? null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Chosen and not saved. Skip leaves it on purpose.
  useDraft(file !== null && !busy)
  // Kept on the device until saved, so one cut off on its way comes back.
  useKeepDraft(draftKey, file)

  async function finish(photoPath: string | null) {
    await api('/api/account', { method: 'PATCH', json: { ...(photoPath ? { photoPath } : {}), [prompt]: true } })
    await queryClient.invalidateQueries({ queryKey: ['account'] })
    onDone?.()
  }

  async function run(work: () => Promise<void>) {
    setBusy(true)
    setError(null)
    try {
      await work()
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "That didn't work. Try again.")
    } finally {
      setBusy(false)
    }
  }

  const save = () =>
    run(async () => {
      if (!file) return
      const { uploadUrl, path } = await api<Upload>('/api/account/photo', { method: 'POST', json: { contentType: file.type } })
      await putToSignedUrl(uploadUrl, file)
      await finish(path)
    })

  return (
    <section className="photo-offer" aria-labelledby="photo-offer-title">
      <h2 id="photo-offer-title">Add a photo</h2>
      <p>It helps the group know it's you. You can skip this.</p>
      <FilePicker
        label="Choose a photo"
        accept={PHOTO_TYPES.join(',')}
        file={file}
        onChange={(chosen) => {
          setFile(chosen)
          setError(chosen && !PHOTO_TYPES.includes(chosen.type) ? 'Photos can be JPEG, PNG, WebP or GIF.' : null)
        }}
      />
      <FormError>{error}</FormError>
      <div className="photo-offer-actions">
        <Button busy={busy} disabled={!file || !PHOTO_TYPES.includes(file.type)} onClick={save}>
          Save photo
        </Button>
        <Button variant="quiet" disabled={busy} onClick={() => run(() => finish(null))}>
          Skip
        </Button>
      </div>
    </section>
  )
}
