<!-- dev-plan: kind=plan id=trigger-type-prompts rev=1 hash=092d8b9101ea spec=docs/superpowers/specs/2026-12-29-trigger-type-prompts-design.md spec-hash=7135371eaf28 -->
# System Prompt per Trigger Type Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each trigger type (`command`, `schedule`) has its own editable platform prompt, and the spawner form shows the one its runs get.

**Architecture:** The existing `platform_prompt_templates` table, routes, permissions and run snapshot gain a second `purpose`, `schedule-execution`, chosen from the trigger type through one map in the contracts. The spawner firing stores the prompt in force on the run and the worker renders that stored text. The System prompt page gets one tab, one draft and one set of hooks per purpose; the spawner form reads its lines from the server.

**Tech Stack:** Zod 4 contracts, Drizzle and Postgres, NestJS, Temporal activities, React with TanStack Router and Query, MSW, Storybook, Vitest with Testcontainers, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-29-trigger-type-prompts-design.md`. Read it with this plan. Rules (BR-n), work items (WI-n), e2e cases (TC-n.m), the Copy table and the Testing table are used by id and not repeated here.

## Global Constraints

- No new dependency, endpoint, permission, role, env var, secret, runner image change or workflow change.
- Purposes: `ticket-execution` for `command` (kept), `schedule-execution` for `schedule`. Never rename the first.
- The Scheduled default is exactly `Repository: {{repository}}. This run was started by a schedule and has no ticket. Work in the checked-out repository.` `DEFAULT_TICKET_PROMPT_TEMPLATE` does not change.
- One reason at a time, in this order: blank, too long (over 8000 characters), missing, not allowed. Any other `{{x}}` is accepted and stays literal.
- The prompt is chosen by trigger type, never by trigger source.
- Template text never goes into an audit entry, a log or an error.
- Copy comes word for word from the spec's Copy table. Design tokens only. Loading, empty and error states stay.
- Bug fixes start with a failing test. Never weaken, skip or delete an access test, and never mock the access check.
- Strict TypeScript: no `any`, no unexplained `!` or cast. Provider-neutral names.
- Never edit an applied migration, `AGENTS.md` or `.agent/`. Never read or cite `design/archived-prototype/`. Never lower a coverage threshold or the baseline.
- **Tests by case only; paste this into every subagent prompt:** never run a whole suite, package, folder or file. `pnpm --filter <pkg> exec vitest run <file> -t "<case>"` and `pnpm --filter @agentdesk/web exec playwright test <spec> -g "<case>"`.
- Before each commit: `devbox run fix` until it prints `fix: clean.`. Conventional Commits with the package as scope.
- One PR, label `review:sensitive`, high-effort security review (the migration).

### Blocker: stories first

The spec makes this a blocker, not an ordering preference: no task that implements or wires this UI starts before Task 1 is merged. Tasks 6 to 10 list it for that reason.

### Expected red window in `apps/web`

`apps/web` does not typecheck from Task 1 or Task 2 (whichever lands first) until Tasks 7, 8 and 9 have landed. The errors allowed in that window, and who removes them:

| File | Why | Fixed by |
| ---- | --- | -------- |
| `apps/web/src/screens/platformSystemPrompt.test.tsx` | the screen's new required props `type` and `onTypeChange` | Task 7 |
| `apps/web/src/screens/PlatformSystemPrompt.tsx` | `validateTemplate` needs a purpose (it also fails at run time) | Task 7 |
| `apps/web/src/app/routes/platform.system-prompt.tsx` | the new required props | Task 9 |
| `apps/web/src/features/platform/mutations.ts` | the preview body needs `purpose` | Task 9 |

A builder reports these and does not fix another task's file. Any other error is that builder's own. After Task 9, `pnpm typecheck` is clean everywhere.

### Permissions and tenant data

Nothing changes in roles, permissions or `routeAccess`.

| Surface | Permission | Level | Data touched |
| ------- | ---------- | ----- | ------------ |
| `platformPromptTemplates.list`, `platformPromptPreviews.create` | `platform-setting:read` (any) | platform | platform text, sample values |
| `platformPromptTemplates.create`, `.update`, `.remove` | `platform-setting:update` (any) | platform | platform text |
| `rules.promptPreview` | `rule:read` (any) | project | `projects.repo_path` of that project, through `withOrg` |
| Platform audit list | `platform-audit:read` (any) | platform | platform audit rows |
| Spawner firing, run activity | none (worker) | org and project from the run or rule, through `withOrg` | the run row, platform text |
| System prompt page | `platform-setting:read` and `:update`, UI only; the API decides | platform | as the routes above |
| Spawner form | `rule:read`, UI only; the API decides | project | as `rules.promptPreview` |

### Agent calls

- Agent call: `loadPromptTemplate` lands with the contracts (Task 2), because the API and the core tasks both call it and could not otherwise run in parallel.
- Agent call: core and worker rendering are one task (Task 4), because making `template` required breaks the worker until it passes one.
- Agent call: the audit sentence in the web is in the API audit task (Task 6), because it is too small alone and shows the label that task returns.
- Agent call: the promotion leaves the route and the screen test not compiling until Tasks 7 and 9, because the spec bars route work before the promotion and the promotion's file list is fixed.
- Agent call: the contracts export `placeholdersOf(purpose)`, so the screen, the list and the mocks do not each filter the placeholders.
- Agent call: the hidden tab's list is not requested until its tab is first opened, because two requests at load would double a failing load's retries for a prompt nobody looks at.
- Agent call: the mock store can carry its rows over a reload through a sessionStorage key that only e2e sets, because the "after a reload" cases cannot be shown on a store that restarts.
- Agent call: labelled audit fixtures are older than every existing one, because `audit.route.test.tsx` and `platform-audit.spec.ts` pin the newest 20 rows and stay untouched.
- Agent call: new e2e titles start with `#750 TC-<n.m>:`, because both System prompt specs already use the same TC numbers for an older feature.
- Agent call: the docs are in the last task, because every ADR claim must be checked against the finished code.

## Needs approval

None.

## Review Focus

- A repository name with `$&` or a line break in a schedule prompt: it shows literally and on one line (Task 4).
- A save on Scheduled is still running when the admin switches to By command: the answer reaches Scheduled only, and By command keeps its text and its mark (Task 9).
- `{{ repository }}` with spaces is not the placeholder: it is reported as missing (Task 2).
- `/platform/system-prompt?type=nonsense`: the page opens on By command, with no error (Task 9).
- The trigger is switched before the first lines arrive: the form shows loading and then the chosen type's lines, never the other type's (Task 10).

---

<!-- dev-plan:graph:begin -->
## Task graph

Generated by `dev-plan.mjs graph --write` from each task's **Depends on:** line. Do not edit it by hand.
Tasks in the same wave touch no common file and can be built in parallel; a task starts when everything it depends on is merged.

