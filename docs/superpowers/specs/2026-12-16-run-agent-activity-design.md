<!-- dev-plan: kind=spec id=run-agent-activity rev=4 hash=5bcf78d78778 source=issue#519 -->
# Run agent activity design

Status: draft. Sensitive paths: run Job/runner (runner hooks, image build), worker follow loop (log parsing, secrets redaction), RLS/withOrg (new tenant tables), migrations (0077, 0078), skill and env validation in contracts, CI (build context).
Source: issue #519

## Summary

The run page shows only "running" (and sometimes "Waiting on background work"), so a user cannot tell what the agent works on, how many subagents exist or which are active. This change normalizes each agent CLI's native signals at the runner into one provider-agnostic `AgentActivity` contract, stores it in `run_activity`, and shows it live and after the run: a current-task chip in the run header, a `RunActivity` section in the side panel, and the current task or question on the run list row.
Scope grows by human decision: all agent-specific code and config move into the three agent plugins (`plugins/{claude,codex,opencode}-agent/`), and the plugin SDK gets a standard so a developer can build a new agent plugin.

## Business rules

Confirmed by the human at planning time.

### Goal

A member sees what the agent works on, how many subagents exist and which are active, for every provider, live and after the run, on the run page and the run list.

### Actors

| Actor | May do |
| ----- | ------ |
| Member with `run:read` on the project | Reads a run's activity (run page, run list, SSE). Nobody writes activity by hand. |
| Member without `run:read` | Refused (403). |
| Member outside the run's project or org | Gets 404, the same as a missing run. |
| Runner (agent hooks) | Produces activity lines. |
| Worker | The only writer of `run_activity`. |
| Plugin author | Builds an agent plugin from the SDK standard and runbook (surface: docs, no screen). |

### Rules

Surface: UI (run header chip, `RunActivity` side panel, run list row). It is the outermost surface the change reaches; the activity route is the contract surface for the access rules.

| Id | Category | Rule |
| ---- | -------- | ---- |
| BR-1 | conditional-display | When a live run has an in-progress declared task, a member sees the header chip with that task text labeled "declared". |
| BR-2 | conditional-display | When no declared task is in progress and subagents are running, a member sees the chip with the running subagents' descriptions labeled "delegated". |
| BR-3 | conditional-display | When there is neither, a member sees the chip with the latest tool action labeled "observed". |
| BR-4 | conditional-display | When the run is `done`, paused or final, or is `idle` with no active helper, a member sees no header chip. |
| BR-5 | calculation | When a run has subagents, a member sees in the side panel how many exist and how many are active. |
| BR-6 | conditional-display | When a run has tasks, subagents or background jobs, a member sees each item in its list with text, status and times. |
| BR-7 | feedback-state | When the provider cannot report a kind, a member sees "not reported by this provider" for it, never "0". |
| BR-8 | conditional-display | When a provider gives no subagent name, a member sees "Subagent N", not an invented name. |
| BR-9 | state-transition | When the pod exits, the session ends or the run is paused while items are running, a member sees those items closed. A main-agent Stop alone closes nothing. |
| BR-10 | persistence | When a member reloads the page or opens a finished run, the activity shows the same items as it did live. |
| BR-11 | feedback-state | While activity loads, when it is empty, and when loading fails, a member sees a loading, an empty and an error state. |
| BR-12 | limit | When a run reaches the item cap, a member sees a cap-reached notice and no further items. |
| BR-13 | feedback-state | When the live stream is reconnecting, a member sees the activity kept but marked "May be out of date while reconnecting". |
| BR-14 | validation | When an item text holds markup, a link, a secret value or is over 200 characters, a member sees it as plain text, redacted and cut with an ellipsis. |
| BR-15 | side-effect | When the agent starts or finishes a subagent or task, a member with the page open sees the panel and chip change without reloading. |
| BR-16 | persistence | When the same activity update arrives twice, or the stream reconnects, a member sees each item once. |
| BR-17 | validation | When the runner sends a malformed activity line, the run continues and the member sees no change. |
| BR-18 | persistence | When a paused run is resumed, a member still sees the earlier items, closed, and new ones added. |
| BR-19 | permission | When a member without `run:read` requests a run's activity, the request is refused (403). |
| BR-20 | permission | When a member asks for a run in another project or org that they cannot reach, the answer is 404, same as a missing run; an admin of one project gets nothing from another. |
| BR-21 | conditional-display | When an agent never reports tasks but the provider supports them, a member sees an empty task list, not "not reported". |
| BR-22 | conditional-display | When a run predates this feature, a member sees "No activity reported yet" in each group, not an error or 0 (human decision; a provider that cannot report a kind keeps "Not reported by this provider", BR-7). |
| BR-23 | conditional-display | When an OpenCode run's agent writes todos (the todo tool is on for every OpenCode run), a member sees them as declared tasks. |
| BR-24 | conditional-display | When the main agent stops while a helper still works on task ABC, a member sees the run still Running with "ABC" on the run list and the run page. |
| BR-25 | conditional-display | When the agent asks a question, a member sees "Needs you: <question>" on the run list; if a helper is still active it adds " (still on <task>)", and the run page chip reads "Still on <task>". Question only: no chip, no suffix. |
| BR-26 | conditional-display | When the member answers and the run goes back to running, a member sees the current task again on the run list and the question gone. |
| BR-27 | conditional-display | When a run shows a current task on the run list, a member sees it as plain, redacted text cut to a short length. |
| BR-28 | permission | The run list task and question are visible only to members with `run:read` on the project, same as the list (BR-19, BR-20 apply). |
| BR-29 | conditional-display | When the run list has no task or question for a run, a member sees the existing note (for example "Waiting 5m...", "Waiting on background work") unchanged. |
| BR-30 | conditional-display | When the run is idle without a question and a helper is still active, a member sees "Still on <task>" on the run list. |
| BR-31 | feedback-state | When a member opens a Codex run, the Tasks group (the plan) and the Background group each show "Not reported by this provider", never "0"; Subagents are shown as "Subagent N". A Codex goal (`create_goal`/`update_goal`) shows as the current declared task (header chip, run list row, Current task line), not as an item in the Tasks group. |

`currentTask` resolves in this order: the in-progress declared task (`declared`), else the running subagents' descriptions (`delegated`), else the latest tool action (`observed`).

### Not observable

- Dropped-payload counter: internal; BR-17 covers its effect.
- Sequence numbers: internal; BR-16 covers their effect.
- The plugin move and the SDK standard change no screen or API; they are checked by build and plugin contract tests, not by a BR.
- Redaction of secrets is observable through BR-14.

### States

- Item status moves from running to a closed state (completed, failed or cancelled-like); a terminal item never reopens.
- Run statuses are untouched (ADR-0108); activity never changes a run status.
- Closing: a main-agent Stop closes nothing (no running subagent, declared task, background item or observed action). Items close only on their own end event, at pod exit, at session end, or when the run is paused or reaches a final status. A pause or end deletes the pod, so helpers die.
- A declared task with nothing running and no question at Stop stays in its list with its declared status and is not auto-closed. It counts as the current task while the run is `running`; on an `idle` run with no active helper it stays in the side panel as history only.
- The observed action is shown only while the run is `running` (hidden by run status, not by closing).
- Header chip: shown when the run is `running` ("Working on {task}"), or `idle` with at least one active helper and a current task ("Still on {task}"). Hidden otherwise.
- The pause question stays as today: when nobody answers, the run pauses and any helper stops.

### Limits and validation

- Caps: 100 items per kind per run (the `focus` and `action` rows are one row each and outside the cap), item text 200 characters (cut with an ellipsis). Over the cap, later items are dropped and counted, and `capReached` is set.
- Malformed or unknown payloads are dropped and counted, and never fail or stall the run.
- Item text is untrusted (the agent reads ticket and repo text): redacted with the run's secrets, truncated, rendered as plain text, never interpolated into shell, k8s specs or SQL.

### Edge cases

- Duplicates and replays: each item shown once (idempotent upsert by id and sequence).
- Reconnect or resume: no duplicates; a resumed run keeps earlier items closed (BR-18).
- Provider cannot report a kind: "not reported by this provider".
- Cap reached: later items not shown, cap notice shown.
- Pod lost or crash: running items closed.
- Legacy runs with no activity rows and no state row: the GET answers 200 with empty lists and every capability `unknown`, `currentTask` null, `RunDto.activity` null (no chip, no list task line); each group reads "No activity reported yet", never a 0 or an error. `unknown` is told apart from `unsupported` (declared by the adapter, "Not reported by this provider").
- Codex: tasks (the plan) and background jobs are `unsupported` (AC3); a goal is the declared current task, not a plan item, so the Tasks group stays "Not reported by this provider". BR-7 and BR-8 use Codex as their example case.
- Claude background tasks of type subagent in `Stop.background_tasks` are ignored; a helper appears once, from its own start and stop signals.

### Tenancy and permission

`GET` activity, its SSE patches, and the run list task and question need `run:read`, project level, tenant from the session, `withOrg` plus `project_id` (ADR-0104, ADR-0110). A lower role without `run:read` gets 403; another org's or project's run gets 404. No new permission or role.

### Lifecycle, compatibility and side effects

- The worker creates rows per run, updates them by upsert, and keeps them with the run (cascade on run delete). No separate retention.
- Existing runs and runs on old runner images have no rows and no state row (no backfill): each group reads "No activity reported yet", never an error. No change to existing state lines; `waitingOn` and `RunStatusEvent` stay as they are (no widening of `waitingOn`).
- The header chip, side panel and run list update live over the run's SSE streams. No ticket comments, no notifications.
- ADR-0105, 0107, 0108, 0110 and 0111 are updated in place in the same change, with `Last verified` refreshed.
- The idle copy changes to say pause (existing copy changed in this feature; both are Agent calls the human confirms at gate A): the run list idle note becomes "Waiting {N}m. Pauses after {X}m unattended" (was "Auto-finish after"), and the side-panel idle note becomes "With nobody attached it pauses after {X} minutes and can be resumed. Close this tab now and it pauses at {endsAt}." X comes from the new `idle.endMinutes` value.
- OpenCode `todowrite` is enabled in the OpenCode plugin's own managed config for every OpenCode run (human decision, recorded in the PR). The principle: an agent is a plugin with standalone code isolated from core, so every agent config, including this one, is the plugin's feature.

### Out of scope

Controlling or stopping subagents from the UI; any dependence on prompts or skills.

## Architecture

Confirmed by the human at planning time.

### Overview

