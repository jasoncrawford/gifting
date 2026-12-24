# Under Wraps

Group gifting where the recipient can't see the plans. A group discusses gift ideas for each person, who can't see other people's ideas, the comments or the decisions. Email is a full way to take part.

The [spec](docs/superpowers/specs/2026-11-04-under-wraps-design.md) says what it does, and [the decisions file](docs/superpowers/plans/2026-11-04-under-wraps-rulings.md) records the choices made while building it.

## Try it

You need Docker running, the [Supabase CLI](https://supabase.com/docs/guides/local-development/cli/getting-started), and Node 22 (`nvm use` picks it up).

```bash
npm install
```

```bash
npm run review
```

Then open <http://localhost:3002>. From there you can sign in as anyone in a demo family, read the mail they'd get, reply to it, and send digests and reminders by hand. It's all on your machine, and no real mail goes out. Press Ctrl+C to stop.

Your demo data stays between runs. The review page has a button to reset it.

## Develop

Run the API and the web app in two terminals, on <http://localhost:3000>:

```bash
npm run dev:api
```

```bash
npm run dev
```

Mail goes to files in `.tmp/mail`.

Nothing a person enters should be lost without a word. A form that holds typed or chosen input calls `useDraft(hasChanges)` from `src/lib/unsaved.ts`. Then a reload or close warns first, and so does going to another page in the app. Changes sent through `api()` (anything but GET) are counted until they are answered, with nothing to add. A deliberate exit that should drop drafts without asking navigates with `state: DROP_DRAFTS`. iOS Safari never shows the warning, so a decision still waiting its turn is sent anyway as the page goes away or is hidden (`src/lib/sendDecision.ts`). Every decision goes out with `keepalive`, since Safari cancels requests in flight as the page unloads. And every draft is also kept on the device until its save is answered, so after a reload, a lost tab or an expired session it comes back: read it with `useKeptDraft(key)` as the form starts and keep it with `useKeepDraft(key, valueOrNull)` from `src/lib/drafts.ts`. Never keep a password. A draft that makes something new (a comment, an event, an idea) may come back after the server already made it and only the answer was lost, so it carries a `clientToken` made once per draft and kept with it, and the server gives back what that token already made (`server/once.ts`) instead of making a second. A comment or event deleted since is still what its token made: it is given back, still deleted, and nothing new is made. (A deleted idea's row is gone, so its token is free again.)

## Test

Unit tests check pure logic and need nothing running. They take about a second:

```bash
npm run test:unit
```

Integration tests send real requests through the API, against the local Supabase stack (`supabase start`). Four files run at once, each worker in its own schema (`<prefix>_1` to `<prefix>_4`; see below) with its own mail folder:

```bash
npm run test:integration
```

`npm test` runs both. The browser tests also need Supabase, and run three at a time (set `E2E_WORKERS` to change that):

```bash
npm run test:e2e
```

They start their own servers, on a web port and an API port of their own, and use the schema `<prefix>`.

They run in Chromium. The tests of leaving, reloading or hiding a page, tagged `@leave-page`, run again in WebKit as an iPhone. Many of our people use iPhones, and WebKit is closer than Chromium to how iOS Safari treats a page going away, though it isn't iOS Safari. Install both browsers once with `npx playwright install chromium webkit`. To run only one, add `--project=chromium` or `--project=webkit`. Tag a new test `@leave-page` if it's about what happens as a page goes away. Where a test can't pass in WebKit, mark it there with `test.fixme` and the number of an issue that says why, rather than weakening it.

### Several checkouts at once

All checkouts on a machine share one local Supabase. Two runs with the same schemas or ports would get in each other's way, so each checkout gets its own, derived from a hash of its path:

- The schema prefix is `test` plus six hex digits (say `testa1b2c3`): `<prefix>_1` to `<prefix>_4` for the integration tests, and `<prefix>` for the browser tests. Setup drops and rebuilds only schemas with its own prefix.
- The browser tests' servers get a pair of ports between 4100 and 4999: an even one for the web server, and the next for the API.

So tests from several checkouts (several agents in parallel, say) can run at once with nothing to set. In CI, where there is only one checkout, the prefix is `test` and the ports are 3100 and 3101.

To choose them yourself, set `TEST_SCHEMA_PREFIX` (`test` followed by lowercase letters or digits), `E2E_WEB_PORT` and `E2E_API_PORT`; these win over the derived ones, in CI or not:

```bash
TEST_SCHEMA_PREFIX=testalice E2E_WEB_PORT=4100 E2E_API_PORT=4101 npm run test:e2e
```

Two checkouts' ports can still clash, rarely. The web server refuses a port in use, so the run fails at once rather than sharing a server: set the ports yourself for one of them.

Mail goes to files in the checkout's own `.tmp`, so it is already separate.

Schemas from checkouts that are gone (or moved, which changes the hash) stay in the database. `npm run test:schemas` lists the test schemas, marking this checkout's own; `npm run test:schemas -- --drop` drops all the others. Drop only when no other checkout is running tests, since it can't tell a leftover from a schema in use.

A checkout on code older than the per-checkout prefixes drops every `test_N` schema when it sets up the browser tests. That reaches only checkouts using the prefix `test`, not ones with a prefix of their own.

```bash
npm run typecheck
```

Four things trip tests up:

- **Mail goes out after the response.** The server sends mail in the background once a request has answered, so a test that checks mail, or anything that depends on it having been sent (an invitation's place in the daily limit, say), must first `await backgroundSettled()` from `server/background.ts`. Without it the test races the send and fails only sometimes.
- **Unsaved input makes the page ask before leaving.** With a draft open or a change still unanswered, `page.reload()` or `page.goto()` meets the browser's "leave site?" warning. Playwright dismisses it, so the page stays and the call hangs. Wait for the save to be answered first (for example, the editor closing), or answer the question with `answerLeaving` from `tests/e2e/helpers.ts`. To reload as iOS Safari does, with no question, drop `beforeunload` listeners in an init script, as `tests/e2e/restore-drafts.spec.ts` does.
- **Lifting a route lets go of what it holds.** `page.unrouteAll()` (or `unroute`) releases a request its handler is still holding back: the request goes to the server and its answer reaches the page. A test that holds a save back to reload over it must lift its routes after the reload, once the browser has cancelled the held request, not before. Otherwise the save sometimes goes through first.
- **A machine short of memory stalls everything.** With many runs at once, every process (the tests and their servers alike) can stop for many seconds, and browser tests fail that otherwise pass. Before chasing such a failure, look at its trace: if nothing happened for longer than the wait that failed, and failures in other tests fall in the same seconds, it was the machine. On a Mac, `sysctl vm.swapusage` shows how much is swapped out.

## Deploy

Two integrations deploy every merge to `main`, with nothing in this repo holding a credential:

- **Supabase's GitHub integration** applies any new files in `supabase/migrations` to the production database (Supabase project → Integrations → GitHub, with "Deploy to production" on and `main` as the production branch). It applies migrations only: `config.toml` has no `[remotes]` section, so its settings (auth URLs, SMTP and the rest) never reach production, and seeding stays off. Production's auth settings live in the Supabase dashboard. Don't add a `[remotes]` section without meaning to change production's configuration.
- **Vercel's Git integration** builds and deploys the app to production, and builds a preview for each pull request. A preview's links (in sign-in and other emails) go to the preview's own branch address, `https://$VERCEL_BRANCH_URL`, instead of `APP_URL`; that address follows the branch's latest deploy. Previews still use the production database, and their mail really goes out.

The two run side by side, so for a minute after a merge the new code can be live before its migration has run, or the reverse. Write migrations the old code can live with (add columns and tables; drop or rename only in a later change, once no deployed code uses them). When new code needs a new column or table, the migration has to reach production before the code does. Never leave two pull requests open against `main` where one has to merge first: nothing enforces the order. Instead, pick one of these:

- **One pull request** for both, when the race is harmless. Say in the pull request what fails if the code goes live first, and why that's fine: for example, an email that fails to render stays in the outbox and is retried a few minutes later.
- **A stacked pull request.** Open the migration's pull request against `main`, and the code's pull request against the migration's branch. The code can't merge first, and GitHub retargets its pull request to `main` once the migration merges.
- **Merge the migration first, then open the code's pull request.**

A migration that fails to apply leaves production's schema as it was, while the code may already be live. Check the Supabase integration's run after merging one (Supabase project → Integrations → GitHub), and fix it in a new pull request or apply it by hand (below).

### Slow pages

The app logs where a slow page spends its time, as JSON lines in the Vercel project's logs:

- `request timing`: every cold start (the first request a new function instance serves) and every API request that takes a second or more. It names the route's pattern (`/api/events/:id`, never the ids), the status and total time, the time spent checking the token (`claims`), looking up the session (`login`) and the person (`person`), and asking Supabase Auth for the login (`authUser`). A cold start also gives `uptimeMs`, mostly the time the instance took to load the app.
- `slow client call`: the browser's report (through `POST /api/timing`) of a call that kept a page waiting 5 seconds. It says where the call was stuck: `session` (supabase-js getting or refreshing the session in the browser) or `server` (waiting for the API). It is sent again when the call ends, with the status and Vercel's request id.

Both carry Vercel's request id (`requestId`), so a browser's report can be matched with the server's line and with Vercel's own request log. The timings never go back to the browser in a header: exact durations would sharpen the timing difference between a hidden thing and a missing one.

### Apply a migration by hand

From a checkout that contains the migration file (`supabase migration up` and `db push` say "up to date" if the file isn't there):

```bash
supabase link --project-ref jnijxewklihdqkipxeid
```

```bash
supabase db push --dry-run
```

```bash
supabase db push
```

`supabase migration list --linked` shows which migrations production has. For the local database, run `supabase migration up`.
