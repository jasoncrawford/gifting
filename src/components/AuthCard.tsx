import type { ReactNode } from 'react'
import { Paper, type PaperPattern } from './Paper'
import './AuthCard.css'

type Props = { title: string; intro?: string; pattern?: PaperPattern; children?: ReactNode }

// The calm card the sign-in screens share: one band of wrapping paper, then plain content.
export function AuthCard({ title, intro, pattern = 'stars', children }: Props) {
  return (
    <section className="auth-card">
      <Paper pattern={pattern} ribbon className="auth-card-paper" />
      <div className="auth-card-body">
        <h1>{title}</h1>
        {intro && <p className="auth-card-intro">{intro}</p>}
        {children}
      </div>
    </section>
  )
}
