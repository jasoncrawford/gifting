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

## Deploy

Merging to `main` runs the [deploy workflow](.github/workflows/deploy.yml). It applies any new files in `supabase/migrations` to the production database with `supabase db push`, and only once that succeeds builds and deploys the app to Vercel production. So live code never runs ahead of the schema. Vercel's own Git integration still builds a preview for each pull request, but `vercel.json` turns it off for `main`.

A failed migration stops the deploy, and the previous version stays live. Fix the migration in a new pull request, or apply it by hand (below) and re-run the workflow from the Actions tab.

Migrations run against production before the new code is live, so the code that's live while one runs is the old code: write migrations the old code can live with (add columns and tables; drop or rename only in a later change, once no deployed code uses them).

### Secrets

Set these as repository secrets (Settings → Secrets and variables → Actions):

| Secret | What it is |
| --- | --- |
| `SUPABASE_ACCESS_TOKEN` | A Supabase personal access token ([account tokens](https://supabase.com/dashboard/account/tokens)) |
| `SUPABASE_DB_PASSWORD` | The production database password (Project settings → Database) |
| `VERCEL_TOKEN` | A Vercel token with access to the `under-wraps` project ([account tokens](https://vercel.com/account/tokens)) |

The Supabase project ref and the Vercel org and project IDs are in the workflow file: they're identifiers, not credentials.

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
