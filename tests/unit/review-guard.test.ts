import { describe, expect, it } from 'vitest'
import { previewProblems, reviewProblems } from '../../server/review/guard.js'

const local = {
  DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:55322/postgres',
  APP_URL: 'http://localhost:3000',
  MAIL_DRIVER: 'file',
}

describe('the review setup', () => {
  it('runs against this machine', () => {
    expect(reviewProblems(local)).toEqual([])
  })

  it.each([
    ['a hosted database', { DATABASE_URL: 'postgresql://u:p@db.abc.supabase.co:5432/postgres' }],
    ['a host that only starts with localhost', { DATABASE_URL: 'postgresql://u:p@localhost.example.com/postgres' }],
    ['no database', { DATABASE_URL: undefined }],
    ['a database address it cannot read', { DATABASE_URL: 'not a url' }],
    ['a deployed app', { APP_URL: 'https://underwraps.example' }],
    ['real mail', { MAIL_DRIVER: 'resend' }],
    ['the test schema', { DB_SCHEMA: 'test' }],
  ])('refuses %s', (_name, change) => {
    expect(reviewProblems({ ...local, ...change })).toHaveLength(1)
  })
})

// On a Vercel preview, the hub signs anyone in as anyone. It may run only against the staging project
// that REVIEW_DB_REF names, never production (jnijxewklihdqkipxeid), and only with mail kept, not sent.
describe('the review hub on a preview', () => {
  const staging = 'stagingref0000000000'
  const preview = {
    VERCEL_ENV: 'preview',
    REVIEW_DB_REF: staging,
    DATABASE_URL: `postgresql://postgres.${staging}:pw@aws-0-us-west-2.pooler.supabase.com:6543/postgres`,
    SUPABASE_URL: `https://${staging}.supabase.co`,
    MAIL_DRIVER: 'database',
  }

  it('runs against the staging project it names', () => {
    expect(previewProblems(preview)).toEqual([])
    expect(previewProblems({ ...preview, DATABASE_URL: `postgresql://postgres:pw@db.${staging}.supabase.co:5432/postgres` })).toEqual([])
  })

  it.each([
    ['production', { VERCEL_ENV: 'production' }],
    ['a deploy Vercel does not call a preview', { VERCEL_ENV: undefined }],
    ['no staging project named', { REVIEW_DB_REF: undefined }],
    ['the production project named as staging', {
      REVIEW_DB_REF: 'jnijxewklihdqkipxeid',
      DATABASE_URL: 'postgresql://postgres.jnijxewklihdqkipxeid:pw@aws-0-us-west-2.pooler.supabase.com:6543/postgres',
      SUPABASE_URL: 'https://jnijxewklihdqkipxeid.supabase.co',
    }],
    ['the production database', { DATABASE_URL: 'postgresql://postgres.jnijxewklihdqkipxeid:pw@aws-0-us-west-2.pooler.supabase.com:6543/postgres' }],
    ['the production database, directly', { DATABASE_URL: 'postgresql://postgres:pw@db.jnijxewklihdqkipxeid.supabase.co:5432/postgres' }],
    ['production auth', { SUPABASE_URL: 'https://jnijxewklihdqkipxeid.supabase.co' }],
    ['some other database', { DATABASE_URL: 'postgresql://postgres.otherref:pw@aws-0-us-west-2.pooler.supabase.com:6543/postgres' }],
    ['a database whose name only contains the staging ref', { DATABASE_URL: `postgresql://postgres:pw@db.${staging}.supabase.co.evil.example:5432/postgres` }],
    ['a database address it cannot read', { DATABASE_URL: 'not a url' }],
    ['auth on a host that only starts with the staging ref', { SUPABASE_URL: `https://${staging}.supabase.co.evil.example` }],
    ['real mail', { MAIL_DRIVER: 'resend' }],
    ['mail on a disk no other request can read', { MAIL_DRIVER: 'file' }],
  ])('refuses %s', (_name, change) => {
    expect(previewProblems({ ...preview, ...change }).length).toBeGreaterThan(0)
  })
})
