function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing environment variable ${name}`)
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
  MAIL_DRIVER: required('MAIL_DRIVER'),
  MAIL_FILE_DIR: process.env.MAIL_FILE_DIR ?? '',
  RESEND_API_KEY: process.env.RESEND_API_KEY ?? '',
  RESEND_WEBHOOK_SECRET: process.env.RESEND_WEBHOOK_SECRET ?? '',
  CRON_SECRET: required('CRON_SECRET'),
}
