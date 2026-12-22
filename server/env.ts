type Source = Record<string, string | undefined>

function required(source: Source, name: string): string {
  const value = source[name]
  if (!value) throw new Error(`Missing environment variable ${name}`)
  return value
}

// resend sends; file and database keep the mail instead, in a folder or a table, for reading in the review hub.
function mailDriver(source: Source): 'resend' | 'file' | 'database' {
  const value = required(source, 'MAIL_DRIVER')
  if (value !== 'resend' && value !== 'file' && value !== 'database') {
    throw new Error(`MAIL_DRIVER must be "resend", "file" or "database", got "${value}"`)
  }
  return value
}

function poolMax(source: Source): number {
  const value = source.DB_POOL_MAX
  if (!value) return 10
  const max = Number(value)
  if (!Number.isInteger(max) || max < 1) throw new Error(`DB_POOL_MAX must be a positive whole number, got "${value}"`)
  return max
}

// A preview's links go to the preview itself: its branch address, which stays put as new commits deploy.
// Otherwise a link emailed from a preview would open production.
function appUrl(source: Source): string {
  if (source.VERCEL_ENV === 'preview' && source.VERCEL_BRANCH_URL) return `https://${source.VERCEL_BRANCH_URL}`
  return required(source, 'APP_URL')
}

export function loadEnv(source: Source) {
  const driver = mailDriver(source)
  // Without these the app would start and then fail every send, or refuse every webhook.
  const forResend = (name: string) => (driver === 'resend' ? required(source, name) : source[name] ?? '')
  return {
    DATABASE_URL: required(source, 'DATABASE_URL'),
    DB_SCHEMA: source.DB_SCHEMA || 'public',
    DB_POOL_MAX: poolMax(source),
    SUPABASE_URL: required(source, 'SUPABASE_URL'),
    SUPABASE_ANON_KEY: required(source, 'SUPABASE_ANON_KEY'),
    SUPABASE_SERVICE_KEY: required(source, 'SUPABASE_SERVICE_KEY'),
    APP_URL: appUrl(source),
    MAIL_DOMAIN: required(source, 'MAIL_DOMAIN'),
    MAIL_DRIVER: driver,
    MAIL_FILE_DIR: source.MAIL_FILE_DIR ?? '',
    RESEND_API_KEY: forResend('RESEND_API_KEY'),
    RESEND_WEBHOOK_SECRET: forResend('RESEND_WEBHOOK_SECRET'),
    CRON_SECRET: required(source, 'CRON_SECRET'),
    LINK_SECRET: required(source, 'LINK_SECRET'),
  }
}

export const env = loadEnv(process.env)
