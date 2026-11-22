type Source = Record<string, string | undefined>

function required(source: Source, name: string): string {
  const value = source[name]
  if (!value) throw new Error(`Missing environment variable ${name}`)
  return value
}

function mailDriver(source: Source): 'resend' | 'file' {
  const value = required(source, 'MAIL_DRIVER')
  if (value !== 'resend' && value !== 'file') {
    throw new Error(`MAIL_DRIVER must be "resend" or "file", got "${value}"`)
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
    APP_URL: required(source, 'APP_URL'),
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
