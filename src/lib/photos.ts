import { api } from './api'

export const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif']
export const PHOTOS_MAX = 10
export const PHOTO_BYTES_MAX = 10 * 1024 * 1024

// Why a photo can't be added, in words for the person, or null if it can. `already` counts those on the comment.
export function photoProblem(file: File, already: number): string | null {
  if (!PHOTO_TYPES.includes(file.type)) return 'Photos can be JPEG, PNG, WebP or GIF.'
  if (file.size > PHOTO_BYTES_MAX) return 'Photos can be up to 10 MB.'
  if (already >= PHOTOS_MAX) return `Add up to ${PHOTOS_MAX} photos to a comment.`
  return null
}

// Sends a photo to storage through a signed address the server issues for this idea, and returns the path to post.
export async function uploadPhoto(ideaId: string, file: File): Promise<string> {
  const { uploadUrl, path } = await api<{ uploadUrl: string; path: string }>('/api/uploads', {
    method: 'POST',
    json: { ideaId, contentType: file.type, size: file.size },
  })
  const body = new FormData()
  body.append('cacheControl', '3600')
  body.append('', file)
  const res = await fetch(uploadUrl, { method: 'PUT', body, headers: { 'x-upsert': 'false' } })
  if (!res.ok) throw new Error('Upload failed')
  return path
}
