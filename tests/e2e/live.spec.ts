import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test'
import { sql } from '../../server/db.js'
import { emailLinkFor, expectAccessible, resetRateLimits, seed, signInAs } from './helpers.js'
import type { FixturePerson } from '../server/helpers/fixtures.js'

const WEB = 'http://localhost:3100'

test.beforeEach(async () => {
  await resetRateLimits()
})

async function quiet(...people: FixturePerson[]) {
  await sql`update people set photo_prompted_at = now() where id in ${sql(people.map((p) => p.id))}`
}

async function newContext(browser: Browser) {
  return browser.newContext({ baseURL: WEB, viewport: { width: 1280, height: 900 } })
}

async function openAs(browser: Browser, who: FixturePerson, path: string) {
  const context = await newContext(browser)
  const page = await context.newPage()
  watch(page)
  await signInAs(page, who, path)
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  return { page, context }
}

// Calls the API the way the page does, with that page's own sign-in. For the changes a test makes
// as someone else; what the people under test see goes through the real pages.
async function apiAs<T = unknown>(page: Page, method: string, path: string, json?: unknown): Promise<T> {
  return page.evaluate(
    async ({ method, path, json }) => {
      const key = Object.keys(localStorage).find((k) => k.startsWith('sb-') && k.endsWith('-auth-token'))
      const token = JSON.parse(localStorage.getItem(key!)!).access_token as string
      const res = await fetch(path, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(json === undefined ? {} : { 'content-type': 'application/json' }) },
        body: json === undefined ? undefined : JSON.stringify(json),
      })
      if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}`)
      return (await res.json()) as T
    },
    { method, path, json },
  )
}

// The app's own query cache, as the dev server serves it to the page.
const QUERY_CLIENT = '/src/lib/queryClient.ts'
async function cacheDump(page: Page): Promise<string> {
  return page.evaluate(async (path) => {
    const { queryClient } = await import(/* @vite-ignore */ path)
    return JSON.stringify(queryClient.getQueryCache().getAll().map((q: { queryKey: unknown; state: { data?: unknown } }) => [q.queryKey, q.state.data ?? null]))
  }, QUERY_CLIENT)
}

const comment = (page: Page, text: string | RegExp) => page.getByRole('article').filter({ hasText: text })
const box = (page: Page, label: string) => page.getByRole('textbox', { name: label })
const card = (page: Page, name: string) => page.getByRole('article', { name })
const rowIn = (scope: Locator, title: string) =>
  scope.getByRole('listitem').filter({ has: scope.page().getByRole('link', { name: title, exact: true }) })
const titlesIn = (scope: Locator) => scope.getByRole('listitem').getByRole('link').allTextContents()

// Text that must stay off the page for a while, not just at one instant.
async function neverShows(page: Page, text: string, ms = 1500) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    expect(await page.getByText(text).count()).toBe(0)
    await page.waitForTimeout(50)
  }
}

// Text and a typed draft that must stay off the page for a while, not just at one instant.
async function neverShowsAny(page: Page, texts: string[], ms = 1500) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    for (const t of texts) expect(await page.getByText(t).count(), t).toBe(0)
    expect(await page.getByRole('textbox').count()).toBe(0)
    await page.waitForTimeout(50)
  }
}

// What the cache holds for an event's own detail query (not its views): the data, or null.
async function eventDetailData(page: Page, eventId: string): Promise<unknown> {
  return page.evaluate(
    async ({ path, eventId }) => {
      const { queryClient } = await import(/* @vite-ignore */ path)
      return queryClient.getQueryData(['event', eventId]) ?? null
    },
    { path: QUERY_CLIENT, eventId },
  )
}

const authOf = async (r: { allHeaders: () => Promise<Record<string, string>> }) => (await r.allHeaders())['authorization']

// The Realtime socket's frames as the page receives them.
function recordBroadcasts(page: Page): { changed: () => number } {
  const frames: string[] = []
  page.on('websocket', (ws) => {
    if (!ws.url().includes('/realtime/')) return
    ws.on('framereceived', (f) => {
      const text = typeof f.payload === 'string' ? f.payload : f.payload.toString()
      if (text.includes('broadcast') && text.includes('changed')) frames.push(text)
    })
  })
  return { changed: () => frames.length }
}

function recordApiRequests(page: Page): { count: () => number; since: () => string[] } {
  const seen: string[] = []
  page.on('request', (r) => {
    const u = new URL(r.url())
    if (u.pathname.startsWith('/api/')) seen.push(`${r.method()} ${u.pathname}`)
  })
  let mark = 0
  return {
    count: () => seen.length,
    since: () => {
      const out = seen.slice(mark)
      mark = seen.length
      return out
    },
  }
}

// Counts the Realtime joins the server has accepted, per page.
const joins = new WeakMap<Page, { ok: number }>()
function watch(page: Page) {
  const state = { ok: 0 }
  joins.set(page, state)
  page.on('websocket', (ws) => {
    if (!ws.url().includes('/realtime/')) return
    ws.on('framereceived', (f) => {
      const text = typeof f.payload === 'string' ? f.payload : f.payload.toString()
      if (text.includes('phx_reply') && text.includes('"status":"ok"') && text.includes('user:')) state.ok += 1
    })
  })
}

// Waits until the page's channel has joined (the nth time), so a signal sent next isn't lost to a race.
async function subscribed(page: Page, nth = 1) {
  await expect.poll(() => joins.get(page)!.ok).toBeGreaterThanOrEqual(nth)
}

test.describe('comments and notes arrive without a reload', () => {
  test("Sam's comment appears on Ruth's open idea; her half-typed draft, focus and scroll stay put", async ({ browser }) => {
    const f = await seed('christmas')
    await quiet(f.people.ruth, f.people.sam)
    const { page: ruth } = await openAs(browser, f.people.ruth, `/ideas/${f.ideas.scarfForPriya.id}`)
    const { page: sam } = await openAs(browser, f.people.sam, `/ideas/${f.ideas.scarfForPriya.id}`)
    // Short enough that the page scrolls.
    await ruth.setViewportSize({ width: 1280, height: 420 })
    await expect(comment(ruth, 'She mentioned liking green more.')).toBeVisible()
    await subscribed(ruth)

    const draft = box(ruth, 'Add a comment')
    await draft.fill('Half a thought about the sc')
    await draft.focus()
    await ruth.evaluate(() => window.scrollTo(0, 60))
    const before = await ruth.evaluate(() => window.scrollY)
    expect(before).toBeGreaterThan(0)
    const older = comment(ruth, 'She mentioned liking green more.')
    const olderTop = await older.evaluate((el) => el.getBoundingClientRect().top)

    await box(sam, 'Add a comment').fill('Found it in grey too.')
    await sam.getByRole('button', { name: 'Post comment' }).click()

    await expect(comment(ruth, 'Found it in grey too.')).toBeVisible()
    await expect(draft).toHaveValue('Half a thought about the sc')
    await expect(draft).toBeFocused()
    expect(await ruth.evaluate(() => window.scrollY)).toBe(before)
    expect(await older.evaluate((el) => el.getBoundingClientRect().top)).toBe(olderTop)
    // And it keeps working: a second one, still no reload and still the same draft.
    await apiAs(sam.context().pages()[0], 'POST', `/api/ideas/${f.ideas.scarfForPriya.id}/comments`, { body: 'One more.' })
    await expect(comment(ruth, 'One more.')).toBeVisible()
    await expect(draft).toHaveValue('Half a thought about the sc')
    await expect(draft).toBeFocused()
    expect(await ruth.evaluate(() => window.scrollY)).toBe(before)
    expect(await older.evaluate((el) => el.getBoundingClientRect().top)).toBe(olderTop)
    await expectAccessible(ruth)
  })

  test('a burst of comments is fetched about once, and ends with all of them', async ({ browser }) => {
    const f = await seed('christmas')
    await quiet(f.people.ruth, f.people.sam)
    const { page: ruth } = await openAs(browser, f.people.ruth, `/ideas/${f.ideas.scarfForPriya.id}`)
    const { page: sam } = await openAs(browser, f.people.sam, `/ideas/${f.ideas.scarfForPriya.id}`)
    await expect(comment(ruth, 'She mentioned liking green more.')).toBeVisible()
    await subscribed(ruth)
    await ruth.waitForTimeout(1000)
    const threadFetches: string[] = []
    ruth.on('request', (r) => {
      if (r.method() === 'GET' && new URL(r.url()).pathname === `/api/ideas/${f.ideas.scarfForPriya.id}/comments`) threadFetches.push(r.url())
    })
    const path = `/api/ideas/${f.ideas.scarfForPriya.id}/comments`
    await Promise.all([1, 2, 3, 4, 5].map((n) => apiAs(sam, 'POST', path, { body: `Burst ${n}` })))
    for (const n of [1, 2, 3, 4, 5]) await expect(comment(ruth, `Burst ${n}`)).toBeVisible()
    await ruth.waitForTimeout(600)
    expect(threadFetches.length).toBeLessThanOrEqual(2)
  })

  test("Priya's own note appears live for Sam", async ({ browser }) => {
    const f = await seed('christmas')
    await quiet(f.people.priya, f.people.sam)
    const { page: sam } = await openAs(browser, f.people.sam, `/ideas/${f.ideas.bootsForPriya.id}`)
    const { page: priya } = await openAs(browser, f.people.priya, `/ideas/${f.ideas.bootsForPriya.id}`)
    await subscribed(sam)
    await box(priya, 'Add a note').fill('Actually size 9 now.')
    await priya.getByRole('button', { name: 'Add note' }).click()
    await expect(comment(sam, 'Actually size 9 now.')).toBeVisible()
  })

  test("Sam's new idea and decision appear on Ruth's event page", async ({ browser }) => {
    const f = await seed('christmas')
    await quiet(f.people.ruth, f.people.sam)
    const { page: ruth } = await openAs(browser, f.people.ruth, `/events/${f.eventId}`)
    const { page: sam } = await openAs(browser, f.people.sam, `/events/${f.eventId}`)
    await expect(card(ruth, 'Priya')).toBeVisible()
    await subscribed(ruth)
    await apiAs(sam, 'POST', `/api/occurrences/${f.occurrenceId}/ideas`, { recipientId: f.people.walt.id, title: 'Garden gloves' })
    await expect(card(ruth, 'Walt').getByRole('link', { name: 'Garden gloves' })).toBeVisible()
    await apiAs(sam, 'PUT', `/api/ideas/${f.ideas.scarfForPriya.id}/decision`, { decision: 'no' })
    await expect.poll(() => titlesIn(card(ruth, 'Priya'))).toEqual(['Waterproof boots', 'Wool scarf'])
  })

  test("Sam's home shows an event renamed by Alex without a reload", async ({ browser }) => {
    const f = await seed('christmas')
    await quiet(f.people.sam, f.people.alex)
    const { page: home } = await openAs(browser, f.people.sam, '/')
    const { page: alex } = await openAs(browser, f.people.alex, `/events/${f.eventId}`)
    await expect(home.getByText('Christmas').first()).toBeVisible()
    await subscribed(home)
    await apiAs(alex, 'PATCH', `/api/events/${f.eventId}`, { title: 'Christmas at Alex and Priya' })
    await expect(home.getByText('Christmas at Alex and Priya').first()).toBeVisible()
  })
})

test.describe('what the person is not allowed to see never reaches their browser', () => {
  async function prepare(browser: Browser, path: (f: Awaited<ReturnType<typeof seed<'christmas'>>>) => string) {
    const f = await seed('christmas')
    await quiet(f.people.priya, f.people.sam, f.people.ruth)
    const priya = await newContext(browser)
    const page = await priya.newPage()
    watch(page)
    const frames = recordBroadcasts(page)
    const requests = recordApiRequests(page)
    // An idea page's comment box mounts only after its event loads, then fetches who can be tagged.
    // That can come well after the page looks settled, so it is waited for by name.
    const target = path(f)
    const tagging = target.startsWith('/ideas/') ? page.waitForResponse((r) => r.url().endsWith('/taggable')) : null
    await signInAs(page, f.people.priya, target)
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    await subscribed(page)
    await tagging
    // Let the rest of the first load and any catch-up finish.
    await page.waitForLoadState('networkidle')
    requests.since()
    const sam = await openAs(browser, f.people.sam, `/events/${f.eventId}`)
    return { f, page, frames, requests, sam: sam.page }
  }

  test("a decision and a comment on Priya's ideas send her page no frame and no request", async ({ browser }) => {
    const { f, page, frames, requests, sam } = await prepare(browser, (f) => `/events/${f.eventId}`)
    await expect(card(page, 'Ruth')).toBeVisible()
    const frameBase = frames.changed()

    await apiAs(sam, 'PUT', `/api/ideas/${f.ideas.scarfForPriya.id}/decision`, { decision: 'no' })
    await apiAs(sam, 'POST', `/api/ideas/${f.ideas.bootsForPriya.id}/comments`, { body: 'Hidden from Priya.' })
    await page.waitForTimeout(2500)
    expect(frames.changed()).toBe(frameBase)
    expect(requests.since()).toEqual([])

    // The same recording does catch visible activity, so the silence above means something.
    await apiAs(sam, 'POST', `/api/occurrences/${f.occurrenceId}/ideas`, { recipientId: f.people.ruth.id, title: 'Visible to Priya' })
    await expect(card(page, 'Ruth').getByRole('link', { name: 'Visible to Priya' })).toBeVisible()
    expect(frames.changed()).toBeGreaterThan(frameBase)
    expect(requests.since().some((r) => r.startsWith('GET /api/'))).toBe(true)
  })

  test("a comment on Priya's own idea sends her idea page no frame and no request; her own note does", async ({ browser }) => {
    const { f, page, frames, requests, sam } = await prepare(browser, (f) => `/ideas/${f.ideas.bootsForPriya.id}`)
    await expect(page.getByRole('region', { name: 'Your notes' })).toBeVisible()
    const frameBase = frames.changed()

    await apiAs(sam, 'POST', `/api/ideas/${f.ideas.bootsForPriya.id}/comments`, { body: 'Another hidden one.' })
    await apiAs(sam, 'PUT', `/api/ideas/${f.ideas.bootsForPriya.id}/decision`, { decision: 'considering' })
    await page.waitForTimeout(2500)
    expect(frames.changed()).toBe(frameBase)
    expect(requests.since()).toEqual([])

    await apiAs(page, 'POST', `/api/ideas/${f.ideas.bootsForPriya.id}/comments`, { body: 'My own note.' })
    await expect(page.getByRole('region', { name: 'Your notes' }).getByText('My own note.')).toBeVisible()
    expect(frames.changed()).toBeGreaterThan(frameBase)
  })
})

// A reload that left before a change and answers after it must not undo the change on screen.
test.describe('a reload already on its way when someone acts', () => {
  async function withStaleReload(page: Page, occurrenceId: string, saving: RegExp, act: () => Promise<void>) {
    let releaseStale = () => {}
    let releaseSave = () => {}
    const stale = new Promise<void>((resolve) => (releaseStale = resolve))
    const save = new Promise<void>((resolve) => (releaseSave = resolve))
    let held = false
    let answered = false
    const viewFetched = new Promise<void>((resolve) => {
      void page.route(`**/api/occurrences/${occurrenceId}/view`, async (route) => {
        if (held) return route.continue()
        held = true
        // Read before the change is made, handed over after: that is what makes it stale.
        const response = await route.fetch()
        resolve()
        await stale
        await route.fulfill({ response }).catch(() => {})
        answered = true
      })
    })
    await page.route(saving, async (route) => {
      await save
      await route.continue()
    })
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
    await viewFetched
    await act()
    releaseStale()
    await expect.poll(() => answered).toBe(true)
    // Long enough for the stale answer to reach the screen, with the save still unanswered.
    await page.waitForTimeout(300)
    // Lets the save go, and waits for its answer: a reload any sooner could abort it.
    return async () => {
      const saved = page.waitForResponse((response) => saving.test(response.url()))
      releaseSave()
      expect((await saved).ok()).toBe(true)
    }
  }

  test('"I changed my mind" stays changed', async ({ browser }) => {
    const f = await seed('christmas')
    await quiet(f.people.priya)
    const { page } = await openAs(browser, f.people.priya, `/events/${f.eventId}`)
    const row = rowIn(page.getByRole('region', { name: 'Your wish list' }), 'Waterproof boots')
    await expect(row).toBeVisible()
    const finish = await withStaleReload(page, f.occurrenceId, /\/api\/ideas\/[^/]+\/withdraw$/, async () => {
      await row.getByRole('button', { name: 'More actions for Waterproof boots' }).click()
      await page.locator('.idea-menu-list').getByRole('button', { name: 'I changed my mind' }).click()
    })
    await expect(row.getByText('You changed your mind')).toBeVisible()
    await finish()
    await page.reload()
    await expect(row.getByText('You changed your mind')).toBeVisible()
  })

  test('a row moved with the keyboard stays where it was put', async ({ browser }) => {
    const f = await seed('christmas')
    await quiet(f.people.priya)
    const { page } = await openAs(browser, f.people.priya, `/events/${f.eventId}`)
    await apiAs(page, 'POST', `/api/occurrences/${f.occurrenceId}/ideas`, { recipientId: f.people.priya.id, title: 'Hat' })
    const wish = page.getByRole('region', { name: 'Your wish list' })
    await expect(rowIn(wish, 'Hat')).toBeVisible()
    expect(await titlesIn(wish)).toEqual(['Waterproof boots', 'Hat'])
    const finish = await withStaleReload(page, f.occurrenceId, /\/api\/ideas\/[^/]+\/move$/, async () => {
      await wish.getByRole('button', { name: 'Reorder Hat' }).focus()
      const announced = page.locator('[id^="DndLiveRegion"]').first()
      await page.keyboard.press('Space')
      await expect(announced).toHaveText(/^Picked up Hat/)
      // dnd-kit starts listening for arrows a tick after the pick-up.
      await page.waitForTimeout(200)
      await page.keyboard.press('ArrowUp')
      await expect(announced).toHaveText(/^Hat is over Waterproof boots/)
      await page.keyboard.press('Space')
      await expect(announced).toHaveText(/^Hat was dropped/)
      await expect.poll(() => titlesIn(wish)).toEqual(['Hat', 'Waterproof boots'])
    })
    expect(await titlesIn(wish)).toEqual(['Hat', 'Waterproof boots'])
    await finish()
    await page.reload()
    await expect.poll(() => titlesIn(wish)).toEqual(['Hat', 'Waterproof boots'])
  })
})

test.describe('deleted and removed', () => {
  test("Sam deletes an idea while Ruth has a draft: Ruth sees it was deleted once, with her draft and a way back", async ({ browser }) => {
    const f = await seed('christmas')
    await quiet(f.people.ruth, f.people.sam)
    const { page: sam } = await openAs(browser, f.people.sam, `/events/${f.eventId}`)
    const made = await apiAs<{ id: string }>(sam, 'POST', `/api/occurrences/${f.occurrenceId}/ideas`, { recipientId: f.people.walt.id, title: 'Doomed idea' })
    const { page: ruth } = await openAs(browser, f.people.ruth, `/ideas/${made.id}`)
    await expect(ruth.getByRole('heading', { level: 1, name: 'Doomed idea' })).toBeVisible()
    await subscribed(ruth)
    await box(ruth, 'Add a comment').fill('Something I wanted to keep')
    await apiAs(sam, 'DELETE', `/api/ideas/${made.id}`)

    await expect(ruth.getByText('This idea was deleted')).toBeVisible()
    await expect(ruth.getByText('This idea was deleted')).toHaveCount(1)
    await expect(box(ruth, 'Add a comment')).toHaveValue('Something I wanted to keep')
    await expect(ruth.getByRole('link', { name: 'Back to Christmas' })).toBeVisible()
    await ruth.waitForTimeout(800)
    await expect(ruth.getByText('This idea was deleted')).toHaveCount(1)
  })

  test('with no draft, a deleted idea is the not found page', async ({ browser }) => {
    const f = await seed('christmas')
    await quiet(f.people.ruth, f.people.sam)
    const { page: sam } = await openAs(browser, f.people.sam, `/events/${f.eventId}`)
    const made = await apiAs<{ id: string }>(sam, 'POST', `/api/occurrences/${f.occurrenceId}/ideas`, { recipientId: f.people.walt.id, title: 'Doomed idea' })
    const { page: ruth } = await openAs(browser, f.people.ruth, `/ideas/${made.id}`)
    await expect(ruth.getByRole('heading', { level: 1, name: 'Doomed idea' })).toBeVisible()
    await subscribed(ruth)
    await apiAs(sam, 'DELETE', `/api/ideas/${made.id}`)
    await expect(ruth.getByRole('heading', { name: "We can't find that page" })).toBeVisible()
    await expect(ruth.getByText('Doomed idea')).toHaveCount(0)
  })

  test('a person removed from the event sees not found on refocus, and the cached event is gone', async ({ browser }) => {
    const f = await seed('christmas')
    await quiet(f.people.ruth, f.people.alex)
    const { page: alex } = await openAs(browser, f.people.alex, `/events/${f.eventId}`)
    const context = await newContext(browser)
    const ruth = await context.newPage()
    watch(ruth)
    await signInAs(ruth, f.people.ruth, `/events/${f.eventId}`)
    await expect(card(ruth, 'Priya')).toBeVisible()
    await expect(ruth.getByText('Wool scarf')).toBeVisible()
    await subscribed(ruth)

    await apiAs(alex, 'DELETE', `/api/events/${f.eventId}/members/${f.people.ruth.id}`)
    // She is no longer a participant, so the server owes her no signal. Coming back to the tab asks.
    await ruth.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
    await expect(ruth.getByRole('heading', { name: "We can't find that page" })).toBeVisible()
    await neverShows(ruth, 'Wool scarf', 800)
    const cached = await cacheDump(ruth)
    expect(cached).not.toContain('Wool scarf')
    expect(cached).not.toContain('Waterproof boots')
  })

  test('Alex deletes the event while Ruth is on an idea page: Ruth is not left on stale content', async ({ browser }) => {
    const f = await seed('christmas')
    await quiet(f.people.ruth, f.people.alex)
    const { page: alex } = await openAs(browser, f.people.alex, `/events/${f.eventId}`)
    const { page: ruth } = await openAs(browser, f.people.ruth, `/ideas/${f.ideas.scarfForPriya.id}`)
    await expect(comment(ruth, 'She mentioned liking green more.')).toBeVisible()
    await subscribed(ruth)
    await apiAs(alex, 'DELETE', `/api/events/${f.eventId}`)
    await expect(ruth.getByRole('heading', { name: "We can't find that page" })).toBeVisible()
    await expect(ruth.getByText("We couldn't check this event")).toHaveCount(0)
    await expect(ruth.getByText('Wool scarf')).toHaveCount(0)
  })

  test('Alex deletes the event while Ruth has a draft on an idea page: the draft stays, with the deleted notice', async ({ browser }) => {
    const f = await seed('christmas')
    await quiet(f.people.ruth, f.people.alex)
    const { page: alex } = await openAs(browser, f.people.alex, `/events/${f.eventId}`)
    const { page: ruth } = await openAs(browser, f.people.ruth, `/ideas/${f.ideas.scarfForPriya.id}`)
    await expect(comment(ruth, 'She mentioned liking green more.')).toBeVisible()
    await subscribed(ruth)
    await box(ruth, 'Add a comment').fill('Do not lose this')
    await apiAs(alex, 'DELETE', `/api/events/${f.eventId}`)
    await expect(ruth.getByText('This idea was deleted')).toHaveCount(1)
    await expect(box(ruth, 'Add a comment')).toHaveValue('Do not lose this')
    await expect(ruth.getByText("We couldn't check this event")).toHaveCount(0)
  })

  test("a person removed from the event, whose idea answer is slow, is not left on the idea (the event's 404 arrives first)", async ({ browser }) => {
    const f = await seed('christmas')
    await quiet(f.people.ruth, f.people.alex)
    const { page: alex } = await openAs(browser, f.people.alex, `/events/${f.eventId}`)
    const { page: ruth } = await openAs(browser, f.people.ruth, `/ideas/${f.ideas.scarfForPriya.id}`)
    await expect(comment(ruth, 'She mentioned liking green more.')).toBeVisible()
    await expect(ruth.getByRole('heading', { level: 1, name: 'Wool scarf' })).toBeVisible()
    await ruth.route(/\/api\/ideas\/[0-9a-f-]{36}$/, async (route) => {
      await new Promise((r) => setTimeout(r, 800))
      await route.continue().catch(() => undefined)
    })
    await apiAs(alex, 'DELETE', `/api/events/${f.eventId}/members/${f.people.ruth.id}`)
    await ruth.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
    await expect(ruth.getByRole('heading', { name: "We can't find that page" })).toBeVisible()
    await neverShowsAny(ruth, ['Wool scarf', "We couldn't check this event"], 1500)
    const cached = await cacheDump(ruth)
    expect(cached).not.toContain('Wool scarf')
    expect(cached).not.toContain('She mentioned liking green more.')
  })

  test('a not found answer for one occasion view leaves the event detail cached, and asks for it again', async ({ browser }) => {
    const f = await seed('christmas')
    await quiet(f.people.ruth)
    const { page: ruth } = await openAs(browser, f.people.ruth, `/events/${f.eventId}`)
    await expect(card(ruth, 'Priya')).toBeVisible()
    await expect.poll(() => eventDetailData(ruth, f.eventId)).not.toBeNull()
    await ruth.route('**/api/occurrences/*/view', (route) => route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"Not found"}' }), { times: 1 })
    await ruth.evaluate(async ({ path, eventId }) => {
      const { queryClient } = await import(/* @vite-ignore */ path)
      void queryClient.invalidateQueries({ queryKey: ['event', eventId, 'view'] })
    }, { path: QUERY_CLIENT, eventId: f.eventId })
    // The detail is still there (or back) rather than left as a success with nothing in it.
    await ruth.waitForTimeout(1000)
    expect(await eventDetailData(ruth, f.eventId)).not.toBeNull()
  })
})

test.describe('missed signals', () => {
  // Blocks the Realtime socket for a context until `allow` is called.
  async function cutSocket(context: BrowserContext) {
    let blocked = true
    await context.routeWebSocket(/\/realtime\//, (ws) => {
      if (blocked) return void ws.close()
      ws.connectToServer()
    })
    return {
      allow: () => {
        blocked = false
      },
    }
  }

  test('refocusing the tab picks up what a dropped connection missed', async ({ browser }) => {
    const f = await seed('christmas')
    await quiet(f.people.ruth, f.people.sam)
    const { page: sam } = await openAs(browser, f.people.sam, `/ideas/${f.ideas.scarfForPriya.id}`)
    const context = await newContext(browser)
    await cutSocket(context)
    const ruth = await context.newPage()
    watch(ruth)
    await signInAs(ruth, f.people.ruth, `/ideas/${f.ideas.scarfForPriya.id}`)
    await expect(comment(ruth, 'She mentioned liking green more.')).toBeVisible()

    await apiAs(sam, 'POST', `/api/ideas/${f.ideas.scarfForPriya.id}/comments`, { body: 'Posted while Ruth was cut off.' })
    await ruth.waitForTimeout(1000)
    await expect(comment(ruth, 'Posted while Ruth was cut off.')).toHaveCount(0)
    // Well inside the 30 seconds a page counts as fresh: coming back to the tab asks anyway.
    await ruth.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
    await expect(comment(ruth, 'Posted while Ruth was cut off.')).toBeVisible()
  })

  test('when the connection comes back, the page catches up', async ({ browser }) => {
    const f = await seed('christmas')
    await quiet(f.people.ruth, f.people.sam)
    const { page: sam } = await openAs(browser, f.people.sam, `/ideas/${f.ideas.scarfForPriya.id}`)
    const context = await newContext(browser)
    const cut = await cutSocket(context)
    const ruth = await context.newPage()
    watch(ruth)
    await signInAs(ruth, f.people.ruth, `/ideas/${f.ideas.scarfForPriya.id}`)
    await expect(comment(ruth, 'She mentioned liking green more.')).toBeVisible()
    await apiAs(sam, 'POST', `/api/ideas/${f.ideas.scarfForPriya.id}/comments`, { body: 'Posted during the outage.' })
    await ruth.waitForTimeout(1000)
    await expect(comment(ruth, 'Posted during the outage.')).toHaveCount(0)

    cut.allow()
    await expect(comment(ruth, 'Posted during the outage.')).toBeVisible({ timeout: 20_000 })
    await subscribed(ruth)
    // And live again afterwards.
    await apiAs(sam, 'POST', `/api/ideas/${f.ideas.scarfForPriya.id}/comments`, { body: 'After it came back.' })
    await expect(comment(ruth, 'After it came back.')).toBeVisible()
  })
})

test.describe('dragging', () => {
  test('an update that arrives mid-drag waits until the drop', async ({ browser }) => {
    const f = await seed('christmas')
    await quiet(f.people.ruth, f.people.sam)
    const { page: ruth } = await openAs(browser, f.people.ruth, `/events/${f.eventId}`)
    const requests = recordApiRequests(ruth)
    const { page: sam } = await openAs(browser, f.people.sam, `/events/${f.eventId}`)
    const priya = card(ruth, 'Priya')
    await expect.poll(() => titlesIn(priya)).toEqual(['Wool scarf', 'Waterproof boots'])
    await subscribed(ruth)

    await priya.getByRole('button', { name: 'Reorder Waterproof boots' }).scrollIntoViewIfNeeded()
    const handle = await priya.getByRole('button', { name: 'Reorder Waterproof boots' }).boundingBox()
    const x = handle!.x + handle!.width / 2
    await ruth.mouse.move(x, handle!.y + handle!.height / 2)
    await ruth.mouse.down()
    const target = await rowIn(priya, 'Wool scarf').boundingBox()
    await ruth.mouse.move(x, handle!.y - 10, { steps: 5 })
    await ruth.mouse.move(x, target!.y + 4, { steps: 10 })

    await expect(ruth.locator('.sortable-row-lifted')).toHaveCount(1)
    await apiAs(sam, 'POST', `/api/occurrences/${f.occurrenceId}/ideas`, { recipientId: f.people.priya.id, title: 'Late arrival' })
    requests.since()
    await ruth.waitForTimeout(2000)
    await expect(ruth.getByText('Late arrival')).toHaveCount(0)
    // Held back as a signal, not just hidden: nothing was asked for yet.
    expect(requests.since().filter((r) => r.includes('/view'))).toEqual([])

    await ruth.mouse.up()
    await expect(ruth.getByRole('link', { name: 'Late arrival' })).toBeVisible()
  })
})

test.describe('shared device', () => {
  test("opening Ruth's link where Priya is signed in clears the cache, says so, and drops Priya's late answer", async ({ browser }) => {
    const f = await seed('christmas')
    await quiet(f.people.priya, f.people.ruth)
    const context = await newContext(browser)
    const first = await context.newPage()
    watch(first)
    const frames: string[] = []
    first.on('websocket', (ws) => {
      if (!ws.url().includes('/realtime/')) return
      ws.on('framesent', (fr) => frames.push(String(fr.payload)))
    })
    await signInAs(first, f.people.priya, '/')
    await subscribed(first)
    const priyaFrames = frames.filter((t) => t.includes('user:')).join('\n')
    const priyaAuthId = /user:([0-9a-f-]{36})/.exec(priyaFrames)![1]
    // Cached pages: her event, with Ruth's puzzle in it (hidden from Ruth), and an idea page.
    await first.goto(`/ideas/${f.ideas.puzzleForRuth.id}`)
    await expect(first.getByRole('heading', { level: 1, name: 'Jigsaw puzzle' })).toBeVisible()
    await first.getByRole('link', { name: 'Back to Christmas' }).click()
    await expect(card(first, 'Ruth').getByRole('link', { name: 'Jigsaw puzzle' })).toBeVisible()
    expect(await cacheDump(first)).toContain('Jigsaw puzzle')

    // A slow answer to Priya's next request for the event's ideas.
    const priyaToken = await first.evaluate(() => {
      const key = Object.keys(localStorage).find((k) => k.startsWith('sb-') && k.endsWith('-auth-token'))!
      return JSON.parse(localStorage.getItem(key!)!).access_token as string
    })
    let held: (() => void) | undefined
    let arrive!: () => void
    const arrived = new Promise<void>((resolve) => (arrive = resolve))
    await first.route('**/api/occurrences/*/view', async (route) => {
      if ((await authOf(route.request())) !== `Bearer ${priyaToken}`) return route.continue()
      arrive()
      await new Promise<void>((release) => (held = release))
      await route.continue()
    })
    const delivered = first.waitForResponse(async (r) => r.url().endsWith('/view') && (await authOf(r.request())) === `Bearer ${priyaToken}`)
    await first.evaluate(async (path) => {
      const { queryClient } = await import(/* @vite-ignore */ path)
      void queryClient.invalidateQueries({ queryKey: ['event'] })
    }, QUERY_CLIENT)
    await arrived

    // Ruth's emailed link, opened in the same browser.
    const second = await context.newPage()
    await second.goto(await emailLinkFor(f.people.ruth, `/events/${f.eventId}`))
    await expect(second.getByRole('status').filter({ hasText: "You're now signed in as Ruth" })).toBeVisible()
    await expect(card(second, 'Priya')).toBeVisible()
    await neverShows(second, 'Jigsaw puzzle')

    // The other tab follows the sign-in, with nothing of Priya's left in its cache.
    await expect(first.getByLabel('Signed in as Ruth')).toBeVisible()
    held!()
    // Priya's slow answer did arrive; it must not show.
    await delivered
    await first.waitForTimeout(500)
    await neverShows(first, 'Jigsaw puzzle')
    expect(await cacheDump(first)).not.toContain('Jigsaw puzzle')
    // Priya's channel was left, and a channel for someone else joined.
    await expect.poll(() => frames.some((t) => t.includes('phx_leave') && t.includes(`user:${priyaAuthId}`))).toBe(true)
    const topics = frames.filter((t) => t.includes('phx_join')).map((t) => /user:[0-9a-f-]{36}/.exec(t)?.[0])
    expect(topics.some((t) => t && t !== `user:${priyaAuthId}`)).toBe(true)
  })

  test("and the reverse: Priya's link where Ruth is signed in shows nothing of Ruth's, in flight or on screen", async ({ browser }) => {
    const f = await seed('christmas')
    await quiet(f.people.priya, f.people.ruth)
    const context = await newContext(browser)
    const first = await context.newPage()
    watch(first)
    const frames: string[] = []
    first.on('websocket', (ws) => {
      if (!ws.url().includes('/realtime/')) return
      ws.on('framesent', (fr) => frames.push(String(fr.payload)))
    })
    // Ruth is on the event page, and then on an idea page hidden from Priya with a draft.
    await signInAs(first, f.people.ruth, `/events/${f.eventId}`)
    await expect(first.getByText('Wool scarf')).toBeVisible()
    await subscribed(first)
    const ruthAuthId = /user:([0-9a-f-]{36})/.exec(frames.filter((t) => t.includes('user:')).join('\n'))![1]
    expect(await cacheDump(first)).toContain('Wool scarf')
    await first.goto(`/ideas/${f.ideas.scarfForPriya.id}`)
    await expect(first.getByRole('heading', { level: 1, name: 'Wool scarf' })).toBeVisible()
    await box(first, 'Add a comment').fill('Ruth private draft')

    // A slow answer to Ruth's next request for the idea.
    const ruthToken = await first.evaluate(() => {
      const key = Object.keys(localStorage).find((k) => k.startsWith('sb-') && k.endsWith('-auth-token'))!
      return JSON.parse(localStorage.getItem(key)!).access_token as string
    })
    let held: (() => void) | undefined
    let arrive!: () => void
    const arrived = new Promise<void>((resolve) => (arrive = resolve))
    await first.route(/\/api\/ideas\/[0-9a-f-]{36}$/, async (route) => {
      if ((await authOf(route.request())) !== `Bearer ${ruthToken}`) return route.continue()
      arrive()
      await new Promise<void>((release) => (held = release))
      await route.continue()
    })
    const delivered = first.waitForResponse(async (r) => /\/api\/ideas\/[0-9a-f-]{36}$/.test(r.url()) && (await authOf(r.request())) === `Bearer ${ruthToken}`)
    await first.evaluate(async (path) => {
      const { queryClient } = await import(/* @vite-ignore */ path)
      void queryClient.invalidateQueries({ queryKey: ['idea'] })
    }, QUERY_CLIENT)
    await arrived

    const second = await context.newPage()
    await second.goto(await emailLinkFor(f.people.priya, `/events/${f.eventId}`))
    await expect(second.getByRole('status').filter({ hasText: "You're now signed in as Priya" })).toBeVisible()
    await expect(card(second, 'Ruth')).toBeVisible()
    await neverShows(second, 'Wool scarf')

    // The first tab follows. Priya may not see the scarf idea: no title, no draft, no deleted notice, ever.
    await expect(first.getByLabel('Signed in as Priya')).toBeVisible()
    held!()
    await delivered
    await first.waitForTimeout(500)
    await neverShowsAny(first, ['Wool scarf', 'This idea was deleted', 'Ruth private draft'])
    await expect(first.getByRole('heading', { name: "We can't find that page" })).toBeVisible()
    const cached = await cacheDump(first)
    for (const t of ['Wool scarf', 'Ruth private draft']) expect(cached).not.toContain(t)
    expect(await cacheDump(second)).not.toContain('Wool scarf')
    // Ruth's channel was left, and one for someone else joined.
    await expect.poll(() => frames.some((t) => t.includes('phx_leave') && t.includes(`user:${ruthAuthId}`))).toBe(true)
    const topics = frames.filter((t) => t.includes('phx_join')).map((t) => /user:[0-9a-f-]{36}/.exec(t)?.[0])
    expect(topics.some((t) => t && t !== `user:${ruthAuthId}`)).toBe(true)
  })

  test("a late 401 for the person who was signed in does not sign out the person who is now", async ({ browser }) => {
    const f = await seed('christmas')
    await quiet(f.people.priya, f.people.ruth)
    const context = await newContext(browser)
    const first = await context.newPage()
    await signInAs(first, f.people.priya, `/events/${f.eventId}`)
    await expect(card(first, 'Ruth')).toBeVisible()
    const priyaToken = await first.evaluate(() => {
      const key = Object.keys(localStorage).find((k) => k.startsWith('sb-') && k.endsWith('-auth-token'))!
      return JSON.parse(localStorage.getItem(key)!).access_token as string
    })
    let held: (() => void) | undefined
    let arrive!: () => void
    const arrived = new Promise<void>((resolve) => (arrive = resolve))
    await first.route('**/api/occurrences/*/view', async (route) => {
      if ((await authOf(route.request())) !== `Bearer ${priyaToken}`) return route.continue()
      arrive()
      await new Promise<void>((release) => (held = release))
      await route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"Sign in again"}' })
    })
    await first.evaluate(async (path) => {
      const { queryClient } = await import(/* @vite-ignore */ path)
      void queryClient.invalidateQueries({ queryKey: ['event'] })
    }, QUERY_CLIENT)
    await arrived

    const second = await context.newPage()
    await second.goto(await emailLinkFor(f.people.ruth, `/events/${f.eventId}`))
    await expect(second.getByRole('status').filter({ hasText: "You're now signed in as Ruth" })).toBeVisible()
    await expect(first.getByLabel('Signed in as Ruth')).toBeVisible()
    held!()
    await first.waitForTimeout(1000)
    await expect(first.getByLabel('Signed in as Ruth')).toBeVisible()
    expect(new URL(first.url()).pathname).not.toBe('/sign-in')
    await expect(card(second, 'Priya')).toBeVisible()
  })
})
