<!-- dev-plan: kind=plan id=tier1-agent-plugins rev=1 hash=7cec478814bf spec=docs/superpowers/specs/2026-12-30-tier1-agent-plugins-design.md spec-hash=a1856d173198 -->
# Tier 1 Agent Plugins Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Project admins can add Gemini CLI and GitHub Copilot CLI as agents, run them from spawners and watch, answer and resume those runs, and the agent "Coming soon" list is gone.

**Architecture:** Two new packages on the existing plugin SDK (contract 2.21.0, unchanged) hold all provider code: manifest, adapter, `podAccess`, runner scripts, gate cases and guides. Core gets one import and one list entry per agent; the API, the worker and the database do not change behaviour. The new UI is promoted once from the approved next stories, then the web app stops reading the old list.

**Tech Stack:** TypeScript, Zod, `@agentdesk/plugin-sdk`, Bash and Node `.mjs` runner scripts, React, Storybook, Vitest, Playwright, the broker gate (`scripts/smoke-broker.sh`).

**Spec:** `docs/superpowers/specs/2026-12-30-tier1-agent-plugins-design.md`. Read it with this plan. Rules (BR-n), e2e cases (TC-n.m), work items (WI-n), the two Configuration tables and all copy are used from it by id and are not repeated here.

## Pull requests

The spec asks for three, in this order. One build run makes one PR, so build one group of tasks at a time and start the next from a main that has the previous PR.

| PR | Tasks | Labels |
| --- | --- | --- |
| 1. Coming soon list removed | 1 to 4 | none sensitive |
| 2. Gemini CLI | 5 to 16 | `review:sensitive`, high-effort security review, waits for a human (protected files) |
| 3. GitHub Copilot CLI | 17 to 27 | the same |

**Blocker from the spec, not an ordering preference:** Task 1 promotes the approved next stories. No task that implements or wires this UI starts before it is done.

## Global Constraints

- Approved dependencies, exact: `@google/gemini-cli` 0.74.1, `@github/copilot` 1.0.129 (runner image only), workspace packages `plugins/gemini-cli-agent` and `plugins/github-copilot-cli-agent`. Nothing else is added.
- Plugin ids `gemini-cli` and `github-copilot-cli`; `PROVIDER_PLUGINS` ids `gemini-cli-agent` and `github-copilot-cli-agent`; package names `@agentdesk/plugin-gemini-cli-agent` and `@agentdesk/plugin-github-copilot-cli-agent`.
- No new route, permission, role, migration, config key, SDK version, workflow, event kind or credential type. No new entry in `packages/contracts/src/skill-store.ts` or `schemas/env.ts`.
- No real vendor account, token or live run, anywhere. Docs, guides' source notes and PRs say "not checked with a real account".
- Secrets are obvious fakes in tests, and never in logs, errors, events or commits. The one exception is the human's: Google's published Gemini CLI client secret is a commented constant in `plugins/gemini-cli-agent/src/sign-in.ts`. Tests import it and never repeat its text. If GitHub push protection stops the push, a human allows it; never split or encode the value.
- Prompt, model and reply text reach a CLI only as quoted environment expansions.
- Copy is word for word from the spec's Copy list. Both manifests: `effortLevels: []`, `modelOptional: true`, `credentialOptional: false`, `supportsMaxTurns: false`, no `pricing`, `displayName` equal to `capabilities.label`, `skillFolder: '.agents/skills'`.
- Both runners: no `plugins.sh`, and `installsPluginsWithoutRunningCode` stays unset.
- Web: `web` imports `contracts` only; design tokens only. Never read `design/archived-prototype/`.
- No `any`, no unexplained `!` or cast. Never lower a threshold, skip a test or weaken an access test.
- **Tests by case only; paste this into every subagent prompt:** never run a whole suite, package, folder or file. `pnpm --filter <pkg> exec vitest run <file> -t "<case>"`, `pnpm --filter @agentdesk/web exec playwright test <spec> -g "<case>"`, and for `scripts/`: `pnpm exec vitest run --root scripts <file> -t "<case>"`. Package names used here: `@agentdesk/{web,api,worker,core,contracts,runner}` and the two plugins.
- Mock e2e needs `pnpm --filter @agentdesk/web exec vite build --mode mock` first. Local e2e needs the stack up (`devbox run dev`), with the credential broker on, as in `.env.example`.
- Before each commit: `devbox run fix` until `fix: clean.`, then typecheck of the touched packages. Conventional Commits with the package as scope. "Commit" steps below give the message only.

### Permissions and tenant data

No route or permission changes. Existing ones apply:

| Surface | Permission, level | Tenant data |
| --- | --- | --- |
| Agent list, models | `agent:read`, project | the project's agents |
| Agent form, credential, setup Agent step beyond the own agent | `agent:update` and `secret:update`, project | the project's agents and credential |
| Setup Agent step, to open it | `project:create` (org), `agent:read`, `project:read` | the project's own agent, enabled plugins |
| Spawner form / run page / terminal | `rule:*` / `run:read` / `terminal:attach`, project | spawners, runs |
| Plugins pages | `platform-setting:*`, `plugin-setting:*` | plugin switches |

### Shared names

Tasks run in parallel against these. They are fixed.

| Name | Value |
| --- | --- |
| `AGENTDESK_GEMINI_SIGN_IN` | `api_key`, `vertex` or `file`; from Gemini's `launchEnv` |
| `AGENTDESK_COPILOT_BASE_URL` | the provider's address; from Copilot's `launchEnv`, own provider only |
| `AGENTDESK_AGENT_SESSION_ID` | exported by `prepare.sh`; the UUID in `$HOME/.agentdesk/agent-session-id` |
| Resume failure | line `agentdesk: resume failed (no saved session)` on fd 4, exit 79 |
| Gemini credential variables | `api_key` → `GEMINI_API_KEY`, `oauth_token` → `GOOGLE_API_KEY`, `auth_json` → none (`AGENT_CREDENTIAL_FILE`) |
| Copilot credential variables | `oauth_token` → `COPILOT_GITHUB_TOKEN`, `api_key` → `COPILOT_PROVIDER_API_KEY` |
| Managed config targets | `/etc/gemini-cli/settings.json`; `/etc/github-copilot/policy.d/agentdesk.json` |
| Reply prompt and continue prompt | the same two fixed texts as `AGENT_RESUME_CMD` in `plugins/codex-agent/runner/commands.sh` |

## Review Focus

- A person pastes a pretty-printed `oauth_creds.json`, or one with no `expiry_date`: it is accepted, and the unknown expiry plans no renewal instead of crashing. Test in Task 6.
- An own-provider address ends with `/`, or has a path such as `/v1/`: the model list is asked at `<address>/models` with one slash. Test in Task 19.
- A typed model name has spaces, quotes or a leading dash: it reaches the CLI as one `--model=<name>` element. Tests in Tasks 9 and 20.
- `~/.copilot/settings.json` on the run volume is not valid JSON (a pod was killed while writing): the run still starts, with sync off. Test in Task 20.
- The session log ends in a half-written line, or holds a record type the CLI added later: the transcript skips it and keeps the rest. Tests in Tasks 10 and 21.

## Needs approval

None. The four dependencies above are approved.

## Agent calls made in this plan

