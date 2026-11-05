import { randomUUID } from 'node:crypto'
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test'
import { sql } from '../../server/db.js'
import { expectAccessible, expectNoHorizontalScroll, resetRateLimits, seed, signInAs } from './helpers.js'
import type { FixturePerson } from '../server/helpers/fixtures.js'

const WEB = 'http://localhost:3100'
const VIEWPORTS = [
  { label: 'desktop', size: { width: 1280, height: 900 } },
  { label: '360px', size: { width: 360, height: 740 } },
]
const WRAPPED = 'Everything else about your gifts is under wraps.'
const EMPTY_WISH = "Add things you'd love. Only the group sees them, and you won't see what they do with them."
const EVERYONE_LINE = "People only see the ideas they added for themselves, marked in yellow. Everything else here stays hidden from the person it's for."
const RECIPIENT_DELETE =
  "Delete this for everyone? Use this for mistakes. If you just don't want it anymore, choose 'I changed my mind' so the group knows."
const GROUP_DELETE =
  "Delete this idea and its comments for everyone? Use this for mistakes or junk. If you've decided against it, mark it No instead."

test.beforeEach(async () => {
  await resetRateLimits()
})

// Nobody here should be asked for a photo unless the test is about that.
async function quiet(...people: FixturePerson[]) {
  await sql`update people set photo_prompted_at = now() where id in ${sql(people.map((p) => p.id))}`
}

async function open(page: Page, who: FixturePerson, path: string) {
  await signInAs(page, who, path)
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
}

async function second(browser: Browser, who: FixturePerson, path: string) {
  const context = await browser.newContext({ baseURL: WEB })
  const page = await context.newPage()
  await open(page, who, path)
  return { page, context }
}

const wishList = (page: Page) => page.getByRole('region', { name: 'Your wish list' })
const everyone = (page: Page) => page.getByRole('region', { name: 'Everyone else' })
const card = (page: Page, name: string) => page.getByRole('article', { name })
const rowIn = (scope: Locator, title: string) =>
  scope.getByRole('listitem').filter({ has: scope.page().getByRole('link', { name: title, exact: true }) })
const titlesIn = (scope: Locator) => scope.getByRole('listitem').getByRole('link').allTextContents()
const addBox = (scope: Locator, label: string) => scope.getByRole('textbox', { name: label })

async function addIdea(scope: Locator, label: string, title: string) {
  const box = addBox(scope, label)
  await box.fill(title)
  await box.press('Enter')
  await expect(rowIn(scope, title)).toBeVisible()
  await expect(box).toHaveValue('')
}

