import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { sql } from '../../server/db.js'
import { service } from '../../server/supabase.js'
import {
  codeIn,
  emailLinkFor,
  expectAccessible,
  expectNoHorizontalScroll,
  expireLinksOf,
  lastEmailTo,
  linkIn,
  pastWelcome,
  resetRateLimits,
  seed,
  setPassword,
  signInAs,
  waitForEmailTo,
} from './helpers.js'

const PHONE = { width: 360, height: 740 }
const SENT = "If that address has an account, we've sent a link."
// A 1x1 transparent PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

test.beforeEach(async () => {
  await resetRateLimits()
})

const newAddress = (tag: string) => `${tag}-${randomUUID().slice(0, 8)}@example.test`

async function accountName(page: Page) {
  return page.getByRole('banner').getByLabel(/^Signed in as /)
}

test.describe('email links', () => {
  test('an emailed link signs the person in and lands on its page', async ({ page }) => {
    const { people } = await seed('christmas')
    const path = await emailLinkFor(people.ruth, '/events/x')
    await page.goto(path)
    await expect(page).toHaveURL(/\/events\/x$/)
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    await expect(await accountName(page)).toHaveAttribute('aria-label', 'Signed in as Ruth')
    // The token is not left in the address bar or history.
    expect(page.url()).not.toContain('/l/')
    // Still signed in after a reload.
    await page.reload()
    await expect(await accountName(page)).toHaveAttribute('aria-label', 'Signed in as Ruth')
  })

  test('a different person already signed in is replaced, with a small notice', async ({ page }) => {
    const { people } = await seed('christmas')
    await signInAs(page, people.alex)
    await expect(page.getByText(/You're now signed in as/)).toHaveCount(0)
    await page.goto(await emailLinkFor(people.ruth, '/'))
    await expect(page.getByRole('status').filter({ hasText: "You're now signed in as Ruth" })).toBeVisible()
    await expect(await accountName(page)).toHaveAttribute('aria-label', 'Signed in as Ruth')
    // Nothing of the earlier person is left on the page.
    expect(await page.content()).not.toContain('Alex')
  })

  test('an unknown link shows the not found page', async ({ page }) => {
    await page.goto('/l/not-a-real-token')
    await expect(page.getByRole('heading', { name: "We can't find that page" })).toBeVisible()
  })

  test('a viewer already signed in as the link owner just opens the page, even if the link expired', async ({ page }) => {
    const { people } = await seed('christmas')
    await signInAs(page, people.sam)
    const path = await emailLinkFor(people.sam, '/events/x')
    await expireLinksOf(people.sam)
    await page.goto(path)
    await expect(page).toHaveURL(/\/events\/x$/)
    await expect(page.getByText(/expired/)).toHaveCount(0)
    await expect(await accountName(page)).toHaveAttribute('aria-label', 'Signed in as Sam')
  })

  test('someone else signed in still gets the expired page', async ({ page }) => {
    const { people } = await seed('christmas')
    await signInAs(page, people.alex)
    const path = await emailLinkFor(people.sam, '/events/x')
    await expireLinksOf(people.sam)
    await page.goto(path)
    await expect(page.getByText('This link has expired. We can email you a new one.')).toBeVisible()
    await expect(await accountName(page)).toHaveAttribute('aria-label', 'Signed in as Alex')
  })

  test('an expired link offers a new one with a single button, and no address field', async ({ page }) => {
    const { people } = await seed('christmas')
    const path = await emailLinkFor(people.sam, '/events/x')
    await expireLinksOf(people.sam)
    await page.setViewportSize(PHONE)
    await page.goto(path)
    await expect(page.getByText('This link has expired. We can email you a new one.')).toBeVisible()
    await expect(page.getByRole('textbox')).toHaveCount(0)
    await expectNoHorizontalScroll(page)

    await page.getByRole('button', { name: 'Email me a new link' }).click()
    await expect(page.getByText(/on its way/)).toBeVisible()
    const mail = await waitForEmailTo(people.sam.email!)
    // The new link opens the same page.
    await page.goto(new URL(linkIn(mail)).pathname + new URL(linkIn(mail)).search)
    await expect(page).toHaveURL(/\/events\/x$/)
    await expect(await accountName(page)).toHaveAttribute('aria-label', 'Signed in as Sam')
  })
})

test.describe('sign-in page', () => {
  test('requesting a link says the same thing for any address', async ({ page }) => {
    const { people } = await seed('christmas')
    await page.setViewportSize(PHONE)
    await page.goto('/sign-in')
    await expectNoHorizontalScroll(page)
    await expectAccessible(page)

    await page.getByLabel('Email').fill(people.priya.email!)
    await page.getByRole('button', { name: 'Email me a sign-in link' }).click()
    await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible()
    await expect(page.getByText(SENT)).toBeVisible()
    await expectNoHorizontalScroll(page)
    await expectAccessible(page)
    const mail = await waitForEmailTo(people.priya.email!)
    expect(mail.subject).toContain('sign-in link')

    await page.goto('/sign-in')
    const stranger = newAddress('nobody')
    await page.getByLabel('Email').fill(stranger)
    await page.getByRole('button', { name: 'Email me a sign-in link' }).click()
    await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible()
    await expect(page.getByText(SENT)).toBeVisible()
    expect(await lastEmailTo(stranger)).toBeUndefined()
  })

  test('the emailed link carries the page the person was heading for', async ({ page }) => {
    const { people } = await seed('christmas')
    await pastWelcome(people.walt)
    await page.goto('/settings')
    await expect(page).toHaveURL(/\/sign-in\?next=%2Fsettings$/)
    await page.getByLabel('Email').fill(people.walt.email!)
    await page.getByRole('button', { name: 'Email me a sign-in link' }).click()
    const mail = await waitForEmailTo(people.walt.email!)
    await page.goto(new URL(linkIn(mail)).pathname + new URL(linkIn(mail)).search)
    await expect(page).toHaveURL(/\/settings$/)
  })

  test("the code from the mail signs in where the link can't, as from an iPhone home screen", async ({ page }) => {
    const { people } = await seed('christmas')
    await pastWelcome(people.walt)
    await page.setViewportSize(PHONE)
    await page.goto('/settings')
    await page.getByLabel('Email').fill(people.walt.email!)
    await page.getByRole('button', { name: 'Email me a sign-in link' }).click()
    const code = page.getByLabel('Or enter the code from the email')
    await expect(code).toHaveAttribute('autocomplete', 'one-time-code')
    await expectNoHorizontalScroll(page)
    await expectAccessible(page)
    const mail = await waitForEmailTo(people.walt.email!)
    const right = codeIn(mail)

    await code.fill(right === '000000' ? '111111' : '000000')
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByRole('alert')).toHaveText(/That code isn't right/)

    await code.fill(right)
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page).toHaveURL(/\/settings$/)
    await expect(await accountName(page)).toHaveAttribute('aria-label', 'Signed in as Walt')
  })

  test('password sign-in works, and a wrong password is explained', async ({ page }) => {
    const { people } = await seed('christmas')
    await setPassword(people.dana, 'correct horse battery')
    await pastWelcome(people.dana)
    await page.goto('/sign-in?next=/events/x')
    await page.getByRole('button', { name: 'Use a password instead' }).click()
    await page.getByLabel('Email').fill(people.dana.email!)
    await page.getByLabel('Password').fill('wrong password here')
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await expect(page.getByRole('alert')).toHaveText('That email or password is not right.')

    await page.getByLabel('Password').fill('correct horse battery')
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await expect(page).toHaveURL(/\/events\/x$/)
    await expect(await accountName(page)).toHaveAttribute('aria-label', 'Signed in as Dana')
    await page.reload()
    await expect(await accountName(page)).toHaveAttribute('aria-label', 'Signed in as Dana')
  })

  test('a next address that leaves the app is ignored', async ({ page }) => {
    const { people } = await seed('christmas')
    await setPassword(people.mei, 'correct horse battery')
    await pastWelcome(people.mei)
    await page.goto('/sign-in?next=//evil.example')
    await page.getByRole('button', { name: 'Use a password instead' }).click()
    await page.getByLabel('Email').fill(people.mei.email!)
    await page.getByLabel('Password').fill('correct horse battery')
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await expect(page).toHaveURL('/')
  })

  test('a next that dot segments would turn into another site is ignored', async ({ page }) => {
    const { people } = await seed('christmas')
    await setPassword(people.walt, 'correct horse battery')
    await pastWelcome(people.walt)
    for (const bad of ['/.//evil.example', '/a/..//evil.example', '/%5Cevil.example', '/\\evil.example']) {
      await page.goto(`/sign-in?next=${bad}`)
      await page.getByRole('button', { name: 'Use a password instead' }).click()
      await page.getByLabel('Email').fill(people.walt.email!)
      await page.getByLabel('Password').fill('correct horse battery')
      await page.getByRole('button', { name: 'Sign in', exact: true }).click()
      await expect(page).toHaveURL('/')
      await page.getByRole('button', { name: 'Signed in as Walt' }).click()
      await page.getByRole('button', { name: 'Sign out' }).click()
      await expect(page).toHaveURL(/\/sign-in/)
    }
  })

  test('there is no Google button when Google is not configured', async ({ page }) => {
    await page.goto('/sign-in')
    await expect(page.getByRole('button', { name: /Google/ })).toHaveCount(0)
  })

  test('a link opened with an expired session still signs in', async ({ page }) => {
    const { people } = await seed('christmas')
    await signInAs(page, people.raj, '/settings')
    const token = await page.evaluate(() => {
      const key = Object.keys(localStorage).find((k) => k.endsWith('-auth-token'))
      return key ? (JSON.parse(localStorage.getItem(key)!).access_token as string) : null
    })
    await service.auth.admin.signOut(token!, 'global')

    // The page's other calls find out the session is over while the link is still being exchanged.
    const refused = page.waitForResponse((r) => r.url().endsWith('/api/account') && r.status() === 401)
    await page.route('**/api/auth/exchange', async (route) => {
      await refused
      await route.continue()
    })
    await page.goto(await emailLinkFor(people.raj, '/settings'))
    await expect(page).toHaveURL(/\/settings$/)
    await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()
  })

  test('signing out ends the session, and a revoked session goes back to sign-in', async ({ page }) => {
    const { people } = await seed('christmas')
    await signInAs(page, people.raj, '/settings')
    const token = await page.evaluate(() => {
      const key = Object.keys(localStorage).find((k) => k.endsWith('-auth-token'))
      return key ? (JSON.parse(localStorage.getItem(key)!).access_token as string) : null
    })
    expect(token).toBeTruthy()
    await service.auth.admin.signOut(token!, 'global')
    await page.reload()
    await expect(page).toHaveURL(/\/sign-in\?next=%2Fsettings$/)
  })

  test('sign out from the header', async ({ page }) => {
    const { people } = await seed('christmas')
    await signInAs(page, people.raj)
    await page.getByRole('button', { name: 'Signed in as Raj' }).click()
    await page.getByRole('button', { name: 'Sign out' }).click()
    await expect(page).toHaveURL(/\/sign-in/)
    await page.goto('/settings')
    await expect(page).toHaveURL(/\/sign-in/)
  })
})

test.describe('signup', () => {
  async function signUp(page: Page, email: string) {
    await page.goto('/signup')
    await page.getByLabel('Email').fill(email)
    await page.getByRole('button', { name: 'Create account' }).click()
    await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible()
  }
  const open = async (page: Page, mail: Awaited<ReturnType<typeof waitForEmailTo>>) => page.goto(new URL(linkIn(mail)).pathname + new URL(linkIn(mail)).search)

  test('asks only for an email, then a name and optional photo once the link is opened', async ({ page }) => {
    await page.setViewportSize(PHONE)
    await page.goto('/signup')
    await expect(page.getByLabel('Name')).toHaveCount(0)
    await expectNoHorizontalScroll(page)
    await expectAccessible(page)
    const email = newAddress('new')
    await signUp(page, email)
    // Sign-up language, not sign-in.
    await expect(page.getByText(`We've sent a link to ${email}.`)).toBeVisible()
    await expect(page.getByText(/finish creating your account/)).toBeVisible()
    await expect(page.getByText(SENT)).toHaveCount(0)
    await expectNoHorizontalScroll(page)

    const mail = await waitForEmailTo(email)
    expect(mail.subject).toBe('Confirm your email for Under Wraps')
    expect(mail.text).not.toMatch(/sign in/i)
    await open(page, mail)
    await expect(page).toHaveURL(/\/welcome$/)
    await expect(page.getByRole('heading', { name: 'Welcome to Under Wraps' })).toBeVisible()
    await expectNoHorizontalScroll(page)
    await expectAccessible(page)
    await page.getByLabel('Your name').fill('Nora')
    await page.getByLabel('Add a photo').setInputFiles({ name: 'me.png', mimeType: 'image/png', buffer: PNG })
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Coming up' })).toBeVisible()
    await expect(await accountName(page)).toHaveAttribute('aria-label', 'Signed in as Nora')
    await expect(page.getByRole('banner').locator('img')).toBeVisible()
    // No photo prompt on home.
    await expect(page.getByRole('region', { name: 'Add a photo' })).toHaveCount(0)
    await page.reload()
    await expect(page.getByRole('banner').locator('img')).toBeVisible()
  })

  test('the code from the sign-up mail confirms the address and goes on to the welcome page, which offers a password', async ({ page }) => {
    const email = newAddress('code')
    await signUp(page, email)
    await page.getByLabel('Or enter the code from the email').fill(codeIn(await waitForEmailTo(email)))
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page).toHaveURL(/\/welcome$/)
    await expect(page.getByRole('heading', { name: 'Welcome to Under Wraps' })).toBeVisible()
    await page.getByLabel('Your name').fill('Coda')
    await page.getByLabel('Password (optional)').fill('a long enough one')
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Coming up' })).toBeVisible()
    await expect.poll(async () => (await sql`select password_hash from people where lower(email) = ${email}`)[0].password_hash).not.toBeNull()
  })

  test('the photo is optional, and the name is required', async ({ page }) => {
    const email = newAddress('skip')
    await signUp(page, email)
    await open(page, await waitForEmailTo(email))
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByText('Enter your name.')).toBeVisible()
    await expect(page.getByLabel('Your name')).toBeFocused()
    await page.getByLabel('Your name').fill('Skip Person')
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Coming up' })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Add a photo' })).toHaveCount(0)
  })

  test('a password can be set on the welcome page, and then signs in', async ({ page }) => {
    const email = newAddress('pw')
    await signUp(page, email)
    await open(page, await waitForEmailTo(email))
    await expect(page.getByText('Set one to sign in without waiting for an email.')).toBeVisible()
    await expectAccessible(page)
    await page.getByLabel('Your name').fill('Paz')
    await page.getByLabel('Password (optional)').fill('short')
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByText('Use at least 8 characters.')).toBeVisible()
    await page.getByLabel('Password (optional)').fill('a long enough one')
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Coming up' })).toBeVisible()
    await expect(await accountName(page)).toHaveAttribute('aria-label', 'Signed in as Paz')
    // Still signed in after a reload, on the session the password change handed back.
    await page.reload()
    await expect(page.getByRole('heading', { level: 1, name: 'Coming up' })).toBeVisible()

    await page.evaluate(() => localStorage.clear())
    await page.context().clearCookies()
    await page.goto('/sign-in')
    await page.getByRole('button', { name: 'Use a password instead' }).click()
    await page.getByLabel('Email').fill(email)
    await page.getByLabel('Password').fill('a long enough one')
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Coming up' })).toBeVisible()
  })

  test('a welcome-page password left too long is dropped, and the name is still saved', async ({ page }) => {
    const email = newAddress('slow')
    await signUp(page, email)
    await open(page, await waitForEmailTo(email))
    await page.getByLabel('Your name').fill('Slow Sol')
    await page.getByLabel('Password (optional)').fill('a long enough one')
    const [person] = await sql`select id from people where lower(email) = ${email}`
    await sql`update login_tokens set expires_at = now() - interval '1 minute' where person_id = ${person.id} and purpose = 'sensitive'`
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByText('It took too long to set a password here. You can set one later in Settings.')).toBeVisible()
    await expect(page.getByLabel('Password (optional)')).toHaveCount(0)
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Coming up' })).toBeVisible()
    await expect(await accountName(page)).toHaveAttribute('aria-label', 'Signed in as Slow Sol')
  })

  test('an invitee is not offered a password on the welcome page', async ({ page }) => {
    const { people, eventId } = await seed('christmas')
    await page.goto(await emailLinkFor(people.ruth, `/events/${eventId}`, { firstSignIn: true }))
    await expect(page.getByLabel('Your name')).toBeVisible()
    await expect(page.getByLabel('Password (optional)')).toHaveCount(0)
  })

  test('someone who leaves the welcome page without a name is brought back to it, then sent on', async ({ page }) => {
    const email = newAddress('leave')
    await signUp(page, email)
    await open(page, await waitForEmailTo(email))
    await expect(page).toHaveURL(/\/welcome$/)
    await page.goto('/past')
    await expect(page).toHaveURL(/\/welcome\?next=%2Fpast$/)
    await page.getByLabel('Your name').fill('Wanderer')
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page).toHaveURL(/\/past$/)
  })

  test('an address that already has an account gets a sign-in link that says so, and skips the welcome page', async ({ page }) => {
    const { people } = await seed('christmas')
    await signInAs(page, people.ruth)
    await page.evaluate(() => localStorage.clear())
    await page.context().clearCookies()
    await signUp(page, people.ruth.email!)
    const mail = await waitForEmailTo(people.ruth.email!)
    expect(mail.subject).toBe('You already have an Under Wraps account')
    await open(page, mail)
    await expect(page.getByRole('heading', { level: 1, name: 'Coming up' })).toBeVisible()
    await expect(await accountName(page)).toHaveAttribute('aria-label', 'Signed in as Ruth')
  })

  test('an invitee signing in for the first time checks their name and adds a photo, then goes on', async ({ page }) => {
    const { people, eventId } = await seed('christmas')
    await page.goto(await emailLinkFor(people.ruth, `/events/${eventId}`, { firstSignIn: true }))
    await expect(page).toHaveURL(new RegExp(`/welcome\\?next=${encodeURIComponent(`/events/${eventId}`)}$`))
    await expect(page.getByText("Check your name and add a photo, so your group knows it's you.")).toBeVisible()
    // The name the inviter typed, ready to check or change.
    await expect(page.getByLabel('Your name')).toHaveValue('Ruth')
    await expectAccessible(page)
    await page.getByLabel('Your name').fill('Ruth Ann')
    await page.getByLabel('Add a photo').setInputFiles({ name: 'me.png', mimeType: 'image/png', buffer: PNG })
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page).toHaveURL(new RegExp(`/events/${eventId}$`))
    await expect(await accountName(page)).toHaveAttribute('aria-label', 'Signed in as Ruth Ann')
    await expect(page.getByRole('banner').locator('img')).toBeVisible()
    // Once is enough.
    await page.goto('/')
    await expect(page.getByRole('heading', { level: 1, name: 'Coming up' })).toBeVisible()
  })

  test('an invitee can keep the name they were given and skip the photo', async ({ page }) => {
    const { people } = await seed('christmas')
    await page.goto(await emailLinkFor(people.ruth, '/', { firstSignIn: true }))
    await expect(page).toHaveURL(/\/welcome$/)
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Coming up' })).toBeVisible()
    await expect(await accountName(page)).toHaveAttribute('aria-label', 'Signed in as Ruth')
    await page.reload()
    await expect(page.getByRole('heading', { level: 1, name: 'Coming up' })).toBeVisible()
  })

  test('a missing email is explained', async ({ page }) => {
    await page.goto('/signup')
    await page.getByRole('button', { name: 'Create account' }).click()
    await expect(page.getByLabel('Email')).toBeFocused()
    await expect(page.getByText('Enter your email address.')).toBeVisible()
  })
})

