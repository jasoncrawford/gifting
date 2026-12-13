# About Threads Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give every recipient an "About {name}" thread per occurrence, shown as a gift tag on their band, where the recipient's own comments reach the group and the group's comments stay hidden from the recipient.

**Architecture:** An About thread is an `ideas` row with `kind = 'about'` and `suggested_by = recipient_id`, so it is an "own idea" and today's comment visibility, tagging, subscriptions, reply-by-email and outbox rechecks apply unchanged. Everything that treats a row as a gift (lists, decisions, moves, renames, withdrawals, deletes, merges) excludes `kind = 'about'`. The UI adds a gift tag on `PersonBand` and an About mode of the existing `Idea` page.

**Tech Stack:** Postgres (Supabase), Hono, `postgres` lib, React 19, TanStack Query, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-12-ai-helper-design.md` §1 (mockups: `docs/superpowers/specs/assets/2026-12-12-about-thread-mockups.html` option D, and the About pages in `2026-12-12-about-page-mockups.html`). Shared names: `docs/superpowers/plans/2026-12-13-ai-helper-overview.md`.

## Deviations from the overview

- **API.** Occurrence routes in this app live under `/api/occurrences/:id/...`, not `/api/events/:id/o/:occurrenceId/...`. And `Composer` is built around an idea id (tagging, uploads, posting), so posting the first comment through a separate endpoint would mean a second composer path. Instead: **`POST /api/occurrences/:id/about/:recipientId`** ensures the row (idempotent) and returns `{ ideaId }`; the client then opens `/ideas/:ideaId`, and every later read and write uses the existing idea and comment routes. There is no new GET route (the event view carries the summaries), so the secrecy sweep's GET list is unchanged.
- **Client route.** No `/about/:ideaId` route: email links already point at `/ideas/:id`, so the `Idea` page renders About mode from `idea.kind`. A thread that doesn't exist yet is opened by `/events/:eventId/o/:occurrenceId/about/:recipientId`, which ensures it and redirects.
- **Title and subject.** The row stores `title` and `email_subject` as `About {label}` (the event's label for the recipient at creation), so the comment emails and digest read "About Sarah" with no template changes. The UI never shows the stored title; it shows "About {label}" / "About you" from the current label.
- **Carry-over.** The server has no idea carry-over today (no rollover copying of ideas), so there is nothing to exclude there; the plan adds a guard test instead.

## Global Constraints

- Migration first: `0016_about_threads.sql` merges in its own PR before the rest of this plan. Supabase's GitHub integration applies migrations when they merge to main, alongside Vercel's deploy, so a migration the code needs merges in its own PR first (then check the integration's run).
- Show people through `useNames()` / `Person.labelsOn`, never `.name` (display-names convention).
- UI density: two-line rows max, no redundant controls, check mobile (375px) first.
- Every policy decision goes through pure functions in `server/policy/visibility.ts`.
- Every write goes through `mutate()`.
- No new dependencies.
- Edit in the worktree only, never the main checkout.
- Test commands: `npm run test:unit`, `npm run test:integration`, `npm run test:e2e`, `npm run typecheck`. E2E uses fixed ports 3100/3101 and a shared test DB: one suite at a time.

## Review Focus

1. **Merging two people who both have About threads in the same occurrence** (`Person.mergeInto`). Expected: one thread survives with both people's comments; no unique-index error. Test in Task 3.
2. **A recipient taken off the gift list (or removed)**. Expected: their About thread disappears for everyone, like their ideas (`recipientActive` false), and comment mail about it is withheld. Test in Task 1 (policy) and Task 4 (event view).
3. **A past occurrence**. Expected: an existing thread shows read-only; opening an empty one is refused (`Occurrence.requireOpen`), and no tag is shown where there is no thread. Tests in Tasks 4 and 6.
4. **Two people opening the same empty thread at once**. Expected: one row. Test in Task 3.
5. **Reply-by-email on an About thread**. Expected: the subject reads "About Priya"; the recipient's reply to their own About thread becomes one of their notes (visible to all), and a group member's reply stays hidden from her. Test in Task 5.

---

### Task 1: Migration, `kind` on ideas, and the policy

**Files:**
- Create: `supabase/migrations/0016_about_threads.sql`
- Modify: `server/policy/visibility.ts`, `server/models/idea.ts` (Row, constructor, `fromRow`), `server/models/member.ts:164-178` (`factsFrom`, `ideaFacts`), `server/email/outbox.ts:52-70` (select `i.kind`), every other literal `IdeaFacts` the typechecker flags
- Test: `tests/unit/visibility.test.ts`, `tests/server/schema.test.ts`

**Interfaces:**
- Produces: `IdeaFacts = { recipientId: string; suggestedBy: string; recipientActive: boolean; kind: 'gift' | 'about' }`; `Idea.kind: 'gift' | 'about'` (new last constructor parameter); `canMove(viewerId: string, idea: IdeaFacts): boolean`; `Member.factsFrom(recipient, idea: { recipientId: string; suggestedBy: string; kind: 'gift' | 'about' })`.

- [ ] **Step 1: Write the migration**

```sql
alter table ideas add column kind text not null default 'gift' check (kind in ('gift', 'about'));
-- One About thread per recipient per occurrence, and it is always the recipient's own.
create unique index ideas_one_about_per_recipient on ideas (occurrence_id, recipient_id) where kind = 'about';
alter table ideas add constraint ideas_about_is_own check (kind = 'gift' or suggested_by = recipient_id);
```

- [ ] **Step 2: Write the failing policy tests** in `tests/unit/visibility.test.ts`

```ts
const about: IdeaFacts = { recipientId: R, suggestedBy: R, recipientActive: true, kind: 'about' }
// existing fixtures gain kind: 'gift'

