import { useQuery } from '@tanstack/react-query'
import { useSyncExternalStore } from 'react'
import { api } from './api'
import { dropDrafts } from './drafts'
import { queryClient } from './queryClient'
import { supabase } from './supabase'

export type Account = {
  id: string
  name: string
  shortName: string
  email: string
  photoUrl: string | null
  emailPreferences: { allEmailOff: boolean }
  emailStatus: 'ok' | 'bounced' | 'complained'
  hasPassword: boolean
  googleConnected: boolean
  photoPromptedAt: string | null
  eventPhotoPromptedAt: string | null
}

// Who goes to the welcome page before anything else: someone with no name yet (a new sign-up), and
// someone who has never been asked about a photo and has none (an invitee signing in for the first time).
// Saving the welcome page marks the photo as asked about.
export function needsWelcome(account: Pick<Account, 'name' | 'photoUrl' | 'photoPromptedAt'>): boolean {
  return account.name === '' || (!account.photoUrl && !account.photoPromptedAt)
}

export const accountQuery = {
  queryKey: ['account'],
  queryFn: () => api<Account>('/api/account'),
}

// undefined until the stored session has been read; then the signed-in user's id, or null.
let userId: string | null | undefined
const listeners = new Set<() => void>()

supabase.auth.onAuthStateChange((_event, session) => {
  const next = session?.user.id ?? null
  // Whatever was cached belongs to the previous person.
  if (userId !== undefined && userId !== next) queryClient.clear()
  userId = next
  listeners.forEach((l) => l())
})

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}
const snapshot = () => userId

export type SessionStatus = 'loading' | 'signedOut' | 'signedIn' | 'error'

export function useSession(): { person: Account | null; status: SessionStatus; retry: () => void } {
  const who = useSyncExternalStore(subscribe, snapshot)
  const account = useQuery({ ...accountQuery, enabled: !!who })
  const retry = () => void account.refetch()
  if (who === undefined) return { person: null, status: 'loading', retry }
  if (who === null) return { person: null, status: 'signedOut', retry }
  if (account.data) return { person: account.data, status: 'signedIn', retry }
  return { person: null, status: account.isError ? 'error' : 'loading', retry }
}

// Signing out on purpose: whatever the person was writing is dropped from the device too. (A session
// that runs out keeps it, for them to come back to: see endSession in api.ts.)
export async function signOut(): Promise<void> {
  dropDrafts()
  await supabase.auth.signOut({ scope: 'local' })
}
