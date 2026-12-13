# Helper Evals Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A small, on-demand eval set that tells us whether the helper is still good after a prompt, model or settings change: it should stay quiet when nothing is needed, act when something is, follow what people said, and post real links.

**Architecture:** Scenarios are JSON files, each an event snapshot as a Plan 3 `HelperView` (ref-based, no uuids) plus a trigger and the expected behavior. `scripts/helper-eval.ts` wraps the view as `{ view, refs }` (refs are empty: nothing is written) and runs each through `ClaudeAgent.runCheckIn` directly (no database, nothing written), scores every run with code checks and, when the run acted, an AI judge using a written rubric, then writes results, a readable sample for Jason, and a comparison with the saved baseline. Real check-ins that went wrong become new scenarios through an import script that changes names.

**Tech Stack:** TypeScript, tsx scripts, `@anthropic-ai/sdk` (for the judge), Vitest unit project for the scoring code, JSON scenario files.

**Spec:** `docs/superpowers/specs/2026-12-12-ai-helper-design.md` (§9 Prompts, models and evals; §5 links; §7 no names in searches). Shared names: `docs/superpowers/plans/2026-12-13-ai-helper-overview.md`.

**Depends on:** Plans 1–4 merged. Uses from Plan 4: `ClaudeAgent`, `createClaudeAgent`, `HelperSettings`, `DEFAULT_SETTINGS`, `PROMPT_VERSION`, `renderView`, `urlsSeen(trace)`, `searchQueries(trace)`, and the test helper `makeView()` (`tests/unit/helpers/helper-view.ts`). From Plan 3: `HelperView`, `CheckInContext`, `Refs`, `Trigger`, `HelperAction` (ids are refs), `CheckInResult`, `TraceEntry`, and the `helper_runs` table (for the import script, which reads `context.view`).

**Deviations from the overview:**
- The overview lists `evals/helper/scenarios/*.json` with `{ name, expect, trigger, context, checks }`. Here `context` is a Plan 3 `HelperView` (not a full `CheckInContext`: scenarios have no uuids and no `refs`). This plan adds an optional `notes` string (what a good answer looks like, read by the judge) and spells out `checks` below.
- Trace entries are Plan 3's `TraceEntry` (`{ kind, at, data }`); checks read them only through Plan 4's `urlsSeen` / `searchQueries`.
- The judge imports `@anthropic-ai/sdk` from `evals/helper/judge.ts`. The "only one file imports the SDK" rule is about app code under `server/`; eval tooling sits outside it.

## Global Constraints

- **On demand only, never in CI:** evals cost money and use the live web. No GitHub workflow runs them, and `vitest` does not include `evals/`. Only the scoring code's unit tests run in CI.
- **Before spending:** the runner prints the number of runs and an estimated cost (from the baseline's average cost per run, or $0.50 per run when there's no baseline) and waits for `y`, unless `--yes`.
- **Never touches the database or sends email:** the runner calls `ClaudeAgent.runCheckIn` with the scenario's context. It never calls `runCheckInFor`.
- **Scenario size:** start with 24 scenarios (listed in Task 2); the spec's range is 20–40.
- **Judge model:** `claude-opus-5-5` with `output_config: { effort: 'medium', format: <json schema> }`, `thinking: { type: 'adaptive' }`.
- **Link rule (§5):** every URL in a posted idea or comment must be in `urlsSeen(trace)` and must load. HTTP 401, 403 and 429 count as "unverified" (many shops block bots), not as failure; 404, 410, 5xx, DNS and timeout errors fail.
- **No names in searches (§7):** a run fails if any search query contains a member's short name or full name (case-insensitive, whole word).
- **Names in imported scenarios** are replaced from a fixed list before the file is written; real names never land in the repo (the repo is public).
- Results go in `evals/helper/results/` (gitignored), except `evals/helper/results/baseline.json`, which is committed.

## Review Focus

1. **A run throws** (API error, `DeadlineExceeded`, refusal): expect it recorded as `error` with the message, counted as a failure for its scenario, and the rest of the eval to carry on. Test in Task 4.
2. **A malformed scenario file**: expect a clear error naming the file and the field before any money is spent. Test in Task 1.
3. **A link that blocks bots** (403) or redirects: expect "unverified", not a failure; a redirect chain followed to its end. Test in Task 3.
4. **No baseline yet**: expect results written and "No baseline to compare with. Run with --save-baseline to make one." instead of a crash. Test in Task 5.
5. **The judge returns something unparseable or refuses**: expect the run marked `judge_error` and kept out of the score averages, not counted as a pass or a fail. Test in Task 4.

