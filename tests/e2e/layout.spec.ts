import { expect, test, type Locator, type Page } from '@playwright/test'
import { sql } from '../../server/db.js'
import { emailLinkFor, expireLinksOf, resetRateLimits, seed, signInAs } from './helpers.js'
import type { FixturePerson } from '../server/helpers/fixtures.js'

const DESKTOP = { width: 1280, height: 900 }
const PHONE = { width: 360, height: 740 }

test.beforeEach(async () => {
  await resetRateLimits()
})

async function quiet(...people: FixturePerson[]) {
  await sql`update people set photo_prompted_at = now(), event_photo_prompted_at = now() where id in ${sql(people.map((p) => p.id))}`
}

// Where the left and right edges of a page's content are, inside the padding of its main area.
async function contentEdges(page: Page): Promise<{ left: number; right: number }> {
  return page.locator('main').evaluate((el) => {
    const r = el.getBoundingClientRect()
    const s = getComputedStyle(el)
    return { left: r.left + parseFloat(s.paddingLeft), right: r.right - parseFloat(s.paddingRight) }
  })
}

const leftOf = async (page: Page, selector: string) => (await page.locator(selector).first().boundingBox())!.x
const rightOf = async (page: Page, selector: string) => {
  const box = (await page.locator(selector).first().boundingBox())!
  return box.x + box.width
}

test.describe('on a desktop', () => {
  test.use({ viewport: DESKTOP })

  test('the header lines up with the content on pages with and without paper', async ({ page }) => {
    const f = await seed('christmas')
    await quiet(...Object.values(f.people))
    await signInAs(page, f.people.priya)
    for (const path of ['/', `/events/${f.eventId}`, `/ideas/${f.ideas.bootsForPriya.id}`, '/past']) {
      await page.goto(path)
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
      const edges = await contentEdges(page)
      const logoOrBack = page.locator('header').first().locator('a').first()
      expect(Math.round((await logoOrBack.boundingBox())!.x), `${path}: header start`).toBe(Math.round(edges.left))
      expect(Math.round(await rightOf(page, 'header [aria-haspopup], header button')), `${path}: header end`).toBe(Math.round(edges.right))
    }
  })

  test('settings starts at the same left edge as the other pages', async ({ page }) => {
    const f = await seed('christmas')
    await quiet(...Object.values(f.people))
    await signInAs(page, f.people.priya, '/past')
    await expect(page.getByRole('heading', { level: 1, name: 'Past events' })).toBeVisible()
    const past = await leftOf(page, 'h1')
    await page.goto('/settings')
    await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()
    expect(await leftOf(page, 'h1')).toBe(past)
    expect(await leftOf(page, '.settings-section')).toBe(past)
  })

  test('the all-email switch sits close to what it explains', async ({ page }) => {
    const f = await seed('christmas')
    await quiet(...Object.values(f.people))
    await signInAs(page, f.people.priya, '/settings')
    const row = page.locator('.settings-row').first()
    await expect(row).toBeVisible()
    const note = page.getByText('Invitations and sign-in links you ask for still arrive.')
    const gap = (await note.boundingBox())!.y - (await row.boundingBox())!.y - (await row.boundingBox())!.height
    expect(gap).toBeLessThanOrEqual(8)
  })
})

test('the Invite button is readable on the paper of every kind of event', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(...Object.values(f.people))
  await signInAs(page, f.people.alex)
  for (const kind of ['christmas', 'valentines', 'mothers_day', 'fathers_day', 'birthday', 'anniversary']) {
    await sql`update events set kind = ${kind} where id = ${f.eventId}`
    await page.goto(`/events/${f.eventId}`)
    const invite = page.getByRole('button', { name: 'Invite someone' })
    await expect(invite).toBeVisible()
    const look = await invite.evaluate((el) => {
      const s = getComputedStyle(el)
      return { background: s.backgroundColor, border: s.borderTopColor, width: s.borderTopWidth, ink: getComputedStyle(document.body).color }
    })
    // White, edged in ink: neither colour is one the paper uses, so it holds on all of them.
    expect(look.background, kind).toBe('rgb(255, 255, 255)')
    expect(look.border, kind).toBe(look.ink)
    expect(parseFloat(look.width), kind).toBeGreaterThanOrEqual(2)
  }
})

