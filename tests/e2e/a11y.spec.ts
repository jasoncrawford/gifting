import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { sql } from '../../server/db.js'
import { LoginToken } from '../../server/models/login-token.js'
import { unsubscribeUrl } from '../../server/email/unsubscribe.js'
import {
  emailLinkFor,
  expectAccessible,
  expectNoHorizontalScroll,
  expireLinksOf,
  resetRateLimits,
  seed,
  signInAs,
} from './helpers.js'
import type { FixturePerson } from '../server/helpers/fixtures.js'

// Every screen: no serious or critical axe violation, no horizontal scroll at 360px, and touch targets of
// at least 44px. The sizes below are the ones the app is designed for.
const SIZES = [
  { label: '360px', size: { width: 360, height: 740 } },
  { label: 'desktop', size: { width: 1280, height: 900 } },
]

// Each test runs axe and the target check on many screens, at two sizes: long work, especially with
// other tests running alongside.
test.describe.configure({ timeout: 90_000 })

test.beforeEach(async () => {
  await resetRateLimits()
})

async function quiet(...people: FixturePerson[]) {
  await sql`update people set photo_prompted_at = now(), event_photo_prompted_at = now() where id in ${sql(people.map((p) => p.id))}`
}

// Interactive things smaller than 44px in either direction. A checkbox or radio is measured by its label
// (or the row it sits in). Only a link inside a paragraph or list item, with text of its own beside it in the
// same element, is exempt, as WCAG's own target-size exception for a link in a sentence allows. Things that
// aren't on screen are left out too.
async function smallTargets(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const MIN = 44
    const selector = 'a[href], button, select, textarea, summary, input:not([type=hidden]), [role=button], [role=option], [role=link], [role=menuitem]'
    const bad: string[] = []
    for (const el of document.querySelectorAll<HTMLElement>(selector)) {
      const style = getComputedStyle(el)
      if (style.visibility === 'hidden' || style.display === 'none') continue
      if (el.closest('[aria-hidden="true"], [inert]')) continue
      let box: Element = el
      if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio' || el.type === 'file')) {
        box = el.labels?.[0] ?? el.closest('label') ?? el.parentElement ?? el
      }
      const r = box.getBoundingClientRect()
      if (r.width === 0 || r.height === 0) continue
      // The skip link is off screen until focused.
      if (r.bottom < 0 || r.right < 0) continue
      if (r.width >= MIN - 0.5 && r.height >= MIN - 0.5) continue
      if (el instanceof HTMLAnchorElement && style.display === 'inline') {
        const parent = el.parentElement
        const inSentence = parent && ['P', 'LI'].includes(parent.tagName)
        const siblingText = [...(parent?.childNodes ?? [])].some((n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? '').trim().length > 0)
        if (inSentence && siblingText) continue
      }
      const label = (el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 30)
      bad.push(`${el.tagName.toLowerCase()} "${label}" ${Math.round(r.width)}x${Math.round(r.height)}`)
    }
    return bad
  })
}

async function checkScreen(page: Page, what: string): Promise<void> {
  await expectAccessible(page)
  await expectNoHorizontalScroll(page)
  expect(await smallTargets(page), `touch targets on ${what}`).toEqual([])
}

// Runs the check at both sizes; `setup` brings the screen up again after a resize.
async function atBothSizes(page: Page, what: string, setup: () => Promise<void>) {
  for (const { label, size } of SIZES) {
    await page.setViewportSize(size)
    await setup()
    await checkScreen(page, `${what} at ${label}`)
  }
}

const heading = (page: Page, name: string | RegExp) => page.getByRole('heading', { name }).first()

test('the touch target check itself notices a small button and lets a link in a sentence be', async ({ page }) => {
  await page.setContent(`<main>
    <button style="width:20px;height:20px">x</button>
    <p>Read <a href="#">this</a> now.</p>
    <ul><li>Also <a href="#">that one</a></li></ul>
    <a href="#" style="display:inline-block">Lonely</a>
    <p><a href="#">Only a link in a paragraph</a></p>
    <div>Words in a <a href="#">div, not a sentence</a></div>
    <p><em>Text</em> and <a href="#"><span>link</span></a> next to a nested element</p>
  </main>`)
  const bad = await smallTargets(page)
  expect(bad.map((b) => b.split(' ')[0] + ' ' + b.split('"')[1])).toEqual([
    'button x',
    'a Lonely',
    'a Only a link in a paragraph',
    'a div, not a sentence',
  ])
})

