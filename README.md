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

Integration tests send real requests through the API, against the local Supabase stack (`supabase start`). Four files run at once, each worker in its own schema (`test_1` to `test_4`) with its own mail folder:

```bash
npm run test:integration
```

`npm test` runs both. The browser tests also need Supabase, and run three at a time (set `E2E_WORKERS` to change that):

```bash
npm run test:e2e
```

```bash
npm run typecheck
```

Two things trip tests up:

- **Mail goes out after the response.** The server sends mail in the background once a request has answered, so a test that checks mail, or anything that depends on it having been sent (an invitation's place in the daily limit, say), must first `await backgroundSettled()` from `server/background.ts`. Without it the test races the send and fails only sometimes.
- **Don't run the browser tests alongside the integration tests.** Before it starts, `npm run test:e2e` rebuilds its own schema and drops every `test_N` schema as left over, including the ones an integration run is using at that moment (deadlocks and a burst of failures).

## Deploy

Two integrations deploy every merge to `main`, with nothing in this repo holding a credential:

- **Supabase's GitHub integration** applies any new files in `supabase/migrations` to the production database (Supabase project → Integrations → GitHub, with "Deploy to production" on and `main` as the production branch). It applies migrations only: `config.toml` has no `[remotes]` section, so its settings (auth URLs, SMTP and the rest) never reach production, and seeding stays off. Production's auth settings live in the Supabase dashboard. Don't add a `[remotes]` section without meaning to change production's configuration.
- **Vercel's Git integration** builds and deploys the app to production, and builds a preview for each pull request.

The two run side by side, so for a minute after a merge the new code can be live before its migration has run, or the reverse. Write migrations the old code can live with (add columns and tables; drop or rename only in a later change, once no deployed code uses them). When new code needs a new column or table, merge the migration in a pull request of its own first, and the code that uses it after.

A migration that fails to apply leaves production's schema as it was, while the code may already be live. Check the Supabase integration's run after merging one (Supabase project → Integrations → GitHub), and fix it in a new pull request or apply it by hand (below).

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