| Wave | Task | Depends on |
| ---- | ---- | ---------- |
| 1 | Task 1: Promote next stories | none |
| 1 | Task 2: Prompt purposes in the contracts, and one loader | none |
| 1 | Task 3: Migration that allows the schedule purpose | none |
| 2 | Task 4: Scheduled runs use the prompt stored on them | Task 2, Task 3 |
| 2 | Task 5: Spawner form preview per trigger type | Task 2, Task 3 |
| 2 | Task 6: Platform prompt routes per purpose, and an audit entry that names the prompt | Task 1, Task 2, Task 3 |
| 2 | Task 7: Screen and placeholder list use the contract's rules | Task 1, Task 2 |
| 2 | Task 8: Mock API and e2e fixtures per purpose | Task 1, Task 2 |
| 3 | Task 9: System prompt page with one draft per tab | Task 1, Task 2, Task 7, Task 8 |
| 3 | Task 10: Spawner form reads the prompt of its trigger | Task 1, Task 2, Task 8 |
| 4 | Task 11: Mock e2e of the System prompt page | Task 8, Task 9 |
| 4 | Task 12: Mock e2e of the spawner form | Task 8, Task 10 |
| 4 | Task 13: Local e2e through the stack, and the ADRs | Task 4, Task 5, Task 6, Task 8, Task 9, Task 10 |

```mermaid
graph LR
  T1["1: Promote next stories"]
  T2["2: Prompt purposes in the contracts, and one loader"]
  T3["3: Migration that allows the schedule purpose"]
  T4["4: Scheduled runs use the prompt stored on them"]
  T5["5: Spawner form preview per trigger type"]
  T6["6: Platform prompt routes per purpose, and an audit entry that names the prompt"]
  T7["7: Screen and placeholder list use the contract's rules"]
  T8["8: Mock API and e2e fixtures per purpose"]
  T9["9: System prompt page with one draft per tab"]
  T10["10: Spawner form reads the prompt of its trigger"]
  T11["11: Mock e2e of the System prompt page"]
  T12["12: Mock e2e of the spawner form"]
  T13["13: Local e2e through the stack, and the ADRs"]
  T2 --> T4
  T3 --> T4
  T2 --> T5
  T3 --> T5
  T1 --> T6
  T2 --> T6
  T3 --> T6
  T1 --> T7
  T2 --> T7
  T1 --> T8
  T2 --> T8
  T1 --> T9
  T2 --> T9
  T7 --> T9
  T8 --> T9
  T1 --> T10
  T2 --> T10
  T8 --> T10
  T8 --> T11
  T9 --> T11
  T8 --> T12
  T10 --> T12
  T4 --> T13
  T5 --> T13
  T6 --> T13
  T8 --> T13
  T9 --> T13
  T10 --> T13
```
<!-- dev-plan:graph:end -->

### Task 1: Promote next stories

**Depends on:** none

**Files:**

- Modify: `apps/web/src/components/PlaceholderList.module.css`
- Modify: `apps/web/src/components/PlaceholderList.stories.tsx`
- Modify: `apps/web/src/components/PlaceholderList.tsx`
- Modify: `apps/web/src/components/PromptSystemPart.stories.tsx`
- Modify: `apps/web/src/components/PromptSystemPart.tsx`
- Modify: `apps/web/src/components/RuleForm.module.css`
- Modify: `apps/web/src/components/RuleForm.stories.tsx`
- Modify: `apps/web/src/components/RuleForm.tsx`
- Modify: `apps/web/src/ds/Tabs.module.css`
- Modify: `apps/web/src/ds/Tabs.stories.tsx`
- Modify: `apps/web/src/ds/Tabs.tsx`
- Modify: `apps/web/src/ds/index.ts`
- Modify: `apps/web/src/mocks/dto/promptTemplates.ts`
- Modify: `apps/web/src/mocks/dto/rules.ts`
- Modify: `apps/web/src/mocks/dto/runners.ts`
- Modify: `apps/web/src/mocks/index.ts`
- Modify: `apps/web/src/mocks/platform/audit.ts`
- Modify: `apps/web/src/mocks/rules.ts`
- Modify: `apps/web/src/mocks/runners.ts`
- Modify: `apps/web/src/screens/PlatformSystemPrompt.module.css`
- Modify: `apps/web/src/screens/PlatformSystemPrompt.tsx`
- Modify: `apps/web/src/screens/platform.stories.tsx`
- Modify: `apps/web/src/screens/platformSystemPrompt.stories.tsx`
- Modify: `apps/web/src/screens/storyIds.ts`
- Delete: `apps/web/design/next-stories/trigger-type-prompts/`

Delivers the presentational parts of WI-6, WI-7, WI-9 and WI-11.

**Interfaces:**

- Produces, all from the promoted files (`SpawnerTrigger` is `'command' | 'schedule'`, from `@/components/RuleSentence`):
  - `Tabs`: `tabs: { value: T; label: string; mark?: string }[]`
  - `PlaceholderList` and `PromptSystemPart`: optional `type?: SpawnerTrigger`, default `command`
  - `PlatformSystemPromptProps`: new `type: SpawnerTrigger`, `onTypeChange: (type: SpawnerTrigger) => void`, `unsaved?: Partial<Record<SpawnerTrigger, boolean>>`
  - `@/mocks`: `scheduledDefaultTemplateText`, `scheduledCustomTemplateText`, `scheduleSystemLines` (one line)

- [x] **Step 1:** From the worktree root run `node .agent/skills/dev-plan/scripts/next-stories.mjs promote trigger-type-prompts`. Never copy or retype a next file. A listed file that ends up without a change is fine.
- [x] **Step 2:** On `CONFLICT=` lines, resolve the markers in those files only, then run the same command with `--finish`. The folder `apps/web/design/next-stories/trigger-type-prompts/` is gone afterwards.
- [x] **Step 3:** Run `pnpm --filter @agentdesk/web typecheck`. Expected: errors only in the files of the red window table above. Any other error means the promotion went wrong.
- [x] **Step 4:** Run the cases of the touched components and stories. Expected: PASS.

```bash
pnpm --filter @agentdesk/web exec vitest run src/ds/Tabs.test.tsx -t "renders a labelled tablist"
pnpm --filter @agentdesk/web exec vitest run src/components/PlaceholderList.test.tsx -t "renders every placeholder"
pnpm --filter @agentdesk/web exec vitest run src/components/RulePrompt.test.tsx -t "PromptSystemPart"
pnpm --filter @agentdesk/web exec vitest run src/test/stories.smoke.test.tsx -t "PlatformSystemPrompt|ScheduledPrompt|PlatformAuditSystemPrompts|Marked"
pnpm --filter @agentdesk/web exec vitest run src/test/coverage.test.ts -t "maps to no board or listed story"
```

If a `-t` pattern matches nothing, take the story's name from its file; the smoke test names each case after its story. If Task 2 is already merged, the system prompt stories fail at run time until Task 7: report them.

- [x] **Step 5:** Commit: `feat(web): promote the trigger type prompt stories`.

---

### Task 2: Prompt purposes in the contracts, and one loader

**Depends on:** none

**Files:**

- Modify: `packages/contracts/src/schemas/prompt-templates.ts`
- Modify: `packages/contracts/src/schemas/rules.ts`
- Modify: `packages/contracts/src/routes.ts`
- Modify: `packages/core/src/prompt-template-store.ts`
- Modify: `packages/core/src/intake/process-ticket-event.ts`
- Modify: `apps/api/src/rules/rules.service.ts`
- Test: `packages/contracts/src/schemas/prompt-templates.test.ts`
- Test: `packages/contracts/src/routes.test.ts`

