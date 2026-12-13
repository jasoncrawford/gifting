# Helper Member Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the AI helper a member of every event (a `people` row that joins as a participant who never gets gifts), with its limits, the AI badge, the intro note and banner, deletion of its posts by anyone, no tagging by recipients, and "@name" mentions in email replies. Nothing posts as the helper yet (Plan 3 does that).

**Architecture:** One `people` row marked `is_helper`. It joins events like a person, through `Member.join`, and the existing secrecy rules apply to it unchanged. The places where it differs from a person (policy, email audience, member editing, contacts, heir, tagging, deletion) are each a small change at the one place that decides it.

**Tech Stack:** Hono + `postgres` on the server, React 19 + TanStack Query on the client, Vitest (unit and integration), Playwright (e2e).

**Spec:** `docs/superpowers/specs/2026-12-12-ai-helper-design.md` §2 (and §3 for "sees what a non-recipient participant sees"). Shared names: `docs/superpowers/plans/2026-12-13-ai-helper-overview.md`. Mockups: `docs/superpowers/specs/assets/2026-12-12-about-page-mockups.html` (intro card, AI badge, greyed-out mention).

## Deviations from the overview

- `PersonRef` gains `isHelper`, as the overview says. The overview's `canDelete(viewerId, idea, eventCreatorId, suggesterIsHelper)` is kept, but its last parameter is required, so every caller (`server/models/idea.ts:179`, `:215`, `server/routes/ideas.ts:232`) passes it.
- `canTag`'s `tagged` gains `isHelper`, as the overview says. Its callers (`Comment.taggable`, `Comment.checkedTags`) pass it.
- Only the event's creator can remove members today (`server/routes/events.ts:614`), so "anyone who can remove members can remove the helper" means the creator. The banner shows "Remove it from this event" only to someone who can remove members, decided by the same check as the remove-member route and sent as `EventDetail.helper.canRemove`. Everyone else sees no remove link and no line about it. *(Jason's call.)*
- `Taggable` (client, `src/lib/idea.ts:31`) gains `reason: 'cant_see' | 'helper' | null` so the mention menu can give the helper its own reason. `MentionMenu`'s `reason` prop becomes per-person.

## Global Constraints

