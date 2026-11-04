import { Outlet } from 'react-router-dom'
import { AppHeader } from './AppHeader'
import { Notice } from './Notice'
import { useSwitchNotice } from '../lib/switchNotice'
import './Layout.css'

// The frame every page sits in: skip link, header, a notice if the person just
// switched accounts, then the page.
export function Layout() {
  const [switchedTo, dismiss] = useSwitchNotice()
  return (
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
  )
}