Delivers WI-1 (BR-4, BR-5, BR-6) and the loader of WI-3.

**Interfaces:**

- Produces in `@agentdesk/contracts`:

```ts
export const PROMPT_PURPOSES = ['ticket-execution', 'schedule-execution'] as const;
export const PROMPT_PURPOSE_BY_TRIGGER: Record<RuleTriggerType, PromptPurpose>;
export const DEFAULT_PROMPT_TEMPLATES: Record<PromptPurpose, string>;
/** The placeholders a purpose requires and offers, in PROMPT_PLACEHOLDERS order. */
export function placeholdersOf(purpose: PromptPurpose): readonly (typeof PROMPT_PLACEHOLDERS)[number][];

export type TemplateValidation =
  | { ok: true }
  | { ok: false; reason: 'blank' | 'too_long' | 'missing_placeholders'; missing: PromptPlaceholderToken[] }
  | { ok: false; reason: 'unavailable_placeholders'; unavailable: PromptPlaceholderToken[] };
export function validateTemplate(purpose: PromptPurpose, text: string): TemplateValidation;
/** The message the web and the API both show, or undefined when the text is valid. */
export function templateProblem(purpose: PromptPurpose, text: string): string | undefined;

export const PromptTemplateBody; // { template }: blank and length only
export const CreatePromptTemplateRequest; // { purpose, template }: templateProblem at path ['template']
export const PromptPreviewRequest; // { purpose (default 'ticket-execution'), template }: same check
export const PromptPreviewQuery; // schemas/rules.ts: { triggerType: RuleTriggerType, default 'command' }
```

- Produces in `@agentdesk/core`, replacing `loadTicketPromptTemplate`:

```ts
/** The saved prompt of the trigger type, or its built-in default. Platform data (ADR-0111): plain handle, no org. */
export async function loadPromptTemplate(db: Db | Tx, triggerType: RuleTriggerType): Promise<string>;
```

- [x] **Step 1: Write the failing contract tests** in `prompt-templates.test.ts`. Replace the case that pins the RAM and status lines; do not keep it beside the new one. Existing `validateTemplate` cases pass `'ticket-execution'` first and keep their assertions.

```ts
const S = 'schedule-execution';

it('the Scheduled default is exactly the repository line', () => {
  expect(DEFAULT_SCHEDULE_PROMPT_TEMPLATE).toBe(
    'Repository: {{repository}}. This run was started by a schedule and has no ticket. Work in the checked-out repository.',
  );
});

it('every trigger type has a purpose and a default that passes its own validation', () => {
  expect(PROMPT_PURPOSE_BY_TRIGGER).toEqual({ command: 'ticket-execution', schedule: 'schedule-execution' });
  for (const type of RuleTriggerType.options) {
    const purpose = PROMPT_PURPOSE_BY_TRIGGER[type];
    expect(validateTemplate(purpose, DEFAULT_PROMPT_TEMPLATES[purpose])).toEqual({ ok: true });
  }
});

it.each([
  ['', 'The template must not be blank.'],
  [' \n ', 'The template must not be blank.'],
  [`{{repository}}${'a'.repeat(7987)}`, 'The template must be at most 8000 characters.'],
  ['Run the schedule.', 'Missing required placeholders: {{repository}}'],
  ['{{ repository }}', 'Missing required placeholders: {{repository}}'],
  ['{{ticket_url}} {{user_args}}', 'Missing required placeholders: {{repository}}'],
  ['{{repository}} {{ticket_url}}', 'Not available in scheduled runs: {{ticket_url}}. Remove it.'],
  ['{{repository}} {{user_args}}', 'Not available in scheduled runs: {{user_args}}. Remove it.'],
  ['{{user_args}} {{repository}} {{ticket_url}}', 'Not available in scheduled runs: {{ticket_url}}, {{user_args}}. Remove them.'],
])('schedule: %j is refused with one reason', (text, message) => {
  expect(templateProblem(S, text)).toBe(message);
});

it.each([`{{repository}}${'a'.repeat(7986)}`, '{{repository}}', '{{repository}} {{branch}}'])(
  'schedule: a valid text is accepted (%#)',
  (text) => expect(templateProblem(S, text)).toBeUndefined(),
);
```

Also assert: `templateProblem('ticket-execution', …)` for blank, too long, each single missing placeholder and all three missing; `validateTemplate(S, '{{repository}} {{ticket_url}}')` equals `{ ok: false, reason: 'unavailable_placeholders', unavailable: ['{{ticket_url}}'] }`; `placeholdersOf` gives one entry for schedule and three for ticket; `PromptTemplateBody` accepts `'nothing here'` and refuses blank and 8001 characters at path `['template']`; `CreatePromptTemplateRequest` checks each purpose at `['template']`; `PromptPreviewRequest.parse({ template: ALL_TOKENS }).purpose` is `'ticket-execution'`; `PROMPT_PURPOSES` has both values.

- [x] **Step 2: Write the failing route tests** in `routes.test.ts`: the `rules.promptPreview` query parses `{}` to `{ triggerType: 'command' }`, accepts `schedule` and refuses `x`; the `platformPromptTemplates.list` query accepts `purpose=schedule-execution`.
- [x] **Step 3:** Run them and see them fail: `pnpm --filter @agentdesk/contracts exec vitest run src/schemas/prompt-templates.test.ts -t "schedule|Scheduled|trigger type"` and `pnpm --filter @agentdesk/contracts exec vitest run src/routes.test.ts -t "promptPreview"`.
- [x] **Step 4: Implement the contracts** as in Interfaces. Both refined bodies use an object-level refinement that adds the issue at path `['template']`. Add `query: PromptPreviewQuery` to `rules.promptPreview` in `routes.ts`; no path changes.
- [x] **Step 5: Implement `loadPromptTemplate`** with one lookup on the unique `purpose` key, falling back to `DEFAULT_PROMPT_TEMPLATES`. Remove `loadTicketPromptTemplate`. Its two callers (`process-ticket-event.ts:1056`, `rules.service.ts:289`) call `loadPromptTemplate(tx, 'command')` and drop their own fallback and unused imports. Nothing else changes in those two files.
- [x] **Step 6:** Run the cases of Steps 1 and 2, `pnpm --filter @agentdesk/core exec vitest run test/intake.int.test.ts -t "prompt template snapshot"` and `pnpm --filter @agentdesk/api exec vitest run test/rules.int.test.ts -t "prompt preview"`. Expected: PASS. Run `typecheck` for contracts, core, worker and api: clean. `apps/web` is in its red window.
- [x] **Step 7:** Commit: `feat(contracts): add a prompt purpose per trigger type`.

---

### Task 3: Migration that allows the schedule purpose

**Depends on:** none

**Files:**

- Create: `packages/db/migrations/0106_schedule_prompt_purpose.sql`
- Create: `packages/db/migrations/meta/0106_snapshot.json`
- Modify: `packages/db/migrations/meta/_journal.json`
- Modify: `packages/db/src/schema/prompt-templates.ts`
- Test: `packages/db/test/platform-prompt-templates.int.test.ts`

