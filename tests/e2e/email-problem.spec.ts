import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { sql } from '../../server/db.js'
import { expectAccessible, expectNoHorizontalScroll, resetRateLimits, seed, signInAs } from './helpers.js'

const VIEWPORTS = [
  { label: 'desktop', size: { width: 1280, height: 900 } },
  { label: '360px', size: { width: 360, height: 740 } },
]

test.beforeEach(async () => {
  await resetRateLimits()
})

for (const { label, size } of VIEWPORTS) {
  test.describe(label, () => {
    test.use({ viewport: size })

    test('shows a bounce on the event, corrects the address, and the notice clears', async ({ page }) => {
      const f = await seed('christmas')
      const { alex, sam } = f.people
      await sql`update people set photo_prompted_at = now(), event_photo_prompted_at = now() where id = ${alex.id}`
      await sql`update people set email_status = 'bounced' where id = ${sam.id}`
      await signInAs(page, alex, `/events/${f.eventId}`)

      const notice = page.getByRole('region', { name: 'Email problems' })
      await expect(notice.getByText('Emails to Sam are bouncing.')).toBeVisible()
      await expectAccessible(page)
      await expectNoHorizontalScroll(page)

      await notice.getByRole('button', { name: 'Correct the address for Sam' }).click()
      const field = notice.getByRole('textbox', { name: 'Correct email address for Sam' })
      await expect(field).toBeFocused()
      await field.fill('not an address')
      await notice.getByRole('button', { name: 'Save address' }).click()
      await expect(notice.getByRole('alert')).toBeVisible()
      await expectAccessible(page)
      await expectNoHorizontalScroll(page)

      const fixed = `sam-fixed-${randomUUID().slice(0, 8)}@example.test`
      await field.fill(fixed)
      await notice.getByRole('button', { name: 'Save address' }).click()
      await expect(page.getByRole('region', { name: 'Email problems' })).toHaveCount(0)
      const [row] = await sql`select email, email_status from people where id = ${sam.id}`
      expect(row).toMatchObject({ email: fixed, email_status: 'ok' })
      await expectNoHorizontalScroll(page)
    })

    test('a recipient sees the notice, and a signed-in person gets no correction control', async ({ page }) => {
      const f = await seed('christmas')
      const { priya, dana, sam } = f.people
      await sql`update people set photo_prompted_at = now(), event_photo_prompted_at = now() where id = ${priya.id}`
      // Dana has signed in before; Sam has not and has complained, which nobody is told about.
      await sql`update people set auth_user_id = ${randomUUID()}, email_status = 'bounced' where id = ${dana.id}`
      await sql`update people set email_status = 'complained' where id = ${sam.id}`
      await signInAs(page, priya, `/events/${f.eventId}`)

      const notice = page.getByRole('region', { name: 'Email problems' })
      await expect(notice.getByText('Emails to Dana are bouncing.')).toBeVisible()
      await expect(notice).not.toContainText('Sam')
      await expect(notice.getByRole('button')).toHaveCount(0)
      await expectAccessible(page)
      await expectNoHorizontalScroll(page)
    })

    test('tells the person in settings when their own address has a problem', async ({ page }) => {
      const f = await seed('christmas')
      const { sam } = f.people
      await sql`update people set photo_prompted_at = now(), email_status = 'bounced' where id = ${sam.id}`
      await signInAs(page, sam, '/settings')
      await expect(page.getByText(`Emails to ${sam.email} are bouncing`)).toBeVisible()
      await expectAccessible(page)
      await expectNoHorizontalScroll(page)
    })
  })
}
