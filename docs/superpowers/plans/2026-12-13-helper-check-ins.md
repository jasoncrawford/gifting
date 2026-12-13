# Helper Check-ins Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The machinery that lets the helper look at an event and act: choosing when to look, giving it what a non-recipient participant sees, writing what it decides all-or-nothing, and recording every run so it can be traced. The agent itself sits behind an interface; this plan ships only a scripted fake.

**Architecture:** A new `server/helper/` module owns the check-in: `context.ts` builds what the helper may see through the secrecy policy, `agent.ts` defines the `HelperAgent` boundary, `check-in.ts` runs one check-in and commits its actions in one `mutate()` transaction as the helper. `server/jobs/helper.ts` picks events (quiet, daily, mention) and runs in its own Vercel function with a 300 s limit. Every run is a `helper_runs` row; helper posts point back to it.

**Tech Stack:** TypeScript, Hono, `postgres` (porsager), Supabase Postgres, Vitest (unit + integration projects), Vercel functions and cron.

**Spec:** `docs/superpowers/specs/2026-12-12-ai-helper-design.md` (sections 3, 4, 6, 7, 8). Shared names: `docs/superpowers/plans/2026-12-13-ai-helper-overview.md`.

**Depends on:** Plan 1 (About threads: `ideas.kind`, `IdeaFacts.kind`) and Plan 2 (helper member: `people.is_helper`, `Person.helper()`, `Person.isHelper`, helper membership, `canTag` with `isHelper`, inbound "@name" tagging the helper).

## Deviations from the overview

- **Refs, not ids, in what the agent sees.** Spec §7 says no internal ids beyond what's needed. `buildContext` keeps the overview's name and arguments but returns `CheckInContext = { view: HelperView; refs: Refs }`: `view` is the only part an agent may send to a provider, and it names people and ideas by short refs (`p1`, `i4`, `c9`). `HelperAction.recipientId` and `HelperAction.ideaId` keep the overview's field names, but their values are refs; `check-in.ts` resolves them through `refs` and drops any action whose ref is unknown.
- **Idea creation moves into the model.** Creating an idea lives in `server/routes/ideas.ts` today. Task 3 moves it to `Idea.add(ctx, input)` so the route and the helper share one path (subscription, activity log, signal).
- **Mention fast path is a hand-off, not in-process.** The 30 s API function can't host a check-in, so the comment and inbound paths call `kickHelper(commentId)`, which uses `afterResponse` to make an authorized request to the 300 s helper function (spec §4 allows "a hand-off to the job"). The job also picks up any mention that a hand-off missed.

## Global Constraints

