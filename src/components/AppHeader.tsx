import { useSession } from '../lib/session'
import { AccountMenu } from './AccountMenu'
import { Logo } from './Logo'
import './AppHeader.css'

// The logo, and the account menu when someone is signed in.
export function AppHeader() {
  const { person } = useSession()
  return (
    <header className="app-header">
      <Logo />
      {person && <AccountMenu person={person} />}
    </header>
  )
}
