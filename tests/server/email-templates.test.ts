import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sql } from '../../server/db.js'
import { avatarColorIndex } from '../../shared/avatar.js'
import { MailError, setMailerForTest, type OutgoingMail } from '../../server/email/mailer.js'
import { flushOutbox, queueOutbox } from '../../server/email/outbox.js'
import { render, Withheld, type Recipient } from '../../server/email/templates/index.js'
import { oneClickUrl, unsubscribeUrl } from '../../server/email/unsubscribe.js'
import { env } from '../../server/env.js'
import { ReplyToken } from '../../server/models/reply-token.js'
import { service } from '../../server/supabase.js'
import { birthdayFixture, christmasFixture, type Fixture, type FixturePerson } from './helpers/fixtures.js'

afterEach(() => setMailerForTest(null))

type Any = Fixture<string, string>
const NOW = new Date('2026-11-04T15:00:00Z')
const as = (p: FixturePerson): Recipient => ({ id: p.id, name: p.name, email: p.email ?? 'nobody@example.test' })
const capture = () => {
  const sent: OutgoingMail[] = []
  setMailerForTest(async (m) => {
    sent.push(m)
    return { id: randomUUID() }
  })
  return sent
}
const header = (m: { headers?: Record<string, string> }, name: string) =>
  Object.entries(m.headers ?? {}).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1]
const hrefs = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1].replace(/&amp;/g, '&'))
const queue = async (personId: string, kind: string, payload: object) => {
  const id = await queueOutbox(sql, { personId, kind: kind as never, dedupeKey: `t:${randomUUID()}`, payload })
  return id!
}
const rowOf = async (id: string) => (await sql`select sent_at, dropped_at, attempts from email_outbox where id = ${id}`)[0]