- All secrecy decisions go through `server/policy/visibility.ts`; the context is built with the helper as viewer, never by raw queries that skip `ideaAccess` / `canSeeComment`.
- Every write goes through `mutate()` and the real models (`Idea.add`, `Comment.post`) as the helper person.
- If anything goes wrong, the event looks exactly as if the helper hadn't looked: one final transaction, no partial writes, no emails from a failed run.
- No runtime link checking or stripping (Jason's call; links are checked in evals, Plan 5).
- The helper never acts on past events or events with no upcoming occurrence.
- Quiet period ~15 minutes; job cadence every 10 minutes; daily check-ins only within 56 days (~8 weeks) of the next date.
- Runs are kept 90 days, then deleted by a scheduled job.
- Context sent to an agent: short names only; no email addresses, photos, comment images, image URLs or UUIDs.
- Kill switch: `HELPER_ENABLED` must be exactly `true`, and `ANTHROPIC_API_KEY` must be set, or no check-in runs. Tests use the fake agent through `setAgentForTest`.
- Migration first: `0018_helper_runs.sql` merges in its own PR before the rest of this plan. Supabase's GitHub integration applies migrations when they merge to main, alongside Vercel's deploy, so a migration the code needs merges in its own PR first (then check the integration's run). The feature PR lists the new env vars for Vercel.
- API keys only in env vars; the repo is public.

## Review Focus

1. **A mention whose comment is deleted before the check-in runs** → the run ends `nothing` with no reply; the job never retries it. (Task 7)
2. **The helper removed from the event while a check-in is running** → the final transaction finds it isn't a participant and writes nothing; run is `failed` with error `not a member`. (Task 6)
3. **An agent action naming a ref it was never given, or the recipient as `ideaId` target of an idea it can't see** → that action is dropped and logged in the run's `actions` as `dropped`; the others commit. (Task 6)
4. **Two job runs overlapping on the same event** (cron fires while the previous run is still going) → only one check-in per event runs at a time; the second sees a `running` row younger than the function limit and skips. (Task 7)
5. **The occasion passes between context and commit** (check-in straddles midnight New York time on the date) → `Comment.post` / `Idea.add` refuse via `Occurrence.requireOpen`; the whole run is `failed`, nothing written. (Task 6)

---

### Task 1: Migration for runs and links back to them

**Files:**
- Create: `supabase/migrations/0018_helper_runs.sql`
- Modify: `tests/server/schema.test.ts`

**Interfaces:**
- Produces: table `helper_runs`; columns `ideas.helper_run_id`, `comments.helper_run_id`, `events.helper_last_checked_at`.

- [ ] **Step 1: Write the failing test** in `tests/server/schema.test.ts`, inside `describe('tables and columns')`:

```ts
it('records helper runs and links posts to them', async () => {
  const cols = async (t: string) =>
    (await sql`select column_name from information_schema.columns where table_schema = current_schema() and table_name = ${t}`).map((r) => r.column_name)
  expect(await cols('helper_runs')).toEqual(expect.arrayContaining([
    'id', 'event_id', 'occurrence_id', 'trigger', 'mention_comment_id', 'status', 'model', 'prompt_version',
    'context', 'trace', 'actions', 'input_tokens', 'output_tokens', 'cost_usd', 'error', 'started_at', 'finished_at',
  ]))
  expect(await cols('ideas')).toContain('helper_run_id')
  expect(await cols('comments')).toContain('helper_run_id')
  expect(await cols('events')).toContain('helper_last_checked_at')
})
```

And in `describe('constraints')`: inserting a `helper_runs` row with `trigger = 'weekly'` rejects, and with `status = 'pending'` rejects.

- [ ] **Step 2: Run it to see it fail**

Run: `npm run test:integration -- tests/server/schema.test.ts`
Expected: FAIL, `helper_runs` has no columns.

- [ ] **Step 3: Write `0018_helper_runs.sql`**

`helper_runs`: `id uuid primary key default gen_random_uuid()`, `event_id uuid not null references events (id) on delete cascade`, `occurrence_id uuid not null references occurrences (id) on delete cascade`, `trigger text not null check (trigger in ('quiet','daily','mention'))`, `mention_comment_id uuid references comments (id) on delete set null`, `status text not null default 'running' check (status in ('running','done','nothing','failed','skipped'))`, `model text`, `prompt_version text`, `context jsonb`, `trace jsonb`, `actions jsonb`, `input_tokens integer not null default 0`, `output_tokens integer not null default 0`, `cost_usd numeric(10,4) not null default 0`, `error text`, `started_at timestamptz not null default now()`, `finished_at timestamptz`. Indexes: `(event_id, started_at desc)`, `(started_at)`, `(mention_comment_id) where mention_comment_id is not null`. Then `alter table ideas add column helper_run_id uuid references helper_runs (id) on delete set null`, same for `comments`, and `alter table events add column helper_last_checked_at timestamptz`. Enable RLS on `helper_runs` with no policies (server-only, like the other server tables in `0002_rls.sql`).

- [ ] **Step 4: Apply locally and run the test**

Run: `supabase migration up --local && npm run test:integration -- tests/server/schema.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add supabase/migrations/0018_helper_runs.sql tests/server/schema.test.ts
git commit -m "Add helper_runs and links from ideas and comments to their run"
```

---

### Task 2: The agent boundary, the fake, and the kill switch

**Files:**
- Create: `server/helper/types.ts`, `server/helper/agent.ts`, `server/helper/fake-agent.ts`
- Modify: `server/env.ts`
- Test: `tests/unit/helper-env.test.ts`, `tests/unit/helper-agent.test.ts`

**Interfaces:**
- Produces (`server/helper/types.ts`, exactly):
  - `type Trigger = { kind: 'quiet' | 'daily' } | { kind: 'mention'; commentId: string }`
  - `type HelperAction = { type: 'add_idea'; recipientId: string; title: string; comment?: string } | { type: 'add_comment'; ideaId: string; body: string }` (ids are refs from the context)
  - `type HelperView` (Task 4 fills it in; declare here)
  - `type Refs = { people: Map<string, string>; ideas: Map<string, string>; comments: Map<string, string> }` (ref → uuid)
  - `type CheckInContext = { view: HelperView; refs: Refs }`
  - `type CheckInInput = { context: CheckInContext; trigger: Trigger; deadline: number }`
  - `type TraceEntry = { kind: 'thinking' | 'search' | 'fetch' | 'tool_call' | 'text' | 'error' | 'refusal'; at: string; data: unknown }`; `CheckInResult.trace: TraceEntry[]` (the overview's `unknown[]`, narrowed; searches must be `{ kind: 'search', data: { query: string; results: unknown } }` so queries are auditable, spec §7)
  - `type CheckInResult = { actions: HelperAction[]; trace: TraceEntry[]; model: string; promptVersion: string; usage: { inputTokens: number; outputTokens: number; costUsd: number } }`
  - `interface HelperAgent { runCheckIn(input: CheckInInput): Promise<CheckInResult> }`
  - `class DeadlineError extends Error` — agents throw it when `deadline` passes.
- Produces (`server/helper/agent.ts`): `getAgent(): HelperAgent | null`; `setAgentForTest(agent: HelperAgent | null | undefined): void` (undefined restores the default). Plan 4 replaces the default with `ClaudeAgent`; in this plan the default is `null`.
- Produces (`server/helper/fake-agent.ts`): `class FakeAgent implements HelperAgent` with `constructor(script: (input: CheckInInput) => CheckInResult | Promise<CheckInResult>)` and `readonly calls: CheckInInput[]`; `FakeAgent.result(actions: HelperAction[], extra?: Partial<CheckInResult>): CheckInResult` (model `'fake'`, promptVersion `'test'`, zero usage).
- Produces (`env`): `HELPER_ENABLED: boolean` (true only for the string `'true'`), `ANTHROPIC_API_KEY: string` (default `''`), `HELPER_EVENT_DAILY_USD: number` (default `2`), `HELPER_DAILY_USD: number` (default `20`).

- [ ] **Step 1: Write the failing tests**

`tests/unit/helper-env.test.ts` (calls `loadEnv` with a minimal valid source plus overrides):
```ts
it('is off unless HELPER_ENABLED is exactly "true"', () => {
  expect(loadEnv(base).HELPER_ENABLED).toBe(false)
  expect(loadEnv({ ...base, HELPER_ENABLED: 'yes' }).HELPER_ENABLED).toBe(false)
  expect(loadEnv({ ...base, HELPER_ENABLED: 'true' }).HELPER_ENABLED).toBe(true)
})
it('has spend ceilings with defaults', () => {
  expect(loadEnv(base).HELPER_EVENT_DAILY_USD).toBe(2)
  expect(loadEnv(base).HELPER_DAILY_USD).toBe(20)
  expect(loadEnv({ ...base, HELPER_DAILY_USD: '5.5' }).HELPER_DAILY_USD).toBe(5.5)
  expect(() => loadEnv({ ...base, HELPER_DAILY_USD: '-1' })).toThrow(/HELPER_DAILY_USD/)
})
```
`tests/unit/helper-agent.test.ts`:
```ts
it('has no agent by default, and the test override wins', () => {
  setAgentForTest(undefined)
  expect(getAgent()).toBeNull()
  const fake = new FakeAgent(() => FakeAgent.result([]))
  setAgentForTest(fake)
  expect(getAgent()).toBe(fake)
})
it('records what the fake was asked', async () => {
  const fake = new FakeAgent(() => FakeAgent.result([{ type: 'add_comment', ideaId: 'i1', body: 'hi' }]))
  const r = await fake.runCheckIn({ context: { view: {} as never, refs: { people: new Map(), ideas: new Map(), comments: new Map() } }, trigger: { kind: 'daily' }, deadline: Date.now() + 1000 })
  expect(r.actions).toHaveLength(1)
  expect(fake.calls).toHaveLength(1)
})
```

- [ ] **Step 2: Run them to see them fail**

Run: `npm run test:unit -- tests/unit/helper-env.test.ts tests/unit/helper-agent.test.ts`
Expected: FAIL, modules not found.

- [ ] **Step 3: Implement** the types, `getAgent`/`setAgentForTest` (default `null` in this plan; once Plan 4 lands it is `env.HELPER_ENABLED && env.ANTHROPIC_API_KEY ? new ClaudeAgent() : null`), `FakeAgent`, and the four env fields (a `money(source, name, fallback)` reader that throws `${name} must be a non-negative number` like `poolMax`).

- [ ] **Step 4: Run them to see them pass**

Run: `npm run test:unit -- tests/unit/helper-env.test.ts tests/unit/helper-agent.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/helper server/env.ts tests/unit/helper-env.test.ts tests/unit/helper-agent.test.ts
git commit -m "Add the helper agent boundary, a fake agent and the kill switch"
```

---

### Task 3: One path for creating ideas, and posts that remember their run

**Files:**
- Modify: `server/models/idea.ts`, `server/models/comment.ts`, `server/routes/ideas.ts`
- Test: `tests/server/ideas.test.ts`, `tests/server/comments.test.ts`

**Interfaces:**
- Produces: `Idea.add(ctx: MutationCtx, input: { occurrenceId: string; recipientId: string; author: Person; title: string; helperRunId?: string }): Promise<Idea>` — does what `POST /occurrences/:id/ideas` does inside its transaction today (occurrence gate for `author`, `requireOpen`, recipient must get gifts and not be removed, `parseTitle`-equivalent cleaning via `Idea.cleanLine` and `TITLE_MAX`, `Idea.create`, auto-subscribe, `idea_added` log, signal), and sets `helper_run_id`. Throws the same `HttpError`s the route throws today.
- Produces: `PostInput.helperRunId?: string` on `Comment.post`, stored in `comments.helper_run_id`.
- Consumes: nothing new.

- [ ] **Step 1: Write the failing tests**

In `tests/server/ideas.test.ts`: a test that `Idea.add` via `mutate` with `helperRunId` set stores it (`select helper_run_id from ideas where id = …` equals the run id; insert a `helper_runs` row first), logs `idea_added` with the author as actor, and refuses (`status 404` HttpError) when the author is not a current participant. The existing route tests for `POST /api/occurrences/:id/ideas` must keep passing unchanged.

In `tests/server/comments.test.ts`: `Comment.post` with `helperRunId` stores `comments.helper_run_id`.

- [ ] **Step 2: Run them to see them fail**

Run: `npm run test:integration -- tests/server/ideas.test.ts tests/server/comments.test.ts`
Expected: FAIL, `Idea.add` is not a function.

- [ ] **Step 3: Move the route's transaction body into `Idea.add`** and make the route call it; add `helper_run_id` to the `Comment.post` insert.

- [ ] **Step 4: Run them to see them pass**

Run: `npm run test:integration -- tests/server/ideas.test.ts tests/server/comments.test.ts tests/server/idea-lifecycle.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/models/idea.ts server/models/comment.ts server/routes/ideas.ts tests/server/ideas.test.ts tests/server/comments.test.ts
git commit -m "Create ideas through Idea.add, and let posts carry their helper run"
```

---

### Task 4: What the helper sees

**Files:**
- Create: `server/helper/context.ts`
- Modify: `server/helper/types.ts` (fill in `HelperView`)
- Test: `tests/server/helper-context.test.ts`

**Interfaces:**
- Consumes: `Person.helper()`, `Idea.eventView`-style policy (`ideaAccess`, `canSeeComment`, `Member.factsFrom`), `Person.labelsOn`, `Occurrence.forEvent`, Plan 1's About rows (`ideas.kind = 'about'`).
- Produces: `buildContext(eventId: string, occurrenceId: string, trigger: Trigger, db?: Db): Promise<CheckInContext>`.
- Produces `HelperView` (all names are `labelsOn` short labels; all ids are refs):

```ts
type ViewComment = { ref: string; by: string /* person ref, 'helper' for itself */; at: string /* ISO date */; body: string; photos: number }
type ViewIdea = { ref: string; title: string; suggestedBy: string; own: boolean; decision: 'considering' | 'yes' | 'no'; givers: string[]; withdrawn: boolean; comments: ViewComment[] }
type HelperView = {
  event: { title: string; kind: string; date: string; daysAway: number }
  people: { ref: string; name: string; getsGifts: boolean; isHelper: boolean }[]
  recipients: {
    person: string
    aboutRef: string | null            // idea ref of this occurrence's About thread (also in refs.ideas), null if none yet
    about: ViewComment[]               // this occurrence's About thread, oldest first
    ideas: ViewIdea[]                  // this occurrence, group order
    past: { date: string; about: ViewComment[]; ideas: ViewIdea[] }[]  // earlier occurrences of this event, newest first, at most 3
  }[]
  mention: { comment: string; idea: string } | null  // refs, when trigger is a mention
}
```

- [ ] **Step 1: Write the failing tests** (`tests/server/helper-context.test.ts`; build a world with `build()` plus the helper joined as a participant, an own idea with a recipient note and group comments, an About thread, a group idea, a past occurrence with a given idea, a recipient whose "gets gifts" is off, and a second event the helper is also in):

```ts
it('sees what a non-recipient participant sees', async () => { /* recipient notes and group comments on an own idea both present */ })
it('leaves out a recipient who no longer gets gifts', async () => {
  expect(view.recipients.map((r) => name(r.person))).not.toContain('Walt')
})
it('never includes another event', async () => {
  expect(JSON.stringify(ctx.view)).not.toContain('Birthday-only secret')
})
it('includes earlier years of the same event, newest first', async () => {
  expect(priya.past[0].ideas.map((i) => i.title)).toContain('Scarf (given)')
})
it('names people and ideas by refs, with no uuids, emails or photo urls', async () => {
  const text = JSON.stringify(ctx.view)
  expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/)
  expect(text).not.toMatch(/@example\.test/)
  expect(text).not.toMatch(/https?:\/\/[^\s"]*(storage|supabase)/)
  expect(ctx.refs.ideas.get(priya.ideas[0].ref)).toBe(f.ideas.scarf.id)
})
it('marks the mention it is answering', async () => {
  const c = await buildContext(f.eventId, f.occurrenceId, { kind: 'mention', commentId: f.ideas.scarf.commentIds[0] })
  expect(c.refs.comments.get(c.view.mention!.comment)).toBe(f.ideas.scarf.commentIds[0])
})
it('gives each recipient's About thread an idea ref the helper can reply in', async () => {
  expect(ctx.refs.ideas.get(priya.aboutRef!)).toBe(f.aboutThreads.priya)
  expect(grandpa.aboutRef).toBeNull()
})
it('shows its own posts as by "helper"', async () => { /* a comment authored by the helper has by === 'helper' */ })
```

- [ ] **Step 2: Run them to see them fail**

Run: `npm run test:integration -- tests/server/helper-context.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement `buildContext`.** Load the helper (`Person.helper(db)`), require it to be a current participant (else throw `Error('helper not a member')`), load members and ideas for this and earlier occurrences, filter every idea with `ideaAccess(helper.id, Member.factsFrom(...))` and every comment with `canSeeComment`, skip deleted comments, count photos instead of including them. Refs are assigned in a stable order (`p1…` by member order, `i1…` by occurrence then position, `c1…` by time). `daysAway` uses `today(now)` from `shared/calendar/dates.ts`.

- [ ] **Step 4: Run them to see them pass**

Run: `npm run test:integration -- tests/server/helper-context.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/helper/context.ts server/helper/types.ts tests/server/helper-context.test.ts
git commit -m "Build the helper's view of an event through the secrecy policy"
```

---

### Task 5: Run records

**Files:**
- Create: `server/models/helper-run.ts`
- Test: `tests/server/helper-run.test.ts`

**Interfaces:**
- Produces `class HelperRun` with readonly fields mirroring the table (`id, eventId, occurrenceId, trigger, mentionCommentId, status, model, promptVersion, context, trace, actions, inputTokens, outputTokens, costUsd, error, startedAt, finishedAt`) and:
  - `static async start(input: { eventId: string; occurrenceId: string; trigger: Trigger }, at: Date, db?: Db): Promise<HelperRun>`
  - `static async get(id: string, db?: Db): Promise<HelperRun | null>`
  - `static async lockForCommit(id: string, tx: Db): Promise<HelperRun | null>` (`select … for update`)
  - `async finish(outcome: { status: 'done' | 'nothing' | 'failed' | 'skipped'; result?: CheckInResult; actions?: unknown[]; error?: string; context?: HelperView }, at: Date, db?: Db): Promise<void>`
  - `static async spentSince(since: Date, eventId?: string, db?: Db): Promise<number>` (sum of `cost_usd`)
  - `static async runningFor(eventId: string, since: Date, db?: Db): Promise<boolean>`
  - `static async forPost(id: string, db?: Db): Promise<HelperRun | null>` (a run id, or an idea or comment id whose `helper_run_id` names it)
  - `static async deleteOlderThan(cutoff: Date, db?: Db): Promise<number>`

- [ ] **Step 1: Write the failing tests**: start → `status 'running'`; finish with a `FakeAgent.result` stores model, prompt version, tokens, cost and trace; `spentSince` sums only runs after `since` and only the event's when given; `forPost` finds a run from an idea id and from a comment id; `deleteOlderThan` deletes old runs and leaves `ideas.helper_run_id` null on their ideas.

- [ ] **Step 2: Run them to see them fail**

Run: `npm run test:integration -- tests/server/helper-run.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `HelperRun`.**

- [ ] **Step 4: Run them to see them pass**

Run: `npm run test:integration -- tests/server/helper-run.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/models/helper-run.ts tests/server/helper-run.test.ts
git commit -m "Add HelperRun records"
```

---

### Task 6: One check-in, all or nothing

**Files:**
- Create: `server/helper/check-in.ts`
- Test: `tests/server/helper-check-in.test.ts`

**Interfaces:**
- Consumes: `buildContext`, `HelperRun`, `Idea.add`, `Comment.post`, `Person.helper`, `mutate`, `env.HELPER_EVENT_DAILY_USD`, `env.HELPER_DAILY_USD`.
- Produces: `runCheckInFor(eventId: string, occurrenceId: string, trigger: Trigger, agent: HelperAgent, opts: { now: Date; deadline: number }): Promise<HelperRun>`.
- Produces: `COMMIT_MARGIN_MS = 20_000` (the agent's deadline is `opts.deadline - COMMIT_MARGIN_MS`, leaving time to commit).

Behavior, in order: start a run; if today's spend (New York day, from `HelperRun.spentSince`) is at or over either ceiling, finish `skipped` with error `budget`; build context (failure → `failed`); call the agent with the shortened deadline (any throw, including `DeadlineError` → `failed`, nothing written); if no actions → `nothing`; otherwise one `mutate()` that locks the run (`lockForCommit`; if it is no longer `running`, write nothing), resolves refs (unknown ref → that action recorded as `{ ...action, dropped: 'unknown ref' }`), and calls `Idea.add` / `Comment.post` as the helper with `helperRunId` and, for comments, `clientToken` derived as a UUIDv5-style stable value from `${runId}:${index}`; an `add_idea` with `comment` posts that comment on the new idea; then sets `events.helper_last_checked_at` and finishes `done` inside the same transaction. A throw inside the transaction (helper removed, occasion closed, idea deleted) rolls everything back and the run is finished `failed` with the error message. The context sent is saved on the run.

- [ ] **Step 1: Write the failing tests**

```ts
it('writes an idea and a comment as the helper, linked to the run', async () => {
  const run = await runCheckInFor(f.eventId, f.occurrenceId, { kind: 'daily' }, fakeAdding, opts)
  expect(run.status).toBe('done')
  const [idea] = await sql`select suggested_by, helper_run_id from ideas where title = 'Felted wool slippers'`
  expect(idea).toEqual({ suggested_by: helper.id, helper_run_id: run.id })
})
it('writes nothing, and sends nothing, when one action fails', async () => {
  // second action targets an idea deleted between context and commit
  const run = await runCheckInFor(...)
  expect(run.status).toBe('failed')
  expect(await countHelperPosts()).toBe(0)
  await backgroundSettled()
  expect(sentMail).toHaveLength(0)
})
it('does nothing twice when a committed run is committed again', async () => { /* call the commit step twice for one run id; one set of rows */ })
it('drops an action with an unknown ref and keeps the rest', async () => {
  expect(run.actions).toEqual(expect.arrayContaining([expect.objectContaining({ dropped: 'unknown ref' })]))
})
it('records a failure and writes nothing when the agent throws', async () => {
  expect(run.status).toBe('failed'); expect(run.error).toMatch(/provider down/)
})
it('passes the agent a deadline that leaves time to commit', async () => {
  expect(fake.calls[0].deadline).toBe(opts.deadline - COMMIT_MARGIN_MS)
})
it('skips when the day\'s spend is used up', async () => {
  // insert a run today with cost_usd = env.HELPER_EVENT_DAILY_USD
  expect(run.status).toBe('skipped'); expect(fake.calls).toHaveLength(0)
})
it('writes nothing if the helper was removed during the check-in', async () => {
  // fake removes the helper's membership before returning
  expect(run.status).toBe('failed'); expect(run.error).toMatch(/not|hidden/i)
})
it('sends the usual emails for a helper comment', async () => { /* subscriber of the idea receives a 'comment' email */ })
it('never shows a helper idea to its recipient', async () => {
  const view = await Idea.eventView(priyaPerson, f.occurrenceId)
  expect(JSON.stringify(view)).not.toContain('Felted wool slippers')
})
it('records the run when there is nothing to do', async () => { expect(run.status).toBe('nothing') })
```

- [ ] **Step 2: Run them to see them fail**

Run: `npm run test:integration -- tests/server/helper-check-in.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `runCheckInFor`.**

- [ ] **Step 4: Run them to see them pass**

Run: `npm run test:integration -- tests/server/helper-check-in.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/helper/check-in.ts tests/server/helper-check-in.test.ts
git commit -m "Run one helper check-in and commit its actions all or nothing"
```

---

### Task 7: When it looks: the helper job

**Files:**
- Create: `server/jobs/helper.ts`, `server/helper/triggers.ts`
- Test: `tests/unit/helper-triggers.test.ts`, `tests/server/helper-job.test.ts`

**Interfaces:**
- Produces (`triggers.ts`, pure): `QUIET_MS = 15 * 60_000`; `DAILY_WINDOW_DAYS = 56`; `MENTION_GIVE_UP_MS = 60 * 60_000`; `RUN_STALE_MS = 10 * 60_000`; `inDailyWindow(date: string, today: string): boolean` (0 ≤ days until date ≤ 56).
- Produces (`server/jobs/helper.ts`): `runHelper(at: Date, opts: JobOptions & { mentionCommentId?: string }): Promise<JobResult>`; returns `{ done, ran, skipped, fallbacks }`.
- Produces: `HELPER_FALLBACK = "Sorry, I couldn't look into this right now."`

Selection, each event at most once per job run, mentions first, then quiet, then daily, stopping at `opts.deadline`:
- **Agent off** (`getAgent()` null): return `{ done: true, ran: 0, skipped: 0, fallbacks: 0 }` without touching the database. Unanswered mentions still get their fallback once past `MENTION_GIVE_UP_MS` (a plain `Comment.post` by the helper, no agent).
- **Eligible event:** live, helper is a current participant, has a current occurrence (`Occurrence.current`) that is not past; no `running` run younger than `RUN_STALE_MS`.
- **Mention:** a live comment tagged with the helper (`comment_tags.person_id = helper`) on an idea in the current occurrence, with no run for it in status `done` or `nothing`. Once it is older than `MENTION_GIVE_UP_MS` and has at least one `failed`/`skipped` run, post `HELPER_FALLBACK` as a reply on that idea instead (one per mention: record it as a `done` mention run with action `{ type: 'fallback' }`).
- **Quiet:** latest `activity_log` row whose `actor_id` is not the helper is newer than `helper_last_checked_at` (or that is null) and older than `QUIET_MS`.
- **Daily:** `inDailyWindow(occurrence.date, today(at))` and no run for the event with `trigger = 'daily'` started on today's New York date.

- [ ] **Step 1: Write the failing tests**

`tests/unit/helper-triggers.test.ts`:
```ts
expect(inDailyWindow('2082-12-25', '2082-10-30')).toBe(true)   // 56 days
expect(inDailyWindow('2082-12-25', '2082-10-29')).toBe(false)  // 57 days
expect(inDailyWindow('2082-12-25', '2082-12-26')).toBe(false)  // past
```
`tests/server/helper-job.test.ts` (fake agent via `setAgentForTest`; times set relative to the fixture's 2082 date):
- runs a quiet check-in 16 minutes after a person's comment, and not at 10 minutes;
- does not count the helper's own posts as activity (after a helper comment, no quiet run);
- runs one daily check-in inside the window and none outside it, and only one per day;
- answers a mention first, and not again once answered;
- posts `HELPER_FALLBACK` once for a mention unanswered after an hour of failures, and never twice;
- skips a mention whose comment was deleted;
- skips past events and events the helper was removed from;
- skips an event with a `running` run younger than `RUN_STALE_MS`;
- does nothing at all when `getAgent()` is null (no `helper_runs` rows);
- stops starting check-ins after `opts.deadline` and returns `done: false`.

- [ ] **Step 2: Run them to see them fail**

Run: `npm run test:unit -- tests/unit/helper-triggers.test.ts && npm run test:integration -- tests/server/helper-job.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `triggers.ts` and `runHelper`** (with `opts.mentionCommentId` set, consider only that mention's event, trigger `mention`).

- [ ] **Step 4: Run them to see them pass**

Run: same as Step 2.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/helper/triggers.ts server/jobs/helper.ts tests/unit/helper-triggers.test.ts tests/server/helper-job.test.ts
git commit -m "Pick events for the helper: mentions, quiet periods and daily check-ins"
```

---

### Task 8: A longer-running function, the cron, and the mention hand-off

**Files:**
- Create: `api/helper.ts`, `server/helper/http.ts`
- Modify: `vercel.json`, `server/dev.ts`, `server/routes/comments.ts`, `server/email/inbound.ts`, `server/routes/jobs.ts` (export nothing new; just don't add helper to `JOBS`)
- Test: `tests/server/helper-http.test.ts`, `tests/server/deploy.test.ts`

**Interfaces:**
- Produces (`server/helper/http.ts`): `helperApp: Hono` serving `GET|POST /api/jobs/helper` with `cronAuthorized` (from `server/routes/jobs.ts`), optional `?mention=<comment id>`, running `runHelper(now(), { deadline: Date.now() + HELPER_BUDGET_MS, mentionCommentId })`; `HELPER_BUDGET_MS = 240_000`.
- Produces: `kickHelper(commentId: string): void` — when the comment tags the helper and `getAgent()` is not null, `afterResponse(fetch(`${env.APP_URL}/api/jobs/helper?mention=${commentId}`, { method: 'POST', headers: { authorization: `Bearer ${env.CRON_SECRET}` } }))`. Errors are swallowed by `afterResponse`; the cron picks up anything missed.
- `api/helper.ts`: `export default helperApp` (same `.fetch` export shape as `api/index.ts`).
- `vercel.json`: `"api/helper.ts": { "maxDuration": 300 }`; rewrite `{ "source": "/api/jobs/helper", "destination": "/api/helper" }` placed before `/api/(.*)`; cron `{ "path": "/api/jobs/helper", "schedule": "*/10 * * * *" }` and `{ "path": "/api/jobs/helper-retention", "schedule": "30 14 * * *" }` (Task 9).
- `server/dev.ts`: serve requests whose path starts with `/api/jobs/helper` with `helperApp.fetch`, everything else with `app.fetch`.

- [ ] **Step 1: Write the failing tests**

`tests/server/helper-http.test.ts`: unauthorized request → 401; authorized POST with a fake agent and a quiet event → `{ ok: true, ran: 1 }`; posting a web comment that tags the helper calls the kick (spy on a `setFetchForTest`-style override exported from `http.ts`, or assert a `helper_runs` mention row after `backgroundSettled()` when the test routes the kick to `helperApp.fetch`); a comment without the tag does not kick.

`tests/server/deploy.test.ts` (it already reads `vercel.json`): the helper function has `maxDuration` ≥ 300; its rewrite comes before `/api/(.*)`; the helper cron exists; `JOBS` in `server/routes/jobs.ts` has no `helper` entry (so the 30 s function never runs it).

- [ ] **Step 2: Run them to see them fail**

Run: `npm run test:integration -- tests/server/helper-http.test.ts tests/server/deploy.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement** `helperApp`, `api/helper.ts`, the `vercel.json` entries, the dev split, and call `kickHelper(made.id)` after a non-repeated post in `server/routes/comments.ts` and after `Comment.post` in `server/email/inbound.ts`.

- [ ] **Step 4: Run them, the typecheck and the full integration suite**

Run: `npm run test:integration -- tests/server/helper-http.test.ts tests/server/deploy.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add api/helper.ts server/helper/http.ts vercel.json server/dev.ts server/routes/comments.ts server/email/inbound.ts tests/server/helper-http.test.ts tests/server/deploy.test.ts
git commit -m "Run the helper in its own 300-second function, on a cron and on mentions"
```

---

### Task 9: Tracing runs, and deleting them after 90 days

**Files:**
- Create: `server/helper/trace.ts`, `scripts/helper-trace.ts`, `server/jobs/helper-retention.ts`
- Modify: `package.json` (script `"helper:trace": "tsx --env-file=.env scripts/helper-trace.ts"`), `server/routes/jobs.ts` (add `['helper-retention', runHelperRetention]` to `JOBS`)
- Test: `tests/unit/helper-trace.test.ts`, `tests/server/helper-retention.test.ts`

**Interfaces:**
- Produces: `formatTrace(run: HelperRun, posts: { kind: 'idea' | 'comment'; id: string; text: string }[]): string` — a readable plain-text report: header (event id, trigger, status, model, prompt version, tokens, cost, started/finished, error), the context (pretty JSON), then each trace entry in order (`[search] query → n results`, `[fetch] url (n chars)`, `[thinking] summary`, `[tool_call] name {input}`), then the actions (dropped ones marked), then the posts it made.
- Produces: `RETENTION_DAYS = 90`; `runHelperRetention(at: Date, opts: JobOptions): Promise<JobResult>` returning `{ done: true, deleted }`.
- Script: `npm run helper:trace -- <id>` accepts a run, idea or comment id (via `HelperRun.forPost`), prints `formatTrace`, exits 1 with "No helper run for <id>" when none.

- [ ] **Step 1: Write the failing tests**

`tests/unit/helper-trace.test.ts`: a run with a search entry `{ query: 'felted wool slippers women' }` prints a line containing `[search] felted wool slippers women`; a dropped action prints `(dropped: unknown ref)`; a failed run prints its error.

`tests/server/helper-retention.test.ts`: runs started 91 days before `at` are deleted, ones at 89 days stay; their ideas keep existing with `helper_run_id` null; `POST /api/jobs/helper-retention` with the cron secret answers `{ ok: true, done: true, deleted: 1 }`.

- [ ] **Step 2: Run them to see them fail**

Run: `npm run test:unit -- tests/unit/helper-trace.test.ts && npm run test:integration -- tests/server/helper-retention.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement** `formatTrace`, the script, `runHelperRetention` and its `JOBS` entry.

- [ ] **Step 4: Run them to see them pass, then the whole suite**

Run: `npm run test:unit -- tests/unit/helper-trace.test.ts && npm run test:integration -- tests/server/helper-retention.test.ts && npm test && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/helper/trace.ts scripts/helper-trace.ts server/jobs/helper-retention.ts server/routes/jobs.ts package.json tests/unit/helper-trace.test.ts tests/server/helper-retention.test.ts
git commit -m "Add helper:trace and delete helper runs after 90 days"
```

---

### Shipping checklist (goes in the PR description)

- `0018_helper_runs.sql` has already merged in its own PR, and the Supabase integration's run succeeded.
- Set in Vercel: `HELPER_ENABLED` (leave unset or `false` until Plan 4 lands; with no agent nothing runs anyway), `HELPER_EVENT_DAILY_USD`, `HELPER_DAILY_USD`. `ANTHROPIC_API_KEY` comes with Plan 4.
- Confirm the plan allows a 300 s function (`api/helper.ts`); `CRON_SECRET` is already set.
