import { Link } from 'react-router-dom'
import { useSession } from '../lib/session'
import { AccountMenu } from './AccountMenu'
import { Logo } from './Logo'
import './AppHeader.css'

type Props = {
  // Sitting on wrapping paper: the logo goes in a white pill so it reads on any pattern.
  onPaper?: boolean
  // Replaces the logo with a way back to the page this one belongs to.
  back?: { to: string; label: string }
}

// The logo, and the account menu when someone is signed in.
export function AppHeader({ onPaper = false, back }: Props) {
  const { person } = useSession()
  return (
    <header className={onPaper ? 'app-header app-header-on-paper' : 'app-header'}>
      {back ? (
        <Link className="app-header-back" to={back.to}>
          {back.label}
        </Link>
      ) : (
        <Logo />
      )}
      {person && <AccountMenu person={person} />}
    </header>
  )
}
