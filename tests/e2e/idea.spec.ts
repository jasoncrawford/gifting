import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { sql } from '../../server/db.js'
import { expectAccessible, expectNoHorizontalScroll, resetRateLimits, seed, signInAs } from './helpers.js'
import type { FixturePerson } from '../server/helpers/fixtures.js'

const VIEWPORTS = [
  { label: 'desktop', size: { width: 1280, height: 900 } },
  { label: '360px', size: { width: 360, height: 740 } },
]
const OWN_EXPLAINER = "Priya can see this idea and Priya's notes, but not the comments or the decision."
const OTHER_EXPLAINER = "Priya can't see this idea or anything on this page."
const BLOCKED = "Can't see these comments"
const RECIPIENT_DELETE =
  "Delete this for everyone? Use this for mistakes. If you just don't want it anymore, choose 'I changed my mind' so the group knows."
const GROUP_DELETE =
  "Delete this idea and its comments for everyone? Use this for mistakes or junk. If you've decided against it, mark it No instead."
// A 1x1 transparent PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)
const png = (name: string) => ({ name, mimeType: 'image/png', buffer: PNG })

test.beforeEach(async () => {
  await resetRateLimits()
})

// Nobody here should be asked for a photo unless the test is about that.
async function quiet(...people: FixturePerson[]) {
  await sql`update people set photo_prompted_at = now() where id in ${sql(people.map((p) => p.id))}`
}

async function open(page: Page, who: FixturePerson, id: string) {
  await signInAs(page, who, `/ideas/${id}`)
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
}

// Deleting an idea is behind the small menu beside its other actions.
const ideaMenu = (page: Page, title: string) => page.getByRole('button', { name: `More actions for ${title}` })
const menuDelete = (page: Page) => page.locator('.idea-menu-list').getByRole('button', { name: 'Delete' })
// What the menu offers, opened and closed again.
async function menuItems(page: Page, title: string): Promise<string[]> {
  await ideaMenu(page, title).click()
  const items = await page.locator('.idea-menu-list').getByRole('button').allTextContents()
  await page.keyboard.press('Escape')
  return items
}
// Opens the menu and chooses one of its items.
async function choose(page: Page, title: string, item: string) {
  await ideaMenu(page, title).click()
  await page.locator('.idea-menu-list').getByRole('button', { name: item, exact: true }).click()
}
async function deleteIdea(page: Page, title: string) {
  await ideaMenu(page, title).click()
  await menuDelete(page).click()
}

const region = (page: Page, name: string) => page.getByRole('region', { name })
const comment = (page: Page, text: string | RegExp) => page.getByRole('article').filter({ hasText: text })
const box = (page: Page, label: string) => page.getByRole('textbox', { name: label })
const top = (page: Page, name: string) => region(page, name).evaluate((el) => el.getBoundingClientRect().top)

async function post(page: Page, label: string, button: string, text: string) {
  await box(page, label).fill(text)
  await page.getByRole('button', { name: button }).click()
}

for (const { label, size } of VIEWPORTS) {
  test.describe(label, () => {
    test.use({ viewport: size })

    test("Sam on Priya's own idea sees one explainer, her notes above the comments, and the decision panel", async ({ page }) => {
      const f = await seed('christmas')
      await quiet(f.people.sam)
      await open(page, f.people.sam, f.ideas.bootsForPriya.id)

      await expect(page.getByRole('heading', { level: 1, name: 'Waterproof boots' })).toBeVisible()
      await expect(page.getByText("For Priya, Priya's own idea")).toBeVisible()
      await expect(page.getByRole('link', { name: 'Back to Christmas' })).toHaveAttribute('href', `/events/${f.eventId}`)
      // One explainer on the page, never several.
      await expect(page.getByText(OWN_EXPLAINER)).toBeVisible()
      await expect(page.locator('.idea-explainer')).toHaveCount(1)

      // Her notes first, then everyone's comments.
      await expect(region(page, "Priya's notes").getByText('Size 8, any dark colour is fine.')).toBeVisible()
      await expect(region(page, 'Comments').getByText('Checking the sales.')).toBeVisible()
      await expect(region(page, 'Comments').getByText('I will get these.')).toBeVisible()
      await expect(region(page, 'Comments').getByText('Size 8, any dark colour is fine.')).toHaveCount(0)
      expect(await top(page, "Priya's notes")).toBeLessThan(await top(page, 'Comments'))
      // Others can't add to her notes; they comment in their own thread.
      await expect(box(page, 'Add a note')).toHaveCount(0)
      await expect(box(page, 'Add a comment')).toBeVisible()

      // The decision is part of the idea's details, above the conversation, at every size.
      const decision = region(page, 'Decision')
      const [d, c] = await Promise.all([decision.boundingBox(), region(page, "Priya's notes").boundingBox()])
      expect(d!.y + d!.height).toBeLessThanOrEqual(c!.y + 1)
      await expect(decision.getByRole('button', { name: 'Yes', exact: true })).toHaveAttribute('aria-pressed', 'true')
      // Said once: the chosen choice and giver, not again in words.
      await expect(decision.getByRole('group', { name: "Who's giving it?" }).getByRole('button', { name: 'Sam' })).toHaveAttribute('aria-pressed', 'true')
      await expect(decision.getByText(/Yes, from/)).toHaveCount(0)
      await expectNoHorizontalScroll(page)
      await expectAccessible(page)
    })

    test('the digest\'s Reply link puts the keyboard in the box for a comment, or a note for the recipient', async ({ page }) => {
      const f = await seed('christmas')
      await quiet(f.people.sam, f.people.priya)
      await signInAs(page, f.people.sam, `/ideas/${f.ideas.bootsForPriya.id}#reply`)
      await expect(box(page, 'Add a comment')).toBeFocused()
      await expect(box(page, 'Add a comment')).toBeInViewport()
      // Priya's own idea: her notes.
      await signInAs(page, f.people.priya, `/ideas/${f.ideas.bootsForPriya.id}#reply`)
      await expect(box(page, 'Add a note')).toBeFocused()
      // Without the fragment nothing takes focus.
      await signInAs(page, f.people.sam, `/ideas/${f.ideas.bootsForPriya.id}`)
      await expect(page.getByRole('heading', { level: 1, name: 'Waterproof boots' })).toBeVisible()
      await expect(box(page, 'Add a comment')).not.toBeFocused()
      // A past event has no box, so the link just opens the page.
      await sql`update occurrences set date = '2025-12-25' where event_id = ${f.eventId}`
      await signInAs(page, f.people.sam, `/ideas/${f.ideas.bootsForPriya.id}#reply`)
      await expect(page.getByRole('heading', { level: 1, name: 'Waterproof boots' })).toBeVisible()
      await expect(box(page, 'Add a comment')).toHaveCount(0)
    })

    test('Priya on her own idea sees her title, notes and note box, and nothing hidden from her', async ({ page }) => {
      const f = await seed('christmas')
      await quiet(f.people.priya)
      const requests: string[] = []
      page.on('request', (r) => requests.push(new URL(r.url()).pathname))
      await open(page, f.people.priya, f.ideas.bootsForPriya.id)

      await expect(page.getByRole('heading', { level: 1, name: 'Waterproof boots' })).toBeVisible()
      await expect(region(page, 'Your notes').getByText('Size 8, any dark colour is fine.')).toBeVisible()
      await expect(box(page, 'Add a note')).toBeVisible()
      await expect(page.getByRole('button', { name: 'Add note' })).toBeVisible()
      expect(await menuItems(page, 'Waterproof boots')).toEqual(['Rename', 'I changed my mind', 'Delete'])
      await expect(page.getByText(OWN_EXPLAINER)).toHaveCount(0)
      await expect(page.locator('.idea-explainer')).toHaveCount(0)
      // Neither are they in what she is told when a note can't be posted.
      await box(page, 'Add a note').fill('x'.repeat(10_001))
      await page.getByRole('button', { name: 'Add note' }).click()
      await expect(page.getByRole('alert')).toContainText('Keep it to 10,000 characters or fewer.')
      await box(page, 'Add a note').fill('')
      await page.locator('input[type="file"]').setInputFiles(Array.from({ length: 11 }, (_, i) => png(`p${i}.png`)))
      await expect(page.getByText('Add up to 10 photos.', { exact: true })).toBeVisible()
      await expect(page.getByRole('list', { name: 'Photos to post' }).getByRole('listitem')).toHaveCount(10)
      // Others' words and the decision aren't in what she is given, as text, markup or requests.
      const main = page.getByRole('main')
      const text = await main.innerText()
      const html = await main.innerHTML()
      for (const word of [/comments?/i, /decision/i, /email me/i, /giv(er|ing)/i, /considering/i, /Alex|Sam/]) {
        expect(text).not.toMatch(word)
        expect(html).not.toMatch(word)
      }
      expect(await page.content()).not.toContain('Checking the sales.')
      expect(requests.filter((p) => p.includes('/subscription'))).toEqual([])
      await expectNoHorizontalScroll(page)
      await expectAccessible(page)
    })

    test('long addresses in comments wrap instead of scrolling the page', async ({ page }) => {
      const f = await seed('christmas')
      await quiet(f.people.sam)
      const long = `https://shop.example/${'a'.repeat(300)}`
      await sql`insert into comments (idea_id, author_id, body) values (${f.ideas.scarfForPriya.id}, ${f.people.alex.id}, ${long})`
      await open(page, f.people.sam, f.ideas.scarfForPriya.id)
      await expect(page.getByRole('link', { name: long })).toBeVisible()
      await expectNoHorizontalScroll(page)
    })
  })
}

