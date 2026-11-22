# Under Wraps Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build Under Wraps, a group gifting web app where a recipient can't see what's being planned for them, with email as a full way to take part.

**Architecture:** A Vite/React static frontend talks only to one Hono API on Vercel. The API reads and writes Postgres (Supabase) directly, and every read of gift data passes through one pure visibility policy. Each mutation runs in a transaction that records activity and queues email, then sends contentless live-update signals over Supabase Realtime Broadcast after commit.

**Tech Stack:** TypeScript, Node 22, React 18, Vite, React Router, TanStack Query, dnd-kit, Hono, postgres.js, Zod, Supabase (Postgres, Auth, Storage, Realtime), Resend, `email-reply-parser`, Vitest, Playwright, GitHub Actions, Vercel.

**Spec:** [docs/superpowers/specs/2026-11-04-under-wraps-design.md](../specs/2026-11-04-under-wraps-design.md). Read it before each task. It holds the exact product copy, which this plan doesn't repeat. Visual reference is in `docs/design/mockups/` (open the live set at the [mockups artifact](https://claude.ai/artifact/3EfwQq2f55GFhFE7BoqXsT)), and the wrapping paper art is in `docs/design/paper/`.

## Global Constraints

- The secrecy table in the spec is law. If a task appears to conflict with it, stop and ask.
- Only `server/policy/visibility.ts` decides who can see what. Routes, emails, jobs and signals all call it.
- The browser never queries app tables. Its Supabase client is used only for auth and Realtime. RLS is enabled with no policies on every app table.
- Hidden and nonexistent items return an identical 404: same status, same body.
- Live-update signals carry only `{ eventId, ideaId? }`, never content.
- Comment bodies are stored as plain text and rendered escaped. Links get `rel="noopener nofollow"`.
- Primary keys are random UUIDs.
- The domain comes from `APP_URL` and `MAIL_DOMAIN`. Don't hard-code it.
- Environments are flat, with no `NODE_ENV` branching. `.env` and `.env.test` are committed with local credentials. Production values live only in Vercel.
- All clocks are injectable (`now: Date` parameter) in server logic.
- Copy: sentence case, plain verbs, no all-caps labels. One secrecy message per section or page, with no big red warnings.
- UI: WCAG AA contrast, 44px touch targets, keyboard-operable, works at 360px wide with no horizontal scroll.
- Colors and fonts come from the spec's token table, defined once in `src/styles/tokens.css`.
- Work on branches through PRs. Never commit to main. Every commit message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

Likely to bite real people, and each has a test in the owning task:

1. **Shared device, different person's email link.** Ruth's link opens where Priya is signed in. The switch must clear all cached data, or Priya's view could mix with Ruth's (Task 15).
2. **A page left open while someone's role changes.** A person made a recipient must lose access on the next fetch, and cached hidden data must go away (Tasks 12, 15).
3. **Real email replies.** HTML-only bodies, addresses with different capitalization, and replies with only quoted text must behave sensibly (Task 19).
4. **Odd idea titles.** Line breaks in a title must not inject email headers, and a 200-character title must fit a phone screen (Tasks 7, 17, 13).
5. **Acting on something just deleted.** Commenting on or deciding an idea deleted moments ago gets the standard 404 and keeps the person's draft (Tasks 8, 14).

## File Structure

```
api/[...route].ts            Vercel entry; mounts server/app.ts
server/
  app.ts                     Hono app, error handling, route mounting
  dev.ts                     Local API server on :3001
  env.ts                     Zod-validated environment
  db.ts                      postgres.js client, withTx()
  mutate.ts                  Transaction wrapper: activity, outbox, signals
  policy/visibility.ts       PURE secrecy rules
  calendar/dates.ts          Recurrence rules, next date
  calendar/occasions.ts      Known occasions and suggestions
  models/                    One class per table (see Task 3)
  auth/session.ts            Bearer token to Person
  auth/links.ts              Long-lived and single-use email links
  routes/                    One file per resource
  email/mailer.ts            Mailer interface; Resend and file drivers
  email/outbox.ts            Queue, flush, retry
  email/templates/           One file per email type (HTML and text)
  email/inbound.ts           Reply processing pipeline
  email/parse-reply.ts       Quote and signature stripping
  email/digest.ts            Digest assembly
  realtime/signal.ts         Broadcast sender
  jobs/                      outbox, digests, reminders, rollover
src/
  main.tsx, router.tsx
  lib/api.ts, lib/session.ts, lib/live.ts
  styles/tokens.css
  components/                Avatar, DecisionPill, Paper, Composer, ...
  pages/                     Home, CreateEvent, Event, Idea, Settings, ...
public/paper/*.svg           Copied from docs/design/paper
supabase/migrations/         Infrastructure as code, including RLS and storage
tests/server/, tests/e2e/
.github/workflows/test.yml
```

**A note on the active record pattern:** models are one class per table with static finders and instance mutations, but they don't use `EventEmitter` for side effects. A serverless function can freeze before an asynchronous listener finishes, so `mutate()` (Task 4) collects side effects and runs them explicitly.

---

## Milestone 1: Foundation

### Task 1: Scaffold, environments and CI

**Files:**
- Create: `package.json`, `tsconfig.json`, `api/tsconfig.json`, `vite.config.ts`, `vitest.config.ts`, `playwright.config.ts`, `vercel.json`, `.gitignore`, `.env`, `.env.test`, `index.html`, `src/main.tsx`, `server/app.ts`, `server/dev.ts`, `server/env.ts`, `server/db.ts`, `api/[...route].ts`, `supabase/config.toml`, `scripts/setup-test-db.ts`, `.github/workflows/test.yml`
- Test: `tests/server/health.test.ts`