```mermaid
flowchart LR
    subgraph plugin["Agent plugins (plugins/*-agent/runner)"]
        HOOK["hook.mjs + activity.mjs"]
    end
    subgraph runnerimg["Runner image (images/runner)"]
        LINE["agents/activity-line.mjs"]
    end
    HOOK -->|"native signals"| LINE
    LINE -->|"stdout: agentdesk: activity"| PARSER["log-parser (packages/core)"]
    PARSER -->|"parsed activity ops"| SINK["activity-store (apps/worker)"]
    SINK -->|"upsert under withOrg"| DB[("run_activity, run_activity_state (Postgres)")]
    SINK -->|"pg_notify run_status"| API["apps/api (SSE + GET)"]
    API -->|"read under withOrg"| DB
    API -->|"event: activity, run frames"| WEB["apps/web"]
    CONTRACTS["packages/contracts"] --- API
    CONTRACTS --- WEB
    CORE["deriveCurrentTask (packages/core)"] --> API
    SDK["packages/plugin-sdk (AgentRunnerSpec)"] -.-> plugin
    classDef new fill:#dff5e1,stroke:#2e7d32
    classDef changed fill:#fff4d6,stroke:#b26a00
    class HOOK,LINE,SINK,DB,CORE,SDK new
    class PARSER,API,WEB,CONTRACTS changed
```

Layers: contracts, then db, then core (agent-neutral parser and `deriveCurrentTask`), then worker and api, then web. Core, worker, API and web hold no per-agent table or `if provider` branch.

- `packages/contracts`: `activity.ts` schemas, route entry, `RunDto.activity`, `ProjectRunEvent` fields, plugin manifest fields.
- `packages/db`: migrations 0077 and 0078.
- `packages/core`: log parser reads `agentdesk: activity`; `deriveCurrentTask` is a pure function (declared, then delegated, then observed) used by the API.
- `apps/worker`: `createActivitySink` in `activities/activity-store.ts`, called from `followPodLogs` for `parsed.kind === 'activity'`.
- `apps/api`: `GET /api/runs/:runId/activity`, SSE `event: activity`, `RunDto.activity` lateral read, project stream fields.
- `apps/web`: query, mapper, SSE merge, `RunActivity`, `CurrentTaskChip`, run list row.
- Runner: all agent-specific code and config live in `plugins/<id>-agent/` (`src/` host code, `runner/` pod code). `images/runner/agents/<id>/` is removed. `images/runner` keeps only neutral plumbing: entrypoint, `bin/`, `agentdesk-status.mjs`, `agents/endpoint-guard.mjs`, and the new `agents/activity-line.mjs` (knows no CLI).
- Suggested split into PRs of about 5,000 lines or fewer each, in order: A) runner move, SDK spec, build context (no behaviour change); B) leak removal in contracts, core, api, web; C) activity feature. The final split is decided at plan time.

### Data model

Migration: `packages/db/migrations/0077_run_activity.sql` (two tables) and `0078_agents_provider_no_default.sql` (drops the `agents.provider` default `'claude'`).

```mermaid
erDiagram
    RUNS ||--o{ RUN_ACTIVITY : "has items (new)"
    RUNS ||--o| RUN_ACTIVITY_STATE : "has one (new)"
    RUN_ACTIVITY_STATE ||--o{ RUN_ACTIVITY : "rev and caps for"
```

#### run_activity (new; scope: project)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| org_id | uuid | no | none | org index | added | tenant |
| project_id | uuid | no | none | | added | reads filter by it |
| run_id | uuid | no | none | PK part; FK to runs, cascade; index (run_id, rev) | added | |
| kind | text | no | none | PK part; CHECK `task`, `subagent`, `background`, `focus`, `action` | added | `focus` is the agent's single declared current task (id `current`, source `declared`) |
| item_id | text | no | none | PK part; matches `^[A-Za-z0-9._:-]{1,128}$` | added | |
| text | text | no | none | | added | redacted, at most 200 chars |
| status | text | no | none | CHECK mirrors the enum | added | |
| source | text | no | none | CHECK `declared`, `delegated`, `observed` | added | |
| src_seq | bigint | no | none | | added | an op is ignored when its seq is at most this value |
| started_at | timestamptz | yes | none | | added | |
| ended_at | timestamptz | yes | none | | added | |
| rev | bigint | no | none | index (run_id, rev) | added | per-run counter for SSE patches |
| updated_at | timestamptz | no | now() | | added | |

RLS: `org_isolation`, FORCE, GRANT as migration 0019. The observed action is one overwritten row (kind `action`, id `current`); the declared current task carried by `focus` is likewise one row (id `current`, source `declared`). `focus` and `action` sit outside the 100-per-kind cap. Rows cascade with the run. No backfill.

#### run_activity_state (new; scope: project)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| run_id | uuid | no | none | PK; FK to runs, cascade | added | |
| org_id | uuid | no | none | org index | added | |
| project_id | uuid | no | none | | added | |
| rev | bigint | no | 0 | | added | serialises writers |
| capabilities | jsonb | no | none | | added | per kind `reported` or `unsupported` (stored values only; `unknown` is never stored) |
| cap_reached | boolean | no | false | | added | |
| dropped | integer | no | 0 | | added | dropped-payload counter |

RLS: same as `run_activity`.

#### agents (changed; scope: org)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| provider | text | no | none | unchanged | changed (default `'claude'` dropped) | existing rows keep their value |

RLS: unchanged.

### API

| Method | Path | Who may call it | Request | Response | Contract |
| ------ | ---- | --------------- | ------- | -------- | -------- |
| GET | `/api/runs/:runId/activity` | `run:read`, project level, `any`; tenant from the session; 404 out of scope | params `runId` | `AgentActivity` (currentTask, tasks[], subagents[], background[], capabilities, capReached, rev); capability per kind is `reported\|unsupported\|unknown` (`unknown` is derived by the API, never stored, when the run has no `run_activity_state` row: 200 with empty lists and `unknown` for every kind); `ActivityKind` is `task\|subagent\|background\|focus\|action`, capabilities exist only for task, subagent and background, and the focus row is not exposed (`currentTask` is derived) | `routes.runs.activity`; `routeAccess['runs.activity'] = project('run:read','runId')` |
| GET | `/api/runs/:runId/events` (SSE, existing) | unchanged (same access check and 30 s recheck) | unchanged | gains `event: activity` (no `id:`): full snapshot after `status`, then patches of items with `rev` newer than last sent | `RunActivityEvent`; doc comment on `routes.runs.events` lists the frame |
| GET | `/api/runs` list and `/api/runs/:runId` detail (existing) | unchanged | unchanged | `RunDto` gains `activity: {currentTask:{text,source}\|null, activeHelpers:int}\|null` (lateral read of `run_activity`, one run, `project_id` filtered) | `RunDto` |
| GET | project run stream `event: run` (existing) | unchanged | unchanged | `ProjectRunEvent` gains `agentNote`, `activity`, `activityRev`; listener snapshot re-reads under `withOrg`; frame dedup includes them | `ProjectRunEvent` |

Wire line schema `ActivityWireLine` (runner to worker): at most 20 ops per line, at most 8000 base64 chars; `caps` in the first line. No webhook or WebSocket change. `RunStatusEvent` and `waitingOn` stay unchanged.

Naming: every path follows `docs/conventions/backend.md` §12 (one singular document under the run, like the existing `/transcript` and `/log`, no verb, no org id).

### Folder structure

