import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { backgroundSettled } from '../../server/background.js'
import { sql } from '../../server/db.js'
import { linkFor } from '../../server/auth/links.js'
import { processInbound, resendFetchers, type InboundDeps, type Outcome, type ReceivedAttachment } from '../../server/email/inbound.js'
import { replyAddress } from '../../server/email/headers.js'
import { setMailerForTest, type OutgoingMail } from '../../server/email/mailer.js'
import { env } from '../../server/env.js'
import { Comment } from '../../server/models/comment.js'
import { ReplyToken } from '../../server/models/reply-token.js'
import { service } from '../../server/supabase.js'
import { addDays } from '../../shared/calendar/dates.js'
import { christmasFixture, CHRISTMAS, type Fixture, type FixturePerson } from './helpers/fixtures.js'
import { holds, wrappedTokens } from './helpers/wrapped-tokens.js'

afterEach(() => {
  setMailerForTest(null)
  vi.restoreAllMocks()
})

type Any = Fixture<string, string>
const NOW = new Date('2026-11-10T15:00:00Z')

const captureMail = () => {
  const sent: OutgoingMail[] = []
  setMailerForTest(async (m) => {
    sent.push(m)
    return { id: randomUUID() }
  })
  return sent
}

// --- file bytes ---
const pad = (head: number[], size: number) => {
  const out = new Uint8Array(size)
  out.set(head)
  return out
}
const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const png = (size = 20_000) => pad(PNG_HEAD, size)
const jpeg = (size = 20_000) => pad([0xff, 0xd8, 0xff, 0xe0], size)
const gif = (size = 20_000) => pad([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], size)
const webp = (size = 20_000) => pad([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50], size)
const pdf = (size = 20_000) => pad([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37], size)

type Att = {
  filename?: string | null
  contentType: string
  disposition?: string | null
  contentId?: string | null
  size?: number | null
  bytes: Uint8Array
}
type Msg = {
  emailId?: string
  messageId?: string
  from?: string
  to?: string[]
  cc?: string[]
  headers?: Record<string, string> | null
  authentication?: Record<string, unknown> | null
  text?: string | null
  html?: string | null
  attachments?: Att[]
}

type Run = { outcome: Outcome; fetched: { email: number; attachments: number; downloads: number } }

// Runs one delivery through processInbound with the fetches replaced, then lets background mail go out.
async function deliver(msg: Msg, now = NOW, budget: Partial<InboundDeps> = {}): Promise<Run> {
  const emailId = msg.emailId ?? randomUUID()
  const atts = msg.attachments ?? []
  const event = {
    type: 'email.received',
    created_at: now.toISOString(),
    data: {
      email_id: emailId,
      created_at: now.toISOString(),
      from: msg.from ?? 'someone@example.test',
      to: msg.to ?? [],
      cc: msg.cc ?? [],
      bcc: [],
      received_for: msg.to ?? [],
      message_id: msg.messageId ?? `<${randomUUID()}@mail.example.test>`,
      subject: 'Re: Gift idea for Priya: Wool scarf',
      attachments: atts.map((a, i) => ({
        id: `att-${i}`, filename: a.filename ?? null, content_type: a.contentType,
        content_disposition: a.disposition ?? null, content_id: a.contentId ?? null,
      })),
    },
  }
  const fetched = { email: 0, attachments: 0, downloads: 0 }
  const deps: InboundDeps = {
    now,
    fetchEmail: async () => {
      fetched.email += 1
      return {
        from: msg.from ?? 'someone@example.test',
        to: msg.to ?? [],
        cc: msg.cc ?? [],
        text: msg.text === undefined ? 'Sounds good to me.' : msg.text,
        html: msg.html ?? null,
        headers: msg.headers === undefined ? {} : msg.headers,
        authentication: msg.authentication === undefined ? { dmarc: 'pass', dkim: 'pass', spf: 'pass' } : msg.authentication,
      }
    },
    fetchAttachments: async () => {
      fetched.attachments += 1
      return atts.map<ReceivedAttachment>((a, i) => ({
        id: `att-${i}`,
        filename: a.filename ?? null,
        contentType: a.contentType,
        disposition: a.disposition ?? null,
        contentId: a.contentId ?? null,
        size: a.size === undefined ? a.bytes.length : a.size,
        download: async () => {
          fetched.downloads += 1
          return a.bytes
        },
      }))
    },
  }
  const outcome = await processInbound(event, { ...deps, ...budget })
  await backgroundSettled()
  return { outcome, fetched }
}

// A delivery from `who`, to their own reply address for `ideaId`.
async function reply(who: FixturePerson, ideaId: string, rest: Msg = {}, now = NOW) {
  const token = await ReplyToken.forPerson(who.id, ideaId)
  return deliver({ from: who.email!, to: [replyAddress(token)], ...rest }, now)
}

const commentsOn = (ideaId: string) =>
  sql`select id, author_id, body, source, email_message_id from comments where idea_id = ${ideaId} and source = 'email' order by created_at`
const notesTo = (sent: OutgoingMail[], p: FixturePerson) => sent.filter((m) => m.to === p.email && m.subject !== undefined && /post|attachments|digest/i.test(m.subject))
const mailsTo = (sent: OutgoingMail[], p: FixturePerson) => sent.filter((m) => m.to === p.email)
const everything = (m: OutgoingMail) => `${m.subject}\n${m.html}\n${m.text}\n${JSON.stringify(m.headers)}\n${m.from}\n${m.replyTo ?? ''}`

describe('processInbound: the happy path', () => {
  it('posts the reply as an email comment, subscribes the sender and mails the others but not the recipient', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const messageId = `<${randomUUID()}@mail.example.test>`
    const { outcome } = await reply(f.people.ruth, idea.id, { messageId, text: "I'll chip in.\n\nOn Mon, Alex wrote:\n> quoted" })
    expect(outcome).toBe('posted')

    const [c] = await commentsOn(idea.id)
    expect(c).toMatchObject({ author_id: f.people.ruth.id, body: "I'll chip in.", source: 'email', email_message_id: messageId.trim() })
    const [sub] = await sql`select state from idea_subscriptions where idea_id = ${idea.id} and person_id = ${f.people.ruth.id}`
    expect(sub?.state).toBe('on')

    const to = sent.map((m) => m.to).sort()
    expect(to).toEqual([f.people.alex.email, f.people.sam.email].sort())
    expect(sent.map((m) => m.to)).not.toContain(f.people.priya.email)
    expect(sent.map((m) => m.to)).not.toContain(f.people.ruth.email)
    expect(sent.every((m) => m.headers?.['Auto-Submitted'] === 'auto-generated')).toBe(true)
  })

  it('keeps someone who opted out of the idea off the subscription list', async () => {
    captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    await sql`insert into idea_subscriptions (idea_id, person_id, state) values (${idea.id}, ${f.people.ruth.id}, 'off')`
    expect((await reply(f.people.ruth, idea.id)).outcome).toBe('posted')
    const [sub] = await sql`select state from idea_subscriptions where idea_id = ${idea.id} and person_id = ${f.people.ruth.id}`
    expect(sub.state).toBe('off')
  })

  it('posts a recipient\'s reply on their own idea as a note, and mails the others who follow it', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.bootsForPriya
    expect((await reply(f.people.priya, idea.id, { text: 'Size 9 actually.' })).outcome).toBe('posted')
    const [c] = await commentsOn(idea.id)
    expect(c).toMatchObject({ author_id: f.people.priya.id, body: 'Size 9 actually.', source: 'email' })
    expect(sent.map((m) => m.to)).not.toContain(f.people.priya.email)
  })

  it('leaves @name as plain text: no tag rows, and the person named hears nothing', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.dollhouseForZoe
    expect((await reply(f.people.sam, idea.id, { text: '@Dana can you look? @Priya too' })).outcome).toBe('posted')
    const [c] = await commentsOn(idea.id)
    expect(c.body).toBe('@Dana can you look? @Priya too')
    expect(await sql`select 1 from comment_tags where comment_id = ${c.id}`).toHaveLength(0)
    expect(mailsTo(sent, f.people.dana)).toHaveLength(0)
    expect(mailsTo(sent, f.people.priya)).toHaveLength(0)
  })

  it('reads HTML-only mail', async () => {
    captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    await reply(f.people.ruth, idea.id, { text: null, html: '<div>Yes!</div><blockquote>old</blockquote>' })
    expect((await commentsOn(idea.id))[0].body).toBe('Yes!')
  })
})

