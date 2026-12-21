import { expect, test, type Page } from '@playwright/test'
import { sql } from '../../server/db.js'
import { LoginToken } from '../../server/models/login-token.js'
import { answerLeaving, expectReloadAsks, expectReloadDoesntAsk, holdBack, resetRateLimits, seed, signInAs } from './helpers.js'
import type { FixturePerson } from '../server/helpers/fixtures.js'

// Nothing a person has entered is lost without a word. While something is typed and not sent, or sent
// and not yet answered, reloading asks first; while something is typed, so does going to another page
// in the app.

// A 1x1 transparent PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
const png = (name: string) => ({ name, mimeType: 'image/png', buffer: PNG })

test.beforeEach(async () => {
  await resetRateLimits()
})

async function quiet(...people: FixturePerson[]) {
  await sql`update people set photo_prompted_at = now(), event_photo_prompted_at = now() where id in ${sql(people.map((p) => p.id))}`
}

async function open(page: Page, who: FixturePerson, path: string) {
  await signInAs(page, who, path)
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
}

const box = (page: Page, name: string) => page.getByRole('textbox', { name })
const comment = (page: Page, text: string) => page.getByRole('article').filter({ hasText: text })

test.describe('the idea page', { tag: '@leave-page' }, () => {
  test('a comment being typed asks before a reload and before going back to the event; once posted, nothing asks', async ({ page }) => {
    const f = await seed('christmas')
    await quiet(f.people.sam)
    await open(page, f.people.sam, `/ideas/${f.ideas.scarfForPriya.id}`)
    const questions = answerLeaving(page)
    const field = box(page, 'Add a comment')
    await field.fill('Half of a thought')

    await expectReloadAsks(page, questions)
    await expect(field).toHaveValue('Half of a thought')
    await page.getByRole('link', { name: 'Back to Christmas' }).click()
    await expect.poll(() => questions.asked).toEqual(['beforeunload', 'confirm'])
    await expect(page).toHaveURL(`/ideas/${f.ideas.scarfForPriya.id}`)
    await expect(field).toHaveValue('Half of a thought')

    await page.getByRole('button', { name: 'Post comment' }).click()
    await expect(comment(page, 'Half of a thought')).toBeVisible()
    await page.getByRole('link', { name: 'Back to Christmas' }).click()
    await expect(page).toHaveURL(`/events/${f.eventId}`)
    await page.goBack()
    await expectReloadDoesntAsk(page, questions)
    expect(questions.asked).toEqual(['beforeunload', 'confirm'])
  })

  test('a comment whose photo is still uploading, or whose post is unanswered, asks before a reload', async ({ page }) => {
    const f = await seed('christmas')
    await quiet(f.people.sam)
    await open(page, f.people.sam, `/ideas/${f.ideas.scarfForPriya.id}`)
    const questions = answerLeaving(page)
    const upload = await holdBack(page, '**/object/upload/sign/**')
    const post = await holdBack(page, '**/api/ideas/*/comments', 'POST')
    await page.locator('input[type="file"]').setInputFiles(png('green.png'))
    await box(page, 'Add a comment').fill('The green one')
    await page.getByRole('button', { name: 'Post comment' }).click()

    await upload.arrived
    await expectReloadAsks(page, questions)
    upload.release()
    await post.arrived
    await expectReloadAsks(page, questions)
    post.release()
    await post.answered
    await expect(comment(page, 'The green one').getByRole('img', { name: 'Photo from Sam' })).toBeVisible()
    await expect(box(page, 'Add a comment')).toHaveValue('')
    await expectReloadDoesntAsk(page, questions)
    await expect(comment(page, 'The green one')).toBeVisible()
  })

  test('editing a comment, and renaming the idea, ask before a reload until saved or cancelled', async ({ page }) => {
    const f = await seed('christmas')
    await quiet(f.people.sam)
    await open(page, f.people.sam, `/ideas/${f.ideas.scarfForPriya.id}`)
    const questions = answerLeaving(page)

    const mine = page.getByRole('article').filter({ has: page.getByText('Sam', { exact: true }) })
    await mine.getByRole('button', { name: 'Edit' }).click()
    // Opening the editor changes nothing yet.
    await expectReloadDoesntAsk(page, questions)
    await mine.getByRole('button', { name: 'Edit' }).click()
    await mine.getByRole('textbox', { name: 'Edit comment' }).fill('She likes green best')
    await expectReloadAsks(page, questions)
    await mine.getByRole('button', { name: 'Save' }).click()
    await expect(mine.getByRole('textbox', { name: 'Edit comment' })).toBeHidden()
    await expect(mine.getByText('She likes green best')).toBeVisible()
    await expectReloadDoesntAsk(page, questions)

    await page.getByRole('button', { name: 'More actions for Wool scarf' }).click()
    await page.locator('.idea-menu-list').getByRole('button', { name: 'Rename', exact: true }).click()
    await box(page, 'Idea title').fill('Wool scarf, green')
    await expectReloadAsks(page, questions)
    await box(page, 'Idea title').press('Escape')
    await expectReloadDoesntAsk(page, questions)
    expect(questions.asked).toEqual(['beforeunload', 'beforeunload'])
  })

  test('deleting the idea with a comment typed goes back to the event without asking', async ({ page }) => {
    const f = await seed('christmas')
    await quiet(f.people.alex)
    await open(page, f.people.alex, `/ideas/${f.ideas.scarfForPriya.id}`)
    const questions = answerLeaving(page)
    await box(page, 'Add a comment').fill('Never mind')
    await page.getByRole('button', { name: 'More actions for Wool scarf' }).click()
    await page.locator('.idea-menu-list').getByRole('button', { name: 'Delete' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click()
    await expect(page).toHaveURL(`/events/${f.eventId}`)
    expect(questions.asked).toEqual([])
  })
})

test.describe('the event page', { tag: '@leave-page' }, () => {
  test('an idea typed in the add box, or added and not yet answered, asks before a reload', async ({ page }) => {
    const f = await seed('christmas')
    await quiet(f.people.sam)
    await open(page, f.people.sam, `/events/${f.eventId}`)
    const questions = answerLeaving(page)
    const ruth = page.getByRole('article', { name: 'Ruth' })
    const add = box(page, 'Add an idea for Ruth')

    await add.fill('Slippers')
    await expectReloadAsks(page, questions)
    // The box empties at once, while the add is still on its way.
    const adding = await holdBack(page, '**/api/occurrences/*/ideas')
    await add.press('Enter')
    await expect(add).toHaveValue('')
    await adding.arrived
    await expectReloadAsks(page, questions)
    adding.release()
    await adding.answered
    await expect(ruth.getByRole('link', { name: 'Slippers', exact: true })).toBeVisible()
    await expectReloadDoesntAsk(page, questions)
    await expect(page.getByRole('article', { name: 'Ruth' }).getByRole('link', { name: 'Slippers', exact: true })).toBeVisible()
  })

  test('a wish-list rename being typed, or saving, asks before a reload', async ({ page }) => {
    const f = await seed('christmas')
    await quiet(f.people.priya)
    await open(page, f.people.priya, `/events/${f.eventId}`)
    const questions = answerLeaving(page)
    const wish = page.getByRole('region', { name: 'Your wish list' })
    await wish.getByRole('button', { name: 'More actions for Waterproof boots' }).click()
    await page.locator('.idea-menu-list').getByRole('button', { name: 'Rename', exact: true }).click()
    const title = wish.getByRole('textbox', { name: 'Idea title' })
    await title.fill('Red boots')
    await expectReloadAsks(page, questions)

    const renaming = await holdBack(page, '**/api/ideas/*', 'PATCH')
    await title.press('Enter')
    await renaming.arrived
    await expectReloadAsks(page, questions)
    renaming.release()
    await renaming.answered
    await expect(wish.getByRole('link', { name: 'Red boots', exact: true })).toBeVisible()
    await page.unrouteAll({ behavior: 'ignoreErrors' })
    await expectReloadDoesntAsk(page, questions)
  })

  test('a reorder that has not been answered asks before a reload', async ({ page }) => {
    const f = await seed('christmas')
    await quiet(f.people.priya)
    await open(page, f.people.priya, `/events/${f.eventId}`)
    const questions = answerLeaving(page)
    const wish = page.getByRole('region', { name: 'Your wish list' })
    const add = box(page, 'Add an idea for yourself')
    await add.fill('Hat')
    await add.press('Enter')
    await expect(wish.getByRole('link', { name: 'Hat', exact: true })).toBeVisible()

    const moving = await holdBack(page, '**/api/ideas/*/move')
    await wish.getByRole('button', { name: 'Reorder Hat' }).focus()
    const announced = page.locator('[id^="DndLiveRegion"]').first()
    await page.keyboard.press('Space')
    await expect(announced).toHaveText(/^Picked up Hat/)
    // dnd-kit starts listening for arrows a tick after the pick-up.
    await page.waitForTimeout(200)
    await page.keyboard.press('ArrowUp')
    await expect(announced).toHaveText(/^Hat is over Waterproof boots/)
    await page.keyboard.press('Space')
    await moving.arrived
    await expectReloadAsks(page, questions)
    moving.release()
    // The list shows the new order before the server answers, so wait for the answer itself.
    await moving.answered
    await expect.poll(() => wish.getByRole('listitem').getByRole('link').allTextContents()).toEqual(['Hat', 'Waterproof boots'])
    await expectReloadDoesntAsk(page, questions)
    await expect.poll(() => page.getByRole('region', { name: 'Your wish list' }).getByRole('listitem').getByRole('link').allTextContents()).toEqual([
      'Hat',
      'Waterproof boots',
    ])
  })

  test("someone's name being corrected, or someone being invited, asks before a reload", async ({ page }) => {
    const f = await seed('christmas')
    await quiet(f.people.alex)
    await open(page, f.people.alex, `/events/${f.eventId}`)
    const questions = answerLeaving(page)

    const panel = page.getByRole('region', { name: 'People' })
    await panel.getByText(/^People \(/).click()
    await panel.getByRole('button', { name: 'More actions for Zoe' }).click()
    await panel.getByRole('button', { name: 'Edit name' }).click()
    await expectReloadDoesntAsk(page, questions)

    await panel.getByText(/^People \(/).click()
    await panel.getByRole('button', { name: 'More actions for Zoe' }).click()
    await panel.getByRole('button', { name: 'Edit name' }).click()
    await panel.getByLabel('Name for Zoe').fill('Zoe Brown')
    await expectReloadAsks(page, questions)
    await panel.getByRole('button', { name: 'Save name' }).click()
    await expect(panel.getByRole('button', { name: 'More actions for Zoe Brown' })).toBeVisible()
    await expectReloadDoesntAsk(page, questions)

    await page.getByRole('button', { name: 'Invite someone' }).click()
    const dialog = page.getByRole('dialog', { name: 'Invite someone' })
    await dialog.getByLabel('Name').fill('Nora')
    await expectReloadAsks(page, questions)
    expect(questions.asked).toEqual(['beforeunload', 'beforeunload'])
  })
})

test.describe('creating an event', { tag: '@leave-page' }, () => {
  test('a half-made event asks before a reload or leaving it; creating it goes on without asking', async ({ page }) => {
    const f = await seed('christmas')
    await quiet(f.people.sam)
    await open(page, f.people.sam, '/events/new')
    const questions = answerLeaving(page)
    // An empty form has nothing to lose.
    await expectReloadDoesntAsk(page, questions)

    await page.getByLabel('Occasion').selectOption({ label: 'One-time event' })
    await page.getByLabel('Event name').fill('Office swap')
    await expectReloadAsks(page, questions)
    await page.getByRole('button', { name: /^Signed in as/ }).click()
    await page.getByRole('link', { name: 'Settings' }).click()
    await expect.poll(() => questions.asked).toEqual(['beforeunload', 'confirm'])
    await expect(page.getByLabel('Event name')).toHaveValue('Office swap')

    await page.getByLabel('Date').fill('2099-06-01')
    await page.getByRole('button', { name: 'Create event' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Office swap' })).toBeVisible()
    expect(questions.asked).toEqual(['beforeunload', 'confirm'])
  })
})

test.describe('settings', { tag: '@leave-page' }, () => {
  test('a new name or a chosen photo asks before a reload until saved', async ({ page }) => {
    const { people } = await seed('christmas')
    await signInAs(page, people.walt, '/settings')
    const questions = answerLeaving(page)
    const name = box(page, 'Name')
    await expect(name).toHaveValue('Walt')

    await name.fill('Walter')
    await expectReloadAsks(page, questions)
    await page.getByRole('button', { name: 'Save name' }).click()
    await expect(page.getByText('Name saved.')).toBeVisible()
    await expectReloadDoesntAsk(page, questions)

    await page.getByLabel('Choose a photo').setInputFiles(png('me.png'))
    await expectReloadAsks(page, questions)
    const saving = await holdBack(page, '**/object/upload/sign/**')
    await page.getByRole('button', { name: 'Save photo' }).click()
    await saving.arrived
    await expectReloadAsks(page, questions)
    saving.release()
    await saving.answered
    await expect(page.getByText('Photo saved.')).toBeVisible()
    await expectReloadDoesntAsk(page, questions)
    expect(questions.asked).toEqual(['beforeunload', 'beforeunload', 'beforeunload'])
  })

  test('a new password or email being typed asks before a reload', async ({ page }) => {
    const { people } = await seed('christmas')
    await signInAs(page, people.walt, '/settings')
    const token = await LoginToken.create({ personId: people.walt.id, purpose: 'sensitive', next: '/settings', now: new Date(), sentTo: people.walt.email! })
    await page.goto(`/settings?sensitive=${token}`)
    await expect(page.getByRole('heading', { name: 'Set a password' })).toBeVisible()
    const questions = answerLeaving(page)

    await page.getByLabel('New password').fill('a long password')
    await expectReloadAsks(page, questions)
    await page.getByLabel('New password').fill('')
    await page.getByLabel('New email address').fill('walter@example.test')
    await expectReloadAsks(page, questions)
    expect(questions.asked).toEqual(['beforeunload', 'beforeunload'])
  })

  test('signing out with a draft open asks first, and staying keeps it', async ({ page }) => {
    const { people } = await seed('christmas')
    await signInAs(page, people.walt, '/settings')
    const questions = answerLeaving(page)
    await box(page, 'Name').fill('Walter')
    await page.getByRole('button', { name: /^Signed in as/ }).click()
    await page.getByRole('button', { name: 'Sign out' }).click()
    await expect.poll(() => questions.asked).toEqual(['confirm'])
    await expect(box(page, 'Name')).toHaveValue('Walter')
    await expect(page).toHaveURL('/settings')

    questions.answer = 'leave'
    // The menu is still open.
    await page.getByRole('button', { name: 'Sign out' }).click()
    await expect(page).toHaveURL(/\/sign-in/)
    expect(questions.asked).toEqual(['confirm', 'confirm'])
  })
})
