import { Link } from 'react-router-dom'
import './Logo.css'

// A little wrapped present and the name. Links home.
export function Logo() {
  return (
    <Link to="/" className="logo">
      <span className="logo-mark" aria-hidden="true" />
      Under Wraps
    </Link>
  )
}
