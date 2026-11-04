import { createClient } from '@supabase/supabase-js'

// The one browser client. It is for sign-in and Realtime only: app data always
// goes through the API, never `.from(...)`.
export const supabase = createClient(import.meta.env.VITE_SUPABASE_URL, import.meta.env.VITE_SUPABASE_ANON_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
})
