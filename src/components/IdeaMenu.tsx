import { useEffect, useRef, useState, type Ref } from 'react'
import { DeleteIdeaDialog } from './DeleteIdeaDialog'
import './IdeaMenu.css'

export type MenuItem = { label: string; onSelect: () => void }

type Props = {
  title: string
  items?: MenuItem[]
  // Offered last, and asks first.
  remove?: { variant: 'recipient' | 'group'; ideaId: string; onDeleted: () => void }
  triggerRef?: Ref<HTMLButtonElement>
}

// The ⋯ menu on an idea: whatever can be done to it, with Delete last, behind a confirmation.
export function IdeaMenu({ title, items = [], remove, triggerRef }: Props) {
  const [open, setOpen] = useState(false)
  const [asking, setAsking] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement | null>(null)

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

  if (items.length === 0 && !remove) return null

  const setButton = (el: HTMLButtonElement | null) => {
    button.current = el
    if (typeof triggerRef === 'function') triggerRef(el)
    else if (triggerRef) triggerRef.current = el
  }

  return (
    <div
      className="idea-menu"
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
        ref={setButton}
        type="button"
        className="idea-menu-button"
        aria-label={`More actions for ${title}`}
        aria-expanded={open}
        data-focus-target
        onClick={() => setOpen(!open)}
      >
        <svg aria-hidden="true" width="18" height="4" viewBox="0 0 18 4" fill="currentColor">
          <circle cx="2" cy="2" r="2" />
          <circle cx="9" cy="2" r="2" />
          <circle cx="16" cy="2" r="2" />
        </svg>
      </button>
      {open && (
        <div className="idea-menu-list">
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              onClick={() => {
                setOpen(false)
                button.current?.focus()
                item.onSelect()
              }}
            >
              {item.label}
            </button>
          ))}
          {remove && (
            <button
              type="button"
              className="idea-menu-delete"
              onClick={() => {
                setOpen(false)
                setAsking(true)
              }}
            >
              Delete
            </button>
          )}
        </div>
      )}
      {asking && remove && (
        <DeleteIdeaDialog variant={remove.variant} ideaId={remove.ideaId} onDeleted={remove.onDeleted} onClose={() => setAsking(false)} />
      )}
    </div>
  )
}
