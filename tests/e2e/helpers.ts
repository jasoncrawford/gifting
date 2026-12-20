import AxeBuilder from '@axe-core/playwright'
import { expect, type Page, type Request } from '@playwright/test'
import { linkFor } from '../../server/auth/links.js'
import { hashPassword } from '../../server/auth/password.js'
import { sql } from '../../server/db.js'
import { readTestMail, type SentMail } from '../../server/email/mailer.js'
import { e2eServers } from '../../scripts/test-isolation.js'
import { birthdayFixture, christmasFixture, mothersDayFixture, type FixturePerson } from '../server/helpers/fixtures.js'

// These run in the test process, which loads .env.test (npm run test:e2e), so
// they reach the same database and mail directory as the servers Playwright starts.

// The address of the web server Playwright starts (see playwright.config.ts).
export const WEB = e2eServers().web

const fixtures = { christmas: christmasFixture, birthday: birthdayFixture, mothersDay: mothersDayFixture }

export function seed<N extends keyof typeof fixtures>(name: N): ReturnType<(typeof fixtures)[N]> {
  return fixtures[name]() as ReturnType<(typeof fixtures)[N]>
}

export async function lastEmailTo(address: string): Promise<SentMail | undefined> {
  const mail = await readTestMail()
  return mail.filter((m) => m.to.toLowerCase() === address.toLowerCase()).at(-1)
}

// Mail goes out after the server has answered, so wait for the nth message to an address.
export async function waitForEmailTo(address: string, count = 1): Promise<SentMail> {
  const deadline = Date.now() + 10_000
  for (;;) {
    const sent = (await readTestMail()).filter((m) => m.to.toLowerCase() === address.toLowerCase())
    if (sent.length >= count) return sent[count - 1]
    if (Date.now() > deadline) throw new Error(`No mail (${count}) arrived for ${address}`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

export function linkIn(mail: SentMail): string {
  const url = /https?:\/\/\S+\/l\/[^\s"<>]+/.exec(mail.text)?.[0]
  if (!url) throw new Error('No sign-in link in the mail')
  return url
}

// The one-time code a sign-in or sign-up mail carries, for an app its link can't open.
export function codeIn(mail: SentMail): string {
  const code = /Code: (\d{6})/.exec(mail.text)?.[1]
  if (!code) throw new Error('No code in the mail')
  return code
}

// A link as an email would carry it, as a path the browser can open. The person is taken to have been
// here before, past the welcome page a first sign-in shows, unless firstSignIn is set.
export async function emailLinkFor(person: FixturePerson, next: string, { firstSignIn = false } = {}): Promise<string> {
  if (!firstSignIn) await pastWelcome(person)
  const url = new URL(await linkFor(person, next, new Date()))
  return url.pathname + url.search
}

// As if the person had signed in before and been through the welcome page.
export async function pastWelcome(person: FixturePerson): Promise<void> {
  await sql`update people set photo_prompted_at = coalesce(photo_prompted_at, now()) where id = ${person.id}`
}

// Signs in through the real email-link page.
export async function signInAs(page: Page, person: FixturePerson, next = '/'): Promise<void> {
  await page.goto(await emailLinkFor(person, next))
  await page.waitForURL((u) => !u.pathname.startsWith('/l/'))
  await expect(page.getByRole('banner')).toBeVisible()
}

export async function setPassword(person: FixturePerson, password: string): Promise<void> {
  await sql`update people set password_hash = ${await hashPassword(password)} where id = ${person.id}`
}

export async function expireLinksOf(person: FixturePerson): Promise<void> {
  await sql`update login_tokens set expires_at = now() - interval '1 day' where person_id = ${person.id}`
}

export async function expectNoHorizontalScroll(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflow).toBeLessThanOrEqual(0)
}

// Every browser request reaches the API from the same address, so the sign-in
// limits would otherwise carry over between runs.
export async function resetRateLimits(): Promise<void> {
  await sql`delete from rate_limits`
}

// Fails on any serious or critical accessibility problem on the page as it is now, color
// contrast included. Call it once the page has settled, and again after opening menus or errors.
export async function expectAccessible(page: Page): Promise<void> {
  const { violations } = await new AxeBuilder({ page }).analyze()
  const serious = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')
  expect(
    serious.map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`),
  ).toEqual([])
}

// Answers every "leave this page?" question: the browser's before a reload or a new address, and the
// app's own before it moves to another of its pages. `asked` lists each by kind ('beforeunload' for the
// browser's, 'confirm' for the app's); `answer` says whether to stay (the default) or leave.
export type LeaveQuestions = { asked: string[]; answer: 'stay' | 'leave' }
export function answerLeaving(page: Page): LeaveQuestions {
  const questions: LeaveQuestions = { asked: [], answer: 'stay' }
  page.on('dialog', (d) => {
    if (d.type() !== 'beforeunload' && d.type() !== 'confirm') return
    questions.asked.push(d.type())
    void (questions.answer === 'stay' ? d.dismiss() : d.accept())
  })
  return questions
}

// Reloads, expecting the browser to ask first. Answered "stay", the page is left as it was.
export async function expectReloadAsks(page: Page, questions: LeaveQuestions): Promise<void> {
  const before = questions.asked.length
  await page.evaluate(() => location.reload())
  await expect.poll(() => questions.asked.slice(before)).toEqual(['beforeunload'])
}

// Reloads, expecting nothing to be asked.
export async function expectReloadDoesntAsk(page: Page, questions: LeaveQuestions): Promise<void> {
  const before = questions.asked.length
  await page.reload()
  expect(questions.asked.slice(before)).toEqual([])
}

// Holds back the answers to requests matching `url` (and `method`, if given) until `release` is called,
// as a slow server would. The requests themselves go through. `answered` settles once the page has
// the whole answer: what the page shows may already look done before then (an optimistic update).
export async function holdBack(
  page: Page,
  url: string,
  method?: string,
): Promise<{ arrived: Promise<void>; release: () => void; answered: Promise<void> }> {
  let release!: () => void
  const released = new Promise<void>((resolve) => (release = resolve))
  let arrive!: () => void
  const arrived = new Promise<void>((resolve) => (arrive = resolve))
  let answer!: () => void
  const answered = new Promise<void>((resolve) => (answer = resolve))
  await page.route(url, async (route) => {
    if (method && route.request().method() !== method) return route.fallback()
    const held = route.request()
    const finished = (request: Request) => {
      if (request !== held) return
      page.off('requestfinished', finished)
      answer()
    }
    page.on('requestfinished', finished)
    arrive()
    const response = await route.fetch()
    await released
    await route.fulfill({ response }).catch(() => {})
  })
  return { arrived, release, answered }
}
