import type { ReactNode } from 'react'
import './Notice.css'

// A small, plain note. Announced politely to screen readers.
export function Notice({ children, onDismiss }: { children: ReactNode; onDismiss?: () => void }) {
  return (
    <div className="notice" role="status">
      <span>{children}</span>
      {onDismiss && (
        <button type="button" className="notice-dismiss" onClick={onDismiss}>
          Dismiss
        </button>
      )}
    </div>
  )
}
