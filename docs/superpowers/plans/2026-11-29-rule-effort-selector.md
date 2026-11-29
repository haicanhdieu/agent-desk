# Rule effort selector Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A user picks agent, model and effort on the create/edit Rule form, and the runner starts that agent with that effort.

**Architecture:** `effort` follows `model`: nullable column on `rules`, frozen on `runs` at intake, passed to the runner as `AGENT_EFFORT` through `adapter.launchEnv`. The allowed levels are per agent kind in `AGENT_KIND_CAPABILITIES` (`effortLevels`); empty means unsupported and the dropdown is hidden. Null effort means the agent's own default.

**Tech Stack:** TypeScript, Zod, Drizzle, NestJS, Temporal, React/TanStack, bash runner scripts. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-11-29-rule-effort-design.md`

## Global Constraints

- Contracts first; no duplicated types. Layering `apps → core → db → contracts`; `web → contracts` only.
- No provider names in generic code; provider specifics only in adapters and runner agent scripts.
- Never edit an applied migration; the new one is `0051_rule_run_effort.sql`.
- No new routes or permissions; existing rule routes keep their `routeAccess`.
- Strict TS: no `any`, no unexplained casts.
- UI: design tokens only, story for each shared component, loading/empty/error states.
- No new dependencies.
- Before each commit run `devbox run fix` until it prints `fix: clean.`. Commit scope is the package (`feat(contracts): …`).
- Run only the new or changed specs while implementing, never the full suites.

## Review Focus

- Rule with no agent (project default agent) and an effort the default agent's kind does not support: 422, not saved.
- Changing a rule's agent to a kind that lacks the saved effort: the PATCH is rejected, and the form clears the value before sending.
- Agent default changes after a rule was saved with an effort: the run fails at Job creation with a clear non-retryable error, not a silent fallback.
- Existing rule (null effort) and existing run rows: behave exactly as before; the launch line shows `effort default`.
- Effort text with shell metacharacters reaching the runner: rejected by the contract (levels are a closed list), never interpolated.

---

### Task 1: Confirm effort mechanisms and level names

**Files:**
- Read: `images/runner/Dockerfile`, `images/runner/agents/{claude,codex,opencode}/*`
- Create: `docs/superpowers/specs/2026-11-29-rule-effort-levels.md` (short note)

**Interfaces:**
- Produces: for claude and codex, the exact CLI flag/env/config key and the exact level names; for opencode, a confirmed "none".

- [x] **Step 1:** Find the pinned Claude Code and Codex CLI versions in the runner image, then check their docs or `--help` output for how effort (reasoning effort) is set and which levels exist.
- [x] **Step 2:** Write the findings in the note (one table: kind, mechanism, levels, source). If a CLI has no effort setting, set it to unsupported and tell the user before continuing.
- [x] **Step 3: Commit** `docs(agent): record effort mechanisms per agent kind`

### Task 2: Contracts

**Files:**
- Modify: `packages/contracts/src/agent-kinds.ts`, `src/schemas/rules.ts`, `src/schemas/runs.ts`
- Test: `packages/contracts/src/agent-kinds.test.ts`, `src/schemas/rules.test.ts`, `src/schemas/runs.test.ts`

**Interfaces:**
- Produces: `AgentKindCapability.effortLevels: readonly string[]`; `AgentEffort` schema (`z.string()`, trimmed, matching `^[a-z0-9_-]{1,32}$`); `effort: AgentEffort.nullable()` on `RuleDto` and `RunDto`; `effort: AgentEffort.nullable().optional()` in `ruleCommon` and `UpdateRuleRequest`; `isEffortSupported(kind: AgentKind, effort: string): boolean`.

- [x] **Step 1:** Failing tests: each kind has `effortLevels` (claude and codex non-empty with the names from Task 1, opencode `[]`); `isEffortSupported` true/false cases; create/update schemas accept a valid effort and `null`, reject `"a b"` and `"x;rm"`; `RuleDto` and `RunDto` require the `effort` key.
- [x] **Step 2:** Run `pnpm --filter @agent-desk/contracts test -- agent-kinds rules runs`; expect FAIL.
- [x] **Step 3:** Implement the fields and `isEffortSupported` in `agent-kinds.ts` using Task 1 names.
- [x] **Step 4:** Run the same command; expect PASS. Also run `pnpm --filter @agent-desk/contracts typecheck`.
- [x] **Step 5: Commit** `feat(contracts): add effort to rules and runs`

### Task 3: Database

**Files:**
- Create: `packages/db/migrations/0051_rule_run_effort.sql`; update `meta/_journal.json` and `test/applied-migrations.sha256` the way the previous migration did
- Modify: `packages/db/src/schema/app.ts` (`rules` ~:180-212, `runs` ~:258-285)
- Test: the existing migration and schema tests in `packages/db`

**Interfaces:**
- Produces: nullable `effort` text on `rules` and `runs`, with `CHECK (effort IS NULL OR char_length(effort) BETWEEN 1 AND 32)` added `NOT VALID` then `VALIDATE`, as in `0047_agent_configs.sql`.

- [ ] **Step 1:** Failing test: inserting a rule and a run with `effort` null, `"high"`, and `""` (rejected) through `withOrg`.
- [ ] **Step 2:** Run the db test for rules/runs; expect FAIL.
- [ ] **Step 3:** Write the migration and the Drizzle columns.
- [ ] **Step 4:** Run the db tests, including the applied-migrations hash test; expect PASS.
- [ ] **Step 5: Commit** `feat(db): add effort to rules and runs`

### Task 4: API rule validation

**Files:**
- Modify: `apps/api/src/rules/rules.service.ts` (`resolveAgent` ~:117-135, create ~:169-179, update ~:228-233, `toRule`)
- Test: `apps/api/test/rules.int.test.ts`

**Interfaces:**
- Consumes: `isEffortSupported`, `RuleDto.effort`.
- Produces: create/update store `effort`; an unsupported effort returns 422 with pointer `/effort` and a message naming the agent kind and allowed levels. The kind checked is the rule's agent, else the project default agent. On update, the effective agent and effort after the patch are checked together.

- [ ] **Step 1:** Failing integration tests: create with a supported effort (stored and returned); unsupported effort on opencode (422 `/effort`); rule with no agent uses the default agent's kind; update changing only the agent to a kind lacking the saved effort (422); update setting `effort: null`; legacy rule returns `effort: null`. Extend the existing cases for allowed, 403, 404, cross-tenant and project scope so they include `effort`.
- [ ] **Step 2:** Run `pnpm --filter @agent-desk/api test -- rules.int`; expect FAIL.
- [ ] **Step 3:** Implement in `rules.service.ts`; the tenant still comes from the session and queries stay in `withOrg`.
- [ ] **Step 4:** Run again; expect PASS.
- [ ] **Step 5: Commit** `feat(api): validate and store rule effort`

### Task 5: Core intake and adapter env

**Files:**
- Modify: `packages/core/src/intake/process-ticket-event.ts` (~:487-514), `src/router/route-event.ts` (`RuleRow`), `src/adapters/agents/types.ts`, `claude.ts`, `codex.ts`, `opencode.ts`
- Test: `packages/core/test/intake.int.test.ts`, `test/adapters/agents.test.ts`, `test/adapters/codex.test.ts`

**Interfaces:**
- Produces: run insert writes `effort: decision.rule.effort ?? null`; `AgentAdapter.launchEnv({model, baseUrl, credentialType, effort}: …) → Record<string,string>` adds `AGENT_EFFORT` only when `effort` is non-null; opencode ignores it.

- [ ] **Step 1:** Failing tests: intake freezes the rule's effort on the run (and null when the rule has none); `launchEnv` per adapter with and without effort.
- [ ] **Step 2:** Run the three test files; expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run again; expect PASS.
- [ ] **Step 5: Commit** `feat(core): carry rule effort to the run and launch env`

### Task 6: Worker and runner

**Files:**
- Modify: `apps/worker/src/activities/run.activities.impl.ts` (~:335-393, :612-690), `images/runner/entrypoint.sh` (launch line ~:41-66), `images/runner/agents/claude/commands.sh`, `agents/codex/commands.sh`
- Test: `apps/worker/test/run.activities.int.test.ts`, `images/runner/test/entrypoint.test.ts`, `codex-entrypoint.test.ts`

**Interfaces:**
- Consumes: `launchEnv` with `effort`, `isEffortSupported`.
- Produces: Job creation reads `runs.effort`, throws a non-retryable error "effort <e> is not supported by <kind>; allowed: <levels>" when unsupported, passes effort to `launchEnv`; runner applies `AGENT_EFFORT` with the mechanism from Task 1; the launch line becomes `agentdesk: agent <kind> model <m> effort <e|default> endpoint <e>` with effort sanitised like model.

- [ ] **Step 1:** Failing tests: worker passes `AGENT_EFFORT` into the Job env and rejects an unsupported value; runner entrypoint tests per agent that the right flag/config is used when `AGENT_EFFORT` is set and absent when it isn't; launch line shows effort or `default`.
- [ ] **Step 2:** Run the three test files; expect FAIL.
- [ ] **Step 3:** Implement; resume reuses the frozen run effort through the same load.
- [ ] **Step 4:** Run again; expect PASS.
- [ ] **Step 5: Commit** `feat(worker): start agents with the rule's effort`

### Task 7: Web form and run details

**Files:**
- Create: `apps/web/src/components/EffortPicker.tsx` and its story
- Modify: `apps/web/src/components/RuleForm.tsx` (~:84, :226-238), `RuleSentence.tsx` (`RuleDraft`), `features/desk/rules.form.ts` (`RuleValues`, `toCreateRequest`, `changedFields`, `RULE_POINTERS`), `app/routes/o.$org.p.$project.desk.rules.tsx` (~:183-225), `screens/RunSidePanel.tsx`, `components/RunFacts.tsx`, `features/runs/detail.map.ts`, the msw rule/run fixtures
- Test: `components/RuleForm.test.tsx`, `features/desk/rules.form.test.ts`, new `components/EffortPicker.test.tsx`, `features/runs/detail.map.test.ts`

**Interfaces:**
- Consumes: `AGENT_KIND_CAPABILITIES[kind].effortLevels`, `RuleDto.effort`.
- Produces: `EffortPicker({levels: readonly string[], value: string | null, onChange: (v: string | null) => void})` rendering "Default" plus levels; `null` when `levels` is empty (nothing rendered).

- [ ] **Step 1:** Failing tests: picker lists Default plus levels and hides when empty; `pickAgent` clears an effort the new agent kind does not support and keeps a supported one; create request includes `effort`; PATCH includes `effort` only when changed; `/effort` problem pointer maps to the field; edit form shows the saved value; run detail shows effort.
- [ ] **Step 2:** Run `pnpm --filter @agent-desk/web test -- EffortPicker RuleForm rules.form detail.map`; expect FAIL.
- [ ] **Step 3:** Implement with design tokens, reusing the Select used for "With agent"; add the story with default, unsupported and error states.
- [ ] **Step 4:** Run again; expect PASS, then `pnpm --filter @agent-desk/web typecheck`.
- [ ] **Step 5: Commit** `feat(web): choose effort on rules and show it on runs`

### Task 8: E2E

**Files:**
- Create: `e2e/mock/rule-effort.spec.ts`, `e2e/local/run-effort.spec.ts` (follow the neighbouring `rule-model.spec.ts` and `local/run-model.spec.ts`)

- [ ] **Step 1:** Mock spec: create a rule with effort, edit it, switch agent to opencode (field disappears), reopen and see the saved value; a lower role cannot edit the rule.
- [ ] **Step 2:** Local spec (stack up): a run triggered by a rule with effort shows that effort in run details and in the fake pod's launch line.
- [ ] **Step 3:** Run only these two specs using the commands in `docs/runbooks/tests-and-e2e.md` §3a. If the stack cannot start, say so in the PR and list them as written but not run.
- [ ] **Step 4: Commit** `test(e2e): cover rule effort`

### Task 9: Wrap-up

- [ ] **Step 1:** Run `pnpm typecheck` and `pnpm test` for contracts, db, core, api, worker and web; report real results.
- [ ] **Step 2:** Go through `docs/conventions/code-review-checklist.md`; open the PR with the `create-pr` skill, label `review:sensitive` (runner, migrations, RLS-touching queries).

