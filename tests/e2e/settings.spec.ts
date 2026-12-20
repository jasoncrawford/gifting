import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { sql } from '../../server/db.js'
import { LoginToken } from '../../server/models/login-token.js'
import { unsubscribeUrl, type UnsubscribeScope } from '../../server/email/unsubscribe.js'
import {
  expectAccessible,
  expectNoHorizontalScroll,
  resetRateLimits,
  seed,
  signInAs,
  waitForEmailTo,
} from './helpers.js'
import type { FixturePerson } from '../server/helpers/fixtures.js'

const PHONE = { width: 360, height: 740 }
const DESKTOP = { width: 1280, height: 900 }
// A 1x1 transparent PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

test.beforeEach(async () => {
  await resetRateLimits()
})

const pathOf = (url: string) => new URL(url).pathname + new URL(url).search
const linkMatching = (text: string, re: RegExp) => {
  const url = re.exec(text)?.[0]
  if (!url) throw new Error(`No link matching ${re} in the mail`)
  return pathOf(url)
}
const sensitiveIn = (text: string) => linkMatching(text, /https?:\/\/\S+\/settings\?sensitive=[^\s"<>]+/)

async function open(page: Page, who: FixturePerson) {
  await signInAs(page, who, '/settings')
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()
}

// A sensitive link as the mailed one would be, without waiting for mail.
async function sensitiveLink(who: FixturePerson): Promise<string> {
  const token = await LoginToken.create({ personId: who.id, purpose: 'sensitive', next: '/settings', now: new Date(), sentTo: who.email! })
  return `/settings?sensitive=${token}`
}

async function bothSizes(page: Page, check: () => Promise<void>) {
  for (const size of [DESKTOP, PHONE]) {
    await page.setViewportSize(size)
    await check()
    await expectNoHorizontalScroll(page)
    await expectAccessible(page)
  }
}

test.describe('settings', () => {
  test('shows the account, at both sizes, and saves a new name and photo', async ({ page }) => {
    const { people } = await seed('christmas')
    await open(page, people.walt)
    await bothSizes(page, async () => {
      await expect(page.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue('Walt')
      await expect(page.getByText(`Your email is ${people.walt.email}`)).toBeVisible()
      // Google isn't set up locally, so the page says nothing about it.
      await expect(page.getByText('Google')).toHaveCount(0)
    })
    await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Walter')
    await page.getByRole('button', { name: 'Save name' }).click()
    await expect(page.getByText('Name saved.')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Signed in as Walter' })).toBeVisible()
    expect((await sql`select name from people where id = ${people.walt.id}`)[0].name).toBe('Walter')
    // What they go by: blank, with the first word of the name as its placeholder, until they say otherwise.
    const goesBy = page.getByRole('textbox', { name: 'Goes by' })
    await expect(goesBy).toHaveValue('')
    await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Walter White')
    await expect(goesBy).toHaveAttribute('placeholder', 'Walter')
    await goesBy.fill('Walt')
    await page.getByRole('button', { name: 'Save name' }).click()
    await expect(page.getByText('Name saved.')).toBeVisible()
    expect((await sql`select name, short_name from people where id = ${people.walt.id}`)[0]).toEqual({ name: 'Walter White', short_name: 'Walt' })

    await page.getByRole('textbox', { name: 'Name', exact: true }).fill('  ')
    await page.getByRole('button', { name: 'Save name' }).click()
    await expect(page.getByRole('alert')).toHaveText('Enter a name.')
    await expectAccessible(page)

    await page.getByLabel('Choose a photo').setInputFiles({ name: 'me.png', mimeType: 'image/png', buffer: PNG })
    await page.getByRole('button', { name: 'Save photo' }).click()
    await expect(page.getByText('Photo saved.')).toBeVisible()
    expect((await sql`select photo_path from people where id = ${people.walt.id}`)[0].photo_path).toMatch(/\.png$/)
    await page.getByRole('button', { name: 'Remove photo' }).click()
    await expect(page.getByText('Photo removed.')).toBeVisible()
    expect((await sql`select photo_path from people where id = ${people.walt.id}`)[0].photo_path).toBeNull()
  })

  test('without a photo, a person is drawn as their first and last initials', async ({ page }) => {
    const { people } = await seed('christmas')
    await sql`update people set name = 'Walter White' where id = ${people.walt.id}`
    await open(page, people.walt)
    await expect(page.getByRole('img', { name: 'Walter White' })).toHaveText('WW')
    await expect(page.locator('.avatar svg')).toHaveCount(0)
  })

  test('the photo picker is a 44px button, and the chosen file name sits on its own line', async ({ page }) => {
    const { people } = await seed('christmas')
    await open(page, people.walt)
    for (const size of [DESKTOP, PHONE]) {
      await page.setViewportSize(size)
      const button = page.locator('.file-picker-button').first()
      expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44)
      await expectNoHorizontalScroll(page)
    }
    await page.getByLabel('Choose a photo').setInputFiles({ name: 'me.png', mimeType: 'image/png', buffer: PNG })
    const name = page.getByText('me.png', { exact: true })
    await expect(name).toBeVisible()
    const [b, n] = [await page.locator('.file-picker-button').first().boundingBox(), await name.boundingBox()]
    expect(n!.y).toBeGreaterThanOrEqual(b!.y + b!.height)
    // Keyboard focus reaches the hidden input and rings the visible button.
    await page.getByRole('textbox', { name: 'Goes by' }).focus()
    await page.keyboard.press('Tab')
    await page.keyboard.press('Tab')
    await expect(page.getByLabel('Choose a photo')).toBeFocused()
    const ring = await page.locator('.file-picker-button').first().evaluate((el) => getComputedStyle(el).outlineStyle)
    expect(ring).toBe('solid')
    await expectAccessible(page)
  })

  test('a second sensitive link arriving while the page is open replaces the first', async ({ page }) => {
    const { people } = await seed('christmas')
    await open(page, people.walt)
    await page.goto(`/settings?sensitive=${randomUUID()}`)
    await expect(page.getByRole('heading', { name: 'Set a password' })).toBeVisible()
    const second = await sensitiveLink(people.walt)
    await page.evaluate((to) => {
      history.pushState({}, '', to)
      dispatchEvent(new PopStateEvent('popstate'))
    }, second)
    await page.getByLabel('New password').fill('a long enough one')
    await page.getByRole('button', { name: 'Set password' }).click()
    await expect(page.getByText('Your password is saved.')).toBeVisible()
  })

  test('a photo that is the wrong kind is refused before anything is sent', async ({ page }) => {
    const { people } = await seed('christmas')
    await open(page, people.walt)
    await page.getByLabel('Choose a photo').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') })
    await expect(page.getByRole('alert')).toHaveText('Photos can be JPEG, PNG, WebP or GIF.')
    await expect(page.getByRole('button', { name: 'Save photo' })).toBeDisabled()
  })

  test('turns the digest off for one event, and all email off pauses the rest', async ({ page }) => {
    const f = await seed('christmas')
    await open(page, f.people.walt)
    const digest = page.getByRole('checkbox', { name: 'Daily digest for Christmas' })
    await expect(digest).toBeChecked()
    await bothSizes(page, async () => {
      await expect(digest).toBeEnabled()
    })
    await digest.uncheck()
    await expect.poll(async () => (await sql`select digest_on from event_members where event_id = ${f.eventId} and person_id = ${f.people.walt.id}`)[0].digest_on).toBe(false)
    await page.reload()
    await expect(digest).not.toBeChecked()
    await digest.check()

    const off = page.getByRole('checkbox', { name: 'Turn off all email from Under Wraps' })
    await off.check()
    await expect(page.getByText('All email is off, so the choices below are paused')).toBeVisible()
    await expect(digest).toBeDisabled()
    await expect(digest).toBeChecked()
    await expect.poll(async () => (await sql`select all_email_off from people where id = ${f.people.walt.id}`)[0].all_email_off).toBe(true)
    await bothSizes(page, async () => {
      await expect(digest).toBeDisabled()
    })

    // The idea page's own switch is held back too, and says where to change it.
    await page.goto(`/ideas/${f.ideas.puzzleForRuth.id}`)
    await expect(page.getByRole('checkbox', { name: 'Email me new comments' })).toBeDisabled()
    await page.getByRole('link', { name: 'settings' }).click()
    await off.uncheck()
    await expect(digest).toBeEnabled()
    await expect.poll(async () => (await sql`select all_email_off from people where id = ${f.people.walt.id}`)[0].all_email_off).toBe(false)
  })

  test('says whether there is a password, and how to set one', async ({ page }) => {
    const { people } = await seed('christmas')
    await open(page, people.walt)
    await expect(page.getByText('You have no password yet, so you sign in with an emailed link.')).toBeVisible()
    await expect(page.getByText(/To set a password, change your email, or delete your account/)).toBeVisible()
    await sql`update people set password_hash = 'x' where id = ${people.walt.id}`
    await page.reload()
    await expect(page.getByText('You have a password.')).toBeVisible()
    await expect(page.getByText(/To change your password or email, or to delete your account/)).toBeVisible()
  })

  test('changes need a mailed link: it is requested, then sets a password and is spent', async ({ page }) => {
    const { people } = await seed('christmas')
    await open(page, people.walt)
    await expect(page.getByRole('textbox', { name: 'New email address' })).toHaveCount(0)
    await bothSizes(page, async () => {
      await expect(page.getByRole('button', { name: 'Email me a link' })).toBeVisible()
    })
    await page.getByRole('button', { name: 'Email me a link' }).click()
    await expect(page.getByText("We've sent you a link. It works once and expires in 15 minutes.")).toBeVisible()
    const mail = await waitForEmailTo(people.walt.email!)
    const link = sensitiveIn(mail.text)

    await page.goto(link)
    // The token is not left in the address bar.
    await expect(page).toHaveURL(/\/settings$/)
    await expect(page.getByRole('heading', { name: 'Set a password' })).toBeVisible()
    await bothSizes(page, async () => {
      await expect(page.getByRole('heading', { name: 'Change your email' })).toBeVisible()
    })

    await page.getByLabel('New password').fill('short')
    await page.getByRole('button', { name: 'Set password' }).click()
    await expect(page.getByText('Use at least 8 characters.')).toBeVisible()
    await page.getByLabel('New password').fill('a long enough one')
    await page.getByRole('button', { name: 'Set password' }).click()
    await expect(page.getByText('Your password is saved.')).toBeVisible()
    expect((await sql`select password_hash from people where id = ${people.walt.id}`)[0].password_hash).not.toBeNull()
    // Still signed in, on fresh tokens, and the link is spent: the forms are gone.
    await page.reload()
    await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Email me a link' })).toBeVisible()
    await page.goto(link)
    await expect(page.getByRole('heading', { name: 'Change your password' })).toBeVisible()
    await page.getByLabel('New password').fill('another long one')
    await page.getByRole('button', { name: 'Change password' }).click()
    await expect(page.getByText('That link has expired or was already used. We can email you a new one.')).toBeVisible()
    await expectAccessible(page)
    await page.getByRole('button', { name: 'Email me a link' }).click()
    await expect(page.getByText("We've sent you a link.")).toBeVisible()
  })

  test('a link that has expired says so and offers another', async ({ page }) => {
    const { people } = await seed('christmas')
    await open(page, people.walt)
    await page.goto(`/settings?sensitive=${randomUUID()}`)
    await page.getByRole('button', { name: 'Delete my account…' }).click()
    await page.getByRole('button', { name: 'Yes, delete my account' }).click()
    await expect(page.getByText('That link has expired or was already used. We can email you a new one.')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Email me a link' })).toBeVisible()
    expect((await sql`select deleted_at from people where id = ${people.walt.id}`)[0].deleted_at).toBeNull()
  })

  test('changing the email sends a confirmation to the new address, and opening it changes the email', async ({ page }) => {
    const { people } = await seed('christmas')
    await open(page, people.walt)
    await page.goto(await sensitiveLink(people.walt))
    const fresh = `walt-new-${randomUUID().slice(0, 8)}@example.test`
    await page.getByLabel('New email address').fill(fresh)
    await page.getByRole('button', { name: 'Send confirmation' }).click()
    await expect(page.getByText(`We've sent a confirmation link to ${fresh}. Your email changes when you open it.`)).toBeVisible()
    expect((await sql`select email from people where id = ${people.walt.id}`)[0].email).toBe(people.walt.email)

    const mail = await waitForEmailTo(fresh)
    const confirm = linkMatching(mail.text, /https?:\/\/\S+\/settings\?confirmEmail=[^\s"<>]+/)
    await page.goto(confirm)
    await expect(page.getByText('Your email address is changed.')).toBeVisible()
    await expect(page).toHaveURL(/\/settings$/)
    await expect(page.getByText(`Your email is ${fresh}`)).toBeVisible()
    await bothSizes(page, async () => {
      await expect(page.getByText('Your email address is changed.')).toBeVisible()
    })
    // The same link again says plainly that it is spent.
    await page.goto(confirm)
    await expect(page.getByRole('alert')).toContainText('expired or was already used')
  })

  test('an address that already has an account is refused, and the link stays good', async ({ page }) => {
    const { people } = await seed('christmas')
    await open(page, people.walt)
    await page.goto(await sensitiveLink(people.walt))
    await page.getByLabel('New email address').fill(people.ruth.email!)
    await page.getByRole('button', { name: 'Send confirmation' }).click()
    await expect(page.getByRole('alert')).toHaveText('That email address already has an account.')
    await expectAccessible(page)
    await expect(page.getByLabel('New password')).toBeVisible()
  })

  test('confirming a new email asks for sign-in first and comes back', async ({ page }) => {
    const { people } = await seed('christmas')
    const fresh = `ruth-new-${randomUUID().slice(0, 8)}@example.test`
    const token = await LoginToken.create({ personId: people.ruth.id, purpose: 'email_change', next: '/settings', now: new Date(), newEmail: fresh, sentTo: fresh, requestedFrom: people.ruth.email! })
    await page.goto(`/settings?confirmEmail=${token}`)
    await expect(page).toHaveURL(/\/sign-in\?next=/)
    await signInAs(page, people.ruth, `/settings?confirmEmail=${token}`)
    await expect(page.getByText('Your email address is changed.')).toBeVisible()
    expect((await sql`select email from people where id = ${people.ruth.id}`)[0].email).toBe(fresh)
  })

  test('someone else’s confirmation link is refused in plain words', async ({ page }) => {
    const { people } = await seed('christmas')
    const elsewhere = `x-${randomUUID().slice(0, 8)}@example.test`
    const token = await LoginToken.create({
      personId: people.ruth.id, purpose: 'email_change', next: '/settings', now: new Date(), newEmail: elsewhere, sentTo: elsewhere, requestedFrom: people.ruth.email!,
    })
    await signInAs(page, people.walt, `/settings?confirmEmail=${token}`)
    await expect(page.getByRole('alert')).toContainText('different account')
    expect((await sql`select email from people where id = ${people.ruth.id}`)[0].email).toBe(people.ruth.email)
    await expectAccessible(page)
  })

  test('deleting the account says what stays, then signs the person out', async ({ page }) => {
    const f = await seed('christmas')
    await open(page, f.people.walt)
    await page.goto(await sensitiveLink(f.people.walt))
    await page.getByRole('button', { name: 'Delete my account…' }).click()
    await expect(page.getByText(/under the name “Former member”/)).toBeVisible()
    await bothSizes(page, async () => {
      await expect(page.getByRole('button', { name: 'Keep my account' })).toBeVisible()
    })
    await page.getByRole('button', { name: 'Keep my account' }).click()
    await expect(page.getByRole('button', { name: 'Delete my account…' })).toBeVisible()
    await page.getByRole('button', { name: 'Delete my account…' }).click()
    await page.getByRole('button', { name: 'Yes, delete my account' }).click()
    await expect(page).toHaveURL(/\/sign-in/)
    await expect(page.getByText('Your account has been deleted.')).toBeVisible()
    const [row] = await sql`select name, email, deleted_at from people where id = ${f.people.walt.id}`
    expect(row).toMatchObject({ name: 'Former member', email: null })
    expect(row.deleted_at).not.toBeNull()
  })
})

test.describe('requests that fail because the person just ended their own session', () => {
  // The server has already ended the session when another request goes out with the old token. Its
  // 401 must not reload the page to sign in again: that loses the message the flow is about to show.
  async function refetchBeforeAnswering(page: Page, url: string) {
    await page.route(url, async (route) => {
      if (route.request().method() === 'GET') return route.fallback()
      const response = await route.fetch()
      // The page refetches what it shows whenever it is looked at again. Once it says its events
      // couldn't load, it has dealt with the refusal, and the flow goes on. (Not a fixed wait: the
      // page can't finish until this answer is let through, so time spent here is taken from the
      // test's wait for the message, and a stalled machine would use all of it.)
      await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
      await expect(page.getByText("We couldn't load your events.")).toBeVisible()
      await route.fulfill({ response }).catch(() => {})
    })
  }

  // Every page load sent to sign in with somewhere to come back to, which only a lost session does.
  function reloadsToSignIn(page: Page): string[] {
    const seen: string[] = []
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame() && /\/sign-in\?next=/.test(frame.url())) seen.push(frame.url())
    })
    return seen
  }

  test('deleting the account goes straight to its message', async ({ page }) => {
    const f = await seed('christmas')
    await open(page, f.people.walt)
    await page.goto(await sensitiveLink(f.people.walt))
    await refetchBeforeAnswering(page, '**/api/account')
    const reloads = reloadsToSignIn(page)
    await page.getByRole('button', { name: 'Delete my account…' }).click()
    await page.getByRole('button', { name: 'Yes, delete my account' }).click()
    await expect(page.getByText('Your account has been deleted.')).toBeVisible()
    expect(reloads).toEqual([])
  })

  test('setting a password, which ends every session, keeps the person on settings', async ({ page }) => {
    const f = await seed('christmas')
    await open(page, f.people.walt)
    await page.goto(await sensitiveLink(f.people.walt))
    await refetchBeforeAnswering(page, '**/api/account/password')
    const reloads = reloadsToSignIn(page)
    await page.getByLabel('New password').fill('a long enough one')
    await page.getByRole('button', { name: 'Set password' }).click()
    await expect(page.getByText('Your password is saved.')).toBeVisible()
    expect(reloads).toEqual([])
  })
})

test.describe('unsubscribe page', () => {
  const link = (personId: string, scope: UnsubscribeScope) => pathOf(unsubscribeUrl(personId, scope))
  const stateOf = async (ideaId: string, personId: string) =>
    (await sql`select state from idea_subscriptions where idea_id = ${ideaId} and person_id = ${personId}`)[0]?.state

  test('asks first, changes nothing until the button, and shows no account', async ({ page }) => {
    const f = await seed('christmas')
    const { alex } = f.people
    await page.goto(link(alex.id, { kind: 'idea', ideaId: f.ideas.scarfForPriya.id }))
    await expect(page.getByRole('heading', { level: 1, name: 'Stop emails about “Wool scarf”?' })).toBeVisible()
    await bothSizes(page, async () => {
      await expect(page.getByRole('button', { name: 'Stop these emails' })).toBeVisible()
    })
    // Not signed in, and nothing of the account or its events is on the page.
    const text = await page.locator('body').innerText()
    for (const secret of [alex.email!, 'Alex', 'Christmas', 'Priya']) expect(text).not.toContain(secret)
    await expect(page.getByRole('link', { name: 'Skip to content' })).toHaveCount(1)
    expect(await stateOf(f.ideas.scarfForPriya.id, alex.id)).toBe('on')

    await page.reload()
    expect(await stateOf(f.ideas.scarfForPriya.id, alex.id)).toBe('on')
    await page.getByRole('button', { name: 'Stop these emails' }).click()
    await expect(page.getByRole('heading', { name: 'Done' })).toBeVisible()
    await expect(page.getByText("You won't get emails about this idea.")).toBeVisible()
    expect(await stateOf(f.ideas.scarfForPriya.id, alex.id)).toBe('off')
    await bothSizes(page, async () => {
      await expect(page.getByRole('heading', { name: 'Done' })).toBeVisible()
    })
  })

  test('says "this idea" with no title when the person can no longer see the idea', async ({ page }) => {
    const f = await seed('christmas')
    await page.goto(link(f.people.priya.id, { kind: 'idea', ideaId: f.ideas.scarfForPriya.id }))
    await expect(page.getByRole('heading', { level: 1, name: 'Stop emails about this idea?' })).toBeVisible()
    expect(await page.locator('body').innerText()).not.toContain('Wool scarf')
  })

  test('a digest and all email each say what they switch off', async ({ page }) => {
    const f = await seed('christmas')
    const { sam } = f.people
    await page.goto(link(sam.id, { kind: 'digest', eventId: f.eventId }))
    await expect(page.getByRole('heading', { level: 1, name: 'Stop the daily digest for Christmas?' })).toBeVisible()
    await page.getByRole('button', { name: 'Stop these emails' }).click()
    await expect(page.getByText("You won't get this daily digest.")).toBeVisible()
    expect((await sql`select digest_on from event_members where event_id = ${f.eventId} and person_id = ${sam.id}`)[0].digest_on).toBe(false)

    await page.goto(link(sam.id, { kind: 'all' }))
    await expect(page.getByRole('heading', { level: 1, name: 'Stop all email from Under Wraps?' })).toBeVisible()
    await page.getByRole('button', { name: 'Stop these emails' }).click()
    await expect(page.getByText(/You won't get email from Under Wraps/)).toBeVisible()
    expect((await sql`select all_email_off from people where id = ${sam.id}`)[0].all_email_off).toBe(true)
  })

  test('an altered link says it does not work, and changes nothing', async ({ page }) => {
    const f = await seed('christmas')
    const good = link(f.people.alex.id, { kind: 'all' })
    await page.goto(good.slice(0, -3) + 'abc')
    await expect(page.getByRole('heading', { level: 1, name: "This link doesn't work" })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Stop these emails' })).toHaveCount(0)
    await bothSizes(page, async () => {
      await expect(page.getByRole('heading', { level: 1, name: "This link doesn't work" })).toBeVisible()
    })
    expect((await sql`select all_email_off from people where id = ${f.people.alex.id}`)[0].all_email_off).toBe(false)
  })
})
