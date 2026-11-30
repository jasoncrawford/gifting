import type { ReactNode } from 'react'
import { AuthCard } from './AuthCard'
import { Button } from './Button'

// Shown after asking for an emailed link. Each form says the same thing whatever the address, so
// neither can be used to find out who has an account: sign-in says "if that address has an account",
// and sign-up says a link is on its way (an address that already has an account gets a sign-in link
// that explains why).
export function CheckEmail({ onBack, children }: { onBack: () => void; children?: ReactNode }) {
  return (
    <AuthCard title="Check your email">
      {children ?? (
        <>
          <p>If that address has an account, we've sent a link.</p>
          <p>Open it on this device to sign in. The link works for 30 days.</p>
        </>
      )}
      <Button variant="secondary" onClick={onBack}>
        Use a different address
      </Button>
    </AuthCard>
  )
}