**Interfaces:**
- Produces: `app` (Hono) from `server/app.ts`; `sql` and `withTx<T>(fn: (tx: Sql) => Promise<T>): Promise<T>` from `server/db.ts`; `env` from `server/env.ts`.

- [ ] **Step 1: Write the failing test.** `GET /api/health` via `app.request` returns 200 with `{ ok: true }`. A second test asserts `select current_schema()` through `sql` returns `test`.
- [ ] **Step 2: Run `npx vitest run tests/server/health.test.ts`.** Expected: FAIL, modules missing.
- [ ] **Step 3: Implement the scaffold.**
  - Scripts: `dev` (vite on :3000 proxying `/api` to :3001), `dev:api` (`tsx watch server/dev.ts`), `test` (`env-cmd -f .env.test` running `scripts/setup-test-db.ts` then vitest), `test:e2e`, `typecheck`.
  - `db.ts`: postgres.js with `prepare: false` (for the pooler) and `search_path` from `DB_SCHEMA`.
  - `setup-test-db.ts`: drops and recreates schema `test`, then runs each migration with `search_path=test`. So migrations must not qualify app tables with `public.`.
  - `.env` and `.env.test` hold the local Supabase CLI's values. `.env.test` also sets `DB_SCHEMA=test` and `MAIL_DRIVER=file`.
  - `api/tsconfig.json` uses CommonJS, per the `vercel-supabase-stack` skill.
- [ ] **Step 4: Run the tests with local Supabase running.** Expected: PASS. Confirm `npm run typecheck` passes.
- [ ] **Step 5: Add CI.** On PRs to main: `supabase start`, `npm ci`, `npm test`, `npm run typecheck`, then e2e once it exists, with `supabase stop` under `if: always()` and artifact upload on failure.
- [ ] **Step 6: Commit.** `chore: scaffold app, environments and CI`

### Task 2: The secrecy policy

**Files:**
- Create: `server/policy/visibility.ts`
- Test: `tests/server/visibility.test.ts`

**Interfaces:**
- Produces, all pure:

```ts
type IdeaFacts = { recipientId: string; suggestedBy: string; recipientActive: boolean };
type IdeaAccess = 'group' | 'own' | 'none';
ideaAccess(viewerId: string, idea: IdeaFacts): IdeaAccess
canSeeComment(viewerId: string, idea: IdeaFacts, authorId: string): boolean
canComment(viewerId: string, idea: IdeaFacts): boolean
canDecide(viewerId: string, idea: IdeaFacts): boolean
canReorderGroup(viewerId: string, recipientId: string): boolean
canTag(authorId: string, tagged: {id: string; participates: boolean}, idea: IdeaFacts): boolean
canRename(viewerId: string, idea: IdeaFacts): boolean
canWithdraw(viewerId: string, idea: IdeaFacts): boolean
canDelete(viewerId: string, idea: IdeaFacts, eventCreatorId: string): boolean

type ChangeKind = 'idea_added' | 'comment_added' | 'comment_changed' | 'decided'
  | 'group_reordered' | 'recipient_reordered' | 'renamed' | 'withdrawn'
  | 'deleted' | 'members_changed' | 'event_changed';
signalsRecipient(kind: ChangeKind, idea: IdeaFacts | null, actorId: string): 'all' | 'not_recipient' | 'recipient_only'
```

- [ ] **Step 1: Write the failing tests** as a table-driven matrix, with V=viewer, R=recipient, O=other:

| Function | Other's idea | Own idea |
|---|---|---|
| `ideaAccess(O)` | `group` | `group` |
| `ideaAccess(R)` | `none` | `own` |
| `canSeeComment(O, author O2)` | true | true |
| `canSeeComment(O, author R)` | n/a | true |
| `canSeeComment(R, author R)` | n/a | true |
| `canSeeComment(R, author O)` | false | false |
| `canComment(O)` | true | true |
| `canComment(R)` | false | true |
| `canDecide(R)` | false | false |
| `canRename(R)` | false | true |
| `canRename(O)` | true | false |
| `canWithdraw(R)` / `(O)` | false / false | true / false |
| `canDelete(R)` | false | true |
| `canDelete(suggester O)` | true | n/a |
| `canDelete(creator O)` | true | false |

  Also: `recipientActive: false` gives `none` for everyone. And a `signalsRecipient` table: other's `idea_added`, `comment_added`, `decided` and `renamed` give `not_recipient`; own-idea `idea_added`, R's note, `renamed`, `withdrawn` and `deleted` give `all`; O's comment on an own idea and `decided` on an own idea give `not_recipient`; `renamed` and `deleted` on another's idea give `not_recipient`; `group_reordered` gives `not_recipient`; `recipient_reordered` gives `recipient_only`; `members_changed` gives `all`.

- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** as pure functions with no imports from the rest of the app.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat: add secrecy policy`

### Task 3: Schema and core models

**Files:**
- Create: `supabase/migrations/0001_schema.sql`, `0002_rls.sql`, `0003_realtime_policy.sql`, `0004_storage.sql`, `server/models/person.ts`, `event.ts`, `member.ts`, `occurrence.ts`, `tests/server/helpers/fixtures.ts`
- Test: `tests/server/schema.test.ts`, `tests/server/person.test.ts`

**Interfaces:**
- Produces:
  - `Person.get(id)`, `Person.findByEmail(email)`, `Person.findByAuthUser(id)`, `Person.ensure({name, email}, tx)`, `person.mergeInto(target, tx)`.
  - `Member.forEvent(eventId, tx?)`, `Member.get(eventId, personId, tx?)`, `member.isParticipant` (participates and not removed).
  - Fixtures: `christmasFixture()`, `birthdayFixture()` and `mothersDayFixture()`, built from the three examples in the requirements. Each returns named people and ideas.

- [ ] **Step 1: Write the failing tests.**
  - Every table in the spec's data model exists with its listed columns. `ideas` has `withdrawn_at` and no `deleted_at`. Deleting an idea cascades to comments, images, tags, subscriptions, givers and activity, and sets `reply_tokens.idea_id` to null.
  - `people.email` is unique ignoring case: inserting `Ruth@x.com` and `ruth@x.com` fails.
  - An `event_members` row with both toggles false is rejected by a check constraint.
  - RLS: the anon key can't select from any app table in the `public` schema.
  - Realtime: as user A, joining `user:<B>` fails. Run this test against local Realtime, with public access disabled in `config.toml`.
  - `person.mergeInto(target)` moves memberships, ideas, comments, givers and subscriptions, and drops any subscription the merged person now can't see as a recipient.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Write the migrations and models.**
  - Unqualified app table names, per Task 1.
  - `0003`: drop-if-exists, then `create policy ... on realtime.messages for select to authenticated using (realtime.topic() = 'user:' || auth.uid()::text and extension = 'broadcast')`. No insert policy.
  - `0004`: a private `comment-images` bucket.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat: add schema, security policies and core models`

### Task 4: The mutation wrapper

**Files:**
- Create: `server/mutate.ts`, `server/realtime/signal.ts`, `server/email/mailer.ts`, `server/email/outbox.ts`
- Test: `tests/server/mutate.test.ts`

**Interfaces:**
- Produces:

```ts
mutate<T>(fn: (ctx: MutationCtx) => Promise<T>): Promise<T>
type MutationCtx = {
  tx: Sql; now: Date;
  log(a: {eventId: string; ideaId?: string; actorId: string; kind: string; details?: object}): Promise<void>;
  queueEmail(e: {personId: string; kind: EmailKind; dedupeKey: string; payload: object; sendNow?: boolean}): Promise<void>;
  signal(s: {eventId: string; ideaId?: string; kind: ChangeKind; idea: IdeaFacts | null; actorId: string}): void;
};
mailer.send(m: {to: string; from: string; replyTo?: string; subject: string; html: string; text: string; headers?: Record<string,string>}): Promise<{id: string}>
setSignalerForTest(fn), readTestMail(): SentMail[], clearTestMail()
```

- `MAIL_DRIVER=resend` uses the Resend SDK. `MAIL_DRIVER=file` appends JSON to `MAIL_FILE_DIR`.

- [ ] **Step 1: Write the failing tests.**
  - If `fn` throws, activity and outbox rows roll back and no signal or email goes out.
  - On success, `sendNow` emails send after commit and `sent_at` is set.
  - A failed send leaves `sent_at` null, increments `attempts` and doesn't fail the mutation.
  - A signal for `decided` on an idea reaches all participants with auth users except the recipient, on `user:<authUserId>`, with a payload of exactly `{eventId, ideaId}`.
  - People with no auth user get no signal, and signals failing don't fail the mutation.
  - Queuing a duplicate `dedupeKey` is a no-op.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Signals use `channel.httpSend` or the Broadcast REST API with `private=true` and the service key. Post-commit work is awaited with a 2-second cap. `flushOutbox(limit, now)` rechecks each email via a per-kind `stillVisible` function before sending, and drops it if the check fails.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat: add mutation wrapper with outbox and signals`

---

## Milestone 2: Accounts

### Task 5: Sign-in, email links and account changes

**Files:**
- Create: `server/auth/session.ts`, `server/auth/links.ts`, `server/models/login-token.ts`, `server/routes/auth.ts`, `server/routes/account.ts`, `server/email/templates/sign-in.ts`
- Test: `tests/server/auth.test.ts`

**Interfaces:**
- Produces:
  - `requireViewer(c): Promise<Person>` middleware. It verifies the bearer token and maps it to a Person, creating one on first direct signup.
  - `linkFor(personId, path, now): Promise<string>` returns `${APP_URL}/l/<token>?next=<path>`, with a 30-day expiry. Every later email template uses this.
  - Routes:
    - `POST /api/auth/exchange {token}` returns `{access_token, refresh_token, next}`, or 410 `{expired: true}`, or 404.
    - `POST /api/auth/resend {token}` emails a new link to the token's owner.
    - `POST /api/auth/request-link {email}` always returns 200.
    - `POST /api/account/sensitive-link` emails a 15-minute single-use link.
    - `POST /api/account/email`, `POST /api/account/password` and `DELETE /api/account` each need `{sensitiveToken}`.
    - `GET/PATCH /api/account` for name, photo and email preferences.

- [ ] **Step 1: Write the failing tests.**
  - A token works on day 29 and repeatedly. On day 31, exchange returns 410.
  - Only a hash is stored in `login_tokens`.
  - `resend` with an expired token mails its owner and accepts no address input.
  - `request-link` returns an identical body for known and unknown addresses, and is rate limited per address and IP.
  - Exchange creates the auth user on a person's first use and sets `auth_user_id`.
  - A sensitive token is rejected after 15 minutes and on second use. An email-link token isn't accepted as a sensitive token.
  - Changing the email updates `people` and the auth user. A taken address returns a clear error.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Exchange calls `auth.admin.generateLink({type: 'magiclink', email})` then `verifyOtp({token_hash, type: 'email'})`. Password and Google sign-in happen in the browser with supabase-js. Account deletion anonymizes the person, keeps comments under "Former member," and passes `events.creator_id` to the earliest-added remaining participant.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat: add sign-in links and account management`

---

## Milestone 3: Events, ideas and decisions (API)