describe('processInbound: step 1, the token', () => {
  it('drops mail with no token, an unknown token or the wrong domain, silently and without fetching anything', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const real = await ReplyToken.forPerson(f.people.ruth.id, idea.id)
    const stranger = 'a'.repeat(40)
    const cases: [string, string[]][] = [
      ['no address of ours', ['someone@example.test']],
      ['no token', [`reply@${env.MAIL_DOMAIN}`, `notifications@${env.MAIL_DOMAIN}`]],
      ['unknown token', [`reply+${stranger}@${env.MAIL_DOMAIN}`]],
      ['wrong domain', [`reply+${real}@evil.test`]],
      ['token as a subdomain', [`reply+${real}@x.${env.MAIL_DOMAIN}`]],
      ['short token', [`reply+${real.slice(0, 20)}@${env.MAIL_DOMAIN}`]],
      ['not an address at all', ['reply+' + real]],
    ]
    for (const [label, to] of cases) {
      const run = await deliver({ from: f.people.ruth.email!, to })
      expect(run.outcome, label).toMatch(/^dropped:/)
      expect(run.fetched, label).toEqual({ email: 0, attachments: 0, downloads: 0 })
    }
    expect(sent).toHaveLength(0)
    expect(await commentsOn(idea.id)).toHaveLength(0)
  })

  it('finds the token in Cc, in any case, behind a display name', async () => {
    captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const token = await ReplyToken.forPerson(f.people.ruth.id, idea.id)
    const shapes: Pick<Msg, 'to' | 'cc'>[] = [
      { to: ['team@example.test'], cc: [replyAddress(token)] },
      { to: [replyAddress(token).toUpperCase()] },
      { to: [`"Ruth via Under Wraps, the list" <${replyAddress(token)}>`] },
      { to: ['a@example.test, Someone <b@example.test>', `Under Wraps <${replyAddress(token)}>`] },
    ]
    for (const shape of shapes) {
      expect((await deliver({ from: f.people.ruth.email!, ...shape })).outcome, JSON.stringify(shape)).toBe('posted')
    }
    expect(await commentsOn(idea.id)).toHaveLength(shapes.length)
  })

  it('sends a note for a revoked token and for a deleted idea, to the person who wrote', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const scarf = f.ideas.scarfForPriya
    const token = await ReplyToken.forPerson(f.people.ruth.id, scarf.id)
    await sql`update reply_tokens set revoked_at = now() where token = ${token}`
    expect((await deliver({ from: f.people.ruth.email!, to: [replyAddress(token)] })).outcome).toBe('noted:revoked')
    expect(await commentsOn(scarf.id)).toHaveLength(0)

    const puzzle = f.ideas.puzzleForRuth
    const walt = await ReplyToken.forPerson(f.people.walt.id, puzzle.id)
    await sql`delete from ideas where id = ${puzzle.id}`
    expect((await deliver({ from: f.people.walt.email!, to: [replyAddress(walt)] })).outcome).toBe('noted:idea_deleted')
    await backgroundSettled()

    expect(mailsTo(sent, f.people.ruth)).toHaveLength(1)
    expect(mailsTo(sent, f.people.walt)).toHaveLength(1)
    expect(mailsTo(sent, f.people.walt)[0].text).toMatch(/deleted/i)
    expect(sent.map((m) => m.to).sort()).toEqual([f.people.ruth.email, f.people.walt.email].sort())
  })

  it('answers a digest address with the note about the links', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const token = await ReplyToken.forDigest(f.people.ruth.id)
    expect((await deliver({ from: f.people.ruth.email!, to: [replyAddress(token)] })).outcome).toBe('noted:digest_reply')
    const [m] = mailsTo(sent, f.people.ruth)
    expect(m.text).toMatch(/Reply link/)
    expect(sent).toHaveLength(1)
  })
})

describe('processInbound: step 2, duplicates', () => {
  it('posts a message once however many times it is delivered, and mails once', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const messageId = `<${randomUUID()}@mail.example.test>`
    expect((await reply(f.people.ruth, idea.id, { messageId })).outcome).toBe('posted')
    const mails = sent.length
    expect((await reply(f.people.ruth, idea.id, { messageId })).outcome).toBe('dropped:duplicate')
    expect(await commentsOn(idea.id)).toHaveLength(1)
    expect(sent).toHaveLength(mails)
  })

  it('posts once when two deliveries of the same message race, with no error and no stray photos', async () => {
    captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const token = await ReplyToken.forPerson(f.people.ruth.id, idea.id)
    const messageId = `<${randomUUID()}@mail.example.test>`
    const photo: Att = { filename: 'a.png', contentType: 'image/png', bytes: png() }
    const runs = await Promise.all(
      [1, 2, 3].map(() => deliver({ from: f.people.ruth.email!, to: [replyAddress(token)], messageId, attachments: [photo] })),
    )
    expect(runs.filter((r) => r.outcome === 'posted')).toHaveLength(1)
    expect(runs.filter((r) => r.outcome === 'dropped:duplicate')).toHaveLength(2)
    expect(await commentsOn(idea.id)).toHaveLength(1)
    const stored = await service.storage.from('comment-images').list(`${idea.id}/${f.people.ruth.id}`)
    expect(stored.data).toHaveLength(1)
  })
})

describe('processInbound: step 3, automatic mail', () => {
  const automatic: [string, Record<string, string>][] = [
    ['Auto-Submitted: auto-replied', { 'Auto-Submitted': 'auto-replied' }],
    ['Auto-Submitted: auto-generated; with a parameter', { 'auto-submitted': 'auto-generated; foo=bar' }],
    ['Precedence: bulk', { Precedence: 'bulk' }],
    ['Precedence: auto_reply', { precedence: 'auto_reply' }],
    ['Precedence: list', { Precedence: 'list' }],
    ['Precedence: junk', { Precedence: 'Junk' }],
    ['empty Return-Path', { 'Return-Path': '<>' }],
    ['blank Return-Path', { 'Return-Path': '' }],
  ]
  for (const [label, headers] of automatic) {
    it(`ignores ${label} without a note`, async () => {
      const sent = captureMail()
      const f: Any = await christmasFixture()
      const idea = f.ideas.scarfForPriya
      expect((await reply(f.people.ruth, idea.id, { headers })).outcome).toBe('dropped:automatic')
      expect(await commentsOn(idea.id)).toHaveLength(0)
      expect(sent).toHaveLength(0)
    })
  }

  it('also ignores automatic mail to a revoked token or from the wrong sender, so no note can start a loop', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const token = await ReplyToken.forPerson(f.people.ruth.id, idea.id)
    await sql`update reply_tokens set revoked_at = now() where token = ${token}`
    const to = [replyAddress(token)]
    expect((await deliver({ from: f.people.ruth.email!, to, headers: { 'Auto-Submitted': 'auto-replied' } })).outcome).toBe('dropped:automatic')
    expect((await deliver({ from: 'robot@example.test', to, headers: { Precedence: 'bulk' } })).outcome).toBe('dropped:automatic')
    expect(sent).toHaveLength(0)
  })

  it('takes X-Auto-Response-Suppress as no sign of an auto-reply, since Outlook puts it on real replies', async () => {
    captureMail()
    const f: Any = await christmasFixture()
    const run = await reply(f.people.ruth, f.ideas.scarfForPriya.id, { headers: { 'X-Auto-Response-Suppress': 'All' } })
    expect(run.outcome).toBe('posted')
  })

  it('accepts Auto-Submitted: no and ordinary headers', async () => {
    captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const headers = { 'Auto-Submitted': 'no', Precedence: 'first-class', 'Return-Path': '<ruth@example.test>' }
    expect((await reply(f.people.ruth, idea.id, { headers })).outcome).toBe('posted')
  })
})

