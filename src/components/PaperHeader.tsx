import type { ReactNode } from 'react'
import { AppHeader } from './AppHeader'
import { Paper, type PaperPattern } from './Paper'
import './PaperHeader.css'

type Props = {
  pattern: PaperPattern
  // Where the ribbon runs, as a share of the width, and its color.
  ribbonAt: number
  ribbonColor: string
  back?: { to: string; label: string }
  children?: ReactNode
}

// The top of a page, drawn on wrapping paper the full width of the screen with the header inside it.
export function PaperHeader({ pattern, ribbonAt, ribbonColor, back, children }: Props) {
  return (
    <Paper pattern={pattern} className="paper-header">
      <span className="paper-header-ribbon" aria-hidden="true" style={{ left: `${ribbonAt}%`, background: ribbonColor }} />
      <AppHeader onPaper back={back} />
      {children}
    </Paper>
  )
}
