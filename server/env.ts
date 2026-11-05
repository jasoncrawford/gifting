function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing environment variable ${name}`)
  return value
}

function mailDriver(): 'resend' | 'file' {
  const value = required('MAIL_DRIVER')
  if (value !== 'resend' && value !== 'file') {
    throw new Error(`MAIL_DRIVER must be "resend" or "file", got "${value}"`)
  }
  return value
}

export const env = {
  DATABASE_URL: required('DATABASE_URL'),
  DB_SCHEMA: process.env.DB_SCHEMA || 'public',
  SUPABASE_URL: required('SUPABASE_URL'),
  SUPABASE_ANON_KEY: required('SUPABASE_ANON_KEY'),
  SUPABASE_SERVICE_KEY: required('SUPABASE_SERVICE_KEY'),
  APP_URL: required('APP_URL'),
  MAIL_DOMAIN: required('MAIL_DOMAIN'),
  MAIL_DRIVER: mailDriver(),
  MAIL_FILE_DIR: process.env.MAIL_FILE_DIR ?? '',
  RESEND_API_KEY: process.env.RESEND_API_KEY ?? '',
  RESEND_WEBHOOK_SECRET: process.env.RESEND_WEBHOOK_SECRET ?? '',
  CRON_SECRET: required('CRON_SECRET'),
  LINK_SECRET: required('LINK_SECRET'),
}