describe('processInbound: step 4, the sender', () => {
  it('matches the From address ignoring case and display names', async () => {
    captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const e = f.people.ruth.email!
    const froms = [e.toUpperCase(), `Ruth <${e}>`, `"Ruth, the Great" <${e.toUpperCase()}>`, `ruth@elsewhere.test <${e}>`, `${e} (Ruth)`]
    for (const from of froms) {
      expect((await reply(f.people.ruth, idea.id, { from })).outcome, from).toBe('posted')
    }
    expect(await commentsOn(idea.id)).toHaveLength(froms.length)
  })

  it('posts nothing from another address, and tells the token owner, not the sender, with nothing about the idea', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const forged = [
      'mallory@example.test',
      `"${f.people.ruth.email}" <mallory@example.test>`,
      `${f.people.ruth.email}.evil.test`,
      `${f.people.ruth.email}, mallory@example.test`,
      `mallory@example.test, ${f.people.ruth.email}`,
      'not an address',
      '',
    ]
    for (const from of forged) {
      const { outcome } = await reply(f.people.ruth, idea.id, { from, text: 'Forged!', headers: { 'Reply-To': f.people.ruth.email! } })
      expect(outcome, from).toBe('noted:sender_mismatch')
    }
    expect(await commentsOn(idea.id)).toHaveLength(0)
    // Three notes at most, all to Ruth.
    expect(sent).toHaveLength(3)
    for (const m of sent) {
      expect(m.to).toBe(f.people.ruth.email)
      const all = everything(m)
      expect(all).not.toContain(idea.id)
      expect(all).not.toContain('Wool scarf')
      expect(all).not.toContain('Priya')
      expect(all).not.toContain('mallory')
      expect(all).not.toContain('/l/')
      expect(all).toContain(env.APP_URL)
    }
  })

  it('ignores Reply-To', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const run = await reply(f.people.ruth, idea.id, { from: 'mallory@example.test', headers: { 'Reply-To': f.people.ruth.email! } })
    expect(run.outcome).toBe('noted:sender_mismatch')
    expect(sent.map((m) => m.to)).toEqual([f.people.ruth.email])
  })

  it('does not let a forged flood become a mail bomb or use up the notes a real reply is owed', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    for (let i = 0; i < 8; i += 1) await reply(f.people.ruth, idea.id, { from: `mallory${i}@example.test` })
    expect(sent).toHaveLength(3)
    // Ruth herself still gets her notes: seven more fit under ten an hour.
    for (let i = 0; i < 7; i += 1) {
      expect((await reply(f.people.ruth, idea.id, { text: '> only a quote' })).outcome).toBe('noted:empty')
    }
    expect(sent).toHaveLength(10)
    expect((await reply(f.people.ruth, idea.id, { text: '> only a quote' })).outcome).toBe('noted:empty')
    expect(sent).toHaveLength(10)
  })

  it('does not repeat a note when the same message is delivered again', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const messageId = `<${randomUUID()}@mail.example.test>`
    await reply(f.people.ruth, idea.id, { messageId, text: '> only a quote' })
    await reply(f.people.ruth, idea.id, { messageId, text: '> only a quote' })
    await reply(f.people.ruth, idea.id, { messageId, from: 'mallory@example.test' })
    await reply(f.people.ruth, idea.id, { messageId, from: 'mallory@example.test' })
    expect(notesTo(sent, f.people.ruth)).toHaveLength(2)
  })

  const refused: [string, Record<string, unknown>, Record<string, string>?][] = [
    ['dmarc fail', { dmarc: 'fail', dkim: 'fail', spf: 'fail' }],
    ['all gray', { dmarc: 'gray', dkim: 'gray', spf: 'gray' }],
    ['all unknown', { dmarc: 'unknown', dkim: 'unknown', spf: 'unknown' }],
    ['processing failed', { dmarc: 'processing_failed', dkim: 'processing_failed', spf: 'processing_failed' }],
    ['a pass spelled oddly', { dmarc: 'PASS', dkim: true, spf: 1 }],
    // A forger can sign with their own domain, or pass SPF for it. DMARC failing is what says so.
    ['dmarc fail with dkim pass', { dmarc: 'fail', dkim: 'pass', spf: 'fail' }],
    ['dmarc FAIL in capitals with dkim pass', { dmarc: 'FAIL', dkim: 'pass' }],
    ['dmarc fail with aligned spf pass', { dmarc: 'fail', dkim: 'fail', spf: 'pass' }, { 'Return-Path': '<bounce@example.test>' }],
    ['dmarc fail with both passing', { dmarc: 'fail', dkim: 'pass', spf: 'pass' }, { 'Return-Path': '<bounce@example.test>' }],
    ['spf pass with no Return-Path', { dmarc: 'fail', dkim: 'fail', spf: 'pass' }],
    ['spf pass for another domain', { dmarc: 'fail', dkim: 'fail', spf: 'pass' }, { 'Return-Path': '<bounce@evil.test>' }],
    ['spf pass for a lookalike domain', { spf: 'pass' }, { 'Return-Path': '<bounce@notexample.test>' }],
    ['spf pass with an unreadable Return-Path', { spf: 'pass' }, { 'Return-Path': 'evil.test: ruth@example.test;' }],
    // The header is written by whoever sent the mail. These are the ones the old parser believed.
    ['a forged header saying pass', { dmarc: 'fail', dkim: 'fail', spf: 'fail' }, { 'Authentication-Results': 'mx; dmarc=pass header.from=example.test' }],
    ['a pass smuggled into a value', { dmarc: 'fail' }, { 'Authentication-Results': 'mx.resend; spf=pass smtp.mailfrom=dmarc=pass@evil.test; dmarc=fail' }],
  ]
  for (const [label, authentication, headers] of refused) {
    it(`refuses a From the receiving server did not vouch for: ${label}`, async () => {
      captureMail()
      const f: Any = await christmasFixture()
      const idea = f.ideas.scarfForPriya
      const from = `ruth-${randomUUID().slice(0, 8)}@example.test`
      await sql`update people set email = ${from} where id = ${f.people.ruth.id}`
      const run = await reply(f.people.ruth, idea.id, { from, authentication, headers: headers ?? {} })
      expect(run.outcome).toBe('noted:sender_mismatch')
      expect(await commentsOn(idea.id)).toHaveLength(0)
    })
  }

  const accepted: [string, Record<string, unknown>, Record<string, string>?][] = [
    ['dmarc pass', { dmarc: 'pass', dkim: 'fail', spf: 'fail' }],
    ['dkim pass', { dmarc: 'gray', dkim: 'pass', spf: 'gray' }],
    ['spf pass, aligned', { dmarc: 'gray', dkim: 'gray', spf: 'pass' }, { 'Return-Path': '<bounce@example.test>' }],
    ['spf pass, aligned on a subdomain', { dkim: 'fail', spf: 'pass' }, { 'return-path': 'bounce@mail.example.test' }],
  ]
  for (const [label, authentication, headers] of accepted) {
    it(`accepts a From the receiving server vouched for: ${label}`, async () => {
      captureMail()
      const f: Any = await christmasFixture()
      const from = `ruth-${randomUUID().slice(0, 8)}@example.test`
      await sql`update people set email = ${from} where id = ${f.people.ruth.id}`
      expect((await reply(f.people.ruth, f.ideas.scarfForPriya.id, { from, authentication, headers: headers ?? {} })).outcome).toBe('posted')
    })
  }

  for (const [label, authentication] of [['null', null], ['an empty object', {}], ['a string', 'pass' as unknown as Record<string, unknown>]] as const) {
    it(`fails closed and logs a count when authentication is ${label}`, async () => {
      captureMail()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const f: Any = await christmasFixture()
      const idea = f.ideas.scarfForPriya
      expect((await reply(f.people.ruth, idea.id, { authentication })).outcome).toBe('noted:sender_mismatch')
      expect(await commentsOn(idea.id)).toHaveLength(0)
      expect(warn.mock.calls.flat().join(' ')).toMatch(/authentication.*\b\d+\b/)
    })
  }

  const noisyFrom: [string, (ruth: string) => Msg][] = [
    ['headers.from is someone else', (ruth) => ({ from: ruth, headers: { From: 'mallory@evil.test' } })],
    ['headers.from holds two addresses', (ruth) => ({ from: ruth, headers: { From: `${ruth}, mallory@evil.test` } })],
    ['headers.from is unreadable', (ruth) => ({ from: ruth, headers: { from: 'not an address' } })],
    ['headers repeat From under two spellings', (ruth) => ({ from: ruth, headers: { From: ruth, from: 'mallory@evil.test' } })],
    ['group syntax in from', (ruth) => ({ from: `mallory@evil.test: ${ruth}` })],
    ['group syntax closed', (ruth) => ({ from: `evil.test:${ruth};` })],
    ['group syntax in headers.from', (ruth) => ({ from: ruth, headers: { From: `Team: ${ruth};` } })],
    ['two angle addresses', (ruth) => ({ from: `<mallory@evil.test> <${ruth}>` })],
  ]
  for (const [label, msg] of noisyFrom) {
    it(`refuses when ${label}`, async () => {
      captureMail()
      const f: Any = await christmasFixture()
      const idea = f.ideas.scarfForPriya
      expect((await reply(f.people.ruth, idea.id, { text: 'Forged', ...msg(f.people.ruth.email!) })).outcome).toBe('noted:sender_mismatch')
      expect(await commentsOn(idea.id)).toHaveLength(0)
    })
  }

  it('accepts headers.from when it reads as the same address', async () => {
    captureMail()
    const f: Any = await christmasFixture()
    const e = f.people.ruth.email!
    expect((await reply(f.people.ruth, f.ideas.scarfForPriya.id, { from: e, headers: { From: `"Ruth" <${e.toUpperCase()}>` } })).outcome).toBe('posted')
  })

  describe('who hears about a refused sender', () => {
    it('stays silent when the owner\'s mail is bouncing or complained about', async () => {
      for (const status of ['bounced', 'complained']) {
        const sent = captureMail()
        const f: Any = await christmasFixture()
        const idea = f.ideas.scarfForPriya
        await sql`update people set email_status = ${status} where id = ${f.people.ruth.id}`
        expect((await reply(f.people.ruth, idea.id, { from: 'mallory@example.test' })).outcome, status).toBe('dropped:sender_mismatch')
        expect(sent).toHaveLength(0)
        expect(await sql`select 1 from email_outbox where person_id = ${f.people.ruth.id} and kind = 'bounce_back'`).toHaveLength(0)
      }
    })

    it('stays silent when the owner turned all email off, though their own replies still get notes', async () => {
      const sent = captureMail()
      const f: Any = await christmasFixture()
      const idea = f.ideas.scarfForPriya
      await sql`update people set all_email_off = true where id = ${f.people.ruth.id}`
      expect((await reply(f.people.ruth, idea.id, { from: 'mallory@example.test' })).outcome).toBe('dropped:sender_mismatch')
      expect(sent).toHaveLength(0)
      expect((await reply(f.people.ruth, idea.id, { text: '> only a quote' })).outcome).toBe('noted:empty')
      expect(sent.map((m) => m.to)).toEqual([f.people.ruth.email])
    })

    it('stays silent for the wrong sender on a dead token, which can post nothing', async () => {
      const sent = captureMail()
      const f: Any = await christmasFixture()
      const scarf = f.ideas.scarfForPriya
      const revoked = await ReplyToken.forPerson(f.people.ruth.id, scarf.id)
      await sql`update reply_tokens set revoked_at = now() where token = ${revoked}`
      expect((await deliver({ from: 'mallory@example.test', to: [replyAddress(revoked)] })).outcome).toBe('dropped:dead_token')

      const puzzle = f.ideas.puzzleForRuth
      const walt = await ReplyToken.forPerson(f.people.walt.id, puzzle.id)
      await sql`delete from ideas where id = ${puzzle.id}`
      expect((await deliver({ from: 'mallory@example.test', to: [replyAddress(walt)] })).outcome).toBe('dropped:dead_token')
      expect(sent).toHaveLength(0)
    })
  })
})