### Task 6: Events, people and recurrence dates

**Files:**
- Create: `server/calendar/dates.ts`, `server/calendar/occasions.ts`, `server/routes/events.ts`, `server/routes/people.ts`
- Test: `tests/server/dates.test.ts`, `tests/server/events.test.ts`

**Interfaces:**
- Produces:
  - `nextDate(rule: Recurrence, after: string): string`, where `Recurrence` is `{type:'none'} | {type:'fixed', month, day} | {type:'nth_weekday', month, weekday, n}`.
  - `OCCASIONS`, `suggestOccasions(existingKinds, today)`.
  - Routes: `GET /api/events?scope=upcoming|past`, `POST /api/events`, `GET/PATCH/DELETE /api/events/:id`, `POST /api/events/:id/members`, `PATCH/DELETE /api/events/:id/members/:personId`, `GET /api/contacts`, `GET /api/suggestions`.

- [ ] **Step 1: Write the failing tests.**
  - `nextDate` for Mother's Day after 2026-11-04 is `2027-05-09`; Father's Day after 2026-11-04 is `2027-06-20`; Christmas after 2026-12-25 is `2027-12-25`; Feb 29 in 2027 gives `2027-02-28`.
  - `suggestOccasions` returns occasions in the next 3 months, excluding existing ones, or the single next one if none are that close.
  - Creating an event adds the creator as a participant, creates the first occurrence, and queues one invitation for each other participant, not for gifts-only people.
  - Only the creator can delete an event, remove a person or turn off someone else's `participates`. A person can turn off their own.
  - A non-participant recipient can't reach any route. Non-members get 404.
  - Adding an email already held by an account merges a gifts-only person (using `mergeInto`) and returns the account's name.
  - Inviting beyond 50 people per day returns 429. New signups must have confirmed email before inviting.
  - Contacts only returns people the viewer shares an event with.
  - `GET /api/events` includes no idea counts or last-activity fields.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Membership changes call `ctx.signal({kind:'members_changed'})`. Invitations are queued with `sendNow`, using a stub template replaced in Task 17.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat: add events, people and recurrence dates`

### Task 7: Ideas, reordering and event view

**Files:**
- Create: `server/models/idea.ts`, `server/routes/ideas.ts`
- Test: `tests/server/ideas.test.ts`

**Interfaces:**
- Produces:

```ts
type GroupIdeaView = { id; title; recipientId; suggestedBy; isOwn: boolean; commentCount: number;
  decision: 'considering'|'yes'|'no'; givers: PersonRef[]; withdrawn: boolean; sunk: boolean };
type PersonRef = { id; name; photoUrl: string | null };
type OwnIdeaView = { id; title; withdrawn: boolean };  // No other fields, ever.
Idea.eventView(viewer: Person, occurrenceId): Promise<{ wishList: OwnIdeaView[] | null;
  recipients: { person: PersonRef; ideas: GroupIdeaView[] }[] }>
Idea.visible(viewer: Person, id): Promise<{access:'group', idea: GroupIdeaView} | {access:'own', idea: OwnIdeaView} | null>
```

  Routes: `GET /api/occurrences/:id/view`, `POST /api/occurrences/:id/ideas {recipientId,title}`, `PATCH /api/ideas/:id {title}`, `POST /api/ideas/:id/move {beforeId?, afterId?}`.

- [ ] **Step 1: Write the failing tests.**
  - Using all three fixtures, each person's view has exactly the ideas in the spec's table, and the viewer never appears in `recipients`.
  - Assert on `JSON.stringify` of each recipient's response: it contains no hidden title and no key named `decision`, `givers` or `commentCount` in `wishList`.
  - The response for a hidden idea, for a random UUID and for a non-member are byte-identical 404s.
  - Sunk ideas (`no` or withdrawn) sort after active ones. Reversing returns the idea to its earlier position.
  - A recipient's reorder changes only `recipient_position`. A group reorder doesn't change the recipient's order.
  - Two simultaneous moves both succeed. Positions stay distinct.
  - Titles are trimmed, line breaks become spaces, and blank or over-200-character titles return 400.
  - `email_subject` is set once and survives a rename.
  - The suggester is auto-subscribed unless they're the recipient.
  - After `gets_gifts` is turned off, that person's ideas vanish from everyone's view. Turning it on restores them.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** using `ideaAccess` for all filtering. `group_position` and `recipient_position` are `double precision` midpoints, with a rebalance if a gap falls below `1e-9`. `recipient_position` is set on own ideas only.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat: add ideas, ordering and viewer-shaped event view`

### Task 8: Decisions, change of mind and delete

**Files:**
- Modify: `server/models/idea.ts`, `server/routes/ideas.ts`
- Test: `tests/server/idea-lifecycle.test.ts`

**Interfaces:**
- Produces routes: `PUT /api/ideas/:id/decision {decision, giverIds}`, `POST /api/ideas/:id/withdraw`, `POST /api/ideas/:id/restore`, `DELETE /api/ideas/:id`.

