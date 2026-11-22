// The review setup wipes data and hands out sign-in links, so it refuses anything that isn't this machine.
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

type ReviewEnv = { DATABASE_URL?: string; APP_URL?: string; MAIL_DRIVER?: string; DB_SCHEMA?: string }

const hostOf = (url: string | undefined): string | null => {
  try {
    return url ? new URL(url).hostname : null
  } catch {
    return null
  }
}

// What's wrong with running here, or nothing if it's safe.
export function reviewProblems(env: ReviewEnv): string[] {
  const problems: string[] = []
  if (!LOCAL_HOSTS.has(hostOf(env.DATABASE_URL) ?? '')) problems.push('DATABASE_URL is not a database on this machine')
  if (!LOCAL_HOSTS.has(hostOf(env.APP_URL) ?? '')) problems.push('APP_URL is not on this machine')
  if (env.MAIL_DRIVER !== 'file') problems.push('MAIL_DRIVER is not "file", so real mail could go out')
  // The test schema belongs to the test suite.
  if ((env.DB_SCHEMA || 'public') !== 'public') problems.push('DB_SCHEMA is not "public"')
  return problems
}
