import { expect, test, type Page } from '@playwright/test'
import { sql } from '../../server/db.js'
import { holdBack, linkIn, resetRateLimits, seed, signInAs, waitForEmailTo } from './helpers.js'
import type { FixturePerson } from '../server/helpers/fixtures.js'

// What a person typed or chose comes back when the page is lost before it was saved: a reload or close
// that nothing warned about (iOS Safari never warns), a save cut off on its way, or a session that ran
// out. These tests reload as iOS Safari does, with no warning at all.

// A 1x1 transparent PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
const png = (name: string) => ({ name, mimeType: 'image/png', buffer: PNG })
const RESTORED = 'Restored what you were writing.'

test.beforeEach(async ({ page }) => {
  await resetRateLimits()
  // As on iOS Safari: the page never asks before it goes.
  await page.addInitScript(() => {
    const add = window.addEventListener
    window.addEventListener = function (this: Window, type: string, ...rest: unknown[]) {
      if (type !== 'beforeunload') (add as (...args: unknown[]) => void).call(this, type, ...rest)
    } as typeof window.addEventListener
  })
})

async function quiet(...people: FixturePerson[]) {
  await sql`update people set photo_prompted_at = now(), event_photo_prompted_at = now() where id in ${sql(people.map((p) => p.id))}`
}

async function open(page: Page, who: FixturePerson, path: string) {
  await signInAs(page, who, path)
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
}

// Everything kept on the device, as stored.
const stored = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<string>((resolve, reject) => {
        const req = indexedDB.open('under-wraps-drafts')
        req.onerror = () => reject(req.error)
        req.onsuccess = () => {
          const all = req.result.transaction('drafts').objectStore('drafts').getAll()
          all.onsuccess = () => resolve(JSON.stringify(all.result))
        }
      }),
  )

// Reloads the way a page goes when nothing asks. A draft is stored within moments of being typed, so
// first the test waits for what it typed last to be stored, as a person's next tap would.
//
// Where a test holds a request back, it lifts its routes only after the reload. Lifted before, the held
// request is let go: it goes to the server and its answer reaches the page before the reload, which is
// not the lost save being tested.
async function reload(page: Page, ...typed: string[]) {
  for (const text of typed) await expect.poll(() => stored(page)).toContain(text)
  await page.reload()
  await expect(page.getByRole('main')).toBeVisible()
}

const box = (page: Page, name: string) => page.getByRole('textbox', { name })
const notice = (page: Page) => page.getByRole('status').filter({ hasText: RESTORED })

