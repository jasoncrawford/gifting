import { useLocation } from 'react-router-dom'
import { signInPath } from '../lib/nextPath'
import { useSession } from '../lib/session'
import { LinkButton } from './Button'
import { PaperBand } from './PaperBand'
import './NotFound.css'

// One page for a route that doesn't exist, an item that is hidden, and one the
// viewer isn't a member of. It says nothing that tells them apart.
export function NotFound() {
  const { pathname, search } = useLocation()
  const { status } = useSession()
  return (
    <div className="not-found">
      <PaperBand pattern="arcs" />
      <h1>We can't find that page</h1>
      <p>It may have moved, or you may need to sign in to see it.</p>
      {status === 'signedOut' && <LinkButton to={signInPath(pathname + search)}>Sign in</LinkButton>}
      {status === 'signedIn' && <LinkButton to="/">Go home</LinkButton>}
    </div>
  )
}