describe('comment email', () => {
  it('threads on the fixed subject and a stable id, from the author, to one address', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const { alex, sam, priya } = f.people
    await sql`update ideas set title = 'Renamed scarf' where id = ${idea.id}`
    const [{ email_subject }] = await sql`select email_subject from ideas where id = ${idea.id}`
    const sent = capture()
    const id = await queue(sam.id, 'comment', { ideaId: idea.id, commentId: idea.commentIds[0] })
    await flushOutbox(10, NOW, { ids: [id] })
    expect(sent).toHaveLength(1)
    const m = sent[0]
    expect(m.subject).toBe(email_subject)
    expect(m.to).toBe(sam.email)
    expect(m.to).not.toMatch(/[,;\s]/)
    expect(m.from).toBe(`Alex via Under Wraps <notifications@${env.MAIL_DOMAIN}>`)
    expect(m.replyTo).toMatch(new RegExp(`^reply\\+[0-9a-f]{40}@${env.MAIL_DOMAIN.replace('.', '\\.')}$`))
    const token = /reply\+([0-9a-f]+)@/.exec(m.replyTo!)![1]
    const [row] = await sql`select person_id, idea_id, kind, revoked_at from reply_tokens where token = ${token}`
    expect(row).toMatchObject({ person_id: sam.id, idea_id: idea.id, kind: 'idea', revoked_at: null })
    const thread = `<idea-${idea.id}@${env.MAIL_DOMAIN}>`
    expect(header(m, 'References')).toBe(thread)
    expect(header(m, 'In-Reply-To')).toBe(thread)
    expect(header(m, 'Message-ID')).toMatch(new RegExp(`^<[0-9a-f-]{36}@${env.MAIL_DOMAIN.replace('.', '\\.')}>$`))
    expect(header(m, 'List-Unsubscribe')).toBe(`<${oneClickUrl(sam.id, { kind: 'idea', ideaId: idea.id })}>`)
    expect(header(m, 'List-Unsubscribe-Post')).toBe('List-Unsubscribe=One-Click')
    expect(JSON.stringify(m)).not.toContain(priya.email!)
    // The author's address is never in the mail, only their name.
    expect(JSON.stringify(m)).not.toContain(alex.email!)
  })

  it('has the secrecy notice, the full text, an Open link that signs in, and both unsubscribe links, in html and text', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const sam = f.people.sam
    const mail = await render('comment', { ideaId: idea.id, commentId: idea.commentIds[0] }, as(sam), NOW)
    const body = 'The grey one from that shop on Main Street.'
    for (const part of [mail.html, mail.text]) {
      expect(part).toContain("Priya can't see this")
      expect(part).toContain(body)
      expect(part).toContain('Open in Under Wraps')
      expect(part).toContain('Wool scarf')
    }
    const open = hrefs(mail.html).find((h) => h.includes('/l/'))!
    expect(open.startsWith(`${env.APP_URL}/l/`)).toBe(true)
    expect(new URL(open).searchParams.get('next')).toBe(`/ideas/${idea.id}`)
    expect(mail.text).toContain(open)
    const stop = unsubscribeUrl(sam.id, { kind: 'idea', ideaId: idea.id })
    const stopAll = unsubscribeUrl(sam.id, { kind: 'all' })
    expect(hrefs(mail.html)).toEqual(expect.arrayContaining([stop, stopAll]))
    expect(mail.text).toContain(stop)
    expect(mail.text).toContain(stopAll)
    // The notice reads the same on someone's own idea.
    const own = f.ideas.bootsForPriya
    const note = await render('comment', { ideaId: own.id, commentId: own.commentIds[1] }, as(f.people.sam), NOW)
    expect(note.text).toContain("Priya can't see this")
    expect(note.text).toContain('Alex commented')
  })

  it('draws the author as their first and last initials on their web avatar color, by their short name', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const alex = f.people.alex
    await sql`update people set name = 'Alex Rivera' where id = ${alex.id}`
    const mail = await render('comment', { ideaId: idea.id, commentId: idea.commentIds[0] }, as(f.people.sam), NOW)
    const color = ['#FF8FAE', '#D8CBF8', '#A9E8D2', '#B9E0FA'][avatarColorIndex(alex.id)]
    expect(mail.html).toMatch(new RegExp(`bgcolor="${color}"[^>]*>AR</td>`))
    expect(mail.text).toContain('Alex commented')
  })

  it('says the recipient can see their own note, and that they added it', async () => {
    const f: Any = await christmasFixture()
    const own = f.ideas.bootsForPriya
    const mail = await render('comment', { ideaId: own.id, commentId: own.commentIds[0] }, as(f.people.alex), NOW)
    for (const part of [mail.html, mail.text]) {
      expect(part).toContain('Priya can see this note, but not the comments or the decision.')
      expect(part).toContain('Priya added a note')
      expect(part).not.toContain('Priya commented')
      expect(part).not.toContain("can't see this")
      expect(part).toContain('Reply to this email to add a comment.')
    }
    expect(mail.from).toBe(`Priya via Under Wraps <notifications@${env.MAIL_DOMAIN}>`)
  })

  it('does not split a character in the preheader', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    // "Alex: " is 6 units, so the 120th unit falls inside the emoji's surrogate pair.
    await sql`update comments set body = ${`${'x'.repeat(113)}🎁🎁`} where id = ${idea.commentIds[0]}`
    const mail = await render('comment', { ideaId: idea.id, commentId: idea.commentIds[0] }, as(f.people.sam), NOW)
    expect(mail.html).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/)
    expect(/display:none[^>]*>([^<]*)</.exec(mail.html)![1]).toContain('🎁')
  })

  it('logs a photo it could not get a link for, and still sends the rest', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const path = `${idea.id}/${f.people.alex.id}/${randomUUID()}.png`
    await sql`insert into comment_images (comment_id, storage_path, content_type) values (${idea.commentIds[0]}, ${path}, 'image/png')`
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const bucket = { createSignedUrls: async () => ({ data: [{ path, signedUrl: null, error: 'Object not found' }], error: null }) }
    const from = vi.spyOn(service.storage, 'from').mockReturnValue(bucket as never)
    try {
      const mail = await render('comment', { ideaId: idea.id, commentId: idea.commentIds[0] }, as(f.people.sam), NOW)
      expect(mail.html).not.toContain('<img')
      expect(errors.mock.calls.flat().join(' ')).toContain(path)
    } finally {
      from.mockRestore()
      errors.mockRestore()
    }
  })

  it('reuses a live reply token and makes a new one after revocation', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const payload = { ideaId: idea.id, commentId: idea.commentIds[0] }
    const a = await render('comment', payload, as(f.people.sam), NOW)
    const b = await render('comment', payload, as(f.people.sam), NOW)
    expect(b.replyTo).toBe(a.replyTo)
    expect(header(a, 'Message-ID')).not.toBe(header(b, 'Message-ID'))
    const other = await render('comment', payload, as(f.people.ruth), NOW)
    expect(other.replyTo).not.toBe(a.replyTo)
    await sql`update reply_tokens set revoked_at = now() where token = ${/reply\+(\w+)@/.exec(a.replyTo!)![1]}`
    const c = await render('comment', payload, as(f.people.sam), NOW)
    expect(c.replyTo).not.toBe(a.replyTo)
  })

  it('shows photos with meaningful alt text and plain links, valid for a year', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const path = `${idea.id}/${f.people.alex.id}/${randomUUID()}.png`
    const up = await service.storage.from('comment-images').upload(path, new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), { contentType: 'image/png' })
    expect(up.error).toBeNull()
    await sql`insert into comment_images (comment_id, storage_path, content_type) values (${idea.commentIds[0]}, ${path}, 'image/png')`
    const mail = await render('comment', { ideaId: idea.id, commentId: idea.commentIds[0] }, as(f.people.sam), NOW)
    const img = /<img [^>]*>/.exec(mail.html)![0]
    expect(img).toContain('alt="Photo from Alex"')
    const src = /src="([^"]+)"/.exec(img)![1].replace(/&amp;/g, '&')
    expect(mail.text).toContain(`Photo from Alex: ${src}`)
    const jwt = new URL(src).searchParams.get('token')!
    const exp = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()).exp as number
    const days = (exp * 1000 - Date.now()) / 86_400_000
    expect(days).toBeGreaterThan(364)
    expect(days).toBeLessThan(366)
  })

  it('escapes everything users type, links only http and https, and keeps the text version raw', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const evil = '<script>alert(1)</script> & "quoted" <img src=x onerror=1>'
    await sql`update people set name = ${'<b>Alex</b>'} where id = ${f.people.alex.id}`
    await sql`update ideas set title = ${'<i>Scarf</i>'}, email_subject = ${'Idea: <i>Scarf</i>'} where id = ${idea.id}`
    const text = `${evil}\nsee https://shop.example/x?a=1&b=2. and javascript:alert(1) and ftp://files.example/a and http://ok.example`
    await sql`update comments set body = ${text} where id = ${idea.commentIds[0]}`
    const mail = await render('comment', { ideaId: idea.id, commentId: idea.commentIds[0] }, as(f.people.sam), NOW)
    expect(mail.html).not.toMatch(/<script|<b>|<i>|<img src=x/)
    expect(mail.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;quoted&quot;')
    expect(mail.html).toContain(
      '<a href="https://shop.example/x?a=1&amp;b=2" target="_blank" rel="noopener nofollow"',
    )
    expect(mail.html).toContain('href="http://ok.example/"')
    expect(mail.html).not.toMatch(/href="(javascript|ftp):/i)
    expect(mail.html.match(/<a [^>]*href="https?:\/\/(shop|ok)\.example[^>]*>/g)!.every((a) => a.includes('rel="noopener nofollow"'))).toBe(true)
    expect(mail.text).toContain(text)
    expect(mail.text).toContain('<b>Alex</b> commented')
  })

  it('cannot add a header through a title or a name, and quotes awkward names', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const evilName = 'Alex\r\nBcc: x@y.com'
    await sql`update people set name = ${evilName}, short_name = ${evilName} where id = ${f.people.alex.id}`
    await sql`update ideas set email_subject = ${'Gift idea for Priya: Scarf\r\nBcc: x@y.com'} where id = ${idea.id}`
    const sent = capture()
    const id = await queue(f.people.sam.id, 'comment', { ideaId: idea.id, commentId: idea.commentIds[0] })
    await flushOutbox(10, NOW, { ids: [id] })
    const m = sent[0]
    for (const [k, v] of Object.entries({ ...m.headers, subject: m.subject, from: m.from, replyTo: m.replyTo ?? '' })) {
      expect(`${k}${v}`, k).not.toMatch(/[\r\n\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/)
    }
    expect(Object.keys(m.headers ?? {}).map((k) => k.toLowerCase())).not.toContain('bcc')
    expect(m.from.split('<')).toHaveLength(2)
    // A comma and quotes would end the display name early if left bare. Mail is from what the sender goes by.
    await sql`update people set short_name = ${'Ruth "R", Jr.'} where id = ${f.people.alex.id}`
    const quoted = await render('comment', { ideaId: idea.id, commentId: idea.commentIds[0] }, as(f.people.sam), NOW)
    expect(quoted.from).toBe(`"Ruth \\"R\\", Jr. via Under Wraps" <notifications@${env.MAIL_DOMAIN}>`)
  })
})

describe('headers with real names', () => {
  it('calls people what they go by, with a last initial where two on the event would look alike', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    await sql`update people set name = 'Alex Stone' where id = ${f.people.alex.id}`
    await sql`update people set name = 'Priya Shah' where id = ${f.people.priya.id}`
    let m = await render('comment', { ideaId: idea.id, commentId: idea.commentIds[0] }, as(f.people.sam), NOW)
    expect(m.from).toBe(`Alex via Under Wraps <notifications@${env.MAIL_DOMAIN}>`)
    expect(m.text).toContain('Wool scarf, for Priya')
    // Someone else on the event now goes by Alex too.
    await sql`update people set name = 'Dana Moore', short_name = 'Alex' where id = ${f.people.dana.id}`
    m = await render('comment', { ideaId: idea.id, commentId: idea.commentIds[0] }, as(f.people.sam), NOW)
    expect(m.from).toBe(`"Alex S. via Under Wraps" <notifications@${env.MAIL_DOMAIN}>`)
  })

  it('keeps joiners in subjects, so emoji and scripts survive, and removes invisible characters from names', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const family = '👨\u200d👩\u200d👧'
    const hindi = 'क्षत्रिय\u200d'
    await sql`update ideas set email_subject = ${`Gift idea for Priya: ${family} ${hindi} \u200bScarf`} where id = ${idea.id}`
    await sql`update people set short_name = ${'Zo\u200bë\u200d 🎁'} where id = ${f.people.alex.id}`
    const m = await render('comment', { ideaId: idea.id, commentId: idea.commentIds[0] }, as(f.people.sam), NOW)
    expect(m.subject).toBe(`Gift idea for Priya: ${family} ${hindi} Scarf`)
    expect(m.from).toBe(`Zoë 🎁 via Under Wraps <notifications@${env.MAIL_DOMAIN}>`)
  })

  it('quotes a name that looks like an encoded word', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    await sql`update people set name = ${'=?UTF-8?B?QWxleA==?='} where id = ${f.people.alex.id}`
    const m = await render('comment', { ideaId: idea.id, commentId: idea.commentIds[0] }, as(f.people.sam), NOW)
    expect(m.from).toBe(`"=?UTF-8?B?QWxleA==?= via Under Wraps" <notifications@${env.MAIL_DOMAIN}>`)
  })
})