test("Sam on another person's idea sees the other explainer, and Alex can delete it where Sam can't", async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam, f.people.alex)
  await open(page, f.people.sam, f.ideas.scarfForPriya.id)
  await expect(page.getByText(OTHER_EXPLAINER)).toBeVisible()
  await expect(page.locator('.idea-explainer')).toHaveCount(1)
  await expect(page.getByText("For Priya, suggested by Alex")).toBeVisible()
  await expect(page.getByText(/Priya's notes/)).toHaveCount(0)
  await expect(region(page, 'Comments').getByText('The grey one from that shop on Main Street.')).toBeVisible()
  // Sam can rename it, but only its suggester can delete it, and only its recipient can change their mind.
  expect(await menuItems(page, 'Wool scarf')).toEqual(['Rename'])
  await expectAccessible(page)

  await open(page, f.people.alex, f.ideas.scarfForPriya.id)
  await expect(page.getByText("For Priya, suggested by you")).toBeVisible()
  expect(await menuItems(page, 'Wool scarf')).toEqual(['Rename', 'Delete'])
})

test("Priya gets the standard not-found page for an idea hidden from her, the same as for an unknown one", async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.priya)
  await signInAs(page, f.people.priya, `/ideas/${f.ideas.scarfForPriya.id}`)
  const heading = page.getByRole('heading', { name: "We can't find that page" })
  await expect(heading).toBeVisible()
  const hidden = await page.getByRole('main').innerHTML()
  await page.goto(`/ideas/${randomUUID()}`)
  await expect(heading).toBeVisible()
  expect(await page.getByRole('main').innerHTML()).toBe(hidden)
  await page.goto('/ideas/not-an-id')
  await expect(heading).toBeVisible()
  await expectAccessible(page)
})