- The helper's name lives in its `people` row (no env var). Its name is **Ribbon** (Jason's call); the launch migration inserts it, and tests' `addHelper` uses the same name.
- AI badge text: `AI`. It appears wherever the helper's name appears: comment author, idea "from" line, people panel, mention menu, intro card.
- Create-event note, verbatim: `{name}, an AI helper, will join to suggest and research ideas. You can remove it from the People list.`
- Intro banner text, verbatim: `Meet {name}, an AI helper. It suggests and researches ideas for everyone here, and you can @mention it. It's an AI service that reads this event's ideas and comments.` Buttons: `Got it`; and `Remove it from this event` only when `canRemove`.
- Settings section, verbatim (only when there is a helper): **About {name}, the AI helper.** {name} is an AI that joins your events to suggest and research gift ideas. To do that, it sends the event's ideas and comments, with first names only, to an AI service (Anthropic). It never sees email addresses or photos, and nothing is sent from an event it has been removed from. Whoever can remove people from an event can remove {name}.
- Mention-menu reason for the helper, verbatim: `{name} helps the group with ideas for you, so it can't reply here.`
- The helper is never a recipient (`gets_gifts` is never true for it), never a giver, never gets email, never edits or deletes anything itself.
- Display names go through `useNames()` / `Person.labelsOn`, never `.name`.
- UI density: two-line rows at most, no redundant controls, check mobile first.
- Migration first: `0017_helper.sql` (schema only) merges in its own PR before the rest of this plan. Supabase's GitHub integration applies migrations when they merge to main, alongside Vercel's deploy, so a migration the code needs merges in its own PR first (then check the integration's run). The helper's row and its backfill are a separate launch migration, `0019_helper_launch.sql` (Task 11), merged only when the helper launches. Until then every test creates the helper with the `addHelper` fixture, and the code must behave exactly as today when there is no helper row.

## Review Focus

1. **Existing tests that count members or contacts** break when every API-created event gains the helper. Expected: update those assertions to the new count (or exclude the helper where the test is about people), never weaken a secrecy check. Owned by Task 3.
2. **A recipient emails "@Helper" on their own wish-list idea or About thread.** Expected: the reply posts as plain text, untagged; it does not fail (today `Comment.checkedTags` throws on any refused tag). Test in Task 7.
3. **The helper is removed, then added back** through "Removed → Add back". Expected: it rejoins as a participant who doesn't get gifts, even though the add-back payload carries the old toggles; people who dismissed the intro don't see it again. Test in Task 3.
4. **The creator leaves the event.** Expected: the event passes to the next human participant, never the helper. Test in Task 3.
5. **No helper row exists** (a schema where it was never inserted, or it was deleted). Expected: creating an event still works and simply has no helper; `Person.helper()` returns null. Test in Task 1.

---

### Task 1: The helper's row, `Person.isHelper` and `PersonRef.isHelper`

**Files:**
- Create: `supabase/migrations/0017_helper.sql`
- Modify: `server/models/person.ts` (Row type, constructor, `fromRow`, new `helper()`, `personRef`, `PersonRef`)
- Modify: `src/lib/events.ts:32` (`PersonRef`)
- Test: `tests/server/person.test.ts`, `tests/server/schema.test.ts`

**Interfaces:**
- Produces: `people.is_helper`; table `helper_intro_dismissals (event_id uuid references events on delete cascade, person_id uuid references people, dismissed_at timestamptz not null, primary key (event_id, person_id))`; `Person.isHelper: boolean`; `static async Person.helper(db: Db = sql): Promise<Person | null>`; `PersonRef = { id; name; shortName; photoUrl; isHelper: boolean }` on server and client.

- [ ] **Step 1: Write the migration** `0017_helper.sql`: add `people.is_helper boolean not null default false`; unique index `people_one_helper on people (is_helper) where is_helper`; create `helper_intro_dismissals`; no rows are inserted (see Task 11). Add `addHelper(db = sql): Promise<Person>` to `tests/server/helpers/fixtures.ts`, inserting the helper row with the same values Task 11 uses; tests below call it first instead of relying on a migration. Tables unqualified (see `scripts/test-db.ts:5`). Enable RLS on the new table with no policies, matching `0002_rls.sql`.

- [ ] **Step 2: Write the failing tests**

```ts
// tests/server/person.test.ts
it('finds the one helper', async () => {
  const helper = await Person.helper()
  expect(helper?.isHelper).toBe(true)
  expect(helper?.email).toBeNull()
  expect(personRef(helper!).isHelper).toBe(true)
})
class Rollback extends Error {}
it('returns null when there is no helper', async () => {
  await sql.begin(async (tx) => {
    await tx`update people set is_helper = false where is_helper`
    expect(await Person.helper(tx)).toBeNull()
    throw new Rollback()
  }).catch((e) => { if (!(e instanceof Rollback)) throw e })
})
it('marks ordinary people as not the helper', async () => {
  const p = await Person.createGiftsOnly('Ruth')
  expect(p.isHelper).toBe(false)
})
// tests/server/schema.test.ts
it('allows only one helper', async () => {
  await expect(sql`insert into people (name, is_helper) values ('Second', true)`).rejects.toThrow(/people_one_helper/)
})
```

- [ ] **Step 3: Run them to see them fail**

Run: `npx env-cmd -f .env.test vitest run --project integration tests/server/person.test.ts tests/server/schema.test.ts`
Expected: FAIL (`Person.helper is not a function`, no column `is_helper`).

- [ ] **Step 4: Implement** `Person.isHelper` (from `r.is_helper`), `Person.helper(db)` (`select * from people where is_helper and deleted_at is null`), and `isHelper` in `personRef` and both `PersonRef` types. Fix every TypeScript error the new field causes (`npm run typecheck`).

- [ ] **Step 5: Run the tests and typecheck**

Run: `npx env-cmd -f .env.test vitest run --project integration tests/server/person.test.ts tests/server/schema.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add supabase/migrations/0017_helper.sql server/models/person.ts src/lib/events.ts tests/server/person.test.ts tests/server/schema.test.ts
git commit -m "Add the helper's people row and isHelper"
```

---

### Task 2: Policy rules for the helper

**Files:**
- Modify: `server/policy/visibility.ts` (`canTag`, `canDelete`, new `canRemoveComment`)
- Modify: callers of `canTag` (`server/models/comment.ts:163`, `:233`) and `canDelete` (`server/models/idea.ts:179`, `:215`, `server/routes/ideas.ts:232`)
- Test: `tests/unit/visibility.test.ts`

**Interfaces:**
- Produces:
  - `canTag(authorId: string, tagged: { id: string; participates: boolean; isHelper: boolean }, idea: IdeaFacts): boolean` — also false when `tagged.isHelper && authorId === idea.recipientId`.
  - `canDelete(viewerId: string, idea: IdeaFacts, eventCreatorId: string, suggesterIsHelper: boolean): boolean` — also true for any `'group'` viewer when `suggesterIsHelper` (still false for `kind === 'about'`, from Plan 1).
  - `canRemoveComment(viewerId: string, idea: IdeaFacts, authorId: string, authorIsHelper: boolean): boolean` — true for the author; true for any `'group'` viewer when `authorIsHelper`; false otherwise.

- [ ] **Step 1: Write the failing tests** (facts as in the file today, with Plan 1's `kind: 'gift'`; `H = 'helper'`)

```ts
const helperIdea: IdeaFacts = { recipientId: R, suggestedBy: H, recipientActive: true, kind: 'gift' }
describe('helper', () => {
  it('lets group members tag the helper', () => {
    expect(canTag(O, { id: H, participates: true, isHelper: true }, others)).toBe(true)
  })
  it('never lets the recipient tag the helper, even on their own idea', () => {
    expect(canTag(R, { id: H, participates: true, isHelper: true }, ownIdea)).toBe(false)
  })
  it('lets any group member delete a helper idea', () => {
    expect(canDelete(O2, helperIdea, O, true)).toBe(true)
  })
  it('never shows the recipient a helper idea to delete', () => {
    expect(canDelete(R, helperIdea, O, true)).toBe(false)
  })
  it('lets any group member remove a helper comment', () => {
    expect(canRemoveComment(O2, others, H, true)).toBe(true)
    expect(canRemoveComment(O2, ownIdea, H, true)).toBe(true)
  })
  it('keeps removing a person’s comment to its author', () => {
    expect(canRemoveComment(O, others, O, false)).toBe(true)
    expect(canRemoveComment(O2, others, O, false)).toBe(false)
  })
  it('never lets the recipient remove a helper comment they cannot see', () => {
    expect(canRemoveComment(R, ownIdea, H, true)).toBe(false)
  })
})
```

Also update the existing `canTag` and `canDelete` cases to pass `isHelper: false` / `false`, unchanged in outcome.

- [ ] **Step 2: Run to see them fail**

Run: `npm run test:unit -- tests/unit/visibility.test.ts`
Expected: FAIL (`canRemoveComment` not exported; helper cases wrong).

- [ ] **Step 3: Implement the three functions**, and update the callers to pass `isHelper` (look the person up with `Person.getMany`, which the callers already do, or `Person.get` for the suggester).

- [ ] **Step 4: Run unit tests and typecheck**

Run: `npm run test:unit && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/policy/visibility.ts server/models/comment.ts server/models/idea.ts server/routes/ideas.ts tests/unit/visibility.test.ts
git commit -m "Policy: helper tagging and deletion rules"
```

---

### Task 3: The helper joins events, and member editing leaves it alone

**Files:**
- Modify: `server/routes/events.ts` (`POST /` at `:301`, `PATCH /:id/members/:personId` at `:459`, `POST /:id/members` at `:437`, `memberView` at `:238`)
- Modify: `server/models/member.ts` (`heir`)
- Modify: `server/models/person.ts` (`contactsOf`)
- Test: create `tests/server/helper-member.test.ts`; update counts in `tests/server/events.test.ts`, `tests/server/person.test.ts` and any e2e spec that counts people

**Interfaces:**
- Consumes: `Person.helper()` (Task 1).
- Produces: every event created through `POST /api/events` has the helper as `participates = true, gets_gifts = false`. `memberView` gives the helper `canCorrectName: false, canSetPhoto: false, canCorrectEmail: false`.

- [ ] **Step 1: Write the failing tests** in `tests/server/helper-member.test.ts` (use `app.request` with `bearer(await tokenFor(person))`, as `events.test.ts` does)

```ts
it('adds the helper to a new event as a participant who gets no gifts', async () => {
  const { id } = await createEvent(creator)            // POST /api/events
  const helper = await Person.helper()
  const m = await Member.get(id, helper!.id)
  expect(m).toMatchObject({ participates: true, getsGifts: false, removedAt: null })
})
it('creates the event without a helper when there is none', async () => { /* in a tx with is_helper cleared; 201, no helper member */ })
it('refuses to make the helper get gifts, or rename it, or set its photo', async () => {
  for (const body of [{ getsGifts: true }, { name: 'Bob' }]) {
    const res = await patchMember(creator, eventId, helper.id, body)
    expect(res.status).toBe(400)
  }
  expect((await getEvent(creator, eventId)).members.find((m) => m.person.isHelper))
    .toMatchObject({ canCorrectName: false, canSetPhoto: false })
})
it('lets the creator remove the helper, and add it back as a participant only', async () => {
  await removeMember(creator, eventId, helper.id)
  const res = await addMember(creator, eventId, { personId: helper.id, getsGifts: true, participates: false })
  expect(res.status).toBe(201)
  expect(await Member.get(eventId, helper.id)).toMatchObject({ participates: true, getsGifts: false })
})
it('never makes the helper the heir', async () => {
  // event with creator, helper (joined first), and one other person; creator stops taking part
  expect(await Member.heir(eventId, creator.id)).toBe(other.id)
})
it('leaves the helper out of contacts', async () => {
  const res = await app.request('/api/contacts', { headers: bearer(await tokenFor(creator)) })
  expect((await res.json()).contacts.map((c) => c.personId)).not.toContain(helper.id)
})
```

- [ ] **Step 2: Run to see them fail**

Run: `npx env-cmd -f .env.test vitest run --project integration tests/server/helper-member.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement:**
  - In `POST /api/events`, after the creator's members are joined, `Member.join(event.id, helper.id, { getsGifts: false, participates: true }, ...)` when `Person.helper(ctx.tx)` is not null. No `limit.invite` for it, and no `member_added` log line (the event creation already logs).
  - In `POST /:id/members`, when the resolved person is the helper, force `{ getsGifts: false, participates: true }`.
  - In `PATCH /:id/members/:personId`, when the target is the helper, refuse `getsGifts`, `participates: false`, `name`, `shortName`, `photoPath` and email fields with `badRequest("The helper can't be changed. Remove it instead.")`.
  - `memberView`: the three `can*` fields false for the helper.
  - `Member.heir` and `Person.contactsOf`: exclude `is_helper` people (join `people` in `heir`).

- [ ] **Step 4: Run the whole server suite and fix count-based assertions** that now see one more member (Review Focus 1). Do not touch secrecy assertions.

Run: `npm run test:integration`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/routes/events.ts server/models/member.ts server/models/person.ts tests/server
git commit -m "Add the helper to new events; protect it from member edits"
```

---

### Task 4: The helper never gets email and is never a giver

**Files:**
- Modify: `server/models/subscription.ts` (`set`), `server/models/comment.ts` (`post`), `server/models/idea.ts` (`validGivers`, `create` if it auto-subscribes)
- Test: `tests/server/helper-member.test.ts`

**Interfaces:**
- Produces: no `idea_subscriptions` row and no `email_outbox` row is ever created for the helper; `validGivers` never returns it.

- [ ] **Step 1: Write the failing tests**

```ts
it('queues no email for the helper when it is tagged', async () => {
  await postComment(alice, ideaId, { body: '@Helper ideas?', taggedIds: [helper.id] })
  const rows = await sql`select 1 from email_outbox where person_id = ${helper.id}`
  expect(rows).toHaveLength(0)
  const subs = await sql`select 1 from idea_subscriptions where person_id = ${helper.id}`
  expect(subs).toHaveLength(0)
})
it('still emails people about a comment that tags the helper', async () => {
  // bob is subscribed to the idea
  expect(await outboxFor(bob.id, 'comment')).toHaveLength(1)
})
it('ignores the helper as a giver', async () => {
  const res = await decide(alice, ideaId, { decision: 'yes', giverIds: [helper.id, alice.id] })
  expect(res.status).toBe(200)
  expect(await idea.giverIds()).toEqual([alice.id])
})
```

- [ ] **Step 2: Run to see them fail**

Run: `npx env-cmd -f .env.test vitest run --project integration tests/server/helper-member.test.ts`
Expected: FAIL (outbox row and subscription for the helper exist).

- [ ] **Step 3: Implement:** `Subscription.set` returns early for a helper person (`select is_helper from people`); `Comment.post` leaves helper ids out of the email `recipients` set; `validGivers` joins `people` and excludes `is_helper`.

- [ ] **Step 4: Run tests**

Run: `npx env-cmd -f .env.test vitest run --project integration tests/server/helper-member.test.ts tests/server/comments.test.ts tests/server/ideas.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/models/subscription.ts server/models/comment.ts server/models/idea.ts tests/server/helper-member.test.ts
git commit -m "Never email the helper or count it as a giver"
```

---

### Task 5: Anyone can delete the helper's comments and ideas

**Files:**
- Modify: `server/routes/comments.ts:114` (`DELETE /comments/:id`), `server/models/comment.ts` (`CommentView` gains `canRemove: boolean`, set in `views`)
- Modify: `server/models/idea.ts` (`canDelete` calls pass `suggesterIsHelper`; already from Task 2)
- Modify: `src/lib/idea.ts` (`CommentView.canRemove`), `src/components/CommentBubble.tsx` (Delete when `comment.canRemove`; Edit only when `comment.mine`)
- Test: `tests/server/helper-member.test.ts`, `tests/e2e/idea.spec.ts`

**Interfaces:**
- Consumes: `canRemoveComment` (Task 2).
- Produces: `CommentView.canRemove: boolean` (server and client). The `PATCH` route stays author-only.

- [ ] **Step 1: Write the failing tests** (insert a helper comment and idea directly with `sql`, as Plan 3 will post them)

```ts
it('lets any group member delete a helper comment', async () => {
  const res = await app.request(`/api/comments/${helperCommentId}`, { method: 'DELETE', headers: bearer(await tokenFor(bob)) })
  expect(res.status).toBe(200)
})
it('still keeps a person’s comment to its author', async () => {
  const res = await app.request(`/api/comments/${aliceCommentId}`, { method: 'DELETE', headers: bearer(await tokenFor(bob)) })
  expect(res.status).toBe(403)
})
it('does not let anyone edit a helper comment', async () => {
  const res = await app.request(`/api/comments/${helperCommentId}`, { method: 'PATCH', headers: bearer(await tokenFor(bob)), body: JSON.stringify({ body: 'x' }) })
  expect(res.status).toBe(403)
})
it('says who may remove each comment', async () => {
  const thread = await getThread(bob, ideaId)
  expect(thread.comments.find((c) => c.id === helperCommentId).canRemove).toBe(true)
  expect(thread.comments.find((c) => c.id === aliceCommentId).canRemove).toBe(false)
})
it('lets any group member delete a helper idea', async () => {
  const res = await app.request(`/api/ideas/${helperIdeaId}`, { method: 'DELETE', headers: bearer(await tokenFor(bob)) })
  expect(res.status).toBe(200)
})
```

- [ ] **Step 2: Run to see them fail**

Run: `npx env-cmd -f .env.test vitest run --project integration tests/server/helper-member.test.ts`
Expected: FAIL (403 on the helper comment; no `canRemove`).

- [ ] **Step 3: Implement** the route check with `canRemoveComment(viewer.id, found.facts, found.comment.authorId, authorIsHelper)` both before and inside the transaction, keeping the `notAuthor()` error for a refused human comment; add `canRemove` to `CommentView`; in `CommentBubble`, show Delete when `canRemove` and Edit when `mine`.

- [ ] **Step 4: Add an e2e check** to `tests/e2e/idea.spec.ts`: a seeded helper comment shows a Delete button to another participant, deleting it removes it. Run: `npm run test:e2e -- tests/e2e/idea.spec.ts` (one suite at a time; see `e2e-port-contention`). Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/routes/comments.ts server/models/comment.ts src/lib/idea.ts src/components/CommentBubble.tsx tests
git commit -m "Let anyone in the group delete the helper's posts"
```

---

### Task 6: Recipients can't tag the helper, and the menu says why

**Files:**
- Modify: `server/models/comment.ts` (`taggable` returns `reason`), `src/lib/idea.ts:31` (`Taggable`), `src/components/MentionMenu.tsx`, `src/components/Composer.tsx:20`
- Test: `tests/server/comments.test.ts`, `tests/e2e/idea.spec.ts`

**Interfaces:**
- Produces: `Comment.taggable(...)` returns `(PersonRef & { blocked: boolean; reason: 'cant_see' | 'helper' | null })[]`. `MentionMenu` prop `reason: (p: Taggable) => string`.

- [ ] **Step 1: Write the failing test**

```ts
it('shows the recipient the helper as blocked, with the helper reason', async () => {
  const res = await app.request(`/api/ideas/${ownIdeaId}/taggable`, { headers: bearer(await tokenFor(recipient)) })
  const helperRow = (await res.json()).people.find((p) => p.isHelper)
  expect(helperRow).toMatchObject({ blocked: true, reason: 'helper' })
})
it('refuses a recipient’s tag of the helper', async () => {
  const res = await postComment(recipient, ownIdeaId, { body: 'hi', taggedIds: [helper.id] })
  expect(res.status).toBe(400)
})
```

(The route is `GET /api/ideas/:id/taggable`, `server/routes/comments.ts:163`.)

- [ ] **Step 2: Run to see it fail**

Run: `npx env-cmd -f .env.test vitest run --project integration tests/server/comments.test.ts`
Expected: FAIL (`reason` missing).

- [ ] **Step 3: Implement.** `reason` is `'helper'` when the person is the helper and blocked, `'cant_see'` when blocked otherwise, `null` when not blocked. In `Composer`, replace `blockedReason` with a function of the person: `'cant_see'` keeps "Can't see these comments"; `'helper'` gives `` `${label(p)} helps the group with ideas for you, so it can't reply here.` ``.

- [ ] **Step 4: Run tests, and add an e2e check** that the recipient typing `@` on their wish-list idea sees the helper greyed out with that sentence. Run: `npm run test:e2e -- tests/e2e/idea.spec.ts`. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/models/comment.ts src/lib/idea.ts src/components/MentionMenu.tsx src/components/Composer.tsx tests
git commit -m "Recipients can't tag the helper; say why in the mention menu"
```

---

### Task 7: "@{name}" in an email reply mentions the helper

**Files:**
- Modify: `server/email/inbound.ts` (new exported `mentionsHelper`; tagging in step 8 near `:394`)
- Test: `tests/unit/mentionsHelper.test.ts`, `tests/server/inbound.test.ts`

**Interfaces:**
- Produces: `export function mentionsHelper(body: string, helperName: string): boolean` — case-insensitive `@{name}` not preceded by a word character or `.` and not followed by a letter or digit (so `bob@helper.com` and `@Helperful` don't count).

- [ ] **Step 1: Write the failing tests**

```ts
// tests/unit/mentionsHelper.test.ts
it.each([
  ['@Helper can you look?', true],
  ['thanks @helper!', true],
  ['(@Helper)', true],
  ['mail bob@helper.com', false],
  ['@Helperful', false],
  ['Helper, any ideas?', false],
])('%s → %s', (body, expected) => expect(mentionsHelper(body, 'Helper')).toBe(expected))

// tests/server/inbound.test.ts
it('tags the helper when a group member writes @Helper in a reply', async () => {
  await deliverReply(alice, othersIdea, 'Great — @Helper can you find it in navy?')
  expect(await tagsOf(latestComment())).toEqual([helper.id])
})
it('posts a recipient’s @Helper as plain text, untagged', async () => {
  const outcome = await deliverReply(recipient, ownIdea, '@Helper what do you think?')
  expect(outcome).toBe('posted')
  expect(await tagsOf(latestComment())).toEqual([])
})
it('does not tag a helper that has been removed from the event', async () => { /* remove helper; reply; no tag, posted */ })
```

- [ ] **Step 2: Run to see them fail**

Run: `npm run test:unit -- tests/unit/mentionsHelper.test.ts && npx env-cmd -f .env.test vitest run --project integration tests/server/inbound.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement.** Before `Comment.post` in step 8, look up `Person.helper(ctx.tx)`; when `mentionsHelper(body, helper.name)`, the helper is a current participant (`Member.get`), and `canTag(owner.id, { id: helper.id, participates: true, isHelper: true }, facts)` allows it, pass `taggedIds: [helper.id]`; otherwise `[]`. Update the comment at `:394` to say the helper is the one exception.

- [ ] **Step 4: Run tests**

Expected: PASS for both commands above.

- [ ] **Step 5: Commit**

```bash
git add server/email/inbound.ts tests/unit/mentionsHelper.test.ts tests/server/inbound.test.ts
git commit -m "Treat @name in email replies as a mention of the helper"
```

---

### Task 8: The AI badge and the helper's avatar

**Files:**
- Create: `src/components/AiBadge.tsx`, `src/components/AiBadge.css`
- Modify: `src/components/Avatar.tsx` (helper drawing when `person.isHelper`), `src/components/CommentBubble.tsx` (after the author's name), `src/components/IdeaRow.tsx` (after "from {name}" and in the first-comment preview), `src/components/PeoplePanel.tsx` (helper row: badge, no toggles, menu only "Remove from event" for the creator), `src/components/MentionMenu.tsx`, `src/pages/Idea.tsx` (subtitle "suggested by")
- Test: `tests/e2e/event.spec.ts`, `tests/e2e/a11y.spec.ts`

**Interfaces:**
- Produces: `export function AiBadge(): JSX.Element` — `<span className="ai-badge">AI<span className="visually-hidden"> helper</span></span>`. Style from the mockup: mint background, deep-pine text, 10px bold, full radius. `Avatar` draws the helper as a deep-pine square with a bow in `--butter` and `--pink` (the app's existing bow path, as in `DecisionPill`), replacing the mockup's sparkle.

- [ ] **Step 1: Write the failing e2e test** in `tests/e2e/event.spec.ts`: on a seeded event with a helper idea and a helper comment, the idea row's "from" line, the comment author line and the People panel row each contain `AI`; the helper's People row has no "Gets gifts" or "Takes part" toggles.

- [ ] **Step 2: Run to see it fail**

Run: `npm run test:e2e -- tests/e2e/event.spec.ts`
Expected: FAIL.

- [ ] **Step 3: Implement** the component and its placements. Names still come from `useNames()`.

- [ ] **Step 4: Run e2e and the a11y spec**, and look at the event page at phone width (375px) with the dev server to check rows stay at two lines.

Run: `npm run test:e2e -- tests/e2e/event.spec.ts tests/e2e/a11y.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/components tests/e2e
git commit -m "Show the helper with an AI badge and its own avatar"
```

---

### Task 9: Telling people: the create-event note and the intro banner

**Files:**
- Modify: `src/pages/CreateEvent.tsx` (note under the People section, `:149`)
- Create: `src/components/HelperIntro.tsx`, `src/components/HelperIntro.css`
- Modify: `src/pages/Event.tsx` (render `HelperIntro` above the lists when not read-only)
- Create: `src/components/settings/HelperSection.tsx`; Modify: `src/pages/Settings.tsx` (render it after `EmailSection`)
- Modify: `server/routes/events.ts` (`GET /:id` adds `helper`; new `POST /:id/helper-intro/dismiss`); `src/lib/events.ts` (`EventDetail.helper`)
- Test: `tests/server/helper-member.test.ts`, `tests/e2e/create-event.spec.ts`, `tests/e2e/event.spec.ts`

**Interfaces:**
- Consumes: `helper_intro_dismissals` (Task 1).
- Produces: `EventDetail.helper: { personId: string; introDismissed: boolean; canRemove: boolean } | null` (null when the helper is not a current member). `POST /api/events/:id/helper-intro/dismiss` → `{ ok: true }`, idempotent, for any current participant. The create-event page reads the helper's name from a new field `GET /api/account` → `helperName: string | null` (null when no helper row).

- [ ] **Step 1: Write the failing server tests**

```ts
it('reports the helper and whether this person dismissed its intro', async () => {
  expect((await getEvent(alice, eventId)).helper).toEqual({ personId: helper.id, introDismissed: false, canRemove: false })
  expect((await getEvent(creator, eventId)).helper.canRemove).toBe(true)
  await dismiss(alice, eventId)
  expect((await getEvent(alice, eventId)).helper.introDismissed).toBe(true)
  expect((await getEvent(bob, eventId)).helper.introDismissed).toBe(false)
})
it('reports no helper once it is removed', async () => {
  await removeMember(creator, eventId, helper.id)
  expect((await getEvent(alice, eventId)).helper).toBeNull()
})
```

- [ ] **Step 2: Run to see them fail**

Run: `npx env-cmd -f .env.test vitest run --project integration tests/server/helper-member.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the server side**, then the UI:
  - `CreateEvent`: one line under the people list with the Global Constraints text (only when `helperName` is not null).
  - `HelperIntro`: the card from the mockup (helper avatar, the banner text, `Got it`, and the remove link only when `helper.canRemove`). `Got it` calls dismiss and hides the card at once. The remove link calls the existing remove-member request, with no extra confirmation.
  - `HelperSection` on the Settings page: an "About {name}, the AI helper" section with the Global Constraints text, shown only when `helperName` is not null.
  - No email is sent about any of this.

- [ ] **Step 4: Write and run e2e checks:** creating an event shows the note; the event page shows the intro; `Got it` hides it and it stays hidden after reload; the creator's "Remove it from this event" removes the helper from the People panel; a non-creator sees no remove link; Settings shows the helper section only when there is a helper. Check at phone width.

Run: `npm run test:e2e -- tests/e2e/create-event.spec.ts tests/e2e/event.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src server tests
git commit -m "Introduce the helper when an event is made and on the event page"
```

---

### Task 10: Secrecy sweep with the helper present

**Files:**
- Modify: `tests/server/helpers/fixtures.ts` (`Spec` gains `withHelper?: boolean`, default `true` for the three worked examples), `tests/server/secrecy-sweep.test.ts`
- Test: `tests/server/secrecy-sweep.test.ts`, `tests/server/email-leaks.test.ts`

**Interfaces:**
- Consumes: everything above.

- [ ] **Step 1: Add the helper to the sweep's fixtures**, plus planted helper content: a helper idea for each recipient with a hidden marker in its title, and a helper comment with a hidden marker on an own idea and on a group idea.

- [ ] **Step 2: Add assertions**

```ts
it('never shows a recipient the helper’s ideas or comments about them', async () => {
  // every GET route as each recipient: no helper marker for their own gifts appears
})
it('sends the helper nothing and mails nobody the helper’s hidden markers they shouldn’t see', async () => {
  // run the outbox; no mail to the helper; email-leaks style marker scan over every sent mail
})
it('keeps tagging the helper from revealing the thread to the recipient', async () => {
  // group member tags the helper on an idea for R; R's views and mail are unchanged
})
```

- [ ] **Step 3: Run the sweep and the email-leak tests**

Run: `npx env-cmd -f .env.test vitest run --project integration tests/server/secrecy-sweep.test.ts tests/server/email-leaks.test.ts`
Expected: PASS. A failure here is a real leak: fix the code, never the assertion.

- [ ] **Step 4: Run everything**

Run: `npm run typecheck && npm test && npm run test:e2e`
Expected: PASS (e2e alone, with ports 3100/3101 free).

- [ ] **Step 5: Commit**

```bash
git add tests
git commit -m "Secrecy sweep covers the helper"
```

- [ ] **Step 6: PR description.** Say that `0017_helper.sql` merged earlier in its own PR, and that nothing changes for people until `0019_helper_launch.sql` (Task 11) merges.

### Task 11: Launch migration (separate PR, merged when the helper launches)

**Files:**
- Create: `supabase/migrations/0019_helper_launch.sql`
- Test: `tests/server/schema.test.ts`

**Interfaces:** none new. Not merged with this plan: it lands last in the milestone, after the Claude agent and evals, per `docs/helper-launch.md`.

- [ ] **Step 1: Write the failing test** in `tests/server/schema.test.ts`: `it('has exactly one helper, a participant in every live event')`, asserting `select count(*) from people where is_helper` is 1, the helper has `email is null` and `auth_user_id is null`, and every event with `deleted_at is null` has an `event_members` row for it with `participates = true, gets_gifts = false, removed_at is null`.
- [ ] **Step 2: Run it to see it fail:** `npm run test:integration -- tests/server/schema.test.ts` (FAIL: count 0).
- [ ] **Step 3: Write the migration:** insert the helper (`name = 'Ribbon'`, `is_helper = true`, no email, no auth user) `on conflict do nothing`; backfill `event_members (event_id, person_id, gets_gifts, participates)` with `(e.id, helper.id, false, true)` for every event with `deleted_at is null`, `on conflict do nothing`. Make `addHelper` reuse an existing helper row so tests still pass with the migration applied.
- [ ] **Step 4: Run all tests:** `npm run test:integration` and `npm run test:e2e` (one suite at a time). Expected: PASS.
- [ ] **Step 5: Commit and open the launch PR:**

```bash
git add supabase/migrations/0019_helper_launch.sql tests/server/schema.test.ts tests/server/helpers/fixtures.ts
git commit -m "Launch the helper: add it to every live event"
```

