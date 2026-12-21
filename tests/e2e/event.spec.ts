import { randomUUID } from 'node:crypto'
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test'
import { sql } from '../../server/db.js'
import { answerLeaving, expectAccessible, expectNoHorizontalScroll, resetRateLimits, seed, signInAs, WEB } from './helpers.js'
import type { FixturePerson } from '../server/helpers/fixtures.js'

const VIEWPORTS = [
  { label: 'desktop', size: { width: 1280, height: 900 } },
  { label: '360px', size: { width: 360, height: 740 } },
]
// With a mouse, at each size, in every browser (the WebKit project is an iPhone otherwise). On a touch
// screen an undecided idea shows no decision to tap, and these tests tap it.
test.use({ hasTouch: false, isMobile: false })
// A 1x1 transparent PNG.
const PNG_FILE = {
  name: 'theo.png',
  mimeType: 'image/png',
  buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'),
}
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
// Opens an idea's ⋯ menu and chooses one of its items.
async function choose(scope: Locator, title: string, item: string) {
  await scope.getByRole('button', { name: `More actions for ${title}` }).click()
  await scope.page().locator('.idea-menu-list').getByRole('button', { name: item, exact: true }).click()
}
async function menuItems(scope: Locator, title: string): Promise<string[]> {
  const button = scope.getByRole('button', { name: `More actions for ${title}` })
  await button.click()
  const items = await scope.page().locator('.idea-menu-list').getByRole('button').allTextContents()
  await scope.page().keyboard.press('Escape')
  return items
}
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
      await expect(scarf.getByText('from Alex', { exact: true })).toBeVisible()
      await expect(scarf.getByText('2 comments')).toBeVisible()
      await expect(page.getByText(WRAPPED)).toBeVisible()
      await expectAccessible(page)

      // Decisions are saved one after another, behind the page; wait for them all before reloading
      // (a reload before then would ask first).
      const saved: string[] = []
      page.on('response', (r) => {
        if (r.request().method() === 'PUT' && /\/api\/ideas\/[^/]+\/decision$/.test(r.url())) saved.push(r.request().postDataJSON().decision)
      })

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
      // The row moved to the bottom, and the keyboard user is still on its button.
      await expect(pill).toBeFocused()
      await expect(candle.getByRole('link', { name: 'Candle' })).toHaveCSS('text-decoration-line', 'line-through')
      // A sunk row's title lines up with the others, where the grip would have been.
      const left = (l: Locator) => l.evaluate((el) => el.getBoundingClientRect().left)
      expect(await left(candle.getByRole('link', { name: 'Candle' }))).toBe(await left(boots.getByRole('link', { name: 'Waterproof boots' })))

      // A no from the top of the list sinks below the rest, joining the other no, in its old order.
      await scarf.getByRole('button', { name: /^Decision/ }).click() // yes -> no
      await expect(scarf.getByRole('button', { name: /^Decision/ })).toHaveText('No')
      await expect.poll(() => titlesIn(priya)).toEqual(['Waterproof boots', 'Wool scarf', 'Candle'])

      // Persisted, and a click back returns it to its earlier place.
      await expect.poll(() => [...saved].sort()).toEqual(['no', 'no', 'yes'])
      await page.reload()
      await expect(scarf.getByRole('button', { name: /^Decision/ })).toHaveText('No')
      await expect.poll(() => titlesIn(priya)).toEqual(['Waterproof boots', 'Wool scarf', 'Candle'])
      await scarf.getByRole('button', { name: /^Decision/ }).click() // no -> considering
      await expect(scarf.getByRole('button', { name: /^Decision/ })).toHaveText('Considering')
      await expect(scarf.getByRole('button', { name: /^Decision/ })).toBeFocused()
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

    test('a choice still waiting to be sent stays on screen when the list is fetched again', async ({ page }) => {
      const f = await seed('christmas')
      await quiet(f.people.sam)
      await open(page, f.people.sam, `/events/${f.eventId}`)
      // The first choice is saved, but its answer is slow, so the second waits its turn.
      let answer!: () => void
      const answered = new Promise<void>((resolve) => (answer = resolve))
      const sent: string[] = []
      await page.route('**/api/ideas/*/decision', async (route) => {
        sent.push(route.request().postDataJSON().decision)
        const response = await route.fetch()
        if (sent.length === 1) await answered
        await route.fulfill({ response }).catch(() => {})
      })
      const pill = rowIn(card(page, 'Ruth'), 'Jigsaw puzzle').getByRole('button', { name: /^Decision/ })
      await expect(pill).toHaveText('Considering')
      await pill.click()
      await expect(pill).toHaveText('Yes')
      await expect.poll(() => sent).toEqual(['yes'])
      await pill.click()
      await expect(pill).toHaveText('No')

      // Something sends the page to ask for the list again (here, looking at it again) while the No
      // hasn't gone out. The server still says yes; the page keeps showing the choice that is coming.
      const refetched = page.waitForResponse((r) => r.url().includes('/view') && r.ok())
      await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
      await refetched
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(null))))
      await expect(pill).toHaveText('No', { timeout: 1000 })

      const savedNo = page.waitForResponse((r) => r.url().includes('/decision') && r.request().postDataJSON().decision === 'no')
      answer()
      await savedNo
      expect(sent).toEqual(['yes', 'no'])
      await expect(pill).toHaveText('No')
      await page.reload()
      await expect(pill).toHaveText('No')
    })

    test('reloading while a choice is still waiting to be sent asks first, and staying sends it', { tag: '@leave-page' }, async ({ page }) => {
      const f = await seed('christmas')
      await quiet(f.people.sam)
      await open(page, f.people.sam, `/events/${f.eventId}`)
      // The first choice's answer is slow, so the second waits its turn.
      let answer!: () => void
      const answered = new Promise<void>((resolve) => (answer = resolve))
      const sent: string[] = []
      await page.route('**/api/ideas/*/decision', async (route) => {
        sent.push(route.request().postDataJSON().decision)
        const response = await route.fetch()
        if (sent.length === 1) await answered
        await route.fulfill({ response }).catch(() => {})
      })
      const asked: string[] = []
      page.on('dialog', (d) => {
        asked.push(d.type())
        void d.dismiss()
      })
      const pill = rowIn(card(page, 'Ruth'), 'Jigsaw puzzle').getByRole('button', { name: /^Decision/ })
      await expect(pill).toHaveText('Considering')
      await pill.click()
      await pill.click()
      await expect(pill).toHaveText('No')
      await expect.poll(() => sent).toEqual(['yes'])

      // Reloading now would lose the No: the browser asks first, and the person stays.
      await page.evaluate(() => location.reload())
      await expect.poll(() => asked).toEqual(['beforeunload'])
      await expect(pill).toHaveText('No')

      // Once it has gone out, a reload doesn't ask, and the No was kept.
      const savedNo = page.waitForResponse((r) => r.url().includes('/decision') && r.request().postDataJSON().decision === 'no')
      answer()
      await savedNo
      expect(sent).toEqual(['yes', 'no'])
      await page.reload()
      await expect(pill).toHaveText('No')
      expect(asked).toEqual(['beforeunload'])
    })

    // iOS Safari never asks before leaving, so a choice still waiting is sent on the way out.
    for (const how of ['leaving', 'hiding the page'] as const) {
      test(`${how} while a choice is still waiting sends it on the way out`, { tag: '@leave-page' }, async ({ page, browserName }) => {
        test.fixme(
          browserName === 'webkit' && how === 'leaving',
          'WebKit cancels the choice in flight as the page unloads, and the waiting one is lost (#68)',
        )
        const f = await seed('christmas')
        await quiet(f.people.sam)
        await open(page, f.people.sam, `/events/${f.eventId}`)
        // The first choice's answer never comes back to this page, so the second waits its turn.
        const sent: string[] = []
        await page.route('**/api/ideas/*/decision', async (route) => {
          sent.push(route.request().postDataJSON().decision)
          const response = await route.fetch()
          if (sent.length === 1) await new Promise(() => {})
          await route.fulfill({ response }).catch(() => {})
        })
        // Leaving anyway is the same as never being asked.
        answerLeaving(page).answer = 'leave'
        const pill = rowIn(card(page, 'Ruth'), 'Jigsaw puzzle').getByRole('button', { name: /^Decision/ })
        await expect(pill).toHaveText('Considering')
        await pill.click()
        await pill.click()
        await expect(pill).toHaveText('No')
        await expect.poll(() => sent).toEqual(['yes'])

        if (how === 'leaving') {
          await page.evaluate(() => location.reload())
        } else {
          await page.evaluate(() => {
            Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
            document.dispatchEvent(new Event('visibilitychange'))
          })
        }
        // After leaving, the browser sends it out of the test's sight: look in the database.
        const decision = async () => (await sql`select decision from ideas where id = ${f.ideas.puzzleForRuth.id}`)[0].decision
        await expect.poll(decision).toBe('no')
        await page.unrouteAll({ behavior: 'ignoreErrors' })
        await page.reload()
        await expect(pill).toHaveText('No')
      })
    }

    test('Enter adds a row without leaving the page, and a failed add keeps the text with a retry', async ({ page }) => {
      const f = await seed('christmas')
      await quiet(f.people.sam)
      await open(page, f.people.sam, `/events/${f.eventId}`)
      const url = page.url()
      const ruth = card(page, 'Ruth')
      const box = addBox(ruth, 'Add an idea for Ruth')
      // Phone keyboards show an action key that submits, not Next (which Android picks otherwise).
      await expect(box).toHaveAttribute('enterkeyhint', 'done')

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
      await expect(box).toBeFocused()
      await expect(rowIn(ruth, 'Gloves')).toBeVisible()
      await expect(box).toHaveValue('')
      await expect(ruth.getByRole('alert')).toHaveCount(0)
      expect(await titlesIn(ruth)).toEqual(['Jigsaw puzzle', 'Slippers', 'Gloves'])
    })

    test('typing the next idea while one is saving is not lost', async ({ page }) => {
      const f = await seed('christmas')
      await quiet(f.people.sam)
      await open(page, f.people.sam, `/events/${f.eventId}`)
      const ruth = card(page, 'Ruth')
      const box = addBox(ruth, 'Add an idea for Ruth')
      await page.route('**/api/occurrences/*/ideas', async (route) => {
        await new Promise((r) => setTimeout(r, 600))
        await route.continue()
      })
      await box.fill('Slippers')
      await box.press('Enter')
      await box.pressSequentially('Gloves')
      await expect(rowIn(ruth, 'Slippers')).toBeVisible()
      await expect(box).toHaveValue('Gloves')
      await box.press('Enter')
      await expect(rowIn(ruth, 'Gloves')).toBeVisible()
      await expect(box).toHaveValue('')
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
      await expect(announced).toHaveText('Picked up Gloves. It is in position 3 of 3.')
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

    test('a touch swipe from the grip scrolls; a held touch picks the row up', async ({ browser }) => {
      const f = await seed('christmas')
      await quiet(f.people.sam)
      const context = await browser.newContext({ baseURL: WEB, hasTouch: true, viewport: size })
      const page = await context.newPage()
      await open(page, f.people.sam, `/events/${f.eventId}`)
      const priya = card(page, 'Priya')
      await expect.poll(() => titlesIn(priya)).toEqual(['Wool scarf', 'Waterproof boots'])
      const cdp = await context.newCDPSession(page)
      const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', x: number, y: number) =>
        cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] })

      await priya.getByRole('button', { name: 'Reorder Waterproof boots' }).scrollIntoViewIfNeeded()
      const grip = (await priya.getByRole('button', { name: 'Reorder Waterproof boots' }).boundingBox())!
      const x = grip.x + grip.width / 2
      const y = grip.y + grip.height / 2

      // A quick swipe up from the grip: no pick-up.
      await touch('touchStart', x, y)
      for (let i = 1; i <= 6; i++) await touch('touchMove', x, y - i * 15)
      await touch('touchEnd', x, y - 90)
      await page.waitForTimeout(300)
      expect(await titlesIn(priya)).toEqual(['Wool scarf', 'Waterproof boots'])

      // Held first, then moved: the row is picked up and dropped above the scarf.
      await priya.getByRole('button', { name: 'Reorder Waterproof boots' }).scrollIntoViewIfNeeded()
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
      const now = (await priya.getByRole('button', { name: 'Reorder Waterproof boots' }).boundingBox())!
      const hy = now.y + now.height / 2
      await touch('touchStart', x, hy)
      await page.waitForTimeout(400)
      const goal = (await rowIn(priya, 'Wool scarf').boundingBox())!
      for (let i = 1; i <= 10; i++) {
        await touch('touchMove', x, hy + ((goal.y + 4 - hy) * i) / 10)
        await page.waitForTimeout(20)
      }
      // A finger rests and wobbles a little before letting go; the rows settle under it.
      for (let i = 0; i < 4; i++) {
        await touch('touchMove', x + (i % 2), goal.y + 4)
        await page.waitForTimeout(80)
      }
      await touch('touchEnd', x, goal.y + 4)
      await expect.poll(() => titlesIn(priya)).toEqual(['Waterproof boots', 'Wool scarf'])
      await context.close()
    })

    test('"I changed my mind" and "Put it back" work, and others see the tag', async ({ page, browser }) => {
      const f = await seed('christmas')
      await quiet(f.people.priya, f.people.sam)
      await open(page, f.people.priya, `/events/${f.eventId}`)
      const wish = wishList(page)
      await addIdea(wish, 'Add an idea for yourself', 'Hat')
      const boots = rowIn(wish, 'Waterproof boots')
      await choose(boots, 'Waterproof boots', 'I changed my mind')
      await expect(boots.getByRole('button', { name: 'More actions for Waterproof boots' })).toBeFocused()
      await expect(boots.getByText('You changed your mind')).toBeVisible()
      await expect(boots.getByRole('link')).toHaveCSS('text-decoration-line', 'line-through')
      const bootsLeft = await boots.getByRole('link').evaluate((el) => el.getBoundingClientRect().left)
      const hatLeft = await rowIn(wish, 'Hat').getByRole('link').evaluate((el) => el.getBoundingClientRect().left)
      expect(bootsLeft).toBe(hatLeft)
      await expect.poll(() => titlesIn(wish)).toEqual(['Hat', 'Waterproof boots'])
      await expect(wish.getByRole('button', { name: 'Reorder Waterproof boots' })).toHaveCount(0)
      for (const link of await wish.getByRole('link').all()) {
        expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44)
      }

      const sam = await second(browser, f.people.sam, `/events/${f.eventId}`)
      const seen = rowIn(card(sam.page, 'Priya'), 'Waterproof boots')
      await expect(seen.getByText('Priya changed their mind')).toBeVisible()
      await expect(seen.getByRole('link')).toHaveCSS('text-decoration-line', 'line-through')

      await choose(boots, 'Waterproof boots', 'Put it back')
      await expect(boots.getByRole('button', { name: 'More actions for Waterproof boots' })).toBeFocused()
      await expect(boots.getByText('You changed your mind')).toHaveCount(0)
      await expect.poll(() => titlesIn(wish)).toEqual(['Waterproof boots', 'Hat'])
      await sam.page.reload()
      await expect(rowIn(card(sam.page, 'Priya'), 'Waterproof boots')).toBeVisible()
      await expect(sam.page.getByText('Priya changed their mind')).toHaveCount(0)
      await sam.context.close()
    })

    test('ideas are renamed in place from their menu, on the wish list and on a card', async ({ page, browser }) => {
      const f = await seed('christmas')
      await quiet(f.people.priya, f.people.sam)
      await open(page, f.people.priya, `/events/${f.eventId}`)
      const wish = wishList(page)
      expect(await menuItems(wish, 'Waterproof boots')).toEqual(['Rename', 'I changed my mind', 'Delete'])

      // Escape leaves it as it was, and the keyboard back on the menu.
      await choose(wish, 'Waterproof boots', 'Rename')
      const box = wish.getByRole('textbox', { name: 'Idea title' })
      await expect(box).toBeFocused()
      await expect(box).toHaveValue('Waterproof boots')
      await expect(wish.getByRole('link', { name: 'Waterproof boots' })).toHaveCount(0)
      await box.press('Escape')
      await expect(box).toHaveCount(0)
      await expect(wish.getByRole('button', { name: 'More actions for Waterproof boots' })).toBeFocused()

      // A blank title is refused where it was typed.
      await choose(wish, 'Waterproof boots', 'Rename')
      await box.fill('  ')
      await box.press('Enter')
      await expect(wish.getByRole('alert')).toHaveText('Enter a title.')
      await expect(box).toBeFocused()
      await expectNoHorizontalScroll(page)
      await expectAccessible(page)

      await box.fill('Hiking boots')
      await box.press('Enter')
      await expect(wish.getByRole('link', { name: 'Hiking boots', exact: true })).toBeVisible()
      await expect(wish.getByRole('button', { name: 'More actions for Hiking boots' })).toBeFocused()

      // Priya suggested the dollhouse for Zoe; Save works as well as Enter.
      const zoe = card(page, 'Zoe')
      await choose(zoe, 'Wooden dollhouse', 'Rename')
      await zoe.getByRole('textbox', { name: 'Idea title' }).fill('Doll house')
      await zoe.getByRole('button', { name: 'Save' }).click()
      await expect(zoe.getByRole('link', { name: 'Doll house', exact: true })).toBeVisible()

      // It stuck, for everyone.
      const sam = await second(browser, f.people.sam, `/events/${f.eventId}`)
      await expect(rowIn(card(sam.page, 'Priya'), 'Hiking boots')).toBeVisible()
      await expect(rowIn(card(sam.page, 'Zoe'), 'Doll house')).toBeVisible()
      await sam.context.close()
      await page.reload()
      await expect(rowIn(wishList(page), 'Hiking boots')).toBeVisible()
    })

    test("Sam can't rename Priya's own idea, so its row has no menu", async ({ page }) => {
      const f = await seed('christmas')
      await quiet(f.people.sam)
      await open(page, f.people.sam, `/events/${f.eventId}`)
      await expect(rowIn(card(page, 'Priya'), 'Waterproof boots').getByRole('button', { name: /More actions/ })).toHaveCount(0)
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
      await expect(zoe.getByRole('link')).toHaveCount(0)
      await expect(addBox(zoe, 'Add an idea for Zoe')).toBeVisible()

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
      // Alex made the scarf and the event; Sam is neither, so he can rename it but not delete it.
      expect(await menuItems(rowIn(card(page, 'Priya'), 'Wool scarf'), 'Wool scarf')).toEqual(['Rename'])
      await addIdea(card(page, 'Priya'), 'Add an idea for Priya', 'Candle')
      expect(await menuItems(rowIn(card(page, 'Priya'), 'Candle'), 'Candle')).toEqual(['Rename', 'Delete'])
      // Every title is a 44px target.
      for (const link of await card(page, 'Priya').getByRole('link').all()) {
        expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44)
      }
    })

    test('empty states: a recipient card focused by the viewer, and an empty wish list', async ({ page }) => {
      const f = await seed('mothersDay')
      await quiet(f.people.dana, f.people.alex)
      await open(page, f.people.alex, `/events/${f.eventId}`)
      const dana = card(page, 'Dana')
      // An empty card is just its box for adding, and it doesn't take the keyboard on its own.
      await expect(dana.getByRole('link')).toHaveCount(0)
      await expect(addBox(dana, 'Add an idea for Dana')).toBeVisible()
      await expect(addBox(dana, 'Add an idea for Dana')).not.toBeFocused()
      // A viewer who isn't a recipient has no wish list and no wrapped panel.
      await expect(wishList(page)).toHaveCount(0)
      await expect(page.getByText(WRAPPED)).toHaveCount(0)

      await open(page, f.people.dana, `/events/${f.eventId}`)
      await expect(wishList(page).getByText(EMPTY_WISH)).toBeVisible()
      await expect(page.getByText(WRAPPED)).toBeVisible()
      await expectAccessible(page)
    })

    test('the digest\'s "Add an idea" link scrolls to that card and puts the keyboard in its box', async ({ page }) => {
      const f = await seed('christmas')
      await quiet(f.people.sam)
      await signInAs(page, f.people.sam, `/events/${f.eventId}#add-${f.people.walt.id}`)
      await expect(addBox(card(page, 'Walt'), 'Add an idea for Walt')).toBeFocused()
      await expect(addBox(card(page, 'Walt'), 'Add an idea for Walt')).toBeInViewport()
      await signInAs(page, f.people.sam, `/events/${f.eventId}#add-${f.people.ruth.id}`)
      await expect(addBox(card(page, 'Ruth'), 'Add an idea for Ruth')).toBeFocused()
      // For the viewer's own wish list.
      await signInAs(page, f.people.sam, `/events/${f.eventId}#add-${f.people.sam.id}`)
      await expect(addBox(wishList(page), 'Add an idea for yourself')).toBeFocused()
      // Not a person on the page, or a past occasion: nothing to focus, and the page still loads.
      await signInAs(page, f.people.sam, `/events/${f.eventId}#add-${randomUUID()}`)
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
      await expect(page.getByRole('textbox').and(page.locator(':focus'))).toHaveCount(0)
      await expectNoHorizontalScroll(page)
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
      await expect(ruth.getByText('Considering').filter({ visible: true }).first()).toBeVisible()
      await expectNoHorizontalScroll(page)

      // Not an occurrence of this event, and not an event: the standard not-found page.
      await page.goto(`/events/${f.eventId}/o/${randomUUID()}`)
      await expect(page.getByRole('heading', { name: "We can't find that page" })).toBeVisible()
      await page.goto(`/events/${randomUUID()}`)
      await expect(page.getByRole('heading', { name: "We can't find that page" })).toBeVisible()
    })

    test('an event whose only occurrence has passed is read-only', async ({ page }) => {
      const f = await seed('christmas')
      await quiet(f.people.sam)
      await sql`update occurrences set date = '2025-12-25' where event_id = ${f.eventId}`
      await open(page, f.people.sam, `/events/${f.eventId}`)
      await expect(page.getByText(/This occasion has passed/)).toBeVisible()
      await expect(card(page, 'Priya').getByRole('link', { name: 'Wool scarf' })).toBeVisible()
      await expect(page.getByRole('textbox')).toHaveCount(0)
      await expect(page.getByRole('button', { name: /^Reorder/ })).toHaveCount(0)
      await expect(page.getByRole('button', { name: /^Decision/ })).toHaveCount(0)
      await expect(page.getByRole('button', { name: /More actions/ })).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Invite someone' })).toHaveCount(0)
      await expect(page.getByRole('region', { name: 'People' })).toHaveCount(0)
      await expectNoHorizontalScroll(page)
      await expectAccessible(page)

      await open(page, f.people.priya, `/events/${f.eventId}`)
      await expect(wishList(page).getByRole('button', { name: 'I changed my mind' })).toHaveCount(0)
      await expect(wishList(page).getByRole('textbox')).toHaveCount(0)
    })

    test('someone who is the only one with a card sees no "Everyone else"', async ({ page }) => {
      const f = await seed('birthday')
      await quiet(f.people.theo, f.people.ben)
      await open(page, f.people.theo, `/events/${f.eventId}`)
      await expect(wishList(page)).toBeVisible()
      await expect(page.getByRole('heading', { name: 'Everyone else' })).toHaveCount(0)
      await expect(page.getByRole('article')).toHaveCount(0)
      await expectNoHorizontalScroll(page)
      // Ben has no wish list here, so the cards need no heading to set them apart; the note about secrecy stays.
      await open(page, f.people.ben, `/events/${f.eventId}`)
      await expect(card(page, 'Theo')).toBeVisible()
      await expect(page.getByRole('heading', { name: 'Everyone else' })).toHaveCount(0)
      await expect(page.getByText(/People only see the ideas they added for themselves/)).toBeVisible()
      // With a wish list, the heading is back.
      await open(page, f.people.theo, `/events/${f.eventId}`)
    })

    test('the wish list and everyone else are one column, at any width', async ({ page }) => {
      const f = await seed('christmas')
      await quiet(f.people.priya)
      await open(page, f.people.priya, `/events/${f.eventId}`)
      await expect(page.getByRole('heading', { name: 'Everyone else' })).toBeVisible()
      const lefts = await page.evaluate(() =>
        [document.querySelector('[aria-labelledby="wish-title"]'), ...document.querySelectorAll('main article')].map((el) => Math.round(el!.getBoundingClientRect().left)),
      )
      expect(new Set(lefts).size).toBe(1)
    })

    test('the band ribbon runs the full height of the band, from the paper edges', async ({ page }) => {
      const f = await seed('christmas')
      await quiet(f.people.sam)
      await open(page, f.people.sam, `/events/${f.eventId}`)
      const ruth = card(page, 'Ruth')
      const geometry = await ruth.evaluate((el) => {
        const band = el.querySelector('.person-band')!.getBoundingClientRect()
        const ribbon = el.querySelector('.person-band-ribbon')!.getBoundingClientRect()
        return { top: ribbon.top - band.top, bottom: band.bottom - ribbon.bottom, fromRight: band.right - ribbon.right }
      })
      expect(geometry.top).toBe(0)
      expect(geometry.bottom).toBe(0)
      expect(geometry.fromRight).toBe(28)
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
      // One way to add someone, and it saves them: there's no list to send afterwards.
      await expect(dialog.getByRole('button', { name: 'Add person' })).toHaveCount(0)
      await dialog.getByRole('button', { name: 'Add to event' }).click()
      // The dialog stays to say it's done, and the page behind already has her.
      const added = dialog.getByRole('list', { name: 'Added' })
      await expect(added).toContainText('Nora is on the event and gets gifts.')
      await expect(card(page, 'Nora')).toBeVisible()
      await expect(dialog.getByLabel('Name')).toHaveValue('')
      await expect(dialog.getByLabel('Name')).toBeFocused()
      await expectAccessible(page)

      // Someone else, with Enter, and they're invited by email.
      await dialog.getByLabel('Name').fill('Omar')
      await dialog.getByLabel('Email').fill('omar@example.test')
      await dialog.getByLabel('Email').press('Enter')
      await expect(added).toContainText("Omar is on the event. We've emailed them an invitation.")
      await expect(dialog.getByRole('button', { name: 'Cancel' })).toHaveCount(0)
      await dialog.getByRole('button', { name: 'Done' }).click()
      await expect(dialog).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Invite someone' })).toBeFocused()

      const panel = page.getByRole('region', { name: 'People' })
      await panel.getByText(/^People \(/).click()
      await expect(panel.getByText('Nora', { exact: true })).toBeVisible()
      await expect(panel.getByText('Omar', { exact: true })).toBeVisible()
      await expect(panel.getByText('Alex (you)')).toBeVisible()
      await expectNoHorizontalScroll(page)

      // The creator removes someone and brings them back.
      await panel.getByRole('button', { name: 'More actions for Raj' }).click()
      await panel.getByRole('button', { name: 'Remove from event' }).click()
      await expect(card(page, 'Raj')).toHaveCount(0)
      await panel.getByRole('button', { name: 'Add back Raj' }).click()
      // He comes back as he was: still getting gifts, still taking part.
      await expect(panel.getByLabel('Raj gets gifts')).toBeChecked()
      await expect(panel.getByLabel('Raj participates')).toBeChecked()
      await expect(card(page, 'Raj')).toBeVisible()
      await expect(panel.getByText('Alex (you)')).toBeVisible()

      // Zoe gets gifts but has no email address: she comes back too, with her card.
      await panel.getByRole('button', { name: 'More actions for Zoe' }).click()
      await panel.getByRole('button', { name: 'Remove from event' }).click()
      await expect(card(page, 'Zoe')).toHaveCount(0)
      await expect(panel.getByRole('button', { name: 'Add back Zoe' })).toBeFocused()
      await panel.getByRole('button', { name: 'Add back Zoe' }).click()
      await expect(card(page, 'Zoe')).toBeVisible()
      // Her toggle can't be changed: gets gifts is the only thing she has on.
      await expect(panel.getByLabel('Zoe gets gifts')).toBeDisabled()
      await expect(panel.getByText('Zoe', { exact: true })).toBeFocused()
      await expect(panel.getByRole('button', { name: 'Add back Zoe' })).toHaveCount(0)
      await expect(panel.getByRole('alert')).toHaveCount(0)

      // Zoe has never signed in, so anyone may correct her name.
      await panel.getByRole('button', { name: 'More actions for Zoe' }).click()
      await panel.getByRole('button', { name: 'Edit name' }).click()
      await panel.getByLabel('Name for Zoe').fill('Zoe Brown')
      await panel.getByLabel('Goes by').fill('Zo')
      await panel.getByRole('button', { name: 'Save name' }).click()
      // The list of people shows full names; everywhere else on the event, what they go by.
      await expect(card(page, 'Zo')).toBeVisible()
      await expect(panel.getByRole('button', { name: 'More actions for Zoe Brown' })).toBeFocused()
      await expectAccessible(page)

      const sam = await second(browser, f.people.sam, `/events/${f.eventId}`)
      const samPanel = sam.page.getByRole('region', { name: 'People' })
      await samPanel.getByText(/^People \(/).click()
      await expect(samPanel.getByText('Nora', { exact: true })).toBeVisible()
      // Others can correct a name but can't remove anyone or stop them taking part.
      await samPanel.getByRole('button', { name: 'More actions for Zoe Brown' }).click()
      await expect(samPanel.getByRole('button', { name: 'Edit name' })).toBeVisible()
      await expect(samPanel.getByRole('button', { name: 'Remove from event' })).toHaveCount(0)
      await expect(samPanel.getByLabel('Raj participates')).toBeDisabled()
      await sam.context.close()
    })

    test('anyone taking part adds, changes and removes the photo of a child who never signs in', async ({ page }) => {
      const f = await seed('birthday')
      // Theo is four here: he only gets gifts, has no address and never signs in.
      await sql`update event_members set participates = false where event_id = ${f.eventId} and person_id = ${f.people.theo.id}`
      await sql`update people set email = null where id = ${f.people.theo.id}`
      await quiet(f.people.ben)
      await open(page, f.people.ben, `/events/${f.eventId}`)
      const panel = page.getByRole('region', { name: 'People' })
      await panel.getByText(/^People \(/).click()
      const theoRow = panel.getByRole('listitem').filter({ hasText: 'Theo' })
      await expect(theoRow.locator('img')).toHaveCount(0)

      await panel.getByRole('button', { name: 'More actions for Theo' }).click()
      await expect(panel.getByRole('button', { name: 'Remove photo' })).toHaveCount(0)
      await panel.getByRole('button', { name: 'Add photo' }).click()
      const dialog = page.getByRole('dialog', { name: 'Add a photo of Theo' })
      await expect(dialog.getByRole('button', { name: 'Save photo' })).toBeDisabled()
      await dialog.locator('input[type="file"]').setInputFiles(PNG_FILE)
      await expectAccessible(page)
      await dialog.getByRole('button', { name: 'Save photo' }).click()
      await expect(dialog).toHaveCount(0)
      await expect(theoRow.locator('img')).toHaveAttribute('src', new RegExp(`/avatars/${f.people.theo.id}/`))
      await expect(panel.getByRole('button', { name: 'More actions for Theo' })).toBeFocused()
      const [{ photo_path: first }] = await sql`select photo_path from people where id = ${f.people.theo.id}`

      // The birthday's present on the home page is Theo's photo now.
      await page.goto('/')
      await expect(page.locator('.present-photo')).toHaveAttribute('src', new RegExp(`/avatars/${first}$`))

      // Changing it, then taking it away.
      await page.goto(`/events/${f.eventId}`)
      await panel.getByText(/^People \(/).click()
      await panel.getByRole('button', { name: 'More actions for Theo' }).click()
      await panel.getByRole('button', { name: 'Change photo' }).click()
      await page.getByRole('dialog', { name: 'Change a photo of Theo' }).locator('input[type="file"]').setInputFiles(PNG_FILE)
      await page.getByRole('dialog').getByRole('button', { name: 'Save photo' }).click()
      await expect(theoRow.locator('img')).not.toHaveAttribute('src', new RegExp(`/avatars/${first}$`))
      await panel.getByRole('button', { name: 'More actions for Theo' }).click()
      await panel.getByRole('button', { name: 'Remove photo' }).click()
      await expect(theoRow.locator('img')).toHaveCount(0)
    })

    test('anyone taking part adds a photo for a signed-in member who has none, until they choose their own', async ({ page }) => {
      const f = await seed('christmas')
      await quiet(f.people.alex)
      // Raj has signed in but never picked a photo.
      await sql`update people set auth_user_id = ${randomUUID()}, photo_path = null, photo_chosen_at = null where id = ${f.people.raj.id}`
      await open(page, f.people.alex, `/events/${f.eventId}`)
      const panel = page.getByRole('region', { name: 'People' })
      await panel.getByText(/^People \(/).click()
      const rajRow = panel.getByRole('listitem').filter({ hasText: 'Raj' })

      await panel.getByRole('button', { name: 'More actions for Raj' }).click()
      await expect(panel.getByRole('button', { name: 'Edit name' })).toHaveCount(0)
      await panel.getByRole('button', { name: 'Add photo' }).click()
      const dialog = page.getByRole('dialog', { name: 'Add a photo of Raj' })
      await expect(dialog.getByText('Until Raj picks their own photo, anyone taking part can set this one.')).toBeVisible()
      await dialog.locator('input[type="file"]').setInputFiles(PNG_FILE)
      await dialog.getByRole('button', { name: 'Save photo' }).click()
      await expect(dialog).toHaveCount(0)
      await expect(rajRow.locator('img')).toHaveAttribute('src', new RegExp(`/avatars/${f.people.raj.id}/`))

      // Your own photo is yours to change in account settings, not through this menu.
      const alexMenu = panel.getByRole('button', { name: 'More actions for Alex' })
      if (await alexMenu.count()) {
        await alexMenu.click()
        for (const name of ['Add photo', 'Change photo', 'Remove photo']) {
          await expect(panel.getByRole('button', { name })).toHaveCount(0)
        }
        await page.keyboard.press('Escape')
      }

      // Once Raj chooses a photo, nobody else can touch it.
      await sql`update people set photo_chosen_at = now() where id = ${f.people.raj.id}`
      await page.goto(`/events/${f.eventId}`)
      await panel.getByText(/^People \(/).click()
      await panel.getByRole('button', { name: 'More actions for Raj' }).click()
      for (const name of ['Add photo', 'Change photo', 'Remove photo']) {
        await expect(panel.getByRole('button', { name })).toHaveCount(0)
      }
    })

    test('someone already on the event is not offered again when inviting', async ({ page }) => {
      const f = await seed('christmas')
      await quiet(f.people.alex)
      await open(page, f.people.alex, `/events/${f.eventId}`)
      await page.getByRole('button', { name: 'Invite someone' }).click()
      const dialog = page.getByRole('dialog', { name: 'Invite someone' })
      await dialog.getByLabel('Name').fill('Raj')
      await expect(dialog.getByRole('listbox', { name: 'People you know' })).toHaveCount(0)
      await expect(dialog.getByText("There's already a Raj here. Is this the same person?")).toBeVisible()
    })

    test('an invalid person is not dropped when inviting', async ({ page }) => {
      const f = await seed('christmas')
      await quiet(f.people.alex)
      await open(page, f.people.alex, `/events/${f.eventId}`)
      await page.getByRole('button', { name: 'Invite someone' }).click()
      const dialog = page.getByRole('dialog', { name: 'Invite someone' })
      await dialog.getByLabel('Name').fill('Nora')
      await dialog.getByLabel('Email').fill('not-an-email')
      let posted = 0
      await page.route('**/api/events/*/members', (route) => {
        posted++
        return route.continue()
      })
      await dialog.getByRole('button', { name: 'Add to event' }).click()
      await expect(dialog.getByText('Enter a valid email address.')).toBeVisible()
      await expect(dialog).toBeVisible()
      await expect(dialog.getByLabel('Name')).toHaveValue('Nora')
      expect(posted).toBe(0)
    })

    test('leaving: a participant leaves and lands home; the creator is told about the handover', async ({ page }) => {
      const f = await seed('christmas')
      await quiet(f.people.alex, f.people.walt)
      await open(page, f.people.walt, `/events/${f.eventId}`)
      const panel = page.getByRole('region', { name: 'People' })
      await panel.getByText(/^People \(/).click()
      await expect(panel.getByRole('button', { name: /^Leave this event/ })).toHaveCount(1)
      await panel.getByRole('button', { name: 'Leave this event' }).click()
      const dialog = page.getByRole('dialog', { name: 'Leave this event?' })
      await expect(dialog).toBeVisible()
      await expect(dialog.getByText(/handed over/)).toHaveCount(0)
      // Cancel changes nothing.
      await dialog.getByRole('button', { name: 'Cancel' }).click()
      await expect(dialog).toHaveCount(0)
      await expect(panel.getByRole('button', { name: 'Leave this event' })).toBeFocused()
      await panel.getByRole('button', { name: 'Leave this event' }).click()
      await dialog.getByRole('button', { name: 'Leave event' }).click()
      await expect(page).toHaveURL(/\/$/)
      await page.goto(`/events/${f.eventId}`)
      await expect(page.getByRole('heading', { name: "We can't find that page" })).toBeVisible()

      // The creator is told the event is handed to someone else, and it is.
      await open(page, f.people.alex, `/events/${f.eventId}`)
      const alexPanel = page.getByRole('region', { name: 'People' })
      await alexPanel.getByText(/^People \(/).click()
      await alexPanel.getByRole('button', { name: 'Leave this event' }).click()
      await expect(page.getByRole('dialog').getByText(/handed over/)).toBeVisible()
      await expectAccessible(page)
      await page.getByRole('dialog').getByRole('button', { name: 'Leave event' }).click()
      await expect(page).toHaveURL(/\/$/)
      const [{ creator_id }] = await sql`select creator_id from events where id = ${f.eventId}`
      expect(creator_id).not.toBe(f.people.alex.id)
    })

    test('a sole participant who tries to leave sees the reason', async ({ page }) => {
      const f = await seed('birthday')
      await quiet(f.people.alex)
      await sql`update event_members set removed_at = now() where event_id = ${f.eventId} and person_id <> ${f.people.alex.id}`
      await open(page, f.people.alex, `/events/${f.eventId}`)
      const panel = page.getByRole('region', { name: 'People' })
      await panel.getByText(/^People \(/).click()
      await panel.getByRole('button', { name: 'Leave this event' }).click()
      await page.getByRole('dialog').getByRole('button', { name: 'Leave event' }).click()
      await expect(page.getByRole('dialog').getByRole('alert')).toHaveText("You're the only one taking part. Delete the event instead.")
      await expect(page).toHaveURL(/\/events\//)
    })
  })
}

test('an event where nobody gets gifts says what to do next', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam)
  await sql`delete from idea_givers where idea_id in (select i.id from ideas i where i.occurrence_id = ${f.occurrenceId})`
  await sql`delete from ideas where occurrence_id = ${f.occurrenceId}`
  await sql`delete from event_members where event_id = ${f.eventId} and not participates`
  await sql`update event_members set gets_gifts = false where event_id = ${f.eventId}`
  await open(page, f.people.sam, `/events/${f.eventId}`)
  await expect(page.getByText('Nobody on this event gets gifts yet.')).toBeVisible()

  await page.getByRole('region', { name: 'People' }).getByText(/^People \(/).click()
  // The box changes once the server has answered.
  await page.getByRole('checkbox', { name: 'Priya gets gifts' }).click()
  await expect(card(page, 'Priya')).toBeVisible()
  await expect(page.getByText('Nobody on this event gets gifts yet.')).toHaveCount(0)
})


test('people go by their first names, with a last initial where two would look alike', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam)
  await sql`update people set name = 'Priya Shah' where id = ${f.people.priya.id}`
  await sql`update people set name = 'Alex Stone' where id = ${f.people.alex.id}`
  await sql`update people set name = 'Alex Moore' where id = ${f.people.dana.id}`
  await open(page, f.people.sam, `/events/${f.eventId}`)
  await expect(card(page, 'Priya')).toBeVisible()
  await expect(card(page, 'Alex S.')).toBeVisible()
  await expect(card(page, 'Alex M.')).toBeVisible()
  // Where an idea came from, and on its page.
  await expect(rowIn(card(page, 'Priya'), 'Wool scarf')).toContainText('from Alex S.')
  await page.goto(`/ideas/${f.ideas.scarfForPriya.id}`)
  await expect(page.getByText('For Priya, suggested by Alex S.')).toBeVisible()
  await expect(page.getByRole('article', { name: 'Alex S.' }).first()).toBeVisible()
})

// A phone: the title has the whole row, a decision leads the line under it, and an undecided idea says nothing there.
test('on a phone, a yes leads the line under the title and an undecided idea shows no decision', async ({ browser }) => {
  const f = await seed('christmas')
  await quiet(f.people.sam)
  const context = await browser.newContext({ baseURL: WEB, viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true })
  const page = await context.newPage()
  await open(page, f.people.sam, `/events/${f.eventId}`)

  const puzzle = rowIn(card(page, 'Ruth'), 'Jigsaw puzzle')
  await expect(puzzle.getByText('from Walt', { exact: true })).toBeVisible()
  await expect(puzzle.getByRole('button', { name: /^Decision/ })).toHaveCount(0)

  const scarf = rowIn(card(page, 'Priya'), 'Wool scarf')
  const pill = scarf.getByRole('button', { name: /^Decision/ })
  await expect(pill).toHaveCount(1)
  // Only "Yes" here; the idea's page says who is giving it.
  await expect(pill).toHaveText(/^Yes/)
  await expect(pill.locator('.pill-givers')).toBeHidden()
  const [title, yes, from] = await Promise.all([
    scarf.getByRole('link', { name: 'Wool scarf' }).boundingBox(),
    pill.boundingBox(),
    scarf.getByText('from Alex', { exact: true }).boundingBox(),
  ])
  // Under the title, starting where it starts, with where it came from after it on the same line.
  expect(yes!.y).toBeGreaterThan(title!.y + title!.height / 2)
  expect(Math.abs(yes!.x - title!.x)).toBeLessThan(2)
  expect(from!.x).toBeGreaterThan(yes!.x + yes!.width)
  expect(Math.abs(from!.y + from!.height / 2 - (yes!.y + yes!.height / 2))).toBeLessThan(4)

  // Still a 44px target, and tapping it still moves the decision on.
  expect(yes!.height).toBeGreaterThanOrEqual(44)
  await pill.tap()
  await expect(pill).toHaveText('No')
  await expectNoHorizontalScroll(page)
  await context.close()
})