describe('change of mind email', () => {
  it('keeps the idea thread and says what happened', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.bootsForPriya
    const [{ email_subject }] = await sql`select email_subject from ideas where id = ${idea.id}`
    const off = await render('change_of_mind', { ideaId: idea.id, activityId: randomUUID(), restored: false }, as(f.people.alex), NOW)
    const on = await render('change_of_mind', { ideaId: idea.id, activityId: randomUUID(), restored: true }, as(f.people.alex), NOW)
    for (const m of [off, on]) {
      expect(m.subject).toBe(email_subject)
      expect(header(m, 'References')).toBe(`<idea-${idea.id}@${env.MAIL_DOMAIN}>`)
      expect(header(m, 'List-Unsubscribe')).toBe(`<${oneClickUrl(f.people.alex.id, { kind: 'idea', ideaId: idea.id })}>`)
      expect(m.from).toBe(`Priya via Under Wraps <notifications@${env.MAIL_DOMAIN}>`)
      expect(m.html).toContain('Waterproof boots')
    }
    expect(off.text).toContain('Priya changed their mind about Waterproof boots')
    expect(on.text).toContain('Priya put Waterproof boots back on their list')
    expect(off.text).not.toContain('put Waterproof boots back')
    // The thread and its decision are not in the mail.
    expect(off.text).not.toMatch(/Checking the sales|I will get these|decision/i)
  })

  it('stops only this idea for a subscriber, and all email for a giver who is not subscribed', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.bootsForPriya
    const payload = { ideaId: idea.id, activityId: randomUUID(), restored: false }
    // Alex follows the idea; Sam is only down to give it.
    const follower = await render('change_of_mind', payload, as(f.people.alex), NOW)
    const idea1 = unsubscribeUrl(f.people.alex.id, { kind: 'idea', ideaId: idea.id })
    expect(hrefs(follower.html)).toContain(idea1)
    expect(header(follower, 'List-Unsubscribe')).toBe(`<${oneClickUrl(f.people.alex.id, { kind: 'idea', ideaId: idea.id })}>`)
    const giver = await render('change_of_mind', payload, as(f.people.sam), NOW)
    const all = unsubscribeUrl(f.people.sam.id, { kind: 'all' })
    expect(hrefs(giver.html)).toContain(all)
    expect(hrefs(giver.html)).not.toContain(unsubscribeUrl(f.people.sam.id, { kind: 'idea', ideaId: idea.id }))
    expect(giver.text).toContain(all)
    expect(giver.text).not.toMatch(/about this idea/)
    expect(header(giver, 'List-Unsubscribe')).toBe(`<${oneClickUrl(f.people.sam.id, { kind: 'all' })}>`)
  })
})

