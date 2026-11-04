import { useState } from 'react'
import { supabase } from '../lib/supabase'
import { Button } from './Button'
import { FormError } from './FormError'

// Only where Google is set up: it isn't configured locally.
export const googleEnabled = Boolean(import.meta.env.VITE_GOOGLE_ENABLED)

export function GoogleButton({ next }: { next: string }) {
  const [error, setError] = useState<string | null>(null)
  async function start() {
    setError(null)
    const { error } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo: window.location.origin + next },
    })
    if (error) setError("Google sign-in isn't available right now.")
  }
  return (
    <>
      <Button variant="secondary" onClick={start}>
        Continue with Google
      </Button>
      <FormError>{error}</FormError>
    </>
  )
}