test('the banner puts the date and the days to go on separate lines', async ({ page }) => {
  const f = await seed('christmas')
  await quiet(...Object.values(f.people))
  await signInAs(page, f.people.priya, `/events/${f.eventId}`)
  const tag = page.locator('.event-banner-tag')
  await expect(tag.getByRole('heading', { level: 1, name: 'Christmas' })).toBeVisible()
  const lines = await tag.locator('p').allInnerTexts()
  expect(lines).toHaveLength(2)
  expect(lines[0]).toMatch(/^[A-Z][a-z]+day, December 25/)
  expect(lines[0]).not.toMatch(/days to go/)
  expect(lines[1]).toMatch(/^\d+ days to go$/)
})

test.describe('pages with no banner of their own', () => {
  test('create event, past events and not found have a band of paper at the top', async ({ page }) => {
    const f = await seed('christmas')
    await quiet(...Object.values(f.people))
    await signInAs(page, f.people.priya)
    for (const path of ['/events/new', '/past', '/nowhere-at-all']) {
      await page.goto(path)
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
      const band = page.locator('main .paper-band')
      await expect(band, path).toBeVisible()
      // Above the title, and no taller than a band.
      const b = (await band.boundingBox())!
      expect(b.y, path).toBeLessThan((await page.getByRole('heading', { level: 1 }).boundingBox())!.y)
      expect(b.height, path).toBeLessThanOrEqual(96)
    }
  })
})

test.describe('on a phone', () => {
  test.use({ viewport: PHONE })

  test('every row of people on create event starts at the same left edge, Remove included', async ({ page }) => {
    const f = await seed('christmas')
    await quiet(...Object.values(f.people))
    await signInAs(page, f.people.sam, '/events/new')
    await page.getByLabel('Occasion').selectOption('christmas')
    const form = page.getByRole('group', { name: 'Add someone' })
    for (const [name, gifts] of [['Nora', true], ['Zed', true]] as const) {
      await form.getByLabel('Name').fill(name)
      await form.getByLabel('Email').fill(`${name.toLowerCase()}@example.test`)
      if (gifts) await form.getByLabel('Gets gifts', { exact: true }).check()
      await form.getByRole('button', { name: 'Add person' }).click()
    }
    await expect(page.getByRole('list', { name: 'People on this event' }).getByRole('listitem')).toHaveCount(3)
    const lefts = await page.locator('.people-row').evaluateAll((rows) =>
      rows.map((row) => {
        const box = row.querySelector('.toggle input')!.getBoundingClientRect().left
        const remove = row.querySelector('.button-quiet')
        let text = null
        if (remove) {
          const range = document.createRange()
          range.selectNodeContents(remove)
          text = range.getBoundingClientRect().left
        }
        return { box: Math.round(box), text: text === null ? null : Math.round(text) }
      }),
    )
    expect(lefts).toHaveLength(3)
    for (const l of lefts) {
      expect(l.box).toBe(lefts[0].box)
      if (l.text !== null) expect(l.text).toBe(lefts[0].box)
    }
  })

  test('the expired-link button is set like every other button', async ({ page }) => {
    const { people } = await seed('christmas')
    const path = await emailLinkFor(people.sam, '/')
    await expireLinksOf(people.sam)
    const font = (el: Locator) =>
      el.evaluate((e) => {
        const s = getComputedStyle(e)
        return `${s.fontFamily} ${s.fontWeight} ${s.fontSize} ${s.letterSpacing}`
      })
    await page.goto(path)
    const expired = page.getByRole('button', { name: 'Email me a new link' })
    await expect(expired).toBeVisible()
    const expiredFont = await font(expired)
    await page.goto('/sign-in')
    const other = page.getByRole('button', { name: 'Email me a sign-in link' })
    await expect(other).toBeVisible()
    expect(expiredFont).toBe(await font(other))
  })
})