```text
packages/contracts/
└── src/
    ├── schemas/
    │   ├── activity.ts            # A  enums, ActivityItem, AgentActivity, ActivityWireLine, RunActivityEvent, caps
    │   ├── activity.test.ts       # A  schema and cap cases
    │   ├── runs.ts                # M  RunDto.activity
    │   ├── events.ts              # M  ProjectRunEvent fields
    │   ├── env.ts                 # M  generic validators; prefixes from manifests
    │   └── plugins.ts             # M  manifest fields in the plugins DTO
    ├── routes.ts                  # M  runs.activity; events doc comment
    ├── route-access.ts            # M  runs.activity entry
    ├── skill-store.ts             # M  generic validators; folders from manifests
    └── index.ts                   # M  exports

packages/db/
├── src/schema/app.ts              # M  runActivity, runActivityState; agents.provider default removed
├── migrations/
│   ├── 0077_run_activity.sql                 # A  run_activity, run_activity_state, RLS
│   ├── 0078_agents_provider_no_default.sql   # A  drop agents.provider default
│   └── meta/
│       ├── 0077_snapshot.json     # A
│       ├── 0078_snapshot.json     # A
│       └── _journal.json          # M
└── test/
    ├── rls.int.test.ts            # M  insert map for the new tables
    └── tenant-isolation catalog   # M  new tables

packages/plugin-sdk/
└── src/
    ├── runner-spec.ts             # A  AgentRunnerSpec
    ├── runner-spec.test.ts        # A
    ├── agent.ts                   # M  manifest fields skillFolder, reservedEnvPrefixes, terminal, agentPlugins
    ├── skills.ts                  # M  the host passes skill folders to SCM plugins
    ├── testkit/*                  # M  runAgentContractSuite validates runner.json and its files
    └── index.ts                   # M

plugins/<x>-agent/                 # <x> is claude, codex, opencode
├── src/manifest.ts                # M  new manifest fields
├── test/contract.test.ts          # M  manifest fields
└── runner/
    ├── hook.mjs                   # R  from images/runner/agents/<x>/hook.mjs
    ├── transcript.mjs             # R  from images/runner/agents/<x>/transcript.mjs
    ├── commands.sh                # R  from images/runner/agents/<x>/commands.sh
    ├── prepare.sh                 # R  codex, opencode: from images/runner/agents/<x>/prepare.sh; claude: A (onboarding from entrypoint.sh:178-191)
    ├── plugins.sh                 # A  claude only: Claude Code plugin install
    ├── managed-settings.json      # R  claude; managed-config.toml (codex) and managed-config.json (opencode, gains experimental.todo: true) likewise
    ├── runner.json                # A  install pin, config targets, scripts
    ├── activity.mjs               # A  activity mapper and caps
    ├── fake/fake-claude-log.mjs   # R  claude only: from packages/core/src/kube/fake-claude-log.mjs
    └── test/
        ├── activity.test.ts       # A  and fixtures/activity-*: real payloads on the pinned CLI versions
        ├── <x>-{hook,transcript,usage,entrypoint}.test.ts  # R  from images/runner/test/ (the ones that exist per agent)
        ├── fixtures/              # R  from images/runner/test/fixtures/<x>-{hooks,transcript,usage}/
        └── stubs/                 # R  from images/runner/test/stubs/<x>

plugins/{codex,opencode}-agent/test/fixtures/   # R  from packages/core/test/fixtures/agents/{codex,opencode}/*
plugins/{github,gitlab,fake}-scm/src/           # M  skills.ts, store.ts, code.ts take folders from the host
images/runner/agents/{claude,codex,opencode}/   # D  folders removed

images/runner/
├── agents/activity-line.mjs       # A  neutral line builder (cap, seq, base64), with a test
├── install-agents.mjs             # A  installs each CLI from runner.json, with a test
├── Dockerfile                     # M  agent COPY and /etc/* lines; CLI ARG pins removed
├── entrypoint.sh                  # M  kind allowlist from agents/$AGENT/; onboarding and plugin install call the plugin scripts
├── select-plugins.mjs             # M  generic via manifest.agentPlugins
├── settings.json                  # M  moves with claude
└── test/
    ├── dockerfile.test.ts         # M  new layout; drift test reads runner.json pins
    └── entrypoint.test.ts         # M  new layout

scripts/
├── runner-context.mjs             # A  assembles the build context, with a test
├── runner-image.sh                # M  uses the assembled context (line ~89)
├── smoke-app-images.sh            # M  uses the assembled context
└── e2e-local.ts                   # M  only if the fake flag needs wiring
.github/workflows/ci.yml           # M  uses the assembled context (line ~275; human-reviewed)
.agent/skills/create-pr/scripts/pr-gates.sh  # M  uses the assembled context (line ~161; human-reviewed)

packages/core/
└── src/
    ├── kube/
    │   ├── log-parser.ts          # M  activity kind, with log-parser.test.ts
    │   ├── fake-pod.mjs           # M  FAKE_AGENT_RUNNER_DIR, --fake-activity, with fake-pod.test.ts
    │   └── fake-claude-log.mjs    # R  moved to plugins/claude-agent/runner/fake/
    ├── activity/
    │   ├── derive-current-task.ts       # A
    │   └── derive-current-task.test.ts  # A
    ├── plugins/select-plugins.ts  # M  stores from the manifest
    ├── config.ts                  # M  PROVIDER_PLUGINS default derived
    ├── agents/registry.ts         # M  exposes the manifest fields
    └── index.ts                   # M  exports

apps/worker/
└── src/activities/
    ├── activity-store.ts          # A  sink: redact, cap, reduce, notify
    ├── activity-store.int.test.ts # A
    ├── run.activities.impl.ts     # M  dispatch activity lines
    ├── run-status.activity.ts     # M  close running items on paused or final
    └── transcript-store.ts        # M  drop UNCAPPED_TOOLS, trust truncated

apps/api/
├── src/
│   ├── runs/runs.controller.ts, runs.service.ts   # M  GET /api/runs/:runId/activity, RunDto.activity (lateral read)
│   ├── sse/sse.service.ts         # M  event: activity snapshot and patches
│   ├── sse/run-status-listener.ts # M  snapshot re-reads agentNote, activity, activityRev
│   ├── projects/projects.service.ts, skills/skills.service.ts, setup/plugins.service.ts  # M  no literal claude; settings path from the manifest
└── test/run-activity.int.test.ts  # A  allowed, 403, 404, cross-tenant, cross-project, lower role, SSE frame

apps/web/
├── src/
│   ├── features/runs/
│   │   ├── activity.map.ts        # A  with a test
│   │   └── useRunEvents.ts, applyEvents.ts, queries.ts, map.ts, detail.map.ts  # M  with their tests (map.ts: list taskNote and "Pauses after" copy; detail.map.ts: idle.endMinutes)
│   ├── components/
│   │   ├── RunActivity.tsx, RunActivity.stories.tsx          # A
│   │   ├── CurrentTaskChip.tsx, CurrentTaskChip.stories.tsx  # A
│   │   └── RunRow.tsx (+ story), terminalTheme.ts, SecretField.tsx, LiveTerminal.tsx, Terminal.tsx, PluginList.tsx  # M
│   ├── screens/
│   │   ├── RunSidePanel.tsx, RunDetail.tsx, runDetail.stories.tsx, storyIds.ts  # M  activity section, chip, idle note copy
│   │   └── DeskRules.tsx, DeskSetup.tsx, Setup3.tsx, Setup4.tsx, SetupWorkspace.tsx, RunTerminalArea.tsx  # M  generic agent copy
│   ├── features/desk/skillFolders.ts, features/desk/agent.form.ts, features/setup/mutations.ts, features/setup-script/map.ts  # M  defaults from the registry and manifest
│   └── mocks/
│       ├── activity.ts            # A  story view data for the activity states
│       └── dto/runs.ts, types.ts, msw/handlers.ts  # M  activity DTO fixtures and handler, idle.endMinutes (required), and the contract test
└── e2e/
    ├── mock/                      # A  spec: activity states and live patch
    └── local/                     # A  spec: fake pod items appear then close; run list task and question; lower role denied

docs/
├── runbooks/
│   ├── build-an-agent-plugin.md          # A  how to build an agent plugin (SDK standard)
│   ├── recapture-activity-fixtures.md    # A  re-capture activity fixtures when a CLI pin changes (AC9)
│   └── README.md                         # M  index both
└── adr/
    └── 0105-provider-plugins-and-connections.md, 0107-run-sandbox-and-secrets.md, 0108-run-lifecycle.md, 0110-live-view-terminal-sse-transcript.md, 0111-agents-models-prompts-usage.md  # M  rules updated, Last verified refreshed
```

### Third-party libraries

| Library | New or existing | Used for | Approval |
| ------- | --------------- | -------- | -------- |
| zod | existing | schemas | existing |
| drizzle | existing | tables and queries | existing |
| node built-ins | existing | runner scripts, build context | existing |

No new library.

### Services and integrations

| Service | New or existing | How it is used |
| ------- | --------------- | -------------- |
| Postgres | existing | two new tables, one default dropped; `pg_notify('run_status')` reused for live updates |
| Docker image build and CI | existing, changed shape | build context assembled from plugin runner dirs |
| Temporal, Kubernetes (KubeGateway, Job spec), SecretStore | existing, unchanged | none |

### Configuration

| Name | Kind | Added or changed | Where it is set | Default | Used by | Purpose |
| ---- | ---- | ---------------- | --------------- | ------- | ------- | ------- |
| `experimental.todo` | setting | added | `plugins/opencode-agent/runner/managed-config.json` | `true` | OpenCode in the run pod | turns on the todo tool |
| `PROVIDER_PLUGINS` | env var | changed (default derived from `BUILTIN_*`) | `packages/core` config schema | derived | api, worker | list of provider plugins |
| `FAKE_AGENT_RUNNER_DIR` | env var | added | local e2e stack and `fake-pod.mjs` | none (no default path into `images/`) | fake pod | plugin runner dir to load |

No other config change; no new secret.

### Other decisions

- Events: reuse `pg_notify('run_status')` through `notifyRunStatus` inside the activity transaction (payload is only a hint; no second LISTEN connection per replica). Run stream: snapshot then patches by rev. Project stream: re-read gives `activity`, `activityRev`, `agentNote`. On reconnect a new snapshot is sent; `Last-Event-ID` and `after` are untouched.
- Codex capabilities (human, AC3: "plan and background jobs are `unsupported`"): the Codex `activity.mjs` sends `caps` = tasks `unsupported` (no plan or todo list), subagents `reported`, background `unsupported`; subagents show as "Subagent N" with no invented name. "Plan" is the tasks kind, with no separate capability key. `create_goal`/`update_goal` map in the Codex adapter to a `focus` item (id `current`, source `declared`); `deriveCurrentTask` reads the in-progress `task` item or the `focus` item as the declared task. A `focus` item is never listed in the Tasks group. Worker rule, provider-neutral: ops of kind `task`, `subagent` or `background` are dropped (and counted) when that kind's capability is `unsupported`; `focus` and `action` have no capability and are never dropped for that reason. No `if provider` anywhere in the worker, API or web.
- Worker: one `withOrg` transaction per line: lock the state row, apply ops with the `src_seq` guard, redact text with the run's secrets then cap, strip NUL and control characters, enforce caps (drop and count), bump rev, notify. It never writes `run_events` or workflow history. A bad line is dropped, counted, logged with run and org ids and no payload.
- Closing: `setRunStatusTx` (sole status writer, ADR-0108) closes every `running` item in the same transaction when the new status is `paused` or final. The run is parked by the existing unattended timer, which applies only at `idle` or `done` with nobody attached, so a question with a helper still working is parked after the idle end and the items close. No new timer rule, no workflow change, no `patched()` guard.
- Observed action is throttled to one line per 2 s per run at the runner (PreToolUse fires on every tool call). Rows are at most about 300 per run; writes only on change.
- Claude `Stop.background_tasks`: entries of type subagent are ignored; shell entries become background items; the re-capture (AC9) confirms. The background `command` never goes on the wire.
- Runner: `activity.mjs` declares the agent's capabilities in `caps` of its first wire line; seq and id maps persist on the run volume (`AGENTDESK_STATE_DIR`). Hook input is data only, never a shell. Wiring: Claude SubagentStart/Stop and PostToolUse `TaskCreate|TaskUpdate|Agent`; Codex SubagentStart/Stop and `create_goal`/`update_goal`; OpenCode job, todo and tool events.
- Build: `scripts/runner-context.mjs` is used by `.github/workflows/ci.yml`, `scripts/runner-image.sh` and `.agent/skills/create-pr/scripts/pr-gates.sh`. The Dockerfile installs each CLI through `install-agents.mjs` from `runner.json` (version pins and sha256 move out of ARGs); managed configs are copied to `/etc/...` from the `runner.json` target paths.
- Plugin SDK standard: `AgentRunnerSpec` (contents of `runner.json`: CLI install with pinned version and optional sha256 check, managed-config files and target paths, scripts hook, transcript, activity, commands, prepare and optional plugins-install, terminal and skill hints). `AgentManifest` gains host-readable `skillFolder`, `reservedEnvPrefixes`, `terminal`, `agentPlugins {settingsPath, defaultStores}`.
- Leaks removed (from the audit): contracts `AGENT_SKILL_FOLDER` and env prefixes move to the manifest; SCM plugins' hard-coded skill folders become host-passed; core Claude plugin stores and `select-plugins.ts` and api `plugins.service.ts` `SETTINGS_PATH` read `manifest.agentPlugins`; placeholder agent seed and web defaults use the first enabled registry agent, not a literal; web `terminalTheme.ts` opencode remap becomes a manifest `terminal` hint; UI copy naming Claude Code comes from the manifest label; `fake-pod.mjs` loads a plugin runner dir; `fake-claude-log.mjs` and `packages/core/test/fixtures/agents/*` move to the plugins; `PROVIDER_PLUGINS` default derived from `BUILTIN_*`.
- Stays, flagged: `agent-coming-soon.ts` (product catalog), `providerLogos.ts` (design-system assets), fake price records, comments, dev Claude Code scripts in `scripts/`. `packages/core/src/providers/builtin.ts` remains the only core import of plugin packages.
- ADR: no new ADR. Update in place ADR-0105 (plugin runner contract), 0107 (build, managed config paths), 0108 (activity line, closing rule), 0110 (access row, `event: activity`, notify writers), 0111 (agent runner folder owns mapping and config), with `Last verified` refreshed.
- Sensitive paths: runner hooks, worker follow loop, migrations and RLS, image build and CI, skill and env validation in contracts. `review:sensitive`.

