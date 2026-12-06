import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { addDays, today } from '../../shared/calendar/dates.js'
import { sql } from '../../server/db.js'
import { readTestMail } from '../../server/email/mailer.js'
import { expectAccessible, expectNoHorizontalScroll, resetRateLimits, seed, signInAs, waitForEmailTo } from './helpers.js'
import type { FixturePerson } from '../server/helpers/fixtures.js'

const PHONE = { width: 360, height: 740 }
const uniq = () => randomUUID().slice(0, 8)
const SHARED_WARNING = 'Use an address only this person reads. Anyone sharing it could see their gift discussions.'

test.beforeEach(async () => {
  await resetRateLimits()
})

async function newUser(name: string, photo = false): Promise<FixturePerson> {
  const email = `${name.toLowerCase()}-${uniq()}@example.test`
  const [row] = await sql`
    insert into people (name, email, photo_path, event_photo_prompted_at)
    values (${name}, ${email}, ${photo ? 'http://localhost:3100/paper/paper-stars.svg' : null}, ${photo ? sql`now()` : null})
    returning id`
  return { id: row.id, name, email }
}

// An event the person participates in, with one occurrence on the given date.
async function plainEvent(who: FixturePerson, title: string, date: string, kind = 'one_time') {
  const [event] = await sql`insert into events (creator_id, title, kind) values (${who.id}, ${title}, ${kind}) returning id`
  await sql`insert into occurrences (event_id, date) values (${event.id}, ${date})`
  await sql`insert into event_members (event_id, person_id, gets_gifts, participates) values (${event.id}, ${who.id}, false, true)`
  return event.id as string
}

const group = (page: Page, name: string) => page.getByRole('group', { name })

async function addPerson(page: Page, p: { name: string; email?: string; getsGifts?: boolean; participates?: boolean }) {
  const form = group(page, 'Add someone')
  await form.getByLabel('Name').fill(p.name)
  if (p.email !== undefined) await form.getByLabel('Email').fill(p.email)
  if (p.getsGifts !== undefined) await form.getByLabel('Gets gifts', { exact: true }).setChecked(p.getsGifts)
  if (p.participates !== undefined) await form.getByLabel('Participates', { exact: true }).setChecked(p.participates)
  await form.getByRole('button', { name: 'Add person' }).click()
}