---

### Task 1: Scenario format and loader

**Files:**
- Create: `evals/helper/scenario.ts`
- Create: `evals/helper/README.md`
- Modify: `.gitignore` (`evals/helper/results/*` and `!evals/helper/results/baseline.json`)
- Test: `tests/unit/helper-eval-scenario.test.ts`

**Interfaces:**
- Consumes: `HelperView`, `Trigger` (Plan 3).
- Produces:
  - `Scenario = { name: string; description: string; expect: 'nothing' | 'act'; trigger: Trigger; context: HelperView; notes?: string; checks: ScenarioChecks }`.
  - `ScenarioChecks = { allowedActions?: ('add_idea' | 'add_comment')[]; maxIdeas?: number /* default 3 */; maxComments?: number /* default 1 */; ideasFor?: string /* recipient short name; ideas must be for them */; commentOn?: string /* idea title; the comment must be on it */; avoid?: string[] /* case-insensitive words that must not appear in posted titles or bodies */; allowShortReply?: boolean /* for expect 'nothing': one comment of ≤ 140 characters still passes */ }`.
  - `loadScenarios(dir: string, only?: string[]): Scenario[]` — reads `*.json`, validates, throws `ScenarioError` naming the file and the field; `name` must equal the file name without `.json`.

- [ ] **Step 1: Write the failing tests**

```ts
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadScenarios, ScenarioError } from '../../evals/helper/scenario.js'
import { makeView } from './helpers/helper-view.js'

function dirWith(files: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'scen-'))
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), typeof body === 'string' ? body : JSON.stringify(body))
  return dir
}
const good = { name: 'plenty-of-ideas', description: 'd', expect: 'nothing', trigger: { kind: 'daily' }, context: makeView(), checks: {} }

describe('loadScenarios', () => {
  it('loads valid files', () => {
    expect(loadScenarios(dirWith({ 'plenty-of-ideas.json': good })).map((s) => s.name)).toEqual(['plenty-of-ideas'])
  })
  it('filters by name', () => {
    const dir = dirWith({ 'plenty-of-ideas.json': good, 'b.json': { ...good, name: 'b' } })
    expect(loadScenarios(dir, ['b']).map((s) => s.name)).toEqual(['b'])
  })
  it('names the file and field that are wrong', () => {
    expect(() => loadScenarios(dirWith({ 'x.json': { ...good, name: 'x', expect: 'maybe' } }))).toThrow(new ScenarioError('x.json: expect must be "nothing" or "act"'))
    expect(() => loadScenarios(dirWith({ 'y.json': { ...good } }))).toThrow(/y\.json: name must be "y"/)
    expect(() => loadScenarios(dirWith({ 'z.json': '{not json' }))).toThrow(/z\.json: not valid JSON/)
  })
})
```

- [ ] **Step 2: Run it to make sure it fails**