## UI and Storybook

Screens and components this changes:

- Run page header (`RunDetail.tsx`): `CurrentTaskChip` (new) in the `PageHeader` meta row after the status badge. States: running ("Working on {task}"), idle with an active helper ("Still on {task}"), hidden otherwise; loading, empty and error omit the chip. Source label Declared, Delegated or Observed.
- Run side panel (`RunSidePanel.tsx`): `RunActivity` (new), an always-open `Section` titled "Activity", after "Run" and before "Time". Shows a Current task line with source label, then Subagents, Tasks and Background groups. States: loading (`Skeleton` rows), empty, error (`Banner` tone err with Retry and requestId), unsupported (per kind), stale, cap-reached, finished (history), partial (kind capability mix renders per group). The observed action is shown as the current-task line, not as a list.
- Run list (`Runs.tsx`, `RunRow.tsx`): optional `taskNote` line rendered above the existing `statusNote`, single line with ellipsis, full text in `title`, plain text. The existing `statusNote` keeps its text. No task known (legacy runs, unsupported provider) shows no `taskNote`.
- Reuse `Section`, `KeyValue`, `Note`, `InlineStatus`, `StatusIcon`, `CountBadge`, `Skeleton`, `Banner`, `Stat`. The chip is styled like `CommandChip` and `InlineStatus` tone `run`. Tokens only; no new color, font or spacing.

User flows:

1. Open a running run: chip and section show a loading skeleton, then data from the GET; SSE patches then update it in place.
2. A task changes: chip text changes and the item moves between statuses, with no reload.
3. A subagent starts or ends: a row appears as running, then closes with its end time.
4. The run ends or pauses: the worker closes running items, the chip is removed, the section stays as history from the GET.
5. A finished run is opened later: GET only, no stream.
6. The stream is reconnecting: cached activity stays, marked stale.
7. The GET fails: an error banner in the section only; the rest of the page is unaffected.
8. A lower role without `run:read` gets the route's existing 403.
9. Run list: a running run shows "Working on {task}"; a run waiting on a helper after the agent stops keeps its task; a run needing the user shows the question, then the task still in progress; once answered, the task shows again.

Copy:

- Section title "Activity". Current task label "Working on" (chip on idle: "Still on"). Source labels "Declared", "Delegated", "Observed". Group titles "Subagents", "Tasks", "Background". Count style "3 subagents, 1 active".
- Codex run: the Tasks and Background groups each show "Not reported by this provider" (never 0, never an empty list) and the Subagents group lists "Subagent {n}" rows; the Current task line sits above the groups and still shows a Codex goal as Declared, independent of the Tasks group. Rendering is driven only by the per-kind `capabilities` from the DTO; web has no provider name check. No new copy or state.
- Unsupported (declared by the provider): "Not reported by this provider". Unknown capability (a run from before this feature): "No activity reported yet" in each group. Reported kind with no items: "None yet". Whole-section empty: "No activity reported yet". Error title "Could not load activity". Stale: "May be out of date while reconnecting". Cap: "More items are not shown". Codex subagents: "Subagent {n}".
- Run list: running -> "Working on {task}"; idle with question and active helper -> "Needs you: {question} (still on {task})"; idle with question only -> "Needs you: {question}"; idle without question and an active helper -> "Still on {task}"; otherwise no `taskNote`. The existing "Waiting on background work" note stays (ADR-0108 `waitingOn` unchanged).
- Idle copy (Agent calls, human confirms at gate A; frontend.md §8): run list idle note "Waiting {N}m. Pauses after {X}m unattended" (was "Waiting {N}m. Auto-finish after {X}m unattended"; N and X calculations unchanged, example "Waiting 3m. Pauses after 30m unattended"). Side-panel "Waiting for you" note "With nobody attached it pauses after {X} minutes and can be resumed. Close this tab now and it pauses at {endsAt}." (was "it ends as succeeded after 30 minutes ... it ends at {endsAt}"); X is `idleEndSeconds` in whole minutes, from the new `RunDetailData.idle.endMinutes` mapped in `detail.map.ts`; `{endsAt}` is the existing `data.idle.endsAt`. Not changed: the `done` row note ("Auto-finish after {X}m unattended"), the second idle Note (`data.idle.slotNote`), the legacy-run copy. The idle note sits under the task line, for example "Needs you: {question} (still on {task})" above "Waiting {N}m. Pauses after {X}m unattended".
- Chip accessible name: "Working on: {task} ({source})" or "Still on: {task} ({source})".

Layout and accessibility: desktop chip truncates with an ellipsis (max-width token) and wraps below facts on narrow screens. On phone the section lives in the Details view with the rest of the side panel. No new rail item. Status is glyph plus text, never color alone; lists are `ul/li`; names render as plain text (no HTML, no links), long text truncated with the full text in `title`; no per-event aria-live announcements (at most one polite `role="status"` on the count line); Retry is a real button.

Data on screen: new `runsQueries.activity` in `features/runs/queries.ts` (key starts `['org', orgSlug, ...]`); a pure mapper in `features/runs/map.ts` with a unit test and `now` passed in; times through `useNow()`; SSE patches applied with `setQueryData` in `applyEvents.ts`, deduped by rev; no refetch per event. The chip and list first paint read `RunDto.activity`; web renders `currentTask` from the DTO and derives nothing (`deriveCurrentTask` lives in core). Read-only, no forms, no role-specific controls (the API is the authority).

What the drawn stories show (approved as drawn at gate P2, except the legacy stories `RunActivity#Legacy` and `Screens/Run detail#RunActivityLegacy`, which were redrawn after the approval to read "No activity reported yet" in each group and are not yet approved):

- `RunActivity`: the Current task line (label "Current task" with the source label) shows only while the run is live, above the groups. Groups are Subagents, Tasks, Background. A supported group with no items shows "None yet" (BR-21). A group the provider does not report shows "Not reported by this provider". The whole-section empty state "No activity reported yet" shows only when there is no current task and every kind is supported and empty. The count "N subagents, M active" shows on the Subagents group only (a `role="status"` line), not on Tasks or Background. Each item row shows a glyph, the plain-text name (full text in `title`), a status word (Running, Completed, Failed, Cancelled) and times: "since 14:06" while running, "14:06 to 14:08" when closed. Loading shows four skeleton lines. The error state is a `Banner` tone err titled "Could not load activity" with a Retry button, and the body reads "{message} Request {id}". Stale puts the note "May be out of date while reconnecting" above the groups; cap-reached puts "More items are not shown" below them.
- `CurrentTaskChip`: lead "Working on" or "Still on", the plain text truncated, and the source label (Declared, Delegated, Observed); the accessible name is "{lead}: {text} ({source})".
- `RunRow`: an optional `taskNote` line above the status note, single line with ellipsis and full text in `title`. "Working on {task}" and "Needs you: {question}" are fixture strings in the drawing; the real mapper is not drawn. The drawn idle note reads "Waiting {N}m. Pauses after {X}m unattended".
- Run detail: the Activity section and header chip in each state above, the Codex run (Tasks and Background unsupported, "Subagent N"), a legacy run (every kind `unknown`, each group reads "No activity reported yet"), idle with a helper ("Still on"), a finished run, and the idle run variants with the side-panel idle note "With nobody attached it pauses after {X} minutes and can be resumed. Close this tab now and it pauses at {endsAt}." The phone Details variant of the run page is not drawn.
- Runs screen: rows with task lines, and a long task text.
- Story view data is in `apps/web/src/mocks/activity.ts` (a new file, the plain view the mapper gives the screen); the DTO fixtures parsed with the contracts schema stay in `apps/web/src/mocks/dto/runs.ts`.
- Drawn shortcuts that promotion must fix: the run list task line uses inline token styles, and promotion needs a real CSS class; `idle.endMinutes` is optional in the drawing with 30 as the fallback, and promotion makes it required and reads it from `idleEndSeconds`.

Next stories: `apps/web/design/next-stories/run-agent-activity/`: Next/run-agent-activity/Components/CurrentTaskChip#Declared, #Delegated, #Observed, #IdleWithHelper, #LongText; Components/RunActivity#Running, #Legacy, #Loading, #Empty, #ErrorState, #Unsupported, #TasksUnsupported, #Stale, #CapReached, #Finished, #LongText, #Observed, #CodexSubagentN; Components/RunRow#RunningTask, #BackgroundWaitWithTask, #NeedsYouQuestionWithTask, #NeedsYouQuestionOnly, #IdleStillOn, #TaskLongText, #IdleWithActions, #EveryStatus; Screens/Run detail#RunActivityRunning, #RunActivityDelegated, #RunActivityObserved, #RunActivityLoading, #RunActivityError, #RunActivityEmpty, #RunActivityStale, #RunActivityCapReached, #RunActivityLongText, #RunActivityCodex, #RunActivityLegacy, #RunActivityIdleWithHelper, #RunActivityFinished, #RunIdle, #RunIdleReadOnly, #RunIdleActionPending, #RunIdleSideExpanded, #RunIdlePhoneDetails; Screens/Runs#RunsWithTasks, #RunsTaskLongText.

**Blocker: stories first.** The plan's first task promotes the next stories into `apps/web/src`; before it is done, no task that implements this UI in `apps/web/src/{app,features}` or wires it to data starts. No UI implementation work begins until that is done.

## Testing

Confirmed by the human at planning time.