describe('processInbound: several tokens on one message', () => {
  it('uses the one whose owner wrote, wherever it sits', async () => {
    captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const alex = await ReplyToken.forPerson(f.people.alex.id, idea.id)
    const ruth = await ReplyToken.forPerson(f.people.ruth.id, idea.id)
    const run = await deliver({ from: f.people.ruth.email!, to: [replyAddress(alex)], cc: [replyAddress(ruth)] })
    expect(run.outcome).toBe('posted')
    const [c] = await commentsOn(idea.id)
    expect(c.author_id).toBe(f.people.ruth.id)
  })

  it('prefers the owner\'s live token to their revoked one', async () => {
    captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const old = await ReplyToken.forPerson(f.people.ruth.id, idea.id)
    await sql`update reply_tokens set revoked_at = now() where token = ${old}`
    const live = await ReplyToken.forPerson(f.people.ruth.id, idea.id)
    expect((await deliver({ from: f.people.ruth.email!, to: [replyAddress(old), replyAddress(live)] })).outcome).toBe('posted')
  })

  it('falls back to the first known token when no owner wrote', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const alex = await ReplyToken.forPerson(f.people.alex.id, idea.id)
    const ruth = await ReplyToken.forPerson(f.people.ruth.id, idea.id)
    expect((await deliver({ from: 'mallory@example.test', to: [replyAddress(alex), replyAddress(ruth)] })).outcome).toBe('noted:sender_mismatch')
    expect(sent.map((m) => m.to)).toEqual([f.people.alex.email])
  })
})

describe('processInbound: Message-ID is chosen by the sender', () => {
  it('lets two people post with the same Message-ID, so nobody can burn another person\'s', async () => {
    captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const messageId = `<${randomUUID()}@attacker.test>`
    expect((await reply(f.people.alex, idea.id, { messageId })).outcome).toBe('posted')
    expect((await reply(f.people.ruth, idea.id, { messageId })).outcome).toBe('posted')
    expect((await reply(f.people.ruth, idea.id, { messageId })).outcome).toBe('dropped:duplicate')
    expect(await commentsOn(idea.id)).toHaveLength(2)
  })

  it('falls back to the email id when there is no Message-ID', async () => {
    captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const emailId = randomUUID()
    expect((await reply(f.people.ruth, idea.id, { emailId, messageId: '   ' })).outcome).toBe('posted')
    expect((await commentsOn(idea.id))[0].email_message_id).toBe(emailId)
  })

  it('hashes it in the note\'s dedupe key, which becomes the provider\'s idempotency key', async () => {
    captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const messageId = `<${'x'.repeat(490)}@attacker.test>`
    await reply(f.people.ruth, idea.id, { messageId, text: '> only a quote' })
    const [row] = await sql`select dedupe_key from email_outbox where person_id = ${f.people.ruth.id} and kind = 'bounce_back'`
    expect(row.dedupe_key).not.toContain('attacker')
    expect(row.dedupe_key.length).toBeLessThanOrEqual(256)
  })

  it('keeps one person\'s note from being used up by a Message-ID sent to another', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const messageId = `<${randomUUID()}@attacker.test>`
    await reply(f.people.alex, idea.id, { messageId, text: '> only a quote' })
    await reply(f.people.ruth, idea.id, { messageId, text: '> only a quote' })
    expect(sent.map((m) => m.to).sort()).toEqual([f.people.alex.email, f.people.ruth.email].sort())
  })
})

