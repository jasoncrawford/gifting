import { api, setEndingSessionOnPurpose } from './api'
import { supabase } from './supabase'

export const MIN_PASSWORD = 8

// Said beside an empty password box when one was typed there before the page was lost. Passwords are
// never kept on the device (see drafts.ts).
export const PASSWORD_NOT_KEPT = "The password you typed wasn't kept. Type it again."

type Answer = { access_token?: string; refresh_token?: string; signInAgain?: boolean }

// Sets the password with a single-use token (from the link settings mails, or from finishing sign-up).
// Doing so ends every session on the server; the new one arrives with the answer and is put in place
// here. 'signInAgain' means the password is saved but no session could be put in place: the caller
// should send the person to sign in, where the old session is ended (see SignIn). Throws if the
// server refuses, with the session left as it was.
export async function savePassword(sensitiveToken: string, password: string): Promise<'saved' | 'signInAgain'> {
  setEndingSessionOnPurpose(true)
  let result: Answer
  try {
    result = await api<Answer>('/api/account/password', { method: 'POST', json: { sensitiveToken, password } })
  } catch (err) {
    setEndingSessionOnPurpose(false)
    throw err
  }
  if (result.access_token && result.refresh_token) {
    const { error } = await supabase.auth.setSession({ access_token: result.access_token, refresh_token: result.refresh_token })
    if (!error) {
      setEndingSessionOnPurpose(false)
      return 'saved'
    }
  }
  return 'signInAgain'
}