| Rule | Behaviour | Layer | Where the test lives | E2E env |
| ---- | --------- | ----- | -------------------- | ------- |
| BR-1 | Chip shows declared task | unit, component, e2e | `apps/web/src/features/runs/map.test.ts`; `apps/web/e2e/mock/` run activity spec | mock |
| BR-2 | Chip shows running subagents' descriptions as delegated | unit, component | `apps/web/src/features/runs/map.test.ts` | — |
| BR-3 | Chip shows latest tool action as observed | unit, component, e2e | `apps/web/src/features/runs/map.test.ts`; mock run activity spec | mock |
| BR-4 | No chip when done, paused, final, or idle without an active helper | unit, component | `apps/web/src/features/runs/map.test.ts` | — |
| BR-5 | Subagent total and active counts | unit, component, e2e | `map.test.ts`; `RunActivity.stories.tsx`; `apps/web/e2e/local/` run activity spec | local |
| BR-6 | Items listed with text, status, times | unit, component, e2e | `map.test.ts`; `RunActivity.stories.tsx`; local run activity spec | local |
| BR-7 | Unsupported kind shows "not reported", never 0 | contract, unit, story | `packages/contracts` schema test; plugin `runner/test` hook tests; `map.test.ts`; stories | — |
| BR-8 | "Subagent N" with no name (Codex) | unit | `plugins/codex-agent/runner/test`; `map.test.ts`; `CodexSubagentN` story | — |
| BR-9 | Pod exit, session end or pause closes running items; Stop alone closes nothing | integration, e2e | `apps/worker/test` (`setRunStatusTx` paused and each final status close in the same tx; running status leaves them; resume keeps old items closed); plugin runner hook tests per CLI (Stop emits no close op for any kind, observed action included); local run activity spec | local |
| BR-10 | Reload and finished run show the same items | integration, unit, e2e | `apps/api/test/run-activity.int.test.ts`; web route test; local run activity spec | local |
| BR-11 | Loading, empty, error states | component/story, e2e | `RunActivity.stories.tsx`; component tests; mock run activity spec | mock |
| BR-12 | Cap-reached notice, item 101 of a kind dropped | integration, story | `apps/worker/test` (capReached true, dropped counted); `CapReached` story | — |
| BR-13 | Stale marker while the stream reconnects (no timer) | component/story, e2e | `apps/web/src/features/runs/realtime.test.ts` (FakeEventSource close); `Stale` story; mock run activity spec | mock |
| BR-14 | Redacted, plain text, cut at 200 chars with ellipsis | integration, unit | `apps/worker/test` (redact, truncate, NUL strip); web test asserting a text node, no markup | — |
| BR-15 | Live panel and chip change without reload | unit, e2e | `apps/web/src/features/runs/applyEvents.test.ts`; mock spec (FakeEventSource push); local spec | mock |
| BR-16 | Duplicate or replayed update shows each item once | integration, unit | `apps/worker/test` (replay, out-of-order seq); `applyEvents.test.ts` dedup | — |
| BR-17 | Malformed line dropped, run continues | unit, integration | plugin `runner/test` hook tests; `packages/core/test/kube/log-parser.test.ts`; `apps/worker/test` (dropped counter) | — |
| BR-18 | Resume keeps earlier items closed, adds new | integration | `apps/worker/test` (resume, `src_seq` reset) | — |
| BR-19 | No `run:read` gets 403 | integration, e2e | `apps/api/test/run-activity.int.test.ts` (real guard, `withOrg`); `apps/web/e2e/local/` role case (modelled on `rbac-denials.spec.ts`) | local |
| BR-20 | Other project or org gets 404; admin of P1 gets nothing of P2 | integration, e2e | `apps/api/test/run-activity.int.test.ts`; `apps/web/e2e/local/` role case | local |
| BR-21 | Supported kind with no items shows empty list, not "not reported" | unit, story | `map.test.ts`; stories | — |
| BR-22 | Legacy run shows "No activity reported yet" in each group (capability `unknown`); an `unsupported` kind keeps "Not reported by this provider" | contract, integration, unit, component/story, e2e | `packages/contracts` tests (`unknown` accepted, never stored); `apps/api/test/run-activity.int.test.ts` and `runs.int.test.ts` (no rows and no state row: 200, empty lists, `unknown`, `RunDto.activity` null; a run whose runner sent `unsupported` returns `unsupported`); `packages/db/test/migrate.int.test.ts` (0077 backfills nothing); `map.test.ts` `it.each` over the three values per kind; `RunActivity#Legacy` story; mock run activity spec (legacy run vs Codex-like run); local run activity spec (finished run reload) | mock |
| BR-23 | OpenCode todos appear as declared tasks; todo tool enabled | unit | `plugins/opencode-agent/runner/test` (todowrite fixture and managed-config test) | — |
| BR-24 | Run stays Running with the task on the list after Stop while a helper works | unit, integration, e2e | plugin `runner/test` (Stop with a running helper keeps it running); `apps/worker/test` (Stop does not close subagent or declared task); local spec with `--fake-activity-background` | local |
| BR-25 | List shows "Needs you: Q" plus "(still on ABC)" with a helper; chip "Still on" | unit, integration, e2e | `map.test.ts` (`it.each`); `RunRow.stories.tsx`; `apps/web/e2e/mock/run-list-activity.spec.ts`; local spec (needs_input with a helper running) | local |
| BR-26 | After answer the task shows again, question gone | unit | `map.test.ts` | — |
| BR-27 | List task is plain, redacted, cut | unit | `map.test.ts` (long and markup text); worker redaction test | — |
| BR-28 | List task and question need `run:read` | integration, e2e | `apps/api/test/runs.int.test.ts` (list matrix: 403, 404, cross-org, cross-project); local role case | local |
| BR-29 | No task or question leaves the existing note unchanged (idle note reads "Waiting {N}m. Pauses after {X}m unattended") | unit | `map.test.ts` | — |
| BR-30 | Idle without question and active helper shows "Still on <task>" | unit | `map.test.ts` | — |
| — | Idle copy: run list `statusNote` and side-panel idle note read X from `idleEndSeconds` (`idle.endMinutes`) | unit | `apps/web/src/features/runs/map.test.ts`, `detail.map.ts` test, `runDetail.test.tsx` | — |
| BR-31 | Codex run: Tasks and Background show "Not reported by this provider", Subagents "Subagent N", goal shown as the declared current task with no item in the Tasks group | unit, integration, component/story, e2e | `plugins/codex-agent/runner/test` (goal hook test: one `focus` item id `current` source `declared`, no `task` op, first line caps tasks and background `unsupported`, subagents `reported`; fixture from 0.172.0; a plan or background payload is dropped and counted); `apps/worker/test` (Codex-fixture run through the sink: `tasks[]` empty, `currentTask` from the goal; unsupported kinds stored and returned by GET, run unaffected); `map.test.ts`; `RunActivity.stories.tsx` "Codex: tasks and background unsupported, subagents N"; mock run activity spec (Codex-like run: tasks and background unsupported, goal in the chip, no item in the Tasks list) | mock |
| — | Contract caps pinned (100 items, 200 chars, 20 ops, 8000 chars, id regex); `ActivityKind` accepts `focus` and `action`; capability only for task, subagent, background; `AgentActivity` has `currentTask` and no focus row; `focus` and `action` are one row each outside the 100-per-kind cap | contract | `packages/contracts` schema tests | — |
| — | `deriveCurrentTask` also reads an in-progress `focus` item as the declared task (precedence per the rule in Architecture, pinned in the test) | unit | `packages/core/test` | — |
| — | Worker drops (and counts) ops of kind task, subagent or background when that kind is `unsupported`; never drops `focus` or `action` for that reason; no `if provider` branch (isolation guard) | integration | `apps/worker/test` | — |
| — | `run_activity` kind CHECK includes `focus` (insert accepted, unknown kind rejected) | integration | `packages/db/test/migrate.int.test.ts` | — |
| — | `deriveCurrentTask` order declared, delegated, observed | unit | `packages/core/test` | — |
| — | Observed action throttle (1 line per 2 s, injected clock); seq persists on the run volume across resume | unit | plugin `runner/test` | — |
| — | `activity-line.mjs` neutral helper | unit | `images/runner/test` | — |
| — | `run_activity` and `run_activity_state` RLS, constraints, existing runs; rev monotonic and concurrent lines serialised | integration | `packages/db/test/rls.int.test.ts`, `tenant-isolation-catalog.int.test.ts`, `migrate.int.test.ts`; `apps/worker/test` | — |
| — | 0078 drops `agents.provider` default; existing rows keep value; placeholder seed uses first enabled registry agent | integration | `packages/db/test/migrate.int.test.ts`; `apps/api` `projects.service` int test | — |
| — | SSE initial snapshot then patches with rev newer than last; project stream frame on activity write, none on duplicate rev | integration | `apps/api/test/sse.int.test.ts` | — |
| — | `RunDto.activity` and `ProjectRunEvent` contracts; null for legacy runs | contract, integration | `packages/contracts` tests; `expectContract` in `apps/api/test/runs.int.test.ts`; `applyEvents.test.ts` | — |
| — | Fixture drift: fixture README versions match the `runner.json` pins | unit | plugin `runner/test` drift test | — |
| — | Plugin standard: runner layout, malformed payload exits 0, wire lines parse, seq monotonic and replay idempotent, state only in `AGENTDESK_STATE_DIR`; sample plugin follows the doc | unit | `packages/plugin-sdk` testkit `runAgentRunnerContractSuite`, run by each plugin | — |
| — | Isolation guard: core and web do not reference `images/runner/agents/` or the leak literals this change moves | unit | scripts or core test | — |
| — | Build context, `install-agents.mjs` (no network, stub npm), entrypoint allowlist, `runner-image.sh` hash, dockerfile tests | unit | `scripts` and `images/runner/test` | — |
| — | Moved leaks: manifest skill folders, reserved env prefixes, terminal hint, `PROVIDER_PLUGINS` default, transcript `truncated` from adapter, `fake-pod.mjs` with `FAKE_AGENT_RUNNER_DIR` | unit, integration | `skill-store.test.ts`, env schema test, `terminalTheme` test, core config test, worker transcript-store test, `fake-pod.test.ts`, SCM plugin skills tests | — |

### Not provable by e2e

- BR-2, BR-4, BR-21, BR-26, BR-27, BR-29, BR-30: pure display rules over the DTO, proven by mapper unit tests and stories; the e2e specs cover BR-1, BR-3 and the list cases.
- BR-7, BR-8, BR-23: depend on what each CLI reports; proven by runner hook tests on recorded fixtures (real CLIs are never run in tests).
- BR-12 (cap), BR-14 (redaction), BR-16 (replay), BR-17 (malformed line), BR-18 (resume reducer): worker reducer behaviour, proven by worker integration tests with Testcontainers and an injected clock.
- Plugin move, SDK standard, build context: no user-visible behaviour; proven by contract suites and build tests.

### Fakes and fixtures