test.describe('routes', () => {
  test('every unknown route shows the not found page, with sign-in offered when signed out', async ({ page }) => {
    await page.setViewportSize(PHONE)
    for (const path of ['/nope', '/events', '/events/a/b/c', '/ideas']) {
      await page.goto(path)
      await expect(page.getByRole('heading', { name: "We can't find that page" })).toBeVisible()
      await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible()
      await expect(page).toHaveTitle('Under Wraps')
      await expectNoHorizontalScroll(page)
    }
  })

  test('not found, signed in, offers the way home instead of sign-in', async ({ page }) => {
    const { people } = await seed('christmas')
    await signInAs(page, people.alex)
    await page.goto('/nope')
    await expect(page.getByRole('heading', { name: "We can't find that page" })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Sign in' })).toHaveCount(0)
    await expect(page.getByRole('main').getByRole('link', { name: 'Go home' })).toBeVisible()
  })

  test('reserved routes need sign-in, and show a heading once signed in', async ({ page }) => {
    const { people } = await seed('christmas')
    const paths = [
      '/',
      '/past',
      '/events/new',
      '/events/11111111-1111-1111-1111-111111111111',
      '/events/11111111-1111-1111-1111-111111111111/o/22222222-2222-2222-2222-222222222222',
      '/ideas/33333333-3333-3333-3333-333333333333',
      '/settings',
    ]
    for (const path of paths) {
      await page.goto(path)
      await expect(page).toHaveURL(/\/sign-in\?next=/)
    }
    await signInAs(page, people.alex)
    await page.setViewportSize(PHONE)
    for (const path of paths) {
      await page.goto(path)
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
      await expect(page).toHaveURL(path)
      await expect(page).toHaveTitle('Under Wraps')
      await expectNoHorizontalScroll(page)
    }
  })

  test('the unsubscribe page is reachable without signing in', async ({ page }) => {
    await page.goto('/unsubscribe')
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    await expect(page).toHaveURL('/unsubscribe')
  })
})