Delivers WI-2. **Sensitive path.**

**Interfaces:**

- Produces: `platform_prompt_templates.purpose` accepts `ticket-execution` and `schedule-execution`, one row each.

- [x] **Step 1:** Recheck the number: `git fetch origin main && git ls-tree --name-only origin/main packages/db/migrations/`. If 0106 is taken (issue 556 may take it), use the next free number everywhere in this task, the test's `startPgAt` tag included.
- [x] **Step 2: Write the failing tests.**
  - `accepts one row per purpose and refuses a second of either`: insert both purposes, then a second row of each rejects with code `23505`.
  - The unknown purpose case stays (`23514`).
  - `keeps a saved ticket prompt through the migration`: `startPgAt('0105_run_blocked_sites_profiles')`; as owner insert a `ticket-execution` row with template `kept`; a `schedule-execution` insert rejects with `23514`; `await old.migrateRest()`; the ticket row still has the same `id` and `template`, and a `schedule-execution` insert works. Follow `packages/db/test/plugin-settings.int.test.ts` for setup and teardown.
- [x] **Step 3:** Run `pnpm --filter @agentdesk/db exec vitest run test/platform-prompt-templates.int.test.ts -t "one row per purpose|through the migration"`. Expected: FAIL with `23514`.
- [x] **Step 4:** Change the CHECK in the schema to `in ('ticket-execution','schedule-execution')`, then run `pnpm --filter @agentdesk/db exec drizzle-kit generate --name schedule_prompt_purpose`. The SQL must only drop and add `platform_prompt_templates_purpose_check`, the shape of `0094_idle_pod_release.sql:1-2`. No backfill.
- [x] **Step 5:** Run the cases of Step 3 and `-t "unknown purpose"`. Expected: PASS.
- [x] **Step 6:** Commit: `feat(db): allow a schedule prompt template`.

---

### Task 4: Scheduled runs use the prompt stored on them

**Depends on:** Task 2, Task 3

**Files:**

- Modify: `packages/core/src/router/prompt.ts`
- Modify: `packages/core/src/intake/process-spawner-firing.ts`
- Modify: `apps/worker/src/activities/run.activities.impl.ts`
- Test: `packages/core/test/router.test.ts`
- Test: `packages/core/test/intake.int.test.ts`
- Test: `apps/worker/test/run.activities.int.test.ts`

Delivers WI-3 and WI-4 (BR-7, BR-8, BR-9), including the clock-fired half of BR-7 that e2e cannot prove.

**Interfaces:**

- Consumes: `loadPromptTemplate(tx, 'schedule')`, `DEFAULT_SCHEDULE_PROMPT_TEMPLATE` (Task 2).
- Produces: `TicketlessPromptInput = PromptSource & { ticket: null; repository: string; template: string }`. `runs.prompt_template` of a ticketless run holds the schedule prompt in force when the run was created.

- [x] **Step 1: Write the failing worker test**, beside the ticket snapshot cases (the bug: the snapshot is ignored).

```ts
it('a ticketless run renders its own snapshot', async () => {
  const runId = await seedTicketlessRun({ skill: null, prompt: 'Tidy the docs.' });
  await setRun(runId, 'prompt_template', 'SNAPSHOT {{repository}}');
  const ctx = await ctxFor(runId);
  const acts = createRunActivities(deps());
  await acts.createRunSecretAndJob(ctx);
  expect(await promptOf(runId)).toBe('Tidy the docs.\nSNAPSHOT dev/demo');
  await acts.deleteJob(ctx);
});
```

- [x] **Step 2: Write the other failing tests.**
  - WORKER: `a ticketless run with no snapshot uses the built-in schedule default` (PROMPT is exactly the custom text, a newline, and the default with `dev/demo`); `a ticketless retry and resume keep the first final_prompt` (set `FIRST {{repository}}`, create, set `SECOND {{repository}}`, create again, then delete the job and create with `{ resume: true, deadlineSeconds: 5000 }`: `final_prompt` still contains `FIRST dev/demo`); `a schedule prompt saved after the run was seeded does not change its PROMPT` (like the ticket case, purpose `schedule-execution`; delete that row in `finally`); `final_prompt of a ticketless run hides the run credential` (snapshot `{{repository}} ${CRED}`: it contains `***` and not `CRED`).
  - INTAKE, in a new describe `processSpawnerFiring: prompt template snapshot`, each with `source: 'schedule'` and `source: 'manual'`: default stored when nothing is saved; saved `Scheduled marker A for {{repository}}.` stored as is; a later save of marker B leaves the first run and reaches the second; after the row is deleted the first run keeps marker A and a new run has the default. One more: with both purposes saved, a ticket run stores the ticket text and a firing stores the schedule text. Clear `platform_prompt_templates` after each case.
  - `router.test.ts`, `a ticketless run (BR-23)`: every call passes `template`. Add: the body is the given template, not the constant; `repository: 'a$&b\nc/d'` with template `R={{repository}}` renders `R=a$&b c/d`.
- [x] **Step 3:** Run them and see them fail: `pnpm --filter @agentdesk/worker exec vitest run test/run.activities.int.test.ts -t "ticketless"`, `pnpm --filter @agentdesk/core exec vitest run test/intake.int.test.ts -t "processSpawnerFiring: prompt template snapshot"`, `pnpm --filter @agentdesk/core exec vitest run test/router.test.ts -t "a ticketless run"`.
- [x] **Step 4: Implement.** `buildTicketlessPrompt` renders `p.template` through the existing `renderPromptTemplate`. The firing awaits `loadPromptTemplate(tx, 'schedule')` inside its transaction, before the insert, so a failed lookup rolls the firing back. The worker's ticketless branch passes `template: d.promptTemplate ?? DEFAULT_SCHEDULE_PROMPT_TEMPLATE`.
- [x] **Step 5:** Run Step 3 again plus `pnpm --filter @agentdesk/core exec vitest run test/intake.int.test.ts -t "BR-23"`. Expected: PASS. Typecheck core and worker: clean.
- [x] **Step 6:** Commit: `fix(core): run scheduled spawners with the prompt stored on the run`.

---

### Task 5: Spawner form preview per trigger type

**Depends on:** Task 2, Task 3

**Files:**

- Modify: `apps/api/src/rules/rules.controller.ts`
- Modify: `apps/api/src/rules/rules.service.ts`
- Test: `apps/api/test/rules.int.test.ts`

Delivers the preview part of WI-5 (BR-10) and its access tests.

**Interfaces:**

- Consumes: `PromptPreviewQuery`, `loadPromptTemplate`.
- Produces: `GET /api/projects/:projectId/rules/prompt-preview?triggerType=command|schedule`; service method `promptPreview(org: OrgContext, projectId: string, triggerType: RuleTriggerType): Promise<PromptPreviewDto>`.

