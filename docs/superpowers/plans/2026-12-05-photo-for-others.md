# Photo for Others Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let anyone on an event add, change or remove a member's photo until that person picks or removes their own, and email a signed-in person once when someone else does it.

**Architecture:** A new `people.photo_chosen_at` column replaces "has signed in" as the lock on photos. It's set when the person changes their photo through `/api/account` or signs up with a Google photo. The member route and the upload route check it, the member view exposes `canSetPhoto`, and a new `photo_added` email kind goes through the existing outbox, deduped per person.

**Tech Stack:** Hono server on Postgres (postgres.js), Supabase storage, React + TanStack Query client, Vitest server tests, Playwright e2e.

**Spec:** `docs/superpowers/specs/2026-12-05-photo-for-others-design.md`

## Global Constraints

- Names are unchanged: still locked once someone signs in (`canCorrectName: !person.hasSignedIn`).
- Pressing Skip on the prompt (`photoPromptedAt` with no photo) never sets `photo_chosen_at`.
- Refusal message for a chosen photo: `They've chosen their own photo.` (HTTP 403).
- Refusal message for your own photo through the member route: `Change your own photo in your account settings.` (HTTP 403).
- Dialog note: `Until {name} picks their own photo, anyone taking part can set this one.`
- Email subject: `{Uploader} added a photo of you on Under Wraps`.
- Email dedupe key: `photo_added:<personId>`, so it goes out once per person.
- `photo_added` respects preferences (global "all email off").
- E2E suites share ports 3100/3101 and a test DB: run one suite at a time.

## Review Focus

1. **A Google sign-up photo** must be locked as the person's choice: others must not be able to replace it. (Task 1 test.)
2. **A viewer acting on their own row** through the member route must be refused, so they can't set a photo that leaves themselves unlocked. (Task 1 test, Task 3 UI.)
3. **Removing via settings locks too:** after a person clears their photo in settings, others can't add one back. (Task 1 test.)
4. **The email must not send if, before it goes out, the person removed the photo or chose their own.** (Task 2 test.)
5. **Clearing a photo** (`photoPath: null`) by someone else must not queue an email; a second set by a different uploader must not queue a second one. (Task 2 test.)

---

### Task 1: The photo lock moves to `photo_chosen_at`

**Files:**
- Create: `supabase/migrations/0014_photo_chosen.sql`
- Modify: `server/models/person.ts` (Row, constructor, `fromRow`, `update`)
- Modify: `server/routes/account.ts:55` (PATCH sets `photoChosenAt`)
- Modify: `server/auth/session.ts:136-139` (Google insert)
- Modify: `server/routes/events.ts` (`memberView` ~238, PATCH photo check ~490, upload route ~571)
- Modify: `src/lib/events.ts:38` (member type)
- Test: `tests/server/events.test.ts` (the `describe('photos of people who have never signed in')` block, renamed `'photos of other people'`)

**Interfaces:**
- Produces: `Person.photoChosenAt: Date | null`; `person.update({ photoChosenAt?: Date })`; the member view field `canSetPhoto: boolean` (server and `src/lib/events.ts`).

- [ ] **Step 1: Write the failing tests.** Replace `'leaves the photo to the person once they sign in'` with these tests. They use the block's existing `uploadFor` and `photoOf` helpers, and `ben` as a signed-in member of `christmas()`.

```ts
it('lets others add a photo for a signed-in person who has none', async () => {
  const { alex, ben, eventId } = await christmas()
  expect((await call(alex, 'GET', `/events/${eventId}`)).json.members.find((m: any) => m.person.id === ben.id).canSetPhoto).toBe(true)
  const path = await uploadFor(alex, eventId, ben.id)
  expect((await call(alex, 'PATCH', `/events/${eventId}/members/${ben.id}`, { photoPath: path })).status).toBe(200)
  expect(await photoOf(ben.id)).toBe(path)
})

it('locks the photo once the person sets or removes their own', async () => {
  const { alex, ben, eventId } = await christmas()
  expect((await call(ben, 'PATCH', '/account', { photoPath: null })).status).toBe(200)
  const res = await call(alex, 'POST', `/events/${eventId}/members/${ben.id}/photo`, { contentType: 'image/png' })
  expect(res.status).toBe(403)
  expect(res.json.error).toBe("They've chosen their own photo.")
  expect((await call(alex, 'PATCH', `/events/${eventId}/members/${ben.id}`, { photoPath: null })).status).toBe(403)
  expect((await call(alex, 'GET', `/events/${eventId}`)).json.members.find((m: any) => m.person.id === ben.id).canSetPhoto).toBe(false)
})

it('does not lock on Skip', async () => {
  const { alex, ben, eventId } = await christmas()
  await call(ben, 'PATCH', '/account', { photoPromptedAt: true })
  expect((await call(alex, 'POST', `/events/${eventId}/members/${ben.id}/photo`, { contentType: 'image/png' })).status).toBe(200)
})

it('refuses your own photo through the member route', async () => {
  const { ben, eventId } = await christmas()
  const res = await call(ben, 'POST', `/events/${eventId}/members/${ben.id}/photo`, { contentType: 'image/png' })
  expect(res.status).toBe(403)
  expect(res.json.error).toBe('Change your own photo in your account settings.')
  expect((await call(ben, 'PATCH', `/events/${eventId}/members/${ben.id}`, { photoPath: null })).status).toBe(403)
})
```