describe('deleted gift email', () => {
  it('names the gift plainly, escapes it, cleans the subject, and links to the event', async () => {
    const f: Any = await christmasFixture()
    const title = 'Scarf <b>&</b>\r\nBcc: x@y.com'
    const payload = { title, recipientId: f.people.priya.id, eventId: f.eventId, own: false }
    const mail = await render('deleted_gift', payload, as(f.people.sam), NOW)
    expect(mail.text).toContain("Priya can't see this")
    expect(mail.subject).toBe("A gift you're giving was deleted: Scarf <b>&</b> Bcc: x@y.com")
    expect(mail.html).toContain('Scarf &lt;b&gt;&amp;&lt;/b&gt;')
    expect(mail.html).not.toContain('<b>&</b>')
    expect(mail.text).toContain('Scarf <b>&</b>')
    const open = hrefs(mail.html).find((h) => h.includes('/l/'))!
    expect(new URL(open).searchParams.get('next')).toBe(`/events/${f.eventId}`)
    expect(mail.html + mail.text).not.toContain('/ideas/')
    expect(header(mail, 'List-Unsubscribe')).toBe(`<${oneClickUrl(f.people.sam.id, { kind: 'all' })}>`)
    expect(Object.keys(mail.headers!).join()).not.toMatch(/bcc/i)
  })

  it('says the recipient cannot see who was giving an idea of their own', async () => {
    const f: Any = await christmasFixture()
    const payload = { title: 'Boots', recipientId: f.people.priya.id, eventId: f.eventId, own: true }
    const mail = await render('deleted_gift', payload, as(f.people.sam), NOW)
    for (const part of [mail.html, mail.text]) {
      expect(part).toContain("Priya can't see who was giving this.")
      expect(part).not.toContain("Priya can't see this")
    }
  })

  it('is refused to the person the gift was for, and when the recipient is gone', async () => {
    const f: Any = await christmasFixture()
    const payload = { title: 'Boots', recipientId: f.people.priya.id, eventId: f.eventId, own: true }
    await expect(render('deleted_gift', payload, as(f.people.priya), NOW)).rejects.toBeInstanceOf(Withheld)
    await expect(render('deleted_gift', { ...payload, recipientId: randomUUID() }, as(f.people.sam), NOW)).rejects.toBeInstanceOf(Withheld)
  })
})