test.describe('home', () => {
  test('a new user is invited to make a first event, and suggestions leave out events they have', async ({ page }) => {
    const me = await newUser('Nova')
    await signInAs(page, me)
    await page.setViewportSize(PHONE)
    await expect(page.getByRole('heading', { level: 1, name: 'Coming up' })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Start your first event' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Create your first event' })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Upcoming events' })).toHaveCount(0)
    await expectNoHorizontalScroll(page)

    const planning = page.getByRole('region', { name: 'Worth planning for' })
    await expect(planning.getByRole('link', { name: /^Add Christmas/ })).toBeVisible()
    await expect(planning.getByRole('link', { name: 'Add a birthday' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'See past events' })).toBeVisible()
    await expectAccessible(page)

    // Choosing the suggestion starts the form on Christmas, with its date and rule filled in.
    await planning.getByRole('link', { name: /^Add Christmas/ }).click()
    await expect(page.getByLabel('Occasion')).toHaveValue('christmas')
    await expect(page.getByText('Repeats every year')).toBeVisible()
    await page.getByRole('button', { name: 'Create event' }).click()
    await page.getByRole('region', { name: 'Add a photo' }).getByRole('button', { name: 'Skip' }).click()
    await page.waitForURL(/\/events\/[0-9a-f-]{36}$/)

    await page.goto('/')
    await expect(page.getByRole('region', { name: 'Start your first event' })).toHaveCount(0)
    await expect(page.getByRole('region', { name: 'Upcoming events' }).getByRole('link', { name: /Christmas/ })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Worth planning for' }).getByRole('link', { name: /^Add Christmas/ })).toHaveCount(0)
    await expect(page.getByRole('region', { name: 'Worth planning for' }).getByRole('link', { name: 'Add a birthday' })).toBeVisible()
  })

  test('shows upcoming events in date order, with days to go in New York time', async ({ page }) => {
    const me = await newUser('Dara', true)
    const day = today(new Date())
    await plainEvent(me, 'Far away', addDays(day, 9))
    await plainEvent(me, 'Tomorrow thing', addDays(day, 1))
    await plainEvent(me, 'Today thing', day)
    await plainEvent(me, 'Past thing', addDays(day, -3))
    await signInAs(page, me)
    const present = (name: string) => page.getByRole('region', { name: 'Upcoming events' }).getByRole('link', { name: new RegExp(name) })
    await expect(present('Today thing').getByText('Today', { exact: true })).toBeVisible()
    await expect(present('Tomorrow thing').getByText('Tomorrow', { exact: true })).toBeVisible()
    await expect(present('Far away').getByText('9 days to go', { exact: true })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Upcoming events' }).getByRole('link')).toHaveText([/Today thing/, /Tomorrow thing/, /Far away/])
    await expect(present('Past thing')).toHaveCount(0)
    // The title, date and days are readable on their tags, and on the pine ground.
    await expectAccessible(page)
    await page.getByRole('button', { name: /Signed in as/ }).click()
    await expect(page.getByRole('link', { name: 'Settings' })).toBeVisible()
    await expectAccessible(page)
    // Each present is a link to its event.
    await expect(present('Far away')).toHaveAttribute('href', /^\/events\/[0-9a-f-]{36}$/)
  })

  test('past events lists past occurrences, most recent first', async ({ page }) => {
    const { people, eventId } = await seed('christmas')
    await sql`insert into occurrences (event_id, date) values (${eventId}, '2023-12-25'), (${eventId}, '2024-12-25')`
    await signInAs(page, people.ruth)
    await page.setViewportSize(PHONE)
    await page.getByRole('link', { name: 'See past events' }).click()
    await expect(page).toHaveURL(/\/past$/)
    await expect(page.getByRole('heading', { level: 1, name: 'Past events' })).toBeVisible()
    const items = page.getByRole('list', { name: 'Past occurrences' }).getByRole('listitem')
    await expect(items).toHaveCount(2)
    await expect(items.nth(0)).toContainText('Christmas')
    await expect(items.nth(0)).toContainText('December 25, 2024')
    await expect(items.nth(1)).toContainText('December 25, 2023')
    await expectNoHorizontalScroll(page)
    await expectAccessible(page)
  })
})

test.describe('create event', () => {
  test('Christmas fills in the date and rule; an emailed participant is invited and a gifts-only person is not', async ({ page }) => {
    const me = await newUser('Cass', true)
    const benEmail = `ben-${uniq()}@example.test`
    await signInAs(page, me)
    await page.goto('/events/new')
    await page.setViewportSize(PHONE)
    await expectNoHorizontalScroll(page)
    await page.getByLabel('Occasion').selectOption('christmas')
    await expect(page.getByText('December 25', { exact: false }).first()).toBeVisible()
    await expect(page.getByText('Repeats every year')).toBeVisible()
    await expect(page.getByLabel('Date')).toHaveCount(0)

    // The creator is first on the list, with their own toggles, and takes part.
    const rows = page.getByRole('list', { name: 'People on this event' }).getByRole('listitem')
    await expect(rows.first()).toContainText('Cass')
    await expect(rows.first().getByLabel('Cass participates')).toBeChecked()
    await expect(rows.first().getByLabel('Cass gets gifts')).not.toBeChecked()

    await addPerson(page, { name: 'Ben', email: benEmail, getsGifts: true, participates: true })
    await addPerson(page, { name: 'Zoe', getsGifts: true, participates: false })
    await expect(rows).toHaveCount(3)
    await expect(rows.nth(1)).toContainText('Ben')
    await expect(rows.nth(2)).toContainText("Zoe only gets gifts, so they won't receive anything.")
    await expectNoHorizontalScroll(page)
    await expectAccessible(page)

    await page.getByRole('button', { name: 'Create event' }).click()
    await page.waitForURL(/\/events\/[0-9a-f-]{36}$/)
    const eventId = page.url().split('/').pop()!

    await page.goto('/')
    await expect(page.getByRole('region', { name: 'Upcoming events' }).getByRole('link', { name: /Christmas/ })).toBeVisible()

    // One invitation, to the emailed participant; none to the creator.
    await waitForEmailTo(benEmail)
    const queued = await sql`select p.email from email_outbox o join people p on p.id = o.person_id
      where o.kind = 'invitation' and o.dedupe_key like ${`invitation:${eventId}:%`}`
    expect(queued.map((r) => r.email)).toEqual([benEmail])
    const mail = await readTestMail()
    expect(mail.filter((m) => m.to.toLowerCase() === me.email!.toLowerCase())).toHaveLength(0)
    expect(mail.filter((m) => m.to.toLowerCase() === benEmail)).toHaveLength(1)
  })

  test('a birthday or one-time event asks for a date; one-time has no repeat', async ({ page }) => {
    const me = await newUser('Dev', true)
    await signInAs(page, me)
    await page.goto('/events/new')
    await page.getByLabel('Occasion').selectOption('birthday')
    await expect(page.getByLabel('Date')).toHaveAttribute('type', 'date')
    await expect(page.getByText('Repeats every year')).toBeVisible()
    await page.getByLabel('Occasion').selectOption('one_time')
    await expect(page.getByLabel('Date')).toBeVisible()
    await expect(page.getByText('Repeats every year')).toHaveCount(0)
    await page.getByLabel('Event name').fill('Housewarming')
    await page.getByLabel('Date').fill(addDays(today(new Date()), 20))
    await page.getByRole('button', { name: 'Create event' }).click()
    await page.waitForURL(/\/events\/[0-9a-f-]{36}$/)
    await page.goto('/')
    await expect(page.getByRole('region', { name: 'Upcoming events' }).getByRole('link', { name: /Housewarming/ })).toBeVisible()
  })

  test('warns about a shared address and a repeated name, without blocking', async ({ page }) => {
    const me = await newUser('Eli', true)
    await signInAs(page, me)
    await page.goto('/events/new')
    await page.getByLabel('Occasion').selectOption('christmas')
    const form = group(page, 'Add someone')
    // The shared-address warning sits with the email field.
    const email = form.getByLabel('Email')
    await expect(email).toHaveAccessibleDescription(SHARED_WARNING)
    await expect(form.getByText(SHARED_WARNING)).toBeVisible()

    await addPerson(page, { name: 'Priya', email: `priya-${uniq()}@example.test`, participates: true })
    await form.getByLabel('Name').fill('Priya')
    const dup = form.getByText("There's already a Priya here. Is this the same person?")
    await expect(dup).toBeVisible()
    await expect(form.getByLabel('Name')).toHaveAccessibleDescription(/already a Priya/)
    // It's a question, not an error.
    await expect(form.getByRole('alert')).toHaveCount(0)
    await form.getByLabel('Email').fill(`priya2-${uniq()}@example.test`)
    await form.getByRole('button', { name: 'Add person' }).click()
    await expect(page.getByRole('list', { name: 'People on this event' }).getByRole('listitem')).toHaveCount(3)
  })

  test('a participant needs an email, and the message is tied to the field', async ({ page }) => {
    const me = await newUser('Fay', true)
    await signInAs(page, me)
    await page.goto('/events/new')
    await page.getByLabel('Occasion').selectOption('christmas')
    await addPerson(page, { name: 'Gus', participates: true })
    const email = group(page, 'Add someone').getByLabel('Email')
    await expect(email).toHaveAttribute('aria-invalid', 'true')
    await expect(email).toHaveAccessibleDescription(/email/i)
    await expect(page.getByRole('list', { name: 'People on this event' }).getByRole('listitem')).toHaveCount(1)
  })

  test('pasting a name and address as mail apps copy them fills both fields', async ({ page }) => {
    const me = await newUser('Hal', true)
    await signInAs(page, me)
    await page.goto('/events/new')
    await page.getByLabel('Occasion').selectOption('christmas')
    const form = group(page, 'Add someone')
    const name = form.getByLabel('Name')
    const email = form.getByLabel('Email')
    const paste = (field: typeof name, text: string) =>
      field.evaluate((el, text) => {
        const data = new DataTransfer()
        data.setData('text/plain', text)
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
      }, text)

    const ivy = `ivy-${uniq()}@example.test`
    await name.focus()
    await paste(name, `"Ivy Moss" <${ivy}>`)
    await expect(name).toHaveValue('Ivy Moss')
    await expect(email).toHaveValue(ivy)

    // Into Email, the name fills in only when none has been typed.
    await name.fill('Jo')
    const jo = `jo-${uniq()}@example.test`
    await paste(email, `Joanna Lake <${jo}>`)
    await expect(name).toHaveValue('Jo')
    await expect(email).toHaveValue(jo)

    // Anything else pastes as usual.
    await name.fill('')
    await paste(name, 'Kit Reyes')
    await expect(email).toHaveValue(jo)
  })

  test('toggles are labelled checkboxes with 44px targets', async ({ page }) => {
    const me = await newUser('Gail', true)
    await signInAs(page, me)
    await page.goto('/events/new')
    await page.setViewportSize(PHONE)
    for (const name of ['Gail gets gifts', 'Gail participates']) {
      const box = await page.getByLabel(name).locator('xpath=ancestor-or-self::label | following-sibling::*[1] | ..').first().boundingBox()
      expect(box!.height).toBeGreaterThanOrEqual(44)
    }
    await expect(page.getByLabel('Gail gets gifts')).toHaveAttribute('type', 'checkbox')
  })

  test('autocompletes people from earlier events and uses a recipient photo as a birthday image', async ({ page }) => {
    const { people } = await seed('birthday')
    await sql`update people set photo_path = 'http://localhost:3100/paper/paper-stars.svg' where id = ${people.theo.id}`
    await sql`update people set photo_path = 'http://localhost:3100/paper/paper-arcs.svg', event_photo_prompted_at = now() where id = ${people.alex.id}`
    await signInAs(page, people.alex)
    await page.goto('/events/new')
    await page.getByLabel('Occasion').selectOption('birthday')
    await page.getByLabel('Event name').fill('Theo turns sixteen')
    await page.getByLabel('Date').fill(addDays(today(new Date()), 30))
    const form = group(page, 'Add someone')
    await form.getByLabel('Name').fill('The')
    await page.getByRole('listbox', { name: 'People you know' }).getByRole('option', { name: 'Theo' }).click()
    await expect(form.getByLabel('Email')).toHaveCount(0)
    await form.getByLabel('Gets gifts', { exact: true }).check()
    await form.getByLabel('Participates', { exact: true }).uncheck()
    await form.getByRole('button', { name: 'Add person' }).click()
    await page.getByRole('button', { name: 'Create event' }).click()
    await page.waitForURL(/\/events\/[0-9a-f-]{36}$/)
    const id = page.url().split('/').pop()!

    await page.goto('/')
    const present = page.getByRole('region', { name: 'Upcoming events' }).locator(`a[href="/events/${id}"]`)
    await expect(present.locator('img')).toHaveAttribute('src', 'http://localhost:3100/paper/paper-stars.svg')
  })

  test('a contact with no email can only take part once an email is typed', async ({ page }) => {
    const { people } = await seed('christmas')
    await signInAs(page, people.alex)
    await page.goto('/events/new')
    await page.getByLabel('Occasion').selectOption('christmas')
    const form = group(page, 'Add someone')
    await form.getByLabel('Name').fill('Zo')
    await page.getByRole('listbox', { name: 'People you know' }).getByRole('option', { name: 'Zoe' }).click()
    await expect(form.getByLabel('Participates', { exact: true })).not.toBeChecked()
    await form.getByLabel('Participates', { exact: true }).check()
    await expect(form.getByLabel('Email')).toBeVisible()
    await form.getByRole('button', { name: 'Add person' }).click()
    await expect(form.getByLabel('Email')).toHaveAttribute('aria-invalid', 'true')
  })

  test('an address typed for a contact who has none is applied when the event is created', async ({ page }) => {
    const { people } = await seed('christmas')
    const email = `zoe-${uniq()}@example.test`
    await sql`update people set event_photo_prompted_at = now() where id = ${people.alex.id}`
    await signInAs(page, people.alex)
    await page.goto('/events/new')
    await page.getByLabel('Occasion').selectOption('one_time')
    await page.getByLabel('Event name').fill(`Zoe ${uniq()}`)
    await page.getByLabel('Date').fill(addDays(today(new Date()), 12))
    const form = group(page, 'Add someone')
    await form.getByLabel('Name').fill('Zo')
    await page.getByRole('listbox', { name: 'People you know' }).getByRole('option', { name: 'Zoe' }).click()
    await form.getByLabel('Email').fill(email)
    await form.getByLabel('Participates', { exact: true }).check()
    await form.getByRole('button', { name: 'Add person' }).click()
    await page.getByRole('button', { name: 'Create event' }).click()
    await page.waitForURL(/\/events\/[0-9a-f-]{36}$/)
    await waitForEmailTo(email)
    const [row] = await sql`select email from people where id = ${people.zoe.id}`
    expect(row.email).toBe(email)
  })

  test('an address that is not valid is explained by the field', async ({ page }) => {
    const me = await newUser('Kit', true)
    await signInAs(page, me)
    await page.goto('/events/new')
    await page.getByLabel('Occasion').selectOption('christmas')
    await addPerson(page, { name: 'Lou', email: 'lou-at-example', participates: true })
    const email = group(page, 'Add someone').getByLabel('Email')
    await expect(email).toHaveAttribute('aria-invalid', 'true')
    await expect(email).toHaveAccessibleDescription(/valid email/i)
    await expectAccessible(page)
    await expect(page.getByRole('list', { name: 'People on this event' }).getByRole('listitem')).toHaveCount(1)
  })

  test('a half-filled Add someone row is added when the event is created', async ({ page }) => {
    const me = await newUser('Mo', true)
    const benEmail = `ben-${uniq()}@example.test`
    await signInAs(page, me)
    await page.goto('/events/new')
    await page.getByLabel('Occasion').selectOption('christmas')
    const form = group(page, 'Add someone')
    await form.getByLabel('Name').fill('Ben')
    await form.getByLabel('Email').fill(benEmail)
    await page.getByRole('button', { name: 'Create event' }).click()
    await page.waitForURL(/\/events\/[0-9a-f-]{36}$/)
    await waitForEmailTo(benEmail)
    const [{ count }] = await sql`select count(*)::int from event_members m join events e on e.id = m.event_id where e.creator_id = ${me.id}`
    expect(count).toBe(2)
  })

  test('a half-filled Add someone row that is not valid blocks creating, with a message by its field', async ({ page }) => {
    const me = await newUser('Nat', true)
    await signInAs(page, me)
    await page.goto('/events/new')
    await page.getByLabel('Occasion').selectOption('christmas')
    const form = group(page, 'Add someone')
    await form.getByLabel('Name').fill('Ben')
    await page.getByRole('button', { name: 'Create event' }).click()
    await expect(form.getByLabel('Email')).toHaveAttribute('aria-invalid', 'true')
    await expect(form.getByLabel('Email')).toHaveAccessibleDescription(/email/i)
    await expect(page).toHaveURL(/\/events\/new$/)
    await expect(page.getByRole('button', { name: 'Create event' })).toBeEnabled()
    expect(await sql`select 1 from events where creator_id = ${me.id}`).toHaveLength(0)
  })

  test('asks once for a photo after creating, with Skip', async ({ page }) => {
    const me = await newUser('Hal')
    await signInAs(page, me)
    await page.goto('/events/new')
    await page.getByLabel('Occasion').selectOption('valentines')
    await page.getByRole('button', { name: 'Create event' }).click()
    const offer = page.getByRole('region', { name: 'Add a photo' })
    await expect(offer).toBeVisible()
    await expect(page).toHaveURL(/\/events\/new$/)
    await offer.getByRole('button', { name: 'Skip' }).click()
    await page.waitForURL(/\/events\/[0-9a-f-]{36}$/)

    await page.goto('/events/new')
    await page.getByLabel('Occasion').selectOption('fathers_day')
    await page.getByRole('button', { name: 'Create event' }).click()
    await page.waitForURL(/\/events\/[0-9a-f-]{36}$/)
    const [row] = await sql`select event_photo_prompted_at from people where id = ${me.id}`
    expect(row.event_photo_prompted_at).not.toBeNull()
  })

  for (const [status, message] of [
    [429, 'You can invite up to 50 people a day. Try again tomorrow.'],
    [403, 'Confirm your email address before inviting people.'],
  ] as const) {
    // The response is mocked: this proves only that the client shows the server's message and keeps the
    // form. The server's own 429 and 403 behavior is tested in tests/server/events.test.ts.
    test(`a ${status} shows a plain message by the button and keeps the form`, async ({ page }) => {
      const me = await newUser(`Ivy${status}`, true)
      await signInAs(page, me)
      await page.goto('/events/new')
      await page.route('**/api/events', (route) =>
        route.request().method() === 'POST'
          ? route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ error: message }) })
          : route.continue(),
      )
      await page.getByLabel('Occasion').selectOption('christmas')
      await addPerson(page, { name: 'Jo', email: `jo-${uniq()}@example.test`, participates: true })
      await page.getByRole('button', { name: 'Create event' }).click()
      await expect(page.getByRole('alert').filter({ hasText: message })).toBeVisible()
      await expect(page).toHaveURL(/\/events\/new$/)
      await expect(page.getByLabel('Occasion')).toHaveValue('christmas')
      await expect(page.getByRole('list', { name: 'People on this event' }).getByRole('listitem')).toHaveCount(2)
    })
  }
})