test.describe('signed out', () => {
  test('sign-in, signup, check your email, expired link and not found', async ({ page }) => {
    const { people } = await seed('christmas')
    await atBothSizes(page, 'sign-in', async () => {
      await page.goto('/sign-in')
      await expect(page.getByLabel('Email')).toBeVisible()
    })
    await atBothSizes(page, 'signup', async () => {
      await page.goto('/signup')
      await expect(page.getByLabel('Email')).toBeVisible()
    })
    await atBothSizes(page, 'check your email', async () => {
      await page.goto('/sign-in')
      await page.getByLabel('Email').fill(people.priya.email!)
      await page.getByRole('button', { name: 'Email me a sign-in link' }).click()
      await expect(heading(page, 'Check your email')).toBeVisible()
    })
    const path = await emailLinkFor(people.sam, '/')
    await expireLinksOf(people.sam)
    await atBothSizes(page, 'expired link', async () => {
      await page.goto(path)
      await expect(page.getByText('This link has expired. We can email you a new one.')).toBeVisible()
    })
    await atBothSizes(page, 'not found', async () => {
      await page.goto('/nope')
      await expect(heading(page, "We can't find that page")).toBeVisible()
    })
  })

  test('unsubscribe: asking, done and invalid', async ({ page }) => {
    const f = await seed('christmas')
    const url = new URL(unsubscribeUrl(f.people.alex.id, { kind: 'idea', ideaId: f.ideas.scarfForPriya.id }))
    await atBothSizes(page, 'unsubscribe', async () => {
      await page.goto(url.pathname + url.search)
      await expect(page.getByRole('button', { name: 'Stop these emails' })).toBeVisible()
    })
    await page.getByRole('button', { name: 'Stop these emails' }).click()
    await expect(heading(page, 'Done')).toBeVisible()
    await checkScreen(page, 'unsubscribe, done')
    await page.goto('/unsubscribe?t=nope')
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    await checkScreen(page, 'unsubscribe, invalid')
  })
})

