import { Navigate, Outlet, useLocation } from 'react-router-dom'
import { signInPath } from '../lib/nextPath'
import { useSession } from '../lib/session'
import { Button } from './Button'

// Pages inside need a signed-in person. Someone who isn't goes to sign-in and comes back here after.
export function RequireSession() {
  const { status } = useSession()
  const { pathname, search } = useLocation()
  if (status === 'signedOut') return <Navigate to={signInPath(pathname + search)} replace />
  if (status === 'loading') return <p role="status">Loading…</p>
  if (status === 'error') {
    return (
      <div role="alert">
        <p>We couldn't load your account.</p>
        <Button onClick={() => window.location.reload()}>Try again</Button>
      </div>
    )
  }
  return <Outlet />
}
