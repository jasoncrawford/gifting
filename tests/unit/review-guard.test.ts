import { describe, expect, it } from 'vitest'
import { reviewProblems } from '../../scripts/review/guard.js'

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
