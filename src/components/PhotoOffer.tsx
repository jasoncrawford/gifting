import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { api, ApiError } from '../lib/api'
import { clearPhotoOffer } from '../lib/photoOffer'
import { Button } from './Button'
import { FormError } from './FormError'
import './PhotoOffer.css'

const TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif']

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
  const [file, setFile] = useState<File | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function finish(photoPath: string | null) {
    await api('/api/account', { method: 'PATCH', json: { ...(photoPath ? { photoPath } : {}), [prompt]: true } })
    clearPhotoOffer()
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
      const body = new FormData()
      body.append('cacheControl', '3600')
      body.append('', file)
      const res = await fetch(uploadUrl, { method: 'PUT', body, headers: { 'x-upsert': 'false' } })
      if (!res.ok) throw new Error('Upload failed')
      await finish(path)
    })

  return (
    <section className="photo-offer" aria-labelledby="photo-offer-title">
      <h2 id="photo-offer-title">Add a photo</h2>
      <p>It helps the group know it's you. You can skip this.</p>
      <label className="photo-offer-file">
        <span className="visually-hidden">Choose a photo</span>
        <input
          type="file"
          accept={TYPES.join(',')}
          onChange={(e) => {
            const chosen = e.target.files?.[0] ?? null
            setFile(chosen)
            setError(chosen && !TYPES.includes(chosen.type) ? 'Photos can be JPEG, PNG, WebP or GIF.' : null)
          }}
        />
      </label>
      <FormError>{error}</FormError>
      <div className="photo-offer-actions">
        <Button busy={busy} disabled={!file || !TYPES.includes(file.type)} onClick={save}>
          Save photo
        </Button>
        <Button variant="quiet" disabled={busy} onClick={() => run(() => finish(null))}>
          Skip
        </Button>
      </div>
    </section>
  )
}