test('the decision panel: Yes reveals givers, a choice reads "Yes, from Ruth", and leaving Yes clears them', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam)
  await open(page, f.people.sam, f.ideas.bootsForPriya.id)
  const decision = region(page, 'Decision')
  const givers = decision.getByRole('group', { name: "Who's giving it?" })
  // Everyone taking part except Priya. Zoe doesn't take part.
  await expect(givers.getByRole('button')).toHaveCount(7)
  expect(await givers.getByRole('button').allTextContents()).toEqual(expect.arrayContaining(['Alex', 'Dana', 'Mei', 'Raj', 'Ruth', 'Sam', 'Walt']))
  await expect(givers.getByRole('button', { name: 'Sam' })).toHaveAttribute('aria-pressed', 'true')

  await givers.getByRole('button', { name: 'Sam' }).click()
  await expect(givers.getByRole('button', { name: 'Sam' })).toHaveAttribute('aria-pressed', 'false')
  await givers.getByRole('button', { name: 'Ruth' }).click()
  await expect(givers.getByRole('button', { pressed: true })).toHaveText(['Ruth'])
  const saved = () => sql`select person_id from idea_givers where idea_id = ${f.ideas.bootsForPriya.id}`
  await expect.poll(async () => (await saved()).map((r) => r.person_id)).toEqual([f.people.ruth.id])
  await page.reload()
  await expect(givers.getByRole('button', { pressed: true })).toHaveText(['Ruth'])

  await decision.getByRole('button', { name: 'No', exact: true }).click()
  await expect(decision.getByRole('button', { name: 'No', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(decision.getByText("Who's giving it?")).toHaveCount(0)
  await expect(decision.getByText(/from/)).toHaveCount(0)
  await expect.poll(async () => (await sql`select count(*)::int as n from idea_givers where idea_id = ${f.ideas.bootsForPriya.id}`)[0].n).toBe(0)

  // Back to Yes: nobody is picked until someone is chosen.
  await decision.getByRole('button', { name: 'Yes', exact: true }).click()
  await expect(givers.getByRole('button', { pressed: true })).toHaveCount(0)
  await givers.getByRole('button', { name: 'Walt' }).click()
  await givers.getByRole('button', { name: 'Dana' }).click()
  await expect(givers.getByRole('button', { name: 'Walt' })).toHaveAttribute('aria-pressed', 'true')
  await expect(givers.getByRole('button', { name: 'Dana' })).toHaveAttribute('aria-pressed', 'true')
  await decision.getByRole('button', { name: 'Considering' }).click()
  await expect(decision.getByRole('button', { name: 'Considering' })).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(async () => (await sql`select decision from ideas where id = ${f.ideas.bootsForPriya.id}`)[0].decision).toBe('considering')
  await page.reload()
  await expect(decision.getByRole('button', { name: 'Considering' })).toHaveAttribute('aria-pressed', 'true')
  expect((await sql`select count(*)::int as n from idea_givers where idea_id = ${f.ideas.bootsForPriya.id}`)[0].n).toBe(0)

  // The event page sees the same thing.
  await page.goto(`/events/${f.eventId}`)
  await expect(page.getByRole('button', { name: /Decision for Waterproof boots: Considering/ })).toBeVisible()
  await expectAccessible(page)
})

test('a decision that fails to save is put back, and says so', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam)
  await open(page, f.people.sam, f.ideas.bootsForPriya.id)
  await page.route('**/api/ideas/*/decision', (route) => route.fulfill({ status: 500, json: { error: 'Nope' } }))
  const decision = region(page, 'Decision')
  await decision.getByRole('button', { name: 'No', exact: true }).click()
  await expect(decision.getByRole('alert')).toHaveText(/We couldn't save that decision/)
  await expect(decision.getByRole('button', { name: 'Yes', exact: true })).toHaveAttribute('aria-pressed', 'true')
})

test('the subscription toggle saves, and is disabled with a note when all email is off', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam)
  await open(page, f.people.sam, f.ideas.bootsForPriya.id)
  const toggle = page.getByRole('checkbox', { name: 'Email me new comments' })
  await expect(toggle).not.toBeChecked()
  await toggle.check()
  await expect.poll(async () => (await sql`select state from idea_subscriptions where idea_id = ${f.ideas.bootsForPriya.id} and person_id = ${f.people.sam.id}`)[0]?.state).toBe('on')
  await page.reload()
  await expect(toggle).toBeChecked()
  await toggle.uncheck()
  await expect.poll(async () => (await sql`select state from idea_subscriptions where idea_id = ${f.ideas.bootsForPriya.id} and person_id = ${f.people.sam.id}`)[0]?.state).toBe('off')
  await page.reload()
  await expect(toggle).not.toBeChecked()

  await sql`update people set all_email_off = true where id = ${f.people.sam.id}`
  await page.reload()
  await expect(toggle).toBeDisabled()
  await expect(page.getByText(/Your email is turned off in settings/)).toBeVisible()
  await expectAccessible(page)
})

test('posting a comment adds it to the thread and clears the box', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam)
  await open(page, f.people.sam, f.ideas.scarfForPriya.id)
  await post(page, 'Add a comment', 'Post comment', 'Looks good to me')
  await expect(comment(page, 'Looks good to me')).toBeVisible()
  await expect(comment(page, 'Looks good to me').getByText('Sam')).toBeVisible()
  await expect(box(page, 'Add a comment')).toHaveValue('')
  await expect(box(page, 'Add a comment')).toBeFocused()
  // Nothing to post: the button says so instead of sending an empty comment.
  await expect(page.getByRole('button', { name: 'Post comment' })).toBeDisabled()
  await page.goto(`/events/${f.eventId}`)
  const scarf = page.getByRole('listitem').filter({ has: page.getByRole('link', { name: 'Wool scarf', exact: true }) })
  await expect(scarf.getByText('3 comments')).toBeVisible()
})

test('typing @Pri lists Priya greyed out with the reason and cannot select her; @Ru selects Ruth', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam)
  await open(page, f.people.sam, f.ideas.bootsForPriya.id)
  const input = box(page, 'Add a comment')
  const menu = page.getByRole('listbox', { name: 'People to tag' })

  await input.pressSequentially('Thanks @Pri')
  await expect(menu).toBeVisible()
  const priya = menu.getByRole('option', { name: /Priya/ })
  await expect(priya).toHaveAttribute('aria-disabled', 'true')
  await expect(priya).toContainText(BLOCKED)
  // Floating over the box, so nothing on the page moves.
  await expect(menu).toHaveCSS('position', 'absolute')
  await expectAccessible(page)
  await priya.click({ force: true })
  await expect(input).toHaveValue('Thanks @Pri')
  await input.press('Enter')
  await expect(input).toHaveValue('Thanks @Pri\n')

  // Ruth can be chosen with the mouse or the keyboard.
  await input.fill('')
  await input.pressSequentially('@Ru')
  await expect(menu.getByRole('option')).toHaveCount(1)
  await expect(input).toHaveAttribute('aria-activedescendant', (await menu.getByRole('option').getAttribute('id'))!)
  await input.press('Enter')
  await expect(input).toHaveValue('@Ruth ')
  await expect(menu).toHaveCount(0)
  await input.pressSequentially('can you look?')

  const sent = page.waitForRequest((r) => r.method() === 'POST' && /\/api\/ideas\/[^/]+\/comments$/.test(r.url()))
  await page.getByRole('button', { name: 'Post comment' }).click()
  expect((await sent).postDataJSON()).toMatchObject({ body: '@Ruth can you look?', taggedIds: [f.people.ruth.id] })
  await expect(comment(page, '@Ruth can you look?')).toBeVisible()
})