describe('About threads', () => {
  it('read like an own idea', () => {
    expect(ideaAccess(O, about)).toBe('group')
    expect(ideaAccess(R, about)).toBe('own')
    expect(canSeeComment(R, about, R)).toBe(true)
    expect(canSeeComment(R, about, O)).toBe(false)
    expect(canComment(R, about)).toBe(true)
    expect(canSubscribe(R, about)).toBe(false)
    expect(canTag(R, { id: O, participates: true }, about)).toBe(true)
    expect(signalsRecipient('comment_added', about, R)).toBe('all')
    expect(signalsRecipient('comment_added', about, O)).toBe('not_recipient')
  })
  it('can never be decided, renamed, withdrawn, deleted or moved', () => {
    for (const viewer of [R, O]) {
      expect(canDecide(viewer, about)).toBe(false)
      expect(canRename(viewer, about)).toBe(false)
      expect(canWithdraw(viewer, about)).toBe(false)
      expect(canDelete(viewer, about, viewer)).toBe(false)
      expect(canMove(viewer, about)).toBe(false)
    }
  })
  it('is hidden from everyone when the recipient is inactive', () => {
    const inactive = { ...about, recipientActive: false }
    expect(ideaAccess(O, inactive)).toBe('none')
    expect(ideaAccess(R, inactive)).toBe('none')
  })
  it('canMove keeps today’s rules for gifts', () => {
    expect(canMove(O, others)).toBe(true)
    expect(canMove(R, ownIdea)).toBe(true)
    expect(canMove(R, others)).toBe(false)
  })
})
```

And in `tests/server/schema.test.ts`: inserting a second `kind = 'about'` row for the same occurrence and recipient fails with `23505`; inserting an About row with `suggested_by <> recipient_id` fails with `23514`.

- [ ] **Step 3: Run them to see them fail**

Run: `npm run test:unit -- visibility` and `npm run test:integration -- schema`
Expected: FAIL (`canMove` not exported; `kind` missing; migration not applied).

- [ ] **Step 4: Implement**

`canDecide`, `canRename`, `canWithdraw`, `canDelete` return false when `idea.kind === 'about'`. `canMove(viewerId, idea)`: false for About; otherwise `ideaAccess === 'own'`, or `ideaAccess === 'group' && canReorderGroup(viewerId, idea.recipientId)`. Thread `kind` through `Idea` and `Member.factsFrom`; fix every caller the typechecker flags (the outbox recheck selects `i.kind`).

- [ ] **Step 5: Use `canMove` in `POST /ideas/:id/move`** (`server/routes/ideas.ts:101`): inside the transaction, `if (!canMove(viewer.id, found.facts)) throw hiddenError()` before choosing the list.

- [ ] **Step 6: Run tests and typecheck**

Run: `npm run test:unit && npm run test:integration -- schema ideas && npm run typecheck`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add supabase/migrations/0016_about_threads.sql server tests
git commit -m "Add About thread kind to ideas and refuse gift actions on it"
```