test.describe('being made a recipient mid-session', () => {
  // Calls the API from the page's own session, as the app's fetch would.
  async function call(page: Page, method: string, path: string, body?: unknown): Promise<{ status: number; text: string }> {
    return page.evaluate(
      async ([m, p, b]) => {
        const key = Object.keys(localStorage).find((k) => k.endsWith('-auth-token'))!
        const token = JSON.parse(localStorage.getItem(key)!).access_token
        const res = await fetch(p!, {
          method: m!,
          headers: { authorization: `Bearer ${token}`, ...(b ? { 'content-type': 'application/json' } : {}) },
          body: b ?? undefined,
        })
        return { status: res.status, text: await res.text() }
      },
      [method, path, body === undefined ? null : JSON.stringify(body)],
    )
  }

  test('a fresh fetch holds no hidden data for them', async ({ browser }) => {
    const { people, eventId, occurrenceId } = await seed('mothersDay')
    const samContext = await browser.newContext({ baseURL: 'http://localhost:3100' })
    const alexContext = await browser.newContext({ baseURL: 'http://localhost:3100' })
    const samPage = await samContext.newPage()
    const alexPage = await alexContext.newPage()
    await signInAs(samPage, people.sam)
    await signInAs(alexPage, people.alex)
    const view = `/api/occurrences/${occurrenceId}/view`

    // Sam takes part and gets no gifts, so he sees what the group plans for the moms.
    const before = await call(samPage, 'GET', view)
    expect(before.status).toBe(200)
    expect(before.text).toContain('Spa day')

    // Alex, in his own session, makes Sam a recipient and adds a secret idea for him.
    expect((await call(alexPage, 'PATCH', `/api/events/${eventId}/members/${people.sam.id}`, { getsGifts: true })).status).toBe(200)
    const made = await call(alexPage, 'POST', `/api/occurrences/${occurrenceId}/ideas`, { recipientId: people.sam.id, title: 'Secret telescope' })
    expect(made.status).toBe(201)
    await sql`insert into comments (idea_id, author_id, body) values (${JSON.parse(made.text).id}, ${people.alex.id}, 'He will love the telescope surprise')`

    // Sam's next fetch, with no reload, is a recipient's view: nothing about his own gifts.
    const after = await call(samPage, 'GET', view)
    expect(after.status).toBe(200)
    expect(after.text).toContain('Sam')
    expect(after.text).not.toContain('Secret telescope')
    expect(after.text).not.toContain('telescope surprise')
    await samContext.close()
    await alexContext.close()
  })
})