- Existing: `FakeKubeGateway`, `fake-pod.mjs`, `FakeEventSource`, stub CLIs.
- New: `fake-pod.mjs` flags `--fake-activity` (tasks, subagents and background upserts, closing at turn end) and `--fake-activity-background` (a helper outliving the main agent Stop), modelled on `--fake-usage`; `FAKE_AGENT_RUNNER_DIR`.
- New: per-CLI fixtures under `plugins/<id>-agent/runner/test/fixtures/<cli>-activity/`, recorded from the pinned versions (Claude 2.1.323, Codex 0.172.0, OpenCode 2.4.4), scrubbed per `testing.md` §3, each with a README naming source version and capture date. Recording is done by hand once with installed CLIs and credentials and committed; never in tests.
- New: `AgentActivity` DTO fixtures in `apps/web/src/mocks/dto/runs.ts` parsed with the contracts schema (covered by `mocks/msw/contract.test.ts`), an MSW handler for the new GET, and scenarios for loading, empty, error, unsupported, stale and cap-reached shared by stories and mock e2e.
- No local e2e seed beyond the fake pod flags.

### Security tests

- API integration (`apps/api/test/run-activity.int.test.ts` and the run list tests): GET activity, SSE patch and list fields cover allowed (`run:read`), 403 without `run:read`, 404 for another project's run, cross-org 404, project admin on P1 gets nothing of P2; real guard and `withOrg`, no mocked access check.
- DB: `run_activity` and `run_activity_state` in `rls.int.test.ts` insert map and `tenant-isolation-catalog.int.test.ts`; org A cannot read or write org B's rows as `agentdesk_app`.
- Redaction: a secret in a task text, description or command is redacted before storage and cut; SQL-, shell- or HTML-looking text is stored and rendered as plain text.
- Malformed or oversized payloads from the pod are dropped and counted, never throw.
- Role e2e: a lower role (no `run:read`) gets 403 on the GET and no activity in the UI.

### Coverage risks

- Moved runner `.mjs` code: plugin vitest coverage `include` is `src/**`, so runner code outside `src` is not gated, and `images/runner` was not gated either. Narrowing or widening a coverage config is forbidden; the placement of runner code and tests so tests run in the plugin package is a plan decision, and a baseline drop needs a `## Coverage exceptions` note.
- New reducer, parser and hook code needs 80% on changed lines: table-driven `it.each` over fixtures, with a named case for each branch (unknown payload, empty-type `SubagentStop`, task-notification prompt, async order).
- Core and contracts floors (80/70) must hold after fixtures move out of core tests.
- Sensitive groups: tenancy (`withOrg` untouched) and run-sandbox globs; check `coverage-thresholds.json` globs when the plan is written. No threshold change.
- Determinism: image build and entrypoint tests must not hit npm network; tests pick their own seq values and use injected clocks; local e2e waits with `expect.poll`; each case uses a fresh org and project and cancels runs in `afterEach`.

## Agent calls

