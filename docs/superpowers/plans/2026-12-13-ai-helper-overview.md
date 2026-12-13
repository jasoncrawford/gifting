# AI helper: plan overview and shared interfaces

**Spec:** `docs/superpowers/specs/2026-12-12-ai-helper-design.md` (mockups in `docs/superpowers/specs/assets/`).

The spec covers five pieces that each ship and test on their own. They land in this order; each
plan's tasks assume the earlier plans are merged.

| # | Plan | Ships | Depends on |
|---|------|-------|------------|
| 1 | `2026-12-13-about-threads.md` | "About {name}" threads with the gift tag and About page. No AI. Useful on its own. | — |
| 2 | `2026-12-13-helper-member.md` | The helper as an event member: people row, auto-join and backfill, AI badge, intro note and banner, anyone deletes helper posts, recipients can't tag it, "@name" in email replies. Nothing posts as it yet. | 1 |
| 3 | `2026-12-13-helper-check-ins.md` | The check-in machinery behind the agent interface, with a fake agent: context, triggers, cron job, all-or-nothing writes, dedupe, time limit, budget, kill switch, unanswered-mention reply, run records, trace script, retention. | 1, 2 |
| 4 | `2026-12-13-helper-claude-agent.md` | The real agent: Claude via `@anthropic-ai/sdk` with server-side web search and fetch, the prompt files, privacy rules, a manual real-run script. | 3 |
| 5 | `2026-12-13-helper-evals.md` | Eval scenarios, the eval runner with code checks and an AI judge, baselines. | 4 |

