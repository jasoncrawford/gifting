import { createClient } from '@supabase/supabase-js'
import ws from 'ws'
import { env } from './env.js'

// ws: passed explicitly, so Realtime doesn't depend on whatever WebSocket the runtime has.
const options = { auth: { persistSession: false, autoRefreshToken: false }, realtime: { transport: ws as never } }

// Admin client: verifies tokens, manages auth users, signs storage URLs.
export const service = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_KEY, options)

// A fresh anon client for each use, so a session from verifyOtp never sits on a shared one.
export const anonClient = () => createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, options)