test('the mention list works from the keyboard: arrows move, Enter picks, Escape closes', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam)
  await open(page, f.people.sam, f.ideas.bootsForPriya.id)
  const input = box(page, 'Add a comment')
  const menu = page.getByRole('listbox', { name: 'People to tag' })

  await input.pressSequentially('@')
  await expect(menu).toBeVisible()
  const options = menu.getByRole('option')
  // Everyone but Sam himself; Priya is there, struck through.
  await expect(options).toHaveCount(7)
  const ids = await options.evaluateAll((els) => els.map((e) => e.id))
  const active = () => input.getAttribute('aria-activedescendant')
  const first = await active()
  expect(ids).toContain(first)
  await input.press('ArrowDown')
  const second = await active()
  expect(second).not.toBe(first)
  await expect(menu.locator(`[id="${second}"]`)).toHaveAttribute('aria-selected', 'true')
  await input.press('ArrowUp')
  expect(await active()).toBe(first)
  // Arrows stop at the ends instead of leaving the list.
  await input.press('ArrowUp')
  expect(await active()).toBe(first)

  await input.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(input).toHaveValue('@')
  await expect(input).toBeFocused()
  // Typing again opens it; Enter then picks whoever is active.
  await input.pressSequentially('W')
  await expect(menu.getByRole('option')).toHaveCount(1)
  await input.press('Enter')
  await expect(input).toHaveValue('@Walt ')
  expect(await input.getAttribute('aria-activedescendant')).toBeNull()
})

for (const { who, label, field } of [
  { who: 'sam', label: 'a comment', field: 'Add a comment' },
  { who: 'priya', label: 'a note', field: 'Add a note' },
] as const) {
  test(`the full list of people keeps the active option in view and passes the accessibility check, for ${label}`, async ({ page }) => {
    const f = await seed('christmas')
    await quiet(f.people[who])
    await open(page, f.people[who], f.ideas.bootsForPriya.id)
    const input = box(page, field)
    const menu = page.getByRole('listbox', { name: 'People to tag' })
    await input.pressSequentially('@')
    const options = menu.getByRole('option')
    await expect(options).toHaveCount(7)
    // Taller than the list: it scrolls, and a keyboard user who can't see a row can't choose it.
    expect(await menu.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)
    await expectAccessible(page)
    for (let step = 0; step < 6; step++) {
      await input.press('ArrowDown')
      const inside = await menu.evaluate((el) => {
        const row = document.getElementById(el.closest('.composer')!.querySelector('textarea')!.getAttribute('aria-activedescendant')!)!
        const [a, b] = [row.getBoundingClientRect(), el.getBoundingClientRect()]
        return a.top >= b.top - 1 && a.bottom <= b.bottom + 1
      })
      expect(inside).toBe(true)
    }
    // And back to the top.
    for (let step = 0; step < 6; step++) await input.press('ArrowUp')
    expect(await menu.evaluate((el) => el.scrollTop)).toBe(0)
    await expectAccessible(page)
  })
}

test('removing the @Name text drops the tag; a name typed without picking is not a tag', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam)
  await open(page, f.people.sam, f.ideas.scarfForPriya.id)
  const input = box(page, 'Add a comment')
  await input.pressSequentially('@Ru')
  await input.press('Enter')
  await input.fill('hello Ruth, and @Walt too')
  const sent = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/comments'))
  await page.getByRole('button', { name: 'Post comment' }).click()
  expect((await sent).postDataJSON()).toMatchObject({ body: 'hello Ruth, and @Walt too', taggedIds: [] })
})

test('a picked name counts as a tag only as a whole word: @Ruthless is not @Ruth', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam)
  await open(page, f.people.sam, f.ideas.scarfForPriya.id)
  const input = box(page, 'Add a comment')
  const tagsSent = async (text: string) => {
    await input.pressSequentially('@Ru')
    await input.press('Enter')
    await input.fill(text)
    const sent = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/comments'))
    await page.getByRole('button', { name: 'Post comment' }).click()
    return (await sent).postDataJSON().taggedIds
  }
  expect(await tagsSent('so @Ruthless of them')).toEqual([])
  await expect(comment(page, 'so @Ruthless of them')).toBeVisible()
  expect(await tagsSent('thanks (@Ruth), and @Ruth.')).toEqual([f.people.ruth.id])
})

test('links in comments are clickable with rel set, and markup shows as text', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam)
  await open(page, f.people.sam, f.ideas.scarfForPriya.id)
  const body = 'See https://shop.example/scarf?size=8, <b>bold</b> javascript:alert(1) and http://a.example/x.'
  await post(page, 'Add a comment', 'Post comment', body)
  const bubble = comment(page, 'bold')
  await expect(bubble).toBeVisible()

  const link = bubble.getByRole('link', { name: 'https://shop.example/scarf?size=8' })
  await expect(link).toHaveAttribute('href', 'https://shop.example/scarf?size=8')
  await expect(link).toHaveAttribute('target', '_blank')
  expect(await link.getAttribute('rel')).toMatch(/noopener/)
  expect(await link.getAttribute('rel')).toMatch(/nofollow/)
  await expect(bubble.getByRole('link', { name: 'http://a.example/x' })).toHaveAttribute('href', 'http://a.example/x')
  await expect(bubble.getByRole('link')).toHaveCount(2)
  await expect(bubble.getByText('<b>bold</b>')).toBeVisible()
  await expect(bubble.locator('b')).toHaveCount(0)
  await expect(bubble).toContainText('javascript:alert(1) and')
  await expect(bubble).toContainText(', <b>bold</b>')
  // The punctuation after an address is outside the link.
  expect(await bubble.getByRole('link').first().innerText()).toBe('https://shop.example/scarf?size=8')
  await page.reload()
  await expect(comment(page, 'bold').getByRole('link')).toHaveCount(2)
  await expectAccessible(page)
})