test.describe('a draft lost to a reload comes back', { tag: '@leave-page' }, () => {
  test('on the idea page: a comment with its photo, an edit, and a rename', async ({ page }) => {
    const f = await seed('christmas')
    await quiet(f.people.sam)
    await open(page, f.people.sam, `/ideas/${f.ideas.scarfForPriya.id}`)
    await expect(notice(page)).toHaveCount(0)

    await page.locator('input[type="file"]').setInputFiles(png('green.png'))
    await box(page, 'Add a comment').fill('Half of a thought')
    const mine = page.getByRole('article').filter({ has: page.getByText('Sam', { exact: true }) })
    await mine.getByRole('button', { name: 'Edit' }).click()
    await mine.getByRole('textbox', { name: 'Edit comment' }).fill('She likes green best')
    await page.getByRole('button', { name: 'More actions for Wool scarf' }).click()
    await page.locator('.idea-menu-list').getByRole('button', { name: 'Rename', exact: true }).click()
    await box(page, 'Idea title').fill('Wool scarf, green')

    await reload(page, 'Half of a thought', 'She likes green best', 'Wool scarf, green')
    await expect(notice(page)).toBeVisible()
    await expect(box(page, 'Add a comment')).toHaveValue('Half of a thought')
    await expect(page.getByRole('list', { name: 'Photos to post' }).getByRole('img', { name: 'green.png' })).toBeVisible()
    await expect(mine.getByRole('textbox', { name: 'Edit comment' })).toHaveValue('She likes green best')
    await expect(box(page, 'Idea title')).toHaveValue('Wool scarf, green')

    // Saved, cancelled or posted, each is gone for good.
    await box(page, 'Idea title').press('Enter')
    await expect(page.getByRole('heading', { level: 1, name: 'Wool scarf, green' })).toBeVisible()
    await mine.getByRole('button', { name: 'Cancel' }).click()
    await page.getByRole('button', { name: 'Post comment' }).click()
    await expect(page.getByRole('article').filter({ hasText: 'Half of a thought' }).getByRole('img', { name: 'Photo from Sam' })).toBeVisible()
    await reload(page)
    await expect(box(page, 'Add a comment')).toHaveValue('')
    await expect(mine.getByRole('textbox', { name: 'Edit comment' })).toHaveCount(0)
    await expect(box(page, 'Idea title')).toHaveCount(0)
    await expect(notice(page)).toHaveCount(0)
  })

  test('on the event page: the add box, a wish-list rename, a name correction and an invitation', async ({ page }) => {
    const f = await seed('christmas')
    await quiet(f.people.priya)
    await open(page, f.people.priya, `/events/${f.eventId}`)

    await box(page, 'Add an idea for Ruth').fill('Slippers')
    const wish = page.getByRole('region', { name: 'Your wish list' })
    await wish.getByRole('button', { name: 'More actions for Waterproof boots' }).click()
    await page.locator('.idea-menu-list').getByRole('button', { name: 'Rename', exact: true }).click()
    await wish.getByRole('textbox', { name: 'Idea title' }).fill('Red boots')
    const panel = page.getByRole('region', { name: 'People' })
    await panel.getByText(/^People \(/).click()
    await panel.getByRole('button', { name: 'More actions for Zoe' }).click()
    await panel.getByRole('button', { name: 'Edit name' }).click()
    await panel.getByLabel('Name for Zoe').fill('Zoe Brown')

    await reload(page, 'Slippers', 'Red boots', 'Zoe Brown')
    await expect(notice(page)).toBeVisible()
    await expect(box(page, 'Add an idea for Ruth')).toHaveValue('Slippers')
    await expect(wish.getByRole('textbox', { name: 'Idea title' })).toHaveValue('Red boots')
    await expect(panel.getByLabel('Name for Zoe')).toHaveValue('Zoe Brown')

    await panel.getByRole('button', { name: 'Cancel' }).click()
    await page.getByRole('button', { name: 'Invite someone' }).click()
    await page.getByRole('dialog', { name: 'Invite someone' }).getByLabel('Name').fill('Nora')
    await reload(page, 'Nora')
    await expect(page.getByRole('dialog', { name: 'Invite someone' }).getByLabel('Name')).toHaveValue('Nora')
    await expect(panel.getByLabel('Name for Zoe')).toHaveCount(0)
  })

  test('a half-made event', async ({ page }) => {
    const f = await seed('christmas')
    await quiet(f.people.sam)
    await open(page, f.people.sam, '/events/new')
    await page.getByLabel('Occasion').selectOption({ label: 'One-time event' })
    await page.getByLabel('Event name').fill('Office swap')
    await page.getByLabel('Date').fill('2099-06-01')
    await page.getByLabel('Name', { exact: true }).fill('Nora')
    await page.getByLabel('Email').fill('nora@example.test')
    await page.getByRole('button', { name: 'Add person' }).click()
    await page.getByLabel('Name', { exact: true }).fill('Otto')

    await reload(page, 'Office swap', 'Otto')
    await expect(notice(page)).toBeVisible()
    await expect(page.getByLabel('Occasion')).toHaveValue('one_time')
    await expect(page.getByLabel('Event name')).toHaveValue('Office swap')
    await expect(page.getByLabel('Date')).toHaveValue('2099-06-01')
    await expect(page.getByRole('list', { name: 'People on this event' }).getByText('Nora', { exact: true })).toBeVisible()
    await expect(page.getByLabel('Name', { exact: true })).toHaveValue('Otto')
  })

  test('in settings: a new name and a chosen photo', async ({ page }) => {
    const { people } = await seed('christmas')
    await signInAs(page, people.walt, '/settings')
    await box(page, 'Name').fill('Walter')
    await page.getByLabel('Choose a photo').setInputFiles(png('me.png'))

    await reload(page, 'Walter')
    await expect(notice(page)).toBeVisible()
    await expect(box(page, 'Name')).toHaveValue('Walter')
    await page.getByRole('button', { name: 'Save photo' }).click()
    await expect(page.getByText('Photo saved.')).toBeVisible()
  })

  test("on the welcome page: the name and photo, and a note that the password wasn't kept", async ({ page }) => {
    const email = `restore-${crypto.randomUUID().slice(0, 8)}@example.test`
    await page.goto('/signup')
    await page.getByLabel('Email').fill(email)
    await page.getByRole('button', { name: 'Create account' }).click()
    await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible()
    const link = new URL(linkIn(await waitForEmailTo(email)))
    await page.goto(link.pathname + link.search)
    await expect(page.getByRole('heading', { name: 'Welcome to Under Wraps' })).toBeVisible()
    await page.getByLabel('Your name').fill('Nell')
    await page.getByLabel('Add a photo').setInputFiles(png('me.png'))
    await page.getByLabel('Password (optional)').fill('a long enough one')

    await page.reload()
    await expect(page.getByRole('heading', { name: 'Welcome to Under Wraps' })).toBeVisible()
    await expect(notice(page)).toBeVisible()
    await expect(page.getByLabel('Your name')).toHaveValue('Nell')
    await expect(page.getByLabel('Choose a different photo')).toBeVisible()
    await expect(page.getByLabel('Password (optional)')).toHaveValue('')
    await expect(page.getByText("The password you typed wasn't kept. Type it again.")).toBeVisible()
    // Nothing of the password itself is kept on the device.
    const kept = await stored(page)
    expect(kept).toContain('Nell')
    expect(kept).not.toContain('a long enough one')
  })
})

test.describe('a save cut off on its way comes back as a draft', { tag: '@leave-page' }, () => {
  test('a comment whose photo was still uploading', async ({ page }) => {
    const f = await seed('christmas')
    await quiet(f.people.sam)
    await open(page, f.people.sam, `/ideas/${f.ideas.scarfForPriya.id}`)
    const upload = await holdBack(page, '**/object/upload/sign/**')
    await page.locator('input[type="file"]').setInputFiles(png('green.png'))
    await box(page, 'Add a comment').fill('The green one')
    await page.getByRole('button', { name: 'Post comment' }).click()
    await upload.arrived

    await reload(page)
    await page.unrouteAll({ behavior: 'ignoreErrors' })
    await expect(notice(page)).toBeVisible()
    await expect(box(page, 'Add a comment')).toHaveValue('The green one')
    await page.getByRole('button', { name: 'Post comment' }).click()
    await expect(page.getByRole('article').filter({ hasText: 'The green one' }).getByRole('img', { name: 'Photo from Sam' })).toBeVisible()
    await expect(box(page, 'Add a comment')).toHaveValue('')
  })

  test('an idea added and not yet answered', async ({ page }) => {
    const f = await seed('christmas')
    await quiet(f.people.sam)
    await open(page, f.people.sam, `/events/${f.eventId}`)
    const add = box(page, 'Add an idea for Ruth')
    // Never answered: the page goes first.
    await page.route('**/api/occurrences/*/ideas', () => {})
    await add.fill('Slippers')
    await add.press('Enter')
    await expect(add).toHaveValue('')

    await reload(page)
    await page.unrouteAll({ behavior: 'ignoreErrors' })
    await expect(box(page, 'Add an idea for Ruth')).toHaveValue('Slippers')
  })
})

// The request reaches the server and is answered there, but the answer never reaches the page: it
// is lost to a reload, the app being closed, or the network.
async function loseAnswer(page: Page, url: string): Promise<{ made: Promise<void> }> {
  let made!: () => void
  const done = new Promise<void>((resolve) => (made = resolve))
  await page.route(url, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    await route.fetch()
    made()
  })
  return { made: done }
}