describe('processInbound: real tokens, however they are wrapped', () => {
  const photo: Att = { filename: 'a.png', contentType: 'image/png', bytes: png() }

  const refusedWhole = async (f: Any, ideaId: string, sent: OutgoingMail[], secrets: string[]) => {
    expect(await commentsOn(ideaId)).toHaveLength(0)
    const stored = await service.storage.from('comment-images').list(`${ideaId}/${f.people.ruth.id}`)
    expect(stored.data ?? []).toHaveLength(0)
    for (const m of sent) for (const secret of secrets) expect(holds(everything(m), secret), m.subject).toBe(false)
  }

  it('refuses the whole reply, photos included, with the empty note, for every form in text', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const forms = await wrappedTokens(f.people.ruth.id, idea.id, NOW)
    for (const form of forms) {
      const run = await reply(f.people.ruth, idea.id, { text: `See ${form.text}\nthanks`, attachments: [photo] })
      expect(run.outcome, form.label).toBe('noted:empty')
      expect(run.fetched.attachments, form.label).toBe(0)
    }
    await refusedWhole(f, idea.id, sent, forms.map((x) => x.secret))
    expect(mailsTo(sent, f.people.ruth).length).toBeGreaterThan(0)
    for (const m of sent) expect(m.to).toBe(f.people.ruth.email)
  })

  it('does the same when HTML breaks the link with <br> or holds it in <pre>', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const forms = await wrappedTokens(f.people.ruth.id, idea.id, NOW)
    for (const form of forms) {
      for (const html of [`<div>See ${form.text.replace('\n', '<br>')}</div>`, `<pre>See ${form.text}\nthanks</pre>`]) {
        const run = await reply(f.people.ruth, idea.id, { text: null, html })
        expect(run.outcome, `${form.label} ${html.slice(0, 5)}`).toBe('noted:empty')
      }
    }
    await refusedWhole(f, idea.id, sent, forms.map((x) => x.secret))
  })

  it('refuses another person\'s token, and one expired or used', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const other = await linkFor(f.people.alex.id, '/', NOW)
    const otherToken = other.split('/l/')[1].split('?')[0]
    expect((await reply(f.people.ruth, idea.id, { text: `See\n${otherToken}` })).outcome).toBe('noted:empty')
    const old = (await linkFor(f.people.ruth.id, '/', NOW)).split('/l/')[1].split('?')[0]
    await sql`update login_tokens set expires_at = now() - interval '1 year', used_at = now() where person_id = ${f.people.ruth.id}`
    expect((await reply(f.people.ruth, idea.id, { text: `See\n${old}` })).outcome).toBe('noted:empty')
    await refusedWhole(f, idea.id, sent, [otherToken, old])
  })

  it('posts what only looks like a token', async () => {
    captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const lookalikes = [
      'ThisIsAReallyLongCamelCaseIdentifierName123',
      'S3cretT0ken-abcdefghijklmnopqrstuvwxyz_0123',
      'da39a3ee5e6b4b0d3255bfef95601890afd80709',
      'eyJwIjoiYWJjIn0.S3cretT0ken-abcdefghijklmnopqrstuvwxyz_0123',
    ]
    for (const text of lookalikes) {
      expect((await reply(f.people.ruth, idea.id, { text: `Is it ${text}?` })).outcome, text).toBe('posted')
    }
    expect((await commentsOn(idea.id)).map((c) => c.body)).toEqual(lookalikes.map((x) => `Is it ${x}?`))
  })
})

describe('processInbound: the hourly cap', () => {
  it('posts 30 in an hour, drops the rest with one note, and lets the person back in after the hour', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    for (let i = 0; i < 30; i += 1) expect((await reply(f.people.ruth, idea.id)).outcome).toBe('posted')
    const before = mailsTo(sent, f.people.ruth).length
    expect((await reply(f.people.ruth, idea.id, { text: 'Thirty-one' })).outcome).toBe('noted:rate_limited')
    expect((await reply(f.people.ruth, idea.id, { text: 'Thirty-two' })).outcome).toBe('dropped:rate_limited')
    expect(await commentsOn(idea.id)).toHaveLength(30)
    const notes = mailsTo(sent, f.people.ruth).slice(before)
    expect(notes).toHaveLength(1)
    expect(notes[0].text).toMatch(/30/)
    // Someone else is not held back.
    expect((await reply(f.people.alex, idea.id)).outcome).toBe('posted')
    expect((await reply(f.people.ruth, idea.id, {}, new Date(NOW.getTime() + 3_601_000))).outcome).toBe('posted')
  })
})

describe('processInbound: what counts towards the hourly cap', () => {
  const countOf = async (id: string) => (await sql`select count from rate_limits where key = ${`inbound-post:${id}`}`)[0]?.count ?? 0

  it('counts a post once, and nothing for a reply that posted nothing or failed', async () => {
    captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const ruth = f.people.ruth
    await reply(ruth, idea.id, { text: '', attachments: [{ filename: 'plan.pdf', contentType: 'application/pdf', bytes: pdf() }] })
    expect(await countOf(ruth.id)).toBe(0)

    const spy = vi.spyOn(Comment, 'post').mockRejectedValueOnce(new Error('database went away'))
    await expect(reply(ruth, idea.id)).rejects.toThrow('database went away')
    expect(await countOf(ruth.id)).toBe(0)
    spy.mockRestore()

    expect((await reply(ruth, idea.id)).outcome).toBe('posted')
    expect(await countOf(ruth.id)).toBe(1)
  })

  it('removes the photos of a reply that goes over the cap', async () => {
    captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const ruth = f.people.ruth
    await sql`insert into rate_limits (key, window_start, count) values (${`inbound-post:${ruth.id}`}, ${NOW}, 30)`
    const run = await reply(ruth, idea.id, { attachments: [{ filename: 'a.png', contentType: 'image/png', bytes: png() }] })
    expect(run.outcome).toBe('noted:rate_limited')
    const stored = await service.storage.from('comment-images').list(`${idea.id}/${ruth.id}`)
    expect(stored.data ?? []).toHaveLength(0)
  })
})

describe('processInbound: the Resend wrappers', () => {
  const original = env.RESEND_API_KEY
  afterEach(() => {
    vi.unstubAllGlobals()
    env.RESEND_API_KEY = original
  })
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })

  it('maps a received email, including the authentication field the SDK does not declare', async () => {
    env.RESEND_API_KEY = 're_test_key'
    const seen: string[] = []
    vi.stubGlobal('fetch', async (url: string | URL | Request) => {
      seen.push(String(url))
      return json({
        object: 'email', id: 'e1', from: 'Ruth <ruth@example.test>', to: ['a@b.test'], cc: null, text: 'hi', html: '<p>hi</p>',
        headers: { 'Return-Path': '<r@example.test>' }, authentication: { spf: 'pass', dkim: 'fail', dmarc: 'gray' }, attachments: [],
      })
    })
    const email = await resendFetchers().fetchEmail('e1')
    expect(email).toEqual({
      from: 'Ruth <ruth@example.test>', to: ['a@b.test'], cc: [], text: 'hi', html: '<p>hi</p>',
      headers: { 'Return-Path': '<r@example.test>' }, authentication: { spf: 'pass', dkim: 'fail', dmarc: 'gray' },
    })
    expect(seen[0]).toContain('/e1')
    expect(seen[0]).toContain('html_format=cid')
  })

  it('leaves authentication null when the provider sends none', async () => {
    env.RESEND_API_KEY = 're_test_key'
    vi.stubGlobal('fetch', async () => json({ object: 'email', id: 'e1', from: 'x@y.test', to: [], cc: [], text: '', html: null, headers: null, attachments: [] }))
    expect((await resendFetchers().fetchEmail('e1')).authentication).toBeNull()
  })

  it('maps attachments and downloads at most one byte past the limit', async () => {
    env.RESEND_API_KEY = 're_test_key'
    const limit = 10 * 1024 * 1024
    const chunk = new Uint8Array(1024 * 1024)
    let pulled = 0
    vi.stubGlobal('fetch', async (url: string | URL | Request) => {
      if (String(url).includes('files.example.test')) {
        return new Response(new ReadableStream({
          pull(controller) {
            pulled += 1
            controller.enqueue(chunk)
          },
        }))
      }
      return json({
        object: 'list', has_more: false,
        data: [{ id: 'a1', filename: 'p.png', size: 5, content_type: 'image/png', content_disposition: 'inline', content_id: 'c1', download_url: 'https://files.example.test/a1' }],
      })
    })
    const [file] = await resendFetchers().fetchAttachments('e1')
    expect(file).toMatchObject({ id: 'a1', filename: 'p.png', contentType: 'image/png', disposition: 'inline', contentId: 'c1', size: 5 })
    const bytes = await file.download()
    expect(bytes.length).toBe(limit + 1)
    expect(pulled).toBeLessThan(15)
  })

  it('refuses an attachment link that is not https', async () => {
    env.RESEND_API_KEY = 're_test_key'
    vi.stubGlobal('fetch', async () => json({
      object: 'list', has_more: false,
      data: [{ id: 'a1', filename: 'p.png', size: 5, content_type: 'image/png', content_disposition: 'attachment', download_url: 'http://files.example.test/a1' }],
    }))
    const [file] = await resendFetchers().fetchAttachments('e1')
    await expect(file.download()).rejects.toThrow(/https/)
  })
})

