const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

type ReviewEnv = { DATABASE_URL?: string; APP_URL?: string; MAIL_DRIVER?: string; DB_SCHEMA?: string }

const parse = (url: string | undefined): URL | null => {
  try {
    return url ? new URL(url) : null
  } catch {
    return null
  }
}
const hostOf = (url: string | undefined): string | null => parse(url)?.hostname ?? null

// The review hub wipes data and hands out sign-in links to anyone who can reach it. Each function says
// what's wrong with running it in a place, or nothing if it's safe.

// On this machine (npm run review): nothing that isn't this machine.
export function reviewProblems(env: ReviewEnv): string[] {
  const problems: string[] = []
  if (!LOCAL_HOSTS.has(hostOf(env.DATABASE_URL) ?? '')) problems.push('DATABASE_URL is not a database on this machine')
  if (!LOCAL_HOSTS.has(hostOf(env.APP_URL) ?? '')) problems.push('APP_URL is not on this machine')
  if (env.MAIL_DRIVER !== 'file') problems.push('MAIL_DRIVER is not "file", so real mail could go out')
  // The test schema belongs to the test suite.
  if ((env.DB_SCHEMA || 'public') !== 'public') problems.push('DB_SCHEMA is not "public"')
  return problems
}

const PRODUCTION_REF = 'jnijxewklihdqkipxeid'

type PreviewEnv = { VERCEL_ENV?: string; REVIEW_DB_REF?: string; DATABASE_URL?: string; SUPABASE_URL?: string; MAIL_DRIVER?: string }

// A Supabase database URL names its project either in the host (direct) or the user (pooler).
function databaseRef(url: string | undefined): string | null {
  const u = parse(url)
  if (!u) return null
  const direct = /^db\.([a-z0-9]+)\.supabase\.co$/.exec(u.hostname)
  if (direct) return direct[1]
  const pooled = /^postgres\.([a-z0-9]+)$/.exec(decodeURIComponent(u.username))
  return pooled && u.hostname.endsWith('.pooler.supabase.com') ? pooled[1] : null
}

const apiRef = (url: string | undefined): string | null => /^([a-z0-9]+)\.supabase\.co$/.exec(hostOf(url) ?? '')?.[1] ?? null

// On a Vercel preview it runs only against the staging project that REVIEW_DB_REF names (never
// production), and only with mail kept in the database, not sent.
export function previewProblems(env: PreviewEnv): string[] {
  const problems: string[] = []
  const ref = env.REVIEW_DB_REF
  if (env.VERCEL_ENV !== 'preview') problems.push('this is not a Vercel preview (VERCEL_ENV)')
  if (!ref) problems.push('REVIEW_DB_REF does not name the staging project')
  if (ref === PRODUCTION_REF) problems.push('REVIEW_DB_REF is the production project')
  if (databaseRef(env.DATABASE_URL) !== ref || env.DATABASE_URL?.includes(PRODUCTION_REF)) {
    problems.push('DATABASE_URL is not the staging project')
  }
  if (apiRef(env.SUPABASE_URL) !== ref || env.SUPABASE_URL?.includes(PRODUCTION_REF)) problems.push('SUPABASE_URL is not the staging project')
  if (env.MAIL_DRIVER !== 'database') problems.push('MAIL_DRIVER is not "database", so mail could go out or be lost')
  return problems
}
