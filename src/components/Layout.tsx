import { useMemo, useState } from 'react'
import { Outlet, useLocation, useMatches } from 'react-router-dom'
import { AppHeader } from './AppHeader'
import { Notice } from './Notice'
import { DraggingContext } from '../lib/dragging'
import { useRestoredNote } from '../lib/drafts'
import { useLiveUpdates } from '../lib/live'
import { useSwitchNotice } from '../lib/switchNotice'
import { useAskBeforeDroppingDrafts } from '../lib/unsaved'
import './Layout.css'

// Listens for live updates from inside the drag context, so it can hold them back during a drag.
function LiveUpdates() {
  useLiveUpdates()
  return null
}

// The frame every page sits in: skip link, header, a notice if the person just
// switched accounts or something they were writing came back, then the page. It also owns whether anything is being dragged, and listens
// for live updates, once, for whoever is signed in, and asks before a page change drops a draft.
export function Layout() {
  useAskBeforeDroppingDrafts()
  const [switchedTo, dismiss] = useSwitchNotice()
  const [restored, dismissRestored] = useRestoredNote(useLocation().pathname)
  const [isDragging, setDragging] = useState(false)
  const dragging = useMemo(() => ({ isDragging, setDragging }), [isDragging])
  // A page with a paper header draws its own, edge to edge, and lays out its own body.
  const ownHeader = useMatches().some((m) => (m.handle as { ownHeader?: boolean } | undefined)?.ownHeader)
  return (
    <DraggingContext.Provider value={dragging}>
      <LiveUpdates />
      <div className="layout">
        <a className="skip-link" href="#main">
          Skip to content
        </a>
        {!ownHeader && <AppHeader />}
        {switchedTo && <Notice onDismiss={dismiss}>You're now signed in as {switchedTo}</Notice>}
        {restored && <Notice onDismiss={dismissRestored}>Restored what you were writing.</Notice>}
        {/* A page with its own header supplies its own main, so the header stays outside it. */}
        {ownHeader ? (
          <Outlet />
        ) : (
          <main id="main" className="page-body">
            <Outlet />
          </main>
        )}
      </div>
    </DraggingContext.Provider>
  )
}