- [ ] **Step 1: Write the failing tests.**
  - R gets the standard 404 on `decision` for every idea, including their own, not 403.
  - Moving away from `yes` clears givers. Givers must be participants other than R.
  - Withdraw: R only. Sets `withdrawn_at`, keeps the decision and thread, logs activity, and queues a `change_of_mind` email for subscribers and givers, excluding R. Restore clears it and also notifies.
  - R's view after withdraw shows `withdrawn: true` and nothing else new. Others see the tag.
  - Delete by R on an own "yes" idea removes it and all dependents, and removes storage objects. It queues a `deleted_gift` email to givers, containing the title and excluding the deleter.
  - Delete of another's idea: suggester or creator only.
  - Queued comment emails for a deleted idea are dropped at flush.
  - A decision, comment or move on a just-deleted idea returns the standard 404.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat: add decisions, change of mind and delete`

### Task 9: Comments, tags and photos

**Files:**
- Create: `server/models/comment.ts`, `server/models/subscription.ts`, `server/routes/comments.ts`
- Test: `tests/server/comments.test.ts`

**Interfaces:**
- Produces:
  - `Comment.visibleFor(viewer, ideaId): Promise<{notes: CommentView[]; comments: CommentView[]}>`, where `comments` is empty for R.
  - `Comment.post(ctx, {idea, author, body, imagePaths, taggedIds, source, emailMessageId?})`, shared by the web route and inbound email.
  - `Subscription.on(ctx, ideaId, personId)`, `.off(...)`, `.isOn(...)`, `.autoSubscribe(...)`. A person who has opted out isn't re-subscribed by commenting.
  - `audienceFor(idea, excludeIds): Person[]`.
  - Routes: `GET/POST /api/ideas/:id/comments`, `PATCH/DELETE /api/comments/:id`, `POST /api/uploads` (returns a signed upload URL), `GET /api/ideas/:id/taggable`, `PUT /api/ideas/:id/subscription`.

- [ ] **Step 1: Write the failing tests.**
  - Comments on an own idea are split into notes (author is R) and comments. R gets only notes. Others get both.
  - R posting on an own idea stores a note. R posting on another's idea gets a 404.
  - `taggable` for an others' thread marks the recipient `{blocked: true}`. Tagging them through the API returns 400.
  - A tagged person is subscribed and emailed. An author opted out of email isn't sent anything.
  - Bodies with `<script>` round-trip as plain text.
  - Uploads accept only JPEG, PNG, WebP and GIF up to 10 MB. Signed read URLs are only issued after `canSeeComment`.
  - Edit and delete are author-only.
  - A comment notification reaches subscribers only, never the author or R, and its `dedupeKey` is `comment:<commentId>:<personId>`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat: add comments, tags and photos`

### Task 10: API secrecy sweep

**Files:**
- Test: `tests/server/secrecy-sweep.test.ts`

**Interfaces:**
- Consumes: all routes and fixtures so far.

- [ ] **Step 1: Write the test.** Seed `christmasFixture` with unique marker strings in every hidden title and comment. For each recipient, call every GET route as that person and assert that no response body contains a marker hidden from them. Also compare the event list and event view responses before and after hidden activity, and assert they're identical. Keep a list of GET routes in the test, plus a check that fails if `app.routes` contains a GET route not on the list, so future routes must join the sweep.
- [ ] **Step 2: Run.** Expected: PASS. Any failure is a real leak: fix it where it occurs.
- [ ] **Step 3: Commit.** `test: add API secrecy sweep`

---

## Milestone 4: Web app

UI tasks follow the mockups in `docs/design/mockups/` (the `Color*` files) and the spec's Screens section. Copy any wording from the spec.

### Task 11: App shell, design tokens and sign-in screens

**Files:**
- Create: `src/router.tsx`, `src/lib/api.ts`, `src/lib/session.ts`, `src/styles/tokens.css`, `src/components/{Avatar,Paper,Button,NotFound}.tsx`, `src/pages/{SignIn,Signup,EmailLink}.tsx`, `public/paper/*`
- Test: `tests/e2e/sign-in.spec.ts`, `tests/e2e/helpers.ts`

**Interfaces:**
- Produces:
  - `api<T>(path, init?)`, which throws `ApiError{status}`.
  - `useSession()`.
  - `Avatar({person, size})`, which falls back to an illustrated avatar with a color derived from the person's ID.
  - `Paper({pattern, ribbon, children})`.
  - E2E helpers: `seed(fixtureName)`, `signInAs(page, person)`, `lastEmailTo(address)`.

- [ ] **Step 1: Write the failing test.**
  - Opening an emailed `/l/<token>?next=/events/x` signs the person in and lands on that page.
  - An expired link shows the spec's copy, and its button sends a new link without asking for an address.
  - Password sign-in works. Direct signup asks for a name and offers an optional photo.
  - Every route unknown to the app shows `NotFound`.
- [ ] **Step 2: Run `npx playwright test tests/e2e/sign-in.spec.ts`.** Expected: FAIL.
- [ ] **Step 3: Implement.** `EmailLink` calls exchange from JavaScript, so a mail scanner fetching the page does nothing. Load Bricolage Grotesque and Figtree. Add Google sign-in (configured in `supabase/config.toml`).
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat: add app shell, design tokens and sign-in`

### Task 12: Home and create event

**Files:**
- Create: `src/pages/Home.tsx`, `src/pages/PastEvents.tsx`, `src/pages/CreateEvent.tsx`, `src/components/PeopleList.tsx`
- Test: `tests/e2e/create-event.spec.ts`

**Interfaces:**
- Consumes: event and suggestion routes (Task 6).
- Produces: `PeopleList`, reused for "Invite someone" on the event page.

- [ ] **Step 1: Write the failing test.**
  - Pick Christmas: the date and recurrence fill in. Add a person with an email and a gifts-only person. Create. The event appears on Home, and an invitation goes only to the emailed participant.
  - Typing a duplicate name shows the spec's warning. The shared-address warning sits by the email field.
  - A new user sees the first-event invitation rather than an empty list. Suggestions appear and exclude events the user has.
  - Creating an event prompts once for a photo if the person has none, with Skip. Choosing a birthday's recipient uses their photo as the event image.
  - A person made a recipient mid-session (via a second page) gets a fresh view on next fetch that contains no hidden data for them.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** to match `ColorHome.dc.html`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat: add home and event creation`