describe('processInbound: step 5, access', () => {
  it('sends a note with no title when the person is no longer a participant', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const token = await ReplyToken.forPerson(f.people.ruth.id, idea.id)
    await sql`update event_members set removed_at = now() where event_id = ${f.eventId} and person_id = ${f.people.ruth.id}`
    expect((await deliver({ from: f.people.ruth.email!, to: [replyAddress(token)] })).outcome).toBe('noted:no_access')
    expect(await commentsOn(idea.id)).toHaveLength(0)
    expect(sent).toHaveLength(1)
    const all = everything(sent[0])
    expect(all).not.toContain('Wool scarf')
    expect(all).not.toContain(idea.id)
  })

  it('turns away a merged-in recipient, whose token a merge revokes, with the generic note and nothing about the idea', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const old = randomUUID().replaceAll('-', '') + 'abcdef01'
    await sql`insert into reply_tokens (person_id, idea_id, kind, token, revoked_at) values (${f.people.priya.id}, ${idea.id}, 'idea', ${old}, now())`
    const run = await deliver({ from: f.people.priya.email!, to: [replyAddress(old)], text: 'I can see this!' })
    expect(run.outcome).toBe('noted:no_access')
    expect(await commentsOn(idea.id)).toHaveLength(0)
    expect(sent).toHaveLength(1)
    expect(sent[0].to).toBe(f.people.priya.email)
    expect(sent[0].text).not.toMatch(/still comment/i)
    expect(everything(sent[0])).not.toContain('Wool scarf')
    expect(everything(sent[0])).not.toContain(idea.id)
  })

  it('tells someone who can still see the idea that they can still comment, when their token was revoked', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const token = await ReplyToken.forPerson(f.people.ruth.id, f.ideas.scarfForPriya.id)
    await sql`update reply_tokens set revoked_at = now() where token = ${token}`
    expect((await deliver({ from: f.people.ruth.email!, to: [replyAddress(token)] })).outcome).toBe('noted:revoked')
    expect(sent[0].text).toMatch(/still comment/i)
  })

  it('gives the generic note for a revoked token whose idea is gone', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const token = await ReplyToken.forPerson(f.people.ruth.id, idea.id)
    await sql`update reply_tokens set revoked_at = now() where token = ${token}`
    await sql`delete from ideas where id = ${idea.id}`
    expect((await deliver({ from: f.people.ruth.email!, to: [replyAddress(token)] })).outcome).toBe('noted:no_access')
    expect(sent[0].text).not.toMatch(/still comment/i)
  })

  it('still refuses that recipient if a token somehow escaped the revoke', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const old = randomUUID().replaceAll('-', '') + 'abcdef02'
    await sql`insert into reply_tokens (person_id, idea_id, kind, token) values (${f.people.priya.id}, ${idea.id}, 'idea', ${old})`
    const run = await deliver({ from: f.people.priya.email!, to: [replyAddress(old)], text: 'I can see this!' })
    expect(run.outcome).toBe('noted:no_access')
    expect(await commentsOn(idea.id)).toHaveLength(0)
    expect(everything(sent[0])).not.toContain('Wool scarf')
    expect(everything(sent[0])).not.toContain(idea.id)
  })

  it('gives a former participant the generic note, not news of a deleted idea', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const token = await ReplyToken.forPerson(f.people.ruth.id, idea.id)
    await sql`update event_members set removed_at = now() where event_id = ${f.eventId} and person_id = ${f.people.ruth.id}`
    await sql`delete from ideas where id = ${idea.id}`
    expect((await deliver({ from: f.people.ruth.email!, to: [replyAddress(token)] })).outcome).toBe('noted:no_access')
    expect(sent).toHaveLength(1)
    expect(sent[0].text).not.toMatch(/deleted/i)
  })

  it('gives the generic note for a deleted event, with its idea still there or gone', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const scarf = f.ideas.scarfForPriya
    const boots = f.ideas.dollhouseForZoe
    const kept = await ReplyToken.forPerson(f.people.ruth.id, scarf.id)
    const gone = await ReplyToken.forPerson(f.people.sam.id, boots.id)
    await sql`update events set deleted_at = now() where id = ${f.eventId}`
    await sql`delete from ideas where id = ${boots.id}`
    expect((await deliver({ from: f.people.ruth.email!, to: [replyAddress(kept)] })).outcome).toBe('noted:no_access')
    expect((await deliver({ from: f.people.sam.email!, to: [replyAddress(gone)] })).outcome).toBe('noted:no_access')
    expect(await commentsOn(scarf.id)).toHaveLength(0)
    expect(sent).toHaveLength(2)
    for (const m of sent) {
      expect(m.text).not.toMatch(/deleted/i)
      expect(everything(m)).not.toContain('Wool scarf')
    }
  })

  it('refuses a reply to a past occurrence with a closed note', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const run = await reply(f.people.ruth, idea.id, {}, new Date(`${addDays(CHRISTMAS, 8)}T15:00:00Z`))
    expect(run.outcome).toBe('noted:closed')
    expect(await commentsOn(idea.id)).toHaveLength(0)
    expect(sent).toHaveLength(1)
    // The day of the event is still open.
    expect((await reply(f.people.ruth, idea.id, {}, new Date(`${CHRISTMAS}T17:00:00Z`))).outcome).toBe('posted')
  })
})