test('a photo is uploaded, posted, shown in the thread, and can be taken off before posting', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam)
  await open(page, f.people.sam, f.ideas.scarfForPriya.id)
  const files = page.locator('input[type="file"]')
  const calls: string[] = []
  page.on('request', (r) => {
    if (r.method() !== 'GET' && r.url().match(/\/api\/uploads|\/object\/upload\/sign\/|\/comments$/)) calls.push(`${r.method()} ${new URL(r.url()).pathname.replace(/\/[0-9a-f-]{36}.*/, '')}`)
  })

  await files.setInputFiles([png('green.png'), png('grey.png')])
  const thumbs = page.getByRole('list', { name: 'Photos to post' })
  await expect(thumbs.getByRole('listitem')).toHaveCount(2)
  await page.getByRole('button', { name: 'Remove grey.png' }).click()
  await expect(thumbs.getByRole('listitem')).toHaveCount(1)
  expect(calls).toEqual([])

  await box(page, 'Add a comment').fill('The green one')
  await page.getByRole('button', { name: 'Post comment' }).click()
  const bubble = comment(page, 'The green one')
  await expect(bubble.getByRole('img', { name: 'Photo from Sam' })).toBeVisible()
  await expect.poll(() => bubble.getByRole('img', { name: 'Photo from Sam' }).evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0)
  await expect(thumbs).toHaveCount(0)
  expect(calls.map((c) => c.split(' ')[0])).toEqual(['POST', 'PUT', 'POST'])
  const [row] = await sql`select count(*)::int as n from comment_images ci join comments c on c.id = ci.comment_id where c.idea_id = ${f.ideas.scarfForPriya.id}`
  expect(row.n).toBe(1)

  // A photo alone is a comment.
  await files.setInputFiles(png('only.png'))
  await page.getByRole('button', { name: 'Post comment' }).click()
  await expect(page.getByRole('img', { name: 'Photo from Sam' })).toHaveCount(2)
  await expectAccessible(page)
})

test('photos must be JPEG, PNG, WebP or GIF, up to 10 MB, and ten at most', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam)
  await open(page, f.people.sam, f.ideas.scarfForPriya.id)
  const files = page.locator('input[type="file"]')
  const thumbs = page.getByRole('list', { name: 'Photos to post' }).getByRole('listitem')

  await files.setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hi') })
  await expect(page.getByRole('alert')).toHaveText('Photos can be JPEG, PNG, WebP or GIF.')
  await expect(thumbs).toHaveCount(0)
  await files.setInputFiles({ name: 'big.png', mimeType: 'image/png', buffer: Buffer.alloc(10 * 1024 * 1024 + 1) })
  await expect(page.getByRole('alert')).toHaveText('Photos can be up to 10 MB.')
  await expect(thumbs).toHaveCount(0)

  await files.setInputFiles(Array.from({ length: 11 }, (_, i) => png(`p${i}.png`)))
  await expect(page.getByRole('alert')).toHaveText('Add up to 10 photos.')
  await expect(thumbs).toHaveCount(10)
  await page.getByRole('button', { name: 'Remove p0.png' }).click()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expectAccessible(page)
})

test('a failed post keeps the text and photos, says so plainly, and retries', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam)
  await open(page, f.people.sam, f.ideas.scarfForPriya.id)
  let failures = 1
  await page.route('**/api/ideas/*/comments', (route) =>
    route.request().method() === 'POST' && failures-- > 0 ? route.fulfill({ status: 500, json: { error: 'Nope' } }) : route.continue(),
  )
  await page.locator('input[type="file"]').setInputFiles(png('a.png'))
  await box(page, 'Add a comment').fill('Do not lose me')
  await page.getByRole('button', { name: 'Post comment' }).click()
  const alert = page.getByRole('alert').filter({ hasText: /We couldn't post that/ })
  await expect(alert).toBeVisible()
  await expect(box(page, 'Add a comment')).toHaveValue('Do not lose me')
  await expect(page.getByRole('button', { name: 'Remove a.png' })).toBeVisible()
  await expect(comment(page, 'Do not lose me')).toHaveCount(0)
  await expectAccessible(page)
  await alert.getByRole('button', { name: 'Try again' }).click()
  await expect(comment(page, 'Do not lose me').getByRole('img', { name: 'Photo from Sam' })).toBeVisible()
  await expect(box(page, 'Add a comment')).toHaveValue('')
  await expect(alert).toHaveCount(0)
})

test('a failed photo upload keeps the text too', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam)
  await open(page, f.people.sam, f.ideas.scarfForPriya.id)
  let failures = 1
  await page.route('**/api/uploads', (route) => (failures-- > 0 ? route.fulfill({ status: 500, json: { error: 'Nope' } }) : route.continue()))
  await page.locator('input[type="file"]').setInputFiles(png('a.png'))
  await box(page, 'Add a comment').fill('Still here')
  await page.getByRole('button', { name: 'Post comment' }).click()
  await expect(page.getByRole('alert').filter({ hasText: /We couldn't post that/ })).toBeVisible()
  await expect(box(page, 'Add a comment')).toHaveValue('Still here')
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(comment(page, 'Still here').getByRole('img', { name: 'Photo from Sam' })).toBeVisible()
})

test('Priya adds a note with a photo and tags, and sees it in her notes', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.priya)
  await open(page, f.people.priya, f.ideas.bootsForPriya.id)
  const input = box(page, 'Add a note')
  await input.pressSequentially('The dark green, ask @Ru')
  await expect(page.getByRole('listbox', { name: 'People to tag' }).getByRole('option')).toHaveCount(1)
  await input.press('Enter')
  await page.locator('input[type="file"]').setInputFiles(png('boots.png'))
  await page.getByRole('button', { name: 'Add note' }).click()
  const note = comment(page, 'The dark green, ask @Ruth')
  await expect(note.getByRole('img', { name: 'Photo from Priya' })).toBeVisible()
  await expect(region(page, 'Your notes')).toContainText('Size 8, any dark colour is fine.')
  expect(await sql`select count(*)::int as n from comment_tags`.then((r) => r[0].n)).toBeGreaterThanOrEqual(1)
  expect(await page.getByRole('main').innerText()).not.toMatch(/comment|decision/i)
})