---

### Task 2: Keep About rows out of everything that treats ideas as gifts

**Files:**
- Modify: `server/models/idea.ts` (`eventView` query, `create` position queries, `move` queries), `server/routes/ideas.ts` (decision, rename, withdraw/restore, delete, move), `server/email/digest.ts` (no change expected; test only)
- Test: `tests/server/ideas.test.ts`, `tests/server/idea-lifecycle.test.ts`, `tests/server/digest.test.ts`

**Interfaces:**
- Consumes: `IdeaFacts.kind`, `canMove` (Task 1).
- Produces: `Idea.eventView` never returns a `kind = 'about'` row in `wishList` or `recipients[].ideas`.

- [ ] **Step 1: Write the failing tests**

A test helper `insertAbout(f, recipientKey): Promise<string>` in `tests/server/helpers/fixtures.ts` inserts an About row (`kind 'about'`, `suggested_by = recipient_id`, title `About {name}`) and returns its id.

```ts
it('leaves About threads out of every list on the event page', async () => {
  const f = await christmasFixture(); const t = await tokens(f)
  const aboutId = await insertAbout(f, 'priya')
  for (const who of ['priya', 'sam']) {
    const view = await call(t[who], 'GET', `/occurrences/${f.occurrenceId}/view`)
    expect(JSON.stringify(view.json.wishList ?? [])).not.toContain(aboutId)
    expect(JSON.stringify(view.json.recipients)).not.toContain(aboutId)
  }
})

it.each([
  ['PUT', 'decision', { decision: 'yes', giverIds: [] }],
  ['PATCH', '', { title: 'Renamed' }],
  ['POST', 'withdraw', undefined],
  ['POST', 'move', { afterId: '<a gift idea id for priya>' }],
  ['DELETE', '', undefined],
])('refuses %s %s on an About thread', async (method, leaf, body) => {
  // as sam (group) and as priya (own): status 404 (hidden) or 403, never 200; the row is unchanged
})

it('adding a gift idea after an About row keeps positions 1, 2, ... for gifts', async () => { /* create two gift ideas for Priya, assert group_position 1 and 2 and recipient_position of her own idea is 1 */ })

it('a digest shows a comment on an About thread under "About Priya", as a note when Priya wrote it', async () => {
  // Priya comments on her About thread; Sam's digest has an idea titled 'About Priya' with entry { kind: 'comment', by: 'Priya', note: true }
  // Sam comments; Priya's digest has no entry for the About thread
})
```

- [ ] **Step 2: Run them to see them fail**

Run: `npm run test:integration -- ideas idea-lifecycle digest`
Expected: the event-view test FAILS (the About row shows in Priya's wish list and Sam's card); the refusal tests fail for routes that don't go through the refused policy functions; the digest test passes already (it pins behavior).

- [ ] **Step 3: Implement**