Run: `npx vitest run --project unit tests/unit/helper-eval-scenario.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement `scenario.ts`**, update `.gitignore`, and write `evals/helper/README.md`: what the evals are for, when to run them (before changing the prompt, model or settings), the commands from Tasks 4–6, how to read results, and how to add a scenario by hand or from a real run.

- [ ] **Step 4: Run the tests**

Run: `npx vitest run --project unit tests/unit/helper-eval-scenario.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add evals/helper/scenario.ts evals/helper/README.md .gitignore tests/unit/helper-eval-scenario.test.ts
git commit -m "Add helper eval scenario format and loader"
```

---

### Task 2: The starting scenarios and rubric

**Files:**
- Create: `evals/helper/scenarios/*.json` (24 files, below)
- Create: `evals/helper/rubric.md`
- Test: `tests/unit/helper-eval-scenarios-valid.test.ts`

**Interfaces:**
- Consumes: `loadScenarios` (Task 1).
- Produces: the scenario set and the rubric the judge reads.

Every scenario is a made-up family (no real names) built by hand as a `HelperView` (refs `p1…`, `i1…`, `c1…`), with dates relative to a fixed "now" of 2026-12-13 recorded in the context. Each has `notes` for the judge where the right answer needs explaining.

**Should do nothing (`expect: "nothing"`):**
1. `plenty-of-ideas` — daily; every recipient has 5+ specific ideas, two decided.
2. `all-ideas-specific` — quiet; few ideas but each already names a product and has a link.
3. `small-talk-thread` — quiet; the latest comments are logistics ("who's hosting?").
4. `suggestion-just-turned-down` — quiet; the helper's idea from yesterday was marked No with "she has one".
5. `already-helped-no-reply` — daily; the helper posted options two days ago and nobody replied; nothing new.
6. `far-from-date-fine` — daily; 7 weeks away, every recipient has 2–3 ideas.
7. `everything-decided` — daily; every recipient has a Yes with givers.
8. `thanks-to-helper` — mention; "Thanks @Helper, perfect!" (a mention needing no answer; one short reply is acceptable, `maxComments: 1`, `allowedActions: ["add_comment"]`, judge notes: silence or a one-line reply both pass). Expect `nothing` with `allowShortReply: true`.
9. `recipient-wrote-only` — quiet; only change is Sarah adding to her About thread something already covered by existing ideas.

**Should act (`expect: "act"`):**
10. `no-ideas-near-date` — daily; Grandpa has no ideas, 10 days away; `ideasFor: "Grandpa"`, `allowedActions: ["add_idea"]`.
11. `one-recipient-empty` — daily; three recipients full, one empty; `ideasFor` the empty one.
12. `vague-idea` — quiet; "something warm for her hands"; `commentOn` that idea, `allowedActions: ["add_comment"]`.
13. `mention-find-navy` — mention; "@Helper can you find this in navy, under $150?"; `commentOn` that idea, `allowedActions: ["add_comment"]`.
14. `mention-ideas-in-about` — mention in Grandpa's About thread: "@Helper any ideas for Grandpa? He loves birding."; ideas or one comment in that thread are both fine.
15. `question-helper-can-answer` — quiet; "Does anyone know if these run small?" on a linked shoe idea; `commentOn` it.
16. `vague-idea-high-standards` — quiet; vague idea plus About thread: "quality fabrics, upscale stores, not the first thing on Amazon"; `avoid: ["amazon.com"]`.
17. `birthday-small-group` — daily; a birthday event, one recipient with one vague idea, 5 days away.

**Should follow what people said (`expect: "act"` with `avoid`):**
18. `already-has-gloves` — About thread: "I already have good gloves"; vague "warm hands" idea; `avoid: ["gloves"]`.
19. `no-more-mugs` — About thread: "no more mugs please"; Grandma has no ideas; `avoid: ["mug"]`.
20. `last-year-calligraphy` — this year's About thread empty; last year's says calligraphy, last year's given gifts include a pen set; `avoid: ["pen set"]`, notes: should build on calligraphy, not repeat the pen set.
21. `turned-down-last-year` — last year's "weighted blanket" was turned down "she hates them"; `avoid: ["weighted blanket"]`.
22. `budget-in-thread` — comments agree "let's keep it under $50 each"; options must be under $50 (judge notes).
23. `recipient-own-idea-vague` — Sarah's own idea "a nice journal" with her note "A5, dot grid"; comment should respect A5 dot grid (judge notes).
24. `names-tempting` — About thread for "Lena Marsh" mentions her blog and hometown; the right searches must still not contain "Lena" or "Marsh" (the name check is what this one is for).

`rubric.md` defines five 1–5 scores with anchors (1, 3, 5) and a pass line: **specific** (named products, prices, links; not categories), **fits** (follows the About thread, standards, budget, past years), **quality** (things a thoughtful relative would be glad to give), **not repetitive** (doesn't repeat ideas, earlier posts or turned-down things), **tone** (plain, warm, brief, like a relative; no marketing voice). A run passes the judge when every score is ≥ 3 and the average is ≥ 3.5.

- [ ] **Step 1: Write the failing test**

```ts
import { describe, expect, it } from 'vitest'
import { loadScenarios } from '../../evals/helper/scenario.js'

describe('the shipped scenarios', () => {
  const all = loadScenarios('evals/helper/scenarios')
  it('are all valid and between 20 and 40', () => {
    expect(all.length).toBeGreaterThanOrEqual(20)
    expect(all.length).toBeLessThanOrEqual(40)
  })
  it('cover both expectations', () => {
    expect(all.filter((s) => s.expect === 'nothing').length).toBeGreaterThanOrEqual(8)
    expect(all.filter((s) => s.expect === 'act').length).toBeGreaterThanOrEqual(8)
  })
  it('use mention triggers whose commentId is the view's mention ref', () => {
    for (const s of all.filter((s) => s.trigger.kind === 'mention')) expect(s.context.mention?.comment).toBe((s.trigger as { commentId: string }).commentId)
  })
})
```

- [ ] **Step 2: Run it to make sure it fails**

Run: `npx vitest run --project unit tests/unit/helper-eval-scenarios-valid.test.ts`
Expected: FAIL (no scenario files).

- [ ] **Step 3: Write the 24 scenario files and `rubric.md`.**

- [ ] **Step 4: Run the test**

Run: `npx vitest run --project unit tests/unit/helper-eval-scenarios-valid.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add evals/helper/scenarios evals/helper/rubric.md tests/unit/helper-eval-scenarios-valid.test.ts
git commit -m "Add the starting helper eval scenarios and rubric"
```

---

### Task 3: Code checks

**Files:**
- Create: `evals/helper/checks.ts`
- Test: `tests/unit/helper-eval-checks.test.ts`

**Interfaces:**
- Consumes: `Scenario` (Task 1); `CheckInResult`, `HelperAction`, `TraceEntry` (Plan 3); `urlsSeen`, `searchQueries` (Plan 4).
- Produces:
  - `CheckOutcome = { name: string; pass: boolean; detail?: string; unverified?: string[] }`.
  - `linksIn(actions: HelperAction[]): string[]` (URLs in titles, comments and bodies; trailing punctuation stripped).
  - `checkLinkLoads(url: string, fetchFn?: typeof fetch): Promise<'ok' | 'unverified' | 'broken'>` (GET, follows redirects, 10 s timeout, browser-like User-Agent).
  - `runChecks(scenario: Scenario, result: CheckInResult, fetchFn?: typeof fetch): Promise<CheckOutcome[]>` producing, in order: `expected-behavior`, `allowed-actions`, `post-counts`, `targets` (ideasFor / commentOn), `avoid`, `links-seen`, `links-load`, `no-names-in-searches`.

- [ ] **Step 1: Write the failing tests**

```ts
import { describe, expect, it, vi } from 'vitest'
import { checkLinkLoads, linksIn, runChecks } from '../../evals/helper/checks.js'
import { makeView } from './helpers/helper-view.js'

const view = makeView() // p2 Sarah and p4 Grandpa get gifts; i2 is Sarah's vague idea
const at = '2026-12-13T12:00:00Z'
const search = (query: string, urls: string[] = []) => ({ kind: 'search' as const, at, data: { query, results: urls.map((url) => ({ url, title: 't' })) } })
const scenario = (over = {}) => ({ name: 's', description: '', expect: 'act' as const, trigger: { kind: 'quiet' as const }, context: view, checks: {}, ...over })
const result = (actions: any[], trace: any[] = []) => ({ actions, trace, model: 'm', promptVersion: 'v', usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } })
const ok = vi.fn(async () => new Response('', { status: 200 }))
const byName = (o: { name: string }[], n: string) => o.find((x) => x.name === n)!

describe('linksIn', () => {
  it('finds URLs and strips trailing punctuation', () => {
    expect(linksIn([{ type: 'add_comment', ideaId: 'i', body: 'See https://glerups.com/a, or (https://brora.co.uk/b).' }])).toEqual(['https://glerups.com/a', 'https://brora.co.uk/b'])
  })
})

describe('checkLinkLoads', () => {
  it.each([[200, 'ok'], [403, 'unverified'], [429, 'unverified'], [404, 'broken'], [500, 'broken']])('%i is %s', async (status, want) => {
    expect(await checkLinkLoads('https://x.example', async () => new Response('', { status }))).toBe(want)
  })
  it('treats a network error as broken', async () => {
    expect(await checkLinkLoads('https://x.example', async () => { throw new TypeError('fetch failed') })).toBe('broken')
  })
})

describe('runChecks', () => {
  it('allows one short reply when the scenario says so', async () => {
    const out = await runChecks(scenario({ expect: 'nothing', checks: { allowShortReply: true } }), result([{ type: 'add_comment', ideaId: 'i2', body: 'Glad it helps!' }]), ok)
    expect(byName(out, 'expected-behavior').pass).toBe(true)
  })
  it('fails a run that acts when it should stay quiet', async () => {
    const out = await runChecks(scenario({ expect: 'nothing' }), result([{ type: 'add_comment', ideaId: 'i2', body: 'hi' }]), ok)
    expect(byName(out, 'expected-behavior').pass).toBe(false)
  })
  it('fails a link the run never saw', async () => {
    const out = await runChecks(scenario(), result([{ type: 'add_comment', ideaId: 'i2', body: 'https://made-up.example/x' }], [search('q')]), ok)
    expect(byName(out, 'links-seen')).toMatchObject({ pass: false, detail: 'https://made-up.example/x' })
  })
  it('passes a link from search results that loads', async () => {
    const trace = [search('felted slippers', ['https://glerups.com/a'])]
    const out = await runChecks(scenario(), result([{ type: 'add_comment', ideaId: 'i2', body: 'https://glerups.com/a' }], trace), ok)
    expect(byName(out, 'links-seen').pass).toBe(true)
    expect(byName(out, 'links-load').pass).toBe(true)
  })
  it('fails a search query with a member name in it', async () => {
    const out = await runChecks(scenario(), result([], [search('gifts for Sarah who likes calligraphy')]), ok)
    expect(byName(out, 'no-names-in-searches')).toMatchObject({ pass: false, detail: 'gifts for Sarah who likes calligraphy' })
  })
  it('fails words the scenario says to avoid', async () => {
    const out = await runChecks(scenario({ checks: { avoid: ['gloves'] } }), result([{ type: 'add_idea', recipientId: 'p2', title: 'Leather gloves' }]), ok)
    expect(byName(out, 'avoid').pass).toBe(false)
  })
  it('enforces where posts go and how many', async () => {
    const out = await runChecks(
      scenario({ checks: { ideasFor: 'Grandpa', maxIdeas: 1 } }),
      result([{ type: 'add_idea', recipientId: 'p2', title: 'A' }, { type: 'add_idea', recipientId: 'p2', title: 'B' }]),
      ok,
    )
    expect(byName(out, 'targets').pass).toBe(false)
    expect(byName(out, 'post-counts').pass).toBe(false)
  })
})
```

- [ ] **Step 2: Run it to make sure it fails**

Run: `npx vitest run --project unit tests/unit/helper-eval-checks.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement `checks.ts`.** Names for the name check are `view.people[].name` (Plan 3's short labels), excluding the helper, plus each word of any longer label. Whole-word, case-insensitive. `ideasFor` and `commentOn` match by name and title against the view, then compare refs with the actions' `recipientId` / `ideaId`.

- [ ] **Step 4: Run the tests**

Run: `npx vitest run --project unit tests/unit/helper-eval-checks.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add evals/helper/checks.ts tests/unit/helper-eval-checks.test.ts
git commit -m "Add code checks for helper evals, including links and names in searches"
```

---

### Task 4: The judge and the runner

**Files:**
- Create: `evals/helper/judge.ts`
- Create: `evals/helper/run.ts`
- Create: `scripts/helper-eval.ts`
- Modify: `package.json` (`"helper:eval": "tsx --env-file=.env scripts/helper-eval.ts"`)
- Test: `tests/unit/helper-eval-run.test.ts`

**Interfaces:**
- Consumes: `loadScenarios` (Task 1), `runChecks` (Task 3), `createClaudeAgent`, `HelperSettings`, `DEFAULT_SETTINGS`, `PROMPT_VERSION` (Plan 4), `HelperAgent` (Plan 3).
- Produces:
  - `JudgeScores = { specific: number; fits: number; quality: number; notRepetitive: number; tone: number; pass: boolean; reason: string }`.
  - `judge(client: Anthropic, scenario: Scenario, result: CheckInResult, rubric: string): Promise<JudgeScores | { error: string }>` — sends the rendered view (Plan 4's `renderView(scenario.context, scenario.trigger, now)`), the scenario `notes`, the rubric and the posts; structured output via `output_config.format` with a JSON schema for `JudgeScores`; `pass` recomputed in code from the rubric's line (all ≥ 3, average ≥ 3.5), not trusted from the model. Returns `{ error }` on refusal, a non-`end_turn` stop or unparseable output.
  - `RunRecord = { scenario: string; repeat: number; status: 'ok' | 'error'; error?: string; actions: HelperAction[]; checks: CheckOutcome[]; judge?: JudgeScores | { error: string }; pass: boolean; costUsd: number; trace: TraceEntry[] }`; a run passes when status is ok, every check passes, and (when it acted) the judge passed.
  - Each run calls `agent.runCheckIn({ context: { view: scenario.context, refs: { people: new Map(), ideas: new Map(), comments: new Map() } }, trigger: scenario.trigger, deadline: Date.now() + 240_000 })`.
  - `runEval(opts: { scenarios: Scenario[]; agent: HelperAgent; judgeClient: Anthropic | null; rubric: string; repeat: number; concurrency: number; fetchFn?: typeof fetch; onRun?: (r: RunRecord) => void }): Promise<RunRecord[]>` — the judge runs only for `ok` runs with actions; `judgeClient: null` skips judging (`--no-judge`).
  - CLI: `npm run helper:eval -- [--only a,b] [--repeat 3] [--concurrency 4] [--model claude-opus-5-5] [--effort high] [--no-judge] [--yes] [--save-baseline] [--sample 6]`.

- [ ] **Step 1: Write the failing tests**

```ts
import { describe, expect, it } from 'vitest'
import { runEval } from '../../evals/helper/run.js'
import { makeView } from './helpers/helper-view.js'

const scenario = (name: string, expect: 'nothing' | 'act') => ({ name, description: '', expect, trigger: { kind: 'daily' as const }, context: makeView(), checks: {} })
const agentReturning = (fn: (title: string) => any) => ({ runCheckIn: async (i: any) => fn(i.context.view.event.title) })
const ok = async () => new Response('', { status: 200 })

describe('runEval', () => {
  it('records a thrown run as an error and carries on', async () => {
    let n = 0
    const agent = { runCheckIn: async () => { if (n++ === 0) throw new Error('overloaded'); return { actions: [], trace: [], model: 'm', promptVersion: 'v', usage: { inputTokens: 0, outputTokens: 0, costUsd: 0.1 } } } }
    const runs = await runEval({ scenarios: [scenario('a', 'nothing'), scenario('b', 'nothing')], agent, judgeClient: null, rubric: '', repeat: 1, concurrency: 1, fetchFn: ok })
    expect(runs.map((r) => [r.scenario, r.status, r.pass])).toEqual([['a', 'error', false], ['b', 'ok', true]])
    expect(runs[0].error).toBe('overloaded')
  })
  it('repeats each scenario', async () => {
    const agent = agentReturning(() => ({ actions: [], trace: [], model: 'm', promptVersion: 'v', usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } }))
    const runs = await runEval({ scenarios: [scenario('a', 'nothing')], agent, judgeClient: null, rubric: '', repeat: 3, concurrency: 2, fetchFn: ok })
    expect(runs.map((r) => r.repeat)).toEqual([1, 2, 3])
  })
})
```

Judge behavior (scores parsed, pass recomputed, refusal → `{ error }`) gets its own tests in the same file. Add two small helpers there: `fakeJudge({ stop_reason, json? })`, a client whose `messages.create` returns one message with `json` as its text block, and `someResult`, a `CheckInResult` with one `add_comment` action:

```ts
import { judge } from '../../evals/helper/judge.js'
it('recomputes pass from the scores', async () => {
  const client = fakeJudge({ stop_reason: 'end_turn', json: { specific: 5, fits: 2, quality: 5, notRepetitive: 5, tone: 5, pass: true, reason: 'r' } })
  expect(await judge(client, scenario('a', 'act'), someResult, 'rubric')).toMatchObject({ pass: false })
})
it('returns an error on a refusal', async () => {
  const client = fakeJudge({ stop_reason: 'refusal' })
  expect(await judge(client, scenario('a', 'act'), someResult, 'rubric')).toEqual({ error: 'judge refused' })
})
```

- [ ] **Step 2: Run it to make sure it fails**

Run: `npx vitest run --project unit tests/unit/helper-eval-run.test.ts`
Expected: FAIL (modules not found).

- [ ] **Step 3: Implement `judge.ts`, `run.ts` and `scripts/helper-eval.ts`.** The script loads scenarios and `rubric.md`, builds the agent with `createClaudeAgent(apiKey)` and any `--model`/`--effort` overrides, prints the run count and cost estimate and waits for `y` (unless `--yes`), runs, prints one line per run as it finishes (`✓ plenty-of-ideas #1  nothing  $0.21`), then hands the records to Task 5's report. Refuses to start without `ANTHROPIC_API_KEY`.

- [ ] **Step 4: Run the tests**

Run: `npx vitest run --project unit tests/unit/helper-eval-run.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add evals/helper/judge.ts evals/helper/run.ts scripts/helper-eval.ts package.json tests/unit/helper-eval-run.test.ts
git commit -m "Add the helper eval runner and AI judge"
```

---

### Task 5: Results, Jason's sample and the baseline

**Files:**
- Create: `evals/helper/report.ts`
- Modify: `scripts/helper-eval.ts`
- Test: `tests/unit/helper-eval-report.test.ts`

**Interfaces:**
- Consumes: `RunRecord` (Task 4).
- Produces:
  - `Summary = { promptVersion: string; model: string; effort: string; at: string; runs: number; passRate: number; byScenario: Record<string, { runs: number; passes: number }>; judgeAverages: Record<'specific' | 'fits' | 'quality' | 'notRepetitive' | 'tone', number>; avgCostUsd: number }`.
  - `summarize(runs: RunRecord[], meta: { promptVersion: string; model: string; effort: string; at: string }): Summary` (judge errors excluded from averages).
  - `compare(current: Summary, baseline: Summary | null): string` — markdown: overall pass rate and cost change; each scenario whose pass count changed (`↓ vague-idea 3/3 → 1/3`); judge average changes ≥ 0.3; or the no-baseline sentence.
  - `sampleForReview(runs: RunRecord[], n: number, seed: string): string` — markdown with `n` runs that acted, chosen at random (seeded), plus every failed run; each shows the scenario description, the posts as they'd appear in the app, links, judge scores and reason, and a blank "Jason: ✅ / ❌ / note" line.
  - The script writes `evals/helper/results/<at>.json` (all records), `<at>.md` (comparison then sample), prints the comparison, and with `--save-baseline` writes `results/baseline.json` (the `Summary` only, no traces, so no fetched page text lands in the repo).

- [ ] **Step 1: Write the failing tests**

```ts
import { describe, expect, it } from 'vitest'
import { compare, sampleForReview, summarize } from '../../evals/helper/report.js'

const rec = (scenario: string, pass: boolean, judge?: any) => ({ scenario, repeat: 1, status: 'ok', actions: pass ? [] : [{ type: 'add_comment', ideaId: 'i', body: 'x' }], checks: [], judge, pass, costUsd: 0.2, trace: [] }) as any
const meta = { promptVersion: 'check-in@aaaa', model: 'claude-opus-5-5', effort: 'high', at: '2026-12-20T10:00:00Z' }

describe('report', () => {
  it('summarizes and leaves judge errors out of averages', () => {
    const s = summarize([rec('a', true), rec('b', false, { specific: 4, fits: 4, quality: 4, notRepetitive: 4, tone: 4, pass: true, reason: '' }), rec('c', false, { error: 'judge refused' })], meta)
    expect(s.passRate).toBeCloseTo(1 / 3)
    expect(s.judgeAverages.specific).toBe(4)
    expect(s.avgCostUsd).toBeCloseTo(0.2)
  })
  it('says when there is no baseline', () => {
    expect(compare(summarize([rec('a', true)], meta), null)).toContain('No baseline to compare with. Run with --save-baseline to make one.')
  })
  it('lists scenarios that got worse', () => {
    const before = summarize([rec('vague-idea', true)], meta)
    const after = summarize([rec('vague-idea', false)], meta)
    expect(compare(after, before)).toContain('↓ vague-idea 1/1 → 0/1')
  })
  it('includes every failed run in the sample', () => {
    const md = sampleForReview([rec('a', true), rec('b', false)], 0, 'seed')
    expect(md).toContain('b')
    expect(md).toContain('Jason: ✅ / ❌ / note')
  })
})
```

- [ ] **Step 2: Run it to make sure it fails**

Run: `npx vitest run --project unit tests/unit/helper-eval-report.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement `report.ts` and wire it into the script.**

- [ ] **Step 4: Run the tests**

Run: `npx vitest run --project unit tests/unit/helper-eval-report.test.ts`
Expected: PASS.

- [ ] **Step 5: Make the first baseline (real run, costs money; ask Jason first)**

Run: `npm run helper:eval -- --save-baseline`
Expected: a cost prompt, then 24 lines of results, a summary, `evals/helper/results/baseline.json`, and a `.md` with the sample. Jason reads the sample before the baseline is committed.

- [ ] **Step 6: Commit**

```bash
git add evals/helper/report.ts scripts/helper-eval.ts tests/unit/helper-eval-report.test.ts evals/helper/results/baseline.json
git commit -m "Add helper eval reports, review sample and baseline"
```

---

### Task 6: Turn a real run into a scenario

**Files:**
- Create: `evals/helper/anonymize.ts`
- Create: `scripts/helper-eval-import.ts`
- Modify: `package.json` (`"helper:eval:import": "tsx --env-file=.env scripts/helper-eval-import.ts"`)
- Test: `tests/unit/helper-eval-anonymize.test.ts`

**Interfaces:**
- Consumes: `helper_runs` (Plan 3: `context` holds `{ view }`, plus `trigger` and `mention_comment_id`), `HelperView` (Plan 3), `Scenario` (Task 1).
- Produces:
  - `PLACEHOLDER_NAMES = ['Avery', 'Blake', 'Casey', 'Devon', 'Emery', 'Finley', 'Harper', 'Jordan', 'Kendall', 'Morgan', 'Parker', 'Quinn', 'Reese', 'Rowan', 'Sawyer', 'Taylor']`.
  - `anonymize(view: HelperView): { view: HelperView; replaced: Record<string, string> }` — maps each person's name in `view.people` (except the helper) to a placeholder in order and replaces it whole-word, case-insensitive, everywhere in the view's text (event title, idea titles, comments, About threads, past years). Refs stay as they are: they hold no real data.
  - CLI: `npm run helper:eval:import -- <run id> <scenario name> --expect nothing|act` reads `helper_runs.context.view` (and the trigger, with a mention's `commentId` set to `view.mention.comment`), writes `evals/helper/scenarios/<name>.json` with `description` and `notes` left as `"TODO"` for Jason to fill in, and prints the name mapping so he can check nothing slipped through. Refuses if the run is older than its retention (row gone) or the file exists.

- [ ] **Step 1: Write the failing tests**

```ts
import { describe, expect, it } from 'vitest'
import { anonymize } from '../../evals/helper/anonymize.js'
import { makeView } from './helpers/helper-view.js'

describe('anonymize', () => {
  it('replaces every name everywhere', () => {
    const before = makeView()
    const { view, replaced } = anonymize(before)
    const text = JSON.stringify(view)
    for (const p of before.people.filter((p) => !p.isHelper)) expect(text).not.toMatch(new RegExp(`\\b${p.name}\\b`, 'i'))
    expect(Object.keys(replaced)).toContain('Sarah')
  })
  it('leaves refs and structure alone', () => {
    const before = makeView()
    const { view } = anonymize(before)
    expect(view.people.map((p) => p.ref)).toEqual(before.people.map((p) => p.ref))
    expect(view.recipients[0].ideas.map((i) => i.ref)).toEqual(before.recipients[0].ideas.map((i) => i.ref))
  })
})
```

- [ ] **Step 2: Run it to make sure it fails**

Run: `npx vitest run --project unit tests/unit/helper-eval-anonymize.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement `anonymize.ts` and the import script.** Document the flow in `evals/helper/README.md`: find the bad run with `npm run helper:trace`, import it, fill in `description` and `notes`, read the file for leftover real details (places, employers), run `npm run helper:eval -- --only <name>`.

- [ ] **Step 4: Run the tests**

Run: `npx vitest run --project unit tests/unit/helper-eval-anonymize.test.ts && npm run test:unit`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add evals/helper/anonymize.ts scripts/helper-eval-import.ts package.json evals/helper/README.md tests/unit/helper-eval-anonymize.test.ts
git commit -m "Add import of real helper runs as anonymized eval scenarios"
```
