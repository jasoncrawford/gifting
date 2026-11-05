import type { ReactNode } from 'react'
import { AppHeader } from './AppHeader'

// For a page that draws its own header on paper, when it has nothing to draw one for yet (loading, not
// found, failed): the ordinary header, then the message.
export function PlainPage({ children }: { children: ReactNode }) {
  return (
    <>
      <AppHeader />
      <main id="main" className="page-body">
        {children}
      </main>
    </>
  )
}
