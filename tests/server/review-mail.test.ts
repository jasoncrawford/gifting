import { beforeEach, describe, expect, it } from 'vitest'
import { databaseMailbox } from '../../server/email/mailer.js'

// Where a preview keeps its mail: Vercel has no disk that two requests share.
describe('the database mailbox', () => {
  const message = (subject: string) => ({
    to: 'sam@example.test',
    from: 'Under Wraps <hello@mail.example.test>',
    replyTo: 'reply@mail.example.test',
    subject,
    html: '<p>Hi</p>',
    text: 'Hi',
    headers: { 'List-Unsubscribe': '<https://x.test/u>' },
    idempotencyKey: 'key-1',
  })

  beforeEach(() => databaseMailbox.clear())

  it('keeps what is sent and gives it back in order, as the file mailbox does', async () => {
    const first = await databaseMailbox.send(message('First'))
    const second = await databaseMailbox.send(message('Second'))
    const mail = await databaseMailbox.read()
    expect(mail.map((m) => [m.id, m.subject])).toEqual([[first.id, 'First'], [second.id, 'Second']])
    const { idempotencyKey: _key, ...rest } = message('First')
    expect(mail[0]).toMatchObject(rest)
    expect(mail[0]).not.toHaveProperty('idempotencyKey')
    expect(Date.parse(mail[0].sentAt)).not.toBeNaN()
  })

  it('clears', async () => {
    await databaseMailbox.send(message('Gone'))
    await databaseMailbox.clear()
    expect(await databaseMailbox.read()).toEqual([])
  })
})
