import { Navigate, Outlet, useLocation } from 'react-router-dom'
import { signInPath } from '../lib/nextPath'
import { useSession } from '../lib/session'
import { Button } from './Button'

// Pages inside need a signed-in person. Someone who isn't goes to sign-in and comes back here after.
// A different person signing in passes through 'loading' (the account is asked for again), which unmounts the
// page and every draft and piece of local state in it: nothing of the previous person survives on screen.
export function RequireSession() {
  const { status, retry } = useSession()
  const { pathname, search } = useLocation()
  if (status === 'signedOut') return <Navigate to={signInPath(pathname + search)} replace />
  if (status === 'loading') return <p role="status">Loading…</p>
  if (status === 'error') {
    return (
      <div role="alert">
        <p>We couldn't load your account.</p>
        <Button onClick={retry}>Try again</Button>
      </div>
    )
  }
  return <Outlet />
}
