import { randomUUID } from 'node:crypto'
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { backgroundSettled } from '../../server/background.js'
import { sql } from '../../server/db.js'
import { processInbound } from '../../server/email/inbound.js'
import { readTestMail, type SentMail } from '../../server/email/mailer.js'
import { runDigests } from '../../server/jobs/digests.js'
import { runOutbox } from '../../server/jobs/outbox.js'
import { addDays, today } from '../../shared/calendar/dates.js'
import {
  emailLinkFor,
  expectAccessible,
  expectNoHorizontalScroll,
  linkIn,
  resetRateLimits,
  waitForEmailTo,
} from './helpers.js'

const WEB = 'http://localhost:3100'
const PHONE = { width: 360, height: 740 }
const uniq = () => randomUUID().slice(0, 8)

test.beforeEach(async () => {
  await resetRateLimits()
})

const pathOf = (url: string) => new URL(url).pathname + new URL(url).search + new URL(url).hash
const mailsTo = async (address: string): Promise<SentMail[]> =>
  (await readTestMail()).filter((m) => m.to.toLowerCase() === address.toLowerCase())
const idOf = async (email: string): Promise<string> => (await sql`select id from people where email = ${email}`)[0].id

// Mail and signals go out after the server answers. Everything queued for these people has been sent
// once none of it is waiting in the outbox, so a check for "nothing arrived" is made after that.
async function mailDrained(...addresses: string[]): Promise<void> {
  await expect
    .poll(
      async () =>
        (
          await sql`select count(*)::int as n from email_outbox
            where sent_at is null and dropped_at is null
              and person_id in (select id from people where lower(email) = any(${addresses.map((a) => a.toLowerCase())}))`
        )[0].n,
      { message: 'mail still waiting in the outbox', timeout: 15_000 },
    )
    .toBe(0)
  await backgroundSettled()
}