- [x] **Step 1: Write the failing tests** in `describe('prompt preview')`. The `preview` helper takes an optional query string.
  - `schedule: with nothing saved the lines are the built-in default with the repository` equals `['Repository: <repo>. This run was started by a schedule and has no ticket. Work in the checked-out repository.']`.
  - `schedule: a saved prompt is shown, and the ticket prompt is not`: save both purposes (schedule: `Scheduled marker A for {{repository}}.\nSecond line.`); expect two lines, the first with this project's repository.
  - `no triggerType gives the ticket prompt`: same rows, no query, ticket lines.
  - `schedule: a project with no repository previews the sample repository`.
  - `an unknown triggerType is 400`.
  - `schedule: access`: 200 for an org admin; 403 for a member; 401 signed out; 404 for another org's project, with neither the project's nor the other org's repository name in the body; 404 on P2 for a project admin of P1. Extend the pattern of the existing two access cases, through the real guard.
- [x] **Step 2:** Run `pnpm --filter @agentdesk/api exec vitest run test/rules.int.test.ts -t "prompt preview"`. Expected: the new schedule and 400 cases FAIL; the access statuses may already pass.
- [x] **Step 3: Implement.** The controller reads the query through a `ZodPipe` of `routes.rules.promptPreview.query` and passes `triggerType`. The service calls `loadPromptTemplate(tx, triggerType)`; the `withOrg` read, the 404 and the sample repository fallback stay.
- [x] **Step 4:** Run Step 2 again. Expected: PASS. Typecheck the api: clean.
- [x] **Step 5:** Commit: `feat(api): preview the prompt of the chosen trigger type`.

---

### Task 6: Platform prompt routes per purpose, and an audit entry that names the prompt

**Depends on:** Task 1, Task 2, Task 3

**Files:**

- Modify: `apps/api/src/prompt-templates/prompt-templates.service.ts`
- Modify: `apps/api/src/audit/platform-audit.service.ts`
- Modify: `apps/web/src/features/platform/map.ts`
- Modify: `apps/web/src/mocks/dto/platform.ts`
- Test: `apps/api/test/platform-prompt-templates.int.test.ts`
- Test: `apps/api/test/platform-audit.int.test.ts`
- Test: `apps/web/src/features/platform/map.test.ts`

Delivers the rest of WI-5 (BR-2, BR-3, BR-5, BR-6, BR-13 to BR-16) and WI-8. It depends on Task 1 only through the stories blocker, for the web sentence.

**Interfaces:**

- Consumes: `templateProblem`, `PromptPurpose`, `ValidationProblemException` (`apps/api/src/common/zod-validation.ts`).
- Produces: audit payload `{ action, purpose, length }`; `target.label` is the purpose for `prompt_template` rows and null for older rows.

- [x] **Step 1: Write the failing API tests** in `platform-prompt-templates.int.test.ts`. `list`, `createValid` and `preview` take a purpose, default `ticket-execution`.
  - `the two prompts are independent`: save both; update, then remove the schedule row; the ticket row keeps its text, `updatedAt` and id. Then the reverse.
  - `list filters by purpose`: with both saved, each filter returns its one row and no filter returns two.
  - `schedule: the same refusals on POST, PUT and preview, saving nothing`: for blank, 8001 characters, `Run the schedule.`, `{{repository}} {{ticket_url}}`, `{{repository}} {{user_args}}` and `{{repository}} {{ticket_url}} {{user_args}}`, each route answers 400 with pointer `/template` and `detail` equal to `templateProblem('schedule-execution', text)`; the stored row and the audit rows do not change.
  - `PUT checks the row's own purpose`: `{{repository}}` on the ticket row is 400; a text with all three placeholders on the schedule row is 400.
  - `PUT of an unknown id is 404 even with missing placeholders`.
  - `schedule: 8000 characters and an unknown placeholder are accepted`.
  - `schedule: preview fills the sample repository and saves nothing`; `preview without a purpose is the ticket prompt`.
  - Access: save both rows; run the five routes for each purpose with every non-platform cookie (403) and signed out (401); no body holds either text; both rows stay.
  - Audit: payload `toEqual({ action: 'updated', purpose: 'schedule-execution', length })`, `restored` likewise, and the existing ticket assertion gains `purpose: 'ticket-execution'`. The stored row never holds the text.
- [x] **Step 2: Write the failing audit tests** in `platform-audit.int.test.ts`: the three `prompt_template` payload expectations gain `purpose`; a new case lists the audit and expects `target.label` `ticket-execution` and `schedule-execution` for new rows and `null` for a row inserted with payload `{ action: 'updated', length: 5 }`.
- [x] **Step 3: Write the failing web test** in `map.test.ts`: the four sentences of the Copy table for the two labels, and today's two sentences for label `null` and label `something-else` (the label is never printed).
- [x] **Step 4:** Run and see them fail:

```bash
pnpm --filter @agentdesk/api exec vitest run test/platform-prompt-templates.int.test.ts -t "schedule|independent|filters by purpose|own purpose|unknown id|access|audit"
pnpm --filter @agentdesk/api exec vitest run test/platform-audit.int.test.ts -t "exactly one row|names the prompt"
pnpm --filter @agentdesk/web exec vitest run src/features/platform/map.test.ts -t "system prompt"
```

- [x] **Step 5: Implement the API.** `update` loads the row's `purpose` in its transaction (404 when missing), then throws `ValidationProblemException([{ pointer: '/template', detail }])` when `templateProblem` returns a message, then updates. `create` and `preview` are already checked by the contract. All three writes put `purpose` in the payload; `remove` returns it from the delete. `labelOf` gets a `prompt_template` case that returns `str(payload['purpose'])`.
- [x] **Step 6: Implement the sentence** in `platformAuditTail`, chosen by `dto.target.label`. `features/audit/describeAction.ts` and the Action filter labels do not change.
- [x] **Step 7: Extend `platformAuditFixtures`** with four entries (updated and restored, one per purpose as label, `org: null`), dated before `2026-11-19T08:40:00.000Z`, so the newest 20 rows stay as they are. Entries 13 and 14 keep label `null`: they are the old rows.
- [x] **Step 8:** Run Step 4 again, plus `pnpm --filter @agentdesk/web exec vitest run src/features/platform/audit.route.test.tsx -t "newest first"`. Expected: PASS. Typecheck the api: clean.
- [x] **Step 9:** Commit: `feat(api): check and audit each platform prompt by its purpose`.

---

### Task 7: Screen and placeholder list use the contract's rules

**Depends on:** Task 1, Task 2

**Files:**

- Modify: `apps/web/src/screens/PlatformSystemPrompt.tsx`
- Modify: `apps/web/src/components/PlaceholderList.tsx`
- Test: `apps/web/src/screens/platformSystemPrompt.test.tsx`
- Test: `apps/web/src/components/PlaceholderList.test.tsx`
- Test: `apps/web/src/ds/Tabs.test.tsx`

Delivers the component part of WI-6 and the tests of WI-11 (BR-1, BR-5, BR-6, BR-12, BR-20).

**Interfaces:**

- Consumes: `templateProblem`, `placeholdersOf`, `PROMPT_PURPOSE_BY_TRIGGER`; the promoted props of Task 1.
- Produces: no prop changes.