test('a draft survives the idea being deleted: Post says so, with the text still there to copy', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam)
  await open(page, f.people.sam, f.ideas.scarfForPriya.id)
  await box(page, 'Add a comment').fill('Half of a long thought')
  await sql`delete from ideas where id = ${f.ideas.scarfForPriya.id}`
  await page.getByRole('button', { name: 'Post comment' }).click()

  const gone = page.getByRole('alert').filter({ hasText: 'This idea was deleted' })
  await expect(gone).toBeVisible()
  await expect(gone.getByRole('link', { name: 'Back to Christmas' })).toHaveAttribute('href', `/events/${f.eventId}`)
  const draft = box(page, 'Add a comment')
  await expect(draft).toBeVisible()
  await expect(draft).toHaveValue('Half of a long thought')
  await expect(page.getByRole('button', { name: 'Post comment' })).toHaveCount(0)
  // The thread failing to load is the same news, so it is not said again.
  await page.waitForLoadState('networkidle')
  await expect(page.getByRole('alert')).toHaveCount(1)
  // Selectable: the text can be selected and copied.
  await draft.click()
  await page.keyboard.press('ControlOrMeta+a')
  expect(await draft.evaluate((el: HTMLTextAreaElement) => el.value.slice(el.selectionStart, el.selectionEnd))).toBe('Half of a long thought')
  await expectNoHorizontalScroll(page)
  await expectAccessible(page)
  await gone.getByRole('link', { name: 'Back to Christmas' }).click()
  await expect(page).toHaveURL(`/events/${f.eventId}`)
})

test('the same when the page finds out another way, and with no draft it is the not-found page', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam)
  await open(page, f.people.sam, f.ideas.scarfForPriya.id)
  await box(page, 'Add a comment').fill('Typing away')
  await sql`delete from ideas where id = ${f.ideas.scarfForPriya.id}`
  // Changing the decision makes the page ask again.
  await region(page, 'Decision').getByRole('button', { name: 'No', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: 'This idea was deleted' })).toBeVisible()
  await expect(box(page, 'Add a comment')).toHaveValue('Typing away')
  await page.waitForLoadState('networkidle')
  await expect(page.getByRole('alert')).toHaveCount(1)

  const g = await seed('christmas')
  await quiet(g.people.sam)
  await open(page, g.people.sam, g.ideas.scarfForPriya.id)
  await sql`delete from ideas where id = ${g.ideas.scarfForPriya.id}`
  await region(page, 'Decision').getByRole('button', { name: 'No', exact: true }).click()
  await expect(page.getByRole('heading', { name: "We can't find that page" })).toBeVisible()
})

test('posting a comment never asks for a photo here, where it could be read as a photo of the idea', async ({ page }) => {
  const f = await seed('christmas')
  await open(page, f.people.sam, f.ideas.scarfForPriya.id)
  await post(page, 'Add a comment', 'Post comment', 'First one')
  await expect(comment(page, 'First one')).toBeVisible()
  await expect(region(page, 'Add a photo')).toHaveCount(0)
})

test('renaming is inline, refuses a blank title, and keeps the keyboard where it was', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam, f.people.priya)
  await open(page, f.people.sam, f.ideas.scarfForPriya.id)
  const menu = ideaMenu(page, 'Wool scarf')
  await choose(page, 'Wool scarf', 'Rename')
  const title = box(page, 'Idea title')
  await expect(title).toBeFocused()
  // The box takes the title's place.
  await expect(page.getByRole('heading', { level: 1 })).toHaveCount(0)
  await expect(title).toHaveValue('Wool scarf')
  await title.fill('   ')
  await title.press('Enter')
  await expect(page.getByRole('alert')).toHaveText('Enter a title.')
  await expect(title).toBeFocused()
  await title.press('Escape')
  await expect(title).toHaveCount(0)
  await expect(menu).toBeFocused()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Wool scarf')

  await choose(page, 'Wool scarf', 'Rename')
  await title.fill('Green wool scarf')
  await title.press('Enter')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Green wool scarf')
  await expect(ideaMenu(page, 'Green wool scarf')).toBeFocused()
  await page.reload()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Green wool scarf')
  await page.goto(`/events/${f.eventId}`)
  await expect(page.getByRole('link', { name: 'Green wool scarf' })).toBeVisible()

  // Priya renames her own.
  await open(page, f.people.priya, f.ideas.bootsForPriya.id)
  await choose(page, 'Waterproof boots', 'Rename')
  await box(page, 'Idea title').fill('Hiking boots')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Hiking boots')
  await expectAccessible(page)
})

test('the pencil beside the title renames it too, and the keyboard comes back to the pencil', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam, f.people.priya)
  await open(page, f.people.sam, f.ideas.scarfForPriya.id)
  const pencil = page.getByRole('button', { name: 'Rename Wool scarf' })
  await pencil.click()
  const title = box(page, 'Idea title')
  await expect(title).toBeFocused()
  await title.press('Escape')
  await expect(pencil).toBeFocused()

  await pencil.click()
  await title.fill('Red wool scarf')
  await title.press('Enter')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Red wool scarf')
  await expect(page.getByRole('button', { name: 'Rename Red wool scarf' })).toBeFocused()

  // No pencil where renaming isn't allowed: Priya's own idea, seen by the group.
  await open(page, f.people.sam, f.ideas.bootsForPriya.id)
  await expect(page.getByRole('button', { name: /^Rename/ })).toHaveCount(0)
  await expectAccessible(page)
})

test('Priya changes her mind and puts it back; the group sees the tag; deleting asks in her words', async ({ page, browser }) => {
  const f = await seed('christmas')
  await quiet(f.people.priya, f.people.sam)
  await open(page, f.people.priya, f.ideas.bootsForPriya.id)
  await choose(page, 'Waterproof boots', 'I changed my mind')
  await expect(ideaMenu(page, 'Waterproof boots')).toBeFocused()
  await expect(page.getByText('You changed your mind')).toBeVisible()
  await expect(page.getByRole('heading', { level: 1 })).toHaveCSS('text-decoration-line', 'line-through')

  const context = await browser.newContext({ baseURL: 'http://localhost:3100' })
  const other = await context.newPage()
  await open(other, f.people.sam, f.ideas.bootsForPriya.id)
  await expect(other.getByText('Priya changed their mind')).toBeVisible()
  await context.close()

  await choose(page, 'Waterproof boots', 'Put it back')
  await expect(ideaMenu(page, 'Waterproof boots')).toBeFocused()
  await expect(page.getByText('You changed your mind')).toHaveCount(0)
  await expect(page.getByRole('heading', { level: 1 })).toHaveCSS('text-decoration-line', 'none')

  await deleteIdea(page, 'Waterproof boots')
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText(RECIPIENT_DELETE, { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'Delete for everyone' }).click()
  await expect(page).toHaveURL(`/events/${f.eventId}`)
  await expect(page.getByRole('link', { name: 'Waterproof boots' })).toHaveCount(0)
  // The keyboard lands on the page's heading, not nowhere.
  await expect(page.getByRole('heading', { level: 1, name: 'Christmas' })).toBeFocused()
})

