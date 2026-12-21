import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { signOut, type Account } from '../lib/session'
import { confirmDroppingDrafts, DROP_DRAFTS } from '../lib/unsaved'
import { Avatar } from './Avatar'
import './AccountMenu.css'

export function AccountMenu({ person }: { person: Account }) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const navigate = useNavigate()

  useEffect(() => {
    if (!open) return
    const away = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', away)
    return () => document.removeEventListener('mousedown', away)
  }, [open])

  const close = () => {
    setOpen(false)
    button.current?.focus()
  }

  return (
    <div
      className="account-menu"
      ref={root}
      onKeyDown={(e) => e.key === 'Escape' && open && close()}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setOpen(false)}
    >
      <button
        ref={button}
        type="button"
        className="account-menu-button"
        aria-label={`Signed in as ${person.name || person.email}`}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Avatar person={person} size={44} />
      </button>
      {open && (
        <div className="account-menu-list">
          <Link to="/settings" onClick={() => setOpen(false)}>
            Settings
          </Link>
          <button
            type="button"
            onClick={async () => {
              // Signing out takes the page away, draft and all: ask before, not after.
              if (!confirmDroppingDrafts()) return
              await signOut()
              navigate('/sign-in', { state: DROP_DRAFTS })
            }}
          >
            Sign out
          </button>
        </div>
      )}
    </div>
  )
}