- [x] **Step 1: Write the tests.** Existing screen cases pass `type="command"` and a no-op `onTypeChange` in the shared render helper.
  - Screen, `Scheduled: %s`: for `''`, 8001 characters, `Run the schedule.`, `{{repository}} {{ticket_url}}`, `{{ticket_url}} {{user_args}}`, the alert reads exactly `templateProblem('schedule-execution', text)`, Save is disabled, and Preview focuses the editor and does not call `onPreview`.
  - Screen: Scheduled shows the region `Scheduled-run prompt`, its lead and `Agent Desk fills this in for each run. It is required.` with one list row; By command shows `Ticket-execution prompt` and three rows.
  - Screen: `unsaved={{ schedule: true }}` on By command names the tabs `By command` and `Scheduled Unsaved`; pressing Scheduled calls `onTypeChange('schedule')`.
  - Screen: the tabs stay for `loading` and `error`; `forbidden` has no tab.
  - `PlaceholderList` with `type="schedule"` has one row, `{{repository}}`.
  - `Tabs`: a tab with `mark: 'Unsaved'` has the accessible name `Scheduled Unsaved`; one without a mark has exactly its label as name.
- [x] **Step 2:** Run each file with `-t "Scheduled|schedule|mark|Unsaved"`. Expected: the screen cases FAIL, because `validateTemplate` now needs a purpose. The `Tabs` cases pass on the promoted code; they guard Spawners and Runners.
- [x] **Step 3: Implement.** Remove the local schedule check: `problemOf` becomes `templateProblem(PROMPT_PURPOSE_BY_TRIGGER[type], text)`, and `requiredOf` and the list's own filter become `placeholdersOf(...)`. Drop unused imports.
- [x] **Step 4:** Run the new cases plus `pnpm --filter @agentdesk/web exec vitest run src/screens/platformSystemPrompt.test.tsx -t "missing placeholders|blank template|over the limit"` and the smoke cases `PlatformSystemPrompt|ScheduledPrompt` of Task 1 Step 4. Expected: PASS.
- [x] **Step 5:** Commit: `feat(web): validate each system prompt by its type`.

---

### Task 8: Mock API and e2e fixtures per purpose

**Depends on:** Task 1, Task 2

**Files:**

- Modify: `apps/web/src/mocks/dto/promptTemplates.ts`
- Modify: `apps/web/src/mocks/dto/rules.ts`
- Modify: `apps/web/src/mocks/msw/handlers.ts`
- Modify: `apps/web/src/mocks/msw/promptTemplateScenarios.ts`
- Modify: `apps/web/e2e/ticket-prompt.ts`
- Modify: `apps/web/e2e/mock/mock.ts`
- Test: `apps/web/src/mocks/msw/contract.test.ts`

Delivers the fixtures of WI-9.

**Interfaces:**

- Produces:

```ts
// mocks/dto/promptTemplates.ts
export const scheduledPromptTemplateDto: PromptTemplateDto; // purpose 'schedule-execution', scheduledCustomTemplateText
// scheduledDefaultTemplateText is now DEFAULT_SCHEDULE_PROMPT_TEMPLATE

// mocks/dto/rules.ts
export const promptPreviewFixture: (repoPath: string, triggerType: RuleTriggerType) => PromptPreviewDto;

// mocks/msw/promptTemplateScenarios.ts
// new scenario 'scheduleCustomized': only the schedule row is saved ('customized' stays: only the ticket row)
export const PROMPT_TEMPLATE_ROWS_KEY = 'agentdesk.mock.promptTemplateRows';
export function listPromptTemplates(q: PageQuery & { purpose?: PromptPurpose }): Promise<Page<PromptTemplateDto>>;
export function previewPrompt(body: PromptPreviewRequest): PromptPreviewResponse;

// e2e/mock/mock.ts: call before the first goto
export async function keepPromptTemplates(page: Page, initial?: Partial<Record<PromptPurpose, string>>): Promise<void>;

// e2e/ticket-prompt.ts, written out by hand, not imported from the contracts
export const DEFAULT_SCHEDULE_PROMPT: string;
export const filledSchedulePrompt: (repository: string) => string;
```

- [ ] **Step 1: Write the failing cases** in `contract.test.ts`, under `platform prompt templates` and the rules preview case:
  - with both purposes created, `GET /prompt-templates?purpose=…` returns only that row (parsed with `PromptTemplateDto`), and no filter returns both;
  - `PUT` on the schedule row with `{{repository}} {{ticket_url}}` is 400 with pointer `/template` and the contract's message; an unknown id is 404 first;
  - `POST /prompt-previews` with the schedule purpose renders `PROMPT_PREVIEW_VALUES.repository`; without a purpose it still renders the ticket text;
  - `setPromptTemplateScenario('scheduleCustomized')` lists exactly `[scheduledPromptTemplateDto]`;
  - `api.rules.promptPreview` with `query: { triggerType: 'schedule' }` equals the one line for `harbor-labs/invoicer-api`; without a query it is the two ticket lines;
  - rows key: with `sessionStorage[PROMPT_TEMPLATE_ROWS_KEY]` set to `[]`, a create, a store reset and a list return the created row; without the key a reset starts empty. Remove the key after the case.
- [ ] **Step 2:** Run `pnpm --filter @agentdesk/web exec vitest run src/mocks/msw/contract.test.ts -t "purpose|scheduleCustomized|rows key|prompt preview"`. Expected: FAIL.
- [ ] **Step 3: Implement.** `updatePromptTemplate` finds the row, then checks `templateProblem(row.purpose, …)` and throws the existing `invalid('/template', …)`. The handler passes `query.triggerType`. When the rows key is present on the first read, the store starts from its rows (parsed with `PromptTemplateDto.array()`) and writes them back after every create, update and remove; the chosen scenario still decides failures. `keepPromptTemplates` adds an init script that sets the key only when it is absent, so a reload keeps later changes; `initial` texts become rows built from the two fixture DTOs.
- [ ] **Step 4:** Run Step 2 again plus `-t "platform prompt templates"`. Expected: PASS.
- [ ] **Step 5:** Commit: `test(web): mock one prompt template per purpose`.

---

### Task 9: System prompt page with one draft per tab

**Depends on:** Task 1, Task 2, Task 7, Task 8

**Files:**

- Modify: `apps/web/src/app/routes/platform.system-prompt.tsx`
- Modify: `apps/web/src/features/platform/mutations.ts`
- Test: `apps/web/src/features/platform/systemPrompt.route.test.tsx`

Delivers the rest of WI-6 (BR-1 to BR-6, BR-12 to BR-14, BR-18 to BR-20).

**Interfaces:**

- Consumes: the screen props (Task 1, Task 7), the mock scenarios (Task 8), `DEFAULT_PROMPT_TEMPLATES`, `PROMPT_PURPOSE_BY_TRIGGER`, `promptTemplatesQuery(purpose)`.
- Produces: `/platform/system-prompt?type=command|schedule`; `usePreviewPrompt(purpose: PromptPurpose)` sends `{ purpose, template }`.