### Task 13: Event page

**Files:**
- Create: `src/pages/Event.tsx`, `src/components/{WishList,RecipientCard,IdeaRow,DecisionPill,InlineAdd,DeleteIdeaDialog}.tsx`
- Test: `tests/e2e/event.spec.ts`

**Interfaces:**
- Consumes: `/api/occurrences/:id/view`, idea routes.
- Produces: `DeleteIdeaDialog({variant: 'recipient'|'group', ideaId, onDeleted})`, reused by the idea page. `DecisionPill`.

- [ ] **Step 1: Write the failing test,** at desktop and 360px widths:
  - As Priya: wish list first, wrapped panel present, no decision text anywhere in the list.
  - As Sam: decision pill cycles considering, yes, no. A "no" sinks with a strikethrough.
  - Pressing Enter in an inline input adds a row without a page change.
  - Drag and keyboard reorder both persist across reload.
  - "I changed my mind" and "Put it back" work, and others see the tag.
  - The delete dialog shows the right wording for each variant.
  - A 200-character title doesn't cause horizontal scroll at 360px.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** to match `ColorEvent.dc.html`, using dnd-kit with its keyboard sensor. Put the "I changed my mind" action on wish list rows and delete in a menu, as the mockups don't yet show them.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat: add event page`

### Task 14: Idea page and composer

**Files:**
- Create: `src/pages/Idea.tsx`, `src/components/{Composer,CommentBubble,MentionMenu,DecisionPanel}.tsx`, `src/lib/linkify.ts`
- Test: `tests/e2e/idea.spec.ts`

**Interfaces:**
- Consumes: Tasks 8 and 9 routes; `DeleteIdeaDialog`.

- [ ] **Step 1: Write the failing test.**
  - As Sam on Priya's own idea: one pink explainer, notes above comments, decision panel with giver chips.
  - As Priya on the same idea: title, notes, note box, rename, "I changed my mind," delete. Assert no text "Comments," "Decision" or "Email me" is present.
  - As Priya on a hidden idea URL: the standard not found page.
  - Typing `@Pri` shows Priya struck through with the spec's explanation, and selecting isn't possible. `@Ru` selects Ruth.
  - Links in comments are clickable with `rel` set, and `<b>` shows literally.
  - Posting a photo shows it in the thread.
  - If the idea is deleted while drafting, Post shows "This idea was deleted" and the draft text stays visible.
  - After a first comment or first idea, the photo prompt shows once. After Skip, it doesn't return.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** to match `ColorIdea.dc.html`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat: add idea page and composer`

### Task 15: Live updates in the browser

**Files:**
- Create: `src/lib/live.ts`
- Modify: `src/lib/session.ts`, pages as needed
- Test: `tests/e2e/live.spec.ts`

**Interfaces:**
- Consumes: `user:<authUserId>` channel.
- Produces: `useLiveUpdates()`, mounted once in the shell. Query keys: `['event', eventId]` and `['idea', ideaId]`.

- [ ] **Step 1: Write the failing test** with two browser contexts:
  - Sam comments, and Ruth's open idea page shows it without a reload, while Ruth's half-typed draft is untouched.
  - Sam decides an idea for Priya. Assert Priya's page receives no WebSocket broadcast (record frames via Playwright) and makes no refetch. Do the same for a comment on Priya's own idea.
  - Priya's own note appears live for Sam.
  - Disconnecting and reconnecting, or refocusing a tab, picks up missed changes.
  - During a drag, an incoming update waits until drop.
  - **Shared device:** with Priya signed in and pages cached, opening Ruth's email link clears the TanStack Query cache and shows the switch notice. Assert no Priya-scoped request result is rendered as Ruth, nor the reverse.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** A signal invalidates matching query keys. Use `refetchOnWindowFocus` and `refetchOnReconnect`. Keep composer state local so a refetch can't touch it. Clear the query cache on any change of signed-in user.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat: add live updates`

### Task 16: Settings and email preference pages

**Files:**
- Create: `src/pages/Settings.tsx`, `src/pages/Unsubscribe.tsx`, `server/routes/unsubscribe.ts`
- Test: `tests/e2e/settings.spec.ts`, `tests/server/unsubscribe.test.ts`

**Interfaces:**
- Produces: `unsubscribeUrl(personId, scope: {kind:'idea', ideaId} | {kind:'digest', eventId} | {kind:'all'})`. Links are signed, never expire and don't sign anyone in. `POST /api/unsubscribe` is the one-click endpoint.

- [ ] **Step 1: Write the failing tests.**
  - `GET` of an unsubscribe link changes nothing. Its page needs a button press. `POST` with `List-Unsubscribe=One-Click` takes effect.
  - An altered signature returns 404.
  - With all email off, per-event and per-idea controls are disabled with the note. Sensitive changes request the 15-minute link.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat: add settings and unsubscribe`

---

## Milestone 5: Email

### Task 17: Email templates and notifications

**Files:**
- Create: `server/email/templates/{layout,invitation,comment,change-of-mind,deleted-gift,bounce-back}.ts`, `server/models/reply-token.ts`
- Modify: `server/email/outbox.ts`
- Test: `tests/server/email-templates.test.ts`, `tests/server/email-leaks.test.ts`

**Interfaces:**
- Produces: `render(kind, payload, recipient): {subject, html, text, headers, from, replyTo}`; `ReplyToken.forPerson(personId, ideaId, tx)`.