Keep the existing never-signed-in tests as they are; they should still pass.

Add to `tests/server/person.test.ts` (or the auth test that covers `profileOf`, whichever already exercises the Google insert): a new Google user with a photo gets `photo_chosen_at` set, and one without a photo gets `null`.

- [ ] **Step 2: Run the tests and check they fail.**
Run: `npx vitest run tests/server/events.test.ts -t "photos of other people"`
Expected: the new tests FAIL (403 instead of 200, `canSetPhoto` undefined).

- [ ] **Step 3: Write the migration `0014_photo_chosen.sql`.**

```sql
-- When the person last chose their own photo (or chose none). Until then, anyone on an event with
-- them can set it. People who signed in and already have a photo keep it as theirs.
alter table people add column photo_chosen_at timestamptz;
update people set photo_chosen_at = updated_at where auth_user_id is not null and photo_path is not null;
```

Apply it locally with the Supabase CLI the way earlier migrations were applied (see `scripts/` and the README).

- [ ] **Step 4: Implement it.**
  - `Person`: add `photo_chosen_at: Date | null` to `Row`, `readonly photoChosenAt: Date | null` (after `eventPhotoPromptedAt`), map it in `fromRow`, and accept `photoChosenAt?: Date` in `update` (→ `photo_chosen_at`).
  - `account.ts` PATCH: when `'photoPath' in body`, also set `fields.photoChosenAt = at`.
  - `session.ts` insert: add `photo_chosen_at` = `now()` when `photo` is non-null, else null.
  - `events.ts`: in a helper `photoRefusal(viewerId, person): string | null`, return the own-photo message when `person.id === viewerId`, the chosen message when `person.photoChosenAt !== null`, otherwise null. Use it in the upload route (replacing the `hasSignedIn` check) and the PATCH photo branch (replacing its `hasSignedIn` check). In `memberView` add `canSetPhoto: person.photoChosenAt === null`, and update the comment above `canCorrectName` so it only describes the name.
  - `src/lib/events.ts`: add `canSetPhoto: boolean` to the member type.

- [ ] **Step 5: Run the tests and check they pass.**
Run: `npx vitest run tests/server/events.test.ts tests/server/person.test.ts tests/server/schema.test.ts`
Expected: PASS. If `schema.test.ts` snapshots columns, add `photo_chosen_at` there.

- [ ] **Step 6: Commit** with the message `feat: others can set a photo until the person chooses their own`.

---

### Task 2: `photo_added` email

**Files:**
- Create: `server/email/templates/photo-added.ts`
- Modify: `server/email/templates/index.ts` (`EMAIL_KINDS`), `server/email/templates/all.ts`, `server/email/outbox.ts` (`RESPECTS_PREFERENCES`)
- Modify: `server/routes/events.ts` (PATCH photo branch: queue)
- Test: `tests/server/email-templates.test.ts`, `tests/server/email-leaks.test.ts` (`HOW` entry), `tests/server/events.test.ts`

**Interfaces:**
- Consumes: `Person.photoChosenAt`, `person.photoUrl` (Task 1).
- Produces: the email kind `'photo_added'` with payload `{ uploaderId: string }`.

- [ ] **Step 1: Write the failing tests.**
  - `events.test.ts` (in the photos block):

