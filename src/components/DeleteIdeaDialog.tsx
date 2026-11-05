import { useQueryClient } from '@tanstack/react-query'
import { useId, useState } from 'react'
import { api, ApiError } from '../lib/api'
import { Button } from './Button'
import { FormError } from './FormError'
import { Modal } from './Modal'
import './DeleteIdeaDialog.css'

// The recipient's wording can't mention comments or decisions, which are hidden from them.
const WORDING = {
  recipient:
    "Delete this for everyone? Use this for mistakes. If you just don't want it anymore, choose 'I changed my mind' so the group knows.",
  group:
    "Delete this idea and its comments for everyone? Use this for mistakes or junk. If you've decided against it, mark it No instead.",
}

type Props = {
  variant: 'recipient' | 'group'
  ideaId: string
  // Called once the idea is gone.
  onDeleted: () => void
  onClose: () => void
}

// Asks before deleting an idea for everyone, and points to the gentler options.
export function DeleteIdeaDialog({ variant, ideaId, onDeleted, onClose }: Props) {
  const queryClient = useQueryClient()
  const id = useId()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function remove() {
    setBusy(true)
    setError(null)
    try {
      await api(`/api/ideas/${ideaId}`, { method: 'DELETE' })
      queryClient.removeQueries({ queryKey: ['idea', ideaId] })
      await queryClient.invalidateQueries({ queryKey: ['event'] })
      onDeleted()
    } catch (err) {
      setError(err instanceof ApiError && err.status < 500 ? err.message : "That didn't delete. Try again.")
      setBusy(false)
    }
  }

  return (
    <Modal labelledBy={id} onClose={onClose}>
      <p id={id} className="delete-dialog-text">
        {WORDING[variant]}
      </p>
      <FormError>{error}</FormError>
      <div className="modal-actions">
        <Button variant="secondary" autoFocus onClick={onClose}>
          Cancel
        </Button>
        <Button className="delete-dialog-confirm" busy={busy} onClick={remove}>
          Delete for everyone
        </Button>
      </div>
    </Modal>
  )
}
