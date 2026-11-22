import { useEffect, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { ConfirmEmail } from '../components/settings/ConfirmEmail'
import { EmailSection } from '../components/settings/EmailSection'
import { ProfileSection } from '../components/settings/ProfileSection'
import { SignInSection } from '../components/settings/SignInSection'
import { useSession } from '../lib/session'
import './Settings.css'

// The signed-in person's own settings. An emailed link opens it with a one-use token in the address
// (?sensitive= to change the email or password or delete the account, ?confirmEmail= to confirm a new
// address). The token is kept in memory and taken out of the address bar straight away.
export function Settings() {
  const { person } = useSession()
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const [token, setToken] = useState(() => params.get('sensitive'))
  const [confirmToken] = useState(() => params.get('confirmEmail'))
  const [expired, setExpired] = useState(false)
  const [done, setDone] = useState<string | null>(null)

  // A link opened while the page is already showing replaces the token it holds.
  const arrived = params.get('sensitive')
  useEffect(() => {
    if (arrived) setToken(arrived)
  }, [arrived])

  useEffect(() => {
    if (params.has('sensitive') || params.has('confirmEmail')) navigate('/settings', { replace: true })
  }, [params, navigate])

  if (!person) return null
  return (
    <div className="settings">
      <h1>Settings</h1>
      {confirmToken && <ConfirmEmail token={confirmToken} />}
      {done && <p role="status" className="settings-done">{done}</p>}
      <ProfileSection person={person} />
      <EmailSection person={person} />
      <SignInSection
        person={person}
        token={token}
        expired={expired}
        onSpent={(message) => {
          setToken(null)
          setExpired(false)
          setDone(message)
        }}
        onExpired={() => {
          setToken(null)
          setExpired(true)
        }}
      />
    </div>
  )
}