```ts
it('emails a signed-in person once when someone else adds their photo', async () => {
  const { alex, ben, eventId } = await christmas()
  const mails = () => sql`select payload from email_outbox where person_id = ${ben.id} and kind = 'photo_added'`
  await call(alex, 'PATCH', `/events/${eventId}/members/${ben.id}`, { photoPath: await uploadFor(alex, eventId, ben.id) })
  expect(await mails()).toEqual([{ payload: { uploaderId: alex.id } }])
  await call(alex, 'PATCH', `/events/${eventId}/members/${ben.id}`, { photoPath: null })
  await call(alex, 'PATCH', `/events/${eventId}/members/${ben.id}`, { photoPath: await uploadFor(alex, eventId, ben.id) })
  expect(await mails()).toHaveLength(1)
})

it('sends no photo email to someone who has never signed in', async () => {
  const { ben, eventId, zoeId } = await christmas()
  await call(ben, 'PATCH', `/events/${eventId}/members/${zoeId}`, { photoPath: await uploadFor(ben, eventId, zoeId) })
  expect(await sql`select 1 from email_outbox where person_id = ${zoeId} and kind = 'photo_added'`).toHaveLength(0)
})
```

  - `email-templates.test.ts`, a new `describe('photo added email')`. With a person whose photo was set by Alex: the subject is `Alex added a photo of you on Under Wraps`; the html contains the photo URL and a sign-in link whose `next` is `/settings`; the text has the same link. `render` throws `Withheld` when the person's `photo_path` is null, and when `photo_chosen_at` is set.
  - `email-leaks.test.ts` `HOW`: `photo_added: (w) => [{ label: 'photo added', kind: 'photo_added', payload: { uploaderId: w.people.alex.id } }]`.

- [ ] **Step 2: Run the tests and check they fail.**
Run: `npx vitest run tests/server/email-templates.test.ts tests/server/email-leaks.test.ts tests/server/events.test.ts -t "photo"`
Expected: FAIL (unknown kind, no outbox rows).

- [ ] **Step 3: Implement it.**
  - Add `'photo_added'` to `EMAIL_KINDS` and to `RESPECTS_PREFERENCES`, and import `./photo-added.js` in `all.ts`.
  - `photo-added.ts`: `registerTemplate('photo_added', …)`. Throw `MalformedPayload` on a bad `uploaderId`. Load the recipient `Person`, and throw `Withheld` if they have no `photoPath` or have `photoChosenAt` set. Build the email in the style of `invitation.ts`, from `heading`, `photo(person.photoUrl, 'Your photo')`, a `paragraph` saying anyone on their events can see it and they can keep, change or remove it, `button('Change or remove it', await linkFor(recipient, '/settings', now))`, and a `footer` naming the uploader. Use `systemFrom('notifications')`, the subject from Global Constraints, and `headerSet({ 'Message-ID': newMessageId(), 'Auto-Submitted': 'auto-generated' })`.
  - `events.ts` PATCH photo branch: after `person.update`, when `photoPath !== null && person.hasSignedIn`, call `ctx.queueEmail({ personId: person.id, kind: 'photo_added', dedupeKey: \`photo_added:${person.id}\`, payload: { uploaderId: viewer.id }, sendNow: true })`. The outbox's `on conflict (dedupe_key) do nothing` makes it once only.

- [ ] **Step 4: Run the tests and check they pass.**
Run: `npx vitest run tests/server`
Expected: all PASS.

- [ ] **Step 5: Commit** with the message `feat: email someone once when another person adds their photo`.

---

### Task 3: People panel uses `canSetPhoto`

**Files:**
- Modify: `src/components/PeoplePanel.tsx:115-120` (menu items), `~:270` (dialog note)
- Test: `tests/e2e/event.spec.ts` (next to `'anyone taking part adds, changes and removes the photo of a child who never signs in'`)

**Interfaces:**
- Consumes: `member.canSetPhoto` (Task 1), `viewerId` (already in scope as `isSelf`).

- [ ] **Step 1: Write the failing e2e test** `'anyone taking part adds a photo for a signed-in member who has none, until they choose their own'`.
Seed `christmas` and `quiet(alex)`. Mark Raj as signed in with no photo (`update people set auth_user_id = ${randomUUID()}, photo_path = null, photo_chosen_at = null`, as `email-problem.spec.ts` does). As Alex, open the People panel. `More actions for Raj` shows `Add photo` and no `Edit name`; the `Add a photo of Raj` dialog shows the note text from Global Constraints. Save `PNG_FILE`, and Raj's row img src matches `/avatars/<rajId>/`. Then set `photo_chosen_at = now()` for Raj in SQL and reload: the menu has no `Add photo`, `Change photo` or `Remove photo` items for Raj. Alex's own row has no photo items.

- [ ] **Step 2: Run it and check it fails.**
Run: `npx playwright test tests/e2e/event.spec.ts -g "signed-in member who has none"` (only when ports 3100/3101 are free)
Expected: FAIL (no `Add photo` item for Raj).

- [ ] **Step 3: Implement it.** Split the menu block: `Edit name` stays under `m.canCorrectName`, and the photo items go under `m.canSetPhoto && !isSelf`. Update the code comment and replace the dialog's `<p>` with the constraint text.

- [ ] **Step 4: Run the event e2e suite and check it passes.**
Run: `npx playwright test tests/e2e/event.spec.ts`
Expected: PASS, including the existing Theo test.

- [ ] **Step 5: Commit** with the message `feat: offer Add photo for signed-in members without one`.