- Agent call: each PR is its own group of tasks, with a dependency only where files or interfaces need it (the spec fixes the PR order; a false dependency would only slow the build inside a PR).
- Agent call: each guide is written before the manifest that reads it (the manifest reads the files when it is imported, so the package cannot load without them).
- Agent call: `src/models.ts` starts in the spike task with the built-in names (they come from the pinned package, and the new package needs one source file to typecheck).
- Agent call: the two new rows in the web's plugin settings fixture are off at the platform in the `mixed` scenario (the default mock turns every plugin on anyway, so both agents still show, and the `mixed` pickers and org lists of other features stay as they are).
- Agent call: TC-9.3 and TC-9.4 answer the run and transcript requests inside `transcript.spec.ts` (it needs no new numbered run in shared mock files the spec does not list).
- Agent call: a case that needs both agents gets its Gemini half in PR 2 and is completed in PR 3 (each PR may only claim what it ships).
- Agent call: an unreadable `~/.copilot/settings.json` is replaced by one with only the two sync keys (sync must be off on every start, and the file is the CLI's own preferences).
- Agent call: the connection cases save the agent and use Test connection in its row menu, and expect today's words "Ready", "Credential rejected", "Can't reach address" and "Not checkable" (that is where the action is today; it settles the spec's Q1).

## Spec gaps

Files the work needs that the spec's folder tree does not list. All but the fixture notes are existing files. Each has one owner task per PR. They are also reported as open.

| File | Why | Task |
| --- | --- | --- |
| The promoted files that the tree leaves out (`AgentRow.*`, `ConnectPane.*`, `ConnectionRow.*`, `ConnectorPicker.*`, `ProjectPluginList.*`, `ProjectPluginPicker.*`, `AgentPane.module.css`, `RunActivity.module.css`, `components/index.ts`, `mocks/dto/sessionRuns.ts`, `screens/ProjectConnections.tsx`) | The promote script writes them | 1 |
| `apps/web/src/mocks/msw/plugins.test.ts`, `apps/web/src/mocks/msw/contract.test.ts`, `apps/web/src/features/platform/plugins.route.test.tsx` | They state the exact plugin list of the mocks | 2 |
| `apps/web/e2e/mock/platform-plugins.spec.ts` | It counts the rows of the mocked platform list | 3 |
| `scripts/coverage-check.test.ts` | It has its own copy of the package list | 12, 23 |
| `packages/core/test/kube/fake-pod.test.ts` | Its launch-line table is where a new `ENDPOINT_OF` entry is tested | 12, 23 |
| `plugins/<id>-agent/runner/test/fixtures/README.md` | The spec asks for a README beside hand-written fixtures | 5, 17 |

---

## PR 1: the Coming soon list goes

<!-- dev-plan:graph:begin -->
## Task graph

Generated by `dev-plan.mjs graph --write` from each task's **Depends on:** line. Do not edit it by hand.
Tasks in the same wave touch no common file and can be built in parallel; a task starts when everything it depends on is merged.

| Wave | Task | Depends on |
| ---- | ---- | ---------- |
| 1 | Task 1: Promote next stories | none |
| 1 | Task 5: Gemini spike, package skeleton and recorded fixtures | none |
| 2 | Task 2: Setup step and web tests without the old list | Task 1 |
| 2 | Task 6: Google sign-in file and pod access | Task 5 |
| 2 | Task 7: Three Gemini guides and the guides index | Task 5 |
| 2 | Task 9: Gemini launch: commands, prepare, settings and image | Task 5 |
| 2 | Task 10: Gemini hook, transcript and activity scripts | Task 5 |
| 3 | Task 3: Mock e2e of the removal, the own agent and the activity line | Task 2 |
| 3 | Task 4: Delete the list from contracts; API, local e2e and PR 1 docs | Task 2 |
| 3 | Task 8: Gemini manifest, model list and adapter | Task 6, Task 7 |
| 4 | Task 11: Gemini gate cases on the real CLI | Task 8, Task 9, Task 10 |
| 4 | Task 12: Register Gemini CLI | Task 4, Task 8 |
| 4 | Task 13: Gemini web fixture check and mock e2e | Task 3, Task 8, Task 10 |
| 5 | Task 14: Local e2e: Gemini runs | Task 12 |
| 5 | Task 15: Local e2e: Gemini form, guides, permissions and plugin switch | Task 12 |
| 5 | Task 16: Docs of the Gemini PR | Task 11, Task 12 |
| 5 | Task 17: Copilot spike, package skeleton and recorded fixtures | Task 12 |
| 6 | Task 18: Two Copilot guides and the guides index | Task 7, Task 17 |
| 6 | Task 20: Copilot launch: commands, prepare, policy file and image | Task 9, Task 17 |
| 6 | Task 21: Copilot hook, transcript and activity scripts | Task 17 |
| 7 | Task 19: Copilot manifest, pod access and adapter | Task 18 |
| 8 | Task 22: Copilot gate cases on the real CLI | Task 19, Task 20, Task 21 |
| 8 | Task 23: Register GitHub Copilot CLI | Task 19 |
| 8 | Task 24: Copilot web fixture check and mock e2e | Task 13, Task 19, Task 21 |
| 9 | Task 25: Local e2e: Copilot runs | Task 14, Task 23 |
| 9 | Task 26: Local e2e: Copilot form and guides, and the cases with both agents | Task 15, Task 23 |
| 9 | Task 27: Docs of the Copilot PR | Task 16, Task 22, Task 23 |

```mermaid
graph LR
  T1["1: Promote next stories"]
  T2["2: Setup step and web tests without the old list"]
  T3["3: Mock e2e of the removal, the own agent and the activity line"]
  T4["4: Delete the list from contracts; API, local e2e and PR 1 docs"]
  T5["5: Gemini spike, package skeleton and recorded fixtures"]
  T6["6: Google sign-in file and pod access"]
  T7["7: Three Gemini guides and the guides index"]
  T8["8: Gemini manifest, model list and adapter"]
  T9["9: Gemini launch: commands, prepare, settings and image"]
  T10["10: Gemini hook, transcript and activity scripts"]
  T11["11: Gemini gate cases on the real CLI"]
  T12["12: Register Gemini CLI"]
  T13["13: Gemini web fixture check and mock e2e"]
  T14["14: Local e2e: Gemini runs"]
  T15["15: Local e2e: Gemini form, guides, permissions and plugin switch"]
  T16["16: Docs of the Gemini PR"]
  T17["17: Copilot spike, package skeleton and recorded fixtures"]
  T18["18: Two Copilot guides and the guides index"]
  T19["19: Copilot manifest, pod access and adapter"]
  T20["20: Copilot launch: commands, prepare, policy file and image"]
  T21["21: Copilot hook, transcript and activity scripts"]
  T22["22: Copilot gate cases on the real CLI"]
  T23["23: Register GitHub Copilot CLI"]
  T24["24: Copilot web fixture check and mock e2e"]
  T25["25: Local e2e: Copilot runs"]
  T26["26: Local e2e: Copilot form and guides, and the cases with both agents"]
  T27["27: Docs of the Copilot PR"]
  T1 --> T2
  T2 --> T3
  T2 --> T4
  T5 --> T6
  T5 --> T7
  T6 --> T8
  T7 --> T8
  T5 --> T9
  T5 --> T10
  T8 --> T11
  T9 --> T11
  T10 --> T11
  T4 --> T12
  T8 --> T12
  T3 --> T13
  T8 --> T13
  T10 --> T13
  T12 --> T14
  T12 --> T15
  T11 --> T16
  T12 --> T16
  T12 --> T17
  T7 --> T18
  T17 --> T18
  T18 --> T19
  T9 --> T20
  T17 --> T20
  T17 --> T21
  T19 --> T22
  T20 --> T22
  T21 --> T22
  T19 --> T23
  T13 --> T24
  T19 --> T24
  T21 --> T24
  T14 --> T25
  T23 --> T25
  T15 --> T26
  T23 --> T26
  T16 --> T27
  T22 --> T27
  T23 --> T27
```
<!-- dev-plan:graph:end -->

### Task 1: Promote next stories

**Depends on:** none

**Files:**

- Modify: `apps/web/src/components/AgentPane.module.css`
- Modify: `apps/web/src/components/AgentPane.stories.tsx`
- Modify: `apps/web/src/components/AgentPane.tsx`
- Modify: `apps/web/src/components/AgentRow.module.css`
- Modify: `apps/web/src/components/AgentRow.tsx`
- Modify: `apps/web/src/components/ConnectPane.module.css`
- Modify: `apps/web/src/components/ConnectPane.tsx`
- Modify: `apps/web/src/components/ConnectionRow.module.css`
- Modify: `apps/web/src/components/ConnectionRow.tsx`
- Modify: `apps/web/src/components/ConnectorPicker.module.css`
- Modify: `apps/web/src/components/ConnectorPicker.tsx`
- Modify: `apps/web/src/components/ProjectPluginList.module.css`
- Modify: `apps/web/src/components/ProjectPluginList.tsx`
- Modify: `apps/web/src/components/ProjectPluginPicker.module.css`
- Modify: `apps/web/src/components/ProjectPluginPicker.stories.tsx`
- Modify: `apps/web/src/components/ProjectPluginPicker.tsx`
- Modify: `apps/web/src/components/ProviderMark.module.css`
- Modify: `apps/web/src/components/ProviderMark.stories.tsx`
- Modify: `apps/web/src/components/ProviderMark.tsx`
- Modify: `apps/web/src/components/ProviderPicker.module.css`
- Modify: `apps/web/src/components/ProviderPicker.stories.tsx`
- Modify: `apps/web/src/components/ProviderPicker.tsx`
- Modify: `apps/web/src/components/RunActivity.module.css`
- Modify: `apps/web/src/components/RunActivity.stories.tsx`
- Modify: `apps/web/src/components/RunActivity.tsx`
- Modify: `apps/web/src/components/Transcript.stories.tsx`
- Modify: `apps/web/src/components/index.ts`
- Modify: `apps/web/src/ds/providerLogos.ts`
- Modify: `apps/web/src/mocks/agent.ts`
- Modify: `apps/web/src/mocks/dto/cliTranscripts.ts`
- Modify: `apps/web/src/mocks/dto/plugins.ts`
- Modify: `apps/web/src/mocks/dto/sessionRuns.ts`
- Modify: `apps/web/src/mocks/guides.ts`
- Modify: `apps/web/src/mocks/index.ts`
- Modify: `apps/web/src/mocks/transcript.ts`
- Modify: `apps/web/src/mocks/types.ts`
- Modify: `apps/web/src/screens/ProjectConnections.tsx`
- Modify: `apps/web/src/screens/Setup2.tsx`
- Modify: `apps/web/src/screens/connections.stories.tsx`
- Modify: `apps/web/src/screens/setup.stories.tsx`
- Modify: `apps/web/src/screens/storyIds.ts`
- Delete: `apps/web/design/next-stories/tier1-agent-plugins/`

**Interfaces:**
- Produces: `ProviderPickerOption` without `available`; `ProviderMark` without `tint`; the `RunActivity` line "Activity is not reported by this agent"; `agentPluginDtos` with `gemini-cli` and `github-copilot-cli`; `cliTranscriptFixtures.gemini` and `.copilot`; the stories the spec lists. No later task writes these stories again; Tasks 13 and 24 only correct sample values.

Delivers the first part of WI-13. The script lists come from `next-stories.mjs files`; do not add files.

- [x] **Step 1: Promote.** In the worktree run `node .agent/skills/dev-plan/scripts/next-stories.mjs promote tier1-agent-plugins`. Never copy or retype a next file. On `CONFLICT=` lines, resolve the markers in those files only, then run the same command with `--finish`. Expected: the folder `apps/web/design/next-stories/tier1-agent-plugins/` is gone.
- [x] **Step 2: Check the promoted stories.** Run the story cases of the touched stories in Storybook (`pnpm --filter @agentdesk/web storybook`): AgentPane, ProviderPicker, ProviderMark, ProjectPluginPicker, RunActivity `Unsupported`, Transcript `GeminiCli` and `GitHubCopilotCli`, Setup `Setup2AgentGemini` and `Setup2AgentOwnOnly`, Connections. Then `pnpm --filter @agentdesk/web exec vitest run src/components/RunActivity.test.tsx -t "no per-kind notes"`. Expected: PASS. Typecheck is **not** clean yet: the setup route still passes the old list and `available` until Task 2, and tests that import the list fail until then. The spec says so; do not patch around it here.
- [x] **Step 3: Commit** `feat(web): promote the tier 1 agent stories`.
- [x] **Step 4: Set the skill folder.** In `apps/web/src/mocks/dto/plugins.ts` set `skillFolder: '.agents/skills'` on both new agents (drawn as `.gemini/skills` and `.github/skills`). Nothing else changes.
- [x] **Step 5: Commit** `fix(web): use the shared skills folder in the new agent fixtures`.

### Task 2: Setup step and web tests without the old list

**Depends on:** Task 1

**Files:**

- Modify: `apps/web/src/app/routes/o.$org.projects.new.$step.tsx`
- Modify: `apps/web/src/mocks/pluginFixtures.ts`
- Modify: `apps/web/src/mocks/msw/agentsApi.ts`
- Modify: `apps/web/src/mocks/msw/handlers.ts`
- Test: `apps/web/src/features/setup/setup.route.test.tsx`
- Test: `apps/web/src/features/desk/agents.map.test.ts`
- Test: `apps/web/src/features/platform/plugins.route.test.tsx`
- Test: `apps/web/src/components/ProviderPicker.test.tsx`
- Test: `apps/web/src/components/ProviderMark.test.tsx`
- Test: `apps/web/src/components/AgentPane.test.tsx`
- Test: `apps/web/src/components/RunActivity.test.tsx`
- Test: `apps/web/src/screens/setup.test.tsx`
- Test: `apps/web/src/ds/providerLogos.test.ts`
- Test: `apps/web/src/mocks/mocks.test.ts`
- Test: `apps/web/src/mocks/msw/agentsHandlers.test.ts`
- Test: `apps/web/src/mocks/msw/plugins.test.ts`
- Test: `apps/web/src/mocks/msw/contract.test.ts`

**Interfaces:**
- Consumes: Task 1's component props and fixtures.
- Produces: `agentProviders(current: string, anyKind: boolean, plugins: readonly AgentPluginDto[]): ProviderPickerOption[]`, which returns only kinds that can be picked. Nothing in `apps/web/src` imports `AGENT_KINDS_COMING_SOON` any more. `platformPluginRows` has rows `gemini-cli` ("Gemini CLI") and `github-copilot-cli` ("GitHub Copilot CLI").

WI-13; BR-10, BR-20, BR-21, BR-32 at component level.

- [x] **Step 1: Write the two BR-32 cases first**, in the group "wizard Agent step: pick and set up any runnable agent" of `setup.route.test.tsx`. The session access answer holds `project:create` (org), `agent:read` and `project:read`, plus one of the two permissions:

```ts
it.each([
  ['without agent:update', 'secret:update'],
  ['without secret:update', 'agent:update'],
])('BR-32: a person %s sees only the project agent', async (_name, extra) => {
  // seedPlaceholder(), the access answer with `extra`, renderRoute(...)
  await waitFor(() => expect(cachedPlugins()?.agents.length).toBeGreaterThan(1)); // the full list has arrived
  expect(screen.getAllByRole('radio', { name: AGENT_CARD })).toHaveLength(1); // Claude Code
  for (const label of ['OpenAI Codex', 'OpenCode', 'Gemini CLI', 'GitHub Copilot CLI'])
    expect(screen.queryByText(label)).toBeNull();
});
```

  `cachedPlugins` reads the project plugins query from the test's `QueryClient`. Use the file's own way to find a card; the one card may be read-only, not a radio. Before the list arrives the step shows only the own agent to everyone, so the wait is what makes the test mean something.
- [x] **Step 2: Run them** with `-t "BR-32"` on the route as it is. Expected: FAIL because Codex and OpenCode are in the step. If they pass, the wait is wrong.
- [x] **Step 3: Implement `agentProviders`.** Keep a kind when it is the current one, or when `anyKind` is true and its plugin is in `plugins`. Drop `available`, the appended chips and the import of the old list. `mayChangeAgents` stays as it is. This is display only; the API still refuses the save.
- [x] **Step 4: Run** `-t "BR-32"` and `-t "every runnable kind is a card to an owner"`. Expected: PASS.
- [x] **Step 5: Fixture rows.** Add both rows to `platformPluginRows` with `enabled: false, explicit: false` (see Agent calls) and none to `orgPluginRows`. Drop `available` from `effectiveAgentChoices`. Then change the exact lists that follow: `plugins.test.ts` "offers every agent plugin in the picker by default" becomes `['claude', 'codex', 'opencode', 'gemini-cli', 'github-copilot-cli']`; the platform lists in `contract.test.ts` and `plugins.route.test.tsx` gain both ids in fixture order. The org lists and the `mixed` pickers do not change.
- [x] **Step 6: RunActivity cases (BR-10).** Add or complete, in `RunActivity.test.tsx`: all three `unsupported` and no current task shows "Activity is not reported by this agent" and not "No activity reported yet"; the same with a current task does not show it; one kind `reported` with no items shows "No activity reported yet"; `legacy` shows "No activity reported yet". The existing "no per-kind notes" case stays (BR-21).
- [x] **Step 7: Tests that used the list.** None is weakened:
  - `ProviderPicker.test.tsx`: cards only; the BR-19 empty case also asserts no "Coming soon" text and nothing under the message.
  - `ProviderMark.test.tsx`: the muted tint cases go; logos of the five installed agents stay covered.
  - `AgentPane.test.tsx`: drop the list import. Add that Gemini CLI offers exactly "API key", "Vertex AI", "Sign-in file" with the first checked and only the selected one's field, and that GitHub Copilot CLI offers exactly "GitHub token" and "API endpoint and key" with the address field only for the second, and needs a model there (BR-3, BR-23, BR-25).
  - `setup.test.tsx`: "preselects nothing" now expects five cards and no chip; the "Coming soon providers cannot be picked" case goes; the same choices as in AgentPane show for both new cards.
  - `providerLogos.test.ts`: the list import and the `aider` exception go. The rule "only logos a plugin sends" stays. Expected logo keys of agents: `claude`, `codex`, `opencode`, `gemini-cli`, `github-copilot-cli`.
  - `mocks.test.ts` and `agents.map.test.ts`: five kinds, no `available`.
  - `agentsHandlers.test.ts`: in the 422 case `gemini-cli` leaves the literal ids, because the mocks have it now, and `cursor` takes its place: `['cursor', 'google-antigravity', 'antigravity', 'nope']`. `github-copilot-cli` is not added.
  - `agentsApi.ts` and `handlers.ts`: comments only.
- [x] **Step 8: Run** every case changed above by name, then `pnpm --filter @agentdesk/web typecheck`. Expected: PASS, and `git grep -n "COMING_SOON\|ComingSoon" apps/web/src` prints nothing.
- [x] **Step 9: Commit** `feat(web): show only agents that can be picked in project setup`.

### Task 3: Mock e2e of the removal, the own agent and the activity line

**Depends on:** Task 2

**Files:**

- Test: `apps/web/e2e/mock/setup-agent.spec.ts`
- Test: `apps/web/e2e/mock/phone-pages.spec.ts`
- Test: `apps/web/e2e/mock/run-activity.spec.ts`
- Test: `apps/web/e2e/mock/platform-plugins.spec.ts`

**Interfaces:**
- Consumes: the five-agent mock of Task 2.
- Produces: `signInWith(page, extra)` as a local helper in `setup-agent.spec.ts`, the same shape as in `desk-access.spec.ts` (copied, because that one is private and its file is not in this change).

Covers BR-2 (TC-2.3, TC-2.4), BR-10 (TC-10.1 to TC-10.4), BR-20 (TC-20.1, TC-20.2), BR-21 (TC-21.1, TC-21.2), BR-32 (TC-32.1 to TC-32.3).

- [x] **Step 1: Agent step.** In `setup-agent.spec.ts` delete the `COMING_SOON` list. TC-53.1 becomes five provider cards and no chip. Write TC-2.3, TC-2.4 (plugin answer without `github-copilot-cli`), TC-20.1 and TC-20.2. Scope every "Coming soon" check to the Agent step, because the notification bell uses the same words.
- [x] **Step 2: BR-32.** Write TC-32.1 to TC-32.3 with `signInWith` and `project:create`, `agent:read`, `project:read` plus the case's own permissions. Each waits for the answer of `/api/projects/:projectId/available-plugins` before it checks absence:

```ts
const listed = page.waitForResponse((r) => /\/available-plugins$/.test(new URL(r.url()).pathname));
// open the Agent step
await listed;
for (const name of ['OpenAI Codex', 'OpenCode', 'Gemini CLI', 'GitHub Copilot CLI'])
  await expect(agentStep(page).getByText(name, { exact: true })).toHaveCount(0);
```

  If the browser mock answers without a network response, wait on a mark that `answerJson` leaves instead; never on time. See TC-32.1 fail once with Task 2's route change stashed.
- [x] **Step 3: Activity.** TC-10.1 to TC-10.4 and TC-21.1, TC-21.2 in `run-activity.spec.ts` with its `open(page, activity(...))` helper. The existing TC-11.2, TC-22.1, TC-22.2 and TC-31.x stay.
- [x] **Step 4: Pages that change with the data.** `phone-pages.spec.ts` TC-65.3 keeps the stacked cards and page fit and loses its chip part. `platform-plugins.spec.ts`: two more agent rows, both Disabled, so the counts in the list case and TC-3.6 go up by two, and the kinds table gains "Gemini CLI" and "GitHub Copilot CLI".
- [x] **Step 5: Build the mock and run** each case above by its title. Expected: PASS.
- [x] **Step 6: Commit** `test(web): cover the setup agent step without coming soon`.

### Task 4: Delete the list from contracts; API, local e2e and PR 1 docs

**Depends on:** Task 2

**Files:**

- Delete: `packages/contracts/src/agent-coming-soon.ts`
- Modify: `packages/contracts/src/index.ts`
- Test: `packages/contracts/src/skill-folders.test.ts`
- Modify: `apps/api/src/agents/agents.service.ts`
- Modify: `apps/api/src/agents/provider-pipe.ts`
- Test: `apps/api/test/agents-multi.int.test.ts`
- Test: `apps/web/e2e/local/agents-multi.spec.ts`
- Test: `apps/web/e2e/local/setup-agent-wizard.spec.ts`
- Modify: `docs/adr/0111-agents-models-prompts-usage.md`
- Modify: `docs/adr/0114-plugin-availability.md`
- Modify: `docs/product-brief.md`
- Modify: `docs/architecture-brief.md`

**Interfaces:**
- Consumes: Task 2, after which the web no longer imports the list.
- Produces: the literal refused ids in `agents-multi.int.test.ts` and `agents-multi.spec.ts`, from which Tasks 12, 15, 23 and 26 take out one id each.

- [x] **Step 1: Make the refusal tests literal first.** In `agents-multi.int.test.ts` replace the import with the ten old ids plus `antigravity` and `nope` (12), drop the "at least 10" check, and rename the case to "refuses each provider that is not installed with 422 on /provider, and opencode is 201 (BR-51)". In the local `agents-multi.spec.ts` rename the const to `NOT_INSTALLED`, say "not installed" in TC-51.1 and TC-51.4, and send `amp` in TC-51.4. In `setup-agent-wizard.spec.ts` TC-53.4 and TC-53.5 expect three cards and no chip.
- [x] **Step 2: Skill folders.** Add both ids to `skill-folders.test.ts`: search order `['.agent/skills', '.agents/skills']`, link folder `.agents/skills`. They pass with no source change; that is the point (no new list entry).
- [x] **Step 3: Delete** the list file and its export. Change the comments that name it in `agents.service.ts` and `provider-pipe.ts`; no behaviour changes.
- [x] **Step 4: Run** `pnpm --filter @agentdesk/api exec vitest run test/agents-multi.int.test.ts -t "not installed"`, `pnpm --filter @agentdesk/contracts exec vitest run src/skill-folders.test.ts -t "<case>"`, the local cases TC-51.1, TC-51.4, TC-53.4, TC-53.5 with the stack up, and typecheck of contracts, api and web. Expected: PASS; `git grep -n AGENT_KINDS_COMING_SOON` prints nothing. The bell in `TopBar.tsx` still says "Notifications (coming soon)".
- [x] **Step 5: Docs of PR 1.** ADR-0111: the "coming soon" rule becomes "an id no installed plugin carries is refused 422 on `/provider`", without the deleted path. ADR-0114: "or is on the coming-soon list" goes. Update both `Last verified` lines. `product-brief.md`: the Planned line no longer says agents are shown as "coming soon"; both new agents stay planned. `architecture-brief.md`: `CONTRACT_VERSION` 2.20.0 becomes 2.21.0. The README does not change in this PR.
- [x] **Step 6: Commit** `refactor(contracts): remove the coming soon agent list`.

---

## PR 2: Gemini CLI

Between Task 5 and Task 11 the case "every plugin folder and every built-in package has a gate spec" of `scripts/broker-gate-coverage.test.ts` is red, because the folder has no `src/index.ts` and no gate spec yet. Task 11 makes it green. Do not work around it.

### Task 5: Gemini spike, package skeleton and recorded fixtures

**Depends on:** none

**Files:**

- Create: `plugins/gemini-cli-agent/package.json`
- Create: `plugins/gemini-cli-agent/tsconfig.json`
- Create: `plugins/gemini-cli-agent/vitest.config.ts`
- Create: `plugins/gemini-cli-agent/src/models.ts`
- Create: `plugins/gemini-cli-agent/test/fixtures/spike.json`
- Create: `plugins/gemini-cli-agent/runner/test/fixtures/gemini-hooks/events.jsonl`
- Create: `plugins/gemini-cli-agent/runner/test/fixtures/gemini-transcript/session.jsonl`
- Create: `plugins/gemini-cli-agent/runner/test/fixtures/README.md`
- Modify: `pnpm-lock.yaml`
- Modify: `apps/api/Dockerfile`
- Modify: `apps/web/Dockerfile`
- Modify: `apps/worker/Dockerfile`

**Interfaces:**
- Produces: package `@agentdesk/plugin-gemini-cli-agent` (exports `.` and `./gate`, scripts and dependencies as in `plugins/codex-agent/package.json`); `BUILTIN_MODELS: readonly { id: string; label: string }[]` in `src/models.ts`; `spike.json`; hook payloads and session logs that Tasks 9, 10, 11 and 13 read.

WI-11. Everything run here uses fake hosts on a docker network with no route out, and placeholder credentials. Scratch files stay out of the repo.

- [x] **Step 1: Skeleton.** Copy the Codex shape for the three config files. Add the `COPY plugins/gemini-cli-agent/package.json plugins/gemini-cli-agent/` line to the three app Dockerfiles. Run `pnpm install` so only this workspace package enters the lockfile. Run `pnpm exec vitest run --root scripts app-images.test.ts -t "builds from the repo root"`. Expected: PASS.
- [x] **Step 2: Pin.** `npm pack @google/gemini-cli@0.74.1` into a new empty scratch folder; record version, npm integrity, shasum and the tarball's sha256 in `spike.json` `pin`.
- [x] **Step 3: Run the pinned CLI** in the runner image (a scratch layer on top of it) under tmux, with the spec's start command and settings, a recording hook on every event, and a fake Google host that answers as the vendor documents. Record a good turn with a tool call, a refused API key both ways (400 key invalid, and 401), a refused Vertex AI key, a refused sign-in file, an unknown model and a quota error.
- [x] **Step 4: Resume checks.** Each must show earlier-turn text in the model request after the resume: a prompt sent together with `--resume`; a second resume; a process killed in mid-turn; a branch switch; a newer session in the same folder. A session that ended before its first turn was saved must fail visibly or start the work again, never look resumed with an empty history.
- [x] **Step 5: Stop rules. Stop, change nothing more, and report to the human if:** a refused API key fires no hook or opens the sign-in screen (BR-14); a resume cannot be made to work; the CLI swaps the credential for another token inside the sandbox (that sign-in choice stops, ADR-0107).
- [x] **Step 6: Record.** `spike.json` has the keys of the Codex one plus `hosts`, `headerForm`, `refusals`, `resume`, `activityKinds`, `tokenCounts` and `toolNames`; every fact is marked `documented` or `observed on the fake host`. Scrub the captured hooks and session log and store them. Name any hand-written fixture in the README. `BUILTIN_MODELS` is the pinned CLI's own valid-model list without previews.
- [x] **Step 7: Check** that no fixture holds a home path, a real name or anything that looks like a real key (`git grep -nE "AIza|ya29\.|1//" plugins/gemini-cli-agent` prints only obvious fakes), then typecheck the package.
- [x] **Step 8: Commit** `feat(gemini-cli): record the pinned CLI against fake hosts`.

### Task 6: Google sign-in file and pod access

**Depends on:** Task 5

**Files:**

- Create: `plugins/gemini-cli-agent/src/sign-in.ts`
- Create: `plugins/gemini-cli-agent/src/pod-access.ts`
- Test: `plugins/gemini-cli-agent/test/pod-access.test.ts`

**Interfaces:**
- Produces, in `sign-in.ts`: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `signInPodAccess(value: string): PodAccess | null`, `signInExpiresAt(value: string): string | null`, `refreshSignIn(value: string, o: { fetch: typeof fetch; now: () => Date }): Promise<{ value: string; expiresAt: string | null }>`. In `pod-access.ts`: `geminiPodAccess(credential: { type: AgentCredentialType; value: string }): PodAccess | null`.

Shape: `plugins/codex-agent/src/{sign-in,pod-access}.ts`. BR-26, BR-30.

- [x] **Step 1: Write the pod access cases.** Routes, header form and variables are exactly the three Gemini rows of the spec's broker table, all methods, `attach` `{ kind: 'header', name: 'x-goog-api-key' }` with no prefix for both keys and Bearer for the file:

```ts
it('swaps the Vertex AI key only on the three aiplatform hosts', () => {
  const a = geminiPodAccess({ type: 'oauth_token', value: 'fake-vertex-key' });
  expect(a?.routes.flatMap((r) => r.hosts)).toEqual([
    'aiplatform.googleapis.com', 'aiplatform.us.rep.googleapis.com', 'aiplatform.eu.rep.googleapis.com']);
  expect(a?.env).toEqual([{ name: 'GOOGLE_API_KEY', credentialId: 'agent' }]);
});
it('the pod file holds a placeholder, a dummy refresh token, a far expiry and no id token', () => {
  const file = JSON.parse(templateOf(signInPodAccess(FILE)));
  expect(file.access_token).toBe('{{placeholder:access}}');
  expect(file.expiry_date).toBeGreaterThan(Date.UTC(2090, 0, 1));
  expect(file).not.toHaveProperty('id_token');
  expect(JSON.stringify(signInPodAccess(FILE)?.env)).not.toContain('fake-refresh');
  expect(JSON.stringify(signInPodAccess(FILE))).not.toContain(GOOGLE_CLIENT_SECRET);
});
it.each(['not a sign-in file', '{}', NO_REFRESH_TOKEN, '[]'])('declares nothing for an unusable file', (v) =>
  expect(signInPodAccess(v)).toBeNull());
```

  Also: `GEMINI_API_KEY` has no `placeholderPrefix`; the file's `POST oauth2.googleapis.com/token` is an answer route whose body holds the placeholder; `tokeninfo` and `userinfo` are exact paths; a pretty-printed file is accepted (Review Focus).
- [x] **Step 2: Write the sign-in cases** with `recordedTransport` and an injected `now`: the expiry comes from `expiry_date` (milliseconds) and is `null` when that is missing or not a number; the renewal posts form fields `client_id`, `client_secret`, `grant_type=refresh_token`, `refresh_token` to `https://oauth2.googleapis.com/token`; the stored refresh token is kept when Google sends none back and the new `expiry_date` is `now + expires_in`; `invalid_grant` throws `PluginError('reauth')`; a 5xx, a network failure and a bad body throw `PluginError('unavailable')`; no thrown error, as text or JSON, holds a token or the app secret.
- [x] **Step 3: Run** both groups by name in `test/pod-access.test.ts`. Expected: FAIL, modules missing.
- [x] **Step 4: Implement** both files. The two constants carry the comment the spec asks for: where Google publishes the secret, and that it opens nothing without a person's own sign-in.
- [x] **Step 5: Run** the same cases. Expected: PASS.
- [x] **Step 6: Commit** `feat(gemini-cli): serve a Google sign-in through the broker`. If the push is stopped for the constant, tell the human; do not change the value's form.

### Task 7: Three Gemini guides and the guides index

**Depends on:** Task 5

**Files:**

- Create: `plugins/gemini-cli-agent/docs/user-guides/connect-gemini-cli-api-key.md`
- Create: `plugins/gemini-cli-agent/docs/user-guides/connect-gemini-cli-vertex-ai.md`
- Create: `plugins/gemini-cli-agent/docs/user-guides/connect-gemini-cli-sign-in-file.md`
- Modify: `docs/user-guides/README.md`

**Interfaces:**
- Produces: the three guide files Task 8's manifest reads, and the headings and sentences Task 15 asserts.

WI-8. Sections as in `plugins/codex-agent/docs/user-guides/connect-codex-api-key.md`. Task 8's contract test checks the content (this task has no code of its own to test).

- [x] **Step 1: Write the guides.** Each has: before you start, who can do it, create the value (exact steps and where), the field table with `- **<value label>**`, billing, "never shown again", errors, and official links with the date checked. Each names "Add your agent" and "Credential type", as the Codex guides do.
- [x] **Step 2: Sentences the rules fix.**
  - All three (BR-22): a used-up quota, an overloaded service or a wrong model name can leave a run showing as working; check the run's terminal. The sign-in file guide says the same of a sign-in withdrawn during a run.
  - Errors in all three: a project variable with the same name as the credential variable (`GEMINI_API_KEY`, `GOOGLE_API_KEY`) makes the run fail at start (BR-31); the repository's own commands see the run's values too.
  - Sign-in file: only Gemini Code Assist Standard or Enterprise licences work; free, AI Pro and AI Ultra accounts do not (BR-27). Set `GOOGLE_CLOUD_PROJECT` as a project variable to the licence's Google Cloud project ID (BR-29). How to make and show `~/.gemini/oauth_creds.json`, and that it must hold a refresh token.
  - Vertex AI: the key needs neither a project ID nor a region.
  - A source note: checked against the vendor's documents and fake hosts, not with a real account.
- [x] **Step 3: Index.** Three rows in `docs/user-guides/README.md` in the existing table shape. Check each relative link opens the file.
- [x] **Step 4: Commit** `docs(gemini-cli): add the three setup guides`.

### Task 8: Gemini manifest, model list and adapter

**Depends on:** Task 6, Task 7

**Files:**

- Create: `plugins/gemini-cli-agent/src/manifest.ts`
- Create: `plugins/gemini-cli-agent/src/adapter.ts`
- Create: `plugins/gemini-cli-agent/src/index.ts`
- Modify: `plugins/gemini-cli-agent/src/models.ts`
- Test: `plugins/gemini-cli-agent/test/contract.test.ts`
- Test: `plugins/gemini-cli-agent/test/adapter.test.ts`
- Create: `plugins/gemini-cli-agent/test/fixtures/models-ok.json`
- Create: `plugins/gemini-cli-agent/test/fixtures/models-401.json`
- Create: `plugins/gemini-cli-agent/test/fixtures/models-bad.json`

**Interfaces:**
- Consumes: Task 6's functions, Task 7's files, `BUILTIN_MODELS`.
- Produces: `geminiCliAgent: AgentPackage` and `AgentModelsError` from `src/index.ts`; `createGeminiCliRuntime(deps: PluginDeps): AgentRuntime`; `fetchGeminiModels(fetchImpl: typeof fetch, key: string): Promise<{ id: string; label: string }[]>`; `statusOf(e: unknown)`.

- [x] **Step 1: Write the contract test.** `runAgentContractSuite(geminiCliAgent, …)` with the `api_key` choice and a recorded model list. Then:

```ts
expect(types.map((t) => [t.type, t.label, t.valueLabel ?? t.label])).toEqual([
  ['api_key', 'API key', 'API key'],
  ['oauth_token', 'Vertex AI', 'Google Cloud API key'],
  ['auth_json', 'Sign-in file', 'oauth_creds.json contents'],
]);
expect(manifest.capabilities).toMatchObject({ effortLevels: [], modelOptional: true, credentialOptional: false, baseUrl: null });
expect(manifest.displayName).toBe(manifest.capabilities.label);
expect(file).toMatchObject({ signInFile: true, checkedOnSave: 'A run cannot use this file. Paste the whole oauth_creds.json file from a Google sign-in; it must include a refresh token.' });
expect(manifest.reservedEnvPrefixes).toEqual(['GEMINI_', 'GOOGLE_GEMINI_', 'GOOGLE_GENAI_']);
expect(manifest).not.toHaveProperty('pricing');
```

  The help texts equal the spec's Copy. `brokerVerified` is not set yet; Task 11 adds it after its gate case passes. `guideProblems(g)` is `[]` for each guide, the three differ, and each holds the sentences of Task 7 step 2 (BR-19, BR-22, BR-27, BR-29).
- [x] **Step 2: Write the adapter test.** `credentialEnv` and `launchEnv` per the Shared names table (`AGENT=gemini-cli`, `AGENT_MODEL` only when not empty, `AGENTDESK_GEMINI_SIGN_IN` per type, no credential value, no `AGENT_EFFORT`). The API key list calls `GET https://generativelanguage.googleapis.com/v1beta/models` with the key in `x-goog-api-key` and not in the URL, keeps only entries whose `supportedGenerationMethods` has `generateContent`, strips `models/`, and follows `nextPageToken`. A name that is not a valid model id (over 200 characters, control characters) is dropped. `checkConnection`: 200 `ok`; 400 key invalid, 401 and 403 `rejected`; 500 and network down `unreachable`; bad body `invalid`. Vertex AI and sign-in file: `unsupported`, built-in names, and **no** outbound call. No error text holds the key.
- [x] **Step 3: Run** both files' cases by name. Expected: FAIL.
- [x] **Step 4: Implement.** Manifest `id: 'gemini-cli'`, `displayName` and `label` "Gemini CLI", `logo: 'gemini-cli'`, choices in the order above, `modelHelp` from Copy, `transcript` marks from what `spike.json` recorded.
- [x] **Step 5: Run** the same cases and typecheck. Expected: PASS.
- [x] **Step 6: Commit** `feat(gemini-cli): add the manifest and adapter`.

### Task 9: Gemini launch: commands, prepare, settings and image

**Depends on:** Task 5

**Files:**

- Create: `plugins/gemini-cli-agent/runner/runner.json`
- Create: `plugins/gemini-cli-agent/runner/commands.sh`
- Create: `plugins/gemini-cli-agent/runner/prepare.sh`
- Create: `plugins/gemini-cli-agent/runner/managed-config.json`
- Modify: `images/runner/Dockerfile`
- Test: `images/runner/test/dockerfile.test.ts`
- Test: `images/runner/test/gemini-cli-entrypoint.test.ts`
- Create: `images/runner/test/stubs/gemini`

**Interfaces:**
- Consumes: `spike.json` `pin` and `resume`.
- Produces: `runner.json` naming `hook.mjs`, `transcript.mjs`, `activity.mjs`, `commands.sh`, `prepare.sh`; the hook command line `node /usr/local/lib/agentdesk/agents/gemini-cli/hook.mjs` (Task 10 writes it); the shipped hook names in `managed-config.json` that Task 11's gate repository lists. `prepare.sh`'s session id rules, which Task 20 repeats for Copilot.

WI-1 (launch), WI-4. BR-7, BR-8, BR-11, BR-13.

- [x] **Step 1: Write the entrypoint cases**, shape of `codex-entrypoint.test.ts`, with a stub that logs its arguments and the environment names it is told to:
  - Start, per choice: exactly `gemini --approval-mode yolo --skip-trust [--model=<m>] --session-id <uuid> -i <prompt>`. A prompt with `"; $(id) \`x\`` is one argument. A model with spaces, quotes or a leading dash is one `--model=` element; an empty one adds none. No effort flag, with `AGENT_EFFORT` set too.
  - Three resume forms: `--resume <the saved uuid>` in place of `--session-id`, and never `$PROMPT`. Reply set: `-i` with the fixed frame that names the file, not its text. `RUN_CONTINUE`: `-i` with the fixed continue prompt. Neither: no `-i`. Model and sign-in choice are kept in all three.
  - Session id file: a start writes a new UUID over an older one and the CLI gets the same value; a resume passes it and leaves the file as it was. `it.each(['missing', '', 'not-a-uuid', '$(id)'])`: stdout has `agentdesk: resume failed (no saved session)`, exit 79, the CLI never starts.
  - Every line of the spec's Gemini Configuration table, per choice, also when the project set each name itself: the CLI's process has the table's value; `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION` stay the project's own.
  - Settings copy: `GEMINI_CLI_SYSTEM_SETTINGS_PATH` points into `$RUN_DIR`; `selectedType` and `enforcedType` match the choice; every hook has a name; two starts give different names (read from the generated file, never asserted as values); the commands equal the shipped ones; the `/etc` source is unchanged.
  - Sign-in file: `~/.gemini/oauth_creds.json`, mode 0600, from `AGENT_CREDENTIAL_FILE`, never echoed. The launch line says `endpoint default`.
- [x] **Step 2: Write the image cases** in `dockerfile.test.ts`: the id list becomes `['claude', 'codex', 'gemini-cli', 'opencode']`; the targets gain `'gemini-cli': ['/etc/gemini-cli/settings.json']`; the managed-config loop sets the mode (`fs.chmodSync(c.target, 0o644)`), and no `/etc` config is named in the later `chmod 0644`. Replace the assertion that wants `/etc/claude-code/managed-settings.json` in the Dockerfile text with the loop check. The shipped settings have the exact values of the spec's list, `general.sessionRetention.enabled: false` among them.
- [x] **Step 3: Run** both files' new cases with `pnpm --filter @agentdesk/runner exec vitest run <file> -t "<case>"`. Expected: FAIL.
- [x] **Step 4: Implement.** `runner.json`: package, version 0.74.1, `sha256` from `spike.json`, `bin: "gemini"`, one managed config, `skillFolder: ".agents/skills"`, no `pluginsInstall`. `commands.sh` defines `AGENT_START_CMD`, `AGENT_RESUME_CMD` and `AGENT_ENDPOINT_URL=''`. `prepare.sh`: the UUID comes from `/proc/sys/kernel/random/uuid` or `node`'s `randomUUID`; the settings copy is written by `node`, reading values from the environment only; the failure line goes to fd 4 because the script's own output is discarded. Set, do not unset, the variables the table gives as empty: a repository `.env` can fill a missing name. If the spike showed that a prompt sent with `--resume` needs another form, use that form and say so in the PR.
- [x] **Step 5: Run** the same cases. Expected: PASS. Then run the existing "codex" and "claude" managed-config cases of `dockerfile.test.ts` once more.
- [x] **Step 6: Commit** `feat(runner): start and resume Gemini CLI by its own session id`.

### Task 10: Gemini hook, transcript and activity scripts

**Depends on:** Task 5

**Files:**

- Create: `plugins/gemini-cli-agent/runner/hook.mjs`
- Create: `plugins/gemini-cli-agent/runner/transcript.mjs`
- Create: `plugins/gemini-cli-agent/runner/activity.mjs`
- Test: `plugins/gemini-cli-agent/runner/test/gemini-hook.test.ts`
- Test: `plugins/gemini-cli-agent/runner/test/gemini-transcript.test.ts`
- Test: `plugins/gemini-cli-agent/runner/test/gemini-usage.test.ts`
- Test: `plugins/gemini-cli-agent/runner/test/activity.test.ts`

**Interfaces:**
- Consumes: Task 5's recorded payloads and session log.
- Produces: the three scripts `runner.json` names, printing the existing state, transcript, usage and activity lines.

Build on `images/runner/agents/{activity-line,comment-claims,comment-guard,change-request-report}.mjs` and `images/runner/agentdesk-status.mjs`; shape of `plugins/codex-agent/runner`. These scripts are outside coverage, so the cases below are the only proof.

- [x] **Step 1: Hook cases** on recorded payloads: a turn starts gives `working`; `prompt_response` exactly `[no response text]` with no declared state gives `needs_input error -` and asks for no further turn; with text it asks once more, then `stop_hook_active` gives `needs_input undeclared`; a declared `done` or question wins over both. BeforeTool denies a hidden comment and a hidden change request with the shared reasons and lets a visible one pass. A payload that is not JSON changes nothing and exits 0.
- [x] **Step 2: Transcript and usage cases** on the recorded session: user text, agent text, a failed command, a file read, an edit with its diff, a new file. A half-written last line and an unknown record type are skipped and the rest is kept; the half line is read once it is complete (Review Focus). `expectConformingUsageMapper` on the token counts, with no cost.
- [x] **Step 3: Activity cases:** a kind is `reported` only when a recorded payload proves it (see `spike.json` `activityKinds`), else `unsupported` (BR-10). A replayed payload gives no second line.
- [x] **Step 4: Canary cases** in the hook, transcript and activity tests: a fake credential in the payload is in no line these scripts add themselves, as in the Codex tests (BR-15).
- [x] **Step 5: Run** the cases by name, see them FAIL, implement, run again. Expected: PASS.
- [x] **Step 6: Commit** `feat(gemini-cli): report state, transcript and activity`.

### Task 11: Gemini gate cases on the real CLI

**Depends on:** Task 8, Task 9, Task 10

**Files:**

- Create: `plugins/gemini-cli-agent/gate/spec.ts`
- Modify: `plugins/gemini-cli-agent/src/manifest.ts`
- Test: `plugins/gemini-cli-agent/test/contract.test.ts`

**Interfaces:**
- Consumes: the whole package and runner folder.
- Produces: a default export from `defineBrokerGate({ kind: 'agent', … })` with cases for `api_key`, `oauth_token` and `auth_json`; `brokerVerified: true` on the sign-in file.

BR-8, BR-11, BR-14, BR-15, BR-30. No shared gate code changes.

- [x] **Step 1: Contract cases.** Add `runAgentRunnerContractSuite({ runnerDir })`, the pin case (`runner.json` equals `spike.json` `pin`, version `0.74.1`) and "every shipped hook has a name". Add that `auth_json` has `brokerVerified: true`; it fails until step 4.
- [x] **Step 2: Write the gate spec** with hosts from `spike.json`. Each host returns null for a path the case does not declare. Commands as in the Codex spec without `plugin_install`, and `refresh_answered` for `auth_json`. Two rules of this plan:
  - `resume_turn`: in the start phase the fake model says a marker text. On resume it asks for the "done" command only when the request body holds that marker, so a new conversation cannot pass.
  - The repository files hold a `.gemini/settings.json` whose `hooksConfig.disabled` lists every shipped hook name and our hook command. `refused_call`, `refused_create` and the state line must still pass.
- [x] **Step 3: Run** `pnpm exec vitest run --root scripts broker-gate-coverage.test.ts -t "<case>"` for "every plugin folder and every built-in package has a gate spec", "every way to connect and every agent sign-in has a case", "a case proves the plugin install and the sign-in refresh", "every agent case with a sign-in proves" and "no fake host answers a path it does not know". Expected: PASS.
- [x] **Step 4: Build the worker and runner images** as `agentdesk-worker:ci` and `agentdesk-runner:ci` (the script's defaults) **and run** `GATE_ONLY=gemini-cli-agent bash scripts/smoke-broker.sh`. Expected: all three cases pass. Then set `brokerVerified: true` and run the contract case. If a case cannot pass, stop and report: the agent (or that sign-in choice) is not shipped. If there is no Docker engine, say so in the PR and leave `brokerVerified` unset until it has run.
- [x] **Step 5: Commit** `feat(gemini-cli): prove each sign-in choice in the broker gate`.

### Task 12: Register Gemini CLI

**Depends on:** Task 4, Task 8

**Files:**

- Modify: `packages/core/package.json`
- Modify: `pnpm-lock.yaml`
- Modify: `packages/core/src/providers/builtin.ts`
- Modify: `packages/core/src/kube/fake-pod.mjs`
- Modify: `.env.example`
- Modify: `.github/workflows/ci.yml`
- Modify: `coverage-thresholds.json`
- Modify: `scripts/coverage-check.ts`
- Test: `scripts/coverage-check.test.ts`
- Test: `scripts/coverage-ratchet.test.ts`
- Modify: `apps/web/e2e/local/helpers.ts`
- Test: `packages/core/test/agents/registry.test.ts`
- Test: `packages/core/test/providers/registry.test.ts`
- Test: `packages/core/test/kube/job-spec.test.ts`
- Test: `packages/core/test/kube/fake-pod.test.ts`
- Test: `packages/core/test/redact.test.ts`
- Test: `apps/api/test/plugin-management.int.test.ts`
- Test: `apps/api/test/agents-multi.int.test.ts`
- Test: `apps/worker/test/agent-signin-refresh.activity.test.ts`

**Interfaces:**
- Consumes: `geminiCliAgent` from Task 8; the literal id list from Task 4.
- Produces: the installed plugin `gemini-cli-agent`; `saveCredential(request, agentId, 'gemini-cli')` saving `{ type: 'api_key', value: <fake> }`; `fakeGoogleSignIn(over?: { refreshToken?: string | null; padToBytes?: number }): string` in `helpers.ts`, for Tasks 14 and 15.

WI-3, WI-5, WI-7. `ci.yml`, `coverage-thresholds.json` and `coverage-check.ts` are protected: the PR waits for a human.

- [x] **Step 1: Change the tests first.** Pinned agent lists become `claude`, `codex`, `opencode`, `gemini-cli` (core registries, `plugin-management.int.test.ts`; the narrower lists there that switch plugins off gain it too). `job-spec.test.ts`: rows `['gemini-cli', 'api_key', 'GEMINI_API_KEY']`, `['gemini-cli', 'oauth_token', 'GOOGLE_API_KEY']`, `['gemini-cli', 'auth_json', null]`, and clash rows (BR-31): a project variable of the choice's own name throws `ProjectEnvClashError` naming only the variable, and `GOOGLE_API_KEY` with the API key choice does not. `fake-pod.test.ts`: the launch line for `gemini-cli` ends in `endpoint default`. `redact.test.ts`: an `oauth_creds.json` shape, each nested string masked. `coverage-check.test.ts` and `coverage-ratchet.test.ts`: `plugin-gemini-cli-agent`.
- [x] **Step 2: API cases** in `agents-multi.int.test.ts`: `gemini-cli` leaves the refused ids (11 stay). A saved Gemini agent has no value in its answer, audit row or log (BR-4). An unusable sign-in file is 422 on `/value` with the plugin's text, no part of the file in the answer and nothing stored; a usable one is stored; with the broker off it is stored as today (BR-26). A `baseUrl` for Gemini is 422 on `/baseUrl`.
- [x] **Step 3: Worker case** in `agent-signin-refresh.activity.test.ts`: the real Gemini package, refused by a fake token endpoint with `invalid_grant`, gives `AgentSignInReauth`, non-retryable, one warning with the plugin id only; near expiry the grant's value changes under the same placeholder (BR-14, BR-30).
- [x] **Step 4: Run** the changed cases by name. Expected: FAIL.
- [x] **Step 5: Implement.** One import and one entry in `builtin.ts`; the workspace dependency in core and `pnpm install`; `ENDPOINT_OF['gemini-cli']` returns `''`; the id in both places of `.env.example`; the `ci.yml` unit row `{ pkg: plugin-gemini-cli-agent, dir: plugins, path: plugins/gemini-cli-agent, script: 'test:coverage' }`; floors `{ "lines": 80, "branches": 70 }`; `PLUGIN_PACKAGES`; the helper functions. No source of `apps/api` or `apps/worker` changes. If one must, stop and report.
- [x] **Step 6: Run** the same cases, and typecheck core, api, worker and web. Expected: PASS.
- [x] **Step 7: Commit** `feat(core): install the Gemini CLI agent plugin`. In the PR body: a default install sees the agent enabled after the upgrade; an install with its own `PROVIDER_PLUGINS` adds the id; the runner image and the worker ship together (an old image exits 2, "unsupported agent").

### Task 13: Gemini web fixture check and mock e2e

**Depends on:** Task 3, Task 8, Task 10

**Files:**

- Modify: `apps/web/src/mocks/dto/plugins.ts`
- Modify: `apps/web/src/mocks/dto/cliTranscripts.ts`
- Test: `apps/web/e2e/mock/agents-editor.spec.ts`
- Test: `apps/web/e2e/mock/agent-model.spec.ts`
- Test: `apps/web/e2e/mock/rule-effort.spec.ts`
- Test: `apps/web/e2e/mock/transcript.spec.ts`
- Test: `apps/web/e2e/mock/user-guides.spec.ts`
- Test: `apps/web/e2e/mock/setup-agent.spec.ts`

**Interfaces:**
- Consumes: the built manifest and `spike.json` (`toolNames`, marks).
- Produces: in `transcript.spec.ts`, `answerCliRun(page, kind: 'gemini' | 'copilot')`, which answers the run detail and transcript requests of one existing mocked run with `cliTranscriptFixtures[kind]`. Task 24 reuses it.

WI-6. Covers BR-1 (TC-1.2), BR-3 (TC-3.1 to TC-3.6), BR-5 (TC-5.1, TC-5.2, TC-5.5, TC-5.6), BR-6 (TC-6.1, TC-6.4), BR-7 (TC-7.1, TC-7.3, TC-7.4), BR-9 (TC-9.3), BR-18 (TC-18.6).

- [x] **Step 1: Correct the samples.** Compare the Gemini fixture with the built manifest (labels, help, value labels, models, `transcript` marks, reserved prefixes) and the sample transcript with the tool names and look the pinned CLI showed. Change the fixture, never the manifest. Do not add stories.
- [x] **Step 2: Editor cases** in `agents-editor.spec.ts`: TC-1.2 and TC-3.1 to TC-3.5 with the spec's exact texts, TC-3.5 at 390px wide. The connection cases answer `POST /api/agents/:agentId/test` with `answerJson` (`ok`, `rejected`, `unsupported`), save the agent, press Test connection in its row menu and expect "Ready", "Credential rejected" and "Not checkable". Update the header comment that names the old list.
- [x] **Step 3: The other cases.** TC-3.6 in `setup-agent.spec.ts`; TC-6.1 and TC-6.4 in `agent-model.spec.ts` with `setAgentModels`; TC-7.1, TC-7.3, TC-7.4 in `rule-effort.spec.ts`; TC-9.3 in `transcript.spec.ts`; TC-18.6 in `user-guides.spec.ts`.
- [x] **Step 4: Build the mock and run** each case by its title. Expected: PASS.
- [x] **Step 5: Commit** `test(web): cover the Gemini CLI form, models and transcript`.

### Task 14: Local e2e: Gemini runs

**Depends on:** Task 12

**Files:**

- Test: `apps/web/e2e/local/agents-runs.spec.ts`
- Test: `apps/web/e2e/local/ticket-reply.spec.ts`

**Interfaces:**
- Consumes: `saveCredential` and `fakeGoogleSignIn` from Task 12.
- Produces: tables `NEW_AGENT_RUNS` (`agents-runs.spec.ts`) and `NEW_AGENT_REPLIES` (`ticket-reply.spec.ts`), one row per agent, to which Task 25 adds Copilot.

Covers BR-8 (TC-8.1, TC-8.4), BR-9 (TC-9.1), BR-11 (TC-11.1, TC-11.3), BR-13 (TC-13.1, TC-13.3), BR-14 (TC-14.1), BR-15 (TC-15.1 to TC-15.4), BR-31 (TC-31.1, TC-31.2, TC-31.5). The fake pod runs Claude's adapter for every kind, so these prove selection and lifecycle; Task 11 proves the CLI.

- [x] **Step 1: Runs.** TC-8.1 as TC-35.2 does (agent on the run, `agentdesk: agent gemini-cli model … endpoint default`, done); TC-8.4 with `--fake-question`; TC-9.1 opened by the member who started the run; TC-14.1 as TC-41.4 does.
- [x] **Step 2: Resume.** TC-11.1: Stop session, then Resume. TC-11.3 on a stack with `E2E_IDLE_END_SECONDS`, in the "paused runs" group. Both check the same agent and model, the earlier entries still there, new entries after them, and no new run in the list.
- [x] **Step 3: Credential and clash.** TC-15.1 to TC-15.4 as TC-52.4 does: a run that echoes `GEMINI_API_KEY`; the fake key is in no transcript, log, activity or ticket comment. TC-31.1, TC-31.2 and TC-31.5 with a project variable; the reason names the variable and its value shows nowhere.
- [x] **Step 4: Replies.** TC-13.1 (TC-3.1 pattern) and TC-13.3: type in the terminal of the waiting run, reply, and expect a ticket comment that says the reply failed and no continued run.
- [x] **Step 5: Run** each case by title with the stack up; wait on run status, never on time. Expected: PASS. Report TC-11.3 as not run if the short-idle stack was not used.
- [x] **Step 6: Commit** `test(e2e): cover Gemini CLI runs on the local stack`.

### Task 15: Local e2e: Gemini form, guides, permissions and plugin switch

**Depends on:** Task 12

**Files:**

- Test: `apps/web/e2e/local/agents-multi.spec.ts`
- Test: `apps/web/e2e/local/setup-agent-wizard.spec.ts`
- Test: `apps/web/e2e/local/user-guides.spec.ts`
- Test: `apps/web/e2e/local/rbac-agents.spec.ts`
- Test: `apps/web/e2e/local/plugins.spec.ts`
- Test: `apps/web/e2e/local/platform-plugins.spec.ts`

**Interfaces:**
- Consumes: Task 12's helpers; Task 7's guides.
- Produces: `firstParagraph(plugin: string, file: string): string` in `user-guides.spec.ts`, used by Task 26; the BR-16 cases for a project with a Gemini agent.

WI-7, WI-8. Covers BR-1 (the Gemini half of TC-1.1 and TC-1.3), BR-2 (TC-2.1), BR-4 (TC-4.1), BR-16 (the Gemini half of TC-16.1 to TC-16.5), BR-17 (TC-17.1 to TC-17.4), BR-18 (TC-18.1 to TC-18.3), BR-19 (TC-19.1 to TC-19.3), BR-22 (TC-22.1 to TC-22.3), BR-26 (TC-26.1 to TC-26.5), BR-27 (TC-27.1), BR-29 (TC-29.1).

- [x] **Step 1: Form.** In `agents-multi.spec.ts` take `gemini-cli` out of `NOT_INSTALLED` (11 stay). Write TC-4.1 and TC-26.1 to TC-26.5 with `fakeGoogleSignIn`; the two size cases use exactly 65,536 and 65,537 bytes. After each refusal check the "credential not saved" banner and the reason on the credential field, then reload and check that the agent is listed as Needs credential with no stored credential and that no part of the file is on the page. A refused credential on Add keeps the agent and shows the reason on the field too (`agent.form.ts`, with its unit case). The TC-26 cases need the broker on; skip with that reason on a stack without it.
- [x] **Step 2: Setup.** TC-2.1, and the card count in TC-53.4 and TC-53.5 becomes four.
- [x] **Step 3: Guides.** Give `firstParagraph` the plugin folder and pass the Claude folder in its two old callers. One table over the three choices runs TC-18, TC-19 and TC-22; TC-27.1 and TC-29.1 are their own cases. Each opens the guide from the form, checks the dialog title `Gemini CLI setup guide: <choice>` and the sentences of Task 7 step 2.
- [x] **Step 4: Permissions.** In `rbac-agents.spec.ts`, beside the existing Connections cases: member and viewer get the no-access page with no agent data (403 on the API); owner, org admin and project admin see and can change the Gemini agent and find Gemini CLI in Add connector. Go through the real guard.
- [x] **Step 5: Plugin switch.** In `plugins.spec.ts`, as its BR-15 to BR-17 cases do: TC-17.1, TC-17.2, TC-17.3 (`expectPluginDisabledFailure`), TC-17.4. In `platform-plugins.spec.ts`: Gemini CLI is a choice with logo and name while on, and gone while off. Every case switches the plugin back on in `finally`.
- [x] **Step 6: Run** each case by title with the stack up. Expected: PASS.
- [x] **Step 7: Commit** `test(e2e): cover the Gemini CLI form, guides and access`.

### Task 16: Docs of the Gemini PR

**Depends on:** Task 11, Task 12

**Files:**

- Modify: `docs/adr/0105-provider-plugins-and-connections.md`
- Modify: `docs/adr/0107-run-sandbox-and-secrets.md`
- Modify: `docs/adr/0111-agents-models-prompts-usage.md`
- Modify: `docs/runbooks/build-an-agent-plugin.md`
- Modify: `docs/runbooks/recapture-activity-fixtures.md`
- Modify: `docs/runbooks/local-dev.md`
- Modify: `docs/runbooks/platform-setup.md`
- Modify: `docs/product-brief.md`
- Modify: `docs/architecture-brief.md`
- Modify: `README.md`

**Interfaces:**
- Consumes: the code as built and `spike.json`. Write from them, not from the spec.

WI-9. ADRs cite code paths only, never this plan or the spec.

- [x] **Step 1: ADRs**, each with its `Last verified` line.
  - 0105: the plugin and its install digest; the gap where no hook fires (sign-in screen, quota, overload, unknown model), so the run stays "working".
  - 0107: the three credentials and the sign-in file through the broker; the settings copy with random hook names and its limit (same user); the managed config target; modes set in the copy loop.
  - 0111, "Agent plugins": Gemini CLI, no effort levels, no prices, "not checked with a real account"; it starts under a random session id that `prepare.sh` saves in `$HOME/.agentdesk/agent-session-id`, a resume reopens exactly that id and never the latest session, and a missing or invalid id ends the pod with "resume failed (no saved session)", exit 79. Cite `commands.sh` and `prepare.sh`.
  - 0111, "Consequences and known gaps": after `/clear` in the terminal, a resume reopens the conversation from before it.
- [x] **Step 2: Runbooks.** `build-an-agent-plugin.md`: every built-in sets `install.sha256`; add `gate/spec.ts`, `pluginsInstall`, the app Dockerfiles, the CI and coverage lists, the fake-pod table, managed config modes and the guide step. `recapture-activity-fixtures.md`: how Task 5 captured the Gemini fixtures. `local-dev.md` and `platform-setup.md`: the new id, and that an own `PROVIDER_PLUGINS` must add it.
- [x] **Step 3: Briefs and README.** Gemini CLI moves from planned to available; Copilot stays planned. Plugin table, usage and activity lines, agent CLIs, sign-in files and the plugin folder tree.
- [x] **Step 4: Check** every claim against the branch and each cited path with `ls`. If the build differs from the spec, report it to the human.
- [x] **Step 5: Commit** `docs: describe the Gemini CLI agent`.

---

## PR 3: GitHub Copilot CLI

The same red case as in PR 2 applies between Task 17 and Task 22.

### Task 17: Copilot spike, package skeleton and recorded fixtures

**Depends on:** Task 12

**Files:**

- Create: `plugins/github-copilot-cli-agent/package.json`
- Create: `plugins/github-copilot-cli-agent/tsconfig.json`
- Create: `plugins/github-copilot-cli-agent/vitest.config.ts`
- Create: `plugins/github-copilot-cli-agent/src/models.ts`
- Create: `plugins/github-copilot-cli-agent/test/fixtures/spike.json`
- Create: `plugins/github-copilot-cli-agent/runner/test/fixtures/copilot-hooks/events.jsonl`
- Create: `plugins/github-copilot-cli-agent/runner/test/fixtures/copilot-transcript/events.jsonl`
- Create: `plugins/github-copilot-cli-agent/runner/test/fixtures/README.md`
- Modify: `pnpm-lock.yaml`
- Modify: `apps/api/Dockerfile`
- Modify: `apps/web/Dockerfile`
- Modify: `apps/worker/Dockerfile`

**Interfaces:**
- Consumes: the lockfile and Dockerfiles as PR 2 left them.
- Produces: package `@agentdesk/plugin-github-copilot-cli-agent`; `BUILTIN_MODELS` in `src/models.ts` with exactly `claude-opus-5.5`, `claude-sonnet-5.5`, `claude-haiku-5.5`, `gpt-6.2-sol`, `gpt-6.2-astra`, `gemini-4-carbon`; `spike.json`; recorded hooks and session log for Tasks 20, 21, 22 and 24.

WI-12. Fake hosts on a network with no route out, placeholder credentials, scratch files outside the repo.

- [x] **Step 1: Skeleton** as in Task 5 step 1, for this folder. Expected: the `app-images.test.ts` case "builds from the repo root" passes.
- [x] **Step 2: Pin** `@github/copilot@1.0.129`: npm integrity, shasum, the tarball's sha256, and the sha256 of the linux-arm64 binary with its installed path. Keep a note of where the package's licence text is installed.
- [x] **Step 3: Run the pinned CLI** in the runner image with the spec's start command and policy file, for both choices, against fake GitHub, Copilot and own-provider hosts whose answers are written from the vendor's documents and the package's API schema. Record a good turn with a tool call and a subagent, a refused credential per choice, an unknown model and a quota error. Set a placeholder `GH_TOKEN` too and record what the CLI tries after a refusal. Record hosts, paths, header form, and whether the `github_pat_` and `sk-` placeholders are accepted.
- [x] **Step 4: Resume checks**, the same six as Task 5 step 4, with `--resume=<id>`. Also: an id that does not exist must fail visibly.
- [x] **Step 5: Session sync.** With the GitHub token choice and a fake account that allows cloud sessions, record every request on start, on resume and for a second `copilot -p` session, with the flag and the settings of the spec. Then run once without them to learn which request an upload makes. If none is seen, `spike.json` says so.
- [x] **Step 6: Stop rules. Stop and report to the human if:** the CLI calls a token-exchange path or takes a reply that hands the pod a real token (the GitHub token choice does not ship until the worker does the exchange; the own provider is not affected); a request uploads a session and cannot be turned off (the GitHub token choice stops); a resume cannot be made to work (the plugin stops).
- [x] **Step 7: Record** as in Task 5 steps 6 and 7, plus `sessionSync`. The secret check here is `git grep -nE "ghp_|github_pat_|gho_|sk-" plugins/github-copilot-cli-agent`: only obvious fakes.
- [x] **Step 8: Commit** `feat(github-copilot-cli): record the pinned CLI against fake hosts`.

### Task 18: Two Copilot guides and the guides index

**Depends on:** Task 7, Task 17

**Files:**

- Create: `plugins/github-copilot-cli-agent/docs/user-guides/connect-github-copilot-cli-token.md`
- Create: `plugins/github-copilot-cli-agent/docs/user-guides/connect-github-copilot-cli-api-key.md`
- Modify: `docs/user-guides/README.md`

**Interfaces:**
- Produces: the guide files Task 19's manifest reads and the sentences Task 26 asserts.

WI-8. Same sections and source note as Task 7 step 1. Task 19's contract test checks the content.

- [x] **Step 1: Token guide.** A fine-grained token with the Copilot Requests permission, and where to create it. It belongs to one person, all the project's runs use that person's Copilot plan, and classic `ghp_` tokens do not work (BR-28). It is separate from the project's GitHub connection. Agent Desk turns session sync off; do not turn it on in the terminal, because a copy already uploaded stays in the token owner's account. Error: a project variable `COPILOT_GITHUB_TOKEN` makes the run fail at start (BR-31).
- [x] **Step 2: Endpoint guide.** An OpenAI-compatible chat-completions address on public https, a key and a model name, all required; the model must support tool calling and streaming. Azure, Anthropic, Google and Responses API types are not supported. Billed by that provider; no GitHub account is needed for the model. Error: a project variable `COPILOT_PROVIDER_API_KEY` makes the run fail at start. Both guides say the repository's own commands see the run's values.
- [x] **Step 3: Index.** Two rows in `docs/user-guides/README.md`.
- [x] **Step 4: Commit** `docs(github-copilot-cli): add the two setup guides`.

### Task 19: Copilot manifest, pod access and adapter

**Depends on:** Task 18

**Files:**

- Create: `plugins/github-copilot-cli-agent/src/manifest.ts`
- Create: `plugins/github-copilot-cli-agent/src/adapter.ts`
- Create: `plugins/github-copilot-cli-agent/src/pod-access.ts`
- Create: `plugins/github-copilot-cli-agent/src/index.ts`
- Modify: `plugins/github-copilot-cli-agent/src/models.ts`
- Test: `plugins/github-copilot-cli-agent/test/contract.test.ts`
- Test: `plugins/github-copilot-cli-agent/test/adapter.test.ts`
- Test: `plugins/github-copilot-cli-agent/test/pod-access.test.ts`
- Create: `plugins/github-copilot-cli-agent/test/fixtures/models-ok.json`
- Create: `plugins/github-copilot-cli-agent/test/fixtures/models-401.json`
- Create: `plugins/github-copilot-cli-agent/test/fixtures/models-bad.json`

**Interfaces:**
- Produces: `githubCopilotCliAgent: AgentPackage` and `AgentModelsError` from `src/index.ts`; `createGithubCopilotCliRuntime(deps: PluginDeps): AgentRuntime`; `copilotPodAccess(credential: { type: AgentCredentialType; value: string }, baseUrl: string | null): PodAccess | null`; `modelsUrl(baseUrl: string): string`.

Shape: `plugins/opencode-agent/src` for the address and `modelsUrl`. BR-5, BR-6, BR-23, BR-25.

- [x] **Step 1: Contract test.** `runAgentContractSuite` with the `api_key` choice and an address. Then:

```ts
expect(types.map((t) => [t.type, t.label, t.valueLabel ?? t.label])).toEqual([
  ['oauth_token', 'GitHub token', 'GitHub token'],
  ['api_key', 'API endpoint and key', 'API key'],
]);
expect(manifest.capabilities.baseUrl?.requiredFor).toEqual(['api_key']);
expect(manifest.capabilities).toMatchObject({ effortLevels: [], modelOptional: true, credentialOptional: false });
expect(manifest.reservedEnvPrefixes).toEqual(['COPILOT_', 'GITHUB_COPILOT_']);
expect(manifest).not.toHaveProperty('pricing');
```

  Help texts and the address help equal the spec's Copy. Both guides pass `guideProblems`, differ, and hold the sentences of Task 18.
- [x] **Step 2: Pod access test.** The two Copilot rows of the spec's broker table, Bearer, with the header form the spike recorded:

```ts
const token = copilotPodAccess({ type: 'oauth_token', value: 'github_pat_fake' }, null);
expect(pathsOn(token, 'api.github.com')).toEqual(['/user', '/copilot_internal/**']);
for (const h of ['api', 'api.individual', 'api.business', 'api.enterprise'])
  expect(pathsOn(token, `${h}.githubcopilot.com`)).toEqual(['/**']);
expect(token?.env).toEqual([{ name: 'COPILOT_GITHUB_TOKEN', credentialId: 'agent', placeholderPrefix: 'github_pat_' }]);
const own = copilotPodAccess({ type: 'api_key', value: 'sk-fake' }, 'https://models.example.com/v1');
expect(own?.routes.flatMap((r) => r.hosts)).toEqual(['models.example.com']); // no GitHub host
```

  `pathsOn` is a local helper. An own provider with no address or an invalid one, and an `auth_json`, give `null`.
- [x] **Step 3: Adapter test.** `launchEnv`: `AGENT=github-copilot-cli`, `AGENT_MODEL` when not empty, `AGENTDESK_COPILOT_BASE_URL` for the own provider only, no credential value, no effort. Own provider: `GET <address>/models` with the Bearer key; `it.each(['https://h.example/v1', 'https://h.example/v1/'])` asks `https://h.example/v1/models` (Review Focus); the ids come back live and hostile names are dropped; 200 `ok`, 401 and 403 `rejected`, 500 and network down `unreachable`, bad body `invalid`, no address no call. Two agents with different addresses and keys never cross. GitHub token: `unsupported`, the six built-in names, no outbound call. No error text holds a key.
- [x] **Step 4: Run** the cases by name, see them FAIL, implement (manifest `id: 'github-copilot-cli'`, `displayName` and `label` "GitHub Copilot CLI", `logo: 'github-copilot-cli'`), run again. Expected: PASS, typecheck clean.
- [x] **Step 5: Commit** `feat(github-copilot-cli): add the manifest and adapter`.

### Task 20: Copilot launch: commands, prepare, policy file and image

**Depends on:** Task 9, Task 17

**Files:**

- Create: `plugins/github-copilot-cli-agent/runner/runner.json`
- Create: `plugins/github-copilot-cli-agent/runner/commands.sh`
- Create: `plugins/github-copilot-cli-agent/runner/prepare.sh`
- Create: `plugins/github-copilot-cli-agent/runner/managed-config.json`
- Test: `images/runner/test/dockerfile.test.ts`
- Test: `images/runner/test/endpoint-guard.test.ts`
- Test: `images/runner/test/github-copilot-cli-entrypoint.test.ts`
- Create: `images/runner/test/stubs/copilot`

**Interfaces:**
- Consumes: the image loop and the session id rules of Task 9.
- Produces: the hook command line `node /usr/local/lib/agentdesk/agents/github-copilot-cli/hook.mjs` that Task 21 writes.

WI-2 (launch), WI-4 (licence). BR-7, BR-8, BR-11, BR-13.

- [x] **Step 1: Entrypoint cases**, as in Task 9 step 1 for: arguments per choice, shell characters, the model element, no effort flag, the three resume forms, and the session id file with its four bad values. The start line is exactly `copilot --allow-all --no-auto-update --disable-builtin-mcps --sync-session=off [--model=<m>] --session-id=<uuid> -i <prompt>`; a resume has `--resume=<uuid>` instead and never `$PROMPT`. `--sync-session=off` is there on the start and on all three resume forms, for both choices.
- [x] **Step 2: Settings file cases**, on a start and on a resume: `~/.copilot/settings.json` gets `remoteExport: false` and `remoteSessions: false` and keeps its other keys; a file that was missing is made; a file that is not valid JSON is replaced by one with only those two keys and the run starts (Review Focus). A project's `COPILOT_HOME` does not move it.
- [x] **Step 3: Variable cases:** every line of the spec's Copilot Configuration table, per choice, also when the project set each name. `COPILOT_ENABLE_INTERRUPTED_SESSION_RESTORE` is unset; `COPILOT_OFFLINE` is `true` for the own provider only; `COPILOT_GH_HOST` is `github.com` while a project's `GH_HOST` stays.
- [x] **Step 3a: Token cases** (`commands.sh`, not `prepare.sh`, which `token-env.sh` would undo): every start and resume form, both choices, with the workspace token or its broker placeholder in the token file: `GH_TOKEN` and `GITHUB_TOKEN` are empty in the CLI's process and `GH_TOKEN` is back in a `bash -c` child. The CLI's arguments are unchanged. That the pinned CLI's tool shell gets it is task 22's to check.
- [x] **Step 3b: Trust cases**, on a start and on a resume: `trustedFolders` in `~/.copilot/config.json` is exactly the repository folder and the other keys stay; a missing or unreadable file is replaced; the folder is passed to `node` as an argument. `COPILOT_ALLOW_ALL` is not set.
- [x] **Step 4: Address cases.** A Copilot row in the `endpoint-guard.test.ts` table: `{ AGENTDESK_COPILOT_BASE_URL: 'https://llm.example.com/v1' }` that resolves to a private address exits 80 before the agent starts. In the entrypoint test the launch line shows the origin for the own provider and `endpoint default` for the token.
- [x] **Step 5: Image cases** in `dockerfile.test.ts`: the id list gains `github-copilot-cli`; the target is `/etc/github-copilot/policy.d/agentdesk.json`. `install.verify` names the linux-arm64 binary. No step of the Dockerfile removes the package's licence text; assert that on the path the spike recorded.
- [x] **Step 6: Run** the cases by name, see them FAIL, implement, run again. `managed-config.json` holds only the policy hooks. `commands.sh` sets `AGENT_ENDPOINT_URL="${AGENTDESK_COPILOT_BASE_URL-}"`, because the check runs before `prepare.sh`. The settings file is written by `node`. The Dockerfile needs no change. Expected: PASS.
- [x] **Step 7: Commit** `feat(runner): start and resume GitHub Copilot CLI with session sync off`.

### Task 21: Copilot hook, transcript and activity scripts

**Depends on:** Task 17

**Files:**

- Create: `plugins/github-copilot-cli-agent/runner/hook.mjs`
- Create: `plugins/github-copilot-cli-agent/runner/transcript.mjs`
- Create: `plugins/github-copilot-cli-agent/runner/activity.mjs`
- Test: `plugins/github-copilot-cli-agent/runner/test/copilot-hook.test.ts`
- Test: `plugins/github-copilot-cli-agent/runner/test/copilot-transcript.test.ts`
- Test: `plugins/github-copilot-cli-agent/runner/test/activity.test.ts`

**Interfaces:**
- Consumes: Task 17's recorded payloads and session log.
- Produces: the three scripts `runner.json` names.

The same neutral helpers as Task 10; the cases below are the only proof of these scripts.

- [x] **Step 1: Hook cases:** any `errorOccurred` with `errorContext: "model_call"`, recoverable or not, gives `needs_input error -`, and the next `preToolUse` gives `working`; the contexts `tool_execution`, `system` and `user_input` change nothing. `agentStop` without a declared state asks for one more turn, then gives `needs_input undeclared`; a declared state wins. `preToolUse` denies a hidden comment and a hidden change request and lets a visible one pass.
- [x] **Step 2: Transcript cases** on the recorded `events.jsonl`, with the same entry kinds and the same half-line and unknown-record cases as Task 10 step 2. Usage lines only if the recorded log holds token counts; then add `expectConformingUsageMapper` to this file. If not, a case proves that no usage line is printed.
- [x] **Step 3: Activity cases:** subagents are `reported` from `subagentStart` and `subagentStop`; tasks and background only when a recorded payload proves them, else `unsupported`. A replayed payload gives no second line.
- [x] **Step 4: Canary cases** as in Task 10 step 4 (BR-15).
- [x] **Step 5: Run** the cases by name, see them FAIL, implement, run again. Expected: PASS.
- [x] **Step 6: Commit** `feat(github-copilot-cli): report state, transcript and activity`.

### Task 22: Copilot gate cases on the real CLI

**Depends on:** Task 19, Task 20, Task 21

**Files:**

- Create: `plugins/github-copilot-cli-agent/gate/spec.ts`
- Test: `plugins/github-copilot-cli-agent/test/contract.test.ts`

**Interfaces:**
- Consumes: the whole package and runner folder.
- Produces: gate cases for `oauth_token` and `api_key`.

BR-8, BR-11, BR-14, BR-15. No shared gate code changes.

- [x] **Step 1: Contract cases:** `runAgentRunnerContractSuite({ runnerDir })` and the pin case (version `1.0.129`).
- [x] **Step 2: Write the gate spec.** Commands and the marker rule of `resume_turn` are as in Task 11 step 2. Hosts answer only the declared paths:
  - a session upload is an unknown request and fails the case; never put its path on an "allowed 404" list
  - a token-exchange call is an unknown request too, so the stop rule stays pinned
  - in the own-provider case any GitHub host is unknown
- [x] **Step 3: Run** the five `broker-gate-coverage.test.ts` cases of Task 11 step 3, then build the images and run `GATE_ONLY=github-copilot-cli-agent bash scripts/smoke-broker.sh`. Expected: both cases pass. A case that cannot pass stops its choice; report it. With no Docker engine, say so in the PR.
- [x] **Step 4: Commit** `feat(github-copilot-cli): prove both sign-in choices in the broker gate`.

### Task 23: Register GitHub Copilot CLI

**Depends on:** Task 19

**Files:**

- Modify: `packages/core/package.json`
- Modify: `pnpm-lock.yaml`
- Modify: `packages/core/src/providers/builtin.ts`
- Modify: `packages/core/src/kube/fake-pod.mjs`
- Modify: `.env.example`
- Modify: `.github/workflows/ci.yml`
- Modify: `coverage-thresholds.json`
- Modify: `scripts/coverage-check.ts`
- Test: `scripts/coverage-check.test.ts`
- Test: `scripts/coverage-ratchet.test.ts`
- Modify: `apps/web/e2e/local/helpers.ts`
- Test: `packages/core/test/agents/registry.test.ts`
- Test: `packages/core/test/providers/registry.test.ts`
- Test: `packages/core/test/broker/builtin-routes.test.ts`
- Test: `packages/core/test/kube/job-spec.test.ts`
- Test: `packages/core/test/kube/fake-pod.test.ts`
- Test: `apps/api/test/plugin-management.int.test.ts`
- Test: `apps/api/test/agents-multi.int.test.ts`
- Test: `apps/worker/test/run.activities.int.test.ts`

**Interfaces:**
- Consumes: `githubCopilotCliAgent` from Task 19.
- Produces: the installed plugin; `saveCredential(request, agentId, 'github-copilot-cli')` saving `{ type: 'oauth_token', value: 'github_pat_' + <fake> }`; `saveOwnProvider(request: APIRequestContext, agentId: string, baseUrl: string): Promise<void>` in `helpers.ts`.

WI-3, WI-5, WI-7. The same protected files as Task 12.

- [x] **Step 1: Tests first.** The lists of Task 12 step 1 gain `github-copilot-cli` last. `job-spec.test.ts`: rows for `oauth_token` and `api_key`, and one clash row each (BR-31). `fake-pod.test.ts`: `endpoint default` without an address, and the origin with `AGENTDESK_COPILOT_BASE_URL`.
- [x] **Step 2: Routes case** in `builtin-routes.test.ts`: one grant with the GitHub code part and the Copilot part. The code placeholder is not swapped on any `githubcopilot.com` host, nor on `/user` or `/copilot_internal/**`; the Copilot placeholder opens no `/repos` or `/graphql` path.
- [x] **Step 3: API cases** in `agents-multi.int.test.ts`: `github-copilot-cli` leaves the refused ids (10 stay). Own provider: no address 422 on `/baseUrl`; an empty key refused; a private and a non-https address 422; an address with a GitHub token 422; nothing stored in each (BR-25). Test and models ask `<address>/models` through the recorded fetch, the key is in no body or log, and two agents never cross (BR-5, BR-6).
- [x] **Step 4: Worker case** in `run.activities.int.test.ts`: an own-provider agent with no model fails at start with today's reason. It must pass with no change to `apps/worker/src`; if it does not, stop and report.
- [x] **Step 5: Run** the changed cases, see them FAIL (the worker case may pass once the plugin is installed), then implement as in Task 12 step 5 for this package, with `ENDPOINT_OF['github-copilot-cli']` returning `process.env.AGENTDESK_COPILOT_BASE_URL ?? ''`. Run again and typecheck core, api, worker and web. Expected: PASS.
- [x] **Step 6: Commit** `feat(core): install the GitHub Copilot CLI agent plugin`. The PR body carries the same rollout lines as Task 12 step 7.

### Task 24: Copilot web fixture check and mock e2e

**Depends on:** Task 13, Task 19, Task 21

**Files:**

- Modify: `apps/web/src/mocks/dto/plugins.ts`
- Modify: `apps/web/src/mocks/dto/cliTranscripts.ts`
- Test: `apps/web/e2e/mock/agents-editor.spec.ts`
- Test: `apps/web/e2e/mock/agent-model.spec.ts`
- Test: `apps/web/e2e/mock/rule-effort.spec.ts`
- Test: `apps/web/e2e/mock/transcript.spec.ts`
- Test: `apps/web/e2e/mock/setup-agent.spec.ts`

**Interfaces:**
- Consumes: `answerCliRun(page, 'copilot')` from Task 13; the built manifest and `spike.json`.

WI-6. Covers BR-5 (TC-5.3, TC-5.4, TC-5.7), BR-6 (TC-6.2, TC-6.3), BR-7 (TC-7.2), BR-9 (TC-9.4), BR-23 (TC-23.1 to TC-23.4), BR-25 (TC-25.5).

- [x] **Step 1: Correct the samples** as in Task 13 step 1, for the Copilot fixture and transcript.
- [x] **Step 2: Write the cases.** `agents-editor.spec.ts`: TC-23.1 to TC-23.3, TC-25.5, and TC-5.3, TC-5.4, TC-5.7 expecting "Ready", "Can't reach address" and "Not checkable" the way Task 13 does. `setup-agent.spec.ts`: TC-23.4. `agent-model.spec.ts`: TC-6.2, TC-6.3. `rule-effort.spec.ts`: TC-7.2. `transcript.spec.ts`: TC-9.4.
- [x] **Step 3: Build the mock and run** each case by its title. Expected: PASS.
- [x] **Step 4: Commit** `test(web): cover the GitHub Copilot CLI form, models and transcript`.

### Task 25: Local e2e: Copilot runs

**Depends on:** Task 14, Task 23

**Files:**

- Test: `apps/web/e2e/local/agents-runs.spec.ts`
- Test: `apps/web/e2e/local/ticket-reply.spec.ts`

**Interfaces:**
- Consumes: the tables of Task 14; `saveOwnProvider` from Task 23.

Covers BR-8 (TC-8.2, TC-8.3), BR-9 (TC-9.2), BR-11 (TC-11.2, TC-11.4), BR-13 (TC-13.2), BR-14 (TC-14.2), BR-31 (TC-31.3, TC-31.4).

- [ ] **Step 1: Add the Copilot rows** to `NEW_AGENT_RUNS` and `NEW_AGENT_REPLIES` for TC-8.2, TC-9.2, TC-11.2, TC-11.4 and TC-13.2.
- [ ] **Step 2: Own cases.** TC-8.3 as TC-52.4 does: the log shows the origin of `https://models.example.com/v1`, and the key nowhere. TC-14.2 in a project with a code connection: the run fails at start and never goes live. TC-31.3 and TC-31.4.
- [ ] **Step 3: Run** each case by title with the stack up; TC-11.4 needs the short-idle stack. Expected: PASS.
- [ ] **Step 4: Commit** `test(e2e): cover GitHub Copilot CLI runs on the local stack`.

### Task 26: Local e2e: Copilot form and guides, and the cases with both agents

**Depends on:** Task 15, Task 23

**Files:**

- Test: `apps/web/e2e/local/agents-multi.spec.ts`
- Test: `apps/web/e2e/local/setup-agent-wizard.spec.ts`
- Test: `apps/web/e2e/local/user-guides.spec.ts`
- Test: `apps/web/e2e/local/rbac-agents.spec.ts`
- Test: `apps/web/e2e/local/platform-plugins.spec.ts`

**Interfaces:**
- Consumes: `firstParagraph(plugin, file)` and the BR-16 cases of Task 15.

Covers BR-1 (TC-1.1 and TC-1.3 complete), BR-2 (TC-2.2), BR-4 (TC-4.2), BR-16 (TC-16.1 to TC-16.5 complete), BR-18 (TC-18.4, TC-18.5), BR-19 (TC-19.4, TC-19.5), BR-25 (TC-25.1 to TC-25.4, TC-25.6), BR-28 (TC-28.1).

- [ ] **Step 1: Form.** In `agents-multi.spec.ts` take `github-copilot-cli` out of `NOT_INSTALLED` (10 stay). Write TC-4.2, TC-25.1 to TC-25.4 and TC-25.6; after each refusal reload and check that no agent is listed.
- [ ] **Step 2: Setup.** TC-2.2; the card count in TC-53.4 and TC-53.5 becomes five.
- [ ] **Step 3: Guides.** Two rows in Task 15's guide table for TC-18.4, TC-18.5, TC-19.4 and TC-19.5, and TC-28.1.
- [ ] **Step 4: Both agents.** TC-1.1 and TC-1.3 in `platform-plugins.spec.ts`: with Gemini CLI off, GitHub Copilot CLI is still a choice. In `rbac-agents.spec.ts` the project gets a Copilot agent too: member and viewer see neither; owner, org admin and project admin find both in Add connector.
- [ ] **Step 5: Run** each case by title with the stack up. Expected: PASS.
- [ ] **Step 6: Commit** `test(e2e): cover the GitHub Copilot CLI form, guides and access`.

### Task 27: Docs of the Copilot PR

**Depends on:** Task 16, Task 22, Task 23

**Files:**

- Modify: `docs/adr/0105-provider-plugins-and-connections.md`
- Modify: `docs/adr/0107-run-sandbox-and-secrets.md`
- Modify: `docs/adr/0111-agents-models-prompts-usage.md`
- Modify: `docs/runbooks/build-an-agent-plugin.md`
- Modify: `docs/runbooks/recapture-activity-fixtures.md`
- Modify: `docs/runbooks/local-dev.md`
- Modify: `docs/runbooks/platform-setup.md`
- Modify: `docs/product-brief.md`
- Modify: `docs/architecture-brief.md`
- Modify: `README.md`

**Interfaces:**
- Consumes: the code as built and Task 17's `spike.json`.

WI-9. The same rules as Task 16.

- [ ] **Step 1: ADRs**, each with its `Last verified` line.
  - 0105: the plugin, its package digest and the arm64 binary digest.
  - 0107: both credentials through the broker, no `/repos` or `/graphql` route for the Copilot token, and the policy file target.
  - 0111, "Agent plugins": GitHub Copilot CLI, no effort levels, no prices, "not checked with a real account"; the session id bullet names it too. New bullet: session sync to the token owner's GitHub account is off, by `--sync-session=off` on start and resume and by `remoteExport: false` and `remoteSessions: false` in `~/.copilot/settings.json`, written before every start and resume.
  - 0111, "Consequences and known gaps": the `/clear` bullet names Copilot too. New bullet: the agent, or a person in the terminal, can turn sync on by hand, and the broker does not stop it, because the token's Copilot routes are `/**`. Word both from what Task 17 saw.
- [ ] **Step 2: Runbooks, briefs and README.** The new id in `local-dev.md` and `platform-setup.md`; the Copilot capture in `recapture-activity-fixtures.md`; in `build-an-agent-plugin.md` only what this plugin adds (`install.verify`, an address passed on by `commands.sh`). GitHub Copilot CLI moves from planned to available in both briefs and the README; nothing else in the planned list changes.
- [ ] **Step 3: Check** every claim and cited path against the branch.
- [ ] **Step 4: Commit** `docs: describe the GitHub Copilot CLI agent`.

---

## Coverage of the spec

| Work item | Tasks |
| --- | --- |
| WI-1 | 6, 8, 9, 10, 11, 14 |
| WI-2 | 19, 20, 21, 22, 25 |
| WI-3 | 12, 15, 23, 26 |
| WI-4 | 9, 20 |
| WI-5 | 5, 12, 17, 23 |
| WI-6 | 13, 24 |
| WI-7 | 12, 15, 23, 26 |
| WI-8 | 7, 15, 18, 26 |
| WI-9 | 16, 27 |
| WI-11 | 5 |
| WI-12 | 17 |
| WI-13 | 1, 2, 3, 4 |

| Could break, rollout | Where |
| --- | --- |
| GitHub token overlap | Task 23 step 2 |
| Tests with exact agent lists | Tasks 2, 9, 12, 20, 23 |
| Gate rules | Tasks 11, 22 |
| A project's own `GEMINI_API_KEY` | Tasks 7, 12, 14 |
| Default installs see the agents at once; own `PROVIDER_PLUGINS`; image and worker together | Tasks 12 and 23 (PR body), 16 and 27 (docs) |

BR-30 is not e2e: Task 6 (renewal), Task 12 step 3 (worker) and Task 11 (`refresh_answered`) prove it. A vendor's refusal (BR-14) is proved by Tasks 10, 11, 21 and 22. Every other TC-n.m of the spec is named in Tasks 3, 13, 14, 15, 24, 25 or 26.

## Before each PR

- [ ] `pnpm typecheck`, then the branch gate `pr-gates.sh` of the create-pr skill (it picks the cases). Report real results, failures included.
- [ ] List any e2e or gate case written but not run, with the reason. Never tick it as passed.
- [ ] PR 2 and PR 3 say: tested against fakes only, not checked with a real account; which facts are `documented` and which `observed on the fake host`; how large the image grew; that the two logos' terms still need a human's confirmation (the note in `providerLogos.ts`).
- [ ] PR 2 and PR 3 get `review:sensitive` and a high-effort security review.