describe('invitation email', () => {
  it('is written for the person’s toggles', async () => {
    const f: Any = await christmasFixture()
    const b: Any = await birthdayFixture()
    const asker = { eventId: b.eventId, inviterId: b.people.alex.id }
    const guest = await render('invitation', { ...asker, personId: b.people.ben.id }, as(b.people.ben), NOW)
    const recipient = await render('invitation', { ...asker, personId: b.people.theo.id }, as(b.people.theo), NOW)
    expect(guest.subject).toBe("Alex invited you to Theo's birthday")
    for (const m of [guest, recipient]) {
      expect(m.text).toContain("Theo's birthday")
      expect(m.html).toContain("Theo's birthday")
      expect(m.html).not.toMatch(/unsubscribe/i)
      expect(hrefs(m.html).some((h) => h.includes('/l/'))).toBe(true)
    }
    expect(guest.text).not.toMatch(/wish list/i)
    expect(recipient.text).toMatch(/wish list/i)
    expect(recipient.text).toMatch(/hidden from you|can't see/i)
    // Nobody is told how many ideas exist or what they are.
    expect(recipient.text).not.toMatch(/Lego|Video game|\b\d+ ideas?\b/)
    // Someone who only gets gifts has no access and is sent nothing.
    await expect(
      render('invitation', { eventId: f.eventId, personId: f.people.zoe.id, inviterId: f.people.alex.id }, as(f.people.zoe), NOW),
    ).rejects.toBeInstanceOf(Withheld)
  })
})

describe('photo added email', () => {
  it('names who added it, shows the photo and links to settings', async () => {
    const f: Any = await christmasFixture()
    const { alex, sam } = f.people
    await sql`update people set photo_path = ${`${sam.id}/new.png`}, photo_chosen_at = null where id = ${sam.id}`
    const url = service.storage.from('avatars').getPublicUrl(`${sam.id}/new.png`).data.publicUrl
    const m = await render('photo_added', { uploaderId: alex.id }, as(sam), NOW)
    expect(m.subject).toBe('Alex added a photo of you on Under Wraps')
    expect(m.html).toContain(url)
    const link = (s: string) => s.match(/https?:\/\/\S*\/l\/\S+/g)?.map((u) => u.replace(/&amp;/g, '&').replace(/["<>)]+$/, '')) ?? []
    const next = (u: string) => new URL(u).searchParams.get('next')
    expect(hrefs(m.html).filter((h) => h.includes('/l/')).map(next)).toContain('/settings')
    expect(link(m.text).map(next)).toContain('/settings')
  })

  it('is withheld when there is no photo or the person has chosen their own', async () => {
    const f: Any = await christmasFixture()
    const { alex, sam } = f.people
    await sql`update people set photo_path = null, photo_chosen_at = null where id = ${sam.id}`
    await expect(render('photo_added', { uploaderId: alex.id }, as(sam), NOW)).rejects.toBeInstanceOf(Withheld)
    await sql`update people set photo_path = ${`${sam.id}/new.png`}, photo_chosen_at = ${NOW} where id = ${sam.id}`
    await expect(render('photo_added', { uploaderId: alex.id }, as(sam), NOW)).rejects.toBeInstanceOf(Withheld)
  })
})

describe('bounce-back note', () => {
  it('links to the idea with a sign-in link only when the person can see it', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const visible = await render('bounce_back', { reason: 'empty', ideaId: idea.id }, as(f.people.sam), NOW)
    const link = hrefs(visible.html).find((h) => h.includes('/l/'))!
    expect(new URL(link).searchParams.get('next')).toBe(`/ideas/${idea.id}`)
    expect(visible.text).toContain(link)
    // Priya can't see it, so nothing about it shows.
    const hidden = await render('bounce_back', { reason: 'empty', ideaId: idea.id }, as(f.people.priya), NOW)
    expect(hidden.html + hidden.text + JSON.stringify(hidden.headers)).not.toContain(idea.id)
    expect(hidden.html + hidden.text).not.toContain('Wool scarf')
  })

  it('has a variant with no sign-in link and no idea for a reply from the wrong sender', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const m = await render('bounce_back', { reason: 'sender_mismatch', ideaId: idea.id }, as(f.people.sam), NOW)
    const all = m.html + m.text
    expect(m.text).toContain("We couldn't confirm a reply came from you")
    expect(all).not.toContain('/l/')
    expect(all).not.toContain(idea.id)
    expect(all).not.toContain('Wool scarf')
    expect(hrefs(m.html).filter((h) => h.startsWith('http'))).toEqual([env.APP_URL])
    expect(m.text).toContain(env.APP_URL)
    expect(header(m, 'Auto-Submitted')).toBe('auto-generated')
  })

  it('explains every reason', async () => {
    const f: Any = await christmasFixture()
    const reasons = ['revoked', 'idea_deleted', 'sender_mismatch', 'no_access', 'empty', 'files_skipped', 'digest_reply', 'too_long', 'closed', 'rate_limited']
    const subjects = new Set<string>()
    const texts = new Set<string>()
    for (const reason of reasons) {
      const m = await render('bounce_back', { reason }, as(f.people.sam), NOW)
      expect(m.text.length, reason).toBeGreaterThan(80)
      expect(m.html).toContain(env.APP_URL)
      subjects.add(m.subject)
      texts.add(m.text)
    }
    expect(texts.size).toBe(reasons.length)
    await expect(render('bounce_back', { reason: 'nonsense' }, as(f.people.sam), NOW)).rejects.toThrow()
  })

  it('names the files it left out, escaped, and counts the photos past the limit', async () => {
    const f: Any = await christmasFixture()
    const m = await render(
      'bounce_back',
      { reason: 'files_skipped', ideaId: f.ideas.scarfForPriya.id, skipped: ['Plan <b>one</b>.pdf', 'notes.docx'], extraPhotos: 3 },
      as(f.people.sam),
      NOW,
    )
    expect(m.text).toContain('Plan <b>one</b>.pdf')
    expect(m.text).toContain('notes.docx')
    expect(m.html).toContain('Plan &lt;b&gt;one&lt;/b&gt;.pdf')
    expect(m.html).not.toContain('<b>one</b>')
    expect(m.text).toMatch(/3 more photos/)
    // Nothing typed can reach a header.
    expect(JSON.stringify(m.headers)).not.toContain('docx')
  })

  it('sends every kind of mail as auto-generated, so no auto-responder answers it', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    // Something for Sam's digest to say.
    await sql`
      insert into activity_log (event_id, idea_id, actor_id, kind, details, created_at)
      values (${f.eventId}, ${idea.id}, ${f.people.alex.id}, 'idea_added', '{}', '2026-11-03T12:00:00Z')`
    const cases: [string, object][] = [
      ['sign_in', { next: '/' }],
      ['digest', { eventId: f.eventId, since: '2026-11-01T00:00:00Z', until: NOW.toISOString() }],
      ['reminder', { occurrenceId: f.occurrenceId }],
      ['bounce_back', { reason: 'empty' }],
      ['comment', { ideaId: idea.id, commentId: (await sql`select id from comments where idea_id = ${idea.id} limit 1`)[0].id }],
    ]
    for (const [kind, payload] of cases) {
      const m = await render(kind as never, payload, as(f.people.sam), NOW)
      expect(header(m, 'Auto-Submitted'), kind).toBe('auto-generated')
    }
  })
})

describe('layout', () => {
  it('is inline-styled tables at most 600px wide, with alt text and no external assets, and a readable text version', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const mails = [
      await render('comment', { ideaId: idea.id, commentId: idea.commentIds[0] }, as(f.people.sam), NOW),
      await render('sign_in', { next: '/' }, as(f.people.sam), NOW),
      await render('deleted_gift', { title: 'Scarf', recipientId: f.people.priya.id, eventId: f.eventId, own: false }, as(f.people.sam), NOW),
    ]
    for (const m of mails) {
      expect(m.html.startsWith('<!doctype html>')).toBe(true)
      expect(m.html).toContain('max-width:600px')
      expect(m.html).toMatch(/<table[^>]*role="presentation"/)
      expect(m.html).not.toMatch(/<link|<script|<style|@import|url\(/i)
      expect([...m.html.matchAll(/<img [^>]*>/g)].every((i) => /alt="[^"]+"/.test(i[0]))).toBe(true)
      expect(m.html).toContain('sans-serif')
      expect(m.text).not.toMatch(/<[a-z/][^>]*>/i)
      expect(m.text.length).toBeGreaterThan(100)
    }
  })

  it('keeps sign-in mail free of the person’s name', async () => {
    const f: Any = await christmasFixture()
    await sql`update people set name = 'Zed Stranger' where id = ${f.people.sam.id}`
    for (const kind of ['sign_in', 'sensitive_link'] as const) {
      const m = await render(kind, { next: '/' }, as({ ...f.people.sam, name: 'Zed Stranger' }), NOW)
      expect(m.html + m.text + m.subject + m.from).not.toContain('Zed')
    }
    const link = await render('sign_in', { next: '/events/x' }, as(f.people.sam), NOW)
    expect(/\/l\/([\w-]+)/.exec(link.text)).not.toBeNull()
  })
})

describe('outbox: preferences and withheld mail', () => {
  const skipped = ['comment', 'change_of_mind', 'deleted_gift', 'digest', 'reminder'] as const

  it('drops notifications at send time for all-email-off and for bouncing addresses, but sends transactional mail', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const sam = f.people.sam
    const payloads: Record<string, object> = {
      comment: { ideaId: idea.id, commentId: idea.commentIds[0] },
      change_of_mind: { ideaId: f.ideas.bootsForPriya.id, activityId: randomUUID(), restored: false },
      deleted_gift: { title: 'Scarf', recipientId: f.people.priya.id, eventId: f.eventId, own: false },
      digest: {},
      reminder: {},
    }
    for (const [label, off] of [
      ['all email off', sql`update people set all_email_off = true where id = ${sam.id}`],
      ['bounced', sql`update people set email_status = 'bounced' where id = ${sam.id}`],
      ['complained', sql`update people set email_status = 'complained' where id = ${sam.id}`],
    ] as const) {
      await sql`update people set all_email_off = false, email_status = 'ok' where id = ${sam.id}`
      // Queued while everything is on: the setting that counts is the one at send time.
      const ids = await Promise.all(skipped.map((k) => queue(sam.id, k, payloads[k])))
      const transactional = await Promise.all([
        queue(sam.id, 'sign_in', { purpose: 'sign_in', next: '/' }),
        queue(sam.id, 'invitation', { eventId: f.eventId, personId: sam.id, inviterId: f.people.alex.id }),
        queue(sam.id, 'bounce_back', { reason: 'empty' }),
      ])
      await off
      const sent = capture()
      const result = await flushOutbox(50, NOW, { ids: [...ids, ...transactional] })
      expect(result, label).toMatchObject({ sent: 3, dropped: 5, failed: 0 })
      expect(sent.map((m) => m.to), label).toEqual([sam.email, sam.email, sam.email])
      for (const id of ids) expect((await rowOf(id)).dropped_at, label).not.toBeNull()
      for (const id of transactional) expect((await rowOf(id)).sent_at, label).not.toBeNull()
    }
  })

  it('sends a notification queued while email was off, if it is back on by the time it goes', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    await sql`update people set all_email_off = true where id = ${f.people.sam.id}`
    const sent = capture()
    const id = await queue(f.people.sam.id, 'comment', { ideaId: idea.id, commentId: idea.commentIds[0] })
    await sql`update people set all_email_off = false where id = ${f.people.sam.id}`
    expect(await flushOutbox(5, NOW, { ids: [id] })).toMatchObject({ sent: 1, dropped: 0 })
    expect(sent).toHaveLength(1)
    expect((await rowOf(id)).sent_at).not.toBeNull()
  })

  it('logs a malformed payload as a warning, and a legitimate refusal quietly', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const bad = await queue(f.people.sam.id, 'invitation', { eventId: 'nope', personId: f.people.sam.id, inviterId: f.people.alex.id })
      capture()
      expect(await flushOutbox(5, NOW, { ids: [bad] })).toMatchObject({ dropped: 1 })
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0].join(' '))).toContain(bad)
      warn.mockClear()
      // A comment deleted since it was queued is an ordinary refusal.
      await sql`update comments set deleted_at = now() where id = ${idea.commentIds[1]}`
      const gone = await queue(f.people.ruth.id, 'comment', { ideaId: idea.id, commentId: idea.commentIds[1] })
      expect(await flushOutbox(5, NOW, { ids: [gone] })).toMatchObject({ dropped: 1 })
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('does not make a reply token for a mail it refuses', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    await expect(
      render('change_of_mind', { ideaId: idea.id, activityId: randomUUID(), restored: false }, as(f.people.priya), NOW),
    ).rejects.toBeInstanceOf(Withheld)
    await sql`update events set deleted_at = now() where id = ${f.eventId}`
    await expect(
      render('change_of_mind', { ideaId: idea.id, activityId: randomUUID(), restored: false }, as(f.people.sam), NOW),
    ).rejects.toBeInstanceOf(Withheld)
    expect(await sql`select 1 from reply_tokens where idea_id = ${idea.id}`).toHaveLength(0)
  })

  describe('when the provider already has the key', () => {
    it('treats invalid_idempotent_request as sent, because an earlier try went out', async () => {
      const f: Any = await christmasFixture()
      const idea = f.ideas.scarfForPriya
      const id = await queue(f.people.sam.id, 'comment', { ideaId: idea.id, commentId: idea.commentIds[0] })
      const keys: (string | undefined)[] = []
      let calls = 0
      setMailerForTest(async (m) => {
        keys.push(m.idempotencyKey)
        calls++
        if (calls === 1) throw new Error('timed out after the provider took it')
        throw new MailError('Idempotency key reused with a different payload', 'invalid_idempotent_request')
      })
      const err = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        expect(await flushOutbox(5, NOW, { ids: [id] })).toMatchObject({ sent: 0, failed: 1 })
        expect((await rowOf(id)).sent_at).toBeNull()
        expect(await flushOutbox(5, new Date(NOW.getTime() + 3_600_000), { ids: [id] })).toMatchObject({ sent: 1, failed: 0 })
      } finally {
        err.mockRestore()
      }
      const row = await rowOf(id)
      expect(row.sent_at).not.toBeNull()
      expect(row.attempts).toBe(2)
      expect(new Set(keys).size).toBe(1)
      // And it is not tried again.
      expect(await flushOutbox(5, NOW, { ids: [id] })).toMatchObject({ sent: 0, failed: 0 })
      expect(calls).toBe(2)
    })

    it('treats concurrent_idempotent_requests as try later, keeping the lease and not marking it sent', async () => {
      const f: Any = await christmasFixture()
      const idea = f.ideas.scarfForPriya
      const id = await queue(f.people.sam.id, 'comment', { ideaId: idea.id, commentId: idea.commentIds[0] })
      setMailerForTest(async () => {
        throw new MailError('Another request with this key is in progress', 'concurrent_idempotent_requests')
      })
      const err = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        expect(await flushOutbox(5, NOW, { ids: [id] })).toMatchObject({ sent: 0, failed: 1 })
      } finally {
        err.mockRestore()
      }
      const [row] = await sql`select sent_at, dropped_at, claimed_at from email_outbox where id = ${id}`
      expect(row).toMatchObject({ sent_at: null, dropped_at: null })
      expect(row.claimed_at).not.toBeNull()
    })
  })

  it('drops mail whose content the person may no longer see, without retrying', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const sent = capture()
    // Priya can't see her scarf idea; a render that is somehow reached must refuse and be dropped.
    await expect(
      render('comment', { ideaId: idea.id, commentId: idea.commentIds[0] }, as(f.people.priya), NOW),
    ).rejects.toBeInstanceOf(Withheld)
    // A comment that was deleted since it was queued.
    await sql`update comments set deleted_at = now() where id = ${idea.commentIds[1]}`
    const id = await queue(f.people.ruth.id, 'comment', { ideaId: idea.id, commentId: idea.commentIds[1] })
    const result = await flushOutbox(5, NOW, { ids: [id] })
    expect(result).toMatchObject({ sent: 0, dropped: 1, failed: 0 })
    expect(sent).toHaveLength(0)
    expect((await rowOf(id)).dropped_at).not.toBeNull()
  })

  it('does not depend on the order templates are imported: the real comment template is registered', async () => {
    const f: Any = await christmasFixture()
    const mail = await render('comment', { ideaId: f.ideas.scarfForPriya.id, commentId: f.ideas.scarfForPriya.commentIds[0] }, as(f.people.sam), NOW)
    expect(mail.subject).not.toBe('Under Wraps')
  })
})