- [ ] **Step 1: Write the failing tests.**
  - Comment email: subject equals the idea's `email_subject` even after a rename; `From` display is `Ruth via Under Wraps`; `Reply-To` is `reply+<token>@${MAIL_DOMAIN}`; `To` has one address; `References` contains `<idea-<id>@${MAIL_DOMAIN}>`; `List-Unsubscribe` and `List-Unsubscribe-Post` are present; body has the secrecy notice, full text, photos, a sign-in link and an unsubscribe link.
  - A title with `\r\nBcc: x@y.com` can't add a header.
  - HTML escapes user content. The text version has the same content.
  - Invitations vary by toggles, and a recipient's explains the wish list.
  - **Leak test:** using marked fixtures, generate every email kind for each recipient, and assert no marker hidden from them appears in any field, including headers and URLs.
  - `all_email_off` and bouncing addresses skip notifications but not sign-in links, invitations or bounce-back notes.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** with inline-styled tables, working with images off. Base the look on `docs/design/mockups/Email.dc.html`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat: add email templates and notifications`

### Task 18: Bounce and complaint handling

**Files:**
- Create: `server/routes/webhooks.ts`
- Test: `tests/server/webhooks.test.ts`

**Interfaces:**
- Produces: `POST /api/webhooks/resend`, verifying the Svix signature with `RESEND_WEBHOOK_SECRET`, and dispatching on `type`. Task 19 adds `email.received`.

- [ ] **Step 1: Write the failing tests.** A bad signature returns 401. `email.bounced` and `email.complained` set `people.email_status`. Notifications to that person stop. The event view includes `emailProblem: true` for that member, shown to participants as the spec's "Emails to Ben are bouncing" with a way to correct the address. Correcting the address resets the status.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement,** including the notice on the event page.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat: handle email bounces and complaints`

### Task 19: Reply by email

**Files:**
- Create: `server/email/inbound.ts`, `server/email/parse-reply.ts`, `tests/fixtures/replies/*.json`
- Modify: `server/routes/webhooks.ts`
- Test: `tests/server/parse-reply.test.ts`, `tests/server/inbound.test.ts`

**Interfaces:**
- Consumes: `Comment.post`, `ReplyToken`.
- Produces: `processInbound(event, deps: {fetchEmail, fetchAttachments, now})`.

- [ ] **Step 1: Write the failing tests.**
  - `parseReply` strips quotes and signatures from recorded Gmail, Outlook and Apple Mail fixtures, and handles HTML-only messages by converting to text first.
  - Each pipeline rule in the spec's "Reply by email" section, in order: unknown token is dropped; revoked token or deleted idea gets a note; duplicate `message_id` posts once; `Auto-Submitted: auto-replied` is ignored; `From` of `RUTH@Example.com` matches `ruth@example.com`; another address gets a note and nothing posts; a person no longer a participant gets a note.
  - Only-quoted text with no photo gets a note. Photos save; a small inline image under 10 KB is skipped; a PDF is skipped and mentioned in a note.
  - `@Priya` stays plain text, with no tag rows and no notifications from it.
  - Success subscribes the sender and notifies others, excluding the recipient.
  - A reply to a digest's address gets the note explaining the links.
  - The webhook returns 200 even for a rejected reply, so Resend doesn't retry it.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Fetch through Resend's Received Emails and Attachments APIs.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat: post email replies as comments`

### Task 20: Digest and reminders

**Files:**
- Create: `server/email/digest.ts`, `server/email/templates/{digest,reminder}.ts`, `server/jobs/{outbox,digests,reminders,rollover}.ts`, `server/routes/jobs.ts`
- Modify: `vercel.json`
- Test: `tests/server/digest.test.ts`, `tests/server/jobs.test.ts`

**Interfaces:**
- Consumes: `activity_log`, `nextDate`, `flushOutbox`.
- Produces: `digestFor(person, event, since, now): DigestContent | null`; `runDigests(now)`, `runReminders(now)`, `runRollover(now)`; `POST /api/jobs/:name`, protected by `CRON_SECRET`.

- [ ] **Step 1: Write the failing tests.**
  - The digest lists new ideas by recipient, new comments, decisions and changes of mind, each filtered by `ideaAccess`.
  - It leaves out comments and changes of mind the person received by email (a sent outbox row exists), and their own actions.
  - If nothing remains it returns `null`, and no email sends.
  - **Secrecy:** activity hidden from Priya doesn't change whether she gets a digest or its content.
  - Each idea has a "Reply" link to the composer, and each recipient an "Add an idea" link.
  - Running `runDigests` twice in one day sends once. Digest off or all email off skips. `last_digest_at` advances only on send.
  - Reminders send 30 days out, once, unless the occurrence was created less than 30 days before the date.
  - Rollover: the day after the date, a recurring event gets a new empty occurrence with the same people. The old one is read-only (writes return 409) and appears in past events. A one-time event just becomes past. No ideas move. Recipients stay hidden from past ideas.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Vercel crons: outbox every 5 minutes; digests, reminders and rollover daily at 14:00 UTC (9am Eastern in winter; don't adjust for daylight saving in v1).
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat: add digests, reminders and rollover`

---

## Milestone 6: Launch

### Task 21: Whole-journey test and accessibility pass

**Files:**
- Create: `tests/e2e/journey.spec.ts`, `tests/e2e/a11y.spec.ts`
- Modify: UI as needed

- [ ] **Step 1: Write the journey test,** based on the Christmas example, at phone width:
  - Sam creates the event and invites Priya and Ruth.
  - Priya follows only the emailed link, adds an own idea and a note, and changes their mind about another.
  - Ruth comments on Priya's idea and marks it "yes" from Ruth.
  - Priya's view is checked at each step to be unchanged by others' activity.
  - An email reply from Ruth becomes a comment, and the next digest is correct.
