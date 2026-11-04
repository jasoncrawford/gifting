import { useLocation, useNavigate } from 'react-router-dom'

// When an email link signs in a different person from the one already signed in,
// the page it lands on says so. The name travels in the navigation state.
export type SwitchState = { switchedTo?: string } | null

export function useSwitchNotice(): [string | null, () => void] {
  const { state, pathname, search } = useLocation()
  const navigate = useNavigate()
  const name = (state as SwitchState)?.switchedTo ?? null
  return [name, () => navigate(pathname + search, { replace: true, state: null })]
}
