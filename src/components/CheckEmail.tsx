import { AuthCard } from './AuthCard'
import { Button } from './Button'

// Shown after any request for a sign-in link. It answers the same way whatever
// the address, so it can't be used to find out who has an account.
export function CheckEmail({ onBack }: { onBack: () => void }) {
  return (
    <AuthCard title="Check your email">
      <p>If that address has an account, we've sent a link.</p>
      <p>Open it on this device to sign in. The link works for 30 days.</p>
      <Button variant="secondary" onClick={onBack}>
        Use a different address
      </Button>
    </AuthCard>
  )
}