`Idea.eventView` selects `where i.occurrence_id = ... and i.kind = 'gift'`. `Idea.create`'s `max(group_position)` / `max(recipient_position)` and `move`'s list queries add `and kind = 'gift'`. Each route listed above checks its policy function (`canDecide`, `canRename`, `canWithdraw`, `canDelete`, `canMove`) inside its transaction and throws `hiddenError()` when it refuses; add the check wherever a route relies on `access` alone.

- [ ] **Step 4: Run the tests**

Run: `npm run test:integration -- ideas idea-lifecycle digest`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git commit -am "Keep About threads out of idea lists, decisions, moves and deletes"
```

---

### Task 3: The About model, merges, and the ensure route

**Files:**
- Create: `server/models/about.ts`
- Modify: `server/routes/ideas.ts` (new route), `server/models/person.ts:340-380` (`mergeInto`)
- Test: `tests/server/about.test.ts` (new), `tests/server/person.test.ts`

**Interfaces:**
- Consumes: `Idea`, `Member`, `Person.labelsOn`, `Occurrence.requireOpen`, `ideaAccess`.
- Produces:
  - `type AboutSummary = { recipientId: string; ideaId: string | null; latestOwn: { body: string; createdAt: string } | null; commentCount: number }`
  - `About.ensure(ctx: MutationCtx, occurrenceId: string, recipientId: string): Promise<Idea>` — inserts `on conflict (occurrence_id, recipient_id) where kind = 'about' do nothing`, then selects; no activity log entry, no signal, no email.
  - `About.summaries(viewer: Person, occurrenceId: string, db?: Db): Promise<AboutSummary[]>` — one per active recipient the viewer may see (others' threads with `ideaAccess === 'group'`, the viewer's own with `'own'`), in the recipients' order; `commentCount` counts live comments `canSeeComment` lets the viewer see; `latestOwn` is the recipient's latest live comment, or null.
  - `About.previous(viewer: Person, idea: Idea, db?: Db): Promise<{ ideaId: string; date: string; commentCount: number } | null>` — the same recipient's About thread in the event's latest earlier occurrence, with the viewer's visible count; null when none or not visible.
  - `POST /api/occurrences/:id/about/:recipientId` → `200 { ideaId }`.

- [ ] **Step 1: Write the failing tests** in `tests/server/about.test.ts`

```ts
it('creates the thread once, for a participant, and returns the same id after', async () => {
  const a = await call(t.sam, 'POST', `/occurrences/${f.occurrenceId}/about/${f.people.priya.id}`)
  const b = await call(t.alex, 'POST', `/occurrences/${f.occurrenceId}/about/${f.people.priya.id}`)
  expect(a.status).toBe(200); expect(b.json.ideaId).toBe(a.json.ideaId)
})
it('lets the recipient open her own', async () => { /* priya → 200, same id */ })
it('makes one row when two people open it at once', async () => {
  const [a, b] = await Promise.all([post(t.sam), post(t.alex)])
  expect(a.json.ideaId).toBe(b.json.ideaId)
  const [{ n }] = await sql`select count(*)::int as n from ideas where occurrence_id = ${f.occurrenceId} and recipient_id = ${f.people.priya.id} and kind = 'about'`
  expect(n).toBe(1)
})
it.each([
  ['a non-member', 'outsider'], ['zoe, who does not participate', 'zoe'],
])('is 404 for %s', ...)
it('is 404 for someone not getting gifts, and for an unknown occurrence', ...)
it('refuses a past occurrence', async () => { /* setClockForTest after the date → status from Occurrence.requireOpen (409), no row */ })
it('summaries: Sam sees Priya’s latest note and every comment; Priya sees only her own count', async () => {
  // Priya posts 'Cold hands', Sam posts 'Wool?' on her About thread
  const sam = await About.summaries(samPerson, f.occurrenceId)
  expect(sam.find((s) => s.recipientId === priya.id)).toMatchObject({ commentCount: 2, latestOwn: { body: 'Cold hands' } })
  const her = await About.summaries(priyaPerson, f.occurrenceId)
  expect(her.find((s) => s.recipientId === priya.id)).toMatchObject({ commentCount: 1, latestOwn: { body: 'Cold hands' } })
  expect(JSON.stringify(her)).not.toContain('Wool?')
})
it('previous: finds last year’s thread for the same recipient', ...)
```

In `tests/server/person.test.ts`:

```ts
it('merging two people who both have an About thread keeps one, with both threads’ comments', async () => {
  // from and to both recipients in the same occurrence, each with an About row and one comment
  // after mergeInto: one About row for `to`, holding both comments; no error
})
```

- [ ] **Step 2: Run them to see them fail**

Run: `npm run test:integration -- about person`
Expected: FAIL (`server/models/about.js` missing; merge throws 23505).

- [ ] **Step 3: Implement `server/models/about.ts` and the route**

The route resolves the occurrence and live event, requires the viewer to be a current participant and the recipient a current gift-getter (else `notFound`), calls `Occurrence.requireOpen`, then `mutate((ctx) => About.ensure(...))`. Title and `email_subject` are `About ${label(recipient)}` using `Person.labelsOn(eventId)`, cut with `Idea.cleanLine`.

- [ ] **Step 4: Fix `Person.mergeInto`**

Before `update ideas set recipient_id = ${to} where recipient_id = ${from}` (line 340): for each occurrence where both have an About row, move `from`'s comments to `to`'s row (`update comments set idea_id = …`) and delete `from`'s About row. The later "fresh own ideas get a position" update adds `and kind = 'gift'`.

- [ ] **Step 5: Run the tests**

Run: `npm run test:integration -- about person`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add server/models/about.ts server/routes/ideas.ts server/models/person.ts tests/server
git commit -m "Add About model, ensure route, and merge About threads"
```

