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

### Try a pull request's preview

Each pull request's Vercel preview has the same review page at `/api/review` on the preview's address, for example `https://<project>-git-<branch>-<team>.vercel.app/api/review`. Vercel asks you to sign in to Vercel first. To let someone outside the team in, use a Shareable Link from the deployment's page. The preview's sign-in links (emailed or from the review page) go to that preview, never to production.

This needs the one-time setup in [The staging database](#the-staging-database) below. Until it's done, previews have no review page.

Every preview shares one staging database, never production's. So everyone testing a preview sees the same data, and "Reset demo data" resets it for all of them. The first time, the review page has nobody on it: press "Reset demo data" to add the demo family. No mail goes out from a preview. It is kept in the staging database and shown on the review page, mail from every preview together.

A pull request that adds a migration can't be tried on a preview until the migration is on staging, and that happens only after the migration merges. Ship the migration first (see Deploy below), then try the code's preview.

## Develop

Run the API and the web app in two terminals, on <http://localhost:3000>:

```bash
npm run dev:api
```

```bash
npm run dev
```

Mail goes to files in `.tmp/mail` (`MAIL_DRIVER=file`). `MAIL_DRIVER=database` keeps it in the `review_mail` table instead, for previews. Only `resend` sends it.

Nothing a person enters should be lost without a word. A form that holds typed or chosen input calls `useDraft(hasChanges)` from `src/lib/unsaved.ts`. Then a reload or close warns first, and so does going to another page in the app. Changes sent through `api()` (anything but GET) are counted until they are answered, with nothing to add. A deliberate exit that should drop drafts without asking navigates with `state: DROP_DRAFTS`. iOS Safari never shows the warning, so a decision still waiting its turn is sent anyway as the page goes away or is hidden (`src/lib/sendDecision.ts`). Every decision goes out with `keepalive`, since Safari cancels requests in flight as the page unloads. And every draft is also kept on the device until its save is answered, so after a reload, a lost tab or an expired session it comes back: read it with `useKeptDraft(key)` as the form starts and keep it with `useKeepDraft(key, valueOrNull)` from `src/lib/drafts.ts`. Never keep a password.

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

Three things trip tests up:

- **Mail goes out after the response.** The server sends mail in the background once a request has answered, so a test that checks mail, or anything that depends on it having been sent (an invitation's place in the daily limit, say), must first `await backgroundSettled()` from `server/background.ts`. Without it the test races the send and fails only sometimes.
- **Unsaved input makes the page ask before leaving.** With a draft open or a change still unanswered, `page.reload()` or `page.goto()` meets the browser's "leave site?" warning. Playwright dismisses it, so the page stays and the call hangs. Wait for the save to be answered first (for example, the editor closing), or answer the question with `answerLeaving` from `tests/e2e/helpers.ts`. To reload as iOS Safari does, with no question, drop `beforeunload` listeners in an init script, as `tests/e2e/restore-drafts.spec.ts` does.
- **A machine short of memory stalls everything.** With many runs at once, every process (the tests and their servers alike) can stop for many seconds, and browser tests fail that otherwise pass. Before chasing such a failure, look at its trace: if nothing happened for longer than the wait that failed, and failures in other tests fall in the same seconds, it was the machine. On a Mac, `sysctl vm.swapusage` shows how much is swapped out.

## Deploy

Two integrations deploy every merge to `main`, with nothing in this repo holding a credential:

- **Supabase's GitHub integration** applies any new files in `supabase/migrations` to the production database (Supabase project → Integrations → GitHub, with "Deploy to production" on and `main` as the production branch). It applies migrations only: `config.toml` has no `[remotes]` section, so its settings (auth URLs, SMTP and the rest) never reach production, and seeding stays off. Production's auth settings live in the Supabase dashboard. Don't add a `[remotes]` section without meaning to change production's configuration.
- **Vercel's Git integration** builds and deploys the app to production, and builds a preview for each pull request.

The two run side by side, so for a minute after a merge the new code can be live before its migration has run, or the reverse. Write migrations the old code can live with (add columns and tables; drop or rename only in a later change, once no deployed code uses them). When new code needs a new column or table, the migration has to reach production before the code does. Never leave two pull requests open against `main` where one has to merge first: nothing enforces the order. Instead, pick one of these:

- **One pull request** for both, when the race is harmless. Say in the pull request what fails if the code goes live first, and why that's fine: for example, an email that fails to render stays in the outbox and is retried a few minutes later.
- **A stacked pull request.** Open the migration's pull request against `main`, and the code's pull request against the migration's branch. The code can't merge first, and GitHub retargets its pull request to `main` once the migration merges.
- **Merge the migration first, then open the code's pull request.**

A migration that fails to apply leaves production's schema as it was, while the code may already be live. Check the Supabase integration's run after merging one (Supabase project → Integrations → GitHub), and fix it in a new pull request or apply it by hand (below).

### The staging database

Previews use a staging database: a free Supabase project of its own, in a separate free-plan organization (a second project in production's paid organization would be billed). The `staging` workflow (`.github/workflows/staging.yml`) applies each migration that merges to `main` to it with `supabase db push`, from the repository secret `STAGING_DATABASE_URL`. It pushes migrations only, never config or seed data, and refuses a URL that names the production project. Until the secret is set, it does nothing.

A free project pauses after a week with no use. When a preview's review page fails to load, check the staging project in the Supabase dashboard and restore it if it's paused. Restoring takes a few minutes.

The review page on a preview signs anyone in as anyone. It runs only when all of these hold, and each is checked when the app starts (`server/review/guard.ts`):

- Vercel says the deploy is a preview (`VERCEL_ENV`).
- `REVIEW_DB_REF` names a project, and it isn't production's (`jnijxewklihdqkipxeid`).
- `DATABASE_URL` and `SUPABASE_URL` both point at that project.
- `MAIL_DRIVER` is `database`, so mail is kept rather than sent.

Without `REVIEW_DB_REF` there is no review page. Production must never set it. With `REVIEW_DB_REF` set and something else wrong, `/api/review` says what's wrong and does nothing else.

One-time setup:

1. **Supabase:** create a free organization, and in it a project (any name, the region nearest `pdx1`: West US (Oregon)). Its ref is the part before `.supabase.co` in its API URL.
2. **GitHub:** Settings → Secrets and variables → Actions → New repository secret `STAGING_DATABASE_URL`: the staging project's **session pooler** connection string (Connect → Session pooler), with its database password filled in. GitHub's runners can't reach the direct connection, which is IPv6 only. Then run the workflow once by hand (Actions → staging → Run workflow) to apply every migration so far, and check that it succeeded.
3. **Vercel:** Settings → Environment Variables. Give each of these a value for **Preview** only, from the staging project's settings, so no preview gets production's:
   - `DATABASE_URL` (the staging project's transaction pooler URL), `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_KEY`
   - `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` (the same as the two above), read when the preview is built
   - `REVIEW_DB_REF`: the staging project's ref
   - `MAIL_DRIVER=database`
   - `LINK_SECRET` and `CRON_SECRET`: new random values, not production's, so nothing a preview signs works in production
   - `MAIL_DOMAIN`, the same as production's (nothing is sent)
   - Leave `VITE_GOOGLE_ENABLED` unset, since staging has no Google sign-in.
   - `APP_URL` isn't needed: a preview builds its links from its own branch address (`VERCEL_BRANCH_URL`).

   Leave "Automatically expose System Environment Variables" on, and keep Vercel Authentication on for previews: turning it off would put "sign in as anyone" on the open internet. If the Supabase integration is installed in Vercel, turn off its syncing of variables to previews, because it would point a preview's Auth at a different database than its SQL.
4. Redeploy a pull request's preview (it reads the new variables when it's built), open it at `/api/review`, and press "Reset demo data".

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