test.describe('a draft whose save was made but never answered', { tag: '@leave-page' }, () => {
  test('a new event, sent again, gives back the first event with no second invitation', async ({ page }) => {
    const f = await seed('christmas')
    await quiet(f.people.sam)
    const title = `Office swap ${crypto.randomUUID().slice(0, 8)}`
    const nora = `nora-${crypto.randomUUID().slice(0, 8)}@example.test`
    await open(page, f.people.sam, '/events/new')
    await page.getByLabel('Occasion').selectOption({ label: 'One-time event' })
    await page.getByLabel('Event name').fill(title)
    await page.getByLabel('Date').fill('2099-06-01')
    await page.getByLabel('Name', { exact: true }).fill('Nora')
    await page.getByLabel('Email').fill(nora)
    await page.getByRole('button', { name: 'Add person' }).click()

    const create = await loseAnswer(page, '**/api/events')
    await page.getByRole('button', { name: 'Create event' }).click()
    await create.made
    await reload(page)
    await page.unrouteAll({ behavior: 'ignoreErrors' })
    await expect(page.getByLabel('Event name')).toHaveValue(title)

    await page.getByRole('button', { name: 'Create event' }).click()
    await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible()
    const made = await sql`select id from events where creator_id = ${f.people.sam.id} and title = ${title}`
    expect(made).toHaveLength(1)
    await expect(page).toHaveURL(new RegExp(`/events/${made[0].id}`))
    const invited = await sql`
      select 1 from email_outbox o join people p on p.id = o.person_id where p.email = ${nora} and o.kind = 'invitation'`
    expect(invited).toHaveLength(1)
  })

  test('an idea, sent again, gives back the first idea', async ({ page }) => {
    const f = await seed('christmas')
    await quiet(f.people.sam)
    await open(page, f.people.sam, `/events/${f.eventId}`)
    const add = box(page, 'Add an idea for Ruth')
    const adding = await loseAnswer(page, '**/api/occurrences/*/ideas')
    await add.fill('Slippers')
    await add.press('Enter')
    await adding.made
    await reload(page)
    await page.unrouteAll({ behavior: 'ignoreErrors' })
    await expect(box(page, 'Add an idea for Ruth')).toHaveValue('Slippers')

    const answered = page.waitForResponse((r) => r.url().endsWith('/ideas') && r.request().method() === 'POST')
    await box(page, 'Add an idea for Ruth').press('Enter')
    expect((await answered).ok()).toBe(true)
    await expect(box(page, 'Add an idea for Ruth')).toHaveValue('')
    await expect(page.getByText('Slippers', { exact: true })).toHaveCount(1)
    const made = await sql`
      select 1 from ideas i join occurrences o on o.id = i.occurrence_id where o.event_id = ${f.eventId} and i.title = 'Slippers'`
    expect(made).toHaveLength(1)
  })
})