---

### Task 4: Event view and idea page data for About threads

**Files:**
- Modify: `server/models/idea.ts` (`EventView`, `GroupIdeaView`, `OwnIdeaView`, `IdeaContext`, `eventView`, `visible`, `ownView`, `groupViews`), `src/lib/events.ts`, `src/lib/idea.ts`
- Test: `tests/server/ideas.test.ts`, `tests/server/secrecy-sweep.test.ts`

**Interfaces:**
- Consumes: `About.summaries`, `About.previous` (Task 3).
- Produces: `EventView.about: AboutSummary[]`; `GroupIdeaView.kind` and `OwnIdeaView.kind: 'gift' | 'about'`; `IdeaContext.previousAbout: { ideaId: string; date: string; commentCount: number } | null` (always null for gifts). Client types in `src/lib/events.ts` (`EventView.about`, `AboutSummary`, `GroupIdea.kind`, `OwnIdea.kind`) and `src/lib/idea.ts` (`IdeaContext.previousAbout`) mirror them.

- [ ] **Step 1: Write the failing tests**

```ts
it('the event view carries one About summary per visible recipient, the viewer’s own included', async () => {
  const sam = await call(t.sam, 'GET', `/occurrences/${f.occurrenceId}/view`)
  expect(sam.json.about.map((a) => a.recipientId).sort()).toEqual(recipientIdsIncludingSam.sort())
  expect(sam.json.about.find((a) => a.recipientId === f.people.priya.id)).toEqual({ recipientId: f.people.priya.id, ideaId: null, latestOwn: null, commentCount: 0 })
})
it('a recipient taken off the gift list has no About summary for anyone', ...)
it('GET /ideas/:aboutId gives kind "about" and last year’s thread', async () => { /* previousAbout.ideaId equals the earlier occurrence’s row */ })
```