- [ ] **Step 1: Write the failing tests** in `systemPrompt.route.test.tsx`. Existing cases keep their assertions.
  - `Scheduled shows its default`: `?type=schedule`, the text equals the literal Scheduled default, region `Scheduled-run prompt` tagged Default.
  - `each tab shows its own saved text and tag`, for `customized` and `scheduleCustomized`.
  - `a bad type in the URL opens By command`; `pressing Scheduled puts type=schedule in the URL and keeps focus on the tab`.
  - `saving Scheduled creates purpose schedule-execution and leaves By command alone`: check the request body; By command keeps its text and Default tag; the restore case mirrors it.
  - `a save that ends after a tab switch lands in its own tab`: type ` draft` on By command; hold the POST with an MSW handler; edit and save Scheduled; switch to By command; release. By command still ends with ` draft`, is Default and reads `By command Unsaved`; Scheduled is Customized with the saved text and no mark.
  - `unsaved text survives a switch and sends nothing`: both drafts kept, no POST or PUT.
  - `the mark follows the text in force`: appears on typing, stays on the other tab, goes when typed back to the default and when typed back to the saved text, goes after save and after restore, stays after a failed save.
  - `a failed save on Scheduled keeps the text`: 500 shows the banner; a 400 at `/template` shows its message under the field.
  - `Preview of Scheduled sends its purpose and saves nothing`.
  - `a 403 replaces the page on ?type=schedule`: no tab and no editor.
- [ ] **Step 2:** Run `pnpm --filter @agentdesk/web exec vitest run src/features/platform/systemPrompt.route.test.tsx -t "Scheduled|tab|type|mark|unsaved"`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `validateSearch` with `type: RuleTriggerType.optional().catch(undefined)`; absent means command. `onTypeChange` navigates with `type: next === 'command' ? undefined : next`, the pattern of the Spawners tabs.
  - One local hook, `usePromptTab(type, active)`, called once per type and always for both. It owns the purpose's list query, draft, field error, restore dialog state, and its own save, preview and restore hooks. TanStack Query applies new options to a mutation in flight, so one shared set could write to the wrong prompt.
  - The list query uses `enabled: (q) => active || q.state.data !== undefined`.
  - `unsaved` is `draft !== undefined && draft !== (saved?.template ?? DEFAULT_PROMPT_TEMPLATES[purpose])`. Save and restore success clear that purpose's draft only.
  - The toast is page level. View, tag, text and preview come from the active tab.
  - Rewrite the route's header comment and the comments of the three mutations that say "ticket prompt".
- [ ] **Step 4:** Run Step 2 again plus `-t "saving|restore default|preview|reading"`. Expected: PASS. `pnpm typecheck` is clean in every package except files of tasks still in progress.
- [ ] **Step 5:** Commit: `feat(web): edit the scheduled system prompt on its own tab`.

---

### Task 10: Spawner form reads the prompt of its trigger

**Depends on:** Task 1, Task 2, Task 8

**Files:**

- Modify: `apps/web/src/features/desk/queries.ts`
- Modify: `apps/web/src/features/desk/promptPreview.ts`
- Modify: `apps/web/src/app/routes/o.$org.p.$project.desk.spawners.tsx`
- Modify: `apps/web/src/app/routes/o.$org.projects.new.$step.tsx`
- Test: `apps/web/src/features/desk/promptPreview.test.tsx`
- Test: `apps/web/src/features/desk/rules.route.test.tsx`
- Test: `apps/web/src/components/RulePrompt.test.tsx`

Delivers WI-7 (BR-10, BR-11, BR-17).

**Interfaces:**

- Produces: `deskQueries.promptPreview(org, projectId, triggerType)`; `usePromptPreview(org: string, projectId: string, triggerType: RuleTriggerType, enabled = true): PromptPreview`. The web's own `scheduleSystemLines(repository)` is gone; the fixture of the same name in `@/mocks` stays.

- [ ] **Step 1: Write the failing tests** in `promptPreview.test.tsx`:
  - `the schedule lines come from the server`: an MSW override answers `['FROM SERVER']` for `triggerType=schedule`; the hook returns exactly that. This replaces the case that expects the RAM and status lines.
  - `reopening shows loading and then the new lines, never the old ones`: load `A`, unmount, answer `B`, mount again on the same client: `loading`, then `B`.
  - `reopening when the load fails shows the error, not the old lines`.
  - `switching the type before the first answer never shows the other type's lines`: hold both answers, rerender from `command` to `schedule`, release both; every state seen is `loading` or the schedule lines.
- [ ] **Step 2: Write the failing form tests** in `rules.route.test.tsx`: `switching When swaps the lines and the help and keeps the prompt` (both directions, `Keep this.` stays, exact help texts of the Copy table); `a failed load on a schedule spawner shows Retry and no built-in text`; `a Skill spawner shows no block for either trigger`. In `RulePrompt.test.tsx` the scheduled case passes `type="schedule"` and also expects the scheduled help line and neither `RULE: RAM` nor `agentdesk-status`.
- [ ] **Step 3:** Run them and see them fail: `… vitest run src/features/desk/promptPreview.test.tsx -t "server|reopening|switching"`, `… src/features/desk/rules.route.test.tsx -t "switching When|schedule spawner|Skill spawner"`.
- [ ] **Step 4: Implement.** The query key ends with the trigger type and the options are `staleTime: 0, gcTime: 0`. Rewrite the comment above it: the lines change when a platform admin saves, and a reopened form must never show old ones. The spawners route passes `values.trigger`, and the editor's now unused `repository` prop goes. The setup wizard passes `'command'`.
- [ ] **Step 5:** Run Step 3 again plus `-t "maps loading"`, `-t "server system lines"`, `-t "when the preview fails"` and `pnpm --filter @agentdesk/web exec vitest run src/components/RulePrompt.test.tsx -t "scheduled spawner"`. Expected: PASS.
- [ ] **Step 6:** Commit: `feat(web): show the prompt in force for the chosen trigger`.

---

### Task 11: Mock e2e of the System prompt page

**Depends on:** Task 8, Task 9

**Files:**

- Test: `apps/web/e2e/mock/platform-system-prompt.spec.ts`

Covers BR-1 (TC-1.1 to TC-1.4), BR-2 (TC-2.1, TC-2.2), BR-3 (TC-3.1 to TC-3.5), BR-4 (TC-4.1, TC-4.2), BR-5 (TC-5.1 to TC-5.10), BR-6 (TC-6.1 to TC-6.5), BR-12 (TC-12.1, TC-12.2), BR-13 (TC-13.1, TC-13.2), BR-14 (TC-14.1, TC-14.2), BR-18 (TC-18.1 to TC-18.3), BR-19 (TC-19.1 to TC-19.3) and BR-20 (TC-20.1 to TC-20.9).

- [ ] **Step 1: Write the cases**, one test per TC with the spec's Given, Steps and Expected, titled `#750 TC-<n.m>: …`, in one `#750` describe per rule. The nine refused texts of TC-5.1, TC-5.2 and TC-5.5 to TC-5.9 may share one table-driven body, but each keeps its own title.
  - `tag` takes the region name (`Ticket-execution prompt` or `Scheduled-run prompt`); a `tab(page, name)` helper uses `getByRole('tab', { name, exact: true })`. Assert the mark by that name, never by color.
  - "Saved as" Givens and every reload use `keepPromptTemplates(page, …)`. The scenario `saveServerError` gives TC-18.1 and TC-20.9; `answerJson` gives TC-18.2; the fail-once fetch wrapper of the old TC-7.2 gives TC-18.3.
  - After Save, wait for "System prompt saved" before checking the mark.
  - The Scheduled default comes from `DEFAULT_SCHEDULE_PROMPT` in `e2e/ticket-prompt.ts`.
  - Spec open questions, closed by today's code: Q1 `DEFAULT_PROMPT`; Q2 `The template must not be blank.` and `The template must be at most 8000 characters.`; Q3 `acme/widgets`; Q4 assert only that nothing is saved.
