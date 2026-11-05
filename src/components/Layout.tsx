import { useMemo, useState } from 'react'
import { Outlet } from 'react-router-dom'
import { AppHeader } from './AppHeader'
import { Notice } from './Notice'
import { DraggingContext } from '../lib/dragging'
import { useLiveUpdates } from '../lib/live'
import { useSwitchNotice } from '../lib/switchNotice'
import './Layout.css'

// Listens for live updates from inside the drag context, so it can hold them back during a drag.
function LiveUpdates() {
  useLiveUpdates()
  return null
}

// The frame every page sits in: skip link, header, a notice if the person just
// switched accounts, then the page. It also owns whether anything is being dragged, and listens
// for live updates, once, for whoever is signed in.
export function Layout() {
  const [switchedTo, dismiss] = useSwitchNotice()
  const [isDragging, setDragging] = useState(false)
  const dragging = useMemo(() => ({ isDragging, setDragging }), [isDragging])
  return (
    <DraggingContext.Provider value={dragging}>
      <LiveUpdates />
      <div className="layout">
        <a className="skip-link" href="#main">
          Skip to content
        </a>
        <AppHeader />
        {switchedTo && <Notice onDismiss={dismiss}>You're now signed in as {switchedTo}</Notice>}
        <main id="main" className="layout-main">
          <Outlet />
        </main>
      </div>
    </DraggingContext.Provider>
  )
}
