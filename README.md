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

## Test

Unit tests check pure logic and need nothing running. They take about a second:

```bash
npm run test:unit
```

Integration tests send real requests through the API, against the local Supabase stack (`supabase start`). Four files run at once, each worker in its own schema (`test_1` to `test_4` by default) with its own mail folder:

```bash
npm run test:integration
```

`npm test` runs both. The browser tests also need Supabase, and run three at a time (set `E2E_WORKERS` to change that):

```bash
npm run test:e2e
```

They start their own servers, on ports 3100 (web) and 3101 (API), and use the schema `test`.

### Several checkouts at once

All checkouts on a machine share one local Supabase. Two runs with the same schemas or ports get in each other's way: one rebuilds the schemas while the other's tests use them. To run tests from more than one checkout at once (for example, several agents in parallel), give each checkout a schema prefix and e2e ports of its own:

```bash
TEST_SCHEMA_PREFIX=testalice npm test
```

```bash
TEST_SCHEMA_PREFIX=testalice E2E_WEB_PORT=4100 E2E_API_PORT=4101 npm run test:e2e
```

- `TEST_SCHEMA_PREFIX` (default `test`) names the schemas: `<prefix>_1` to `<prefix>_4` for the integration tests, and `<prefix>` for the browser tests. It must be `test` followed by lowercase letters or digits. Setup drops and rebuilds only schemas with its own prefix.
- `E2E_WEB_PORT` and `E2E_API_PORT` (defaults 3100 and 3101) are the ports of the browser tests' servers.

Mail goes to files in the checkout's own `.tmp`, so it is already separate.

Old schemas from a prefix you no longer use stay until you drop them (`drop schema testalice cascade`, and so on).

```bash
npm run typecheck
```

Three things trip tests up:

- **Mail goes out after the response.** The server sends mail in the background once a request has answered, so a test that checks mail, or anything that depends on it having been sent (an invitation's place in the daily limit, say), must first `await backgroundSettled()` from `server/background.ts`. Without it the test races the send and fails only sometimes.
- **Don't run the browser tests alongside the integration tests.** Before it starts, `npm run test:e2e` rebuilds its own schema and drops every `test_N` schema as left over, including the ones an integration run is using at that moment (deadlocks and a burst of failures).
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