test.describe('a session that runs out', { tag: '@leave-page' }, () => {
  test('keeps the draft for the same person to come back to, and never shows it to anyone else', async ({ page }) => {
    const f = await seed('christmas')
    await quiet(f.people.sam, f.people.alex)
    const idea = `/ideas/${f.ideas.scarfForPriya.id}`
    await open(page, f.people.sam, idea)
    // The server no longer knows the session.
    await page.route('**/api/ideas/*/comments', (route) =>
      route.request().method() === 'POST' ? route.fulfill({ status: 401, json: { error: 'Sign in again.' } }) : route.fallback(),
    )
    await box(page, 'Add a comment').fill('Written as it ran out')
    await page.getByRole('button', { name: 'Post comment' }).click()
    await expect(page).toHaveURL(/\/sign-in\?next=/)
    await page.unrouteAll({ behavior: 'ignoreErrors' })

    await open(page, f.people.sam, idea)
    await expect(box(page, 'Add a comment')).toHaveValue('Written as it ran out')
    await expect(notice(page)).toBeVisible()

    // Someone else signs in on the same device.
    await open(page, f.people.alex, idea)
    await expect(box(page, 'Add a comment')).toHaveValue('')
    await expect(notice(page)).toHaveCount(0)
    // And it isn't left on the device for later.
    await open(page, f.people.sam, idea)
    await expect(box(page, 'Add a comment')).toHaveValue('')
  })
})

test.describe('signing out on purpose', { tag: '@leave-page' }, () => {
  test('drops what was kept, so it never comes back', async ({ page }) => {
    const f = await seed('christmas')
    await quiet(f.people.sam)
    const idea = `/ideas/${f.ideas.scarfForPriya.id}`
    await open(page, f.people.sam, idea)
    page.on('dialog', (d) => void d.accept())
    await box(page, 'Add a comment').fill('Left behind on purpose')
    await page.getByRole('button', { name: /^Signed in as/ }).click()
    await page.getByRole('button', { name: 'Sign out' }).click()
    await expect(page).toHaveURL(/\/sign-in/)

    await open(page, f.people.sam, idea)
    await expect(box(page, 'Add a comment')).toHaveValue('')
    await expect(notice(page)).toHaveCount(0)
  })
})