async function waitForMailCount(address: string, count: number): Promise<SentMail[]> {
  const deadline = Date.now() + 15_000
  for (;;) {
    const sent = await mailsTo(address)
    if (sent.length >= count) return sent
    if (Date.now() > deadline) throw new Error(`Only ${sent.length} of ${count} mails for ${address}`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

// A phone-sized browser of its own, whose pages all record the change signals they are sent.
async function phone(browser: Browser): Promise<{ context: BrowserContext; page: Page; signals: string[] }> {
  const context = await browser.newContext({ baseURL: WEB, viewport: PHONE })
  const signals: string[] = []
  context.on('page', (p) => recordSignals(p, signals))
  return { context, page: await context.newPage(), signals }
}

const card = (page: Page, name: string) => page.getByRole('article', { name })
const addIdea = async (scope: ReturnType<typeof card> | Page, label: string, title: string) => {
  const box = scope.getByRole('textbox', { name: label })
  await box.fill(title)
  await box.press('Enter')
  await expect(scope.getByRole('link', { name: title, exact: true })).toBeVisible()
}

// What a person who is the recipient can see, in every form it reaches them: both of her open pages as
// the DOM has them (with React's generated ids made alike) and what her own session gets from the API.
type PriyaView = { event: string; idea: string; api: Record<string, string> }
const ID_LIKE = /(_r_[0-9a-z]+_|:r[0-9a-z]+:)/g

async function apiGet(page: Page, path: string): Promise<string> {
  return page.evaluate(async (path) => {
    const key = Object.keys(localStorage).find((k) => k.startsWith('sb-') && k.endsWith('-auth-token'))
    const token = JSON.parse(localStorage.getItem(key!)!).access_token as string
    const res = await fetch(path, { headers: { authorization: `Bearer ${token}` } })
    return `${res.status} ${await res.text()}`
  }, path)
}

async function snapshot(eventPage: Page, ideaPage: Page, ids: { eventId: string; occurrenceId: string; ideaId: string }): Promise<PriyaView> {
  const dom = async (p: Page) => (await p.locator('body').innerHTML()).replace(ID_LIKE, 'ID')
  const paths = [
    '/api/events',
    `/api/events/${ids.eventId}`,
    `/api/occurrences/${ids.occurrenceId}/view`,
    `/api/ideas/${ids.ideaId}`,
    `/api/ideas/${ids.ideaId}/comments`,
  ]
  const api: Record<string, string> = {}
  for (const p of paths) api[p] = await apiGet(eventPage, p)
  return { event: await dom(eventPage), idea: await dom(ideaPage), api }
}

// Realtime frames sent to a page that signal a change. Listening starts when the page is made, before it
// opens its socket.
function recordSignals(page: Page, into: string[]): void {
  page.on('websocket', (ws) => {
    if (!ws.url().includes('/realtime/')) return
    ws.on('framereceived', (f) => {
      const text = typeof f.payload === 'string' ? f.payload : f.payload.toString()
      if (text.includes('broadcast') && text.includes('changed')) into.push(text)
    })
  })
}

// A delivery the way Resend would report it, with its own authentication verdict.
async function receiveReply(from: string, to: string, text: string, now = new Date()): Promise<string> {
  const emailId = randomUUID()
  const outcome = await processInbound(
    {
      type: 'email.received',
      created_at: now.toISOString(),
      data: { email_id: emailId, from, to: [to], cc: [], bcc: [], message_id: `<${randomUUID()}@mail.example.test>`, subject: 'Re: gift idea', attachments: [] },
    },
    {
      now,
      fetchEmail: async () => ({ from, to: [to], cc: [], text, html: null, headers: {}, authentication: { dmarc: 'pass', dkim: 'pass', spf: 'pass' } }),
      fetchAttachments: async () => [],
    },
  )
  await backgroundSettled()
  return outcome
}

const replyAddressIn = (mail: SentMail): string => {
  const found = /reply\+[0-9a-f]{40}@[^\s>"]+/.exec(mail.replyTo ?? '')
  if (!found) throw new Error('No reply address on the mail')
  return found[0]
}

test('the Christmas journey, on a phone, from signup to the digest', async ({ browser }) => {
  test.setTimeout(100_000)

  // --- Sam has no account. He signs up, opens the emailed link and makes the event.
  const sam = await phone(browser)
  const samEmail = `sam-${uniq()}@example.test`
  await sam.page.goto('/signup')
  await sam.page.getByLabel('Email').fill(samEmail)
  await sam.page.getByRole('button', { name: 'Create account' }).click()
  await expect(sam.page.getByRole('heading', { name: 'Check your email' })).toBeVisible()
  await sam.page.goto(pathOf(linkIn(await waitForEmailTo(samEmail))))
  await sam.page.getByLabel('Your name').fill('Sam')
  await sam.page.getByRole('button', { name: 'Continue' }).click()
  await expect(sam.page.getByRole('heading', { level: 1, name: 'Coming up' })).toBeVisible()
  await expectNoHorizontalScroll(sam.page)

  const priyaEmail = `priya-${uniq()}@example.test`
  const ruthEmail = `ruth-${uniq()}@example.test`
  await sam.page.getByRole('link', { name: 'Create your first event' }).click()
  await sam.page.getByLabel('Occasion').selectOption('christmas')
  const form = sam.page.getByRole('group', { name: 'Add someone' })
  for (const [name, email] of [['Priya', priyaEmail], ['Ruth', ruthEmail]]) {
    await form.getByLabel('Name').fill(name)
    await form.getByLabel('Email').fill(email)
    await form.getByLabel('Gets gifts', { exact: true }).check()
    await form.getByLabel('Participates', { exact: true }).check()
    await form.getByRole('button', { name: 'Add person' }).click()
  }
  await sam.page.getByRole('button', { name: 'Create event' }).click()
  // Asked once more for a photo, now that he is making an event.
  await sam.page.getByRole('region', { name: 'Add a photo' }).getByRole('button', { name: 'Skip' }).click()
  await sam.page.waitForURL(/\/events\/[0-9a-f-]{36}$/)
  const eventId = sam.page.url().split('/').pop()!
  await expect(sam.page.getByRole('heading', { level: 1, name: 'Christmas' })).toBeVisible()
  const [{ id: occurrenceId }] = await sql`select id from occurrences where event_id = ${eventId}`

  // --- Priya has only the invitation. She never sets a password.
  const priya = await phone(browser)
  const priyaPage = priya.page
  const inviteToPriya = await waitForEmailTo(priyaEmail)
  expect(inviteToPriya.subject).toMatch(/Christmas/)
  await priyaPage.goto(pathOf(linkIn(inviteToPriya)))
  // Her first sign-in: the name Sam typed, to check, and a photo, before the event.
  await expect(priyaPage.getByLabel('Your name')).toHaveValue('Priya')
  await priyaPage.getByRole('button', { name: 'Continue' }).click()
  await expect(priyaPage.getByRole('heading', { level: 1, name: 'Christmas' })).toBeVisible()
  await expect(priyaPage.getByText('Everything else about your gifts is under wraps')).toBeVisible()
  await addIdea(priyaPage, 'Add an idea for yourself', 'Hiking boots')
  await addIdea(priyaPage, 'Add an idea for yourself', 'Wool hat')
  // She changes her mind about the hat.
  const hat = priyaPage.getByRole('listitem').filter({ has: priyaPage.getByRole('link', { name: 'Wool hat', exact: true }) })
  await hat.getByRole('button', { name: 'More actions for Wool hat' }).click()
  await priyaPage.locator('.idea-menu-list').getByRole('button', { name: 'I changed my mind' }).click()
  await expect(hat.getByText('You changed your mind')).toBeVisible()
  // And adds a note to the boots.
  await priyaPage.getByRole('link', { name: 'Hiking boots', exact: true }).click()
  await priyaPage.getByRole('textbox', { name: 'Add a note' }).fill('Size 8, dark green if they make it.')
  await priyaPage.getByRole('button', { name: 'Add note' }).click()
  await expect(priyaPage.getByRole('article').filter({ hasText: 'Size 8, dark green' })).toBeVisible()
  const ideaId = priyaPage.url().split('/').pop()!
  expect(await priyaPage.getByRole('textbox', { name: 'Add a comment' }).count()).toBe(0)
  await expectNoHorizontalScroll(priyaPage)

  // Ruth opens her invitation too. Signing in changes who may correct her name, so it comes first.
  const ruth = await phone(browser)
  await sql`update people set photo_prompted_at = now() where id = ${await idOf(ruthEmail)}`
  await ruth.page.goto(pathOf(linkIn(await waitForEmailTo(ruthEmail))))
  await expect(ruth.page.getByRole('heading', { level: 1, name: 'Christmas' })).toBeVisible()
  await expectAccessible(ruth.page)

  // Her two open pages from here on: the event, and her own idea.
  const eventPage = await priya.context.newPage()
  await eventPage.goto(`/events/${eventId}`)
  await expect(eventPage.getByRole('heading', { level: 1, name: 'Christmas' })).toBeVisible()
  const ideaPage = priyaPage
  await expect(card(eventPage, 'Ruth')).toBeVisible()
  const signals = priya.signals
  const priyaMailBefore = (await mailsTo(priyaEmail)).length
  const ids = { eventId, occurrenceId, ideaId }
  await mailDrained(samEmail, priyaEmail, ruthEmail)
  signals.length = 0
  const base = await snapshot(eventPage, ideaPage, ids)
  expect(base.api[`/api/ideas/${ideaId}`]).toMatch(/^200 /)
  const unchanged = async (what: string) => {
    await mailDrained(samEmail, priyaEmail, ruthEmail)
    const now = await snapshot(eventPage, ideaPage, ids)
    expect(now.event, `her event page, ${what}`).toBe(base.event)
    expect(now.idea, `her idea page, ${what}`).toBe(base.idea)
    expect(now.api, `her API answers, ${what}`).toEqual(base.api)
    expect(signals, `signals to her, ${what}`).toEqual([])
    expect((await mailsTo(priyaEmail)).length, `mail to her, ${what}`).toBe(priyaMailBefore)
  }

  // --- Sam opens the idea page he will use, then adds an idea for Priya, hidden from her.
  await addIdea(card(sam.page, 'Priya'), 'Add an idea for Priya', 'Silk scarf')
  // Your own suggestion goes unlabeled: only someone else's says who it is from.
  await expect(card(sam.page, 'Priya').getByRole('link', { name: 'Silk scarf', exact: true })).toBeVisible()
  await card(sam.page, 'Priya').getByRole('link', { name: 'Silk scarf', exact: true }).click()
  await expect(sam.page.getByText("Priya can't see this idea or anything on this page.")).toBeVisible()
  const scarfId = sam.page.url().split('/').pop()!
  await unchanged('after Sam adds an idea for her')

  // --- Ruth comments on it and marks it yes from Ruth.
  await ruth.page.goto(`/ideas/${scarfId}`)
  await ruth.page.getByRole('textbox', { name: 'Add a comment' }).fill('Lovely. She wears green a lot.')
  await ruth.page.getByRole('button', { name: 'Post comment' }).click()
  await expect(ruth.page.getByRole('article').filter({ hasText: 'She wears green a lot.' })).toBeVisible()
  // Sam's open page shows it without a reload, and he gets the email.
  await expect(sam.page.getByRole('article').filter({ hasText: 'She wears green a lot.' })).toBeVisible()
  const samMail = await waitForMailCount(samEmail, 2)
  expect(samMail.at(-1)!.text).toContain('She wears green a lot.')
  await unchanged('after Ruth comments')

  const decision = ruth.page.getByRole('region', { name: 'Decision' })
  await decision.getByRole('button', { name: 'Yes', exact: true }).click()
  await decision.getByRole('group', { name: "Who's giving it?" }).getByRole('button', { name: 'Ruth' }).click()
  const ruthGives = (page: typeof ruth.page) =>
    page.getByRole('region', { name: 'Decision' }).getByRole('group', { name: "Who's giving it?" }).getByRole('button', { name: 'Ruth' })
  await expect(ruthGives(ruth.page)).toHaveAttribute('aria-pressed', 'true')
  await expect(ruthGives(sam.page)).toHaveAttribute('aria-pressed', 'true')
  await unchanged('after Ruth decides')

  // --- Ruth gets mail when Sam replies, and answers it by email.
  await sam.page.getByRole('textbox', { name: 'Add a comment' }).fill('Can you check the size, Ruth?')
  await sam.page.getByRole('button', { name: 'Post comment' }).click()
  const toRuth = (await waitForMailCount(ruthEmail, 2)).at(-1)!
  expect(toRuth.text).toContain('Can you check the size, Ruth?')
  const quoted = toRuth.text.split('\n').map((l) => `> ${l}`).join('\n')
  const first = await receiveReply(
    ruthEmail,
    replyAddressIn(toRuth),
    `I will check the size on Friday.\n\nOn Thu, Nov 5, 2026 at 9:00 AM Sam via Under Wraps <notify@mail.localhost> wrote:\n${quoted}`,
  )
  expect(first).toBe('posted')
  // The comment appears on Sam's open page, live.
  await expect(sam.page.getByRole('article').filter({ hasText: 'I will check the size on Friday.' })).toBeVisible()
  await unchanged('after Ruth replies by email')

  // A reply that pastes the whole mail back, links and all, leaves no token in the thread.
  const second = await receiveReply(ruthEmail, replyAddressIn(toRuth), `Happy to chip in as well.\n\n${toRuth.text}`)
  expect(second).toBe('posted')
  await expect(sam.page.getByRole('article').filter({ hasText: 'Happy to chip in as well.' })).toBeVisible()
  const threadText = await sam.page.locator('main').innerText()
  const bodies = (await sql`select body from comments where idea_id = ${scarfId}`).map((r) => String(r.body)).join('\n')
  const thread = await apiGet(sam.page, `/api/ideas/${scarfId}/comments`)
  for (const text of [threadText, bodies, thread]) {
    expect(text).not.toMatch(/\/l\/[A-Za-z0-9_-]{8,}/)
    expect(text).not.toMatch(/reply\+/)
    expect(text).not.toMatch(/unsubscribe\?t=/)
    expect(text).not.toMatch(/[0-9a-f]{40}/)
  }
  await unchanged('after Ruth replies again')

  // --- The group talks about Priya's own idea, the main hidden channel: Ruth comments on the boots and
  // says yes to them. Priya has the idea open and sees none of it.
  await ruth.page.goto(`/ideas/${ideaId}`)
  await ruth.page.getByRole('textbox', { name: 'Add a comment' }).fill('Boots are a safe bet. Dark green, size 8.')
  await ruth.page.getByRole('button', { name: 'Post comment' }).click()
  await expect(ruth.page.getByRole('article').filter({ hasText: 'Boots are a safe bet.' })).toBeVisible()
  const bootsDecision = ruth.page.getByRole('region', { name: 'Decision' })
  await bootsDecision.getByRole('button', { name: 'Yes', exact: true }).click()
  await bootsDecision.getByRole('group', { name: "Who's giving it?" }).getByRole('button', { name: 'Ruth' }).click()
  await expect(ruthGives(ruth.page)).toHaveAttribute('aria-pressed', 'true')
  await unchanged("after Ruth comments on and decides Priya's own idea")
  const hers = await snapshot(eventPage, ideaPage, ids)
  expect(`${hers.event}\n${hers.idea}\n${JSON.stringify(hers.api)}`).not.toContain('Boots are a safe bet')

  // --- Something Priya may see does reach her: Ruth adds an idea for herself. This also shows the
  // recorder would have caught a signal.
  await ruth.page.goto(`/events/${eventId}`)
  await addIdea(ruth.page, 'Add an idea for yourself', 'Garden book')
  await expect(card(eventPage, 'Ruth').getByRole('link', { name: 'Garden book', exact: true })).toBeVisible()
  expect(signals.length).toBeGreaterThan(0)

  // --- The next digest, run on a fixed clock the morning after.
  const tomorrow = new Date(`${addDays(today(new Date()), 1)}T15:00:00Z`)
  // Only this test's event: other tests run alongside on the same database.
  await runDigests(tomorrow, { eventIds: [eventId] })
  await runOutbox(tomorrow)
  await backgroundSettled()
  const digestOf = async (address: string) => (await mailsTo(address)).filter((m) => m.subject === "What's new in Christmas")
  const [samDigest] = await digestOf(samEmail)
  expect(samDigest, 'Sam gets a digest').toBeDefined()
  const text = samDigest.text
  // New ideas, grouped by recipient, with who suggested them.
  expect(text).toContain('Hiking boots')
  expect(text).toContain('Wool hat')
  expect(text).toContain('Garden book')
  expect(text).toContain('Priya added this idea for themselves.')
  expect(text).toContain('Priya added a note')
  expect(text).toContain('Size 8, dark green if they make it.')
  // The decision with its giver, and the change of mind.
  expect(text).toContain('Ruth decided yes. Giving: Ruth.')
  expect(text).toContain('Priya changed their mind about Wool hat.')
  // What Sam wrote or already had by email isn't repeated.
  expect(text).not.toContain('She wears green a lot.')
  expect(text).not.toContain('Can you check the size, Ruth?')
  expect(text).not.toContain('I will check the size on Friday.')
  expect(samDigest.headers?.['List-Unsubscribe']).toBeTruthy()

  // Priya's digest has only what she may see: Ruth's new idea for herself.
  const priyaDigests = await digestOf(priyaEmail)
  expect(priyaDigests).toHaveLength(1)
  const priyaText = `${priyaDigests[0].subject}\n${priyaDigests[0].text}\n${priyaDigests[0].html}\n${JSON.stringify(priyaDigests[0].headers)}`
  expect(priyaText).toContain('Garden book')
  for (const hidden of ['Silk scarf', 'She wears green', 'check the size', 'chip in', 'Boots are a safe bet', 'decided yes', 'Giving:', 'Can you check']) {
    expect(priyaText).not.toContain(hidden)
  }

  // Its Reply link signs Sam in and opens the composer.
  const replyUrl = new RegExp(`Reply[^\\n]*\\n?\\s*(https?://\\S+/l/\\S+)`).exec(text)?.[1] ?? /https?:\/\/\S+\/l\/[^\s"<>]+/.exec(text)![0]
  const fresh = await phone(browser)
  await fresh.page.goto(pathOf(replyUrl))
  await expect(fresh.page.getByRole('heading', { level: 1 })).toBeVisible()
  await expect(fresh.page.getByRole('textbox', { name: /Add a (comment|note)/ })).toBeFocused()
  await expectNoHorizontalScroll(fresh.page)

  // --- Priya's mail the whole way through: her invitation and her digest, and nothing else.
  expect((await mailsTo(priyaEmail)).map((m) => m.id)).toEqual([inviteToPriya.id, priyaDigests[0].id])
  for (const c of [sam, priya, ruth, fresh]) await c.context.close()
})

test('a four-year-old who only gets gifts is never emailed and cannot get in, on a desktop', async ({ browser }) => {
  test.setTimeout(180_000)
  const context = await browser.newContext({ baseURL: WEB, viewport: { width: 1280, height: 900 } })
  const page = await context.newPage()
  const alexEmail = `alex-${uniq()}@example.test`
  const [alex] = await sql`insert into people (name, email, photo_prompted_at, event_photo_prompted_at) values ('Alex', ${alexEmail}, now(), now()) returning id`
  await page.goto(await emailLinkFor({ id: alex.id, name: 'Alex', email: alexEmail }, '/'))
  await expect(page.getByRole('heading', { level: 1, name: 'Coming up' })).toBeVisible()

  const zoeEmail = `zoe-${uniq()}@example.test`
  const benEmail = `ben-${uniq()}@example.test`
  await page.getByRole('link', { name: 'Add a birthday' }).click()
  await page.getByLabel('Event name').fill("Zoe's fourth birthday")
  await page.getByLabel('Date').fill(addDays(today(new Date()), 40))
  const form = page.getByRole('group', { name: 'Add someone' })
  await form.getByLabel('Name').fill('Zoe')
  await form.getByLabel('Email').fill(zoeEmail)
  await form.getByLabel('Gets gifts', { exact: true }).check()
  await form.getByLabel('Participates', { exact: true }).uncheck()
  await form.getByRole('button', { name: 'Add person' }).click()
  await expect(page.getByText("Zoe only gets gifts, so they won't receive anything.")).toBeVisible()
  await form.getByLabel('Name').fill('Ben')
  await form.getByLabel('Email').fill(benEmail)
  await form.getByLabel('Gets gifts', { exact: true }).uncheck()
  await form.getByLabel('Participates', { exact: true }).check()
  await form.getByRole('button', { name: 'Add person' }).click()
  await page.getByRole('button', { name: 'Create event' }).click()
  await page.waitForURL(/\/events\/[0-9a-f-]{36}$/)
  const eventId = page.url().split('/').pop()!
  await waitForEmailTo(benEmail)

  await addIdea(card(page, 'Zoe'), 'Add an idea for Zoe', 'Balance bike')
  await card(page, 'Zoe').getByRole('link', { name: 'Balance bike', exact: true }).click()
  await page.getByRole('textbox', { name: 'Add a comment' }).fill('The red one, with a bell.')
  await page.getByRole('button', { name: 'Post comment' }).click()
  await expect(page.getByRole('article').filter({ hasText: 'The red one' })).toBeVisible()
  await expectAccessible(page)

  const tomorrow = new Date(`${addDays(today(new Date()), 1)}T15:00:00Z`)
  // Only this test's event: other tests run alongside on the same database.
  await runDigests(tomorrow, { eventIds: [eventId] })
  await runOutbox(tomorrow)
  await backgroundSettled()
  await waitForEmailTo(benEmail, 2)
  expect(await mailsTo(zoeEmail)).toEqual([])

  // Even with a link made for her, she has no way into the event or the idea.
  const [{ id: ideaId }] = await sql`select i.id from ideas i join occurrences o on o.id = i.occurrence_id where o.event_id = ${eventId}`
  const zoe = await browser.newContext({ baseURL: WEB, viewport: { width: 1280, height: 900 } })
  const zoePage = await zoe.newPage()
  await zoePage.goto(await emailLinkFor({ id: await idOf(zoeEmail), name: 'Zoe', email: zoeEmail }, `/events/${eventId}`))
  await expect(zoePage.getByRole('heading', { name: "We can't find that page" })).toBeVisible()
  await zoePage.goto(`/ideas/${ideaId}`)
  await expect(zoePage.getByRole('heading', { name: "We can't find that page" })).toBeVisible()
  await zoePage.goto('/')
  await expect(zoePage.getByText("Zoe's fourth birthday")).toHaveCount(0)
  await expect(zoePage.getByText('Balance bike')).toHaveCount(0)
  expect(await mailsTo(zoeEmail)).toEqual([])
  await context.close()
  await zoe.close()
})