- [ ] **Step 2:** Existing cases change only where the page changed; update the file's header comment to name both prompts. Do not delete a case.
- [ ] **Step 3:** Run `pnpm --filter @agentdesk/web exec vite build --mode mock`, then `E2E_TARGET=mock pnpm --filter @agentdesk/web exec playwright test e2e/mock/platform-system-prompt.spec.ts -g "#750"`. Expected: PASS. Then the old cases this page change touches: `-g "TC-2.1: the Platform menu|TC-8.2|TC-8.3|TC-9.1|TC-12.2"`.
- [ ] **Step 4:** Commit: `test(web): prove the two system prompts in the mocked app`.

---

### Task 12: Mock e2e of the spawner form

**Depends on:** Task 8, Task 10

**Files:**

- Test: `apps/web/e2e/mock/spawners.spec.ts`

Covers BR-11 (TC-11.1 to TC-11.3) and BR-17 (TC-17.1 to TC-17.4).

- [ ] **Step 1:** Change the last test of the file (`a scheduled spawner previews the schedule lines…`): the block has the whole repository line and neither `RULE: RAM` nor `agentdesk-status`.
- [ ] **Step 2: Write the seven cases**, titled `#750 TC-<n.m>: …`, with the existing `openNew`, `scheduled` and `pane` helpers and the group `Added by Agent Desk (can't be edited)`.
  - TC-17.1 and TC-17.2: `lists.fail` on `rules.promptPreview` without `times`, so it always fails. TC-17.3: `times: 3` with the trigger By command, which covers the load and Query's two retries; Retry then succeeds.
  - TC-17.4: load the schedule lines, close the form, then make the route fail with a `page.evaluate` fetch wrapper (a reload would reset the store), and reopen on On a schedule.
  - The error is the text `Could not load the lines Agent Desk adds` with a Retry button (spec Q5).
- [ ] **Step 3:** Build in mock mode, then run `E2E_TARGET=mock pnpm --filter @agentdesk/web exec playwright test e2e/mock/spawners.spec.ts -g "#750|previews the schedule lines"`. Expected: PASS.
- [ ] **Step 4:** Commit: `test(web): prove the spawner form follows its trigger`.

---

### Task 13: Local e2e through the stack, and the ADRs

**Depends on:** Task 4, Task 5, Task 6, Task 8, Task 9, Task 10

**Files:**

- Modify: `docs/adr/0106-ticket-intake-and-triggers.md`
- Modify: `docs/adr/0111-agents-models-prompts-usage.md`
- Modify: `docs/adr/0113-build-ci-and-deployment.md`
- Modify: `docs/conventions/database.md`
- Test: `apps/web/e2e/local/platform-system-prompt.spec.ts`

Covers BR-7 (TC-7.1 to TC-7.4), BR-8 (TC-8.1 to TC-8.3), BR-9 (TC-9.1, TC-9.2), BR-10 (TC-10.1 to TC-10.4), BR-15 (TC-15.1 to TC-15.10) and BR-16 (TC-16.1 to TC-16.4). Delivers WI-10. This is the connect task: it proves the real path with no mock.

- [ ] **Step 1: Make the helpers per purpose.** `savedTemplates`, `saveTemplate` and `restoreDefault` take a `PromptPurpose`; `afterAll` restores both. The file stays serial, and every local case that saves a prompt goes here. No other spec may assert the default schedule text on the shared stack.
- [ ] **Step 2:** Fix the existing form case: the block contains `filledSchedulePrompt(REPO)` and not `agentdesk-status`.
- [ ] **Step 3: Write the cases**, titled `#750 TC-<n.m>: …`.
  - Spawners are created through `POST /api/projects/:id/rules` with kind `prompt` and `Tidy the docs.`, each with its own name; Run now is pressed on the page for TC-7.1 and TC-10.2 and sent as `POST /api/rules/:id/runs` elsewhere. TC-7.4 borrows the skill of a rule the setup made (spec Q6: the first line contains that skill's name).
  - A `shownPrompt(page, runId)` helper polls `finalPrompt` with `expect.poll`, never a sleep, then opens the run page, presses `Show Prompt` and reads the region `Final prompt`.
  - Each run uses its own spawner, or the earlier run is final first. Clean up with `endLiveRuns`.
  - TC-8.3: `--fake-fail` in the spawner prompt, `setAutoResumeMax(page, projectId, 0)`, wait for `paused`, save marker B, press `Resume` on the run page (spec Q7).
  - TC-10.4 uses `platformAdminContext` as the second session.
  - TC-15.1 to TC-15.4 use `cast.o` (org owner), `cast.a` (project admin), `cast.b` (member) and `cast.v` (viewer), both URLs each. TC-15.5 to TC-15.8 send the five requests per purpose with the real saved ids; TC-15.9 is signed out (401). After each, both rows are unchanged. The bodies hold neither marker.
  - TC-16.x act on the page, then read the newest row of `/platform/audit` that names the prompt; the page text does not hold the marker.
- [ ] **Step 4:** With the stack up, run `E2E_TARGET=local pnpm --filter @agentdesk/web exec playwright test e2e/local/platform-system-prompt.spec.ts -g "#750|org rules form"`. Expected: PASS. If the stack cannot start, list the cases in the PR as written but not run; never tick them.
- [ ] **Step 5: Update the docs in place**, checking each claim against the code, and update each ADR's `Last verified` line.
  - ADR-0111, Prompts: the schedule template can be replaced too, and the worker renders the run's snapshot, or the built-in default when it is null; one row per purpose, chosen by trigger type; required and refused placeholders per purpose; the Scheduled default is the repository line only; audit entries hold the action, the purpose and the length. In the access table the project's preview reads the template of the asked trigger type.
  - ADR-0106: the schedule run bullet says "the schedule prompt in force", not "the built-in schedule template".
  - ADR-0113, next to the other deploy orders: migration, then all worker replicas, then the API, then the web. An old worker ignores a saved schedule prompt without an error, and an old API answers the ticket lines to the new form. After a worker rollback, scheduled runs use the old built-in text until it is forward again.
  - `database.md` line 24: "the platform admin's prompt texts, one per trigger type", not "ticket prompt text".
  - Never cite the spec or this plan from an ADR.
- [ ] **Step 6:** Write the rollout notes in the PR body: the deploy order; runs queued before the deploy keep the old lines; a browser tab opened before the deploy shows its bundled schedule text until a reload; setup is the migration only.
- [ ] **Step 7:** Run `pnpm typecheck` (clean everywhere) and `git grep -n "loadTicketPromptTemplate"` (nothing outside `docs/superpowers`). Commit: `docs(adr): describe one platform prompt per trigger type`.