test.describe('home and events', () => {
  test('home empty and full, past events, create event', async ({ page }) => {
    const [{ id, email }] = await sql`insert into people (name, email, photo_prompted_at, event_photo_prompted_at) values ('Nova', ${`nova-${randomUUID().slice(0, 8)}@example.test`}, now(), now()) returning id, email`
    const nova = { id, name: 'Nova', email }
    await signInAs(page, nova)
    await atBothSizes(page, 'home, empty', async () => {
      await page.goto('/')
      await expect(page.getByRole('region', { name: 'Start your first event' })).toBeVisible()
    })
    const f = await seed('christmas')
    await quiet(...Object.values(f.people))
    await signInAs(page, f.people.sam)
    await atBothSizes(page, 'home, full', async () => {
      await page.goto('/')
      await expect(page.getByRole('region', { name: 'Upcoming events' })).toBeVisible()
    })
    await atBothSizes(page, 'past events', async () => {
      await page.goto('/past')
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    })
    await atBothSizes(page, 'create event', async () => {
      await page.goto('/events/new')
      await page.getByLabel('Occasion').selectOption('christmas')
      await page.getByRole('group', { name: 'Add someone' }).getByLabel('Name').fill('Nora')
      await page.getByRole('group', { name: 'Add someone' }).getByRole('button', { name: 'Add person' }).click()
      await expect(page.getByRole('list', { name: 'People on this event' })).toBeVisible()
    })
  })

  test('event page as a recipient and as someone who is not, with its dialogs and panel', async ({ page }) => {
    const f = await seed('christmas')
    await quiet(...Object.values(f.people))
    await signInAs(page, f.people.priya)
    await atBothSizes(page, 'event, as a recipient', async () => {
      await page.goto(`/events/${f.eventId}`)
      await expect(page.getByRole('heading', { level: 1, name: 'Christmas' })).toBeVisible()
      await expect(page.getByText('Everything else about your gifts is under wraps')).toBeVisible()
    })
    // A birthday where Priya only takes part: no wish list.
    const b = await seed('birthday')
    await quiet(...Object.values(b.people))
    await signInAs(page, b.people.priya)
    await atBothSizes(page, 'event, as a non-recipient', async () => {
      await page.goto(`/events/${b.eventId}`)
      await expect(page.getByRole('heading', { level: 1, name: "Theo's birthday" })).toBeVisible()
      await expect(page.getByRole('region', { name: 'Your wish list' })).toHaveCount(0)
    })

    await signInAs(page, f.people.alex)
    await page.goto(`/events/${f.eventId}`)
    await atBothSizes(page, 'invite dialog', async () => {
      await page.goto(`/events/${f.eventId}`)
      await page.getByRole('button', { name: 'Invite someone' }).click()
      await expect(page.getByRole('dialog', { name: 'Invite someone' })).toBeVisible()
    })
    await atBothSizes(page, 'people panel', async () => {
      await page.goto(`/events/${f.eventId}`)
      await page.getByRole('region', { name: 'People' }).getByText(/^People \(/).click()
      await expect(page.getByRole('button', { name: 'More actions for Raj' })).toBeVisible()
    })
    await signInAs(page, f.people.ruth)
    await atBothSizes(page, 'leave dialog', async () => {
      await page.goto(`/events/${f.eventId}`)
      await page.getByRole('region', { name: 'People' }).getByText(/^People \(/).click()
      await page.getByRole('button', { name: 'Leave this event' }).click()
      await expect(page.getByRole('dialog', { name: 'Leave this event?' })).toBeVisible()
    })
  })
})

test.describe('idea page', () => {
  test('as the recipient of their own idea, as a recipient of an idea from someone else, and as the group', async ({ page }) => {
    const f = await seed('christmas')
    await quiet(...Object.values(f.people))
    const own = f.ideas.bootsForPriya.id
    await signInAs(page, f.people.priya)
    await atBothSizes(page, 'idea, as its recipient', async () => {
      await page.goto(`/ideas/${own}`)
      await expect(page.getByRole('heading', { level: 1, name: 'Waterproof boots' })).toBeVisible()
      await expect(page.getByRole('textbox', { name: 'Add a note' })).toBeVisible()
    })
    // The recipient of an idea someone else made for them can't open it: the same page as any missing one.
    await atBothSizes(page, 'idea, hidden from its recipient', async () => {
      await page.goto(`/ideas/${f.ideas.scarfForPriya.id}`)
      await expect(heading(page, "We can't find that page")).toBeVisible()
    })
    await signInAs(page, f.people.sam)
    await atBothSizes(page, "idea, as the group (another's idea)", async () => {
      await page.goto(`/ideas/${f.ideas.scarfForPriya.id}`)
      await expect(page.getByRole('button', { name: 'Considering' })).toBeVisible()
    })
    await atBothSizes(page, "idea, as the group (the recipient's own idea)", async () => {
      await page.goto(`/ideas/${own}`)
      await expect(page.getByRole('button', { name: 'Considering' })).toBeVisible()
    })
    await atBothSizes(page, 'mention menu', async () => {
      await page.goto(`/ideas/${own}`)
      await page.getByRole('textbox', { name: 'Add a comment' }).fill('')
      await page.getByRole('textbox', { name: 'Add a comment' }).pressSequentially('@')
      await expect(page.getByRole('listbox', { name: 'People to tag' })).toBeVisible()
    })
    // The person who suggested an idea can delete it.
    await signInAs(page, f.people.alex, `/ideas/${f.ideas.scarfForPriya.id}`)
    await page.getByRole('button', { name: 'More actions for Wool scarf' }).click()
    await page.locator('.idea-menu-list').getByRole('button', { name: 'Delete' }).click()
    await expect(page.getByRole('dialog')).toBeVisible()
    await checkScreen(page, 'delete dialog')
    await page.setViewportSize(SIZES[0].size)
    await checkScreen(page, 'delete dialog at 360px')
  })
})

test.describe('settings', () => {
  test('settings, and the forms a mailed link opens', async ({ page }) => {
    const { people } = await seed('christmas')
    await quiet(people.walt)
    await signInAs(page, people.walt)
    await atBothSizes(page, 'settings', async () => {
      await page.goto('/settings')
      await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()
    })
    const token = await LoginToken.create({ personId: people.walt.id, purpose: 'sensitive', next: '/settings', now: new Date(), sentTo: people.walt.email! })
    await atBothSizes(page, 'sensitive forms', async () => {
      await page.goto(`/settings?sensitive=${token}`)
      await expect(page.getByRole('heading', { name: 'Change your email' })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Delete my account…' })).toBeVisible()
    })
    await page.getByRole('button', { name: 'Delete my account…' }).click()
    await expect(page.getByRole('button', { name: 'Yes, delete my account' })).toBeVisible()
    await checkScreen(page, 'delete account confirmation')
  })
})

// Tabs through a page, checking that every interactive element is reached, on screen, and shows a ring
// that its unfocused self does not have.
async function expectKeyboardReach(page: Page, minimum: number): Promise<void> {
  const tabbable = await page.evaluate(() => {
    const selector = 'a[href], button:not([disabled]), input:not([type=hidden]):not([disabled]), select, textarea, summary, [tabindex]:not([tabindex="-1"])'
    const visible = (el: HTMLElement) => {
      const r = el.getBoundingClientRect()
      const s = getComputedStyle(el)
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && !el.closest('[inert]')
    }
    const all = [...document.querySelectorAll<HTMLElement>(selector)].filter(visible)
    const looks: string[] = []
    all.forEach((el, i) => {
      el.setAttribute('data-probe', String(i))
      const s = getComputedStyle(el)
      looks.push(`${s.outlineStyle} ${s.outlineWidth} ${s.outlineColor} ${s.outlineOffset} ${s.boxShadow}`)
    })
    return all.map((el, i) => ({ label: `${el.tagName.toLowerCase()} ${(el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 40)}`, unfocused: looks[i] }))
  })
  expect(tabbable.length).toBeGreaterThanOrEqual(minimum)

  const reached = new Set<string>()
  const unfocused: string[] = []
  await page.locator('body').click({ position: { x: 1, y: 1 } })
  for (let i = 0; i < tabbable.length + 15; i++) {
    await page.keyboard.press('Tab')
    const state = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null
      if (!el || el === document.body) return null
      const s = getComputedStyle(el)
      const r = el.getBoundingClientRect()
      return {
        probe: el.getAttribute('data-probe'),
        look: `${s.outlineStyle} ${s.outlineWidth} ${s.outlineColor} ${s.outlineOffset} ${s.boxShadow}`,
        label: `${el.tagName.toLowerCase()} ${(el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 40)}`,
        onScreen: r.bottom > 0 && r.top < innerHeight,
      }
    })
    if (!state) continue
    if (state.probe) reached.add(state.probe)
    const was = state.probe ? tabbable[Number(state.probe)].unfocused : ''
    if (state.look === was || !state.onScreen) unfocused.push(state.label)
  }
  const missed = tabbable.filter((_, i) => !reached.has(String(i))).map((t) => t.label)
  expect(missed, 'interactive elements the Tab key never reached').toEqual([])
  expect(unfocused, 'focused elements whose look does not change, or that are off screen').toEqual([])
}

test.describe('keyboard', () => {
  test('tabbing through the event page reaches every action, with a visible focus', async ({ page }) => {
    const f = await seed('christmas')
    await quiet(...Object.values(f.people))
    await signInAs(page, f.people.priya, `/events/${f.eventId}`)
    await expect(page.getByRole('heading', { level: 1, name: 'Christmas' })).toBeVisible()
    await expect(card(page, 'Zoe')).toBeVisible()
    // The people panel is folded away until opened; its controls are part of the page once it is.
    await page.getByRole('region', { name: 'People' }).getByText(/^People \(/).click()
    await expect(page.getByRole('button', { name: 'Leave this event' })).toBeVisible()
    await expectKeyboardReach(page, 20)
  })

  test('the same on home, an idea, create event and settings', async ({ page }) => {
    const f = await seed('christmas')
    await quiet(...Object.values(f.people))
    await signInAs(page, f.people.sam)
    for (const [path, ready, minimum] of [
      ['/', page.getByRole('region', { name: 'Upcoming events' }), 4],
      // Not the Decision panel: it shows from the first paint, read-only until the event has loaded.
      [`/ideas/${f.ideas.bootsForPriya.id}`, page.getByLabel('Add a comment'), 8],
      ['/events/new', page.getByLabel('Occasion'), 6],
      ['/settings', page.getByRole('heading', { level: 1, name: 'Settings' }), 4],
    ] as const) {
      await page.goto(path)
      await expect(ready, path).toBeVisible()
      await expectKeyboardReach(page, minimum)
    }
  })

  test('nothing moves for someone who asks for reduced motion', async ({ page }) => {
    const f = await seed('christmas')
    await quiet(...Object.values(f.people))
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await signInAs(page, f.people.sam, `/events/${f.eventId}`)
    await expect(page.getByRole('heading', { level: 1, name: 'Christmas' })).toBeVisible()
    const moving = await page.evaluate(() =>
      [...document.querySelectorAll('*')].filter((el) => {
        const s = getComputedStyle(el)
        return (s.animationName !== 'none' && parseFloat(s.animationDuration) > 0) || parseFloat(s.transitionDuration) > 0
      }).length,
    )
    expect(moving).toBe(0)
  })
})

const card = (page: Page, name: string) => page.getByRole('article', { name })