for (const { label, size } of VIEWPORTS) {
  test.describe(label, () => {
    test.use({ viewport: size })

    test('Priya sees her wish list first, the wrapped panel, and no decisions in the list', async ({ page }) => {
      const f = await seed('christmas')
      await quiet(f.people.priya)
      await open(page, f.people.priya, `/events/${f.eventId}`)

      await expect(page.getByRole('heading', { level: 1, name: 'Christmas' })).toBeVisible()
      await expect(page.getByText(/December 25/)).toBeVisible()
      await expect(page.getByRole('button', { name: 'Invite someone' })).toBeVisible()

      // The wish list comes before everyone else, and the wrapped panel follows it.
      const wish = wishList(page)
      await expect(wish.getByRole('link', { name: 'Waterproof boots' })).toBeVisible()
      await expect(page.getByText(WRAPPED)).toBeVisible()
      const tops = await page.evaluate(() => {
        const top = (el: Element | null | undefined) => el?.getBoundingClientRect().top ?? NaN
        return {
          wish: top(document.querySelector('[aria-labelledby="wish-title"]')),
          wrapped: top([...document.querySelectorAll('p')].find((p) => p.textContent?.includes('under wraps'))),
          everyone: top([...document.querySelectorAll('h2')].find((h) => h.textContent === 'Everyone else')),
        }
      })
      expect(tops.wish).toBeLessThan(tops.wrapped)
      expect(tops.wish).toBeLessThanOrEqual(tops.everyone)

      // Nothing on her own list says anything about decisions, givers, comments or counts.
      const wishHtml = await wish.innerHTML()
      const wishText = await wish.innerText()
      for (const word of [/considering/i, /decision/i, /giver/i, /comment/i, /\byes\b/i, /from /i, /\d+ ideas?/i]) {
        expect(wishHtml).not.toMatch(word)
        expect(wishText).not.toMatch(word)
      }
      await expect(wish.getByRole('button', { name: /decision/i })).toHaveCount(0)

      // Ideas for her that are hidden from her aren't on the page at all, and she has no card of her own.
      expect(await page.content()).not.toContain('Wool scarf')
      await expect(card(page, 'Priya')).toHaveCount(0)

      // The other recipients do have cards, under one line of explanation.
      await expect(everyone(page).getByText(EVERYONE_LINE)).toBeVisible()
      await expect(card(page, 'Ruth').getByRole('link', { name: 'Jigsaw puzzle' })).toBeVisible()
      await expect(card(page, 'Zoe').getByRole('link', { name: 'Wooden dollhouse' })).toBeVisible()
      await expectNoHorizontalScroll(page)
      await expectAccessible(page)
    })

    test('Sam cycles a decision: considering, yes, no, and a no sinks with a strikethrough', async ({ page }) => {
      const f = await seed('christmas')
      await quiet(f.people.sam)
      await open(page, f.people.sam, `/events/${f.eventId}`)
      const priya = card(page, 'Priya')

      // Two ideas to start: a yes with a giver, and Priya's own.
      const scarf = rowIn(priya, 'Wool scarf')
      await expect(scarf.getByRole('button', { name: /^Decision/ })).toHaveText(/Yes, from Alex/)
      const boots = rowIn(priya, 'Waterproof boots')
      await expect(boots.getByText("Priya's idea")).toBeVisible()
      await expect(boots.getByRole('button', { name: /^Decision/ })).toHaveText(/Yes, from Sam/)
      await expect(scarf.getByText('Suggested by Alex')).toBeVisible()
      await expect(scarf.getByText('2 comments')).toBeVisible()
      await expect(page.getByText(WRAPPED)).toBeVisible()
      await expectAccessible(page)

      await addIdea(priya, 'Add an idea for Priya', 'Candle')
      const candle = rowIn(priya, 'Candle')
      const pill = candle.getByRole('button', { name: /^Decision/ })
      await expect(pill).toHaveText('Considering')
      await expect(pill).toHaveAttribute('aria-label', /Considering.*change to Yes/i)
      await expect(pill).toHaveCSS('min-height', '44px')
      await pill.click()
      await expect(pill).toHaveText('Yes')
      await expect(pill).toHaveAttribute('aria-label', /Yes.*change to No/i)
      await pill.click()
      await expect(pill).toHaveText('No')
      await expect(candle.getByRole('link', { name: 'Candle' })).toHaveCSS('text-decoration-line', 'line-through')

      // A no from the top of the list sinks below the rest, joining the other no, in its old order.
      await scarf.getByRole('button', { name: /^Decision/ }).click() // yes -> no
      await expect(scarf.getByRole('button', { name: /^Decision/ })).toHaveText('No')
      await expect.poll(() => titlesIn(priya)).toEqual(['Waterproof boots', 'Wool scarf', 'Candle'])

      // Persisted, and a click back returns it to its earlier place.
      await page.reload()
      await expect(scarf.getByRole('button', { name: /^Decision/ })).toHaveText('No')
      await expect.poll(() => titlesIn(priya)).toEqual(['Waterproof boots', 'Wool scarf', 'Candle'])
      await scarf.getByRole('button', { name: /^Decision/ }).click() // no -> considering
      await expect(scarf.getByRole('button', { name: /^Decision/ })).toHaveText('Considering')
      await expect.poll(() => titlesIn(priya)).toEqual(['Wool scarf', 'Waterproof boots', 'Candle'])
      await expect(scarf.getByRole('link')).toHaveCSS('text-decoration-line', 'none')
      await expectNoHorizontalScroll(page)
      await expectAccessible(page)
    })

    test('a decision that fails to save is undone, and says so', async ({ page }) => {
      const f = await seed('christmas')
      await quiet(f.people.sam)
      await open(page, f.people.sam, `/events/${f.eventId}`)
      await page.route('**/api/ideas/*/decision', (route) => route.fulfill({ status: 500, json: { error: 'Nope' } }))
      const pill = rowIn(card(page, 'Ruth'), 'Jigsaw puzzle').getByRole('button', { name: /^Decision/ })
      await expect(pill).toHaveText('Considering')
      await pill.click()
      await expect(page.getByRole('alert').filter({ hasText: "We couldn't save that decision" })).toBeVisible()
      await expect(pill).toHaveText('Considering')
    })

    test('Enter adds a row without leaving the page, and a failed add keeps the text with a retry', async ({ page }) => {
      const f = await seed('christmas')
      await quiet(f.people.sam)
      await open(page, f.people.sam, `/events/${f.eventId}`)
      const url = page.url()
      const ruth = card(page, 'Ruth')
      const box = addBox(ruth, 'Add an idea for Ruth')

      await box.fill('Slippers')
      await box.press('Enter')
      await expect(rowIn(ruth, 'Slippers')).toBeVisible()
      await expect(box).toHaveValue('')
      await expect(box).toBeFocused()
      expect(page.url()).toBe(url)
      expect(await titlesIn(ruth)).toEqual(['Jigsaw puzzle', 'Slippers'])

      let failures = 1
      await page.route('**/api/occurrences/*/ideas', (route) =>
        failures-- > 0 ? route.fulfill({ status: 500, json: { error: 'Nope' } }) : route.continue(),
      )
      await box.fill('Gloves')
      await box.press('Enter')
      await expect(ruth.getByRole('alert')).toHaveText(/We couldn't add that idea/)
      await expect(box).toHaveValue('Gloves')
      await ruth.getByRole('button', { name: 'Try again' }).click()
      await expect(rowIn(ruth, 'Gloves')).toBeVisible()
      await expect(box).toHaveValue('')
      await expect(ruth.getByRole('alert')).toHaveCount(0)
      expect(await titlesIn(ruth)).toEqual(['Jigsaw puzzle', 'Slippers', 'Gloves'])
    })

    test('a 200-character title wraps instead of scrolling the page', async ({ page }) => {
      const f = await seed('christmas')
      await quiet(f.people.sam, f.people.priya)
      const long = 'W'.repeat(200)
      await open(page, f.people.sam, `/events/${f.eventId}`)
      await addIdea(card(page, 'Priya'), 'Add an idea for Priya', long)
      await expectNoHorizontalScroll(page)
      await expect(rowIn(card(page, 'Priya'), long).getByRole('link')).toHaveCSS('overflow-wrap', 'anywhere')

      await open(page, f.people.priya, `/events/${f.eventId}`)
      await addIdea(wishList(page), 'Add an idea for yourself', long)
      await expectNoHorizontalScroll(page)
      await expect(card(page, 'Zoe')).toBeVisible()
    })

    test('keyboard reorder of the wish list persists and is announced', async ({ page }) => {
      const f = await seed('christmas')
      await quiet(f.people.priya)
      await open(page, f.people.priya, `/events/${f.eventId}`)
      const wish = wishList(page)
      await addIdea(wish, 'Add an idea for yourself', 'Hat')
      await addIdea(wish, 'Add an idea for yourself', 'Gloves')
      expect(await titlesIn(wish)).toEqual(['Waterproof boots', 'Hat', 'Gloves'])

      await wish.getByRole('button', { name: 'Reorder Gloves' }).focus()
      await page.keyboard.press('Space')
      const announced = page.locator('[id^="DndLiveRegion"]').first()
      await expect(announced).toContainText('Gloves')
      // dnd-kit starts listening for arrows a tick after the pick-up; a person is never that quick.
      await page.waitForTimeout(200)
      // Each step is heard before the next, as it would be by a person.
      await page.keyboard.press('ArrowUp')
      await expect(announced).toHaveText('Gloves is over Hat, position 2 of 3.')
      await page.keyboard.press('ArrowUp')
      await expect(announced).toHaveText('Gloves is over Waterproof boots, position 1 of 3.')
      await page.keyboard.press('Space')
      await expect(announced).toHaveText('Gloves was dropped in position 1 of 3.')
      await expect.poll(() => titlesIn(wish)).toEqual(['Gloves', 'Waterproof boots', 'Hat'])
      await page.reload()
      await expect.poll(() => titlesIn(wishList(page))).toEqual(['Gloves', 'Waterproof boots', 'Hat'])
      await expectAccessible(page)
    })

    test('dragging reorders a card and persists', async ({ page }) => {
      const f = await seed('christmas')
      await quiet(f.people.sam)
      await open(page, f.people.sam, `/events/${f.eventId}`)
      const priya = card(page, 'Priya')
      await expect.poll(() => titlesIn(priya)).toEqual(['Wool scarf', 'Waterproof boots'])

      await priya.getByRole('button', { name: 'Reorder Waterproof boots' }).scrollIntoViewIfNeeded()
      const handle = await priya.getByRole('button', { name: 'Reorder Waterproof boots' }).boundingBox()
      const target = await rowIn(priya, 'Wool scarf').boundingBox()
      expect(handle && target).toBeTruthy()
      const x = handle!.x + handle!.width / 2
      await page.mouse.move(x, handle!.y + handle!.height / 2)
      await page.mouse.down()
      await page.mouse.move(x, handle!.y - 10, { steps: 5 })
      await page.mouse.move(x, target!.y + 4, { steps: 10 })
      await page.mouse.up()
      await expect.poll(() => titlesIn(priya)).toEqual(['Waterproof boots', 'Wool scarf'])
      await page.reload()
      await expect.poll(() => titlesIn(card(page, 'Priya'))).toEqual(['Waterproof boots', 'Wool scarf'])
    })

    test('"I changed my mind" and "Put it back" work, and others see the tag', async ({ page, browser }) => {
      const f = await seed('christmas')
      await quiet(f.people.priya, f.people.sam)
      await open(page, f.people.priya, `/events/${f.eventId}`)
      const wish = wishList(page)
      await addIdea(wish, 'Add an idea for yourself', 'Hat')
      const boots = rowIn(wish, 'Waterproof boots')
      await boots.getByRole('button', { name: 'I changed my mind' }).click()
      await expect(boots.getByRole('button', { name: 'Put it back' })).toBeVisible()
      await expect(boots.getByRole('link')).toHaveCSS('text-decoration-line', 'line-through')
      await expect.poll(() => titlesIn(wish)).toEqual(['Hat', 'Waterproof boots'])
      await expect(wish.getByRole('button', { name: 'Reorder Waterproof boots' })).toHaveCount(0)

      const sam = await second(browser, f.people.sam, `/events/${f.eventId}`)
      const seen = rowIn(card(sam.page, 'Priya'), 'Waterproof boots')
      await expect(seen.getByText('Priya changed their mind')).toBeVisible()
      await expect(seen.getByRole('link')).toHaveCSS('text-decoration-line', 'line-through')

      await boots.getByRole('button', { name: 'Put it back' }).click()
      await expect(boots.getByRole('button', { name: 'I changed my mind' })).toBeVisible()
      await expect.poll(() => titlesIn(wish)).toEqual(['Waterproof boots', 'Hat'])
      await sam.page.reload()
      await expect(rowIn(card(sam.page, 'Priya'), 'Waterproof boots')).toBeVisible()
      await expect(sam.page.getByText('Priya changed their mind')).toHaveCount(0)
      await sam.context.close()
    })

    test('the delete dialog words each variant, traps focus and closes on Escape', async ({ page }) => {
      const f = await seed('christmas')
      await quiet(f.people.priya)
      await open(page, f.people.priya, `/events/${f.eventId}`)

      // Recipient variant, on her own list.
      const menu = wishList(page).getByRole('button', { name: 'More actions for Waterproof boots' })
      await menu.click()
      await page.getByRole('button', { name: 'Delete' }).click()
      const dialog = page.getByRole('dialog')
      await expect(dialog).toBeVisible()
      await expect(dialog.getByText(RECIPIENT_DELETE, { exact: true })).toBeVisible()
      await expect(dialog.getByRole('button', { name: 'Delete for everyone' })).toBeVisible()
      await expectAccessible(page)
      // Focus stays inside the dialog.
      for (let i = 0; i < 4; i++) {
        await page.keyboard.press('Tab')
        expect(await dialog.evaluate((d) => d.contains(document.activeElement))).toBe(true)
      }
      await page.keyboard.press('Escape')
      await expect(dialog).toHaveCount(0)
      await expect(menu).toBeFocused()
      await expect(wishList(page).getByRole('link', { name: 'Waterproof boots' })).toBeVisible()

      // Group variant: Priya suggested the dollhouse for Zoe, so she can delete it, and then does.
      const zoe = card(page, 'Zoe')
      await zoe.getByRole('button', { name: 'More actions for Wooden dollhouse' }).click()
      await page.getByRole('button', { name: 'Delete' }).click()
      await expect(dialog.getByText(GROUP_DELETE, { exact: true })).toBeVisible()
      await dialog.getByRole('button', { name: 'Delete for everyone' }).click()
      await expect(dialog).toHaveCount(0)
      await expect(zoe.getByRole('link', { name: 'Wooden dollhouse' })).toHaveCount(0)
      await expect(zoe.getByText('No ideas for Zoe yet.')).toBeVisible()

      // And the recipient variant deletes for real.
      await menu.click()
      await page.getByRole('button', { name: 'Delete' }).click()
      await page.getByRole('dialog').getByRole('button', { name: 'Delete for everyone' }).click()
      await expect(wishList(page).getByRole('link', { name: 'Waterproof boots' })).toHaveCount(0)
      await expect(wishList(page).getByText(EMPTY_WISH)).toBeVisible()
    })

    test('delete is offered only where it can work', async ({ page }) => {
      const f = await seed('christmas')
      await quiet(f.people.sam)
      await open(page, f.people.sam, `/events/${f.eventId}`)
      // Alex made the scarf and the event; Sam is neither.
      await expect(rowIn(card(page, 'Priya'), 'Wool scarf').getByRole('button', { name: /More actions/ })).toHaveCount(0)
      await addIdea(card(page, 'Priya'), 'Add an idea for Priya', 'Candle')
      await expect(rowIn(card(page, 'Priya'), 'Candle').getByRole('button', { name: /More actions/ })).toBeVisible()
    })

    test('empty states: a recipient card focused by the viewer, and an empty wish list', async ({ page }) => {
      const f = await seed('mothersDay')
      await quiet(f.people.dana, f.people.alex)
      await open(page, f.people.alex, `/events/${f.eventId}`)
      const dana = card(page, 'Dana')
      await expect(dana.getByText('No ideas for Dana yet. Add the first one.')).toBeVisible()
      await expect(addBox(dana, 'Add an idea for Dana')).not.toBeFocused()
      await dana.getByRole('button', { name: 'Add the first one.' }).click()
      await expect(addBox(dana, 'Add an idea for Dana')).toBeFocused()
      // A viewer who isn't a recipient has no wish list and no wrapped panel.
      await expect(wishList(page)).toHaveCount(0)
      await expect(page.getByText(WRAPPED)).toHaveCount(0)

      await open(page, f.people.dana, `/events/${f.eventId}`)
      await expect(wishList(page).getByText(EMPTY_WISH)).toBeVisible()
      await expect(page.getByText(WRAPPED)).toBeVisible()
      await expectAccessible(page)
    })

    test('a past occurrence is read-only', async ({ page }) => {
      const f = await seed('christmas')
      await quiet(f.people.sam)
      const [past] = await sql`insert into occurrences (event_id, date) values (${f.eventId}, '2025-12-25') returning id`
      await sql`
        insert into ideas (occurrence_id, recipient_id, suggested_by, title, email_subject, group_position)
        values (${past.id}, ${f.people.ruth.id}, ${f.people.walt.id}, 'Last year puzzle', 'x', 1),
               (${past.id}, ${f.people.ruth.id}, ${f.people.walt.id}, 'Last year socks', 'x', 2)`
      await open(page, f.people.sam, `/events/${f.eventId}/o/${past.id}`)
      const ruth = card(page, 'Ruth')
      await expect(ruth.getByRole('link', { name: 'Last year puzzle' })).toBeVisible()
      await expect(page.getByRole('textbox')).toHaveCount(0)
      await expect(page.getByRole('button', { name: /^Reorder/ })).toHaveCount(0)
      await expect(page.getByRole('button', { name: /^Decision/ })).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Invite someone' })).toHaveCount(0)
      await expect(ruth.getByText('Considering').first()).toBeVisible()
      await expectNoHorizontalScroll(page)

      // Not an occurrence of this event, and not an event: the standard not-found page.
      await page.goto(`/events/${f.eventId}/o/${randomUUID()}`)
      await expect(page.getByRole('heading', { name: "We can't find that page" })).toBeVisible()
      await page.goto(`/events/${randomUUID()}`)
      await expect(page.getByRole('heading', { name: "We can't find that page" })).toBeVisible()
    })

    test('the creator invites someone and manages people; others only see the list', async ({ page, browser }) => {
      const f = await seed('christmas')
      await quiet(f.people.alex, f.people.sam)
      await open(page, f.people.alex, `/events/${f.eventId}`)

      await page.getByRole('button', { name: 'Invite someone' }).click()
      const dialog = page.getByRole('dialog', { name: 'Invite someone' })
      await expect(dialog).toBeVisible()
      await dialog.getByLabel('Name').fill('Nora')
      await dialog.getByLabel('Gets gifts', { exact: true }).check()
      await dialog.getByLabel('Participates', { exact: true }).uncheck()
      await dialog.getByRole('button', { name: 'Add person' }).click()
      await expectAccessible(page)
      await dialog.getByRole('button', { name: 'Add to event' }).click()
      await expect(dialog).toHaveCount(0)
      await expect(card(page, 'Nora')).toBeVisible()

      const panel = page.getByRole('region', { name: 'People' })
      await panel.getByText(/^People \(/).click()
      await expect(panel.getByText('Nora', { exact: true })).toBeVisible()
      await expect(panel.getByText('Alex (you)')).toBeVisible()
      await expectNoHorizontalScroll(page)

      // The creator removes someone and brings them back.
      await panel.getByRole('button', { name: 'Remove Raj' }).click()
      await expect(card(page, 'Raj')).toHaveCount(0)
      await panel.getByRole('button', { name: 'Add back Raj' }).click()
      // Back on the list as a participant; whether he gets gifts is for the group to say again.
      await expect(panel.getByLabel('Raj gets gifts')).not.toBeChecked()
      await panel.getByLabel('Raj gets gifts').click()
      await expect(card(page, 'Raj')).toBeVisible()

      // Zoe has never signed in, so anyone may correct her name.
      await panel.getByRole('button', { name: 'Correct name for Zoe' }).click()
      await panel.getByLabel('Name for Zoe').fill('Zoe B.')
      await panel.getByRole('button', { name: 'Save name' }).click()
      await expect(card(page, 'Zoe B.')).toBeVisible()
      await expectAccessible(page)

      const sam = await second(browser, f.people.sam, `/events/${f.eventId}`)
      const samPanel = sam.page.getByRole('region', { name: 'People' })
      await samPanel.getByText(/^People \(/).click()
      await expect(samPanel.getByText('Nora', { exact: true })).toBeVisible()
      await expect(samPanel.getByRole('button', { name: /^Remove / })).toHaveCount(0)
      await sam.context.close()
    })

    test('after a first idea the viewer is offered a photo once, with Skip', async ({ page }) => {
      const f = await seed('christmas')
      await open(page, f.people.sam, `/events/${f.eventId}`)
      await expect(page.getByRole('region', { name: 'Add a photo' })).toHaveCount(0)
      await addIdea(card(page, 'Ruth'), 'Add an idea for Ruth', 'Slippers')
      const offer = page.getByRole('region', { name: 'Add a photo' })
      await expect(offer).toBeVisible()
      await offer.getByRole('button', { name: 'Skip' }).click()
      await expect(offer).toHaveCount(0)
      await addIdea(card(page, 'Ruth'), 'Add an idea for Ruth', 'Gloves')
      await expect(offer).toHaveCount(0)
    })
  })
}