describe('processInbound: steps 6 and 7, the text and the photos', () => {
  it('sends a note when only quoted text is left and there is no photo', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const text = 'On Tue, Nov 3, 2026 at 4:12 PM Alex wrote:\n> The grey one.\n'
    expect((await reply(f.people.ruth, idea.id, { text })).outcome).toBe('noted:empty')
    expect(await commentsOn(idea.id)).toHaveLength(0)
    expect(mailsTo(sent, f.people.ruth)).toHaveLength(1)
  })

  it('counts mail over the size cap as too long', async () => {
    captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    expect((await reply(f.people.ruth, idea.id, { text: 'x '.repeat(150_000) })).outcome).toBe('noted:too_long')
    expect((await reply(f.people.ruth, idea.id, { text: null, html: `<p>${'x'.repeat(1_100_000)}</p>` })).outcome).toBe('noted:too_long')
    expect(await commentsOn(idea.id)).toHaveLength(0)
  })

  it('takes out a sign-in link it recognises, and posts the rest', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const link = await linkFor(f.people.ruth.id, `/ideas/${idea.id}`, NOW)
    expect((await reply(f.people.ruth, idea.id, { text: `Use ${link} to get in` })).outcome).toBe('posted')
    expect((await commentsOn(idea.id))[0].body).toBe('Use [link removed] to get in')
    expect(sent.map((m) => everything(m)).join('')).not.toContain(link)
  })

  it('refuses a reply that is too long, rather than cutting it short', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    expect((await reply(f.people.ruth, idea.id, { text: 'x'.repeat(10_001) })).outcome).toBe('noted:too_long')
    expect(await commentsOn(idea.id)).toHaveLength(0)
    expect(sent).toHaveLength(1)
    expect((await reply(f.people.ruth, idea.id, { text: 'x'.repeat(10_000) })).outcome).toBe('posted')
  })

  it('saves photos as email comment images, by what the bytes are', async () => {
    captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const attachments: Att[] = [
      { filename: 'a.png', contentType: 'image/png', bytes: png() },
      // A mail app that guesses the type wrong: the bytes win.
      { filename: 'b.jpg', contentType: 'image/jpeg', bytes: jpeg() },
      { filename: 'c.gif', contentType: 'image/gif', bytes: gif() },
      { filename: 'd.webp', contentType: 'image/webp', bytes: webp() },
    ]
    const { outcome } = await reply(f.people.ruth, idea.id, { text: 'See photos', attachments })
    expect(outcome).toBe('posted')
    const [c] = await commentsOn(idea.id)
    const rows = await sql`select storage_path, content_type from comment_images where comment_id = ${c.id} order by content_type`
    expect(rows.map((r) => r.content_type)).toEqual(['image/gif', 'image/jpeg', 'image/png', 'image/webp'])
    const shape = new RegExp(`^${idea.id}/${f.people.ruth.id}/[0-9a-f-]{36}\\.(jpg|png|webp|gif)$`)
    for (const r of rows) {
      expect(r.storage_path).toMatch(shape)
      const info = await service.storage.from('comment-images').info(r.storage_path)
      expect(info.error).toBeNull()
      expect(info.data?.contentType).toBe(r.content_type)
    }
  })

  it('posts a photo with no text', async () => {
    captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const run = await reply(f.people.ruth, idea.id, { text: '', attachments: [{ filename: 'a.png', contentType: 'image/png', bytes: png() }] })
    expect(run.outcome).toBe('posted')
    expect((await commentsOn(idea.id))[0].body).toBe('')
  })

  it('skips an inline image under 10 KB as a signature logo, without a note, but keeps a small attached photo', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const attachments: Att[] = [
      { filename: 'logo.png', contentType: 'image/png', disposition: 'inline', contentId: 'logo1', bytes: png(4_000) },
      { filename: 'logo2.png', contentType: 'image/png', disposition: 'inline', contentId: 'logo2', size: null, bytes: png(4_000) },
      { filename: 'tiny.png', contentType: 'image/png', disposition: 'attachment', bytes: png(4_000) },
      { filename: 'big-inline.png', contentType: 'image/png', disposition: 'inline', contentId: 'big', bytes: png(20_000) },
    ]
    await reply(f.people.ruth, idea.id, { attachments, html: '<div>Look<img src="cid:logo1"><img src="cid:logo2"><img src="cid:big"></div>' })
    const [c] = await commentsOn(idea.id)
    expect(await sql`select 1 from comment_images where comment_id = ${c.id}`).toHaveLength(2)
    expect(notesTo(sent, f.people.ruth)).toHaveLength(0)
  })

  it('skips a PDF and a file that only claims to be an image, and names both in a note after posting', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const attachments: Att[] = [
      { filename: 'plan <b>1</b>.pdf', contentType: 'application/pdf', bytes: pdf() },
      { filename: 'disguised.png', contentType: 'image/png', bytes: pdf() },
      { filename: 'ok.png', contentType: 'image/png', bytes: png() },
    ]
    expect((await reply(f.people.ruth, idea.id, { attachments })).outcome).toBe('posted')
    const [c] = await commentsOn(idea.id)
    expect(await sql`select 1 from comment_images where comment_id = ${c.id}`).toHaveLength(1)
    const notes = notesTo(sent, f.people.ruth)
    expect(notes).toHaveLength(1)
    expect(notes[0].text).toContain('plan <b>1</b>.pdf')
    expect(notes[0].text).toContain('disguised.png')
    expect(notes[0].html).not.toContain('<b>1</b>')
    expect(notes[0].text).not.toContain('ok.png')
  })

  it('skips a file over 10 MB without downloading it, and takes one of exactly 10 MB', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const run = await reply(f.people.ruth, idea.id, {
      text: '',
      attachments: [{ filename: 'huge.png', contentType: 'image/png', size: 10 * 1024 * 1024 + 1, bytes: new Uint8Array() }],
    })
    expect(run.outcome).toBe('noted:empty')
    expect(run.fetched.downloads).toBe(0)
    expect(notesTo(sent, f.people.ruth)[0].text).toContain('huge.png')
    const ok = await reply(f.people.ruth, idea.id, {
      attachments: [{ filename: 'edge.png', contentType: 'image/png', size: 10 * 1024 * 1024, bytes: png(1000) }],
    })
    expect(ok.outcome).toBe('posted')
  })

  it('refuses bytes over 10 MB even when the declared size was small', async () => {
    captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const run = await reply(f.people.ruth, idea.id, {
      text: 'x',
      attachments: [{ filename: 'liar.png', contentType: 'image/png', size: 100, bytes: png(10 * 1024 * 1024 + 1) }],
    })
    expect(run.outcome).toBe('posted')
    const [c] = await commentsOn(idea.id)
    expect(await sql`select 1 from comment_images where comment_id = ${c.id}`).toHaveLength(0)
  })

  it('keeps ten photos and mentions the rest', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const attachments: Att[] = Array.from({ length: 13 }, (_, i) => ({ filename: `p${i}.jpg`, contentType: 'image/jpeg', bytes: jpeg() }))
    expect((await reply(f.people.ruth, idea.id, { attachments })).outcome).toBe('posted')
    const [c] = await commentsOn(idea.id)
    expect(await sql`select 1 from comment_images where comment_id = ${c.id}`).toHaveLength(10)
    const notes = notesTo(sent, f.people.ruth)
    expect(notes).toHaveLength(1)
    expect(notes[0].text).toMatch(/3 more photos/)
  })

  it('names the files in the note when nothing at all can be posted', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const run = await reply(f.people.ruth, idea.id, { text: '', attachments: [{ filename: 'plan.pdf', contentType: 'application/pdf', bytes: pdf() }] })
    expect(run.outcome).toBe('noted:empty')
    expect(notesTo(sent, f.people.ruth)[0].text).toContain('plan.pdf')
  })

  it('removes the stored photos when the post does not happen', async () => {
    captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const token = await ReplyToken.forPerson(f.people.ruth.id, idea.id)
    vi.spyOn(Comment, 'post').mockRejectedValue(new Error('database went away'))
    await expect(
      deliver({ from: f.people.ruth.email!, to: [replyAddress(token)], attachments: [{ filename: 'a.png', contentType: 'image/png', bytes: png() }] }),
    ).rejects.toThrow('database went away')
    const stored = await service.storage.from('comment-images').list(`${idea.id}/${f.people.ruth.id}`)
    expect(stored.data ?? []).toHaveLength(0)
  })

  it('keeps an inline image only if the reply itself shows it', async () => {
    captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const inline = (contentId: string): Att => ({ filename: `${contentId}.png`, contentType: 'image/png', disposition: 'inline', contentId, bytes: png(20_000) })
    const html = '<div>Look<img src="cid:mine@x"></div><blockquote><img src="cid:quoted@x"></blockquote>'
    // Mail apps write the content id with or without angle brackets.
    const attachments = [{ ...inline('<mine@x>') }, inline('quoted@x'), inline('nowhere@x')]
    expect((await reply(f.people.ruth, idea.id, { text: 'Look', html, attachments })).outcome).toBe('posted')
    const [c] = await commentsOn(idea.id)
    expect(await sql`select 1 from comment_images where comment_id = ${c.id}`).toHaveLength(1)
  })

  it('treats an attachment with a content id, as Gmail sends them, as a photo', async () => {
    captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const attachments: Att[] = [{ filename: 'p.jpg', contentType: 'image/jpeg', disposition: 'attachment', contentId: 'f_abc', bytes: jpeg(4_000) }]
    expect((await reply(f.people.ruth, idea.id, { text: 'x', attachments })).outcome).toBe('posted')
    const [c] = await commentsOn(idea.id)
    expect(await sql`select 1 from comment_images where comment_id = ${c.id}`).toHaveLength(1)
  })

  it('treats an inline image with no content id as a photo', async () => {
    captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const attachments: Att[] = [{ filename: 'p.jpg', contentType: 'image/jpeg', disposition: 'inline', bytes: jpeg() }]
    expect((await reply(f.people.ruth, idea.id, { text: '', attachments })).outcome).toBe('posted')
  })

  it('sends the empty note for a text-free reply holding only a logo from the quote', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const attachments: Att[] = [{ filename: 'logo.png', contentType: 'image/png', disposition: 'inline', contentId: 'logo', bytes: png(30_000) }]
    const html = '<blockquote>The grey one.<img src="cid:logo"></blockquote>'
    expect((await reply(f.people.ruth, idea.id, { text: null, html, attachments })).outcome).toBe('noted:empty')
    expect(await commentsOn(idea.id)).toHaveLength(0)
    expect(mailsTo(sent, f.people.ruth)[0].text).not.toContain('logo.png')
  })

  for (const contentType of ['image/jpg', 'image/pjpeg', 'image/x-png', 'application/octet-stream', 'binary/octet-stream', 'IMAGE/JPEG; name="a"', '']) {
    it(`keeps a real picture declared as ${contentType || 'nothing'}`, async () => {
      captureMail()
      const f: Any = await christmasFixture()
      const idea = f.ideas.scarfForPriya
      const attachments: Att[] = [{ filename: 'a.jpg', contentType, bytes: jpeg() }]
      expect((await reply(f.people.ruth, idea.id, { text: 'x', attachments })).outcome).toBe('posted')
      const [c] = await commentsOn(idea.id)
      const rows = await sql`select content_type from comment_images where comment_id = ${c.id}`
      expect(rows.map((r) => r.content_type)).toEqual(['image/jpeg'])
    })
  }

  it('names octet-stream and image-like files that are not pictures, and never downloads a declared PDF', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const attachments: Att[] = [
      { filename: 'blob.bin', contentType: 'application/octet-stream', bytes: pdf() },
      { filename: 'v.svg', contentType: 'image/svg+xml', bytes: new TextEncoder().encode('<svg></svg>') },
      { filename: 'plan.pdf', contentType: 'application/pdf', bytes: pdf() },
    ]
    const run = await reply(f.people.ruth, idea.id, { attachments })
    expect(run.outcome).toBe('posted')
    expect(run.fetched.downloads).toBe(2)
    const [note] = notesTo(sent, f.people.ruth)
    for (const name of ['blob.bin', 'v.svg', 'plan.pdf']) expect(note.text).toContain(name)
  })

  describe('the time budget for photos', () => {
    const slow = (ms: number, bytes: Uint8Array) => () => new Promise<Uint8Array>((done) => setTimeout(() => done(bytes), ms))

    it('names photos past the budget in the note, and posts the rest', async () => {
      const sent = captureMail()
      const f: Any = await christmasFixture()
      const idea = f.ideas.scarfForPriya
      const token = await ReplyToken.forPerson(f.people.ruth.id, idea.id)
      const event = {
        data: {
          email_id: randomUUID(), message_id: `<${randomUUID()}@m.test>`, from: f.people.ruth.email, to: [replyAddress(token)], cc: [],
          attachments: [{ id: '1' }, { id: '2' }, { id: '3' }],
        },
      }
      const file = (id: string, download: () => Promise<Uint8Array>): ReceivedAttachment => ({
        id, filename: `${id}.jpg`, contentType: 'image/jpeg', disposition: null, contentId: null, size: 20_000, download,
      })
      const started = Date.now()
      const outcome = await processInbound(event, {
        now: NOW,
        photoBudgetMs: 1000,
        fetchEmail: async () => ({
          from: f.people.ruth.email!, to: [], cc: [], text: 'Hi', html: null, headers: {}, authentication: { dmarc: 'pass' },
        }),
        fetchAttachments: async () => [
          file('fast', async () => jpeg()),
          // Never finishes.
          file('hung', () => new Promise(() => undefined)),
          file('late', slow(1, jpeg())),
        ],
      })
      await backgroundSettled()
      expect(outcome).toBe('posted')
      expect(Date.now() - started).toBeLessThan(5000)
      const [c] = await commentsOn(idea.id)
      expect(await sql`select 1 from comment_images where comment_id = ${c.id}`).toHaveLength(1)
      const [note] = notesTo(sent, f.people.ruth)
      expect(note.text).toContain('hung.jpg')
      expect(note.text).toContain('late.jpg')
      expect(note.text).not.toContain('fast.jpg')
    })

    it('gives up on an upload that does not finish, naming the photo', async () => {
      const sent = captureMail()
      const f: Any = await christmasFixture()
      const idea = f.ideas.scarfForPriya
      const real = service.storage.from.bind(service.storage)
      vi.spyOn(service.storage, 'from').mockImplementation((bucket: string) => {
        const api = real(bucket)
        api.upload = (() => new Promise(() => undefined)) as typeof api.upload
        return api
      })
      const run = await deliver(
        { from: f.people.ruth.email!, to: [replyAddress(await ReplyToken.forPerson(f.people.ruth.id, idea.id))], text: 'Hi', attachments: [{ filename: 'stuck.jpg', contentType: 'image/jpeg', bytes: jpeg() }] },
        NOW,
        { photoBudgetMs: 200 },
      )
      expect(run.outcome).toBe('posted')
      expect(notesTo(sent, f.people.ruth)[0].text).toContain('stuck.jpg')
    })
  })

  it('does not fetch attachments when the message has none', async () => {
    captureMail()
    const f: Any = await christmasFixture()
    const run = await reply(f.people.ruth, f.ideas.scarfForPriya.id)
    expect(run.fetched).toEqual({ email: 1, attachments: 0, downloads: 0 })
  })
})