In `tests/server/secrecy-sweep.test.ts`: plant a marker comment by Sam on Priya's About thread and a marker in a previous occurrence's About thread; the existing sweep must not find either in anything Priya can read. Add an About thread to the "hidden activity changes nothing a recipient can read" check: Sam commenting on Priya's About thread leaves Priya's `/occurrences/:id/view` and `/ideas/:aboutId` responses byte-identical.

- [ ] **Step 2: Run them to see them fail**

Run: `npm run test:integration -- ideas secrecy-sweep`
Expected: FAIL (`about` missing from the view).

- [ ] **Step 3: Implement**

`eventView` returns `about: await About.summaries(viewer, occurrenceId, db)`. `visible` sets `kind`, and `previousAbout` via `About.previous` when `idea.kind === 'about'`.

- [ ] **Step 4: Run the tests and typecheck**

Run: `npm run test:integration -- ideas secrecy-sweep && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git commit -am "Send About summaries with the event view and kind with each idea"
```

---

### Task 5: Notifications and reply-by-email on About threads

No new code is expected; these tests pin today's rules as they apply to About threads.

**What today's rules mean here (state this in the PR):** On an own idea, nobody is auto-subscribed when it is created (the recipient never is), so the recipient's first About comment sends **no immediate email**. It reaches the group through the **daily digest** (as a note, under "About Priya"). People who comment on or are tagged in an About thread are auto-subscribed and get later comments by email, exactly as on a recipient's own idea. The recipient never gets mail about what others write there. Recipients can tag group members in their own thread, and a tagged person is emailed.

**Files:**
- Test: `tests/server/comments.test.ts`, `tests/server/inbound.test.ts`, `tests/server/email-leaks.test.ts`

- [ ] **Step 1: Write the tests**

```ts
it('the recipient’s first About comment emails nobody; a tag emails the tagged person', ...)
it('after Sam comments on Priya’s About thread, Priya’s next comment emails Sam with subject "About Priya"', ...)
it('Sam’s comment on Priya’s About thread never emails Priya, and her digest leaves it out', ...)
it('a reply by email from Priya to her About thread becomes her note, visible to Sam', ...)   // inbound.test.ts
it('a reply by email from Sam stays hidden from Priya', ...)                                   // inbound.test.ts
```

Add the About thread to `email-leaks.test.ts`'s planted markers so no mail to Priya carries the group's About comments.

- [ ] **Step 2: Run them**

Run: `npm run test:integration -- comments inbound email-leaks`
Expected: PASS. Any failure is a real gap: fix it in the model it points at, not in the test.

- [ ] **Step 3: Commit**

```bash
git commit -am "Pin notification and reply-by-email rules for About threads"
```

---

### Task 6: Gift tag UI and About mode of the idea page

**Files:**
- Create: `src/components/AboutTag.tsx`, `src/components/AboutTag.css`, `src/pages/AboutOpen.tsx`
- Modify: `src/components/PersonBand.tsx` (optional `tag?: ReactNode` rendered inside `.person-band-inner` under the name pill), `src/components/RecipientCard.tsx`, `src/components/WishList.tsx`, `src/pages/Event.tsx`, `src/pages/Idea.tsx`, `src/router.tsx`
- Test: `tests/e2e/about.spec.ts` (new)

**Interfaces:**
- Consumes: `EventView.about`, `GroupIdea.kind`, `OwnIdea.kind`, `IdeaContext.previousAbout` (Task 4); `POST /api/occurrences/:id/about/:recipientId` (Task 3).
- Produces: `AboutTag({ summary, name, mine, href, readOnly }: { summary: AboutSummary; name: string; mine: boolean; href: string; readOnly: boolean })`; client route `/events/:eventId/o/:occurrenceId/about/:recipientId` → `AboutOpen` (posts the ensure call, then `navigate('/ideas/' + ideaId, { replace: true })`; on 404 shows `NotFound`, on failure a "Try again" like other pages).

