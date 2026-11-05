import { useEffect, useRef, useState } from 'react'
import { DeleteIdeaDialog } from './DeleteIdeaDialog'
import './DeleteMenu.css'

type Props = {
  title: string
  variant: 'recipient' | 'group'
  ideaId: string
  onDeleted: () => void
}

// A small menu on an idea row. Its one item, Delete, opens the confirmation.
export function DeleteMenu({ title, variant, ideaId, onDeleted }: Props) {
  const [open, setOpen] = useState(false)
  const [asking, setAsking] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)

  // The dialog has to be gone before focus can come back to the button it was opened from.
  const wasAsking = useRef(false)
  useEffect(() => {
    if (wasAsking.current && !asking) button.current?.focus()
    wasAsking.current = asking
  }, [asking])

  useEffect(() => {
    if (!open) return
    const away = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', away)
    return () => document.removeEventListener('mousedown', away)
  }, [open])

  return (
    <div
      className="delete-menu"
      ref={root}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open) {
          setOpen(false)
          button.current?.focus()
        }
      }}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setOpen(false)}
    >
      <button
        ref={button}
        type="button"
        className="delete-menu-button"
        aria-label={`More actions for ${title}`}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <svg aria-hidden="true" width="18" height="4" viewBox="0 0 18 4" fill="currentColor">
          <circle cx="2" cy="2" r="2" />
          <circle cx="9" cy="2" r="2" />
          <circle cx="16" cy="2" r="2" />
        </svg>
      </button>
      {open && (
        <div className="delete-menu-list">
          <button
            type="button"
            onClick={() => {
              setOpen(false)
              setAsking(true)
            }}
          >
            Delete
          </button>
        </div>
      )}
      {asking && (
        <DeleteIdeaDialog
          variant={variant}
          ideaId={ideaId}
          onDeleted={onDeleted}
          onClose={() => setAsking(false)}
        />
      )}
    </div>
  )
}