describe('processInbound: failures and secrecy', () => {
  it('throws on a real failure, so the provider delivers the message again', async () => {
    captureMail()
    const f: Any = await christmasFixture()
    const token = await ReplyToken.forPerson(f.people.ruth.id, f.ideas.scarfForPriya.id)
    vi.spyOn(Comment, 'existsForEmail').mockRejectedValue(new Error('connection refused'))
    await expect(deliver({ from: f.people.ruth.email!, to: [replyAddress(token)] })).rejects.toThrow('connection refused')
  })

  it('throws when Resend can\'t be read', async () => {
    const f: Any = await christmasFixture()
    const token = await ReplyToken.forPerson(f.people.ruth.id, f.ideas.scarfForPriya.id)
    const event = { data: { email_id: 'e1', message_id: '<x@y.test>', from: f.people.ruth.email, to: [replyAddress(token)], cc: [], attachments: [] } }
    await expect(
      processInbound(event, { now: NOW, fetchEmail: async () => { throw new Error('Resend is down') }, fetchAttachments: async () => [] }),
    ).rejects.toThrow('Resend is down')
  })

  it('drops a malformed event', async () => {
    const deps: InboundDeps = { now: NOW, fetchEmail: vi.fn(), fetchAttachments: vi.fn() }
    for (const event of [null, {}, { data: null }, { data: { to: ['a@b.test'] } }, 'text']) {
      expect(await processInbound(event, deps)).toBe('dropped:malformed')
    }
  })

  it('never sends Priya anything because of activity she can\'t see, and a forged reply with a stolen token posts nothing', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const scarf = f.ideas.scarfForPriya
    const ruth = f.people.ruth
    const token = await ReplyToken.forPerson(ruth.id, scarf.id)
    const to = [replyAddress(token)]

    // Ruth replies for real, with a file that gets named, then an empty one, then a closed-event one.
    await deliver({ from: ruth.email!, to, attachments: [{ filename: 'x.pdf', contentType: 'application/pdf', bytes: pdf() }] })
    await deliver({ from: ruth.email!, to, text: '> nothing' })
    await deliver({ from: ruth.email!, to, text: 'late' }, new Date(`${addDays(CHRISTMAS, 66)}T00:00:00Z`))
    // Priya, and others, use Ruth's address as their own (a forwarded email).
    for (const thief of [f.people.priya, f.people.alex, f.people.sam]) {
      expect((await deliver({ from: thief.email!, to, text: 'I am Ruth' })).outcome).toBe('noted:sender_mismatch')
    }
    // The comment count shows nobody posted as Ruth, apart from her first, real reply.
    const authors = (await commentsOn(scarf.id)).map((c) => c.author_id)
    expect(authors).toEqual([ruth.id])

    expect(sent.filter((m) => m.to === f.people.priya.email)).toHaveLength(0)
    // Nothing was even queued for her.
    expect(await sql`select 1 from email_outbox where person_id = ${f.people.priya.id}`).toHaveLength(0)
  })

  it('sends a note to the token owner\'s current address, not the one that wrote', async () => {
    const sent = captureMail()
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const token = await ReplyToken.forPerson(f.people.ruth.id, idea.id)
    await sql`update people set email = ${'ruth-new-' + randomUUID().slice(0, 6) + '@example.test'} where id = ${f.people.ruth.id}`
    const [{ email }] = await sql`select email from people where id = ${f.people.ruth.id}`
    // The old address is no longer hers.
    expect((await deliver({ from: f.people.ruth.email!, to: [replyAddress(token)] })).outcome).toBe('noted:sender_mismatch')
    expect(sent.map((m) => m.to)).toEqual([email])
  })
})
