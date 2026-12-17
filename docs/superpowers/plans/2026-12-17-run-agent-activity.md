<!-- dev-plan: kind=plan id=run-agent-activity rev=2 hash=3082588ffae7 spec=docs/superpowers/specs/2026-12-16-run-agent-activity-design.md spec-hash=5bcf78d78778 -->
# Run agent activity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Normalize each agent CLI's signals at the runner into one provider-agnostic `AgentActivity`, store it in `run_activity`, show it live and after the run (header chip, `RunActivity` panel, run list task line), and move all agent-specific code into the three agent plugins with an SDK standard.

**Architecture:** Plugin runner hooks emit `agentdesk: activity` lines through a neutral `activity-line.mjs`; the worker's `createActivitySink` is the only writer of `run_activity` and `run_activity_state` under `withOrg` and notifies through `pg_notify('run_status')`; the API serves `GET /api/runs/:runId/activity`, SSE `event: activity`, `RunDto.activity`; web renders the DTO and derives nothing. Core, worker, API and web hold no per-agent branch.

**Tech Stack:** TypeScript, Zod, Drizzle/Postgres (RLS), Temporal worker, NestJS/Fastify, Vite/TanStack, Playwright, node `.mjs` runner scripts. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-16-run-agent-activity-design.md`

## Global Constraints

- Caps: 100 items per kind per run (`focus` and `action` are one row each, outside the cap), item text 200 characters cut with an ellipsis, 20 ops per line, wire line at most 8000 base64 chars, item id `^[A-Za-z0-9._:-]{1,128}$`.
- Capability per kind: `reported|unsupported|unknown`; `unknown` is derived by the API when no `run_activity_state` row exists and is never stored. `ActivityKind` is `task|subagent|background|focus|action`; capabilities exist only for task, subagent, background.
- Route `GET /api/runs/:runId/activity`, `routeAccess['runs.activity'] = project('run:read','runId')`; tenant from the session, `withOrg` plus `project_id`; 403 without `run:read`, 404 for another project or org. No new permission or role.
- Run statuses and `waitingOn` are untouched (ADR-0108). A main-agent Stop closes nothing; `setRunStatusTx` closes running items on `paused` or a final status.
- Copy (exact): "Not reported by this provider", "No activity reported yet", "None yet", "Could not load activity", "{message} Request {id}", "May be out of date while reconnecting", "More items are not shown", "Subagent {n}", "Working on", "Still on", "Needs you: {question}", "(still on {task})", run list idle note "Waiting {N}m. Pauses after {X}m unattended", side-panel "With nobody attached it pauses after {X} minutes and can be resumed. Close this tab now and it pauses at {endsAt}."
- No `if provider` branch in core, worker, API or web. No new dependency. Never edit an applied migration. Never change coverage config or baselines.
- Tests are run by file and case only (`pnpm --filter <pkg> exec vitest run <file> -t "<case>"`).
- Every access test goes through the real guard and `withOrg`.
- Fixed web interface: the run activity query key is exactly `['org', orgSlug, 'runs', runId, 'activity']`. Task 23 (`runsQueries.activity`) and Task 24 (live patches) each use it without importing from the other; Task 25 adds a test that the two are equal.

## Review Focus

- Activity line with 21 ops, or a base64 payload over 8000 chars: dropped and counted, run continues (Task 18, Task 11).
- Item text containing NUL, control characters, `<script>`, a URL or the run's secret: stored redacted and plain, never fails the line (Task 18).
- Two lines for the same run arriving concurrently, or the same `src_seq` twice: each item once, `rev` monotonic (Task 18).
- Resume after pause: `src_seq` restarts from a fresh runner process but earlier closed items must not reopen (Task 18, Task 19).
- Run with no state row and no items (legacy) must give 200, `unknown` capabilities and `RunDto.activity` null, never 500 (Task 20).

## Notes on the plan

- Agent call: `deriveCurrentTask` moved into Task 2 (foundation) so Task 20 does not wait for Task 7. Task 21 keeps its wait on Task 20: it needs the real `RunsService.readActivity` and its Nest provider, because the access and snapshot tests must run through the real guard, `withOrg` and a real reader, not a fake.
- Agent call: Task 1 is a blocker from the spec ("stories first"), not an ordering preference. Tasks 23, 24, 25 list it.
- Agent call: the three plugin move tasks (8, 9, 10) copy files into the plugin; Task 14 switches the image to them and deletes `images/runner/agents/*` and the old tests; Task 16 deletes the moved core fixtures and `fake-claude-log.mjs`. This keeps every task green on its own and keeps files single-owner.
- Agent call: `AgentRunnerSpec.scripts.activity` is optional, so the move PR changes no behaviour; the activity tasks (11, 12, 13) add it.
- Agent call: `capabilities` keys are `tasks|subagents|background`, matching the lists in `AgentActivity`.
- Agent call: the PR split is decided now: A = Tasks 4, 6, 8, 9, 10, 14, 15 (runner move, no behaviour change); B = Tasks 2, 5, 16, 17, 22, 26 (leak removal; Task 2 is in B because Task 16 depends on it, so A, B, C merge in order); C = the rest (activity feature, including Task 3). Each PR stays around 5,000 lines or fewer.

---

<!-- dev-plan:graph:begin -->
## Task graph

Generated by `dev-plan.mjs graph --write` from each task's **Depends on:** line. Do not edit it by hand.
Tasks in the same wave touch no common file and can be built in parallel; a task starts when everything it depends on is merged.

| Wave | Task | Depends on |
| ---- | ---- | ---------- |
| 1 | Task 1: Promote next stories | none |
| 1 | Task 2: Contracts and core foundation: activity schemas, route, DTO fields, deriveCurrentTask | none |
| 1 | Task 3: DB: run_activity tables and agents.provider default | none |
| 1 | Task 4: Plugin SDK: AgentRunnerSpec and manifest fields | none |
| 1 | Task 5: Contracts: generic skill and env validators, manifest DTO fields | none |
| 2 | Task 6: Neutral runner plumbing: activity-line, install-agents, runner-context | Task 4 |
| 2 | Task 7: Core: log-parser activity kind | Task 2 |
| 2 | Task 8: Claude plugin: move runner code | Task 4 |
| 2 | Task 9: Codex plugin: move runner code | Task 4 |
| 2 | Task 10: OpenCode plugin: move runner code | Task 4 |
| 2 | Task 17: SCM plugins take skill folders from the host | Task 4 |
| 2 | Task 19: Worker: close items on pause or final, transcript truncation | Task 3 |
| 2 | Task 20: API: GET activity and RunDto.activity | Task 2, Task 3 |
| 2 | Task 23: Web: activity data layer | Task 1, Task 2 |
| 2 | Task 24: Web: live activity over SSE | Task 1, Task 2 |
| 2 | Task 26: Web: agent literals from the registry and manifests | Task 5 |
| 3 | Task 11: Claude activity mapper | Task 2, Task 6, Task 8 |
| 3 | Task 12: Codex activity mapper | Task 2, Task 6, Task 9 |
| 3 | Task 13: OpenCode activity mapper | Task 2, Task 6, Task 10 |
| 3 | Task 14: Runner image uses plugin runner dirs | Task 6, Task 8, Task 9, Task 10 |
| 3 | Task 16: Core: plugin-driven stores, config, registry, fake pod | Task 2, Task 4, Task 8, Task 9, Task 10 |
| 3 | Task 18: Worker: activity sink | Task 2, Task 3, Task 7 |
| 3 | Task 21: API: SSE activity frames and project stream fields | Task 20 |
| 3 | Task 25: Web: wire activity into the run page and list | Task 1, Task 23, Task 24 |
| 4 | Task 15: Build context in CI and scripts | Task 6, Task 14 |
| 4 | Task 22: API: agent literals from the registry and manifests | Task 5, Task 16, Task 17 |
| 4 | Task 27: Mock e2e: activity states and list | Task 25 |
| 4 | Task 28: Local e2e: live fake-pod activity | Task 11, Task 16, Task 18, Task 19, Task 21, Task 25 |
| 4 | Task 29: Local e2e: access to activity | Task 16, Task 18, Task 20, Task 25 |
| 4 | Task 30: Docs: runbooks and ADRs | Task 14, Task 18, Task 21, Task 25 |

```mermaid
graph LR
  T1["1: Promote next stories"]
  T2["2: Contracts and core foundation: activity schemas, route, DTO fields, deriveCurrentTask"]
  T3["3: DB: run_activity tables and agents.provider default"]
  T4["4: Plugin SDK: AgentRunnerSpec and manifest fields"]
  T5["5: Contracts: generic skill and env validators, manifest DTO fields"]
  T6["6: Neutral runner plumbing: activity-line, install-agents, runner-context"]
  T7["7: Core: log-parser activity kind"]
  T8["8: Claude plugin: move runner code"]
  T9["9: Codex plugin: move runner code"]
  T10["10: OpenCode plugin: move runner code"]
  T11["11: Claude activity mapper"]
  T12["12: Codex activity mapper"]
  T13["13: OpenCode activity mapper"]
  T14["14: Runner image uses plugin runner dirs"]
  T15["15: Build context in CI and scripts"]
  T16["16: Core: plugin-driven stores, config, registry, fake pod"]
  T17["17: SCM plugins take skill folders from the host"]
  T18["18: Worker: activity sink"]
  T19["19: Worker: close items on pause or final, transcript truncation"]
  T20["20: API: GET activity and RunDto.activity"]
  T21["21: API: SSE activity frames and project stream fields"]
  T22["22: API: agent literals from the registry and manifests"]
  T23["23: Web: activity data layer"]
  T24["24: Web: live activity over SSE"]
  T25["25: Web: wire activity into the run page and list"]
  T26["26: Web: agent literals from the registry and manifests"]
  T27["27: Mock e2e: activity states and list"]
  T28["28: Local e2e: live fake-pod activity"]
  T29["29: Local e2e: access to activity"]
  T30["30: Docs: runbooks and ADRs"]
  T4 --> T6
  T2 --> T7
  T4 --> T8
  T4 --> T9
  T4 --> T10
  T2 --> T11
  T6 --> T11
  T8 --> T11
  T2 --> T12
  T6 --> T12
  T9 --> T12
  T2 --> T13
  T6 --> T13
  T10 --> T13
  T6 --> T14
  T8 --> T14
  T9 --> T14
  T10 --> T14
  T6 --> T15
  T14 --> T15
  T2 --> T16
  T4 --> T16
  T8 --> T16
  T9 --> T16
  T10 --> T16
  T4 --> T17
  T2 --> T18
  T3 --> T18
  T7 --> T18
  T3 --> T19
  T2 --> T20
  T3 --> T20
  T20 --> T21
  T5 --> T22
  T16 --> T22
  T17 --> T22
  T1 --> T23
  T2 --> T23
  T1 --> T24
  T2 --> T24
  T1 --> T25
  T23 --> T25
  T24 --> T25
  T5 --> T26
  T25 --> T27
  T11 --> T28
  T16 --> T28
  T18 --> T28
  T19 --> T28
  T21 --> T28
  T25 --> T28
  T16 --> T29
  T18 --> T29
  T20 --> T29
  T25 --> T29
  T14 --> T30
  T18 --> T30
  T21 --> T30
  T25 --> T30
```
<!-- dev-plan:graph:end -->

### Task 1: Promote next stories

**Depends on:** none

**Files:**

- Create: `apps/web/src/components/CurrentTaskChip.module.css`
- Create: `apps/web/src/components/CurrentTaskChip.stories.tsx`
- Create: `apps/web/src/components/CurrentTaskChip.tsx`
- Create: `apps/web/src/components/RunActivity.module.css`
- Create: `apps/web/src/components/RunActivity.stories.tsx`
- Create: `apps/web/src/components/RunActivity.tsx`
- Modify: `apps/web/src/components/RunRow.stories.tsx`
- Modify: `apps/web/src/components/RunRow.tsx`
- Modify: `apps/web/src/components/index.ts`
- Create: `apps/web/src/mocks/activity.ts`
- Modify: `apps/web/src/mocks/dto/runs.ts`
- Modify: `apps/web/src/mocks/types.ts`
- Modify: `apps/web/src/screens/RunDetail.tsx`
- Modify: `apps/web/src/screens/RunSidePanel.tsx`
- Modify: `apps/web/src/screens/Runs.tsx`
- Modify: `apps/web/src/screens/runDetail.stories.tsx`
- Modify: `apps/web/src/screens/runs.stories.tsx`
- Modify: `apps/web/src/screens/storyIds.ts`
- Delete: `apps/web/design/next-stories/run-agent-activity/`

**Interfaces:**

- Produces: `CurrentTaskChip`, `RunActivity` components and the story view data in `apps/web/src/mocks/activity.ts`; `RunDetailData.idle.endMinutes` required (promotion makes it required and reads it from `idleEndSeconds`); `RunRow` optional `taskNote`; a real CSS class for the run list task line (replaces the drawing's inline token styles). Later web tasks read these from the promoted files.

- [x] **Step 1:** Run `node .agent/skills/dev-plan/scripts/next-stories.mjs promote run-agent-activity` in the worktree. Never copy or retype a next file.
- [x] **Step 2:** On `CONFLICT=` lines, resolve the markers in those files only, then run `next-stories.mjs promote run-agent-activity --finish`.
- [x] **Step 3:** Make `idle.endMinutes` required in `apps/web/src/mocks/types.ts` and the promoted `RunDetail`/`RunSidePanel` (drop the 30 fallback); replace the inline token styles of the run list task line with a CSS-module class using tokens only.
- [x] **Step 4:** Run `pnpm --filter @agentdesk/web exec vitest run src/screens/runDetail.test.tsx src/screens/runs.test.tsx src/components/RunRow.test.tsx` (name the cases touched with `-t`) and the story tests of the touched files; `pnpm typecheck` for web. Expected: PASS.
- [x] **Step 5:** Commit `feat(web): promote run activity stories`.

---

### Task 2: Contracts and core foundation: activity schemas, route, DTO fields, deriveCurrentTask

**Depends on:** none

**Files:**

- Create: `packages/contracts/src/schemas/activity.ts`
- Create: `packages/contracts/src/schemas/activity.test.ts`
- Modify: `packages/contracts/src/schemas/runs.ts`
- Modify: `packages/contracts/src/schemas/events.ts`
- Modify: `packages/contracts/src/routes.ts`
- Modify: `packages/contracts/src/route-access.ts`
- Modify: `packages/contracts/src/index.ts`
- Create: `packages/core/src/activity/derive-current-task.ts`
- Create: `packages/core/src/activity/derive-current-task.test.ts`
- Modify: `packages/core/src/index.ts`

**Interfaces:**

- Also produces in core (a pure function, foundation so API tasks code against it): `deriveCurrentTask(input: {tasks: ActivityItem[]; subagents: ActivityItem[]; focus: ActivityItem|null; action: ActivityItem|null; runStatus: string}): {text: string; source: ActivitySource}|null`: in-progress `task` item or the `focus` item (declared), else running subagents' descriptions joined (delegated), else the `action` (observed, only while `runStatus === 'running'`). Exported from `@agentdesk/core`.
- Produces (all exported from `@agentdesk/contracts`):
  - `ACTIVITY_CAPS = { itemsPerKind: 100, textChars: 200, opsPerLine: 20, wireChars: 8000 } as const`; `ACTIVITY_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/`
  - `ActivityKind` = `'task'|'subagent'|'background'|'focus'|'action'`; `ActivityStatus` = `'running'|'completed'|'failed'|'cancelled'`; `ActivitySource` = `'declared'|'delegated'|'observed'`; `ActivityCapability` = `'reported'|'unsupported'|'unknown'`; `StoredCapability` = `'reported'|'unsupported'`
  - `ActivityItem` `{ id: string; text: string; status: ActivityStatus; source: ActivitySource; startedAt: string|null; endedAt: string|null }`
  - `AgentActivity` `{ currentTask: {text: string; source: ActivitySource}|null; tasks: ActivityItem[]; subagents: ActivityItem[]; background: ActivityItem[]; capabilities: {tasks: ActivityCapability; subagents: ActivityCapability; background: ActivityCapability}; capReached: boolean; rev: number }` (no focus row)
  - `ActivityOp` `{ kind: ActivityKind; id: string; text?: string; status: ActivityStatus; source?: ActivitySource; seq: number; startedAt?: string; endedAt?: string }`
  - `ActivityWireLine` `{ v: 1; caps?: {tasks: StoredCapability; subagents: StoredCapability; background: StoredCapability}; ops: ActivityOp[] }` (decoded JSON; at most 20 ops; the encoded line is `agentdesk: activity <base64>`, at most 8000 base64 chars)
  - `RunActivityEvent` = `{mode:'snapshot', activity: AgentActivity} | {mode:'patch', rev: number, items: (ActivityItem & {kind: 'task'|'subagent'|'background'})[], currentTask, capReached}`
  - `RunDto.activity: {currentTask: {text,source}|null; activeHelpers: number}|null`; `ProjectRunEvent` gains `agentNote: string|null`, `activity` (same shape), `activityRev: number`
  - `routes.runs.activity` (`GET /api/runs/:runId/activity`, responds `AgentActivity`); doc comment on `routes.runs.events` lists the `activity` frame; `routeAccess['runs.activity'] = project('run:read','runId')`

- [x] **Step 1:** In `activity.test.ts` write failing cases: `it.each` pins each cap constant and the id regex; `ActivityKind` accepts `focus` and `action`; `capabilities` accept `unknown` for `AgentActivity` but `ActivityWireLine.caps` rejects it; `AgentActivity` rejects a `focus` key; a line with 21 ops fails; `RunDto.activity` accepts null. In `derive-current-task.test.ts`: `it.each` pins the order declared, delegated, observed, the focus item as declared, and the observed action hidden unless `running`.
- [x] **Step 2:** Run `pnpm --filter @agentdesk/contracts exec vitest run src/schemas/activity.test.ts` and `pnpm --filter @agentdesk/core exec vitest run src/activity/derive-current-task.test.ts`. Expected: FAIL (module missing).
- [x] **Step 3:** Implement `activity.ts` and `deriveCurrentTask` per the Interfaces block; add the `runs.ts`, `events.ts`, `routes.ts`, `route-access.ts`, `index.ts` edits.
- [x] **Step 4:** Add a `route-access` case that `runs.activity` has an entry (the existing exhaustive route-access test must pass). Run the activity test file and the route-access test file by case. Expected: PASS. `pnpm typecheck`.
- [x] **Step 5:** Commit `feat(contracts): run activity schemas, route and deriveCurrentTask`.

---

### Task 3: DB: run_activity tables and agents.provider default

**Depends on:** none

**Files:**

- Modify: `packages/db/src/schema/app.ts`
- Create: `packages/db/migrations/0077_run_activity.sql`
- Create: `packages/db/migrations/0078_agents_provider_no_default.sql`
- Create: `packages/db/migrations/meta/0077_snapshot.json`
- Create: `packages/db/migrations/meta/0078_snapshot.json`
- Modify: `packages/db/migrations/meta/_journal.json`
- Modify: `packages/db/test/rls.int.test.ts`
- Modify: `packages/db/test/tenant-isolation-catalog.int.test.ts`
- Modify: `packages/db/test/migrate.int.test.ts`

**Interfaces:**

- Produces Drizzle tables `runActivity` and `runActivityState` exactly as the spec's "Data model" (PK `(run_id, kind, item_id)`; kind CHECK `task|subagent|background|focus|action`; status and source CHECKs; index `(run_id, rev)`; RLS `org_isolation`, FORCE, GRANT as migration 0019; both cascade on run delete; `run_activity_state` `capabilities jsonb`, `cap_reached boolean default false`, `dropped integer default 0`, `rev bigint default 0`). `agents.provider` has no default.

- [x] **Step 1:** Write failing integration cases: `migrate.int.test.ts` (0077 backfills nothing; kind CHECK accepts `focus` and rejects `bogus`; 0078 drops the default and existing rows keep their value); `rls.int.test.ts` insert map and `tenant-isolation-catalog.int.test.ts` list both tables (org A cannot read or write org B as `agentdesk_app`).
- [x] **Step 2:** Run each by case. Expected: FAIL.
- [x] **Step 3:** Edit `schema/app.ts`, generate migrations with the repo's drizzle flow, hand-write RLS statements as 0019 does. Never edit an applied migration.
- [x] **Step 4:** Run the three test files by case. Expected: PASS.
- [x] **Step 5:** Commit `feat(db): run_activity tables and drop agents.provider default`.

---

### Task 4: Plugin SDK: AgentRunnerSpec and manifest fields

**Depends on:** none

**Files:**

- Create: `packages/plugin-sdk/src/runner-spec.ts`
- Create: `packages/plugin-sdk/src/runner-spec.test.ts`
- Modify: `packages/plugin-sdk/src/agent.ts`
- Modify: `packages/plugin-sdk/src/skills.ts`
- Modify: `packages/plugin-sdk/src/testkit/index.ts`
- Modify: `packages/plugin-sdk/src/index.ts`

**Interfaces:**

- Produces:
  - `AgentRunnerSpec` zod schema and type (contents of `runner.json`): `{ install: {package: string; version: string; sha256?: string; bin: string}; managedConfigs: {file: string; target: string}[]; scripts: {hook: string; transcript: string; commands: string; prepare: string; activity?: string; pluginsInstall?: string}; terminal?: unknown; skillFolder?: string }`. Files named are relative to the plugin's `runner/` dir.
  - `AgentManifest` gains `skillFolder: string`, `reservedEnvPrefixes: string[]`, `terminal?: {themeRemap?: string}`, `agentPlugins?: {settingsPath: string; defaultStores: string[]}`.
  - `skills.ts`: the host passes skill folders to SCM plugins (add `skillFolders: string[]` to the skill-store context type the SCM plugins receive).
  - testkit `runAgentRunnerContractSuite(opts: {runnerDir: string; stateDirEnv?: string})`: validates `runner.json` against the schema, every named file exists, a malformed hook payload exits 0, wire lines parse as `ActivityWireLine`, seq monotonic and replay idempotent, state only under `AGENTDESK_STATE_DIR`. It skips the activity checks while `scripts.activity` is absent.

- [x] **Step 1:** In `runner-spec.test.ts` write failing cases: valid spec parses; missing `scripts.hook` fails; `sha256` must be 64 hex; a sample plugin dir in a temp folder passes the suite and a dir with a missing file fails.
- [x] **Step 2:** Run `pnpm --filter @agentdesk/plugin-sdk exec vitest run src/runner-spec.test.ts`. Expected: FAIL.
- [x] **Step 3:** Implement the schema, manifest fields and `runAgentRunnerContractSuite` next to the existing `runAgentContractSuite`; export from `index.ts`.
- [x] **Step 4:** Run the file by case and `pnpm typecheck`. Expected: PASS.
- [x] **Step 5:** Commit `feat(plugin-sdk): agent runner spec and manifest fields`.

---

### Task 5: Contracts: generic skill and env validators, manifest DTO fields

**Depends on:** none

**Files:**

- Modify: `packages/contracts/src/schemas/env.ts`
- Modify: `packages/contracts/src/schemas/plugins.ts`
- Modify: `packages/contracts/src/skill-store.ts`
- Test: `packages/contracts/src/skill-store.test.ts`
- Test: `packages/contracts/src/schemas/env.test.ts`

**Interfaces:**

- Produces: `skill-store.ts` validators take the folder names as an argument (`skillFolders: readonly string[]`) instead of the literal `AGENT_SKILL_FOLDER`; `env.ts` reserved-prefix validator takes `reservedPrefixes: readonly string[]`; the plugins DTO exposes the manifest fields `skillFolder`, `reservedEnvPrefixes`, `terminal`, `agentPlugins` (optional where the SDK's are optional). These edits add no export, so `index.ts` is not touched.

- [x] **Step 1:** Write failing cases in the two test files: a folder or prefix not in the passed list is rejected, one in the list accepted; no `claude` literal needed to pass. Add a plugins DTO parse case with the new fields.
- [x] **Step 2:** Run each by case. Expected: FAIL.
- [x] **Step 3:** Change the signatures; keep callers compiling by passing the old literals in a temporary local const in each caller that does not yet get the manifest (callers are replaced in Tasks 17, 22, 26; the temporary const lives in the validator's default argument).
- [x] **Step 4:** Run the cases and `pnpm typecheck`. Expected: PASS.
- [x] **Step 5:** Commit `refactor(contracts): skill folders and env prefixes come from manifests`.

---

### Task 6: Neutral runner plumbing: activity-line, install-agents, runner-context

**Depends on:** Task 4

**Files:**

- Create: `images/runner/agents/activity-line.mjs`
- Create: `images/runner/test/activity-line.test.ts`
- Create: `images/runner/install-agents.mjs`
- Create: `images/runner/test/install-agents.test.ts`
- Create: `scripts/runner-context.mjs`
- Create: `scripts/runner-context.test.ts`

**Interfaces:**

- Produces:
  - `activity-line.mjs` exports `createActivityLine(opts: {stateDir: string; caps?: object; now?: () => number}): { emit(ops: object[]): string[] }`; it assigns monotonic `seq` persisted in `stateDir`, splits at 20 ops and 8000 base64 chars, truncates text to 200 chars, and returns the lines `agentdesk: activity <base64 JSON>` (the first line carries `caps`). It also exports `throttle(now, lastAt, minMs=2000)` for the observed action. It knows no CLI.
  - `install-agents.mjs`: CLI `node install-agents.mjs <pluginsRunnerRoot> <outDir>` installs each CLI from every `runner.json` (pinned version, optional sha256 check) using `npm`, with the npm binary injectable for tests.
  - `runner-context.mjs`: `assembleRunnerContext(opts: {repoRoot: string; outDir: string}): Promise<{hash: string}>` copies `images/runner` plus each `plugins/*-agent/runner` into one build context and returns a stable content hash; CLI form `node scripts/runner-context.mjs <outDir>`.

- [x] **Step 1:** Write failing tests: replay of the same payload yields the same seq (idempotent); seq persists across a new `createActivityLine` on the same `stateDir`; 25 ops split into two lines; a text of 300 chars is cut to 200 with an ellipsis; throttle returns false inside 2 s with an injected clock; `install-agents` with a stub npm (no network) installs each pinned version and fails on a sha mismatch; `runner-context` hash is stable and changes when a plugin file changes.
- [x] **Step 2:** Run each test file by case. Expected: FAIL.
- [x] **Step 3:** Implement the three modules.
- [x] **Step 4:** Run the cases. Expected: PASS. Run `pnpm typecheck`.
- [x] **Step 5:** Commit `feat(runner): neutral activity line, agent installer, build context`.

---

### Task 7: Core: log-parser activity kind

**Depends on:** Task 2

**Files:**

- Modify: `packages/core/src/kube/log-parser.ts`
- Test: `packages/core/test/kube/log-parser.test.ts`

**Interfaces:**

- Consumes: `ActivityWireLine` from Task 2.
- Produces:
  - `parseLogLine` returns `{kind: 'activity'; line: ActivityWireLine}` for `agentdesk: activity <base64>`; a malformed, oversized (over 8000 chars) or schema-invalid payload returns `{kind: 'activity-dropped'}` and never throws.

- [x] **Step 1:** Write failing cases: parser accepts a valid line, drops bad base64, bad JSON, 21 ops and over-8000 chars (BR-17).
- [x] **Step 2:** Run the file by case. Expected: FAIL.
- [x] **Step 3:** Implement the parser change (no `index.ts` change).
- [x] **Step 4:** Run the cases; `pnpm typecheck`. Expected: PASS.
- [x] **Step 5:** Commit `feat(core): parse activity log lines`.

---

### Task 8: Claude plugin: move runner code

**Depends on:** Task 4

**Files:**

- Create: `plugins/claude-agent/runner/hook.mjs`
- Create: `plugins/claude-agent/runner/transcript.mjs`
- Create: `plugins/claude-agent/runner/commands.sh`
- Create: `plugins/claude-agent/runner/prepare.sh`
- Create: `plugins/claude-agent/runner/plugins.sh`
- Create: `plugins/claude-agent/runner/managed-settings.json`
- Create: `plugins/claude-agent/runner/runner.json`
- Create: `plugins/claude-agent/runner/fake/fake-claude-log.mjs`
- Create: `plugins/claude-agent/runner/test/claude-hook.test.ts`
- Create: `plugins/claude-agent/runner/test/claude-transcript.test.ts`
- Create: `plugins/claude-agent/runner/test/claude-usage.test.ts`
- Create: `plugins/claude-agent/runner/test/claude-entrypoint.test.ts`
- Create: `plugins/claude-agent/runner/test/fixtures/`
- Create: `plugins/claude-agent/runner/test/stubs/`
- Modify: `plugins/claude-agent/src/manifest.ts`
- Modify: `plugins/claude-agent/test/contract.test.ts`
- Modify: `plugins/claude-agent/vitest.config.ts`

**Interfaces:**

- Consumes: `AgentRunnerSpec`, manifest fields, `runAgentRunnerContractSuite` (Task 4).
- Produces: a plugin runner dir whose `runner.json` follows `AgentRunnerSpec` (pinned Claude 2.1.323 install, config target paths, `scripts` hook, transcript, commands, prepare, pluginsInstall); `prepare.sh` holds the onboarding moved from `entrypoint.sh` lines 178-191; `plugins.sh` the Claude Code plugin install; the manifest sets `skillFolder`, `reservedEnvPrefixes`, `agentPlugins {settingsPath, defaultStores}`.

- [x] **Step 1:** Copy (not delete) the files from `images/runner/agents/claude/`, the claude tests, fixtures and stubs from `images/runner/test/`, and `packages/core/src/kube/fake-claude-log.mjs`; fix relative import paths. Task 14 and Task 16 delete the originals.
- [x] **Step 2:** Write `runner.json` from the Dockerfile ARG pins and `/etc/*` COPY lines; add a drift test that the pin equals the fixture README version.
- [x] **Step 3:** Update `manifest.ts` and `test/contract.test.ts` to assert the new fields and call `runAgentRunnerContractSuite`.
- [x] **Step 4:** Make the plugin's vitest `include` find `runner/test/**` (a test include only; never touch coverage config; if a coverage rule blocks it, stop and ask). Run each moved test file by case. Expected: PASS.
- [x] **Step 5:** Commit `refactor(claude-agent): move runner code into the plugin`.

---

### Task 9: Codex plugin: move runner code

**Depends on:** Task 4

**Files:**

- Create: `plugins/codex-agent/runner/hook.mjs`
- Create: `plugins/codex-agent/runner/transcript.mjs`
- Create: `plugins/codex-agent/runner/commands.sh`
- Create: `plugins/codex-agent/runner/prepare.sh`
- Create: `plugins/codex-agent/runner/managed-config.toml`
- Create: `plugins/codex-agent/runner/runner.json`
- Create: `plugins/codex-agent/runner/test/codex-hook.test.ts`
- Create: `plugins/codex-agent/runner/test/codex-transcript.test.ts`
- Create: `plugins/codex-agent/runner/test/codex-usage.test.ts`
- Create: `plugins/codex-agent/runner/test/fixtures/`
- Create: `plugins/codex-agent/runner/test/stubs/`
- Create: `plugins/codex-agent/test/fixtures/`
- Modify: `plugins/codex-agent/src/manifest.ts`
- Modify: `plugins/codex-agent/test/contract.test.ts`
- Modify: `plugins/codex-agent/vitest.config.ts`

**Interfaces:**

- Consumes: Task 4 spec and suite. Produces: `runner.json` (pinned Codex 0.172.0), manifest fields, and the adapter fixtures copied from `packages/core/test/fixtures/agents/codex/*`.

- [x] **Step 1:** Copy from `images/runner/agents/codex/`, `images/runner/test/` codex files, fixtures and stubs, and `packages/core/test/fixtures/agents/codex/*`; fix paths.
- [x] **Step 2:** Write `runner.json` and the pin drift test; update `manifest.ts` and `contract.test.ts` (suite call).
- [x] **Step 3:** Fix the plugin vitest `include` as in Task 8 (test include only). Run each moved test file by case. Expected: PASS.
- [x] **Step 4:** Commit `refactor(codex-agent): move runner code into the plugin`.

---

### Task 10: OpenCode plugin: move runner code

**Depends on:** Task 4

**Files:**

- Create: `plugins/opencode-agent/runner/hook.mjs`
- Create: `plugins/opencode-agent/runner/transcript.mjs`
- Create: `plugins/opencode-agent/runner/commands.sh`
- Create: `plugins/opencode-agent/runner/prepare.sh`
- Create: `plugins/opencode-agent/runner/managed-config.json`
- Create: `plugins/opencode-agent/runner/runner.json`
- Create: `plugins/opencode-agent/runner/test/opencode-hook.test.ts`
- Create: `plugins/opencode-agent/runner/test/opencode-transcript.test.ts`
- Create: `plugins/opencode-agent/runner/test/opencode-usage.test.ts`
- Create: `plugins/opencode-agent/runner/test/fixtures/`
- Create: `plugins/opencode-agent/runner/test/stubs/`
- Create: `plugins/opencode-agent/test/fixtures/`
- Modify: `plugins/opencode-agent/src/manifest.ts`
- Modify: `plugins/opencode-agent/test/contract.test.ts`
- Modify: `plugins/opencode-agent/vitest.config.ts`

**Interfaces:**

- Produces: `runner.json` (pinned OpenCode 2.4.4), manifest fields, fixtures copied from `packages/core/test/fixtures/agents/opencode/*`. `managed-config.json` gains `experimental.todo: true` here (human decision, record in the PR) with a managed-config test asserting it.

- [x] **Step 1:** Write a failing test `managed-config.todo` asserting `experimental.todo === true` in `runner/managed-config.json`.
- [x] **Step 2:** Copy files as in Task 9 for opencode; add the setting; run the test. Expected: PASS.
- [x] **Step 3:** Write `runner.json`, drift test, manifest and `contract.test.ts` updates; fix vitest include (tests only).
- [x] **Step 4:** Run moved tests by case. Expected: PASS.
- [x] **Step 5:** Commit `refactor(opencode-agent): move runner code into the plugin`.

---

### Task 11: Claude activity mapper

**Depends on:** Task 2, Task 6, Task 8

**Files:**

- Create: `plugins/claude-agent/runner/activity.mjs`
- Create: `plugins/claude-agent/runner/test/activity.test.ts`
- Create: `plugins/claude-agent/runner/test/fixtures/activity-*`
- Create: `plugins/claude-agent/runner/test/fixtures/README.md`
- Modify: `plugins/claude-agent/runner/hook.mjs`
- Modify: `plugins/claude-agent/runner/runner.json`

**Interfaces:**

- Consumes: `createActivityLine` (Task 6), `ActivityWireLine` (Task 2).
- Produces: `mapClaudeHook(payload: unknown, state): ActivityOp[]` in `activity.mjs`: SubagentStart/Stop to `subagent` ops; PostToolUse `TaskCreate|TaskUpdate` to `task` ops (declared); `Agent` to subagent description; PreToolUse to the single `action` row (throttled 2 s); `Stop` emits no close op for any kind; `Stop.background_tasks` subagent entries ignored, shell entries become `background` items with no `command` on the wire. First line `caps`: all three `reported`. `runner.json` sets `scripts.activity`.

- [x] **Step 1:** Write failing `it.each` cases over real payload fixtures (Claude 2.1.323, scrubbed, README with version and capture date): each branch above, an unknown payload and an empty-type `SubagentStop` produce no op, a malformed payload exits 0, Stop with a running helper emits no close, seq replay idempotent (BR-9, BR-17, BR-24).
- [x] **Step 2:** Run `pnpm --filter @agentdesk/claude-agent exec vitest run runner/test/activity.test.ts`. Expected: FAIL.
- [x] **Step 3:** Implement `activity.mjs`, wire it into `hook.mjs`, add `scripts.activity`. Hook input is data only, never a shell.
- [x] **Step 4:** Run the cases and the contract suite case. Expected: PASS.
- [x] **Step 5:** Commit `feat(claude-agent): report run activity`.

---

### Task 12: Codex activity mapper

**Depends on:** Task 2, Task 6, Task 9

**Files:**

- Create: `plugins/codex-agent/runner/activity.mjs`
- Create: `plugins/codex-agent/runner/test/activity.test.ts`
- Create: `plugins/codex-agent/runner/test/fixtures/activity-*`
- Modify: `plugins/codex-agent/runner/hook.mjs`
- Modify: `plugins/codex-agent/runner/runner.json`

**Interfaces:**

- Produces: `mapCodexHook(payload, state): ActivityOp[]`: SubagentStart/Stop to unnamed `subagent` ops (the UI shows "Subagent N"); `create_goal`/`update_goal` to one `focus` op (id `current`, source `declared`) and never a `task` op; first line `caps` = tasks `unsupported`, subagents `reported`, background `unsupported`; a plan or background payload is dropped and counted.

- [x] **Step 1:** Write failing cases from the 0.172.0 fixture (BR-8, BR-31): goal gives one `focus` op and no `task` op; first line caps as above; plan and background payloads yield no op; Stop closes nothing; malformed exits 0.
- [x] **Step 2:** Run by case. Expected: FAIL.
- [x] **Step 3:** Implement, wire in `hook.mjs`, set `scripts.activity`.
- [x] **Step 4:** Run the cases. Expected: PASS.
- [x] **Step 5:** Commit `feat(codex-agent): report run activity`.

---

### Task 13: OpenCode activity mapper

**Depends on:** Task 2, Task 6, Task 10

**Files:**

- Create: `plugins/opencode-agent/runner/activity.mjs`
- Create: `plugins/opencode-agent/runner/test/activity.test.ts`
- Create: `plugins/opencode-agent/runner/test/fixtures/activity-*`
- Modify: `plugins/opencode-agent/runner/hook.mjs`
- Modify: `plugins/opencode-agent/runner/runner.json`

**Interfaces:**

- Produces: `mapOpenCodeEvent(event, state): ActivityOp[]`: job events to `background`, `todowrite` to declared `task` ops (BR-23), tool events to the throttled `action`; caps all `reported`.

- [x] **Step 1:** Write failing cases from the 2.4.4 fixtures: todowrite becomes declared tasks, job start and end, tool action throttled with an injected clock, malformed exits 0, session end emits closing ops, Stop-equivalent closes nothing.
- [x] **Step 2:** Run by case. Expected: FAIL.
- [x] **Step 3:** Implement, wire in `hook.mjs`, set `scripts.activity`.
- [x] **Step 4:** Run the cases. Expected: PASS.
- [x] **Step 5:** Commit `feat(opencode-agent): report run activity`.

---

### Task 14: Runner image uses plugin runner dirs

**Depends on:** Task 6, Task 8, Task 9, Task 10

**Files:**

- Modify: `images/runner/Dockerfile`
- Modify: `images/runner/entrypoint.sh`
- Modify: `images/runner/select-plugins.mjs`
- Modify: `images/runner/settings.json`
- Modify: `images/runner/test/dockerfile.test.ts`
- Modify: `images/runner/test/entrypoint.test.ts`
- Delete: `images/runner/agents/claude/`
- Delete: `images/runner/agents/codex/`
- Delete: `images/runner/agents/opencode/`

**Interfaces:**

- Consumes: `install-agents.mjs`, assembled context layout (Task 6), plugin `runner.json` files.
- Produces: Dockerfile installs each CLI via `install-agents.mjs` from `runner.json` (ARG pins removed) and copies managed configs to the `runner.json` target paths; `entrypoint.sh` builds the kind allowlist from `agents/$AGENT/` and calls the plugin `prepare.sh` and `plugins.sh`; `select-plugins.mjs` is generic via `manifest.agentPlugins`; `settings.json` moves with claude. Old tests under `images/runner/test/` that moved to plugins are removed with the folders.

- [x] **Step 1:** Update `dockerfile.test.ts` (drift test reads `runner.json` pins) and `entrypoint.test.ts` to the new layout first; run them. Expected: FAIL.
- [x] **Step 2:** Edit Dockerfile, entrypoint, select-plugins, settings; delete the old folders and the tests that moved.
- [x] **Step 3:** Run both test files by case (no npm network). Expected: PASS.
- [x] **Step 4:** Commit `refactor(runner): build the image from plugin runner dirs`.

---

### Task 15: Build context in CI and scripts

**Depends on:** Task 6, Task 14

**Files:**

- Modify: `scripts/runner-image.sh`
- Modify: `scripts/smoke-app-images.sh`
- Modify: `.github/workflows/ci.yml`
- Modify: `.agent/skills/create-pr/scripts/pr-gates.sh`

**Interfaces:**

- Consumes: `node scripts/runner-context.mjs <outDir>` (Task 6). Produces: every image build and the image hash use the assembled context. `ci.yml` (about line 275) and `pr-gates.sh` (about line 161) are human-reviewed files: the PR waits for a human.

- [ ] **Step 1:** Change each script to run `runner-context.mjs` into a temp dir and build from it; `runner-image.sh` (line about 89) hashes the context.
- [ ] **Step 2:** Run `bash -n` on each script and the existing script tests by case (`scripts/` tests naming the file). Expected: PASS. If a runner image cannot be built here, say so in the PR.
- [ ] **Step 3:** Commit `ci(runner): build from the assembled runner context`.

---

### Task 16: Core: plugin-driven stores, config, registry, fake pod

**Depends on:** Task 2, Task 4, Task 8, Task 9, Task 10

**Files:**

- Modify: `packages/core/src/kube/fake-pod.mjs`
- Test: `packages/core/test/kube/fake-pod.test.ts`
- Delete: `packages/core/src/kube/fake-claude-log.mjs`
- Delete: `packages/core/test/fixtures/agents/`
- Modify: `packages/core/src/plugins/select-plugins.ts`
- Modify: `packages/core/src/config.ts`
- Modify: `packages/core/src/agents/registry.ts`
- Test: `packages/core/test/config.test.ts`
- Test: `packages/core/test/plugins/select-plugins.test.ts`

**Interfaces:**

- Consumes: manifest fields (Task 4), `plugins/claude-agent/runner/fake/fake-claude-log.mjs` (Task 8), `createActivityLine` shape (Task 6).
- Produces: `AgentRegistry` exposes `skillFolder`, `reservedEnvPrefixes`, `terminal`, `agentPlugins` per agent; `PROVIDER_PLUGINS` default derived from `BUILTIN_*`; `select-plugins.ts` reads stores from `manifest.agentPlugins`; `fake-pod.mjs` loads the runner dir named by `FAKE_AGENT_RUNNER_DIR` (no default path into `images/`) and gains flags `--fake-activity` (one running task, subagents and a background job upserted, items close at turn end) and `--fake-activity-background` (a helper outliving the main agent Stop), and variants `--fake-activity-no-subagents`, `--fake-question` and `--fake-question-helper` (Agent call: the spec's Q6 lists these as assumed by e2e). No `index.ts` change. Existing core tests that imported the moved fixtures now import from the plugin test dirs.

- [x] **Step 1:** Write failing cases: `fake-pod.test.ts` each flag emits parseable `agentdesk: activity` lines and `--fake-activity-background` emits no close at Stop; core config default derivation; select-plugins reads the manifest; an isolation guard test that core and web files do not reference `images/runner/agents/`.
- [x] **Step 2:** Run by case. Expected: FAIL.
- [x] **Step 3:** Implement; repoint the tests that used `packages/core/test/fixtures/agents/*`; delete the moved files.
- [x] **Step 4:** Run the changed and touched core cases; `pnpm typecheck`. Expected: PASS.
- [x] **Step 5:** Commit `refactor(core): derive agent config from plugins and add fake activity`.

---

### Task 17: SCM plugins take skill folders from the host

**Depends on:** Task 4

**Files:**

- Modify: `plugins/github-scm/src/skills.ts`
- Modify: `plugins/github-scm/src/store.ts`
- Modify: `plugins/github-scm/src/code.ts`
- Modify: `plugins/gitlab-scm/src/skills.ts`
- Modify: `plugins/gitlab-scm/src/store.ts`
- Modify: `plugins/gitlab-scm/src/code.ts`
- Modify: `plugins/fake-scm/src/skills.ts`
- Modify: `plugins/fake-scm/src/store.ts`
- Modify: `plugins/fake-scm/src/code.ts`
- Test: `plugins/github-scm/test/skills.test.ts`
- Test: `plugins/gitlab-scm/test/skills.test.ts`
- Test: `plugins/fake-scm/test/skills.test.ts`

**Interfaces:**

- Consumes: `skillFolders` in the SDK skill-store context (Task 4). Produces: no hard-coded folder literal in these files.

- [x] **Step 1:** Write failing cases in each skills test: a folder list `['.x-agent/skills']` passed by the host is used and no `.claude` literal appears.
- [x] **Step 2:** Run by case. Expected: FAIL.
- [x] **Step 3:** Replace the literals with the passed folders.
- [x] **Step 4:** Run the cases. Expected: PASS.
- [x] **Step 5:** Commit `refactor(scm): skill folders come from the host`.

---

### Task 18: Worker: activity sink

**Depends on:** Task 2, Task 3, Task 7

**Files:**

- Create: `apps/worker/src/activities/activity-store.ts`
- Create: `apps/worker/src/activities/activity-store.int.test.ts`
- Modify: `apps/worker/src/activities/run.activities.impl.ts`

**Interfaces:**

- Consumes: `ActivityWireLine` (Task 2), `runActivity`, `runActivityState` (Task 3), parser `activity` kind (Task 7).
- Produces: `createActivitySink(deps: {db; redact: (text: string) => string; notify; now: () => Date}): { apply(ctx: {orgId: string; projectId: string; runId: string}, line: ActivityWireLine): Promise<void>; dropped(ctx): Promise<void> }`. One `withOrg` transaction per line: lock the state row, apply ops under the `src_seq` guard, redact with the run's secrets then truncate to 200 and strip NUL and control characters, enforce the 100-per-kind cap (drop, count, set `cap_reached`), drop ops of kind task, subagent or background when that capability is `unsupported` (never `focus` or `action`), bump `rev`, call `notifyRunStatus`. It never writes `run_events` or workflow history. A bad line is dropped, counted and logged with run and org ids and no payload. `followPodLogs` dispatches `parsed.kind === 'activity'` to `apply` and `activity-dropped` to `dropped`.

- [x] **Step 1:** Write failing integration cases (Testcontainers, injected clock): replay and out-of-order seq give each item once; item 101 of a kind dropped with `cap_reached` and dropped counted; secret, NUL and 300-char text redacted and cut; `<script>` text stored verbatim as plain; unsupported tasks dropped but `focus` kept; Codex fixture gives empty `tasks` and `currentTask` source from the goal; Stop-like op sequence closes nothing; resume resets `src_seq` without reopening closed items (BR-18); concurrent lines serialise and `rev` is monotonic; no `if provider` in the file (isolation guard).
- [x] **Step 2:** Run `pnpm --filter @agentdesk/worker exec vitest run src/activities/activity-store.int.test.ts` by case. Expected: FAIL.
- [x] **Step 3:** Implement the sink and the dispatch.
- [x] **Step 4:** Run the cases; `pnpm typecheck`. Expected: PASS.
- [x] **Step 5:** Commit `feat(worker): store run activity`.

---

### Task 19: Worker: close items on pause or final, transcript truncation

**Depends on:** Task 3

**Files:**

- Modify: `apps/worker/src/activities/run-status.activity.ts`
- Modify: `apps/worker/src/activities/transcript-store.ts`
- Test: `apps/worker/test/run-status-activity-close.int.test.ts`
- Test: `apps/worker/test/transcript-store.test.ts`

**Interfaces:**

- Produces: `setRunStatusTx` sets `status = 'cancelled'`, `ended_at = now` and bumps `rev` for every `running` `run_activity` row of the run in the same transaction when the new status is `paused` or any final status, and leaves them for `running`/`idle`. `transcript-store.ts` drops `UNCAPPED_TOOLS` and trusts the adapter's `truncated` flag (Agent call from the spec).

- [x] **Step 1:** Write failing cases: paused and each final status close running items in the same tx; `running` leaves them; resume keeps old items closed; transcript store no longer special-cases tools.
- [x] **Step 2:** Run each by case. Expected: FAIL.
- [x] **Step 3:** Implement. Do not add a timer rule, workflow change or `patched()` guard.
- [x] **Step 4:** Run the cases. Expected: PASS.
- [x] **Step 5:** Commit `feat(worker): close running activity on pause and end`.

---

### Task 20: API: GET activity and RunDto.activity

**Depends on:** Task 2, Task 3

**Files:**

- Modify: `apps/api/src/runs/runs.controller.ts`
- Modify: `apps/api/src/runs/runs.service.ts`
- Create: `apps/api/test/run-activity.int.test.ts`
- Modify: `apps/api/test/runs.int.test.ts`

**Interfaces:**

- Consumes: `deriveCurrentTask` (Task 2), tables (Task 3), `routes.runs.activity` (Task 2).
- Produces: `RunsService.getActivity(session, runId): Promise<AgentActivity>` and `RunsService.readActivity(tx, runId, projectId): Promise<AgentActivity>` (reused by Task 21); `RunDto.activity` from a lateral read of `run_activity` for one run filtered by `project_id`; no state row gives empty lists, every capability `unknown`, `currentTask` null and `RunDto.activity` null.

- [x] **Step 1:** Write failing integration cases through the real guard and `withOrg`: allowed (200 with all fields); 403 for a role without `run:read`; 404 for another project's run and for another org's run, same body as a missing run; project admin on P1 gets nothing of P2; legacy run returns `unknown` and null (BR-22); a run whose runner sent `unsupported` returns `unsupported`; list matrix in `runs.int.test.ts` (403, 404, cross-org, cross-project) and `expectContract` for `RunDto.activity`.
- [x] **Step 2:** Run by case. Expected: FAIL.
- [x] **Step 3:** Implement controller route, service reads; permission check before any id lookup.
- [x] **Step 4:** Run the cases; `pnpm typecheck`. Expected: PASS.
- [x] **Step 5:** Commit `feat(api): run activity route and RunDto.activity`.

---

### Task 21: API: SSE activity frames and project stream fields

**Depends on:** Task 20

**Files:**

- Modify: `apps/api/src/sse/sse.service.ts`
- Modify: `apps/api/src/sse/run-status-listener.ts`
- Test: `apps/api/test/sse.int.test.ts`

**Interfaces:**

- Consumes: `RunsService.readActivity` (Task 20), `RunActivityEvent`, `ProjectRunEvent` (Task 2).
- Produces: the run stream sends `event: activity` (no `id:`) as a full snapshot after `status`, then patches of items with `rev` newer than last sent; reconnect sends a new snapshot, `Last-Event-ID` and `after` untouched. The project stream's snapshot re-read (under `withOrg`) fills `agentNote`, `activity`, `activityRev`; frame dedup includes them; a duplicate rev emits no frame.

- [x] **Step 1:** Write failing cases: initial snapshot then a patch with a newer rev; no frame for a duplicate rev; project frame on an activity write; access recheck unchanged (403/404 for a user without access to the stream).
- [x] **Step 2:** Run by case. Expected: FAIL.
- [x] **Step 3:** Implement.
- [x] **Step 4:** Run the cases. Expected: PASS.
- [x] **Step 5:** Commit `feat(api): stream run activity over SSE`.

---

### Task 22: API: agent literals from the registry and manifests

**Depends on:** Task 5, Task 16, Task 17

**Files:**

- Modify: `apps/api/src/projects/projects.service.ts`
- Modify: `apps/api/src/skills/skills.service.ts`
- Modify: `apps/api/src/setup/plugins.service.ts`
- Test: `apps/api/test/projects.service.int.test.ts`
- Test: `apps/api/test/skills.service.test.ts`

**Interfaces:**

- Consumes: registry manifest fields (Task 16), validators (Task 5), SCM folder passing (Task 17). Produces: the placeholder agent seed uses the first enabled registry agent, not a literal; skill folders and `SETTINGS_PATH` come from manifests.

- [ ] **Step 1:** Write failing cases: a registry with no `claude` seeds the first enabled agent; skills service uses manifest folders; plugins service reads `agentPlugins.settingsPath`.
- [ ] **Step 2:** Run by case. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the cases and the `0078` seed case. Expected: PASS.
- [ ] **Step 5:** Commit `refactor(api): agent defaults come from the registry`.

---

### Task 23: Web: activity data layer

**Depends on:** Task 1, Task 2

**Files:**

- Create: `apps/web/src/features/runs/activity.map.ts`
- Create: `apps/web/src/features/runs/activity.map.test.ts`
- Modify: `apps/web/src/features/runs/queries.ts`
- Modify: `apps/web/src/features/runs/map.ts`
- Modify: `apps/web/src/features/runs/detail.map.ts`
- Test: `apps/web/src/features/runs/map.test.ts`
- Test: `apps/web/src/features/runs/detail.map.test.ts`
- Test: `apps/web/src/features/runs/queries.test.ts`
- Modify: `apps/web/src/mocks/msw/handlers.ts`
- Test: `apps/web/src/mocks/msw/contract.test.ts`

**Interfaces:**

- Consumes: `AgentActivity`, `RunDto` (Task 2), promoted view types in `mocks/activity.ts` (Task 1).
- Produces: `runsQueries.activity(orgSlug, runId)` (key starts `['org', orgSlug, ...]`); `mapActivity(dto: AgentActivity, now: Date): RunActivityView` (copy by capability: `unsupported` gives "Not reported by this provider", `unknown` "No activity reported yet", reported and empty "None yet"; "Subagent N" for unnamed; counts "N subagents, M active"); `mapRunChip(run, activity): ChipView|null` (chip rules BR-1 to BR-4, BR-25); `taskNote` for the list in `map.ts` (BR-25, 26, 27, 29, 30) and the idle copy "Pauses after {X}m unattended"; `detail.map.ts` maps `idle.endMinutes`; an MSW handler for the new GET with scenarios loading, empty, error, unsupported, stale, cap-reached.

- [x] **Step 1:** Write failing `it.each` cases for each rule above, incl. BR-22 over the three capability values per kind, markup text as a text node, and the contract test parsing the DTO fixtures.
- [x] **Step 2:** Run each file by case. Expected: FAIL.
- [x] **Step 3:** Implement mappers, query and handler. Web derives nothing: `currentTask` comes from the DTO.
- [x] **Step 4:** Run the cases; `pnpm typecheck`. Expected: PASS.
- [x] **Step 5:** Commit `feat(web): run activity query and mappers`.

---

### Task 24: Web: live activity over SSE

**Depends on:** Task 1, Task 2

**Files:**

- Modify: `apps/web/src/features/runs/useRunEvents.ts`
- Modify: `apps/web/src/features/runs/useProjectEvents.ts`
- Modify: `apps/web/src/features/runs/applyEvents.ts`
- Test: `apps/web/src/features/runs/applyEvents.test.ts`
- Test: `apps/web/src/features/runs/realtime.test.tsx`

**Interfaces:**

- Consumes: the fixed activity query key `['org', orgSlug, 'runs', runId, 'activity']` (an interface fixed in the plan's Global Constraints, not an import: Task 23 builds the same tuple in `runsQueries.activity`; this task keeps it in one local const in `applyEvents.ts`), `RunActivityEvent`, `ProjectRunEvent` (Task 2).
- Produces: `applyActivityEvent(qc, orgSlug, runId, event)` applies a snapshot or patch with `setQueryData`, deduped by rev, no refetch per event; project-stream frames update `RunDto.activity`, `agentNote`; the run view exposes `stale: boolean` true only while the stream is reconnecting (no timer).

- [x] **Step 1:** Write failing cases: duplicate rev shows each item once (BR-16); a patch updates an item in place; reconnect (FakeEventSource close) sets stale and a new snapshot clears it; silence for a long time does not set stale (TC-13.3).
- [x] **Step 2:** Run by case. Expected: FAIL.
- [x] **Step 3:** Implement.
- [x] **Step 4:** Run the cases. Expected: PASS.
- [x] **Step 5:** Commit `feat(web): live run activity`.

---

### Task 25: Web: wire activity into the run page and list

**Depends on:** Task 1, Task 23, Task 24

**Files:**

- Modify: `apps/web/src/app/routes/o.$org.p.$project.runs.$run.tsx`
- Modify: `apps/web/src/app/routes/o.$org.p.$project.runs.index.tsx`
- Modify: `apps/web/src/mocks/runDetail.tsx`
- Test: `apps/web/src/features/runs/detail.route.test.tsx`
- Test: `apps/web/src/features/runs/runs.route.test.tsx`
- Test: `apps/web/src/screens/runDetail.test.tsx`
- Test: `apps/web/src/screens/runs.test.tsx`

**Interfaces:**

- Consumes: `runsQueries.activity`, `mapActivity`, `mapRunChip`, live view (Tasks 23, 24), promoted `CurrentTaskChip`, `RunActivity`, `RunRow.taskNote` (Task 1). Produces: the header chip, the Activity section (loading, empty, error with Retry and request id, stale, cap, finished) and the run list task line show real data; the GET failing shows an error banner in the section only.

- [ ] **Step 1:** Write failing route tests: `runsQueries.activity(org, run).queryKey` equals the key `applyEvents` writes (`['org', orgSlug, 'runs', runId, 'activity']`); the chip and section render from the query; a failing GET shows the banner and Retry refetches; a text node holds markup text; list rows show `taskNote` above the status note; legacy run shows no chip and "No activity reported yet".
- [ ] **Step 2:** Run by case. Expected: FAIL.
- [ ] **Step 3:** Wire the two route components and the story-host mock.
- [ ] **Step 4:** Run the cases; `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(web): show run activity on the run page and list`.

---

### Task 26: Web: agent literals from the registry and manifests

**Depends on:** Task 5

**Files:**

- Modify: `apps/web/src/components/terminalTheme.ts`
- Modify: `apps/web/src/components/SecretField.tsx`
- Modify: `apps/web/src/components/LiveTerminal.tsx`
- Modify: `apps/web/src/components/Terminal.tsx`
- Modify: `apps/web/src/components/PluginList.tsx`
- Modify: `apps/web/src/screens/DeskRules.tsx`
- Modify: `apps/web/src/screens/DeskSetup.tsx`
- Modify: `apps/web/src/screens/Setup3.tsx`
- Modify: `apps/web/src/screens/Setup4.tsx`
- Modify: `apps/web/src/screens/SetupWorkspace.tsx`
- Modify: `apps/web/src/screens/RunTerminalArea.tsx`
- Modify: `apps/web/src/features/desk/skillFolders.ts`
- Modify: `apps/web/src/features/desk/agent.form.ts`
- Modify: `apps/web/src/features/setup/mutations.ts`
- Modify: `apps/web/src/features/setup-script/map.ts`
- Test: `apps/web/src/components/terminalTheme.test.ts`
- Test: `apps/web/src/features/desk/skillFolders.test.ts`

**Interfaces:**

- Consumes: manifest DTO fields (Task 5). Produces: `terminalTheme.ts` takes the manifest `terminal` hint instead of an opencode remap; defaults use the first enabled registry agent; UI copy naming Claude Code comes from the manifest label. Stays flagged and untouched: `agent-coming-soon.ts`, `providerLogos.ts`.

- [x] **Step 1:** Write failing cases: terminal theme from a hint, skill folders from the manifest, default agent from the registry, and a guard that web has no `images/runner/agents/` reference.
- [x] **Step 2:** Run by case. Expected: FAIL.
- [x] **Step 3:** Implement the replacements; existing stories keep working (name any story touched).
- [x] **Step 4:** Run the cases and the tests of touched screens by case; `pnpm typecheck`. Expected: PASS.
- [x] **Step 5:** Commit `refactor(web): agent names come from manifests`.

---

### Task 27: Mock e2e: activity states and list

**Depends on:** Task 25

**Files:**

- Create: `apps/web/e2e/mock/run-activity.spec.ts`
- Create: `apps/web/e2e/mock/run-list-activity.spec.ts`

**Interfaces:**

- Covers: BR-1 (TC-1.1, 1.2), BR-3 (TC-3.1, 3.2), BR-11 (TC-11.1 to 11.4), BR-13 (TC-13.1 to 13.3), BR-15 (TC-15.1 to 15.3), BR-22 (TC-22.1 to 22.3), BR-31 (TC-31.1 to 31.3). Per the spec's Q4, TC-15 asserts the numbers and the word "active". BR-2, 4, 21, 26, 27, 29, 30 are "Not e2e" and proved in Task 23.

- [ ] **Step 1:** Write the specs using the MSW scenarios and `FakeEventSource` pushes (no new helper under `apps/web/e2e/`).
- [ ] **Step 2:** Run `pnpm --filter @agentdesk/web exec playwright test e2e/mock/run-activity.spec.ts -g "TC-1.1"` and then each remaining case by `-g`, and the list spec. Expected: PASS.
- [ ] **Step 3:** Commit `test(web): mock e2e for run activity`.

---

### Task 28: Local e2e: live fake-pod activity

**Depends on:** Task 11, Task 16, Task 18, Task 19, Task 21, Task 25

**Files:**

- Create: `apps/web/e2e/local/run-activity.spec.ts`
- Modify: `scripts/e2e-local.ts`

**Interfaces:**

- Covers: BR-5 (TC-5.1 to 5.3), BR-6 (TC-6.1, 6.2), BR-9 (TC-9.1 to 9.3), BR-10 (TC-10.1, 10.2), BR-24 (TC-24.1, 24.2), BR-25 (TC-25.1, 25.2), BR-28.1 (TC-28.1). Uses the fake pod flags from Task 16 and `FAKE_AGENT_RUNNER_DIR` pointing to `plugins/claude-agent/runner`; `e2e-local.ts` is changed only to wire that variable. Each case uses a fresh org and project and cancels its runs in `afterEach`; waits use `expect.poll`. TC-9.3 uses "the control that pauses the run" and asserts Paused (spec Q2).

- [ ] **Step 1:** Write the spec.
- [ ] **Step 2:** With the stack up (`devbox run dev`), run `pnpm --filter @agentdesk/web exec playwright test e2e/local/run-activity.spec.ts -g "TC-5.1"` and each other case by `-g`. Expected: PASS. If the stack cannot start, say so in the PR and list the specs as written but not run.
- [ ] **Step 3:** Commit `test(web): local e2e for run activity`.

---

### Task 29: Local e2e: access to activity

**Depends on:** Task 16, Task 18, Task 20, Task 25

**Files:**

- Create: `apps/web/e2e/local/run-activity-access.spec.ts`

**Interfaces:**

- Covers: BR-19 (TC-19.1, 19.2), BR-20 (TC-20.1 to 20.3), BR-28 (TC-28.2, 28.3), modelled on `rbac-denials.spec.ts`. TC-19.2 asserts 403 and that no activity items or chip show (spec Q1); TC-28.2 asserts 403 for the list request (spec Q5). A lower role case is included.

- [ ] **Step 1:** Write the spec.
- [ ] **Step 2:** With the stack up, run `pnpm --filter @agentdesk/web exec playwright test e2e/local/run-activity-access.spec.ts -g "TC-19.1"` and the other cases by `-g`. Expected: PASS (or the stack note as in Task 28).
- [ ] **Step 3:** Commit `test(web): local e2e for activity access`.

---

### Task 30: Docs: runbooks and ADRs

**Depends on:** Task 14, Task 18, Task 21, Task 25

**Files:**

- Create: `docs/runbooks/build-an-agent-plugin.md`
- Create: `docs/runbooks/recapture-activity-fixtures.md`
- Modify: `docs/runbooks/README.md`
- Modify: `docs/adr/0105-provider-plugins-and-connections.md`
- Modify: `docs/adr/0107-run-sandbox-and-secrets.md`
- Modify: `docs/adr/0108-run-lifecycle.md`
- Modify: `docs/adr/0110-live-view-terminal-sse-transcript.md`
- Modify: `docs/adr/0111-agents-models-prompts-usage.md`

**Interfaces:**

- Produces: the plugin author standard (runner layout, `runner.json`, contract suite) and the fixture re-capture steps; ADR rules rewritten in place (0105 plugin runner contract; 0107 build and managed config paths; 0108 activity line and closing rule; 0110 access row, `event: activity`, notify writers; 0111 runner folder owns mapping and config). No amendment logs, no spec or plan links.

- [ ] **Step 1:** Verify each claim against the code on the branch, then rewrite the rules and refresh each `Last verified` line; report any ADR versus code conflict to the human.
- [ ] **Step 2:** Index both runbooks in the README; check links with the repo's docs check by file.
- [ ] **Step 3:** Commit `docs: agent plugin standard and run activity ADRs`.