The look follows the mockup (option D): a white tag with a notched left end, punched hole and `rotate(-1deg)`, the same shape as `.event-banner-tag`, under the name pill on the band. Heading "About {name}" (or "About you" on the wish list), a right-aligned link text "{n} comments ›" (or "Start ›" when there is none), and two lines at most of the latest thing the recipient wrote (`<b>{name}:</b> …`, or `You:` on the wish list). Empty: "What's {short name} into? Talk it over here, or ask the group for ideas." (Plan 2 changes the copy to mention the helper.) On the wish list, empty: "Tell the group what you'd love this year." The whole tag is one link (`href` = `/ideas/{ideaId}` when the thread exists, else the `AboutOpen` route). On a past occurrence: no tag when `ideaId` is null; otherwise the tag without "Start".

About mode of `Idea.tsx` (when `idea.kind === 'about'`): heading "About {name}" / "About you", subtitle the occasion (e.g. "Christmas 2026"), no menu, no rename pencil, no decision panel. Group view: lock line "{name} sees only their own notes here, not the comments." (the event's label for the name, no gendered pronouns), section "From {name}" for her notes, then "Comments" with the composer and "Email me new comments". Recipient view: lock line "Everyone in the group sees what you write here. You won't see what they say about you.", section "Your notes" with the note composer. Both: when `previousAbout` is set, a link at the bottom "Last {occasion}: About {name} · {n} comments" to `/ideas/{previousAbout.ideaId}`.

- [ ] **Step 1: Write the failing e2e tests** in `tests/e2e/about.spec.ts` (both `VIEWPORTS` from `idea.spec.ts`)

```ts
test('Sam opens an empty About thread for Priya from the tag, comments, and the tag updates', async ({ page }) => {
  const f = await seed('christmas'); await quiet(f.people.sam)
  // open event page as Sam
  const tag = page.getByRole('link', { name: /About Priya/ })
  await expect(tag).toContainText('Start')
  await tag.click()
  await expect(page.getByRole('heading', { level: 1, name: 'About Priya' })).toBeVisible()
  await expect(page.getByText('Priya sees only their own notes here, not the comments.')).toBeVisible()
  await post(page, 'Add a comment', 'Post comment', 'Wool, maybe?')
  await page.getByRole('link', { name: 'Back to Christmas' }).click()
  await expect(page.getByRole('link', { name: /About Priya/ })).toContainText('1 comment')
  await expectNoHorizontalScroll(page); await expectAccessible(page)
})

test('Priya sees "About you" with only her notes, and never Sam’s comment', async ({ page }) => {
  // Sam has commented 'Wool, maybe?'; Priya posts a note 'Cold hands'
  await expect(page.getByRole('link', { name: /About you/ })).toContainText('You: Cold hands')
  // on her About page: section "Your notes", the explainer, no "Comments" section, no 'Wool, maybe?' anywhere
})

test('the About tag is not an idea: no grip, menu or decision, and it sits on the band above the list', ...)
test('an earlier occasion shows an existing About thread read-only and no tag where there was none', ...)
```

- [ ] **Step 2: Run them to see them fail**

Run: `npm run test:e2e -- about`
Expected: FAIL (no About tag).

- [ ] **Step 3: Implement the components, page mode and route** per the interfaces and copy above.

- [ ] **Step 4: Run the e2e suite and the existing idea and event specs**

Run: `npm run test:e2e -- about idea event layout a11y`
Expected: PASS, at both viewports, with no horizontal scroll.

- [ ] **Step 5: Commit**

```bash
git add src tests/e2e/about.spec.ts
git commit -m "Show About threads as a gift tag and an About mode of the idea page"
```

---

### Task 7: Open the PR

- [ ] **Step 1: Run everything**

Run: `npm run typecheck && npm test && npm run test:e2e`
Expected: PASS.

- [ ] **Step 2: Open the PR** with the migration reminder from Global Constraints at the top of the description, and the notification rules from Task 5.