test('deleting from the idea page uses the group wording and returns to the event', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.alex)
  await open(page, f.people.alex, f.ideas.scarfForPriya.id)
  const trigger = ideaMenu(page, 'Wool scarf')
  await expect(menuDelete(page)).toHaveCount(0)
  await trigger.click()
  await menuDelete(page).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText(GROUP_DELETE, { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(trigger).toBeFocused()
  await deleteIdea(page, 'Wool scarf')
  await dialog.getByRole('button', { name: 'Delete for everyone' }).click()
  await expect(page).toHaveURL(`/events/${f.eventId}`)
  await expect(page.getByRole('link', { name: 'Wool scarf' })).toHaveCount(0)
})

test('a comment can be edited, marked edited, and deleted after a small confirmation; only its author sees the buttons', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam)
  await open(page, f.people.sam, f.ideas.scarfForPriya.id)
  const mine = page.getByRole('article').filter({ has: page.getByText('Sam', { exact: true }) })
  const theirs = comment(page, 'The grey one from that shop')
  await expect(theirs.getByRole('button', { name: /Edit|Delete/ })).toHaveCount(0)
  await expect(mine.getByText('edited')).toHaveCount(0)

  // The small buttons are still big enough to touch.
  for (const name of ['Edit', 'Delete']) {
    const size = (await mine.getByRole('button', { name }).boundingBox())!
    expect(size.width).toBeGreaterThanOrEqual(44)
    expect(size.height).toBeGreaterThanOrEqual(44)
  }
  await mine.getByRole('button', { name: 'Edit' }).click()
  const editor = mine.getByRole('textbox', { name: 'Edit comment' })
  await expect(editor).toBeFocused()
  await editor.fill('She likes green best')
  await mine.getByRole('button', { name: 'Cancel' }).click()
  await expect(mine.getByText('She mentioned liking green more.')).toBeVisible()
  await expect(mine.getByRole('button', { name: 'Edit' })).toBeFocused()
  await mine.getByRole('button', { name: 'Edit' }).click()
  await editor.fill('She likes green best')
  await mine.getByRole('button', { name: 'Save' }).click()
  const edited = comment(page, 'She likes green best')
  await expect(edited.getByText('edited')).toBeVisible()
  await page.reload()
  await expect(comment(page, 'She likes green best').getByText('edited')).toBeVisible()

  const target = comment(page, 'She likes green best')
  await target.getByRole('button', { name: 'Delete' }).click()
  await expect(target.getByText('Delete this comment?')).toBeVisible()
  // The keyboard moves to the safe choice when the question appears.
  await expect(target.getByRole('button', { name: 'Keep it' })).toBeFocused()
  await target.getByRole('button', { name: 'Keep it' }).click()
  await expect(target.getByRole('button', { name: 'Delete' })).toBeFocused()
  await target.getByRole('button', { name: 'Delete' }).click()
  await target.getByRole('button', { name: 'Delete comment' }).click()
  await expect(comment(page, 'She likes green best')).toHaveCount(0)
  // Nothing is left to hold the keyboard, so it goes to the box for the next one.
  await expect(box(page, 'Add a comment')).toBeFocused()
  await expectAccessible(page)
})

test('a past occurrence is read-only: no composer, decision, toggle or controls', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam, f.people.alex)
  const [past] = await sql`insert into occurrences (event_id, date) values (${f.eventId}, '2025-12-25') returning id`
  const [idea] = await sql`
    insert into ideas (occurrence_id, recipient_id, suggested_by, title, email_subject, group_position, decision)
    values (${past.id}, ${f.people.ruth.id}, ${f.people.alex.id}, 'Last year puzzle', 'x', 1, 'yes') returning id`
  await sql`insert into comments (idea_id, author_id, body) values (${idea.id}, ${f.people.walt.id}, 'It was a hit')`
  await sql`insert into idea_givers (idea_id, person_id) values (${idea.id}, ${f.people.walt.id})`
  await open(page, f.people.alex, idea.id)
  await expect(comment(page, 'It was a hit')).toBeVisible()
  await expect(page.getByText('Yes, from Walt')).toBeVisible()
  await expect(page.getByRole('textbox')).toHaveCount(0)
  await expect(page.getByRole('checkbox')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^(Yes|No|Considering|Rename|More actions|Post comment)/ })).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'Back to Christmas' })).toHaveAttribute('href', `/events/${f.eventId}/o/${past.id}`)
  await expectNoHorizontalScroll(page)
  await expectAccessible(page)

  // An event whose only occurrence has passed is read-only as well.
  const g = await seed('christmas')
  await quiet(g.people.sam)
  await sql`update occurrences set date = '2025-12-25' where event_id = ${g.eventId}`
  await open(page, g.people.sam, g.ideas.scarfForPriya.id)
  await expect(comment(page, 'She mentioned liking green more.')).toBeVisible()
  await expect(page.getByRole('textbox')).toHaveCount(0)
  await expect(page.getByRole('checkbox')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^(Yes|No|Considering|Rename|Post comment)/ })).toHaveCount(0)
  await expect(comment(page, 'She mentioned liking green more.').getByRole('button')).toHaveCount(0)
})

test('Priya deleting her own note puts the keyboard in the note box', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.priya)
  await open(page, f.people.priya, f.ideas.bootsForPriya.id)
  const note = comment(page, 'Size 8, any dark colour is fine.')
  await note.getByRole('button', { name: 'Delete' }).click()
  await expect(note.getByRole('button', { name: 'Keep it' })).toBeFocused()
  await note.getByRole('button', { name: 'Delete note' }).click()
  await expect(note).toHaveCount(0)
  await expect(box(page, 'Add a note')).toBeFocused()
})