Supabase's GitHub integration applies migrations when they merge to main, alongside Vercel's deploy, so a migration the code needs merges in its own PR first (then check the integration's run). So each plan with a migration starts with
a migration-only PR (0016, 0017, 0018). The helper's `people` row and its backfill into events
are **not** in 0017: they go in `0019_helper_launch.sql`, merged last, because that migration is
what makes the helper visible to people. Until then all helper code runs only in tests, which
create the helper with a fixture.

## Shared interfaces

Every plan uses these names exactly. A plan that needs something not listed here defines it in its
own Interfaces blocks.

### Plan 1: About threads

- **Storage decision:** an About thread is an `ideas` row with `kind = 'about'`, `suggested_by =
  recipient_id` (so it is an "own idea" and today's comment visibility applies unchanged:
  the recipient sees only their own comments, the group sees all). Comments, tags, subscriptions,
  reply tokens and emails are reused as they are.
- **Migration `supabase/migrations/0016_about_threads.sql`:** `ideas.kind text not null default
  'gift' check (kind in ('gift', 'about'))`; unique index `ideas_one_about_per_recipient` on
  `(occurrence_id, recipient_id) where kind = 'about'`.
- **Policy (`server/policy/visibility.ts`):** `IdeaFacts` gains `kind: 'gift' | 'about'`.
  `canDecide`, `canRename`, `canWithdraw`, `canDelete`, `canReorderGroup`-dependent moves and
  giver changes refuse `kind === 'about'`. `canSeeComment`, `canComment`, `canTag`,
  `canSubscribe`, `signalsRecipient` keep their behavior (an About thread is an own idea).
- **Model `server/models/about.ts`:** `class About` with
  - `static async ensure(ctx: MutationCtx, occurrenceId: string, recipientId: string): Promise<Idea>`
    (idempotent; creates the row on first post, inside the caller's transaction);
  - `static async summaries(viewer: Person, occurrenceId: string, db?: Db): Promise<AboutSummary[]>`
    where `AboutSummary = { recipientId: string; ideaId: string | null; latestOwn: { body: string; createdAt: string } | null; commentCount: number }`
    (`commentCount` counts only comments the viewer can see).
- **Idea code excludes About rows** everywhere ideas are listed, counted, decided, moved,
  carried over, or put in digests and reminders as ideas: `Idea.eventView`, digest and reminder
  queries, rollover/carry-over.
- **API:** `GET /api/events/:id/o/:occurrenceId/about/:recipientId` returns the About thread id
  (creating it if missing is not done on GET); `POST /api/events/:id/o/:occurrenceId/about/:recipientId/comments`
  posts the first comment (ensuring the row). Once a thread exists the existing idea and comment
  routes (`/api/ideas/:id`, thread, comments) serve it.
- **Event view:** `EventView` gains `about: AboutSummary[]` (one per recipient visible to the
  viewer, including the viewer's own as recipient).
- **UI:** `src/components/AboutTag.tsx` (the gift tag on `PersonBand`), route
  `/about/:ideaId` rendered by the existing `Idea` page in an About mode (heading "About {name}" /
  "About you", "From {name}" / "Your notes", lock line, last year's link).

### Plan 2: Helper member

- **Migration `supabase/migrations/0017_helper.sql`:** `people.is_helper boolean not null default
  false`; unique index `people_one_helper` on `(is_helper) where is_helper`; a table `helper_intro_dismissals
  (event_id, person_id, dismissed_at, primary key (event_id, person_id))`. Inserts the helper
  row (name from the migration, changeable later) and backfills `event_members` for every live
  event: `participates = true, gets_gifts = false`.
- **Person:** `readonly isHelper: boolean` on `Person`; `static async helper(db?: Db): Promise<Person | null>`.
  `PersonRef` gains `isHelper: boolean` (for the AI badge).
- **Membership:** new events add the helper in the same transaction as the creator. Removing it
  uses the existing member removal.
- **Policy:** `canTag(author, tagged: { id; participates; isHelper }, idea)` refuses
  `tagged.isHelper && author === idea.recipientId`. New
  `canRemoveComment(viewerId: string, idea: IdeaFacts, authorId: string, authorIsHelper: boolean): boolean`
  (author, or any group viewer when the author is the helper). `canDelete(viewerId, idea,
  eventCreatorId, suggesterIsHelper: boolean)` lets any group viewer delete a helper idea.
- **Email:** the helper never gets email (no address; audience queries exclude `is_helper`).
  Inbound replies: `mentionsHelper(body: string, helperName: string): boolean` in
  `server/email/inbound.ts` (plain-text "@{name}", case-insensitive, word boundary). When true and the
  replier is not the idea's recipient, the comment is tagged with the helper.
- **Config:** `HELPER_NAME` is not an env var; the name lives in the helper's `people` row.

### Plan 3: Check-ins (with a fake agent)

- **Migration `supabase/migrations/0018_helper_runs.sql`:** `helper_runs (id uuid pk, event_id,
  occurrence_id, trigger text check in ('quiet','daily','mention'), mention_comment_id uuid null,
  status text check in ('running','done','nothing','failed','skipped'), model text, prompt_version text,
  context jsonb, trace jsonb, actions jsonb, input_tokens int, output_tokens int, cost_usd numeric,
  error text, started_at, finished_at)`; `ideas.helper_run_id uuid null`, `comments.helper_run_id
  uuid null` (references `helper_runs` on delete set null); `events.helper_last_checked_at
  timestamptz`.
- **Directory `server/helper/`:**
  - `types.ts`: `Trigger = { kind: 'quiet' | 'daily' } | { kind: 'mention'; commentId: string }`;
    `HelperAction = { type: 'add_idea'; recipientId: string; title: string; comment?: string } | { type: 'add_comment'; ideaId: string; body: string }`;
    `CheckInInput = { context: CheckInContext; trigger: Trigger; deadline: number }`;
    `CheckInResult = { actions: HelperAction[]; trace: unknown[]; model: string; promptVersion: string; usage: { inputTokens: number; outputTokens: number; costUsd: number } }`;
    `interface HelperAgent { runCheckIn(input: CheckInInput): Promise<CheckInResult> }`.
  - `context.ts`: `buildContext(eventId: string, occurrenceId: string, trigger: Trigger, db?: Db): Promise<CheckInContext>`,
    built only through the visibility functions with the helper as viewer. Short names only; no
    emails, photos or image URLs.
  - `agent.ts`: `getAgent(): HelperAgent | null` (null when `HELPER_ENABLED` is not `'true'` or no
    `ANTHROPIC_API_KEY`). Plan 3 ships it returning the fake only under test; Plan 4 adds Claude.
  - `fake-agent.ts`: `FakeAgent` returning scripted results, for tests.
  - `check-in.ts`: `runCheckInFor(eventId: string, occurrenceId: string, trigger: Trigger, agent: HelperAgent, opts: { now: Date; deadline: number }): Promise<HelperRun>`
    (records the run, calls the agent, writes all actions in one `mutate()` as the helper with
    dedupe keys, rechecks membership, respects budgets).
  - `server/jobs/helper.ts`: `runHelper(at: Date, opts: JobOptions): Promise<JobResult>` picks
    events (quiet, daily, unanswered mentions).
- **Env:** `HELPER_ENABLED`, `HELPER_EVENT_DAILY_USD`, `HELPER_DAILY_USD`, `ANTHROPIC_API_KEY`.
- **Long jobs:** a separate Vercel function `api/helper.ts` with `maxDuration: 300`, rewritten
  from `/api/jobs/helper` ahead of the catch-all, with a cron entry every 10 minutes.
- **Trace:** `npm run helper:trace -- <idea|comment|run id>`; retention job deletes runs older
  than 90 days.

### Plan 4: Claude agent

- `server/helper/claude-agent.ts`: `class ClaudeAgent implements HelperAgent`; the only file that
  imports `@anthropic-ai/sdk`.
- `server/helper/prompts/check-in.md` and `server/helper/prompts/index.ts` exporting
  `PROMPT_VERSION` and `systemPrompt(): string`.
- `npm run helper:try -- <event id>`: one real check-in against a local seeded event, printing the
  trace, writing nothing unless `--write`.

### Plan 5: Evals

- `evals/helper/scenarios/*.json` (`{ name, expect: 'nothing' | 'act', trigger, context, checks }`),
  `evals/helper/rubric.md`, `scripts/helper-eval.ts`, `npm run helper:eval [-- --baseline]`,
  results in `evals/helper/results/` (gitignored except `baseline.json`).

## Changes made while planning

The plans checked these interfaces against the code and changed some. Where a plan and the list
above disagree, the plan wins; each plan lists its deviations at the top.

- **Plan 1:** one route, `POST /api/occurrences/:id/about/:recipientId`, creates the thread if
  needed and returns `{ ideaId }`; there is no GET route. About threads open at the existing
  `/ideas/:id` page (About mode), plus `/events/:eventId/o/:occurrenceId/about/:recipientId` for
  one not created yet. Title and email subject are stored as "About {label}". The server has no
  idea carry-over, so there is nothing to exclude. `IdeaContext.previousAbout` links last year's
  thread. `Person.mergeInto` is fixed for the new unique index.
- **Plan 2:** `canDelete` takes a required `suggesterIsHelper`. Only someone who can remove members
  (the creator today) sees the banner's remove link (`EventDetail.helper.canRemove`); others see
  nothing about removing it. Settings gets an "About {name}, the AI helper" section. `Taggable` gains
  `reason: 'cant_see' | 'helper' | null`. `GET /api/account` gains `helperName`. The helper is
  kept out of contacts and can't be renamed or given a photo by others.
- **Plan 3:** `buildContext` returns `{ view: HelperView; refs: Refs }`. The agent sees only
  `view`, which names people, ideas and comments by short refs (`p1`, `i4`, `c9`), and
  `HelperAction` ids are those refs. `TraceEntry` is fixed in `server/helper/types.ts`. Idea
  creation moves into `Idea.add(ctx, …)` so the route and the helper share it. The mention fast
  path hands off to the 300 s function by an authorized `afterResponse` fetch.
- **Plan 4:** uses Plan 3's `view`, refs and `TraceEntry`; `server/helper/trace.ts` adds the
  readers `urlsSeen` and `searchQueries`. The agent is built by `createClaudeAgent`. No formal privacy
  policy for now (Jason's call); the Settings section is the disclosure.
- **Plan 5:** scenarios hold a `HelperView` and gain `notes` and `allowShortReply`.

## Issues

Milestone: [AI helper](https://github.com/jasoncrawford/gifting/milestone/1).

| Issue | Work | Depends on |
|-------|------|------------|
| #27 | About threads: migration 0016 | — |
| #28 | Helper: migration 0017 (schema only) | — |
| #29 | Helper: migration 0018 (run records) | — |
| #30 | About threads (Plan 1) | #27 |
| #31 | Helper as an event member (Plan 2, Tasks 1–10) | #30, #28 |
| #32 | Check-ins with a fake agent (Plan 3) | #31, #29 |
| #33 | Claude agent and prompts (Plan 4) | #32 |
| #34 | Evals (Plan 5) | #33 |
| #35 | Launch: migration 0019 and the launch checklist | #33, #34 |