- Agent call: `deriveCurrentTask` is a pure function in `packages/core`, used by the API (architecture: web derives nothing, one rule).
- Agent call: caps are 100 items per kind per run, item text 200 characters, 20 ops per line, wire line at most 8000 base64 chars (architecture and business: one set of limits).
- Agent call: capability `unknown` is derived by the API when a run has no `run_activity_state` row, never stored; stored capabilities stay `reported|unsupported`; the UI picks the copy by capability (architecture: the human chose "No activity reported yet" for legacy runs and "Not reported by this provider" for providers that cannot report a kind, so the contract must tell them apart with no provider or date logic).
- Agent call: a second table `run_activity_state` and `project_id` on both tables (architecture: rev counter and capabilities are per run; reads filter by project).
- Agent call: a main-agent Stop closes nothing; items close on their own end event, pod exit, session end or pause; the UI hides the observed action by run status (business and architecture: one close rule, run status decides what is current).
- Agent call: a declared task with nothing running and no question at Stop stays open and shows on the run list only while the run is `running` (business: the declared status is the agent's own, we do not guess).
- Agent call: Claude `Stop.background_tasks` subagent entries are ignored, shell entries become background items (architecture: the repo fixture has no id or description for subagent entries; the AC9 re-capture confirms).
- Agent call: stale means the stream is reconnecting only, no silence timer (business and ui-ux: a long tool call legitimately emits nothing).
- Agent call: header chip shows when `running`, or `idle` with an active helper and a current task (business: matches the human's samples).
- Agent call: goals travel in a provider-neutral `focus` kind (id `current`, source `declared`), outside the 100-per-kind cap, with no capability flag (architecture: no provider exception is needed in the worker, API or web; the kind is open to any agent).
- Agent call: the worker drops ops of kind task, subagent or background when that kind's capability is `unsupported` and never drops `focus` or `action` for that reason (architecture: one provider-neutral rule).
- Agent call: for Codex, "plan" means the tasks kind with no separate capability key, and a goal is the declared current task, not a plan item, so Tasks stays `unsupported` (business and architecture: AC3 maps goals to the declared task only and calls the plan unsupported).
- Agent call: "None yet" shows in a supported group with no items; BR-21 says an empty list, the wording is the drawing's (drawn at gate P2, approved as drawn).
- Agent call: the whole-section empty state "No activity reported yet" shows only when there is no current task and every kind is supported and empty (drawn at gate P2, approved as drawn).
- Agent call: the "N subagents, M active" count shows on the Subagents group only (drawn at gate P2, approved as drawn).
- Agent call: item rows show a status word and times ("since 14:06" or "14:06 to 14:08"); the layout and time format are the drawing's (drawn at gate P2, approved as drawn).
- Agent call: the Retry banner reads "{message} Request {id}" (drawn at gate P2, approved as drawn).
- Agent call: loading shows four skeleton lines (drawn at gate P2, approved as drawn).
- Agent call: the run list task line uses inline token styles in the drawing; promotion needs a real class (drawn at gate P2, approved as drawn).
- Agent call: story view data is in the new `apps/web/src/mocks/activity.ts`; DTO fixtures stay in `mocks/dto/runs.ts` (drawn at gate P2, approved as drawn).
- Agent call: `idle.endMinutes` is optional in the drawing with 30 as the fallback; promotion makes it required and reads it from `idleEndSeconds` (drawn at gate P2, approved as drawn).
- Agent call: "Working on {task}" and "Needs you: {question}" are fixture strings in the drawing; the real mapper is not drawn (drawn at gate P2, approved as drawn).
- Agent call: the phone Details variant of the run page is not drawn (drawn at gate P2, approved as drawn).
- Agent call: `RunActivity` is an always-open `Section`, not collapsible (ui-ux: activity is the live signal; avoids toggle state).
- Agent call: `RunRow` gets an optional `taskNote` line above `statusNote`; existing note text is not rewritten except the idle wording (next two calls) (ui-ux: smallest change to the row).
- Agent call: cap notice reads "More items are not shown" (ui-ux: the contract carries only a `capReached` flag, no total).
- Agent call: reuse `pg_notify('run_status')` for live updates, no second LISTEN connection (architecture: payload is only a hint).
- Agent call: observed action throttled to one line per 2 s per run (architecture: PreToolUse fires on every tool call).
- Agent call: `transcript-store.ts` drops `UNCAPPED_TOOLS` and adapters set `truncated` exactly (architecture).
- Agent call: build context assembled by `scripts/runner-context.mjs` (architecture: one source for CI, image hash and PR gates).
- Agent call: leak removals listed under Architecture, "Other decisions", come from the audit and were checked against code (architecture).
- Agent call: the human's "agent images" answer applies to all three agents (claude-agent, codex-agent, opencode-agent), not only OpenCode (answers.md: the answer says "the agent images").
- Agent call: "all in this ticket" is read as every leak in the audit moves in this change, plus an agent-plugin standard in the SDK (answers.md).
- Agent call: the plan may split the work into several PRs if it runs past the 5,000-line guideline, decided at plan time (answers.md).
- Agent call: the run list is in this ticket, because the human's samples ask for it (answers.md).
- Agent call: a task stays on the run list while a helper still runs after the main agent stops, so the requirement's AC5 rule "close running items at Stop" no longer applies to that case (answers.md).
- Agent call: the pause question keeps today's behaviour (when nobody answers, the run pauses and any helper stops) (answers.md, gate AR).
- Agent call: the run list idle note changes from "Waiting {N}m. Auto-finish after {X}m unattended" to "Waiting {N}m. Pauses after {X}m unattended" (ui-ux: when the unattended time passes the run pauses and can be resumed, it does not finish; human confirms at gate A).
- Agent call: the side-panel idle note changes to "With nobody attached it pauses after {X} minutes and can be resumed. Close this tab now and it pauses at {endsAt}.", with X from the new `idle.endMinutes` instead of a hardcoded 30 (ui-ux: same reason, and consistent with the list note; human confirms at gate A).
- Agent call: an isolation guard unit test, a sample plugin in the SDK test, and a fixture drift test (testing: cheap regression guards for the plugin move and AC9 stability).
- Agent call: `runAgentRunnerContractSuite` is added next to the existing `runAgentContractSuite` in the testkit (testing: same testkit, two checks).
- Agent call: one mock e2e spec and one local e2e spec, plus the list specs (testing: AC12 asks for these).

## Open questions

None.

## E2E requirements

These rules are requirements. Each is what a user can see at the UI (run header chip, `RunActivity` side panel, run list row); the feature is done when every case below passes as an e2e spec. Derived from this spec's business rules, not from the code.

### Rules

| Id    | Category            | Rule                                                                                                                                                                                                                                            | Source                           |
| ----- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| BR-1  | conditional-display | When a live run has an in-progress declared task, a member sees the header chip with that task text labeled "declared".                                                                                                                         | spec ## Business rules > Rules   |
| BR-2  | conditional-display | When no declared task is in progress and subagents are running, a member sees the chip with the running subagents' descriptions labeled "delegated".                                                                                            | spec ## Business rules > Rules   |
| BR-3  | conditional-display | When there is neither, a member sees the chip with the latest tool action labeled "observed".                                                                                                                                                   | spec ## Business rules > Rules   |
| BR-4  | conditional-display | When the run is `done`, paused or final, or is `idle` with no active helper, a member sees no header chip.                                                                                                                                      | spec ## Business rules > Rules   |
| BR-5  | calculation         | When a run has subagents, a member sees in the side panel how many exist and how many are active.                                                                                                                                               | spec ## Business rules > Rules   |
| BR-6  | conditional-display | When a run has tasks, subagents or background jobs, a member sees each item in its list with text, status and times.                                                                                                                            | spec ## Business rules > Rules   |
| BR-7  | feedback-state      | When the provider cannot report a kind, a member sees "not reported by this provider" for it, never "0".                                                                                                                                        | spec ## Business rules > Rules   |
| BR-8  | conditional-display | When a provider gives no subagent name, a member sees "Subagent N", not an invented name.                                                                                                                                                       | spec ## Business rules > Rules   |
| BR-9  | state-transition    | When the pod exits, the session ends or the run is paused while items are running, a member sees those items closed. A main-agent Stop alone closes nothing.                                                                                    | spec ## Business rules > Rules   |
| BR-10 | persistence         | When a member reloads the page or opens a finished run, the activity shows the same items as it did live.                                                                                                                                       | spec ## Business rules > Rules   |
| BR-11 | feedback-state      | While activity loads, when it is empty, and when loading fails, a member sees a loading, an empty and an error state.                                                                                                                           | spec ## Business rules > Rules   |
| BR-12 | limit               | When a run reaches the item cap, a member sees a cap-reached notice and no further items.                                                                                                                                                       | spec ## Business rules > Rules   |
| BR-13 | feedback-state      | When the live stream is reconnecting, a member sees the activity kept but marked "May be out of date while reconnecting".                                                                                                                       | spec ## Business rules > Rules   |
| BR-14 | validation          | When an item text holds markup, a link, a secret value or is over 200 characters, a member sees it as plain text, redacted and cut with an ellipsis.                                                                                            | spec ## Business rules > Rules   |
| BR-15 | side-effect         | When the agent starts or finishes a subagent or task, a member with the page open sees the panel and chip change without reloading.                                                                                                             | spec ## Business rules > Rules   |
| BR-16 | persistence         | When the same activity update arrives twice, or the stream reconnects, a member sees each item once.                                                                                                                                            | spec ## Business rules > Rules   |
| BR-17 | validation          | When the runner sends a malformed activity line, the run continues and the member sees no change.                                                                                                                                               | spec ## Business rules > Rules   |
| BR-18 | persistence         | When a paused run is resumed, a member still sees the earlier items, closed, and new ones added.                                                                                                                                                | spec ## Business rules > Rules   |
| BR-19 | permission          | When a member without `run:read` requests a run's activity, the request is refused (403).                                                                                                                                                       | spec ## Business rules > Rules   |
| BR-20 | permission          | When a member asks for a run in another project or org that they cannot reach, the answer is 404, same as a missing run; an admin of one project gets nothing from another.                                                                     | spec ## Business rules > Rules   |
| BR-21 | conditional-display | When an agent never reports tasks but the provider supports them, a member sees an empty task list, not "not reported".                                                                                                                         | spec ## Business rules > Rules   |
| BR-22 | conditional-display | When a run predates this feature, a member sees "No activity reported yet" in each group, not an error or 0 (human decision; a provider that cannot report a kind keeps "Not reported by this provider", BR-7).                                                 | spec ## Business rules > Rules   |
| BR-23 | conditional-display | When an OpenCode run's agent writes todos (the todo tool is on for every OpenCode run), a member sees them as declared tasks.                                                                                                                   | spec ## Business rules > Rules   |
| BR-24 | conditional-display | When the main agent stops while a helper still works on task ABC, a member sees the run still Running with "ABC" on the run list and the run page.                                                                                              | spec ## Business rules > Rules   |
| BR-25 | conditional-display | When the agent asks a question, a member sees "Needs you: <question>" on the run list; if a helper is still active it adds " (still on <task>)", and the run page chip reads "Still on <task>". Question only: no chip, no suffix.              | spec ## Business rules > Rules   |
| BR-26 | conditional-display | When the member answers and the run goes back to running, a member sees the current task again on the run list and the question gone.                                                                                                           | spec ## Business rules > Rules   |
| BR-27 | conditional-display | When a run shows a current task on the run list, a member sees it as plain, redacted text cut to a short length.                                                                                                                                | spec ## Business rules > Rules   |
| BR-28 | permission          | The run list task and question are visible only to members with `run:read` on the project, same as the list (BR-19, BR-20 apply).                                                                                                               | spec ## Business rules > Rules   |
| BR-29 | conditional-display | When the run list has no task or question for a run, a member sees the existing note (for example "Waiting 5m...", "Waiting on background work") unchanged.                                                                                     | spec ## Business rules > Rules   |
| BR-30 | conditional-display | When the run is idle without a question and a helper is still active, a member sees "Still on <task>" on the run list.                                                                                                                          | spec ## Business rules > Rules   |
| BR-31 | feedback-state      | When a member opens a Codex run, the Tasks group (the plan) and the Background group each show "Not reported by this provider", never "0"; Subagents are shown as "Subagent N". A Codex goal (`create_goal`/`update_goal`) shows as the current declared task (header chip, run list row, Current task line), not as an item in the Tasks group. | spec ## Business rules > Rules   |

### Test cases

#### BR-1: Declared task chip

| Case   | Type     | Env  | Given                                                                                 | Steps                                                                    | Expected                                                                                                              |
| ------ | -------- | ---- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| TC-1.1 | positive | mock | A `running` run whose activity has one in-progress declared task "Write tests"        | 1. Open the run page.                                                    | The header chip reads "Working on Write tests" with the label "Declared"; its accessible name is "Working on: Write tests (Declared)". |
| TC-1.2 | state    | mock | The run from TC-1.1, page open, stream live                                           | 1. The stream pushes the task as completed, with nothing else running.   | The chip no longer shows "Write tests" with the label "Declared".                                                     |

#### BR-2: Delegated chip

Not e2e: pure display rule over the DTO; proved by mapper unit tests and stories (spec ## Testing).

#### BR-3: Observed action chip

| Case   | Type     | Env  | Given                                                                                                  | Steps                 | Expected                                                                                  |
| ------ | -------- | ---- | ------------------------------------------------------------------------------------------------------ | --------------------- | ----------------------------------------------------------------------------------------- |
| TC-3.1 | positive | mock | A `running` run with no declared task, no running subagent, and a latest tool action "Reading README"  | 1. Open the run page. | The chip reads "Working on Reading README" with the label "Observed".                      |
| TC-3.2 | negative | mock | A `running` run with an in-progress declared task "Write tests" and a latest tool action "Reading README" | 1. Open the run page. | The chip shows "Write tests" labeled "Declared"; the text "Reading README" is not in the chip and no "Observed" label shows. |

#### BR-4: No chip when not live

Not e2e: pure display rule over the DTO; proved by mapper unit tests and stories (spec ## Testing).

#### BR-5: Subagent counts

| Case   | Type     | Env   | Given                                                                                                  | Steps                                                                                         | Expected                                                                                      |
| ------ | -------- | ----- | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| TC-5.1 | positive | local | Stack up; a run on the fake pod with `--fake-activity` that starts 3 subagents, 2 of which end, 1 still running | 1. Open the run page. 2. Read the Subagents group in the "Activity" section.                  | The Subagents group shows "3 subagents, 1 active".                                            |
| TC-5.2 | boundary | local | The same run after the last subagent ends                                                              | 1. Keep the page open until the last subagent ends.                                           | The Subagents group shows "3 subagents, 0 active".                                            |
| TC-5.3 | boundary | local | A fake-pod run with `--fake-activity` variant that starts no subagent (provider supports subagents)    | 1. Open the run page.                                                                         | The Subagents group shows "None yet" and no count line.                                       |

#### BR-6: Items with text, status, times

| Case   | Type     | Env   | Given                                                                                                  | Steps                                                       | Expected                                                                                                                                                  |
| ------ | -------- | ----- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-6.1 | positive | local | Stack up; a fake-pod run with `--fake-activity` that has one running task, one completed subagent and one running background job | 1. Open the run page. 2. Read the Tasks, Subagents and Background groups. | Each item is a row with its plain text, a status word (Running, Completed, Failed or Cancelled) and times: "since HH:MM" for the running ones, "HH:MM to HH:MM" for the completed one. |
| TC-6.2 | negative | local | A fake-pod run whose Tasks group has no items but the provider supports tasks                          | 1. Open the run page.                                       | The Tasks group shows "None yet", not a list row and not "0".                                                                                             |

#### BR-7: Unsupported kind shown as not reported

Not e2e: depends on what each CLI reports; proved by runner hook tests on recorded fixtures (spec ## Testing). The UI side is covered by BR-31 and BR-22.

#### BR-8: Subagent N naming

Not e2e: depends on what each CLI reports; proved by runner hook tests on recorded fixtures (spec ## Testing). The UI side is covered by TC-31.1.

#### BR-9: Items close on their own end, pod exit, session end or pause

| Case   | Type     | Env   | Given                                                                                                              | Steps                                                                                   | Expected                                                                                                      |
| ------ | -------- | ----- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| TC-9.1 | positive | local | Stack up; a fake-pod run with `--fake-activity` (items close at turn end) with a running task and subagent         | 1. Open the run page. 2. Wait until the run ends.                                       | No item in any group reads Running; each shows a closed status word and an "HH:MM to HH:MM" time range.       |
| TC-9.2 | state    | local | A fake-pod run with `--fake-activity-background`: the main agent stops while a helper still works                  | 1. Open the run page. 2. Wait until the main agent has stopped.                         | The helper row still reads Running and the run is still Running.                                              |
| TC-9.3 | state    | local | A running fake-pod run with a running subagent                                                                     | 1. Open the run page. 2. Press the control that pauses the run. 3. Wait for status Paused. | The subagent row is closed (not Running) and the header chip is gone.                                         |

#### BR-10: Reload and finished run

| Case    | Type        | Env   | Given                                                                                       | Steps                                                                                          | Expected                                                                                  |
| ------- | ----------- | ----- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| TC-10.1 | positive    | local | A running fake-pod run (`--fake-activity`) showing 2 task rows and 1 subagent row          | 1. Note the rows. 2. Reload the page.                                                          | The same 2 task rows and 1 subagent row, with the same text and statuses, show after reload. |
| TC-10.2 | positive    | local | A finished run that had produced items                                                      | 1. Open the finished run's page from the run list.                                             | The Activity section shows the same items, closed, with no loading error.                 |

#### BR-11: Loading, empty and error states

| Case    | Type     | Env  | Given                                                              | Steps                                                                                       | Expected                                                                                                                                              |
| ------- | -------- | ---- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-11.1 | state    | mock | The activity request is held pending                                | 1. Open the run page.                                                                       | The Activity section shows four skeleton lines and no chip.                                                                                           |
| TC-11.2 | state    | mock | A run whose activity has no current task and every kind supported and empty | 1. Open the run page.                                                                | The Activity section shows "No activity reported yet".                                                                                                |
| TC-11.3 | negative | mock | The activity request fails with a message and a request id         | 1. Open the run page.                                                                       | The section shows an error banner "Could not load activity" with body "{message} Request {id}" and a Retry button; the rest of the page still shows.  |
| TC-11.4 | state    | mock | The state from TC-11.3, then the request is made to succeed        | 1. Press **Retry**.                                                                         | The banner is gone and the activity items show.                                                                                                       |

#### BR-12: Item cap notice

Not e2e: worker reducer behaviour; proved by worker integration tests (spec ## Testing). The notice itself is shown by the `CapReached` story.

#### BR-13: Stale marker

| Case    | Type     | Env  | Given                                                                  | Steps                                                                                   | Expected                                                                                                          |
| ------- | -------- | ---- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| TC-13.1 | state    | mock | A running run with 2 items shown, stream live                          | 1. Close the event stream (FakeEventSource close).                                      | The 2 items stay and the note "May be out of date while reconnecting" shows above the groups.                     |
| TC-13.2 | state    | mock | The state from TC-13.1                                                 | 1. Let the stream reconnect and deliver its snapshot.                                   | The note is gone; the items show once each.                                                                       |
| TC-13.3 | negative | mock | A running run, stream live, no event for a long time (long tool call)  | 1. Open the run page and wait without any stream event.                                 | The note does not show (stale means reconnecting only).                                                           |

#### BR-14: Plain, redacted, cut text

Not e2e: worker redaction and truncation; proved by worker integration tests and a web text-node test (spec ## Testing).

#### BR-15: Live change without reload

| Case    | Type     | Env  | Given                                                                     | Steps                                                                                           | Expected                                                                                        |
| ------- | -------- | ---- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| TC-15.1 | positive | mock | A running run, page open, no subagent                                     | 1. The stream pushes an activity event: subagent "Review diff" started.                         | A row "Review diff" appears as Running and the Subagents count shows the numbers 1 and 1 with the word "active", with no reload. |
| TC-15.2 | positive | mock | The state from TC-15.1                                                    | 1. The stream pushes the subagent as completed.                                                 | The row closes with a time range and the count shows the numbers 1 and 0 with the word "active".                    |
| TC-15.3 | positive | mock | A running run with declared task "A" in the chip                          | 1. The stream pushes task "A" completed and task "B" in progress.                               | The chip changes to "Working on B" (Declared) with no reload.                                   |

#### BR-16: Duplicate updates shown once

Not e2e: worker reducer and web dedup behaviour; proved by worker integration tests and `applyEvents.test.ts` (spec ## Testing).

#### BR-17: Malformed line ignored

Not e2e: worker/runner behaviour; proved by hook tests, log-parser tests and worker tests (spec ## Testing).

#### BR-18: Resume keeps earlier items

Not e2e: worker resume reducer; proved by worker integration tests (spec ## Testing).

#### BR-19: Refused without run:read

| Case    | Type       | Env   | Given                                                                                                  | Steps                                                                                          | Expected                                                                             |
| ------- | ---------- | ----- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| TC-19.1 | permission | local | Stack up; a run in project P1; user A has a role with `run:read` on P1                                  | 1. As A, send `GET /api/runs/{runId}/activity`.                                                | 200 with the activity (currentTask, tasks, subagents, background, capabilities, capReached, rev). |
| TC-19.2 | permission | local | The same run; user B is an active org member whose role has no `run:read`                               | 1. As B, send `GET /api/runs/{runId}/activity`. 2. As B, open the run page URL.                | 1. 403. 2. The page shows no activity.                                                |

#### BR-20: Other project or org gives 404

| Case    | Type       | Env   | Given                                                                                                       | Steps                                                                                 | Expected                                                                              |
| ------- | ---------- | ----- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| TC-20.1 | permission | local | A run R2 in project P2; user C is admin of P1 only, same org                                                | 1. As C, send `GET /api/runs/{R2}/activity`.                                          | 404, the same status and body shape as for a run id that does not exist.              |
| TC-20.2 | permission | local | A run in org A; user D is a member of org B only                                                            | 1. As D, send `GET /api/runs/{runId}/activity`.                                       | 404, the same as a missing run.                                                       |
| TC-20.3 | negative   | local | A missing run id (random uuid); user C from TC-20.1                                                         | 1. As C, send `GET /api/runs/{missingId}/activity`.                                   | 404 identical to TC-20.1.                                                             |

#### BR-21: Empty list for a supported kind

Not e2e: pure display rule over the DTO; proved by mapper unit tests and stories (spec ## Testing).

#### BR-22: Legacy run

| Case    | Type     | Env  | Given                                                                                                                              | Steps                                 | Expected                                                                                                                                  |
| ------- | -------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| TC-22.1 | positive | mock | A finished run from before this feature: activity returns empty lists, every kind capability `unknown`, `currentTask` null          | 1. Open the run page.                 | Tasks, Subagents and Background each read "No activity reported yet"; no error banner, no "0", no header chip.                            |
| TC-22.2 | negative | mock | A Codex-like run: tasks and background `unsupported`, subagents `reported`                                                         | 1. Open the run page.                 | Tasks and Background read "Not reported by this provider", not "No activity reported yet".                                                |
| TC-22.3 | positive | mock | The legacy run from TC-22.1 listed on the run list                                                                                 | 1. Open the run list.                 | The legacy run's row shows no task line and its existing note unchanged.                                                                  |

#### BR-23: OpenCode todos as declared tasks

Not e2e: depends on what each CLI reports; proved by runner hook tests and managed-config test (spec ## Testing).

#### BR-24: Run stays Running after Stop while a helper works

| Case    | Type     | Env   | Given                                                                                                                  | Steps                                                                                             | Expected                                                                                                                              |
| ------- | -------- | ----- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| TC-24.1 | positive | local | Stack up; a fake-pod run with `--fake-activity-background`: helper task "ABC" outlives the main agent Stop             | 1. Wait until the main agent has stopped. 2. Open the run list. 3. Open the run page.             | The run status reads Running; the list row shows "ABC" in its task line; the run page shows "ABC" in the chip and in the Current task line. |
| TC-24.2 | negative | local | A fake-pod run with `--fake-activity` where all helpers have ended before Stop                                         | 1. Wait until the run is idle or ends. 2. Open the run page.                                      | No chip shows and no item reads Running.                                                                                              |

#### BR-25: Question with and without a helper

| Case    | Type     | Env   | Given                                                                                                                                   | Steps                                                                      | Expected                                                                                                                     |
| ------- | -------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| TC-25.1 | positive | local | Stack up; a fake-pod run that asks the question "Which branch?" (needs_input) while helper task "ABC" is still running                  | 1. Open the run list. 2. Open the run page.                                | 1. The row's task line reads "Needs you: Which branch? (still on ABC)". 2. The chip reads "Still on ABC".                     |
| TC-25.2 | negative | local | A fake-pod run that asks "Which branch?" with no helper active                                                                          | 1. Open the run list. 2. Open the run page.                                | 1. The row's task line reads "Needs you: Which branch?" with no "(still on" suffix. 2. No chip shows.                         |

#### BR-26: Task back after answer

Not e2e: pure display rule over the DTO; proved by mapper unit tests (spec ## Testing).

#### BR-27: List task is plain and cut

Not e2e: pure display rule; proved by mapper unit tests and the worker redaction test (spec ## Testing).

#### BR-28: List task and question need run:read

| Case    | Type       | Env   | Given                                                                                                                             | Steps                                                       | Expected                                                                                            |
| ------- | ---------- | ----- | --------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| TC-28.1 | permission | local | A running run in P1 with task "ABC"; user A has `run:read` on P1                                                                   | 1. As A, open the run list for P1.                          | The run's row shows its task line "Working on ABC".                                                 |
| TC-28.2 | permission | local | The same run; user B is an active org member whose role has no `run:read`                                                          | 1. As B, send `GET /api/runs` for P1.                       | 403; no run, task or question is returned.                                                          |
| TC-28.3 | permission | local | A running run with task "XYZ" in P2; user C has `run:read` on P1 only                                                              | 1. As C, open the run list.                                 | No row for the P2 run shows, and the text "XYZ" appears nowhere on the list.                        |

#### BR-29: Existing note unchanged

Not e2e: pure display rule; proved by mapper unit tests (spec ## Testing).

#### BR-30: Idle with helper shows Still on

Not e2e: pure display rule; proved by mapper unit tests (spec ## Testing).

#### BR-31: Codex run

| Case    | Type     | Env  | Given                                                                                                                                        | Steps                 | Expected                                                                                                                                                                                  |
| ------- | -------- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-31.1 | positive | mock | A running Codex-like run: tasks and background `unsupported`, subagents `reported` with 2 unnamed subagents, and a goal "Ship the fix"        | 1. Open the run page. | Tasks and Background each read "Not reported by this provider" (no "0", no empty list); Subagents lists "Subagent 1" and "Subagent 2".                                                    |
| TC-31.2 | positive | mock | The same run                                                                                                                                 | 1. Open the run page. | The chip reads "Working on Ship the fix" labeled "Declared", the Current task line shows it, and "Ship the fix" is not a row in the Tasks group.                                           |
| TC-31.3 | negative | mock | The same run, no goal                                                                                                                        | 1. Open the run page. | Tasks and Background still read "Not reported by this provider"; the page names no provider in these texts.                                                                              |

### Open questions

- Q1 (BR-19, TC-19.2): The sources give no text for the page a member without `run:read` sees. Until answered, the case asserts only that no activity items or chip show.
- Q2 (BR-9, TC-9.3): No source names the label of the control that pauses a run. Until answered, the case says "the control that pauses the run" and asserts the status reads Paused.
- Q3 (BR-5, TC-5.3): The spec does not state the count line for a supported kind with no subagents. Until answered, the case asserts "None yet" and that "Not reported by this provider" does not show.
- Q4 (BR-5, TC-5.1, TC-15.1): The count wording for exactly 1 ("1 subagent" vs "1 subagents") is not stated; only "3 subagents, 1 active" is. Until answered, TC-15 asserts the numbers 1 and 1 with "active".
- Q5 (BR-28, TC-28.2): The run list route is named only as `GET /api/runs`; the project query parameter is not stated in the spec. Until answered, the case asserts 403 for the list request a member without `run:read` makes.
- Q6 (BR-9, BR-24, BR-5): Stack flags `--fake-activity` and `--fake-activity-background` are stated; the variant with no subagents (TC-5.3, TC-6.2), a question with a helper (TC-25.1) and a question without one (TC-25.2) are not. Until answered, the cases assume the fake pod can be configured for them.
- Q7 (BR-5, BR-6, BR-9, BR-10, TC-5.1, TC-5.2, TC-6.1, TC-9.1, TC-9.3, TC-10.1): The spec does not say how many items `--fake-activity` emits or which end. Until answered, the cases assume: TC-5.1 and TC-5.2, 3 subagents of which 2 end first and the last ends later; TC-6.1, one running task, one completed subagent and one running background job; TC-9.1, one running task and one running subagent; TC-9.3, one running subagent and no task; TC-10.1, 2 task rows and 1 subagent row.