test('a photo in the thread is the same element after a refetch gives it a new address', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam, f.people.alex)
  await open(page, f.people.sam, f.ideas.scarfForPriya.id)
  await page.locator('input[type="file"]').setInputFiles(png('green.png'))
  await post(page, 'Add a comment', 'Post comment', 'The green one')
  const photo = comment(page, 'The green one').getByRole('img', { name: 'Photo from Sam' })
  await expect.poll(() => photo.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0)

  // Every fetch of the thread signs the photo afresh; make that visible.
  let fetches = 0
  await page.route('**/api/ideas/*/comments', async (route) => {
    if (route.request().method() !== 'GET') return route.continue()
    const res = await route.fetch()
    const thread = await res.json()
    fetches++
    for (const c of [...thread.comments, ...thread.notes]) for (const i of c.images) i.url += `&refetch=${fetches}`
    return route.fulfill({ response: res, json: thread })
  })
  const before = await photo.evaluate((i: HTMLImageElement) => {
    ;(i as unknown as { marked: boolean }).marked = true
    return i.currentSrc
  })
  // Where the photo sits within its bubble.
  const place = async () => {
    const [p, b] = await Promise.all([photo.boundingBox(), comment(page, 'The green one').boundingBox()])
    return { x: p!.x - b!.x, y: p!.y - b!.y, width: p!.width, height: p!.height }
  }
  const box0 = await place()
  // A second comment refreshes the thread.
  await post(page, 'Add a comment', 'Post comment', 'And a second thing')
  await expect(comment(page, 'And a second thing')).toBeVisible()
  expect(fetches).toBeGreaterThan(0)
  expect(await photo.evaluate((i: HTMLImageElement) => ({ marked: (i as unknown as { marked?: boolean }).marked, src: i.currentSrc }))).toEqual({
    marked: true,
    src: before,
  })
  // Its space was kept, so nothing below it moved.
  expect(await place()).toEqual(box0)
})

test('a bubble is the color of its writer’s avatar, and a note is butter with a larger avatar', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam)
  await open(page, f.people.sam, f.ideas.bootsForPriya.id)
  await expect(comment(page, 'I will get these.')).toBeVisible()
  const tints = await page.locator('.bubble').evaluateAll((els) =>
    els.map((el) => ({
      note: el.classList.contains('bubble-note'),
      tint: (el as HTMLElement).style.getPropertyValue('--bubble-tint'),
      avatar: el.parentElement!.querySelector('.avatar rect')!.getAttribute('fill'),
      size: el.parentElement!.querySelector('.avatar')!.getBoundingClientRect().width,
    })),
  )
  expect(tints).toHaveLength(3)
  for (const t of tints) {
    if (t.note) expect(t).toMatchObject({ tint: 'var(--butter)', size: 48 })
    else expect(t).toMatchObject({ tint: t.avatar, size: 40 })
  }
  expect(tints.filter((t) => t.note)).toHaveLength(1)
})

test('a failure to load the event leaves the idea page read-only', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam, f.people.alex)
  await page.route(/\/api\/events\/[0-9a-f-]{36}$/, (route) => route.fulfill({ status: 500, json: { error: 'Nope' } }))
  await open(page, f.people.alex, f.ideas.scarfForPriya.id)
  await expect(comment(page, 'She mentioned liking green more.')).toBeVisible()
  await expect(page.getByText(/couldn't check this event/)).toBeVisible()
  await expect(page.getByRole('textbox')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^(Yes|No|Considering|Rename|More actions|Post comment|Attach)/ })).toHaveCount(0)
  await expect(page.getByRole('checkbox')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Edit' })).toHaveCount(0)
  await expectAccessible(page)
})

test('posting the same draft twice, after an answer was lost, makes one comment', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam)
  await open(page, f.people.sam, f.ideas.scarfForPriya.id)
  const tokens: string[] = []
  let lose = true
  await page.route('**/api/ideas/*/comments', async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    tokens.push(route.request().postDataJSON().clientToken)
    if (!lose) return route.continue()
    lose = false
    // The server gets it; the answer never arrives.
    await route.fetch()
    return route.fulfill({ status: 500, json: { error: 'Nope' } })
  })
  await post(page, 'Add a comment', 'Post comment', 'Only once please')
  const alert = page.getByRole('alert').filter({ hasText: /We couldn't post that/ })
  await expect(alert).toBeVisible()
  await alert.getByRole('button', { name: 'Try again' }).click()
  await expect(alert).toHaveCount(0)
  await expect(comment(page, 'Only once please')).toHaveCount(1)
  expect(tokens).toHaveLength(2)
  expect(tokens[0]).toMatch(/^[0-9a-f-]{36}$/)
  expect(tokens[1]).toBe(tokens[0])
  expect((await sql`select count(*)::int as n from comments where idea_id = ${f.ideas.scarfForPriya.id} and body = 'Only once please'`)[0].n).toBe(1)

  // A new draft gets its own token.
  await post(page, 'Add a comment', 'Post comment', 'A different one')
  await expect(comment(page, 'A different one')).toBeVisible()
  expect(tokens).toHaveLength(3)
  expect(tokens[2]).not.toBe(tokens[0])
})

test('a photo the server refused is uploaded again on the next try', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam)
  await open(page, f.people.sam, f.ideas.scarfForPriya.id)
  let uploads = 0
  let refuse = true
  page.on('request', (r) => r.method() === 'POST' && r.url().endsWith('/api/uploads') && uploads++)
  await page.route('**/api/ideas/*/comments', (route) => {
    if (route.request().method() !== 'POST' || !refuse) return route.continue()
    refuse = false
    return route.fulfill({ status: 400, json: { error: 'Upload the photo again, then post.' } })
  })
  await page.locator('input[type="file"]').setInputFiles(png('a.png'))
  await post(page, 'Add a comment', 'Post comment', 'With a photo')
  await expect(page.getByRole('alert')).toHaveText(/Upload the photo again, then post\./)
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(comment(page, 'With a photo').getByRole('img', { name: 'Photo from Sam' })).toBeVisible()
  expect(uploads).toBe(2)
})

test('adding more photos leaves the earlier thumbnails working', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam)
  await open(page, f.people.sam, f.ideas.scarfForPriya.id)
  const files = page.locator('input[type="file"]')
  const thumbs = page.getByRole('list', { name: 'Photos to post' }).getByRole('img')
  await files.setInputFiles(png('one.png'))
  await files.setInputFiles(png('two.png'))
  await expect(thumbs).toHaveCount(2)
  await page.getByRole('button', { name: 'Remove two.png' }).click()
  // A thumbnail whose address was revoked can no longer be read.
  const readable = await thumbs.first().evaluate((i: HTMLImageElement) => fetch(i.src).then((r) => r.ok, () => false))
  expect(readable).toBe(true)
})
