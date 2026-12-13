# An AI helper who takes part in every event

## Why

Coming up with good gift ideas, and turning a vague idea ("something warm for her hands") into
real things you can buy, is most of the work of gifting. Today people do that research in a
separate chatbot and paste the results back. We want the help to happen inside the group itself.

The experience we want is **not a feature you invoke**. It's like having one more member of the
group who is unusually helpful and thoughtful: they notice when someone has no ideas yet, when an
idea is too vague to act on, or when a question in a thread is one they can answer, and they
pitch in. When nothing is needed, they say nothing.

## Goals

- An AI member (the **helper**, named **Ribbon**, to fit the app's wrapping-paper theme) takes part in events
  the way a person does: it adds ideas and comments, and these go through the same threads, emails,
  digests, live updates and secrecy rules as everyone else's.
- It is judged on **helpfulness, not activity**. Each time it looks, its default is to do nothing.
  - **Ideas:** it suggests ideas mostly for recipients who have few or none, and holds off where
    there are plenty.
  - **Refining:** it turns vague ideas into specific options with real links and prices, and leaves
    ideas alone that don't need it.
  - **Comments:** it may comment in other cases too, with a high bar.
- People can **@mention** it to ask for something directly ("@Helper can you find this in navy,
  under $150?"), and it answers promptly.
- Each recipient has an **"About {name}" thread** for the current occasion, where the recipient
  can say what they like and the group can talk about them (interests, tastes, standards, what
  they already have). It is also the natural place to ask the helper for more ideas.
- It **fails gracefully**: when the AI is slow, wrong, down or out of budget, the app works exactly
  as it does today, and nothing half-done or duplicated appears.

## Non-goals and anti-goals

- **No buttons** like "Suggest ideas" or "Find this". Asking the helper is done by mentioning it,
  as you would a person.
- **Not an activity generator.** A helper that posts to fill silence, piles ideas onto people who
  already have plenty, or replies to every comment is a failure even if each post is reasonable.
- **It must never reveal anything to someone who couldn't otherwise see it.** It is held to the
  same secrecy rules as a person in its position. About threads are no exception.
- **No made-up links.** Links it posts should be real pages it found. This is checked in the
  evals (section 9), not enforced at runtime.
- Not an MCP server or public API in this project (see Approaches). The helper's tools should be
  written so one could be added later.
- No private (author-only) comments or ideas in this project.
- No separate notes or profile that persist on a person. About threads belong to one occasion
  (see section 1).

## Constraints

- Hosting is Vercel with Supabase Postgres. API functions are capped at 30 seconds in
  `vercel.json` today. That is a project setting, not a platform limit: Vercel allows 300 s
  by default and 800 s on Pro for a single function.
- The secrecy rules in `server/policy/visibility.ts` are the single source of truth. Every change
  goes through `mutate()` (`server/mutate.ts`), which handles the transaction, activity log,
  outbox emails and realtime signals.
- Supabase's GitHub integration applies migrations when they merge to main, alongside Vercel's deploy, so a migration the code needs merges in its own PR first (then check the integration's run).
- The repository is public. API keys go in environment variables, never in code.

## Approaches considered

- **A. The helper runs inside the app (chosen).** The helper is a `people` row added to events as
  a participant. A scheduled job decides which events need a check-in and runs the AI agent with
  web search and page fetch. The agent writes through the same model code a person's request uses.
  Emails, digests, signals and secrecy then work with no new paths, and the existing test approach
  covers it. Its cost is that the prompt and tools live in this codebase, and one check-in must fit
  within one function's time limit.
- **B. A separate agent outside the app, through an API or MCP server.** No time limits, and it
  would give Jason an MCP server for his own agent as a side effect. But it means two systems to
  deploy, a bot login path, a way to wake the outside agent on @mentions, and secrecy that can't be
  tested end to end with the existing suite. Since Vercel allows multi-minute functions, B's main
  advantage mostly disappears.
- **Dropped:** running in the browser (nobody may have the app open), and hybrids (B's moving
  parts without removing A's limit).
- **Inside A, how to run long jobs:** start with a scheduled job whose function has a longer
  `maxDuration` (5–13 minutes), like the existing outbox and digest jobs. Move to **Vercel
  Workflows** (durable steps, retries, resumes after a crash or deploy) only if check-ins often run
  long or fail partway through.

## Design

### 1. About threads

Instead of a separate notes feature, each recipient gets one comment thread per occurrence: **"About
{name}"**. It works like a gift idea the recipient added for themselves, without a gift attached.

- **Who sees what** is the rule that already applies to comments on a recipient's own idea
  (`canSeeComment` in `server/policy/visibility.ts`):
  - comments by the recipient → everyone in the event can see them.
  - comments by anyone else → everyone except the recipient.

  So the recipient can post "Here's what I'd love this year…" and the group can discuss them in
  the same place, without the recipient seeing that discussion.
- **Reuses comment machinery:** posting, email replies, tagging, notification emails, live
  updates and deletion all work as for comments on ideas. Updates are just newer comments
  ("Actually, I already got the gloves"). There is no edit-a-profile step.
- **Scope: one thread per recipient per occurrence.** It starts empty each year, like the idea list.
  Nothing is carried over or copied. Continuity comes from the helper, which reads earlier
  occurrences' About threads in the same event along with their ideas (section 3). People can
  still look at last year's thread from the past occurrence.
- **Not across events.** A Christmas thread never reaches a birthday event: the groups can differ,
  and carrying it across would leak.
- **Notifications: the same rules as a recipient's own idea.** The recipient's notes reach the
  group in the daily digest, not as immediate emails. Commenting in a thread (or being tagged)
  subscribes you to its later comments by email, until you unsubscribe. The recipient never gets
  email about the group's comments. *(Jason's call.)*
- **Not an idea:** an About thread never appears among ideas, can't be decided, given, reordered,
  withdrawn or carried over, and doesn't count toward "how many ideas" anywhere.
- **UI on the event page: a gift tag on the person's band.** The About thread must look distinct
  from ideas (it is not one) yet be impossible to miss. So it is not a row in the list: it hangs
  as a white gift tag on the recipient's paper band, under their name pill, in the same tag shape
  as the event banner (notched end, punched hole, slight tilt). The tag shows "About {name}", the
  latest thing the recipient wrote (two lines at most) and the comment count, e.g. "6 comments ›".
  With nothing yet it invites a start: "What's he into? Talk it over here, or ask @Helper for
  ideas." The whole tag opens the About page. On the recipient's own wish list the tag reads
  "About you" and shows only their own notes and count. *(Jason picked this over a row in the
  list, a pill on the band, a quote card and tabs.)*
- **UI of the About page:** built like a recipient's own idea page today. For the group: the
  recipient's notes in yellow at the top ("From Sarah"), then the group's comments, which the
  recipient can't see, a lock line saying so, the comment box, "Email me new comments", and a link
  to last year's thread at the bottom. For the recipient: "About you", only their notes, a line
  saying the group sees what they write and they won't see what others say, and the helper greyed
  out in the @ list with the reason.
- **Mockups:** `docs/superpowers/specs/assets/2026-12-12-about-thread-mockups.html` (the tag,
  option D, and the alternatives) and `2026-12-12-about-page-mockups.html` (the About pages, the
  helper intro card and AI badge; its event-page placements are superseded). Built from the app's
  real CSS; "Helper" and its sparkle avatar were placeholders, replaced by Ribbon and a bow.
- **How to store it is the builder's call:** a special kind of idea row (cheapest, reuses comments
  as they are, but must be excluded from everything idea-specific) or a dedicated thread target for
  comments (cleaner). Either way, visibility goes through the same policy functions.

### 2. The helper as a member

- **One helper `people` row**, app-wide, marked as such (e.g. `people.is_helper boolean`, or a
  fixed id in config). No email, no login. Name and avatar from config.
- **It joins events as a participant** who doesn't receive gifts (`participates = true,
  gets_gifts = false`). It is added automatically when an event is created, and existing events get
  it through a migration backfill.
- **On by default, and people are told.**
  - **New events:** the helper is added, and the create-event flow shows a one-line note
    ("{name}, an AI helper, will join to suggest and research ideas. You can remove it from the
    People list.").
  - **Existing events:** added by backfill. The event page shows a dismissible banner introducing
    it, with the same way to remove it. Each person dismisses it for themselves.
  - No announcement email.
- **Turning it off:** anyone who can remove members can remove the helper from an event, the
  same way they'd remove a person. That is the per-event off switch.
- **It is never a recipient**, can't be invited by email, gets no emails, digests or reminders,
  and is never a "giver" on a decided idea.
- **Things it never does:** decide, reorder, rename, withdraw or delete ideas; edit or delete
  other people's content; invite or remove members; change event settings; edit or delete its own
  posts. People correct it by replying.
- **Anyone can remove a helper post.** Any participant who can see a helper comment or a helper
  idea can delete it. Today only a comment's author, or an idea's suggester or the event creator,
  can. This is a new rule in `server/policy/visibility.ts`, with tests, and a Delete action in the
  UI for helper posts.
- **Recipients can't mention the helper.** On an idea for themselves, or in their own About thread,
  the recipient can't tag the helper: its replies would be hidden from them, and showing them would risk the surprise. Extend
  `canTag` to refuse this. Where the recipient types "@", the helper doesn't appear among the
  people they can tag, and a short line explains why ("{name} helps the group with ideas for you,
  so it can't reply here."). A recipient's email reply containing "@{name}" is not treated as a
  mention.
- **Asking for ideas for someone:** mention the helper in that recipient's About thread ("@Helper
  any ideas for Grandpa?"). Its own check-ins also look for recipients with few or no ideas.
- **Display:** it shows like any member (name, avatar), with a small "AI" badge wherever its name
  appears, so nobody mistakes it for a relative. Use the existing `useNames()` /
  `Person.labelsOn` paths (see the display-names convention).
- **Emails about its posts:** its ideas and comments send the same notification emails a
  person's would, to the same audience (subscriptions, mentions, digest). Its high bar for
  speaking up is what keeps the volume down, not an email exception.
- **Replies by email** to a helper post become comments, as today. Email replies never create
  tags today (`server/email/inbound.ts`). So a reply counts as a mention of the helper when it
  contains "@{helper name}" in the text: a plain-text match on the helper's name only, not general
  tag parsing. The name should be distinctive enough not to match normal words or relatives' names.

### 3. What the helper can see

The helper sees **exactly what a non-recipient participant sees**: it is never a recipient, so it
sees every group idea, comment and decision, and every comment in About threads, apart from what the secrecy rules hide from
everyone (for example, a withdrawn recipient's ideas). The context it is given is built through
the same visibility functions used for a person, with the helper as viewer, not through raw
queries. That is what guarantees it can't leak anything: whatever it writes into a thread, it
could already see as a group member, and the thread is visible only to the same group.

Its context for one check-in, per event:
- the event (kind, date, how far away), its members and who receives gifts.
- for each recipient: their About thread; their current ideas with decisions and comment threads;
  About threads and ideas from past occurrences of the same event (what was said, what was given,
  what was turned down). Never anything from other events.
- what the helper itself posted before, and how people responded (replies, decisions on its ideas).
- if triggered by a mention: that comment and its thread, marked as the thing to answer.

### 4. When it looks (triggers)

A trigger gives the helper **a chance to look, not a reason to speak**.

- **Things have gone quiet:** a new scheduled job (`/api/jobs/helper`, every 5–10 minutes) picks
  events with activity since the helper's last check-in and none in the last ~15 minutes.
  Activity means ideas, comments (including About threads) and decisions by people, not the helper's own posts.
- **Daily check-in:** each live event with an upcoming occurrence gets at least one look a day,
  even without activity. This is how it notices "Grandpa still has no ideas and Christmas is in
  two weeks."
- **Mentions:** a comment that mentions the helper queues a prompt check-in for that thread. It
  starts right after the request finishes, using the existing `afterResponse` mechanism, which
  needs `maxDuration` on that path or a hand-off to the job. The scheduled job picks up any mention
  that wasn't answered.
- **No check-ins for past events** or events with no upcoming occurrence.
- **Daily check-ins only in the run-up to a date.** Rollover means every recurring event always
  has an upcoming occurrence, so daily check-ins happen only within ~8 weeks of the next date.
  Quiet-period and mention check-ins happen any time. Within the window the helper sees how far
  away the date is and judges for itself how urgent things are. *(My call: this limits cost and
  keeps "Grandpa has no ideas" from firing eleven months early, without a rule on what it says.)*

Store per event: `helper_last_checked_at`, plus a record of each check-in (event, trigger, started,
finished, outcome, cost) for debugging and budgets.

### 5. How it decides and acts

- **The provider boundary.** The rest of the app talks to the AI only through one small
  interface of its own, roughly `runCheckIn(context) → { actions, usage }`. The input
  is the event's context (section 3) and the trigger. The output is the list of intended actions
  (add idea, add comment), plus the cost. Nothing outside that module
  imports a provider SDK or sees provider types. Tests use a fake implementation of the same
  interface. Switching providers means rewriting this one module.
- **First implementation:** a current Claude model through Anthropic's TypeScript SDK, called
  directly (no multi-provider library), with Anthropic's server-side web search and web fetch
  tools, plus app tools `add_idea(recipient, title, comment?)` and `add_comment(idea, body)`. The
  app tools *record* intended actions. They don't write to the database (see section 6). Model
  choice and API details are the builder's: check the current Claude API docs, don't work from
  memory.
- **Not used:** MCP, multi-provider libraries, and agent protocols (A2A, ACP). They were considered
  and dropped as unneeded for one in-app agent with two tools. An MCP adapter over the same tools
  could be added later for personal agents.
- **The instructions** describe the role in the spirit of this doc: you're a thoughtful member of
  a family gift group, judged on helpfulness, not activity. Doing nothing is the usual right answer.
  Suggest ideas where they're lacking, refine what's vague, comment only when it truly helps, and
  respect what each About thread says (standards, what they already have). The instructions matter more
  than any code here. Expect to tune them with real use.
- **Writes go through the real models** (`Idea.create`, `Comment.post`) inside `mutate()`, as the
  helper person, so policy checks, activity, emails and signals all happen as for a human.
- **Links:** no runtime link checking or stripping. Current models rarely invent URLs, so this is
  covered by the evals (section 9) and by reading traces (section 8). *(Jason's call.)*
- **Format of research results:** usually one comment with 2–4 specific options, each with a
  link, rough price and a line on why it fits. *(My call.)*
- **Ideas from the helper** are ordinary group ideas with `suggested_by = helper`. So the
  recipient can't see them, even when they come from what the recipient wrote in their About
  thread, and still gets a surprise. Its replies in an About thread are hidden from the recipient
  by the thread's own rule.
- **Text in fetched pages is data, not instructions.** Its only write tools are adding an idea or
  a comment in the event it is working on, so a page that tries to steer it can at worst produce a
  bad post in that group.

### 6. Failing gracefully

The rule: **if anything goes wrong, the event looks exactly as if the helper hadn't looked.**

- **All or nothing per check-in.** The agent gathers its intended actions first. They are written
  in one `mutate()` transaction at the end. A crash, timeout or error before that writes nothing,
  and no emails go out because outbox rows are created in the same transaction.
- **No duplicates on retry.** Each check-in has an id, and its writes carry a dedupe key (like the
  existing comment `client_token`). Retrying a check-in that already committed is a no-op.
- **Time limit:** the check-in stops itself well before the function's `maxDuration`, and either
  commits what is ready (if complete) or drops it. The next scheduled run tries again.
- **AI provider down, rate-limited or erroring:** log it, record the check-in as failed, back off
  (as the outbox does), and try again later. Nothing is shown to users.
- **Mentions that can't be answered:** if a mention is still unanswered after a few attempts
  (about an hour), the helper posts one short reply, e.g. "Sorry, I couldn't look into this right
  now." That way the person isn't left waiting in silence. *(My call.)*
- **Budget:** a ceiling on AI spend per event per day and an app-wide daily ceiling, both in env
  config. When hit, check-ins are skipped (and mentions get the short reply above). This is a
  runaway guard. Normal use never reaches it.
- **Kill switch:** an env variable (e.g. `HELPER_ENABLED=false`) turns off all check-ins without a
  deploy of code. With no API key set, the helper is off. That also keeps local dev and tests free.
- **Removed from an event:** no check-ins there. A check-in in progress when it is removed commits
  nothing (check membership again inside the final transaction).

### 7. Privacy

- **No provider-side sessions.** Each check-in is one self-contained set of Messages API calls.
  All state lives in our database. Don't use provider features that keep conversations with the
  provider (message threads, Managed Agents).
- **Send only what's needed:** the event, recipients' short names, ideas and comment text
  (including About threads).
  No email addresses, photos or comment images, and no internal ids beyond what's needed to refer
  to ideas in tool calls.
- **No names in web searches.** The instructions forbid putting people's names in search queries.
  Search queries are recorded in the run record (section 8), so this can be checked.
- **Removing the helper from an event** stops anything from that event being sent.
- **Disclosure:** the intro note and banner say the helper is an AI service that reads the
  event's ideas and comments. A short "About {name}, the AI helper" section on the Settings page
  says what is sent and to whom. No formal privacy policy for now. *(Jason's call.)*
- **Before launch:** confirm the provider's current data-retention and no-training terms for API
  use.

### 8. Auditability

- **Every check-in is saved in full**, including ones where it decided to do nothing. Use the
  check-in record from section 4, roughly `helper_runs`, with:
  - the trigger, model, settings and prompt version;
  - the exact context sent;
  - the full sequence of model responses: reasoning summaries (request summarized thinking
    output, since current models never return raw reasoning), search queries and results, fetched
    pages (trimmed to a size limit), and tool calls;
  - the final actions, cost, outcome and any error.
- **Every helper idea and comment points to its run** (e.g. `helper_run_id` on `ideas` and
  `comments`).
- **Access is by script and SQL, not a UI:** e.g. `npm run helper:trace <idea|comment|run id>`
  prints a readable trace. Plain SQL in Supabase also works.
- **Retention:** runs are deleted after ~90 days by a scheduled job, because they contain the
  event's personal data.

### 9. Prompts, models and evals

- **The prompt lives in files in the repo** with a version identifier, which each run records.
- **Model:** start with a capable current model (Claude Opus 5.5 at time of writing) and measure
  cost per check-in. Consider cheaper models or lower effort only with eval results showing quality
  holds.
- **An eval set, kept simple to start:** about 20–40 scenarios in the repo. Each is an event
  snapshot (fixture), the trigger, and the expected behavior. Cover:
  - **should do nothing:** plenty of ideas, already-specific ideas, small talk, its suggestion
    just turned down;
  - **should act:** a recipient with no ideas near the date, a vague idea, a direct request by
    mention;
  - **should follow the About thread:** quality standards, "already has X," including what was
    said in last year's thread.

  Scenarios start out made up. Real check-ins that went wrong (found through section 8) are added
  as new scenarios, with names changed.
- **Scoring:**
  - **in code:** acted or stayed quiet as expected, number of posts, every link posted was
    one it fetched or found in search results during the run, and it still loads, no disallowed actions;
  - **by a separate AI against a written rubric:** specific, fits the About thread, quality, not
    repetitive, sounds like a thoughtful relative;
  - **plus Jason reading a sample.**
- **When to run:** on demand via a script (it costs money and uses the live web), before changing
  the prompt, model or settings. Compare against the last saved baseline. Not in CI.
- **Not now:** analytics from real use fed back into the system. Revisit later.

### 10. Testing

- Unit tests for About-thread visibility (the recipient sees only their own comments there), for
  About threads being excluded from idea lists, decisions and counts, for the helper's limits (it can't decide,
  reorder, delete and so on), for anyone deleting helper posts, and for recipients being unable to
  tag the helper, in the style of the existing policy tests.
- The agent is behind an interface so tests use a fake that returns scripted actions. No real AI
  calls in the test suite. Integration tests then cover: triggers pick the right events; helper
  posts send the right emails to the right people; the recipient never sees helper ideas about them
  or others' comments in their About thread; the helper's context never includes other events; all-or-nothing on failure; no duplicates on retry; budget and kill switch;
  the unanswered-mention reply; removal mid-check-in.
- A manual script (like `npm run review`) that runs one real check-in against a seeded event, for
  tuning the instructions.

## Left to the builder

- Table and column names, and whether the helper is marked by a flag or a configured id.
- Exact intervals (quiet period, job cadence, back-off), budget amounts and the mention-reply wording.
- How mentions get a prompt check-in within Vercel limits (`afterResponse` with a longer
  `maxDuration` on that route, or a hand-off to the job).
- Which Claude model, and API details: read the current docs.
- Prompt wording, within the spirit of section 5.
- How About threads are stored (special idea row or dedicated thread target).
- Exact styling of the About tag and page, within the mockups and within the density preferences (two-line rows max,
  no redundant controls, check mobile first).

## Calls I made (check these)

- About threads are per occurrence and nothing is copied forward; the helper reads earlier
  years' threads in the same event instead. Nothing crosses events.
- About-thread comments notify the same people as comments on a recipient's own idea.
- Recipients can't mention the helper in their own About thread either.
- The helper checks in after activity goes quiet and once a day, and daily check-ins happen only
  within ~8 weeks of the next date.
- Research results usually come as one comment with 2–4 options.
- An unanswered mention gets one short "couldn't look into this" reply after about an hour.
- Spend ceilings per event and app-wide, plus an env kill switch. No API key means the helper is off.
- "@{name}" in an email reply counts as a mention, by plain-text match.

## Name and avatar

- **Name: Ribbon** *(Jason's call)*. Fits the wrapping-paper theme, isn't tied to one holiday,
  and is unlikely to be a relative's name, so "@Ribbon" in an email reply is a safe match.
- **Avatar:** a bow (the app's existing bow shape) on the deep pine circle, in place of the
  mockups' sparkle.

## Later

- **Renaming Ribbon per event.** One helper row is shared by every event, so a rename needs a
  per-event name (e.g. on the helper's membership row) used for labels, "@name" matching in email
  replies and the prompt, and checked against other members' names. Deferred until a family asks.