describe('ReplyToken', () => {
  it('is long, random, per person and idea, reused while live, and has a digest kind', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const a = await ReplyToken.forPerson(f.people.sam.id, idea.id)
    expect(a).toMatch(/^[0-9a-f]{40}$/)
    expect(await ReplyToken.forPerson(f.people.sam.id, idea.id)).toBe(a)
    expect(await ReplyToken.forPerson(f.people.ruth.id, idea.id)).not.toBe(a)
    expect(await ReplyToken.forPerson(f.people.sam.id, f.ideas.puzzleForRuth.id)).not.toBe(a)
    await sql`update reply_tokens set revoked_at = now() where token = ${a}`
    const b = await ReplyToken.forPerson(f.people.sam.id, idea.id)
    expect(b).not.toBe(a)
    const d = await ReplyToken.forDigest(f.people.sam.id)
    expect(d).toMatch(/^[0-9a-f]{40}$/)
    expect(await ReplyToken.forDigest(f.people.sam.id)).toBe(d)
    const [row] = await sql`select kind, idea_id, person_id from reply_tokens where token = ${d}`
    expect(row).toMatchObject({ kind: 'digest', idea_id: null, person_id: f.people.sam.id })
  })

  it('works inside a transaction, which rolls the token back with it', async () => {
    const f: Any = await christmasFixture()
    const idea = f.ideas.scarfForPriya
    const marker = new Error('rollback')
    let inside = ''
    await sql
      .begin(async (tx) => {
        inside = await ReplyToken.forPerson(f.people.sam.id, idea.id, tx)
        throw marker
      })
      .catch((e) => {
        if (e !== marker) throw e
      })
    expect(await sql`select 1 from reply_tokens where token = ${inside}`).toHaveLength(0)
  })
})