- [ ] **Step 2: Add `a11y.spec.ts`** using `@axe-core/playwright` on each screen, asserting no serious or critical violations, and a check on each screen for no horizontal scroll at 360px.
- [ ] **Step 3: Run and fix** whatever they find. Expected: PASS.
- [ ] **Step 4: Compare each screen with the mockups** at desktop and phone widths, using screenshots, and fix differences.
- [ ] **Step 5: Commit.** `test: add whole-journey and accessibility tests`

### Task 22: Production setup (needs the owner)

This task involves accounts, money and a domain, so **confirm each outward-facing step with the owner first**.

**Files:**
- Create: `docs/operations.md`

- [ ] **Step 1: Preview deploy first, on a temporary Vercel project.** Nothing has run on Vercel itself yet; `vercel build` and @vercel/node's own dispatch were only run locally against the local database. With the owner's go-ahead, set up a temporary Vercel project, separate from the real one in Step 6, with the server settings below and `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` in both its Preview and Production scopes, since a build without them fails. The temporary project uses its own webhook secret and server settings, set up for this purpose and never the real ones. Delete the temporary project afterward. Deploy a preview and confirm, before anything else: `GET /api/health` answers (with the `/api/(.*)` rewrite, so check the path reaches Hono); one job, called the way cron calls it (`GET /api/jobs/outbox` with `Authorization: Bearer CRON_SECRET`, since Vercel runs crons only on production deployments, then confirm a real cron run after Step 6); and one signed `POST /api/webhooks/resend` with the real `whsec_` secret, which also confirms the raw body on the Node runtime. Also confirm Node 22 is the project's version, the ESM build runs, and the pooler keeps `search_path`.
- [ ] **Step 2: Owner decisions needed:** the domain; the GitHub repo (the current `origin` remote has no URL, so CI has never run: everything is on one branch with no PR until the repo exists); and approval for paid Supabase, Resend and Vercel plans. The hourly-range crons and the 5-minute cron need Vercel Pro.
- [ ] **Step 3: GitHub.** Apply repo settings from the `new-project-setup` skill, requiring the CI job names from Task 1.
- [ ] **Step 4: Supabase.** Create the production project, link it, run `supabase db push`, set Auth URLs, Google OAuth and custom SMTP (Resend). Disable public Realtime access.
  - Run `supabase config push` so production has `[auth.email] enable_signup=false`, `enable_confirmations=true`, `double_confirm_changes=true` and MFA enroll off. `enable_signup=false` is a dashboard setting too, and turning it off disables Supabase email and password logins altogether, which is intended. Without it the takeover it closes comes back.
  - Check `verifyOtp`'s rate limits for calls from the server's IP.
- [ ] **Step 5: Resend.** Verify the sending subdomain, add MX records for receiving, and create webhooks for `email.received`, `email.bounced` and `email.complained`. Use the real `whsec_` secret.
- [ ] **Step 6: Vercel.** Create the project, set environment variables, connect the domain and confirm crons run.
  - **Region:** put Vercel and Supabase in the same region, or the 200ms and 400ms floors stop hiding work. Set `regions` in `vercel.json` once the Supabase region is chosen.
  - **Server settings, all required at startup:** `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_KEY`, `APP_URL`, `MAIL_DOMAIN`, `MAIL_DRIVER=resend`, `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET`, `CRON_SECRET`, `LINK_SECRET`. Leave `DB_SCHEMA` unset.
  - **`DB_POOL_MAX`:** defaults to 10 per function instance. Set it low in production (1 to 3) and use the transaction pooler, so instances don't exhaust connections.
  - **Build settings:** `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` are required in both the Preview and Production scopes, and the build fails without them. `VITE_GOOGLE_ENABLED` is optional; set it to show the Google button. Local values live only in `.env.development`.
- [ ] **Step 7: Live check.** Run the journey by hand with real Gmail, Outlook and Apple Mail accounts. Confirm threading, reply posting, delivery to the inbox, and live updates. Verify the Realtime rule by trying to join another user's channel. Treat these as release gates:
  - **Threading:** Gmail, Outlook and Apple Mail, and that Resend keeps our custom `Message-ID` and `References`.
  - **Replies:** capture real replies from Gmail, Outlook (including a non-English locale) and Apple Mail, and confirm parsing.
  - **Resend's real API shapes:** received-email and attachment responses, headers, `Authentication-Results`, and the bounce payload.
  - **Sender checks:** what Resend's `authentication` means for DKIM, where `Return-Path` comes from, `processing_failed`, and unknown DMARC on Gmail-class addresses. A null or missing result is refused, so if the field is absent in practice every reply is refused and owners would see the notes.
  - **Idempotency:** Resend's error names, and whether it stores a key on a failed first attempt. A 409 `invalid_idempotent_request` is treated as sent, so a stored failure would silently lose that mail.
  - **Time limits:** Resend's webhook timeout (Svix, perhaps 15s) against reply processing and the function's `maxDuration`.
  - **Google:** the flow has never been run. Check a Google-only user gets a `people` row.
  - **Leftover login after a lost race:** a correction that beats a sign-in leaves an unlinked login at the old address. With Google on, check whether someone holding a Google account at that address can get a session on it. If so, add a best-effort `auth.admin.deleteUser` in `linkAuthUser` before its 410, since a pending email change on that login could later link it to the person.
  - **Sockets and devices:** the real 1-hour token expiry on a live socket, and `touch-action: manipulation` on a real iPhone.
  - **Non-ASCII addresses:** try them end to end. POST /api/auth/exchange answered 500 locally because local Supabase Auth rejects the format; confirm what the hosted Auth does and that the app answers sensibly.
- [ ] **Step 8: Write `docs/operations.md`** covering env vars, restore steps and how to rerun jobs. Commit: `docs: add operations notes`.
