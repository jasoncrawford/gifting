import type { ReactNode } from 'react'
import './Paper.css'

export type PaperPattern = 'stars' | 'confetti' | 'flowers' | 'arcs' | 'clouds'

type Props = {
  pattern: PaperPattern
  // Adds a ribbon across the paper with a bow on top.
  ribbon?: boolean
  // The quiet version of the paper: its motifs in shades of its ground color.
  tonal?: boolean
  className?: string
  children?: ReactNode
}

// Wrapping paper: the app's signature. The paper and ribbon are decoration only.
export function Paper({ pattern, ribbon = false, tonal = false, className, children }: Props) {
  return (
    <div className={['paper', className].filter(Boolean).join(' ')}>
      <div className="paper-art" aria-hidden="true" style={{ backgroundImage: `url(/paper/${tonal ? 'tonal/' : ''}paper-${pattern}.svg)` }} />
      {ribbon && (
        <>
          <span className="paper-ribbon" aria-hidden="true" />
          <svg className="paper-bow" aria-hidden="true" viewBox="0 0 120 70" width="84" height="49">
            <path d="M60 42C40 4 4 4 10 30c3 18 30 18 50 12z" fill="var(--ribbon)" />
            <path d="M60 42c20-38 56-38 50-12-3 18-30 18-50 12z" fill="var(--ribbon)" />
            <rect x="49" y="30" width="22" height="22" rx="7" fill="var(--pink)" />
          </svg>
        </>
      )}
      {children && <div className="paper-content">{children}</div>}
    </div>
  )
}
