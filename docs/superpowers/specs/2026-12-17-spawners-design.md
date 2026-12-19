<!-- dev-plan: kind=spec id=spawners rev=7 hash=cc23c1fc6058 source=issue#541 -->
# Spawners design

Status: draft. Sensitive paths: migrations (`0079_rule_triggers.sql` on `rules` and `runs` columns, constraints and indexes; `0080_rule_trigger_config_backfill.sql` data backfill), auth/access control (route access for the new Run now route, run ownership checked at each firing), RLS/`withOrg` (new firing intake queries, RLS test extended), webhook intake routing (`route-event.ts` matches command spawners only).
Source: issue #541

## Summary

"Routing rule" names one mechanism (a comment routed to a skill) and stops fitting once a run can start from a schedule. Routing rules are renamed **spawners**: the thing that starts runs. The rule form is rebuilt around When (by command, as today, or on a schedule), What (skill or custom prompt, as today) and Who (agent, model, effort, as today), with a Name and an On/Off switch in the form header.
Project admins can now start runs on a schedule (Hourly, Daily, Weekdays, Weekly, Custom cron) or with Run now; those runs work on the repository's default branch with no ticket, and runs show "Spawned by <name>". Every existing rule becomes a command spawner with the same id and behaviour.

## Business rules

Confirmed by the human at planning time.

### Goal

A project admin makes a spawner that starts runs from a ticket command (as today) or on a schedule, manages all of them on one "Spawners" page, and sees on each run which spawner started it.

### Actors

| Actor | May do |
| ----- | ------ |
| Project or org owner/admin (`rule:read`, `rule:create`, `rule:update`, `rule:delete`, project level) | Lists, creates, edits, deletes and turns spawners On/Off. Permission ids are unchanged. |
| Holder of `rule:update` on the project (owner or admin) | Presses Run now on a scheduled spawner and owns the run it starts (Agent call, see below). Run now needs the same permission as editing a spawner and is hidden in the UI without it; the API refuses per the guard. |
| Spawner owner (the person who last saved or turned on the spawner) | Owns every run a scheduled firing starts; their `run:create` on the project is checked at every firing. No owner field on the form. |
| Trusted commenter mapped to a user with `run:create` | Triggers a command spawner, unchanged (ADR-0106 §Who may trigger). |
| Member or viewer | No access to spawners: no `rule:read`, so no Spawners nav and a not-allowed page, and they cannot view, create, edit, toggle, delete or Run now. Only owners and admins create, edit and run spawners. |
| Admin of another org or project | Gets not found for the spawner. |

### Rules

Surface: UI (Spawners page, form, list, run pages, setup). It is the outermost surface the change reaches.

| Id | Category | Rule |
| ---- | -------- | ---- |
| BR-1 | navigation | When an admin opens the project nav, they see "Spawners" (not "Routing rules") and it opens /desk/spawners. |
| BR-2 | navigation | When anyone opens /desk/rules (with or without ?rule=<id>), they land on /desk/spawners with the same spawner open. |
| BR-3 | persistence | When an existing routing rule is viewed after the upgrade, it shows as a By command spawner named after its command, with the same settings, and a matching comment still starts a run as before. |
| BR-4 | conditional-display | When an admin opens New spawner, the form shows Name, When, What, Who in that order, an On/Off switch in the header, and a summary sentence at the top that reads in the same order. |
| BR-5 | calculation | When the When/What/Who fields change, the summary sentence updates ("When /update-wiki is posted on an issue labelled docs, run skill update-wiki with the project default agent." / "On Mondays at 09:00 Asia/Saigon, run skill update-wiki with the project default agent."). |
| BR-6 | validation | When a By command spawner is saved with Name empty, the list and runs show the command as its name. |
| BR-7 | validation | When a scheduled spawner is saved with Name empty, the admin sees a Name field error and nothing is saved. |
| BR-8 | validation | When a spawner is saved with a name already used by another spawner of the project (any case), the admin sees a Name field error. |
| BR-9 | validation | When a By command spawner is saved with a command already used, or "reply", or not lowercase letters/digits/dashes, the admin sees a Command field error (as today). |
| BR-10 | conditional-display | When When = By command, the form shows Command, Posted on, labels; when When = On a schedule, it shows Repeats and that preset's fields (At or minute, On for Weekly, Time zone, or Cron for Custom) and Next runs. |
| BR-11 | validation | When Repeats = Custom and the cron is malformed or fires more often than every 15 minutes, the admin sees a field error on save and nothing is saved. |
| BR-12 | calculation | When a valid schedule is entered, Next runs lists the next three fire times in the chosen time zone; while it is invalid, Next runs shows a hint instead of times. |
| BR-13 | validation | When a new scheduled spawner is opened, Time zone defaults to the browser's zone and can be changed to any zone in the list. |
| BR-14 | validation | What-section and Who-section checks are unchanged: skill or prompt (prompt 1-4000 with counter and warning text), skill must exist on save, agent of this project, effort only that agent's levels, model 1-200; each shows its field error. |
| BR-15 | state-transition | When an admin switches a saved spawner's When type and saves, the spawner keeps its id, shows under the other tab, and only the chosen type's settings remain. |
| BR-16 | persistence | When the header switch is changed and the form is cancelled, the spawner's On/Off is unchanged; when saved, it changes with the rest of the form. |
| BR-17 | persistence | When the row switch is flipped, the spawner turns On/Off at once without opening the form; on failure it flips back with an error toast. |
| BR-18 | conditional-display | When editing, the footer shows Delete spawner on the left and Cancel, Save changes on the right; when creating, no Delete and Cancel, Save spawner. (Danger styling and the empty left side on create: BR-43.) |
| BR-19 | state-transition | When Delete spawner (footer or More menu) is pressed, a dialog asks "Delete the spawner <name>?" with Keep it / Delete spawner; Keep it changes nothing. |
| BR-20 | side-effect | When a spawner is deleted, it leaves the list and its past runs stay on the Runs page showing "Spawned by <name>" or their command. |
| BR-21 | conditional-display | When the Spawners page shows a row, it has the switch, a kind icon (slash or clock), name, sentence, and stat: By command = runs in 30 days and last run; Scheduled = next run. |
| BR-22 | conditional-display | When a tab (All, By command, Scheduled) is chosen, only that kind is listed, with an empty state for an empty tab; the tab survives a reload. |
| BR-23 | side-effect | When a scheduled spawner is On and not Paused and its time comes, a run starts on the repository's default branch, with no ticket comment posted. |
| BR-24 | side-effect | When a scheduled run appears in the Runs list or run page, it shows "Spawned by <name>" in place of a ticket, and Triggered by shows the clock icon and "Schedule · <owner name>" (owner = who last saved or turned on the spawner). |
| BR-25 | state-transition | When a scheduled spawner's time comes while its last run is still active, no new run starts and next run moves to the following time. |
| BR-26 | state-transition | When a scheduled spawner is Off, its times pass with no run, and turning it On later starts no catch-up run. |
| BR-27 | side-effect | When the same fire time is delivered twice, only one run exists for it. |
| BR-28 | state-transition | When a project connection needs reconnecting, the spawner row shows Paused with that reason, and firings and comments start no run; when the cause is fixed, Paused clears. When the org is suspended, firings and comments start no run, and the page shows no rows (the guard refuses every tenant route with 403). |
| BR-29 | permission | When the person who last saved or turned on a scheduled spawner no longer holds run:create on the project, its firings start no run and the row shows Paused "Owner can no longer start runs". |
| BR-30 | state-transition | When an admin with run:create saves or turns on a spawner Paused for its owner, they become the owner and Paused clears. |
| BR-31 | state-transition | When an admin presses Run now on a scheduled spawner row (On or Off), a run starts at once, owned by the presser, shown with "Spawned by <name>", Triggered by showing the presser as for any person-started run, and a success toast. |
| BR-32 | state-transition | When Run now is pressed while a run from that spawner is active, no run starts and the admin sees "a run from this spawner is still going". |
| BR-33 | state-transition | When Run now is pressed while the spawner is Paused, no run starts and the admin sees the pause reason. |
| BR-34 | conditional-display | When a row is By command, it has no Run now. |
| BR-35 | permission | When a member or viewer opens /desk/spawners, they see no Spawners nav and a not-allowed page; they cannot view, create, edit, toggle, delete or Run now. Only owners and admins can; Run now needs `rule:update`, the permission that edits a spawner. |
| BR-36 | permission | When an admin of another org or project requests a spawner, it is not found; they cannot see, change or Run now it. |
| BR-37 | conditional-display | When a spawner's agent has no working credential, the form and row warn "Runs from this spawner will fail". |
| BR-38 | state-transition | When an admin deletes an agent a spawner names, it is refused, naming that a spawner uses it. |
| BR-39 | conditional-display | When a spawner is renamed, past runs keep the name they were spawned with. |
| BR-40 | conditional-display | When setup reaches the spawner step, copy says spawner (not routing rule) and the step creates a By command spawner; audit entries name "spawner". |
| BR-41 | validation | When an admin opens Model in the Who section, they see Default model, the agent provider's model list (or, when it cannot be loaded, standard names with a note saying why) and Other model…; Other model… takes 1-200 characters (field error outside that); when the agent is changed, Model resets to Default model. |
| BR-42 | conditional-display | When an admin opens Effort, it lists only the chosen agent kind's levels after Default; when that agent kind has no levels, Effort is disabled with the note "This agent has no effort setting; its default applies."; when the agent is changed, the chosen effort stays if the new agent kind also takes that level, and is cleared to Default otherwise. |
| BR-43 | conditional-display | When editing a saved spawner, the footer's left side shows Delete spawner styled as a danger button; when creating a new spawner, the footer's left side shows nothing. |

### Not observable

- The Temporal Schedule `spawn-{spawnerId}` exists only while the spawner is schedule kind and On (one idempotent sync); its effect is covered by BR-23, BR-25, BR-26.
- API paths stay as today under `/rules` with `:ruleId`, so they match the route group key `rules`, the `rule:*` permission ids and the audit action ids, which all stay; the only new path is Run now, `POST /api/rules/:ruleId/runs`. Only the web page moves to `/desk/spawners`, and its redirect covers bookmarks (BR-2).
- DB names (tables, columns, constraints, indexes and migration files) use `rule`, never `spawner`: the frozen run column is `runs.rule_name`, and the migrations are `0079_rule_triggers.sql` and `0080_rule_trigger_config_backfill.sql`.
- Project delete removes its spawner schedules before the rows cascade. No rule covers it.
- DB constraints: `trigger_type` is `command` or `schedule` on `rules` and `runs`; `trigger_config` holds only the keys of its type (`rules_trigger_config_check`, `runs_trigger_config_check`); partial unique (project, `trigger_config->>'command'`) for command spawners; `runs` ticket columns null only for `schedule` and `manual` runs; partial unique (rule_id, `trigger_config->>'scheduledFor'`) for schedule runs. Cron grammar, the 15-minute gap and the zone are checked by the contracts schema only. Their effect shows in BR-9, BR-11, BR-27.
- Setup step id `rules` is unchanged; BR-40 covers the copy.

### States

- A spawner is On, Off or Paused.
- On <-> Off: by a person, from the form header (saved with the form) or the row switch (saved at once). Off -> On makes that person the owner.
- Paused: set by the system only, derived (not stored), shown with its reason, cleared when the cause is fixed; a person cannot set or clear it directly. Reasons: a connection of the project needs reconnecting (both kinds), org suspended (both kinds), "Owner can no longer start runs" (scheduled only). The owner reason clears when someone with `run:create` saves or turns on the spawner (they become owner). "Agent deleted" is not a reason: ADR-0111 keeps refusing to delete an agent a spawner names.
- Trigger type may be switched on edit, saved as one change: command -> schedule drops command, target and labels; schedule -> command drops repeats and zone (Agent call, see below).
- Firing outcome at a fire time: starts a run, or is skipped when the spawner is Off, Paused, or its last run is still active. Missed firings are never caught up.
- "Active run" is any run of the spawner not in a final state, the same set the active-run guard uses (`activeRuleIdsOnTicket` in `route-event.ts`) (Agent call, see below).
- Run now works when the spawner is On or Off; it is refused (409) while a run from that spawner is active, and refused while Paused, with the reason.

### Limits and validation

- Name: trimmed, 1-256 characters, unique per project case-insensitive (409), like agent names (`agents_project_name_lower_key`) (Agent call, see below). Command spawner: empty becomes the command. Scheduled spawner: required.
- Command, Posted on, labels, skill, prompt (1-4000), agent, model (1-200), effort: today's checks (`schemas/rules.ts`, `rules.service.ts`).
- Model (Who): options are Default model, the agent provider's model list or, when that list cannot be had, standard names with a note giving the reason, and Other model… with free text 1-200 characters; the choice resets to Default model when the agent changes (today's `ModelPicker.tsx`).
- Effort (Who): only the chosen agent kind's levels (plus Default); with Project default agent, the project default agent's kind's levels; the field is disabled when the agent kind has none, with the note "This agent has no effort setting; its default applies."; on agent change the chosen level stays when the new agent kind also takes it, and is cleared to Default otherwise (today's `RuleForm.tsx` `pickAgent` and `EffortPicker.tsx`; decided by the human: keep today's behaviour).
- Repeats: Hourly (minute 0-59), Daily and Weekdays (HH:MM), Weekly (one day + HH:MM; Agent call, see below), Custom (5-field cron: numbers, `*`, `,`, `-`, `/` only).
- Shortest gap 15 minutes: a custom cron firing more often is refused on save with a field error.
- Time zone: IANA, required. Default: the browser's zone (projects have no time zone column) (Agent call, see below).
- Next runs: the next three fire times in the chosen zone, recomputed as fields change; a hint while the schedule is invalid.

### Edge cases

- Skill gone from the repo: stays selectable, a firing still runs it (`withCurrent`); saving a new missing skill is 422.
- Agent loses its credential: "Runs from this spawner will fail" on form and row; a firing still starts the run, which fails.
- Overlap: the firing is skipped, no run, no error shown.
- Off or Paused: firings skipped, not caught up.
- Duplicate firing (retry): at most one run per spawner and fire time.
- Owner loses `run:create` (role changed, removed from project): firing skipped, row Paused "Owner can no longer start runs".
- Schedule edited: next runs follow the new schedule from save; an active run is untouched.
- Delete with an active run: the run goes on, keeps its frozen fields and "Spawned by <name>", loses its link (`rule_id` null).
- Run now twice quickly: the second is refused 409 while the first run is active.
- Spawner renamed: past runs keep the name frozen at their start.
- Agent switched on the form after a model or effort was picked: Model resets to Default model; Effort stays when the new agent kind takes the level, else is cleared to Default.
- Agent kind with no effort levels: Effort shown disabled at Default.
- Provider model list unreachable: standard names offered with the reason note; Other model… still available.
- Migration name collision: none (names are the commands, already unique per project).

### Tenancy and permission

- Every spawner read and write is org and project scoped through `withOrg` and the project filter; another org's spawner answers 404; an admin of P1 cannot see, change or Run now P2's spawners (AGENTS.md rules 4 and 7, ADR-0104).
- Per surface:
  - `/desk/spawners` screen and the list route: `rule:read`, `any`, project level; reads the project's `rules` rows and run stats.
  - Create, update (including toggle), delete: `rule:create`, `rule:update`, `rule:delete`, `any`, project level; writes the project's `rules` row and its Temporal Schedule.
  - Prompt preview: `rule:read`, project level; no tenant data beyond the project's template.
  - Run now: `rule:update` on the spawner (`ruleId`), project level; inserts a run in the spawner's project.
  - Firing workflow and intake: no caller permission; org and project come from the spawner row, never from input; the owner's `run:create` on the project is re-checked at each firing (fail closed, ADR-0106); the run is created in that project only.

### Lifecycle, compatibility and side effects

- Create, edit, delete and toggle as today. Audit action ids are unchanged; labels say "spawner". Audit records name, trigger kind and schedule fields old/new, never prompt text (today's allowlist) (Agent call, see below).
- Delete asks first; runs stay, their link is cleared.
- A run freezes the spawner name at start, so "Spawned by" survives rename and delete (ADR-0106 frozen pattern) (Agent call, see below).
- Owner: set on save and on turn-on; not shown on the form.
- Every rule becomes a command spawner with the same id, name = command, same behaviour.
- Rollout (`docs/conventions/database.md` §5, expand -> migrate -> contract): this release adds `trigger_type`, `trigger_config` and `rules.name` and backfills them in a separate migration (0080); the old columns `rules.command`, `rules.target`, `rules.label_filter`, `runs.command` and `runs.args` are still written for command spawners and command runs so the previous app version keeps working during rollout, and are read nowhere by new code. A follow-up release (a separate later PR) validates the checks, sets `trigger_config` and `rules.name` not null and drops those old columns and `rules_project_command_key`.
- Rollout rows: a row the previous app version writes after 0080 (null `trigger_config` and null `name`) is skipped by routing and the firing intake with a warning log and left out of the list; `RunDto.command` reads null for such a run, and a null name reads as the command. The follow-up release re-runs the idempotent 0080 fill before it sets `trigger_config` and `rules.name` not null.
- `/desk/rules` (with `?rule=`) redirects to `/desk/spawners`. The API paths are unchanged (`/rules`, `:ruleId`); Run now is added under them.
- Setup step id `rules` is kept and its copy renamed; "routing rule" text is renamed everywhere (DeleteAgentDialog, Skills delete warning, audit noun).
- Old runs show their command as today; "Spawned by <name>" where a run has no command.
- Existing command spawners: no owner change (their runs are owned by the commenter, as today).
- Command spawner: comments and notices as today. Scheduled and Run now runs: no ticket comment; they appear on the Runs list through live updates; the run page shows "Spawned by <name>" in place of a ticket. Triggered by: a schedule run shows the clock icon and "Schedule · <owner>"; a Run now run shows the presser, as today. The row's next run moves after each firing; the Paused reason shows on the row.
- A ticketless run works on the repository's default branch; per-ticket guards (labels, max runs per ticket) do not apply; project admission and concurrency still apply (ADR-0109).

### Out of scope

- Removed on purpose: a "Runs on one ticket / each matching ticket" choice, a "Message to the agent" field (a skill spawner takes no extra instructions), a "Runs as" owner picker, a "Limits that apply" box.
- One trigger per spawner: a command and a schedule on the same spawner is not allowed.
- The table `rules`, the `rule:*` permission ids and the route group key are not renamed.
- The contract step of the schema change is a follow-up release, not this plan: validating `rules_trigger_config_check` and `runs_trigger_config_check`, setting `trigger_config` and `rules.name` not null, and dropping `rules.command`, `rules.target`, `rules.label_filter`, `runs.command`, `runs.args` and `rules_project_command_key`.

## Architecture

Confirmed by the human at planning time.

### Overview

```mermaid
flowchart LR
    subgraph web["apps/web"]
        SP["Spawners page, form, runs 'Spawned by'"]:::changed
    end
    subgraph api["apps/api"]
        RC["rules module: /rules routes, Run now"]:::changed
        SS["spawner-schedules.ts (schedule sync)"]:::new
    end
    subgraph core["packages/core"]
        PF["process-spawner-firing.ts"]:::new
        RE["route-event.ts (command spawners only)"]:::changed
        PR["router/prompt.ts (ticketless input)"]:::changed
    end
    subgraph worker["apps/worker"]
        SW["SpawnerFireWorkflow + fireSpawner"]:::new
        RW["run workflow (no ticket comment when ticketless)"]:::changed
    end
    TS["Temporal Schedule spawn-{spawnerId}"]:::new
    PG[("Postgres: rules, runs (0079, 0080)")]:::changed
    K8S["Kubernetes Job (unchanged)"]

    SP -->|"spawner CRUD, Run now"| RC
    RC -->|"rows under withOrg"| PG
    RC -->|"after commit"| SS
    SS -->|"create / update / delete"| TS
    TS -->|"fires with scheduled start time"| SW
    SW -->|"fireSpawner activity"| PF
    RC -->|"Run now, in-process, source manual"| PF
    PF -->|"lock row, guards, insert run"| PG
    PF -->|"startRunWorkflow after commit"| RW
    PF --> PR
    RE -->|"comment intake, as today"| PG
    RW --> K8S

    classDef new fill:#e6f4ea,stroke:#1e7e34
    classDef changed fill:#fff4e0,stroke:#b26a00
```

- contracts: spawner schemas (`packages/contracts/src/schemas/rules.ts`, file kept) with the `TriggerConfig` union, the run snapshot `RunTriggerConfig` (`schemas/runs.ts`), route table (`routes.ts`), route access (`route-access.ts`, new `rules.runNow` entry), `TriggerSource` gains `schedule` (`enums.ts`), `RunDto` ticket nullable plus `spawnerName`, new cron helper `packages/contracts/src/schedule.ts`, new built-in schedule prompt template (`schemas/prompt-templates.ts`).
- db: migration `0079_rule_triggers.sql` on `rules` and `runs` (schema), migration `0080_rule_trigger_config_backfill.sql` (data backfill); `packages/db/src/schema/app.ts`.
- core: firing intake `packages/core/src/intake/process-spawner-firing.ts` (lock row, guards, freeze, insert); `buildPrompt` takes a ticketless input (`router/prompt.ts`); `spawnScheduleId` in `temporal-names.ts`; `route-event.ts` only matches command spawners, looked up by `trigger_config->>'command'`.
- api: `apps/api/src/rules/` keeps the module; new `spawner-schedules.ts` (Temporal schedule sync, like `projects/project-schedules.ts`); controller paths unchanged; Run now handler; runs services tolerate a null ticket.
- worker: `workflows/spawner.workflow.ts` and `activities/spawner.activity.ts`; `run.activities.impl.ts` skips the ticket comment when the run has no ticket.
- web: rename, form, list, runs "Spawned by" (see UI and Storybook).
- Layering follows apps -> core -> db -> contracts, and web -> contracts only (AGENTS.md rule 2, `docs/conventions/architecture.md`). Contracts first (AGENTS.md rule 1).

### Data model

Migrations (`docs/conventions/database.md` §5, expand -> migrate -> contract; applied migrations untouched, rule 8):

1. `packages/db/migrations/0079_rule_triggers.sql` (new, schema): adds `trigger_type` and `trigger_config` to `rules` and `runs`, `name` (nullable, no default) and `owner_user_id` to `rules`, `rule_name` to `runs`; makes `rules.command`, `runs.command`, `runs.ticket_ref` and `runs.ticket_kind` nullable; adds `rules_trigger_config_check` and `runs_trigger_config_check` as `NOT VALID`; adds the new indexes; `runs_trigger_source_check` gains `schedule`.
2. `packages/db/migrations/0080_rule_trigger_config_backfill.sql` (new, data, its own migration): batched and idempotent; fills `trigger_config` from the old columns where `trigger_config` is null, on `rules` and `runs`, and sets `rules.name` = `command` where `name` is null. Rollout rows: a row the previous app version writes after 0080 (null `trigger_config` and null `name`) is skipped by routing and the firing intake with a warning log, left out of the list, reads `RunDto.command` as null and a null name as the command.
3. Follow-up release (a separate later PR, out of scope here): re-runs the idempotent 0080 fill first (for rows the previous app version wrote after 0080), then validates both config checks, sets `trigger_config` and `rules.name` not null, drops `rules.command`, `rules.target`, `rules.label_filter`, `runs.command`, `runs.args` and `rules_project_command_key`.

```mermaid
erDiagram
    projects ||--o{ rules : "has spawners"
    user |o--o{ rules : "owns (owner_user_id, added)"
    agents |o--o{ rules : "named by"
    rules |o--o{ runs : "spawned (rule_id, set null on delete)"
    projects ||--o{ runs : "has"
```

#### rules (changed; scope: project)

Kept as columns: `id`, `org_id`, `project_id`, `name` (new), `agent_id`, `skill_name`, `prompt`, `model`, `effort`, `enabled`, `owner_user_id` (new), `created_at`. The trigger lives in `trigger_type` plus `trigger_config`.

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| `name` | text | yes in this release (null only until the 0080 backfill); not null in the follow-up release | none (a constant default would clash on the unique index) | `rules_project_name_lower_key` unique (project_id, lower(name)) | added | Spawner name, unique per project case-insensitive (409). Every new write sets it; 0080 fills `name` = `command` where it is null (`docs/conventions/database.md` §5 allows only a nullable or constant-default column in 0079) |
| `trigger_type` | text | no | `'command'` | `rules_trigger_type_check` in (`command`, `schedule`) | added | One trigger per spawner |
| `trigger_config` | jsonb | yes in this release (null only until the 0080 backfill); not null in the follow-up release | none | `rules_project_trigger_command_key` unique (project_id, (`trigger_config->>'command'`)) where `trigger_type = 'command'`; no GIN index (nothing searches inside it) | added | Trigger settings. command: `{ "command": "update-wiki", "target": "any", "labelFilter": ["docs"] }`; schedule: `{ "cron": "0 9 * * 1", "timeZone": "Asia/Saigon" }`. Written and read through the contracts `TriggerConfig` union |
| `owner_user_id` | text | yes | none | FK `user(id)` on delete set null; `rules_owner_user_idx` (owner_user_id) | added | Person who last saved or turned on the spawner |
| `command` | text | yes | none | `rules_project_command_key` unchanged until the follow-up release drops it | changed (from not null) | Old column: still written for command spawners (null for schedule spawners) so the previous app version keeps working; read by no new code; dropped in the follow-up release |
| `target` | unchanged | unchanged | unchanged | unchanged | unchanged until the follow-up release | Old column: still written for command spawners; read by no new code; dropped in the follow-up release |
| `label_filter` | unchanged | unchanged | unchanged | unchanged | unchanged until the follow-up release | Old column: still written for command spawners; read by no new code; dropped in the follow-up release |
| (constraint) `rules_trigger_config_check` | check | | | | added, `NOT VALID` in 0079, validated in the follow-up release | `trigger_config` is null, or for `command`: no keys other than `command`, `target`, `labelFilter`; `command` a JSON string; `target` in (`issue`, `pr`, `any`); `labelFilter` a JSON array; for `schedule`: no keys other than `cron`, `timeZone`, both JSON strings. Cron grammar, the 15-minute gap and the IANA zone are checked only by the contracts Zod schema |

RLS: unchanged (`orgPolicy()` already covers `rules`).

#### runs (changed; scope: project)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| `trigger_type` | text | no | `'command'` | check in (`command`, `schedule`) | added | Copied from the spawner at intake |
| `trigger_config` | jsonb | yes until the 0080 backfill; not null in the follow-up release | none | `runs_rule_scheduled_for_key` unique (rule_id, (`trigger_config->>'scheduledFor'`)) where `trigger_type = 'schedule'` and `trigger_config ? 'scheduledFor'` | added | Snapshot frozen at intake (like skill and model). command run: `{ "command": "update-wiki", "args": "--full" }` (`args` optional); schedule run: `{ "cron": "0 9 * * 1", "timeZone": "Asia/Saigon", "scheduledFor": "2026-12-21T02:00:00Z" }`; a Run now run on a schedule spawner has no `scheduledFor`. The unique key is the dedupe on spawner id plus fire time (one run per firing). The Runs search on command reads `trigger_config->>'command'`. Written and read through the contracts `RunTriggerConfig` union |
| `command` | text | yes | none | none | changed (from not null) | Old column: still written for command runs (null for schedule and manual runs); dropped in the follow-up release |
| `args` | unchanged | unchanged | unchanged | unchanged | unchanged until the follow-up release | Old column: still written for command runs; dropped in the follow-up release |
| `ticket_ref` | text | yes | none | none | changed (from not null) | Null only for schedule and manual runs |
| `ticket_kind` | text | yes | none | `runs_ticket_kind_check` stays (null passes) | changed (from not null) | Null only for schedule and manual runs |
| `trigger_source` | text | no | unchanged | `runs_trigger_source_check` adds `schedule` | changed | How the run came in: webhook, polling, manual, schedule |
| `trigger_comment_id` | unchanged | unchanged | unchanged | unique (project_id, trigger_comment_id) unchanged | unchanged | Stays its own column: its unique key stops a webhook and a poll from starting the same comment twice |
| `rule_name` | text | yes | none | none | added | Frozen at intake; survives rename and delete (ADR-0106 frozen at intake) |
| (constraint) `runs_ticket_check` | check | | | | added | `ticket_ref` and `ticket_kind` both null or both set; null only when `trigger_source` in (`schedule`, `manual`) |
| (constraint) `runs_trigger_config_check` | check | | | | added, `NOT VALID` in 0079 | `trigger_config` is null, or for `command`: keys only `command`, `args`; `command` a string; `args` a string when present; for `schedule`: keys only `cron`, `timeZone`, `scheduledFor`; `cron` and `timeZone` strings; `scheduledFor`, when present, matches `'^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$'` (always written as UTC ISO) |

Validation in code: one Zod discriminated union in contracts, `TriggerConfig` (rules) and the run snapshot `RunTriggerConfig` (runs), keyed by type; every write is checked and every read is parsed with it (`docs/conventions/database.md`: jsonb columns have a Zod schema and are parsed on read).

A ticketless run sets `ticket_side = 'code'` (it works on the repository), `ticket_labels = []`, and `checkout_ref` = the project default branch via `codePart.checkoutRef` with no change request (Agent call, see below).

RLS: unchanged (`orgPolicy()` already covers `runs`). No new table.

### API

| Method | Path | Who may call it | Request | Response | Contract |
| ------ | ---- | --------------- | ------- | -------- | -------- |
| GET | `/api/projects/:projectId/rules` | `rule:read`, project | query `PageQuery` + optional `triggerType` (`command` \| `schedule`) | 200 page of `RuleDto` | `routes.rules`, `ListRulesQuery` |
| POST | `/api/projects/:projectId/rules` | `rule:create`, project | `CreateRuleRequest` | 201 `RuleDto`; 409 command or name taken; 422 skill/agent/effort/model; 400 schedule (pointer `/trigger/cron` or `/trigger/timeZone`) | `routes.rules` |
| PATCH | `/api/rules/:ruleId` | `rule:update`, project | `UpdateRuleRequest` | 200 `RuleDto`; same errors as create | `routes.rules` |
| DELETE | `/api/rules/:ruleId` | `rule:delete`, project | none | 204 | `routes.rules` |
| GET | `/api/projects/:projectId/rules/prompt-preview` | `rule:read`, project | as today | 200 `PromptPreviewDto` (gains the schedule lines) | `routes.rules` |
| POST | `/api/rules/:ruleId/runs` (new) | `rule:update`, project | none | 202 `{ runId }`; 422 when the spawner is command kind; 409 when a run from it is active; 409 with the reason when Paused; allowed when Off | `routes.rules` |

- `RuleDto` gains `name`, `trigger: { type: 'command', command, target, labelFilter } | { type: 'schedule', cron, timeZone }` (in place of the top-level `command`, `target` and `labelFilter`; read from `trigger_type` and `trigger_config`), `paused: { reason: 'org_suspended' | 'connection' | 'owner_cannot_run' } | null`, `stats.nextRunAt` (null unless enabled, schedule kind and not paused).
- Create/Update request: carries the same `trigger` union (discriminated on `trigger.type`: command `{ command, target, labelFilter }` | schedule `{ cron, timeZone }`) on top of the skill/prompt union. The schedule refine checks cron grammar, the 15-minute gap and the IANA zone through the helper; failure is 400 with a pointer (`/trigger/cron` or `/trigger/timeZone`).
- `RunDto`: `ticket: TicketDto.nullable()`, `command: string | null` (read from `trigger_config.command`), `spawnerName: string | null`; no other new field; `TriggerSource` gains `schedule`.
- Path param stays `:ruleId`; `ProjectParam` and the resolver (`apps/api/src/access/target-resolver.ts`) are unchanged, and Run now resolves `ruleId` the same way as update and delete. Guard order per ADR-0104; another org's spawner is 404.
- The route group key stays `rules` and the permission ids stay `rule:*`, so audit action ids (`${method} ${route.key}`, `apps/api/src/audit/audit.interceptor.ts`) and role seeds do not change (ADR-0104). The API paths keep the `rules` name for the same reason: renaming the paths while the permission ids and group key stay `rules` would leave the API half renamed, and renaming those too is outside issue #541. The UI alone says spawner.
- On every successful create and update (form save or toggle), `owner_user_id` is set to the caller (Agent call, see below).
- No WebSocket or webhook change: new runs reach the web through the existing runs SSE (ADR-0110) with `RunDto` (ticket may be null).

Naming: every path follows `docs/conventions/backend.md` §12 (filters in the query, Run now as a `POST` to the noun sub-resource `runs`, items one id deep like the existing item paths).

### Folder structure

Every path was checked on disk at e72b004 (each M exists, each A's folder exists and the file does not, the R source exists). The list includes every file that sends a rule create or update body or reads a rule DTO's `command`, `target` or `labelFilter` (they move to the `trigger` union), every file that uses the `/desk/rules` web path, and every test that inserts into `rules` (every new write sets `name`, and new code reads the trigger only from `trigger_type` and `trigger_config`), plus every file the ui-ux and testing areas name (new `ScheduleFields`, `NextRuns`, `DeleteRuleDialog` and their stories, `SidePane` and its story, `agents.service.ts`, `apps/worker/test/schedules.test.ts`, the local e2e specs `rbac-project-admin-desk.spec.ts` and `platform-suspend-runs.spec.ts`). New files sit beside their siblings (backend.md §1-2 for `apps/api/src/rules`, database.md for migrations, frontend.md for `apps/web`; worker workflows and activities in their folders and registered in their `index.ts`). Web component and module file names (`RuleForm`, `RuleRow`, `rules.form.ts`, `DeskRules.tsx`) are kept and only copy and the web path change (Agent call, see below).

```text
packages/contracts/
└── src/
    ├── schedule.ts                   # A  cron helper: parseCron, minGapMinutes, nextFireTimes, presetToCron/presetFromCron, isTimeZone, SPAWNER_MIN_GAP_MINUTES
    ├── schedule.test.ts              # A  helper unit tests (injected now, Asia/Saigon and America/New_York across DST, presets, bad cron)
    ├── index.ts                      # M  export ./schedule
    ├── enums.ts                      # M  TriggerSource + 'schedule'; SpawnerTriggerType ('command' | 'schedule')
    ├── schemas/
    │   ├── rules.ts                  # M  TriggerConfig union (jsonb, by type); RuleDto name/trigger union/paused/stats.nextRunAt; create/update carry the trigger union; ListRulesQuery triggerType; RunNowResponse
    │   ├── rules.test.ts             # M  schedule refine, trigger union, name limits; TriggerConfig parse rejects a bad row
    │   ├── runs.ts                   # M  RunTriggerConfig union (run snapshot, by type); RunDto ticket nullable, command nullable (from trigger_config), spawnerName
    │   ├── runs.test.ts              # M  ticketless run DTO cases; RunTriggerConfig parse rejects a bad row
    │   ├── audit.ts                  # M  audit change fields name, triggerType, cron, timeZone
    │   ├── audit.test.ts             # M  audit fields name, triggerType, cron, timeZone
    │   ├── prompt-templates.ts       # M  DEFAULT_SCHEDULE_PROMPT_TEMPLATE ({{repository}} only)
    │   └── prompt-templates.test.ts  # M  schedule template placeholders
    ├── routes.ts                     # M  rules group: list query triggerType, runNow entry POST /api/rules/:ruleId/runs; other paths unchanged
    ├── routes.test.ts                # M  runNow path, flattened count
    ├── route-access.ts               # M  rules.runNow -> rule:update on ruleId
    └── route-access.test.ts          # M  runNow entry
```

```text
packages/db/
├── migrations/
│   ├── 0079_rule_triggers.sql          # A  rules and runs: trigger_type, trigger_config, name, owner_user_id, rule_name; nullables; NOT VALID checks; new indexes
│   ├── 0080_rule_trigger_config_backfill.sql  # A  batched, idempotent fill of trigger_config where it is null (and rules.name = command where name is null)
│   └── meta/
│       ├── 0079_snapshot.json     # A  generated drizzle meta for 0079
│       ├── 0080_snapshot.json     # A  generated drizzle meta for 0080
│       └── _journal.json          # M  generated drizzle meta: journal entries for 0079 and 0080
├── src/
│   └── schema/
│       └── app.ts                 # M  rules: name (nullable until the follow-up release), triggerType, triggerConfig (jsonb typed by TriggerConfig), ownerUserId, command nullable; runs: triggerType, triggerConfig (RunTriggerConfig), ticket/command nullable, spawnerName; checks and indexes
└── test/
    ├── applied-migrations.sha256  # M  new lines for 0079 and 0080 only
    ├── migrate.int.test.ts        # M  0080 backfill: existing rules and runs get trigger_config from their old columns (rules name = command, trigger_type command), idempotent when run twice; trigger_type/trigger_config checks, partial unique indexes
    ├── rls.int.test.ts            # M  rules inserts carry name, trigger_type and trigger_config
    └── helpers/
        └── seed.ts                # M  seeded rules carry name, trigger_type and trigger_config
```

```text
packages/core/
├── src/
│   ├── intake/
│   │   ├── process-spawner-firing.ts    # A  lock row, guards, freeze, insert run (trigger_config snapshot with scheduledFor), start after commit
│   │   └── process-ticket-event.ts      # M  rule queries filter trigger_type = command, match on trigger_config->>'command'; run insert writes trigger_type and the trigger_config snapshot, plus old command/args
│   ├── index.ts                         # M  export process-spawner-firing
│   ├── temporal-names.ts                # M  WORKFLOW.spawnerFire, spawnScheduleId
│   └── router/
│       ├── prompt.ts                    # M  buildPrompt ticketless input, schedule template
│       └── route-event.ts               # M  match command spawners only, command from parsed trigger_config
└── test/
    ├── intake.int.test.ts               # M  firing intake describe (guards, frozen fields, null ticket, default branch, triggered_by)
    ├── router.test.ts                   # M  schedule spawner never matches; ticketless prompt lines
    ├── intake-side-polling.int.test.ts  # M  rules inserts carry name, trigger_type and trigger_config
    └── access/
        └── checklist.int.test.ts        # M  rules inserts carry name, trigger_type and trigger_config
```

```text
apps/api/
├── src/
│   ├── rules/
│   │   ├── spawner-schedules.ts        # A  Temporal schedule sync/remove for spawn-{id}
│   │   ├── spawner-schedules.test.ts   # A  schedule options builder (spec, tz, SKIP, args)
│   │   ├── rules.controller.ts         # M  Run now handler (POST :ruleId/runs); other paths unchanged
│   │   └── rules.service.ts            # M  trigger union <-> trigger_type/trigger_config (old command/target/label_filter still written for command spawners), name, owner = caller, paused, nextRunAt, sync after commit, Run now
│   ├── app.module.ts                   # M  register SpawnerSchedules provider
│   ├── agents/
│   │   └── agents.service.ts           # M  agent delete refusal lists schedule spawners by name (a schedule spawner has no command)
│   ├── projects/
│   │   └── projects.service.ts         # M  remove spawner schedules on project delete
│   ├── audit/
│   │   ├── audit.service.ts            # M  rule target label = name (command may be null)
│   │   ├── audit-changes.ts            # M  audit fields name, triggerType, cron, timeZone from the trigger union
│   │   └── audit-changes.test.ts       # M  audit fields name, triggerType, cron, timeZone
│   └── runs/
│       ├── runs.service.ts             # M  null ticket, spawnerName and command (from trigger_config) in RunDto
│       ├── run-search.ts               # M  null ticket tolerated in search; command search reads trigger_config->>'command'
│       └── linked-tickets.ts           # M  skip ticketless runs
└── test/
    ├── helpers/
    │   └── fake-temporal.ts            # M  scheduleCreateError / scheduleUpdateError / scheduleDeleteError
    ├── rules.int.test.ts               # M  spawner CRUD, schedule sync, Run now, 409s
    ├── runs.int.test.ts                # M  ticketless run in list and detail
    ├── projects.int.test.ts            # M  project delete removes spawner schedules
    ├── agents-delete-test.int.test.ts  # M  rule create bodies carry the trigger union; rules inserts carry name, trigger_type and trigger_config
    ├── agents-multi.int.test.ts        # M  rules inserts carry name, trigger_type and trigger_config
    ├── agents-opencode.int.test.ts     # M  rule create bodies carry the trigger union
    ├── audit-changes.int.test.ts       # M  rule create bodies carry the trigger union
    ├── audit-tagging.int.test.ts       # M  rule create bodies carry the trigger union
    ├── authz.int.test.ts               # M  rule create bodies carry the trigger union; Run now route in the access matrix
    ├── checklist.int.test.ts           # M  rule create bodies carry the trigger union
    ├── desk-access.int.test.ts         # M  rule create bodies carry the trigger union
    ├── dev-fake.int.test.ts            # M  rule create bodies carry the trigger union
    ├── scope.int.test.ts               # M  rule create bodies carry the trigger union
    └── webhooks.int.test.ts            # M  rule create bodies carry the trigger union
```

```text
apps/worker/
├── src/
│   ├── workflows/
│   │   ├── spawner.workflow.ts        # A  SpawnerFireWorkflow: reads TemporalScheduledStartTime, calls fireSpawner
│   │   └── index.ts                   # M  export SpawnerFireWorkflow
│   └── activities/
│       ├── spawner.activity.ts        # A  fireSpawner -> processSpawnerFiring under withOrg
│       ├── index.ts                   # M  register fireSpawner
│       ├── types.ts                   # M  Activities gains fireSpawner
│       └── run.activities.impl.ts     # M  no ticket comment when ticket_ref is null
└── test/
    ├── spawner.workflow.test.ts       # A  time-skipping env, mocked activity, scheduled start time
    ├── spawner.replay.test.ts         # A  replay of a recorded firing history
    ├── fixtures/
    │   └── spawner-fire-history.json  # A  recorded history for the replay test
    ├── activities-wiring.test.ts      # M  fireSpawner listed
    ├── run.activities.int.test.ts     # M  postComment no-op for a ticketless run; rules inserts carry name, trigger_type and trigger_config
    ├── poll.int.test.ts               # M  rules inserts carry name, trigger_type and trigger_config
    └── schedules.test.ts              # M  cron helper next fire times match Temporal nextActionTimes on the local dev server
```

```text
apps/web/
├── src/
│   ├── app/
│   │   ├── routes/
│   │   │   ├── o.$org.p.$project.desk.spawners.tsx  # A  /desk/spawners route (page, spawner, tab search)
│   │   │   ├── o.$org.p.$project.desk.rules.tsx     # M  beforeLoad redirect to /desk/spawners
│   │   │   ├── o.$org.p.$project.runs.$run.tsx      # M  chain query only when the run has a ticket
│   │   │   └── o.$org.projects.new.$step.tsx        # M  setup rules step: trigger union, nested /trigger pointers
│   │   └── routeTree.gen.ts                         # M  regenerated route tree
│   ├── screens/
│   │   ├── DeskRules.tsx                            # M  Spawners screen: tabs, Run now, schedule rows
│   │   ├── RunSidePanel.tsx                         # M  Spawned by, Triggered by "Schedule · <owner>"
│   │   ├── Runs.tsx                                 # M  ticketless runs in the list
│   │   ├── Setup4.tsx                               # M  setup step copy
│   │   ├── SetupReady.tsx                           # M  setup step copy
│   │   ├── DeskSkills.tsx                           # M  delete warning wording
│   │   ├── storyIds.ts                              # M  new story ids
│   │   ├── desk.stories.tsx                         # M  Spawners stories
│   │   ├── desk.test.tsx                            # M  Spawners screen
│   │   ├── runs.stories.tsx                         # M  scheduled run story
│   │   ├── runs.test.tsx                            # M  ticketless run row
│   │   ├── runDetail.test.tsx                       # M  Spawned by, link to /desk/spawners
│   │   └── setup.test.tsx                           # M  /desk/spawners link
│   ├── components/
│   │   ├── RuleForm.tsx                             # M  trigger kind, schedule fields, name, header switch, footer delete
│   │   ├── RuleForm.test.tsx                        # M  form cases
│   │   ├── RuleForm.stories.tsx                     # M  schedule form stories
│   │   ├── RulePrompt.test.tsx                      # M  schedule prompt lines
│   │   ├── RuleRow.tsx                              # M  name, kind, next run, Paused reason, Run now
│   │   ├── RuleRow.stories.tsx                      # M  schedule, Off, Paused rows
│   │   ├── RuleSentence.tsx                         # M  schedule summary sentence
│   │   ├── RuleSentence.stories.tsx                 # M  schedule sentences
│   │   ├── FollowUpRule.tsx                         # M  wording
│   │   ├── FollowUpRule.stories.tsx                 # M  wording
│   │   ├── RunRow.tsx                               # M  Spawned by in place of ticket; Triggered by Schedule
│   │   ├── RunRow.stories.tsx                       # M  scheduled run row
│   │   ├── RunRow.test.tsx                          # M  scheduled run row
│   │   ├── RunFacts.tsx                             # M  Spawned by fact
│   │   ├── ChainTimeline.tsx                        # M  no chain for a ticketless run
│   │   ├── NeedsYouBanner.tsx                       # M  ticketless run
│   │   ├── DeleteAgentDialog.tsx                    # M  banner wording
│   │   ├── ScheduleFields.tsx                       # A  Repeats, At, On, Time zone, Custom cron
│   │   ├── ScheduleFields.stories.tsx               # A  ScheduleFields story (rule 10)
│   │   ├── NextRuns.tsx                             # A  three times, invalid and empty states
│   │   ├── NextRuns.stories.tsx                     # A  three times, invalid and empty states
│   │   ├── DeleteRuleDialog.tsx                     # A  delete confirm: confirm, deleting, error
│   │   ├── DeleteRuleDialog.stories.tsx             # A  confirm, deleting, error
│   │   ├── SidePane.tsx                             # M  optional header actions slot for the On/Off switch
│   │   ├── SidePane.stories.tsx                     # M  with header actions
│   │   ├── pageTitle.ts                             # M  crumb "Spawners"
│   │   └── pageTitle.test.ts                        # M  crumb
│   ├── features/
│   │   ├── desk/
│   │   │   ├── map.ts                               # M  RuleDto -> row view (kind, next run, paused)
│   │   │   ├── map.test.ts                          # M  mapping cases, trigger union
│   │   │   ├── mutations.ts                         # M  trigger union in create/update bodies, Run now mutation
│   │   │   ├── problem.ts                           # M  nested /trigger pointers map to their fields
│   │   │   ├── problem.test.ts                      # M  nested /trigger pointers
│   │   │   ├── queries.ts                           # M  list query with triggerType
│   │   │   ├── rules.form.ts                        # M  form schema with the trigger union (trigger.type command or schedule)
│   │   │   ├── rules.form.test.ts                   # M  form schema cases, trigger union, nested /trigger pointers
│   │   │   ├── rules.route.test.tsx                 # M  redirect, tabs, bad tab; trigger union fixtures
│   │   │   ├── frame.ts                             # M  desk path /desk/spawners
│   │   │   ├── promptPreview.ts                     # M  schedule preview lines
│   │   │   ├── promptPreview.test.tsx               # M  schedule preview
│   │   │   └── skills.route.test.tsx                # M  nav label and link
│   │   ├── runs/
│   │   │   ├── map.ts                               # M  null ticket, spawnerName, schedule trigger
│   │   │   ├── map.test.ts                          # M  mapping cases
│   │   │   ├── detail.map.ts                        # M  Spawned by, trigger note for schedule
│   │   │   ├── detail.map.test.ts                   # M  mapping cases
│   │   │   ├── applyEvents.ts                       # M  ticket scope with null ticket
│   │   │   └── runs.route.test.tsx                  # M  /desk/spawners link
│   │   ├── chrome/
│   │   │   ├── nav.ts                               # M  nav item "Spawners", path
│   │   │   └── nav.test.ts                          # M  nav item
│   │   ├── audit/
│   │   │   ├── describeAction.ts                    # M  noun "spawner", Run now action
│   │   │   ├── map.test.ts                          # M  noun
│   │   │   ├── changeRows.ts                        # M  change rows for audit fields name, triggerType, cron, timeZone
│   │   │   └── changeRows.test.ts                   # M  audit fields name, triggerType, cron, timeZone
│   │   ├── onboarding/
│   │   │   ├── checklist.ts                         # M  link to /desk/spawners
│   │   │   └── checklist.test.ts                    # M  link
│   │   ├── access/
│   │   │   └── deskAccess.route.test.tsx            # M  /desk/spawners
│   │   ├── auth/
│   │   │   └── orgResync.test.ts                    # M  /desk/spawners page path; trigger union fixtures
│   │   ├── projects/
│   │   │   └── projects.route.test.tsx              # M  /desk/spawners link; trigger union fixtures
│   │   └── setup/
│   │       ├── map.ts                               # M  rules row text from the trigger union
│   │       ├── map.test.ts                          # M  trigger union cases
│   │       ├── mutations.ts                         # M  rules step sends the trigger union
│   │       └── setup.route.test.tsx                 # M  /desk/spawners; trigger union, nested /trigger pointers
│   └── mocks/
│       ├── rules.ts                                 # M  scheduled, Off and Paused spawners
│       ├── dto/
│       │   ├── rules.ts                             # M  spawner DTO fixtures
│       │   └── runs.ts                              # M  scheduled ticketless run
│       ├── paged.ts                                 # M  paged spawners
│       ├── types.ts                                 # M  Rule view type gains kind, schedule, paused
│       ├── index.ts                                 # M  exports
│       ├── onboarding.ts                            # M  /desk/spawners
│       ├── shellMenus.tsx                           # M  label "Spawners", path
│       ├── mocks.test.ts                            # M  fixtures
│       └── msw/
│           ├── handlers.ts                          # M  rules handlers take the trigger union, Run now (202, 409)
│           ├── db.ts                                # M  spawner store
│           ├── contract.test.ts                     # M  fixtures parse with contracts, Run now handler
│           ├── agentScenarios.ts                    # M  spawner fixtures
│           ├── e2eLists.ts                          # M  spawner lists
│           └── e2eLists.test.ts                     # M  spawner lists with the trigger union
└── e2e/
    ├── mock/
    │   ├── rules.spec.ts → spawners.spec.ts         # R  spawner mock e2e
    │   ├── rules-layout.spec.ts                     # M  relabelled
    │   ├── side-nav.spec.ts                         # M  label and path
    │   ├── side-nav-states.spec.ts                  # M  path
    │   ├── agent-tabs.spec.ts                       # M  path
    │   ├── agents-delete.spec.ts                    # M  trigger union body, refusal copy
    │   ├── checklist.spec.ts                        # M  path
    │   ├── desk-default.spec.ts                     # M  path
    │   ├── lists-paging.spec.ts                     # M  paths
    │   ├── phone-pages.spec.ts                      # M  paths
    │   ├── resume-and-links.spec.ts                 # M  path
    │   ├── rule-agent.spec.ts                       # M  paths
    │   ├── rule-effort.spec.ts                      # M  paths
    │   ├── rule-model.spec.ts                       # M  path
    │   ├── run.spec.ts                              # M  scheduled run: Spawned by, Triggered by Schedule · owner
    │   ├── setup.spec.ts                            # M  setup copy
    │   └── project-audit.spec.ts                    # M  audit noun
    └── local/
        ├── spawners.spec.ts                         # A  command spawner still runs; Run now ticketless run; 409; agent delete refused
        ├── helpers.ts                               # M  rule create body with the trigger union
        ├── agents-multi.spec.ts                     # M  paths
        ├── agents-runs.spec.ts                      # M  paths
        ├── checklist.spec.ts                        # M  path
        ├── connection-health.spec.ts                # M  path
        ├── intake-linked.spec.ts                    # M  path
        ├── mixed-project.spec.ts                    # M  path
        ├── org-members.spec.ts                      # M  path
        ├── org-switch.spec.ts                       # M  paths
        ├── pagination.spec.ts                       # M  paths
        ├── platform-suspend-runs.spec.ts            # M  org suspended: row Paused, Run now refused with the reason
        ├── platform-system-prompt.spec.ts           # M  paths
        ├── plugin-removed.spec.ts                   # M  path
        ├── prompt-resource-rule.spec.ts             # M  path
        ├── rbac-agents.spec.ts                      # M  path
        ├── rbac-cast.ts                             # M  path
        ├── rbac-denials.spec.ts                     # M  path
        ├── rbac-desk-access.spec.ts                 # M  path
        ├── rbac-ownership.spec.ts                   # M  path
        ├── rbac-project-admin-audit.spec.ts         # M  path
        ├── rbac-project-admin-desk.spec.ts          # M  member/viewer: no Spawners nav, 403 on /desk/spawners, API refuses create, edit and Run now
        ├── rbac-project-admin.spec.ts               # M  paths
        ├── rbac-roles.spec.ts                       # M  path
        ├── rbac-scope.spec.ts                       # M  path
        ├── rbac-triggers.spec.ts                    # M  path
        ├── resources-admission.spec.ts              # M  path
        ├── resources-borrowing.spec.ts              # M  path
        ├── resources-compat.spec.ts                 # M  path
        ├── resources-lifecycle.spec.ts              # M  path
        ├── resources-over-allocated.spec.ts         # M  path
        ├── resources-platform-unset.spec.ts         # M  path
        ├── resources-runner-size.spec.ts            # M  path
        ├── rule-model.spec.ts                       # M  paths
        ├── run-author.spec.ts                       # M  path
        ├── run-effort.spec.ts                       # M  path
        ├── run-model.spec.ts                        # M  path
        ├── setup-agent-wizard.spec.ts               # M  path
        ├── side-nav-access.spec.ts                  # M  path
        ├── side-nav-project-access.spec.ts          # M  path
        ├── ticket-refs.spec.ts                      # M  path
        └── trigger-mode.spec.ts                     # M  path
```

```text
docs/adr/
├── 0106-ticket-intake-and-triggers.md   # M  schedule trigger, ticketless runs, dedupe on spawner + fire time, frozen spawner name and triggered_by, owner = last saver
└── 0111-agents-models-prompts-usage.md  # M  rule -> spawner wording, schedule prompt template
```

### Third-party libraries

| Library | New or existing | Used for | Approval |
| ------- | --------------- | -------- | -------- |
| `@temporalio/client` | existing | Schedules with cron and time zone | existing |
| `@temporalio/workflow` | existing | `SpawnerFireWorkflow`, typed search attribute `TemporalScheduledStartTime` | existing |
| Zod | existing | Request and DTO schemas, schedule refine, `TriggerConfig` / `RunTriggerConfig` unions that check every jsonb write and parse every read | existing |
| `Intl` (Node 22 and browsers) | existing (built in) | Time zones and wall-clock parts in the cron helper; zone list in the form | existing |

The cron helper is our own small helper in `packages/contracts`, with no new dependency; Temporal stays the source of truth for real firing times.

### Services and integrations

| Service | New or existing | How it is used |
| ------- | --------------- | -------------- |
| Temporal | existing | New per-spawner Schedules `spawn-{spawnerId}`, overlap SKIP, action `SpawnerFireWorkflow({ orgId, projectId, spawnerId })` |
| Postgres | existing | Migrations 0079 (schema) and 0080 (backfill) on `rules` and `runs` |
| Provider APIs | existing | None for scheduled runs (no ticket fetch or comment); command spawners unchanged |

### Configuration

No config change. No env var or flag; `SPAWNER_MIN_GAP_MINUTES = 15` is a constant in contracts. No project time-zone column.

### Other decisions

- Trigger storage (the human's decision): `rules` and `runs` keep a `trigger_type` column and one `trigger_config` jsonb for the trigger settings, in place of flat trigger columns, so a new trigger type needs no new column and no column sits empty for the other type. `trigger_comment_id` stays a column because its unique key stops a webhook and a poll from starting the same comment twice. The old trigger columns are dual-written in this release and dropped in the follow-up release (see Data model).
- Schedule: one Temporal Schedule per enabled schedule spawner, id `spawn-{spawnerId}`, spec `cronExpressions: [cron]`, `timezone`, overlap SKIP. It exists only while the spawner is schedule kind and On: one idempotent `sync` (create, falling back to update when it exists; update, falling back to create when missing; else delete, where a missing schedule is fine) after create, update, toggle and kind switch; `remove` on delete and on project delete (before the rows cascade). No pause/unpause; the database row is the only state.
- Schedule sync after commit is best effort (`bestEffort('sync schedule')` as `projects.service.ts`): a Temporal failure does not fail the save; the firing re-reads the row, so a stale schedule fires nothing; a missing schedule heals on the next save (Agent call, see below).
- Firing workflow: reads `TemporalScheduledStartTime` as `scheduledFor` (passed into the run's `trigger_config`) and calls activity `fireSpawner` (retry policy like poll, short timeout). Deterministic: no clock or IO in the workflow.
- `fireSpawner` -> core `processSpawnerFiring(tx, { spawnerId, scheduledFor, source: 'schedule' })` under `withOrg`: locks the `rules` row `FOR UPDATE`; skips (logged outcome) if gone, Off, not schedule kind, org suspended, code connection problem, owner null or without `run:create`; skips if a run from this spawner is active; inserts the run with `trigger_type = 'schedule'` and the `trigger_config` snapshot `{ cron, timeZone, scheduledFor }` (`runs_rule_scheduled_for_key` makes a retry a duplicate, outcome `duplicate`); after commit `startRunWorkflow` (the outbox sweep covers a failed start).
- The "active run of this spawner" guard lives in intake, because Temporal SKIP only covers overlapping firing workflows (seconds long); the row lock serialises a firing and a Run now (Agent call, see below).
- Run now: the API calls the same core function in-process with source `manual`, owner = caller (needs `rule:update` on the spawner), no `scheduledFor` (the run's `trigger_config` has none); Off is allowed, active run -> 409, Paused -> 409 with reason (Agent call, see below).
- Triggered by: a schedule firing writes `trigger_source = 'schedule'`, `owner_user_id` = the owner and `triggered_by` = the owner's `user.name` frozen at intake (a schedule has no provider login, so it holds the owner's Agent Desk user name; comment runs keep the commenter's login, as today; never an email; the same freeze as `rule_name`, so a later rename of the user does not rewrite history); a Run now run writes `trigger_source = 'manual'`, and `owner_user_id` and `triggered_by` = the presser's `user.name`. `RunDto` keeps `triggerSource`, `triggeredBy` and `ownerUserId` as they are (no new field); the web renders the clock icon and "Schedule · {triggeredBy}" when `triggerSource` is `schedule`, with the same actor display it uses for any `triggered_by` text. `triggered_by_external_id` stays null for both (Agent call, see below).
- Run workflow: no ticket comment at the end when `ticket_ref` is null (`run.activities.impl.ts`); everything else unchanged.
- Prompt: a ticketless run uses a new built-in `DEFAULT_SCHEDULE_PROMPT_TEMPLATE` (the repository line "Repository: <owner/name>. Work on its default branch. There is no ticket.", no ticket line, no "Arguments from the user" line (a firing has no command), no "report back on the ticket", same RAM and agentdesk-status lines), placeholder `{{repository}}` only; the skill line reads `Use the skill "<skill>" in <repo>.`; frozen into `runs.prompt_template`. The project's custom ticket template is not used (it needs `{{ticket_url}}`) (Agent call, see below).
- Runner and Kubernetes: no Job spec change. Name and cron never reach a shell, k8s spec or the prompt (rule 6).
- Provider adapters: no provider code; checkout through `codePart.checkoutRef`; ticketless runs post nothing to a provider (rule 3).
- Secrets: none new; name, cron and zone are not secrets; prompt as today (stored, run output redacted) (rule 5).
- Schedule stored as cron + zone only, in `rules.trigger_config`; presets map to cron in the form and `presetFromCron` maps back (Agent call, see below).
- Paused is not stored: it is derived at list read and at firing from the same checks: org suspended, code connection problem (`connectionProblem` side `code`), owner without `run:create` (schedule kind only). Missed firings are skipped, never caught up.
- Events: no new stream; the spawner list refetches on mutation and on Run now success.
- Logs: `spawner fired` / `spawner firing skipped` with orgId, projectId, spawnerId, scheduledFor, outcome; never prompt text.
- Scale: one schedule per enabled schedule spawner; `nextRunAt` from the helper, no Temporal call per row; owner access loaded once per distinct owner per list request.
- Sensitive paths: migrations (0079 runs/rules columns, constraints and indexes; 0080 backfill), run intake and run ownership (owner at firing), route access for the new param: `review:sensitive`.
- ADR: update ADR-0106 (schedule trigger, ticketless runs, dedupe on spawner + fire time, frozen spawner name, owner = last saver) and ADR-0111 (rule -> spawner wording, schedule prompt template) in the same PR. No new ADR.

## UI and Storybook

Screens and components this changes:

- New route `o.$org.p.$project.desk.spawners.tsx` (`/desk/spawners`): same guard (`rule:read`, project), same loader, chrome `item: 'rules'`, crumb "Spawners". Search: `page`, `spawner` (`new` | uuid), `tab` (`all` | `command` | `schedule`; bad input falls back to `all`), validated with Zod with a fallback and kept in the URL (frontend.md §2, §4).
- `o.$org.p.$project.desk.rules.tsx` becomes a `beforeLoad` redirect to `/desk/spawners` with `replace: true`, mapping `?rule=` to `?spawner=` and keeping `page` (pattern of `desk.index.tsx`).
- Nav label "Routing rules" -> "Spawners" (`features/chrome/nav.ts`, `pageTitle.ts` DESK_CRUMB, `mocks/shellMenus.tsx`); icon `rule` kept; `projectPaths().rules` points at `/desk/spawners`. Chrome key `rules` and `rights.rules` stay. Web API client paths in `features/desk` stay on `/rules`; the Run now call is added.
- Web-internal names (`RuleForm`, `RuleRow`, `RuleSentence`, `DeskRules` files and hooks) stay; only visible copy and the web path change (the API paths stay `/rules`).
- Reused: SidePane, Field, Select, SegmentedControl, TextInput (type time/number), PrefixInput, LabelInput, TextArea, Toggle, Tabs, Dialog, Banner, InlineStatus, Popover, Pagination, EmptyState, PageHeader, ModelPicker, EffortPicker, PromptSystemPart, GuardsCard, Icon (`rule`, `clock`, `play`).
- Reused unchanged: `ModelPicker` and `EffortPicker` in the Who section; their existing stories stay. The pane footer's `Button variant="danger" icon="trash"` for Delete spawner, on the left, with its label changed from "Delete rule".
- Changed: `RuleForm` (sections When/What/Who with section headings, Name field, trigger type, Enabled field removed), `RuleSentence` (schedule wording, requirement sentence order; the sentence holds no spawner name), `RuleRow` (kind icon, name in bold before the sentence, schedule stat, paused reason, Run now in menu), `DeskRules` (title, tabs, empty per tab, header switch, footer labels, delete confirm), `SidePane` (optional header actions slot for the switch), `RunRow` / `RunFacts.RuleText` (spawner name for ticketless runs; Triggered by "Schedule · <owner>"), `ActorRef` in `RunSidePanel` (schedule variant), `RunSidePanel` ("Rule" fact renamed "Spawned by"; a "Spawned by" section in place of Ticket; collapsed rail), `RunDetail` (header and cancel popover for ticketless runs), `NeedsYouBanner` (ticketless run), Runs list column, grouping and search help, Setup4/SetupReady/FollowUpRule copy, Skills delete warning and DeleteAgentDialog banner wording, audit noun (`describeAction.ts` `rules: 'routing rule'` -> `'spawner'`).
- New: `ScheduleFields` (Repeats, At, On, Time zone, Custom cron), `NextRuns` (three times, invalid/empty states), `DeleteRuleDialog` (confirm, deleting, error). Each gets a story (rule 10).
- Runners (#550, `docs/superpowers/specs/2026-12-18-runners-design.md`) add a fourth section, Where, after Who: a Runner select listing the project's runners with "Project default" first (`rules.runner_id` null follows the default runner), shown to a role with `setup:read` and editable with `rule:create` / `rule:update`; the spawner row shows a runner chip and the run detail a Runner fact. Intake records the picked runner (or the default) on the run, which keeps it. `packages/core/src/runners/resolve.ts`, `packages/core/src/intake/process-ticket-event.ts`
- Setup step keeps a command spawner only (the form there shows By command fixed, no type switch) (Agent call, see below).
- States:
  - Spawners page: loading (route pending Skeleton, as today), empty per tab ("No spawners yet" / "No command spawners" / "No scheduled spawners"), error (route Banner + Retry), pagination busy, permission-denied (route 403 EmptyState, existing guard).
  - Row: default, disabled (faint text, as today), selected, agent-credential warning, missing-skill warning, paused (InlineStatus with the pause icon, "Paused: <reason>", stat "Next run: none while paused"), Run now pending (menu item disabled, `aria-busy`), Run now disabled while Paused (the reason shown under the menu item, which it describes). The More menu of a scheduled row lists Run now, Edit, Delete; a command row lists Edit, Delete.
  - Runs list: ticketless row (schedule or manual run) shows "Spawned by <name>" with the clock icon in place of TicketRef and title; no Open in provider link; its Spawner cell shows the spawner name (a command run shows its command, as today). Grouped mode: a spawner's ticketless runs form one group headed by the clock and "Spawned by <name>", with no run count and no open link.
  - Run detail: the header reads "Spawned by <name>" in place of "<command chip> on <ticket>"; an ended ticketless run has no View issue / View PR button; the cancel popover leaves out its sentence about the "cancelled" ticket comment. Side panel: a "Spawned by" section (clock icon and the name in bold, note "No ticket. The run works on the repository's default branch.") replaces the Ticket section; "Chain on this ticket" is hidden; the collapsed side rail shows the clock with "Spawned by <name>" before the status.
  - NeedsYouBanner on a ticketless run: "Run <id> needs you. <skill> spawned by <name> asked a question <time ago>." in place of "<skill> on <ticket> …".
  - Model field (`ModelPicker` unchanged): Default model first; the provider list when the agent's models load; standard names with a reason note when they cannot (`fallbackNote` per reason: unreachable, rejected, disabled and the others it has today); Other model… with a text input, 1 to 200 characters, an empty Other blocks save; reset to Default model on agent change; agent gone -> help "The model of the deleted agent. Pick an agent to see its models."
  - Effort field (`EffortPicker` unchanged): Default first, then only the agent kind's levels; disabled when the kind has none (with the no-setting note) or its levels are unknown; a saved level the kind no longer lists stays shown; on agent change the level stays when the new agent kind also takes it, and is cleared to Default otherwise.
  - Pane footer: new -> left empty, right Cancel + Save spawner; edit -> left Delete spawner (danger), right Cancel + Save changes.
  - Form: saving (Save `aria-busy`), form error banner, field errors, agents loading/locked/gone (as today), skill gone (`withCurrent`), Next runs computing (three skeleton lines, `aria-busy`)/valid/invalid ("Fix the schedule to see the next runs."). The first switch to On a schedule starts the schedule on Daily at 09:00 in the browser's zone; a saved zone missing from the browser's list stays selectable.
  - Next runs (valid): the heading "Next runs" with the zone beside it, then three times in the form "Mon 21 Dec, 09:00".
  - Delete dialog: confirm, deleting (both buttons disabled, "Deleting…"), error (Banner with the problem title, e.g. "Something went wrong", and "Request ID: <id>").
- Visual system: tokens only, no new color, font or spacing (frontend.md §5). Closest screen: the current Desk Routing rules page (DeskRules split list + SidePane). Section headings reuse the pane's existing h3 style; spacing from `Composites.module.css` `form`/`grid2`.
- Layout: Desk page fits the window: header, tabs and pane footer fixed; list and pane body scroll. Below 1024px the pane replaces the list (existing `data-pane-open`). The form grid collapses to one column as today; phone stories as today.
- Role-based UI: only owner and admin hold `rule:*`; member/viewer have no `rule:read`, so no Spawners nav and a 403 on the URL (existing guard). Every control is shown to those who reach the page. Run now needs project `rule:update` (the edit permission) and is hidden in the More menu without it (UI only; the API is authoritative).
- Accessibility: header switch is a Toggle labelled "Enabled" with visible "On"/"Off" text. Row toggle `aria-label` "Enable spawner <name>"; edit button "Edit spawner <name>"; More "More actions for <name>". Kind icon decorative plus sr-only "By command"/"Scheduled". Tabs from ds (roving tabs). Dialog focus trap and return to the opener (footer Delete or the row's More button). Next runs as a list with `aria-live="polite"`. Section headings When, What, Who in that order: h3 in the pane (under its h2 title), h2 on the setup page (under its h1). The When segmented control is labelled by the "When" heading. The Spawners tab strip is labelled "Spawner kind"; the list region "Spawners list". Next runs has its own heading. Focus returns to the opener on pane close (existing).
- Data on screen: reads the rules page (with `tab` as the `triggerType` list filter), allSkills, allAgents, agentModels, promptPreview (as today). Writes: save (invalidate the rules key), toggle (optimistic, existing), delete (invalidate), Run now (new mutation; invalidates the runs keys on success; no optimistic update). Next runs is computed from the draft live with the contracts cron helper, no request per keystroke; the row's `nextRunAt` comes from the DTO. The What section's prompt preview shows the ticketless system lines for a schedule spawner: the repository line "Repository: <owner/name>. Work on its default branch. There is no ticket.", then the RAM and agentdesk-status lines; no ticket line, no "Arguments from the user" line and no "report on the ticket" line.
- Forms: TanStack Form validated by the contracts request schema (discriminated on trigger kind), problem pointers mapped to fields with `fieldErrorsFromProblem`, input kept on failure, pending Save (frontend.md §11). Errors show after the first submit, then revalidate on change (existing `revalidateLogic`). Time zone default `Intl.DateTimeFormat().resolvedOptions().timeZone`, list from `Intl.supportedValuesOf('timeZone')`. Model: the Other model… value is validated 1 to 200 characters (contracts `AgentModelId`); an empty Other blocks save with the field error; a 422 unknown model maps to the Model field. Effort: the value must be one of the agent kind's levels (`assertEffortSupported`, 422 -> Effort field). Prompt counter and "Don't paste passwords or tokens. This text is stored." kept.

User flows:

1. Create by command: New spawner -> pane "New spawner" -> When = By command (default) -> Command, Posted on, labels -> What -> Who -> header switch (On by default, as today `enabled: true`) -> Save spawner -> pane closes, list refetches.
2. Create on a schedule: When = On a schedule -> Repeats -> At / On / Time zone (or Custom cron) -> Next runs preview updates as fields change -> Name (required) -> What -> Who -> Save spawner.
3. Edit: row click or More > Edit -> pane "Edit spawner" -> Save changes (only changed fields sent, as `rules.form.ts` does today). The trigger type can be switched; the other type's fields stay in the draft until save so switching back loses nothing; only the chosen type is sent (Agent call, see below).
4. Toggle on the row: saves at once, optimistic with rollback and toast (frontend.md §3, existing `useToggleRule`). Header switch: part of the draft, saved with the form.
5. Delete: footer Delete spawner (edit only, footer left, danger variant, trash icon) or More > Delete -> dialog "Delete the spawner <name>?" Keep it / Delete spawner -> on success the pane of that spawner closes; on failure the dialog shows the error (DeleteAgentDialog `error` state pattern).
6. Run now (scheduled rows): More > Run now -> mutation -> toast "Run started", or an error toast with the problem title. Enabled on an On or Off spawner; while Paused it is disabled with the pause reason as its help text. A 409 (a run from this spawner is still active) shows "A run from this spawner is still going." and the row stays as it was.
7. Failure paths: 409 command taken -> Command field error; 409 name taken -> Name field error; 422 skill/agent/effort/model -> their field (as today); invalid cron or gap under 15 minutes -> Repeats/Cron field error; unmapped -> form Banner; input kept (frontend.md §11).
8. Who, change agent: picking another agent resets Model to the default model (null); Effort stays when the new agent kind also takes the chosen level and is cleared to Default otherwise, as today's `RuleForm.tsx` does (decided by the human: keep today's behaviour); the Effort list shows only the new agent kind's levels.

Copy:

- Page title "Spawners"; meta "A spawner starts runs: when a command is posted on a ticket, or on a schedule."; New spawner; pane titles "New spawner" / "Edit spawner"; Save spawner / Save changes; Delete spawner; footer help "Saving does not touch the repo. Spawners apply to comments posted after you save, or from the next scheduled time."
- Tabs: All, By command, Scheduled. When options: By command, On a schedule. Repeats: Hourly, Daily, Weekdays, Weekly, Custom (cron). Fields: Name, Repeats, At, Minute past the hour, On, Time zone, Cron, Next runs.
- Sentence: "When /update-wiki is posted on an issue labelled docs, run skill update-wiki with the project default agent." / "On Mondays at 09:00 Asia/Saigon, run skill update-wiki with the project default agent." Other presets: "Every hour at :15", "Every day at 09:00", "On weekdays at 09:00", "On schedule 0 9 * * 1 (Asia/Saigon)" (Agent call, see below).
- Row stats: command rows as today (`ruleStats`); scheduled rows "Next run <relative>" (for example "Next run in 3 days"), "Next run: none while off" and "Next run: none while paused". Paused row status "Paused: <reason>".
- Empty states: "No spawners yet" / "A spawner starts runs when a command like /code-build is posted on a ticket, or on a schedule. Add one to start runs." (All); "No command spawners" / "A command spawner starts a run when a comment on a ticket starts with its command." (By command); "No scheduled spawners" / "A scheduled spawner starts a run on the default branch at the times you pick, with no ticket." (Scheduled).
- Sentence detail: the summary sentence and the row sentence hold no spawner name; the Daily, Weekdays and Hourly wordings carry no time zone, Weekly does ("On Mondays at 09:00 Asia/Saigon") and Custom names it in brackets. With an agent picked the sentence ends "with agent <agent>.", a custom prompt reads "run a custom prompt".
- Warning: "<agent> has no working credential. Runs from this spawner will fail."
- Agent locked (no `agent:read`): the Agent select is locked with the help "You can't see the agent list. This spawner keeps its agent."
- Who copy kept from today: Model "Default model", "Other model…", model help "Default model of <agent> is <model>, set on Agent & settings."; Effort "Default" then the kind's levels. Footer left "Delete spawner" (danger) on edit only; footer right "Cancel" + "Save spawner" (new) / "Save changes" (edit).
- Delete dialog: title "Delete the spawner <name>?", body "Runs it started stay on the Runs page.", Keep it / Delete spawner / Deleting…
- Run detail fact "Spawned by" (command chip + name, or name alone); Runs list column header "Spawner". Triggered by (Runs list `RunRow` actor cell and the run detail fact): a run a schedule started shows the clock icon and "Schedule · <owner>" (owner = the spawner's owner recorded on the run, BR-24); a Run now run and a comment run show the person's avatar and name as today. <owner> is the owner's Agent Desk user name held in `triggered_by` (a schedule has no provider login; comment runs keep the commenter's login, as today), and the web shows it with the same actor display it uses for any `triggered_by` text. The clock icon is decorative (`aria-hidden`; the visible word "Schedule" names it) (Agent call, see below).
- Paused reasons: "A connection needs reconnecting", "Organization suspended", "Owner can no longer start runs". Run now 409 toast: "A run from this spawner is still going."; success toast "Run started".
- Setup: "Add your first spawner", "Save spawners and finish", "Also add the follow-up spawner"; ready page "Add a spawner to trigger runs" / "No spawner yet".
- Name help: "Shown in the list and on runs. Leave empty to use the command." (command; the empty Name shows the command, "/<command>", as its placeholder) / "Shown in the list and on runs." (schedule), required error "Give the spawner a name." (schedule). Name taken: "Another spawner in this project is called <name>." Command taken: "A spawner for /<command> already exists in this project."
- Schedule fields: Minute past the hour help "0 to 59."; On (Weekly) select Monday, Tuesday, Wednesday, Thursday, Friday, Saturday, Sunday; Cron help "Five fields: minute hour day month weekday. Runs at least 15 minutes apart.", placeholder "0 9 * * 1"; Cron errors "Use five fields: minute hour day month weekday." (malformed) and "Runs at least 15 minutes apart. This cron runs every 5 minutes." (too often).
- Prompt placeholder: "Tell the agent what to do in the repository" (schedule) / "Tell the agent what to do on the ticket" (command, as today).
- Run pages: side panel note "No ticket. The run works on the repository's default branch."; collapsed rail "Spawned by <name>"; NeedsYouBanner "<skill> spawned by <name> asked a question"; Runs search help "Search looks at ticket numbers, titles and labels, run numbers, spawner names and commands, and who triggered the run."
- Other renamed copy: DeleteAgentDialog body "Spawners and runs stop using it. Run history keeps its name.", banner "A spawner uses this agent" / "<n> spawner names it: <command>. Point it at another agent first, then delete." ("spawners name" for more than one); Skills delete warning "Spawner <command> uses this skill. It will be disabled, and comments with that command will show as ignored." ("Spawners … use" for more than one; command spawners only, scheduled spawners are not named there); Setup intro "A spawner turns a comment command into a run. We filled in the one most people start with."; ready page "Nothing in <repo> can start a run until a spawner maps a comment command to a skill or prompt.", "You skipped this step. Add a spawner to let a comment command start a run.", button "Add a spawner"; follow-up toggle label "Also add <command> spawner".
- frontend.md §8 forbids rewriting existing copy in a code PR, but this rename is the requested change; copy changes are scoped to the rule -> spawner rename and the new fields.

Storybook:

- The next stories below are the human-reviewed drawing of this UI, fed from the folder's own `mocks` fixtures (`mocks/rules.ts` scheduled and paused spawners, `mocks/types.ts` `Rule`, ticketless `RunSummary` and `TicketGroup`); the new screen stories go into `screens/storyIds.ts` when they are promoted.
- Not drawn (wiring, done in the implementation): DTO fixtures, the route, the list filter, the Run now mutation, MSW handlers, the `Intl` time zone list and the browser default zone.

Next stories: `apps/web/design/next-stories/spawners/`: every story under the title prefix `Next/spawners/`, each `<title>#<export>`:

  - `Next/spawners/Components/ChainTimeline`: RunningWithFuture, IdleMidChain, FailedWithReissue, Empty, OnPullRequest
  - `Next/spawners/Components/DeleteAgentDialog`: Confirm, Deleting, BlockedByRule, BlockedByOpenRun, ServerError, HostileName, Phone
  - `Next/spawners/Components/DeleteRuleDialog`: Confirm, ConfirmCommand, Deleting, ServerError, HostileName, Phone
  - `Next/spawners/Components/FollowUpRule`: On, Off
  - `Next/spawners/Components/NeedsYouBanner`: Default, ReadOnly, NoTicketLink, OnMergedPr
  - `Next/spawners/Components/NextRuns`: Valid, Invalid, Computing
  - `Next/spawners/Components/RuleForm`: CodeBuild, CodeReview, MissingSkill, WithErrors, SkillMode, PromptEmpty, PromptFilled, PromptOverLimit, PromptPreviewLoading, PromptPreviewError, WithModelField, ModelPicked, ModelTyped, ModelLoading, ModelListError, ModelFieldError, AgentProjectDefault, AgentPicked, AgentsLoading, AgentLocked, AgentGone, CommandSpawner, ScheduleWeekly, ScheduleHourly, ScheduleDaily, ScheduleWeekdays, ScheduleCustom, ScheduleCustomInvalid, ScheduleNextRunsComputing, ScheduleNameRequired, SchedulePrompt, AgentCredentialWarning, SetupCommandOnly
  - `Next/spawners/Components/RuleRow`: Enabled, Selected, Disabled, MissingSkillWarning, CustomPrompt, ActionsMenuOpen, NoActions, ProjectDefaultAgent, AgentCredentialWarning, CommandNamed, Scheduled, ScheduledOff, PausedConnection, PausedOrgSuspended, PausedOwner, ScheduledMenuOpen, RunNowPending, RunNowDisabledPaused, ScheduledNoRunNow, CommandNoRunNow
  - `Next/spawners/Components/RuleSentence`: SlotsIssue, SlotsPullRequest, SlotsAny, Plain, PlainPullRequest, SlotsProjectDefault, PlainProjectDefault, SlotsCommandLabelled, SlotsWeekly, SlotsHourly, SlotsDaily, SlotsWeekdays, SlotsCustom, PlainWeekly, PlainCustomPrompt
  - `Next/spawners/Components/Run facts`: Notes, Stats, Actors, PopoverContents
  - `Next/spawners/Components/RunRow`: Succeeded, LongRoutingRule, NoRoutingRule, EveryStatus, IdleWithActions, Running, BoardTicket, MixedRefs, ChangeRequestNotOpened, Connectors, Ungrouped, UngroupedLongTitle, GroupHeader, LongTitle, TicketLinks, GroupHeaderIssueAndPr, GroupHeaderSeveralPrs, GroupHeaderLongChain, GroupHeaderSplitPr, GroupHeaderPrRunsOnly, PrStates, GroupHeaderPrStates, Usage, RunningTask, BackgroundWaitWithTask, NeedsYouQuestionWithTask, NeedsYouQuestionOnly, IdleStillOn, TaskLongText, ScheduledRun, RunNowRun, GroupHeaderSpawner
  - `Next/spawners/Components/ScheduleFields`: Hourly, Daily, Weekdays, Weekly, Custom, CustomCronTooOften, CustomCronMalformed, ZoneNotInList
  - `Next/spawners/Components/SidePane`: EditRule, Narrow, WithHeaderActions, WithHeaderActionsOff
  - `Next/spawners/Components/TopBar`: OrgLevel, CreateOrg, NoOrg, ProjectLevel, ProjectSettings, LongOrgName, RunLevelCrumbs, LoadingCrumb, LongNames, PlatformLevel, PlatformOrgLoading, WithOpenMenu, WithOpenMenuExpanded
  - `Next/spawners/Screens/Desk`: DeskSkills, DeskSkillsHistoryUnavailable, DeskSkillsSetupWarning, DeskSkillsPreview, DeskSkillsPreviewEmpty, DeskSkillsPreviewLoading, DeskSkillsPreviewError, DeskSkillsPreviewDiagramLoading, DeskSkillsDiff, DeskSkillsDiffEmpty, DeskSkillDelete, DeskSkillsSubmitting, DeskSkillsSubmittedForReview, DeskSkillDeleteSubmitting, DeskSkillDeleteSubmittedForReview, DeskRulesAgent, DeskRulesAgentGone, DeskRulesAgentLoading, DeskRulesAgentLocked, DeskRulesAgentWarning, DeskRulesAgentFitsViewport, DeskRulesAgentPrompt, DeskRulesAgentPromptNew, DeskRulesAgentPromptError, DeskRulesAgentNewRuleError, DeskSpawnersSchedule, DeskSpawnersScheduledTab, DeskSpawnersCommandTab, DeskSpawnersEmptyScheduled, DeskSpawnersEmptyCommand, DeskSpawnerNewSchedule, DeskSpawnerNewCommand, DeskSpawnerEditSchedule, DeskSpawnerCustomCronError, DeskSpawnerNameError, DeskSpawnerNameTaken, DeskSpawnerPaused, DeskSpawnerRunNowPending, DeskSpawnerRunNowToasts, DeskSpawnerDeleteConfirm, DeskSpawnerDeleteError, DeskSpawnerAgentWarning, DeskAgentGitHub, DeskAgentGitHubPolling, DeskAgentGitHubCheckingNow, DeskAgentGitHubCheckRefused, DeskAgentGitHubTriggerError, DeskAgentGitHubLoading, DeskAgentGitHubError, DeskAgentConnection, DeskAgentConnectionNeedsReconnect, DeskAgentConnectionUnavailable, DeskAgentConnectionNoPlugins, DeskAgentConnectionNotSet, DeskAgentConnectionPickerSelected, DeskAgentConnectionPickerLoading, DeskAgentConnectionPickerError, DeskAgentConnectionPickerEmpty, DeskAgentConnectionPickerNeedsReconnect, DeskAgentConnectionRepositoryOnly, DeskAgentConnectionBoardOnly, DeskAgentConnectionBoardNamed, DeskAgentConnectionChanging, DeskAgentConnectionSaving, DeskAgentConnectionSaveRefused, DeskAgentConnectionClearConfirm, DeskAgentConnectionClearBoardConfirm, DeskAgentConnectionClearing, DeskAgentConnectionClearRefused, DeskAgentConnectionWebhookNotWorking, DeskAgentConnectionSame, DeskAgentConnectionMixed, DeskAgentConnectionSettingUp, DeskAgentConnectionWebhookUnavailable, DeskAgentConnectionWebhookMissing, DeskAgentConnectionSaveError, DeskAgentConnectionLoading, DeskAgentConnectionError, DeskAgentLimits, DeskAgentLimitsSaving, DeskAgentLimitsFieldErrors, DeskAgentLimitsError, DeskAgentLimitsReadOnly, DeskAgentLimitsRunner, DeskAgentLimitsRunnerSaving, DeskAgentLimitsRunnerReadOnly, DeskAgentLimitsRunnerAboveMax, DeskAgentLimitsRunnerFieldErrors, DeskAgentLimitsNoLimits, DeskAgentLimitsPlatformUnset, DeskAgentLimitsUsageLoading, DeskAgentLimitsUsageError, DeskSetup, DeskSetupTest, DeskSetupStale, DeskSetupConflict, DeskSetupEmpty, DeskSetupVersionsError, DeskSetupLoading, DeskSetupLoadError, DeskRulesAgentPaged, DeskRulesAgentEmpty, DeskSkillsPaged, DeskSkillsEmpty, DeskSkillsNew, DeskSetupPaged, DeskSetupVersionsLoading, DeskSetupVersionsEmpty, DeskAudit, DeskAuditLoading, DeskAuditEmpty, DeskAuditError, DeskAuditPaged, DeskAuditInvitationNoEmail, DeskAuditInvitationExpired, DeskAuditResourceLimits, DeskMembers, DeskMembersLoading, DeskMembersEmpty, DeskMembersError, DeskMembersPaged, DeskMembersForbidden, DeskMembersRowMenu, DeskMembersBusy, DeskMembersAdd, DeskMembersAddSearch, DeskMembersAddNoMatch, DeskMembersAddAllAdded, DeskMembersAddFieldErrors, DeskMembersAddSaving, DeskMembersAddFormError, DeskMembersAddAlreadyOnProject, DeskMembersAdded, DeskMembersInvite, DeskMembersInviteCreated, DeskMembersChangeRole, DeskMembersChangeRoleSaving, DeskMembersChangeRoleError, DeskMembersRoleChanged, DeskMembersRemoveConfirm, DeskMembersRemoving, DeskMembersRemoved, DeskMembersGone, DeskSetupEnvironment, DeskSetupEnvironmentEmpty, DeskSetupEnvironmentLoading, DeskSetupEnvironmentError, DeskSetupEnvironmentAdding, DeskSetupEnvironmentAddSecret, DeskSetupEnvironmentEditing, DeskSetupEnvironmentSaving, DeskSetupEnvironmentSecretReplace, DeskSetupEnvironmentRemove, DeskSetupEnvironmentFieldErrors, DeskSetupEnvironmentNameTaken, DeskSetupEnvironmentLimit, DeskSetupEnvironmentSaveError, DeskSetupEnvironmentGone, DeskSetupEnvironmentPaged, DeskSetupEnvironmentAdded, DeskSetupEnvironmentReadOnly, DeskSetupEnvironmentSecretsReadOnly, DeskSetupEnvironmentTesting, DeskSkillsSideMenu, DeskSetupSideMenu, DeskRulesForbiddenSideMenu, DeskRulesSideMenu, DeskRulesSideMenuSetupWarning, DeskAgentSideMenu, DeskRulesPhone, DeskRulesPromptPhone, DeskSpawnersPhone, DeskSpawnerNewSchedulePhone, DeskSpawnerDeleteConfirmPhone, DeskSkillsPhone, DeskAgentGitHubPhone, DeskAgentConnectionNotSetPhone, DeskAgentLimitsPhone, DeskSetupPhone, DeskMembersPhone, DeskAuditPhone
  - `Next/spawners/Screens/Run detail`: RunStarting, RunRunning, RunIdle, RunIdleReadOnly, RunReconnect, RunSucceeded, RunSucceededMixed, RunChangeRequestNotOpened, RunPrompt, RunFailed, RunWaiting, RunBlockedNoLimits, RunBlockedNoProjectLimits, RunBlockedPlatformUnset, RunFailedTooBig, RunSetupFailed, RunTimedOut, RunCancelled, RunPaused, RunPausedResuming, RunResumeFailed, RunSucceededKept, RunReopened, RunSucceededReopenUnavailable, RunExpired, RunStopped, RunSucceededFinished, RunStoppedPodLost, RunStoppedPodLostGaveUp, RunStoppedPodLostGaveUpOnce, RunStoppedCrashedGaveUp, RunStoppedAutoResumeWaiting, RunStoppedAutoResumeFailedGaveUp, RunRunningAutoResume, RunTranscriptStates, RunRunningStop, RunIdleEnding, RunIdleActionPending, RunPrMerged, RunPrMergedCollapsed, RunSucceededUsage, RunSucceededUsageCollapsed, RunSucceededUsageModelsCollapsed, RunSucceededUsageMultiModel, RunSucceededUsageUnpriced, RunSucceededUsagePartial, RunSucceededUsageNonePriced, RunSucceededUsageReasoning, RunSucceededUsageZero, RunSucceededUsageNone, RunSucceededUsagePriceRange, RunRunningUsage, RunRunningUsageReconnecting, RunIdle1024, RunIdleSideCollapsed, RunIdleSideExpanded, RunRunningSideMenu, RunRunningStopSideMenu, RunIdlePhone, RunIdlePhoneDetails, RunReconnectPhone, RunRunningPhoneCancelConfirm, RunStoppedPhone, RunActivityRunning, RunActivityDelegated, RunActivityObserved, RunActivityLoading, RunActivityError, RunActivityEmpty, RunActivityStale, RunActivityCapReached, RunActivityLongText, RunActivityCodex, RunActivityLegacy, RunActivityIdleWithHelper, RunActivityFinished, RunScheduled, RunRunNow
  - `Next/spawners/Screens/Runs`: Runs, RunsQueuedOnly, RunsWaiting, RunsBlockedNoLimits, RunsBlockedPlatformUnset, RunsSearchEmpty, RunsSearchLoading, RunsProblems, RunsProblemsWebhookSilent, RunsProblemsPolling, RunsProblemsEmpty, RunsPaged, RunsFlatPaged, RunsPageLoading, RunsLinked, RunsLinkedSeveralPrs, RunsLinkedSplitPr, RunsLinkedFiltered, RunsLinkedLongChain, RunsPagedLinkedPrOnly, RunsChangeRequestOnly, RunsPagedLinkedIssueOnly, RunsPageLoadingLinked, RunsEmpty, RunsProblemsPaged, RouteLoading, RouteError, RunsPrStates, RunsProblemsPrStates, RunsUsage, RunsPageLoadingUsage, RunsSideMenu, RunsSideMenuMember, RunsSideMenuLoading, RunsSideMenuError, RunsSideMenuRepoWarning, RunsSideMenuRepoError, RunsSideMenuRepoNoBranch, RunsSideMenuBoard, RunsSideMenuBoardReconnect, RunsSideMenuBoardUnavailable, RunsConnectionMissing, RunsConnectionMissingMember, RunsConnectionNeedsReconnect, RunsNoRepository, RunsNoRepositoryMember, RunsNoBoard, RunsNoBoardMember, RunsGitAccessMember, RunsProviderUnavailable, RunsUnlinkedBanner, RunsSideProjectSwitcher, RunsSideProjectSwitcherEmpty, RunsSideProjectSwitcherError, RunsSideProjectSwitcherLoading, RunsSideProjectSwitcherNoCreate, RunsNotFoundSideMenu, RunsNeedsYouNotFound, RunsPhone, RunsPhoneDrawer, RunsWithTasks, RunsTaskLongText, RunsSpawned, RunsSpawnedUngrouped
  - `Next/spawners/Screens/Setup`: Setup1NameOnly, Setup2DefaultAgent, Setup2DefaultAgentFallback, Setup2AgentClaude, Setup2AgentCodex, Setup2AgentCodexRunner, Setup2AgentCodexRunnerFieldErrors, Setup2AgentOpenCode, Setup2AgentRejected, Setup2AgentSaving, Setup2AgentFieldErrors, Setup2AgentNoneChosen, SetupWorkspace, SetupWorkspaceStart, SetupWorkspaceRunning, SetupWorkspaceFailed, Setup3, Setup4, Setup4Skip, Setup4Prompt, SetupReady, SetupReadyWithWarning, SetupReadyPolling, SetupReadyMixed, SetupReadyNoRule, Setup3ExitSetup, Setup3PreviewDialog, Setup4ExitSetup, SetupReadyExitSetup, Setup1Phone, Setup2Phone, Setup2AgentPickedPhone, Setup2AgentRejectedPhone, Setup3Phone, Setup3PhoneDrawer, Setup3PreviewDialogPhone, Setup4Phone, SetupReadyPhone

**Blocker: stories first.** The plan's first task promotes the next stories into `apps/web/src`; before it is done, no task that implements this UI in `apps/web/src/{app,features}` or wires it to data starts. No UI implementation work begins until that is done.

## Testing

Confirmed by the human at planning time.

Each behaviour is proved at the lowest layer that proves it (`docs/conventions/testing.md` §1). Renamed e2e specs keep their cases; text naming "Routing rules" is updated, never deleted or skipped. Mock e2e uses `timezoneId` and `page.clock.setFixedTime` as in `invite-dialog.spec.ts`.

| Rule | Behaviour | Layer | Where the test lives | E2E env |
| ---- | --------- | ----- | -------------------- | ------- |
| BR-1 | Spawners nav and page at `/desk/spawners` | e2e | `apps/web/e2e/mock/spawners.spec.ts`; sidebar TC-6.4 relabelled | mock |
| BR-2 | `/desk/rules` redirects, `?rule=` kept as `?spawner=` | component + e2e | `apps/web/src/features/desk/rules.route.test.tsx`; `spawners.spec.ts` | mock |
| BR-3 | Existing rules become command spawners (same id, name = command, `trigger_type` command, `trigger_config` from the old columns by 0080, `runs.rule_id` kept) and still route | integration + unit + e2e | `packages/db/test/migrate.int.test.ts`; `apps/api/test/rules.int.test.ts` (list); `packages/core/test/router.test.ts`, existing `packages/core/test/intake.int.test.ts` cases unchanged and green; `apps/web/e2e/local/spawners.spec.ts` (command spawner from a comment) | local |
| BR-4 | Form order Name, When, What, Who; header switch; summary at top | e2e | `spawners.spec.ts` | mock |
| BR-5 | Summary sentence updates | e2e | `spawners.spec.ts` | mock |
| BR-6 | Empty name on a command spawner defaults to the command | contract + integration + e2e | `packages/contracts/src/schemas/rules.test.ts`; `rules.int.test.ts`; `spawners.spec.ts` | mock |
| BR-7 | Empty name on a scheduled spawner is a field error | contract + e2e | `rules.test.ts`; `spawners.spec.ts` | mock |
| BR-8 | Duplicate name (any case) is 409, field error | integration + e2e | `rules.int.test.ts`; `spawners.spec.ts` | mock |
| BR-9 | Command checks unchanged | e2e | `spawners.spec.ts` | mock |
| BR-10 | Fields per trigger type | contract + e2e | `rules.test.ts` (it.each over presets); `spawners.spec.ts` | mock |
| BR-11 | Malformed cron or gap under 15 minutes refused (14 rejected, 15 accepted; shell characters 400) | contract + integration + e2e | `rules.test.ts`; `rules.int.test.ts` (400 pointers under `/trigger`); `spawners.spec.ts` | mock |
| BR-12 | Next runs lists three fire times; hint while invalid | unit + e2e | `packages/contracts/src/schedule.test.ts` (injected `now`, Asia/Saigon and America/New_York across a DST change, weekday/Weekly edges, every preset, invalid cron); `apps/worker/test/schedules.test.ts` parity with Temporal `describe().info.nextActionTimes` on the local dev server; `spawners.spec.ts` | mock |
| BR-13 | Time zone defaults to the browser's; bad zone 400 | contract + e2e | `rules.test.ts`; `spawners.spec.ts` | mock |
| BR-14 | What and Who checks unchanged | e2e | `spawners.spec.ts` | mock |
| BR-15 | Trigger type switch keeps id, moves tab, keeps only chosen settings | e2e | `spawners.spec.ts` | mock |
| BR-16 | Header switch saves with the form; cancel leaves it | component + e2e | `DeskRules` pane component test; `spawners.spec.ts` | mock |
| BR-17 | Row switch saves at once; rollback with toast | component + e2e | `RuleRow` component test; `spawners.spec.ts`; router unit `ignores a disabled rule` stays | mock |
| BR-18 | Footer layout for create vs edit | component + e2e | pane component test; `spawners.spec.ts` | mock |
| BR-19 | Delete confirm from footer and More menu; Keep it changes nothing | component + e2e | `DeleteRuleDialog`, pane, `RuleRow` More menu (Testing Library + user-event); `spawners.spec.ts` | mock |
| BR-20 | Deleted spawner leaves the list; runs stay | component + e2e | `spawners.spec.ts` | mock |
| BR-21 | Row content and stat per kind | e2e | `spawners.spec.ts` | mock |
| BR-22 | Tabs filter, empty state, survive reload; bad `tab` falls back to all | component + e2e | `rules.route.test.tsx`; `spawners.spec.ts` | mock |
| BR-23 | Firing starts a ticketless run on the default branch, `trigger_source` schedule, frozen name; no ticket comment at any phase | integration + workflow | `intake.int.test.ts` (new describe for the firing intake); `apps/worker/test/spawner.workflow.test.ts` (reads the scheduled start time); `apps/worker/test/run.activities.int.test.ts` (postComment no-op for a ticketless run in every comment kind); prompt-line unit without a ticket | — |
| BR-24 | Scheduled run shows "Spawned by <name>" in place of a ticket, Triggered by the clock icon and "Schedule · <owner>" | unit + component + e2e | `apps/web/src/features/runs/detail.map.ts` mapper unit; RunRow / RunFacts component test with no ticket; `apps/web/e2e/mock/run.spec.ts` / runs list spec (schedule-run fixture) | mock |
| BR-25 | Firing while the last run is active is skipped | integration + unit | `intake.int.test.ts` (skipped, outcome recorded); schedule options-builder unit (SKIP) | — |
| BR-26 | Off spawner's firing starts nothing; no catch-up | integration | `intake.int.test.ts` | — |
| BR-27 | Same fire time twice gives one run | integration + workflow | `migrate.int.test.ts` (unique key); `intake.int.test.ts`; `spawner.workflow.test.ts` and `spawner.replay.test.ts` (idempotent on replay) | — |
| BR-28 | Paused for connection or org suspended; clears when fixed | integration + component + e2e | `intake.int.test.ts` per reason; `rules.int.test.ts` (reason on the DTO, derived, clears); row component test; `spawners.spec.ts` (Paused fixture); `apps/web/e2e/local/platform-suspend-runs.spec.ts` (list refused with 403 while suspended, rows show again after the lift) | mock, local |
| BR-29 | Owner without `run:create`: firing skipped, Paused "Owner can no longer start runs" | integration + e2e | `intake.int.test.ts`; `rules.int.test.ts`; `spawners.spec.ts` (row display, Paused fixture) | mock |
| BR-30 | Save or turn-on by an admin with `run:create` makes them owner and clears Paused | integration | `rules.int.test.ts` (save and turn-on set owner to caller; another admin's edit moves it); `intake.int.test.ts` (owner with it: run owned by them) | — |
| BR-31 | Run now on an Off spawner: 202 `{ runId }`, one run, owner = caller, `manual`, `trigger_type` schedule with no `scheduledFor` in `trigger_config`, no ticket, success toast | integration + e2e | `rules.int.test.ts`; `apps/web/e2e/local/spawners.spec.ts` (detail shows Spawned by <name>, no ticket comment on the fake provider) | local |
| BR-32 | Run now while active is 409 with the message; a firing and a Run now at once make one run | integration + e2e | `rules.int.test.ts`; `intake.int.test.ts` (row lock); `apps/web/e2e/local/spawners.spec.ts` | local |
| BR-33 | Run now while Paused is refused with the reason; disabled in the UI | integration + e2e | `rules.int.test.ts` (409 with reason); `spawners.spec.ts` (disabled with reason) | mock |
| BR-34 | No Run now on command rows; API 422 on a command spawner | integration + e2e | `rules.int.test.ts`; `spawners.spec.ts` | mock |
| BR-35 | Member or viewer: no nav, 403 page, API refuses create, edit and Run now | integration + e2e | `rules.int.test.ts` (member 403); `apps/web/e2e/local/rbac-project-admin-desk.spec.ts` (or a case in `spawners.spec.ts`) | local |
| BR-36 | Other org or project: not found | integration | `rules.int.test.ts` through the real guard (`rules: permission` pattern, second org) | — |
| BR-37 | Agent credential warning on form and row | e2e | `spawners.spec.ts` | mock |
| BR-38 | Agent delete refused (409) while any spawner names it; message lists schedule spawners by name | integration + e2e | `apps/api/test/agents-delete-test.int.test.ts`; `apps/web/e2e/local/spawners.spec.ts` | local |
| BR-39 | Renamed spawner: past runs keep their frozen name | e2e | `spawners.spec.ts` (runs fixture with a frozen name differing from the current one) | mock |
| BR-40 | Setup and audit copy say spawner | e2e | `apps/web/e2e/mock/setup.spec.ts`; `apps/web/e2e/mock/project-audit.spec.ts` | mock |
| BR-41 | Model options, Other model… 1 to 200 characters, reset to Default model on agent change | unit + component + integration + e2e | existing `apps/web/src/components/ModelPicker.test.tsx` (list order, fallback notes, Other model…) and contracts `AgentModelId` limits kept; `RuleForm.test.tsx` 'resets Model to Default model when another agent is picked' kept, relabelled BR-41; api int 422 unknown model kept; `apps/web/e2e/mock/rule-model.spec.ts` relabelled to spawners, TC-23/24/29 kept (Default model, provider list, standard names with each reason note, Other model… 201 characters and empty errors) plus agent change resets Model | mock |
| BR-42 | Effort lists only the kind's levels, disabled with none, kept on agent change when the new kind takes the level, else Default | unit + component + integration + e2e | existing tests kept, relabelled BR-42: `EffortPicker.test.tsx` (levels, disabled with no levels); `apps/web/src/components/RuleForm.test.tsx` 'keeps an effort the newly picked agent supports' (Claude low/high/max -> Codex low/high keeps `high`) and 'clears an effort the newly picked agent does not support' (`max` -> Codex, or any -> OpenCode, gives Default/null); api int 422 via `assertEffortSupported`; no new case, and they stay green after the form moves into the spawner pane; `apps/web/e2e/mock/rule-effort.spec.ts` relabelled, TC-1.1..1.4 kept (Claude levels only, OpenCode disables Effort and saves no effort, OpenCode clears the level and switching back shows Default), plus the Agent call case below | mock |
| BR-43 | Footer left: Delete spawner as a danger button on edit, nothing on create | component + e2e | `apps/web/src/screens/desk.test.tsx` (edit pane: Delete spawner with danger variant on the left; new pane: no Delete), updated from the 'Delete rule' case; `spawners.spec.ts` (edit pane footer and new pane); `apps/web/e2e/mock/phone-pages.spec.ts` 'Delete rule' relabelled | mock |
| — | One idempotent schedule sync: create On -> scheduleCreate `spawn-{id}` with cron, tz, overlap SKIP, action SpawnerFireWorkflow; create Off -> no call; edit On -> scheduleUpdate; toggle Off -> scheduleDelete; toggle On -> scheduleCreate (owner moves to caller); switch to By command -> scheduleDelete; delete -> scheduleDelete; command spawner create/edit/delete -> no schedule call; never schedulePause/Unpause; create meeting ScheduleAlreadyRunning -> update; update meeting ScheduleNotFoundError -> create; delete meeting ScheduleNotFoundError -> 204; `failing = true` -> save still 200/201 and row saved | integration + unit | `rules.int.test.ts` with `FakeTemporalClient`; schedule options builder unit like `scheduleDefinitions` in `apps/worker/test/schedules.test.ts` | — |
| — | API paths stay under `/rules`; Run now is `POST /api/rules/:ruleId/runs`; every route has a routeAccess entry with group key `rules` | contract + integration | `packages/contracts/src/routes.test.ts`; `rules.int.test.ts` | — |
| — | Project delete calls scheduleDelete for each scheduled spawner | integration | api int with `FakeTemporalClient` | — |
| — | Schedule spawner never matches a comment | unit | `packages/core/test/router.test.ts` | — |
| — | DB constraints: `rules_trigger_type_check` and `rules_trigger_config_check` reject an unknown type, an extra key, a wrong JSON type and a bad target; `rules_project_trigger_command_key` rejects a duplicate command spawner and allows two schedule spawners; `runs_trigger_config_check` rejects a bad `scheduledFor` format; `runs_rule_scheduled_for_key` rejects a second run for the same firing; runs ticket columns accept null only for `schedule`/`manual` while old webhook/polling rows still need them; `trigger_source` accepts `schedule`; the 0080 backfill gives every existing rule and run `trigger_config` from its old columns and is idempotent when run twice; `applied-migrations.sha256` unchanged except the new files' lines | integration | `packages/db/test/migrate.int.test.ts` | — |
| — | `TriggerConfig` and `RunTriggerConfig` Zod unions: parse on read rejects a bad row | unit | `packages/contracts/src/schemas/rules.test.ts`; `packages/contracts/src/schemas/runs.test.ts` | — |

### Not provable by e2e

- BR-23, BR-25, BR-26, BR-27: they need a real fire time (wall clock or a Temporal retry). Proved by the worker firing workflow test (time skipping, replay), core int `processSpawnerFiring` and the dev-server schedule test; the local e2e Run now case drives the same ticketless intake.
- BR-29 and BR-30, firing and clearing half: the owner's `run:create` is server-derived. Proved by core int and api int; BR-29's row display is in mock e2e.
- BR-36: cross-org and cross-project needs a second org. Proved by api int through the real guard.
- BR-3, migration half: proved by `migrate.int.test.ts`.
- Schedule sync, route table and project-delete cleanup: no user sees them; proved by api int and contracts tests.

### Fakes and fixtures

- `apps/api/test/helpers/fake-temporal.ts` (existing) records schedule create/update/delete; extended with optional `scheduleCreateError` / `scheduleUpdateError` / `scheduleDeleteError` (same style as its `describeError`) so the sync's fallbacks are tested; no new package (Agent call, see below). Run now calls the core firing function in-process, so no `trigger` kind is needed.
- Worker: existing `createLocalTestEnv` / `createTimeSkippingTestEnv`. Workflow code hidden from v8 also runs in-process with `fake-workflow-runtime.ts` (testing.md §1).
- Provider: existing fake provider / `FakeStore`; scheduled runs need no ticket fetch, and the fake records comments so no comment can be asserted.
- Kubernetes: existing `FakeKubeGateway` / fake pod in local e2e.
- Web fixtures: `apps/web/src/mocks/dto/rules.ts`, `mocks/rules.ts`, `@/mocks/paged.ts` gain a scheduled spawner (`trigger` schedule with cron and zone, nextRunAt), an Off one and a Paused one (each reason), parsed with the contracts schema (`mocks/msw/contract.test.ts`). `mocks/dto/runs.ts` gains a schedule run and a manual run with a null ticket and a frozen spawner name.
- MSW `apps/web/src/mocks/msw/handlers.ts`: handlers keep the `/rules` paths, accept the `trigger` union, add a Run now handler (202 and a 409 variant), and answer 409 on a duplicate command or name.
- Local e2e seed: project from the `apps/web/e2e/local/helpers.ts` wizard helpers; spawners created through the API.
- Determinism: the helper and the preview inject `now` and pass the zone, never the machine zone (testing.md §5); the fire time for dedupe comes from Temporal's scheduled start time and tests pass a fixed one; local e2e uses Run now, never a wall-clock firing, and polls with `expect.poll`; the dev-server parity case compares times computed from the same `now` the schedule reports. Schedule tests against the local dev server delete their schedules in each test (as `schedules.test.ts`).

### Security tests

- Every new or changed route (rules list, create, update, delete, prompt-preview, Run now): allowed, member 403, cross-org 404, admin on P1 gets 404 on P2, signed out 401, through the real guard (`rules.int.test.ts` `rules: permission` pattern); Run now is checked against `rule:update`: member and viewer 403, owner and admin 202.
- Firing runs under the spawner's org and project only: a spawner of org A never creates a run in org B; firing for a gone spawner, a gone project or a suspended org starts nothing (core int).
- Owner check is fail-closed: an owner removed from the project or stripped of `run:create` gets no run (core int).
- Untrusted text (rule 6): name and cron never reach a shell, prompt interpolation or k8s spec; shell characters in cron are 400 at the schema.
- Audit for a spawner change carries name, trigger kind and schedule fields, never prompt text (extend the existing rule prompt audit case).
- RLS: `rls.int.test.ts` insert extended to a schedule spawner row and a ticketless run.
- Role-based e2e: a member or viewer cannot see or use spawners (BR-35, local).

### Coverage risks

- New firing intake in `packages/core` (floor 80/70) and schedule sync plus Run now in `apps/api` (70/60): covered by the core int and api int cases above.
- Worker workflow code hidden from v8: also run in-process with `fake-workflow-runtime.ts`.
- Contracts cron helper: unit cases cover every branch (presets, gap, zones).
- Run intake is a sensitive path (who owns a run): if the code lands under a sensitive-path group (for example `apps/api/src/intake/**` 90/75), each branch gets a case. No threshold is lowered.

## Agent calls

- Human answer: only admins and owners create, edit and run spawners; members have no access. Run now needs `rule:update` on the project (the edit permission) and the presser owns that run.
- Agent call: the trigger type may be switched on edit, saved as one change; the other type's fields stay in the form draft until save (business, ui-ux: nothing in the requirement fixes the type; switching back loses nothing).
- Agent call: "active run" is any run of the spawner not in a final state, the same set as `activeRuleIdsOnTicket` (business: reuse the existing active-run guard's set).
- Agent call: Name is trimmed, 1-256 characters, unique per project case-insensitive (409) (business: mirrors agent names, `agents_project_name_lower_key`).
- Agent call: Weekly takes one day (business: the requirement says "a day").
- Agent call: Time zone defaults to the browser's zone (business, ui-ux: projects have no time zone column, and adding one is not in the requirement).
- Agent call: audit records name, trigger kind and schedule fields old/new, never prompt text (business: today's audit allowlist).
- Agent call: a run freezes the spawner name at start (business: "Spawned by" survives rename and delete, ADR-0106 frozen pattern).
- Agent call: the schedule is stored as cron + zone only (in `trigger_config`); presets map to cron in the form and `presetFromCron` maps back (architecture: one source of truth, Temporal takes cron).
- Agent call: a ticketless run sets `ticket_side = 'code'`, `ticket_labels = []`, `checkout_ref` = project default branch via `codePart.checkoutRef` (architecture: it works on the repository, with no change request).
- Agent call: `owner_user_id` = the caller on every successful create and update, form save or toggle (architecture: answer T2, "last saved or turned on").
- Agent call: the "active run of this spawner" guard is in intake and the row lock serialises a firing and a Run now (architecture: Temporal SKIP only covers overlapping firing workflows, which last seconds).
- Agent call: Run now calls the same core firing function in-process from the API with source `manual`, owner = caller, no `scheduledFor` in the run's `trigger_config` (architecture: one intake path for both).
- Agent call: a ticketless run uses a new built-in `DEFAULT_SCHEDULE_PROMPT_TEMPLATE` with `{{repository}}` only, and the project's custom ticket template is not used (architecture: the custom template needs `{{ticket_url}}`).
- Agent call: schedule sync after commit is best effort; a missing schedule heals on the next save (architecture: existing `bestEffort` pattern in `projects.service.ts`).
- Agent call: web-internal names (`RuleForm`, `RuleRow`, `RuleSentence`, `DeskRules` files and hooks) stay; only visible copy and the web path change (ui-ux: AGENTS.md minimal diff; internal ids and API paths stay `rules`).
- Agent call: the setup step keeps a command spawner only, with By command fixed and no type switch (ui-ux: setup pre-fills a command and the requirement only relabels the step).
- Agent call: summary sentences for the other presets read "Every hour at :15", "Every day at 09:00", "On weekdays at 09:00", "On schedule 0 9 * * 1 (Asia/Saigon)" (ui-ux: the requirement gives only the command and Weekly examples).
- Agent call: a schedule firing writes `triggered_by` = the owner's `user.name` frozen at intake, a Run now run writes the presser's `user.name`, `RunDto` gains no field and `triggered_by_external_id` stays null (architecture: answer to the Triggered by spec gap; the same freeze as `rule_name`, never an email).
- Agent call: in Triggered by the clock icon is decorative (`aria-hidden`; the visible word "Schedule" names it) (ui-ux: answer to the Triggered by spec gap).
- Agent call: in `rule-effort.spec.ts`, add one mock e2e case where Claude `high` -> a levelled kind that also lists `high` keeps `high` after save and reopen, only if the `perAgentModels` seed has such an agent; otherwise BR-42's keep half is left to the `RuleForm.test.tsx` component case (testing: lowest layer that proves it).
- Agent call: `FakeTemporalClient` gains optional `scheduleCreateError` / `scheduleUpdateError` / `scheduleDeleteError` (testing: tests the sync's fallbacks in the style of its `describeError`, no new package).

## Open questions

None.

## E2E requirements

These rules are requirements. Each is what a user can see at the UI (Spawners page, form, list, run pages, setup); the feature is done when every case below passes as an e2e spec. Derived from this spec's business rules and ADR-0106 and ADR-0111, not from the code.

Surface: UI (Spawners page, form, list, run pages, setup). It is the outermost surface the change reaches.

### Rules

| Id | Category | Rule | Source |
| ---- | -------- | ---- | ------ |
| BR-1 | navigation | When an admin opens the project nav, they see "Spawners" (not "Routing rules") and it opens /desk/spawners. | spec §Business rules › Rules |
| BR-2 | navigation | When anyone opens /desk/rules (with or without ?rule=<id>), they land on /desk/spawners with the same spawner open. | spec §Business rules › Rules |
| BR-3 | persistence | When an existing routing rule is viewed after the upgrade, it shows as a By command spawner named after its command, with the same settings, and a matching comment still starts a run as before. | spec §Business rules › Rules |
| BR-4 | conditional-display | When an admin opens New spawner, the form shows Name, When, What, Who in that order, an On/Off switch in the header, and a summary sentence at the top that reads in the same order. | spec §Business rules › Rules |
| BR-5 | calculation | When the When/What/Who fields change, the summary sentence updates ("When /update-wiki is posted on an issue labelled docs, run skill update-wiki with the project default agent." / "On Mondays at 09:00 Asia/Saigon, run skill update-wiki with the project default agent."). | spec §Business rules › Rules |
| BR-6 | validation | When a By command spawner is saved with Name empty, the list and runs show the command as its name. | spec §Business rules › Rules |
| BR-7 | validation | When a scheduled spawner is saved with Name empty, the admin sees a Name field error and nothing is saved. | spec §Business rules › Rules |
| BR-8 | validation | When a spawner is saved with a name already used by another spawner of the project (any case), the admin sees a Name field error. | spec §Business rules › Rules |
| BR-9 | validation | When a By command spawner is saved with a command already used, or "reply", or not lowercase letters/digits/dashes, the admin sees a Command field error (as today). | spec §Business rules › Rules |
| BR-10 | conditional-display | When When = By command, the form shows Command, Posted on, labels; when When = On a schedule, it shows Repeats and that preset's fields (At or minute, On for Weekly, Time zone, or Cron for Custom) and Next runs. | spec §Business rules › Rules |
| BR-11 | validation | When Repeats = Custom and the cron is malformed or fires more often than every 15 minutes, the admin sees a field error on save and nothing is saved. | spec §Business rules › Rules |
| BR-12 | calculation | When a valid schedule is entered, Next runs lists the next three fire times in the chosen time zone; while it is invalid, Next runs shows a hint instead of times. | spec §Business rules › Rules |
| BR-13 | validation | When a new scheduled spawner is opened, Time zone defaults to the browser's zone and can be changed to any zone in the list. | spec §Business rules › Rules |
| BR-14 | validation | What-section and Who-section checks are unchanged: skill or prompt (prompt 1-4000 with counter and warning text), skill must exist on save, agent of this project, effort only that agent's levels, model 1-200; each shows its field error. | spec §Business rules › Rules |
| BR-15 | state-transition | When an admin switches a saved spawner's When type and saves, the spawner keeps its id, shows under the other tab, and only the chosen type's settings remain. | spec §Business rules › Rules |
| BR-16 | persistence | When the header switch is changed and the form is cancelled, the spawner's On/Off is unchanged; when saved, it changes with the rest of the form. | spec §Business rules › Rules |
| BR-17 | persistence | When the row switch is flipped, the spawner turns On/Off at once without opening the form; on failure it flips back with an error toast. | spec §Business rules › Rules |
| BR-18 | conditional-display | When editing, the footer shows Delete spawner on the left and Cancel, Save changes on the right; when creating, no Delete and Cancel, Save spawner. (Danger styling and the empty left side on create: BR-43.) | spec §Business rules › Rules |
| BR-19 | state-transition | When Delete spawner (footer or More menu) is pressed, a dialog asks "Delete the spawner <name>?" with Keep it / Delete spawner; Keep it changes nothing. | spec §Business rules › Rules |
| BR-20 | side-effect | When a spawner is deleted, it leaves the list and its past runs stay on the Runs page showing "Spawned by <name>" or their command. | spec §Business rules › Rules |
| BR-21 | conditional-display | When the Spawners page shows a row, it has the switch, a kind icon (slash or clock), name, sentence, and stat: By command = runs in 30 days and last run; Scheduled = next run. | spec §Business rules › Rules |
| BR-22 | conditional-display | When a tab (All, By command, Scheduled) is chosen, only that kind is listed, with an empty state for an empty tab; the tab survives a reload. | spec §Business rules › Rules |
| BR-23 | side-effect | When a scheduled spawner is On and not Paused and its time comes, a run starts on the repository's default branch, with no ticket comment posted. | spec §Business rules › Rules |
| BR-24 | side-effect | When a scheduled run appears in the Runs list or run page, it shows "Spawned by <name>" in place of a ticket, and Triggered by shows the clock icon and "Schedule · <owner name>" (owner = who last saved or turned on the spawner). | spec §Business rules › Rules |
| BR-25 | state-transition | When a scheduled spawner's time comes while its last run is still active, no new run starts and next run moves to the following time. | spec §Business rules › Rules |
| BR-26 | state-transition | When a scheduled spawner is Off, its times pass with no run, and turning it On later starts no catch-up run. | spec §Business rules › Rules |
| BR-27 | side-effect | When the same fire time is delivered twice, only one run exists for it. | spec §Business rules › Rules |
| BR-28 | state-transition | When a project connection needs reconnecting, the spawner row shows Paused with that reason, and firings and comments start no run; when the cause is fixed, Paused clears. When the org is suspended, firings and comments start no run, and the page shows no rows (the guard refuses every tenant route with 403). | spec §Business rules › Rules |
| BR-29 | permission | When the person who last saved or turned on a scheduled spawner no longer holds run:create on the project, its firings start no run and the row shows Paused "Owner can no longer start runs". | spec §Business rules › Rules |
| BR-30 | state-transition | When an admin with run:create saves or turns on a spawner Paused for its owner, they become the owner and Paused clears. | spec §Business rules › Rules |
| BR-31 | state-transition | When an admin presses Run now on a scheduled spawner row (On or Off), a run starts at once, owned by the presser, shown with "Spawned by <name>", Triggered by showing the presser as for any person-started run, and a success toast. | spec §Business rules › Rules |
| BR-32 | state-transition | When Run now is pressed while a run from that spawner is active, no run starts and the admin sees "a run from this spawner is still going". | spec §Business rules › Rules |
| BR-33 | state-transition | When Run now is pressed while the spawner is Paused, no run starts and the admin sees the pause reason. | spec §Business rules › Rules |
| BR-34 | conditional-display | When a row is By command, it has no Run now. | spec §Business rules › Rules |
| BR-35 | permission | When a member or viewer opens /desk/spawners, they see no Spawners nav and a not-allowed page; they cannot create, edit, toggle, delete or Run now. | spec §Business rules › Rules |
| BR-36 | permission | When an admin of another org or project requests a spawner, it is not found; they cannot see, change or Run now it. | spec §Business rules › Rules |
| BR-37 | conditional-display | When a spawner's agent has no working credential, the form and row warn "Runs from this spawner will fail". | spec §Business rules › Rules |
| BR-38 | state-transition | When an admin deletes an agent a spawner names, it is refused, naming that a spawner uses it. | spec §Business rules › Rules; ADR-0111 (agent delete refused while a rule names it) |
| BR-39 | conditional-display | When a spawner is renamed, past runs keep the name they were spawned with. | spec §Business rules › Rules |
| BR-40 | conditional-display | When setup reaches the spawner step, copy says spawner (not routing rule) and the step creates a By command spawner; audit entries name "spawner". | spec §Business rules › Rules |
| BR-41 | validation | When an admin opens Model in the Who section, they see Default model, the agent provider's model list (or, when it cannot be loaded, standard names with a note saying why) and Other model…; Other model… takes 1-200 characters (field error outside that); when the agent is changed, Model resets to Default model. | spec §Business rules › Rules |
| BR-42 | conditional-display | When an admin opens Effort, it lists only the chosen agent kind's levels after Default; when that agent kind has no levels, Effort is disabled with the note "This agent has no effort setting; its default applies."; when the agent is changed, the chosen effort stays if the new agent kind also takes that level, and is cleared to Default otherwise. | spec §Business rules › Rules |
| BR-43 | conditional-display | When editing a saved spawner, the footer's left side shows Delete spawner styled as a danger button; when creating a new spawner, the footer's left side shows nothing. | spec §Business rules › Rules |

### Test cases

Unless a case says otherwise: the tester is signed in as a project admin who holds `run:create`; "the Spawners page" is `/o/<org>/p/<project>/desk/spawners`; mock cases fix the browser clock with `page.clock.setFixedTime` at 2026-12-17 08:00 Asia/Saigon (a Thursday) and set `timezoneId` Asia/Saigon (spec ## Testing); local cases create spawners through the API and start runs with Run now or a fake-provider comment, never a wall-clock firing. "Nightly docs" is a scheduled spawner (Weekly, Monday 09:00 Asia/Saigon, skill update-wiki, project default agent, On); "update-wiki" is a By command spawner (command update-wiki, posted on an issue, label docs, skill update-wiki, project default agent, On, Name empty).

#### BR-1: Spawners in the project nav

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-1.1 | positive | mock | Admin on the project desk | 1. Look at the project nav | The nav has an item "Spawners"; no item reads "Routing rules" |
| TC-1.2 | positive | mock | Admin on the project desk | 1. Click "Spawners" in the project nav | The URL is `/o/<org>/p/<project>/desk/spawners`; the page title is "Spawners" with the meta "A spawner starts runs: when a command is posted on a ticket, or on a schedule."; the crumb reads "Spawners" |
| TC-1.3 | positive | mock | Admin signed in, on any other page | 1. Open `/o/<org>/p/<project>/desk/spawners` directly | The Spawners page shows, with "Spawners" marked as the current nav item |

#### BR-2: /desk/rules redirects to /desk/spawners

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-2.1 | positive | mock | Admin signed in | 1. Open `/o/<org>/p/<project>/desk/rules` | The URL becomes `/o/<org>/p/<project>/desk/spawners` and the Spawners page shows with no pane open |
| TC-2.2 | positive | mock | Spawner "Nightly docs" exists with id `<id>` | 1. Open `/o/<org>/p/<project>/desk/rules?rule=<id>` | The URL becomes `/desk/spawners?spawner=<id>`; the pane "Edit spawner" is open with Name "Nightly docs" |
| TC-2.3 | boundary | mock | More spawners than one list page; "Nightly docs" (`<id>`) is on page 2 | 1. Open `/desk/rules?rule=<id>&page=2` | The URL becomes `/desk/spawners?spawner=<id>&page=2` (page kept); page 2 of the list shows and the pane for "Nightly docs" is open |
| TC-2.4 | positive | mock | Admin on the Runs page | 1. Go to `/desk/rules` 2. Press the browser Back button | Step 1 lands on `/desk/spawners`; step 2 returns to the Runs page, not to `/desk/rules` (the redirect replaced the history entry) |

#### BR-3: Existing routing rules work as By command spawners

Migration half (an existing row read after the upgrade, same id and settings): not e2e; proved by `packages/db/test/migrate.int.test.ts` and `apps/api/test/rules.int.test.ts` (spec ## Testing). The cases below prove the routing half.

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-3.1 | positive | local | Project set up with the wizard helpers on the fake provider; By command spawner "update-wiki" created through the API with Name empty; a commenter trusted by the fake provider and mapped to a user with `run:create` | 1. As that commenter, post `/update-wiki` on an issue labelled docs 2. Open the Runs page | A new run appears (`expect.poll`) with the command update-wiki and the issue as its ticket; Triggered by shows the commenter |
| TC-3.2 | positive | local | As TC-3.1, after its comment | 1. Open the Spawners page, tab By command | The row for the spawner is under By command, with the slash kind icon and the command as its name |
| TC-3.3 | negative | local | As TC-3.1 | 1. Post `/other-command` on the same issue 2. Open the Runs page | No new run appears for that comment |
| TC-3.4 | negative | local | As TC-3.1 | 1. Post `/update-wiki` on an issue that is not labelled docs 2. Open the Runs page | No new run appears (the label filter still applies, as before) |

#### BR-4: New spawner form order, header switch and summary

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-4.1 | positive | mock | Spawners page open | 1. Click "New spawner" | A pane titled "New spawner" opens; top to bottom it shows the summary sentence, the Name field, then section headings When, What, Who in that order |
| TC-4.2 | positive | mock | Spawners page open | 1. Click "New spawner" | The pane header has a switch labelled "Enabled" showing "On" |
| TC-4.3 | positive | mock | "New spawner" pane open | 1. Set Command update-wiki, Posted on issue, label docs 2. Pick skill update-wiki 3. Leave the agent at the project default | The summary sentence at the top reads the trigger first, then the skill, then the agent: "When /update-wiki is posted on an issue labelled docs, run skill update-wiki with the project default agent." |
| TC-4.4 | positive | mock | "New spawner" pane open | 1. Set When to "On a schedule" | The order is still summary, Name, When, What, Who; the header switch is still there |

#### BR-5: Summary sentence follows the fields

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-5.1 | positive | mock | "New spawner" pane, When = By command | 1. Command update-wiki 2. Posted on issue, label docs 3. Skill update-wiki 4. Agent: project default | Sentence: "When /update-wiki is posted on an issue labelled docs, run skill update-wiki with the project default agent." |
| TC-5.2 | positive | mock | "New spawner" pane | 1. When = On a schedule 2. Repeats Weekly, On Monday, At 09:00, Time zone Asia/Saigon 3. Skill update-wiki 4. Agent: project default | Sentence: "On Mondays at 09:00 Asia/Saigon, run skill update-wiki with the project default agent." |
| TC-5.3 | positive | mock | "New spawner" pane, On a schedule | 1. Repeats Hourly 2. Minute past the hour 15 | The sentence starts "Every hour at :15" |
| TC-5.4 | positive | mock | "New spawner" pane, On a schedule | 1. Repeats Daily 2. At 09:00 | The sentence starts "Every day at 09:00" |
| TC-5.5 | positive | mock | "New spawner" pane, On a schedule | 1. Repeats Weekdays 2. At 09:00 | The sentence starts "On weekdays at 09:00" |
| TC-5.6 | positive | mock | "New spawner" pane, On a schedule | 1. Repeats Custom (cron) 2. Cron `0 9 * * 1` 3. Time zone Asia/Saigon | The sentence starts "On schedule 0 9 * * 1 (Asia/Saigon)" |
| TC-5.7 | positive | mock | State of TC-5.2 | 1. Change At to 10:30 (do not save) | The sentence now reads "On Mondays at 10:30 Asia/Saigon, …" without a save |
| TC-5.8 | positive | mock | State of TC-5.1 | 1. Change Command to sync-docs (do not save) | The sentence now starts "When /sync-docs is posted on an issue labelled docs" |

#### BR-6: Command spawner with an empty name uses its command

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-6.1 | positive | mock | "New spawner" pane, When = By command | 1. Leave Name empty 2. Command update-wiki, skill update-wiki 3. Click "Save spawner" | The pane closes; the list shows a By command row whose name is the command update-wiki |
| TC-6.2 | boundary | mock | As TC-6.1 | 1. Type only spaces in Name 2. Command update-wiki, skill update-wiki 3. Save spawner | Saved with no Name error; the row's name is the command (a trimmed-empty name counts as empty) |
| TC-6.3 | positive | mock | As TC-6.1 | 1. Name "Wiki updater" 2. Command update-wiki 3. Save spawner | The row's name is "Wiki updater" |
| TC-6.4 | positive | mock | Runs fixture: a comment run from spawner "update-wiki" (Name empty) | 1. Open the Runs page | The run's Spawner column shows its command update-wiki |
| TC-6.5 | positive | mock | "New spawner" pane, By command | 1. Look at the Name help | It reads "Shown in the list and on runs. Leave empty to use the command." |

#### BR-7: Scheduled spawner needs a name

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-7.1 | negative | mock | "New spawner" pane, On a schedule, Daily 09:00, skill update-wiki | 1. Leave Name empty 2. Click "Save spawner" | Name shows the error "Give the spawner a name."; the pane stays open with the input kept; the list has no new row |
| TC-7.2 | boundary | mock | As TC-7.1 | 1. Type only spaces in Name 2. Save spawner | Same Name error; nothing saved |
| TC-7.3 | boundary | mock | As TC-7.1 | 1. Name "a" (1 character) 2. Save spawner | Saved; a Scheduled row named "a" appears |
| TC-7.4 | positive | mock | State after TC-7.1's error | 1. Type "Nightly docs" in Name | The Name error clears on change (errors revalidate after the first submit) |

#### BR-8: Spawner names are unique in the project, any case

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-8.1 | negative | mock | Spawner "Nightly docs" exists | 1. New spawner, On a schedule, Daily 09:00, skill update-wiki 2. Name "Nightly docs" 3. Save spawner | Name shows a field error; the pane stays open; the list still has one "Nightly docs" |
| TC-8.2 | negative | mock | Spawner "Nightly docs" exists | 1. New spawner, By command, command sync-docs, skill update-wiki 2. Name "nightly DOCS" 3. Save spawner | Name shows a field error (case-insensitive match, across kinds); nothing saved |
| TC-8.3 | positive | mock | Spawner "Nightly docs" exists | 1. Open "Nightly docs" 2. Change At to 10:00, keep its Name 3. Save changes | Saved with no Name error (its own name is not "another spawner") |
| TC-8.4 | positive | mock | Spawner "Nightly docs" exists | 1. New scheduled spawner named "Nightly docs 2" 2. Save spawner | Saved; both rows are listed |

#### BR-9: Command checks unchanged

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-9.1 | negative | mock | Spawner "update-wiki" exists | 1. New spawner, By command 2. Command update-wiki, skill update-wiki 3. Save spawner | Command shows a field error; nothing saved |
| TC-9.2 | negative | mock | "New spawner" pane, By command | 1. Command reply 2. Save spawner | Command shows a field error |
| TC-9.3 | negative | mock | As TC-9.2 | 1. Command Update-Wiki (capitals) 2. Save spawner | Command shows a field error |
| TC-9.4 | negative | mock | As TC-9.2 | 1. Command update_wiki (underscore) 2. Save spawner | Command shows a field error |
| TC-9.5 | negative | mock | As TC-9.2 | 1. Command "update wiki" (space) 2. Save spawner | Command shows a field error |
| TC-9.6 | positive | mock | As TC-9.2 | 1. Command update-wiki-2 (lowercase, digit, dashes), skill update-wiki 2. Save spawner | Saved; the By command row appears |

#### BR-10: Fields per trigger type

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-10.1 | positive | mock | Spawners page | 1. Click "New spawner" | When is "By command"; Command, Posted on and labels are shown; Repeats, Time zone and Next runs are not |
| TC-10.2 | positive | mock | "New spawner" pane | 1. Set When to "On a schedule" | Repeats is shown; Command, Posted on and labels are gone |
| TC-10.3 | positive | mock | On a schedule | 1. Repeats Hourly | Shows "Minute past the hour", Time zone, Next runs; no At, On or Cron |
| TC-10.4 | positive | mock | On a schedule | 1. Repeats Daily | Shows At, Time zone, Next runs; no On, Minute past the hour or Cron |
| TC-10.5 | positive | mock | On a schedule | 1. Repeats Weekdays | Shows At, Time zone, Next runs; no On, Minute past the hour or Cron |
| TC-10.6 | positive | mock | On a schedule | 1. Repeats Weekly | Shows On (one day), At, Time zone, Next runs; no Minute past the hour or Cron |
| TC-10.7 | positive | mock | On a schedule | 1. Repeats "Custom (cron)" | Shows Cron (help "Five fields: minute hour day month weekday. Runs at least 15 minutes apart."), Time zone, Next runs; no At, On or Minute past the hour |
| TC-10.8 | positive | mock | On a schedule | 1. Look at Repeats' options | Hourly, Daily, Weekdays, Weekly, Custom (cron) |

#### BR-11: Custom cron must be well formed and at least 15 minutes apart

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-11.1 | negative | mock | New scheduled spawner "Cron test", skill update-wiki, Repeats Custom (cron) | 1. Cron `0 9 * *` (4 fields) 2. Save spawner | A field error on the cron; pane stays open; nothing saved |
| TC-11.2 | negative | mock | As TC-11.1 | 1. Cron `0 0 9 * * 1` (6 fields) 2. Save spawner | Field error; nothing saved |
| TC-11.3 | negative | mock | As TC-11.1 | 1. Cron `0 9 * * MON` (letters) 2. Save spawner | Field error; nothing saved |
| TC-11.4 | negative | mock | As TC-11.1 | 1. Cron `0 9 * * 1; ls` (shell characters) 2. Save spawner | Field error; nothing saved |
| TC-11.5 | boundary | mock | As TC-11.1 | 1. Cron `*/14 * * * *` 2. Save spawner | Field error (every 14 minutes is under 15); nothing saved |
| TC-11.6 | boundary | mock | As TC-11.1 | 1. Cron `*/15 * * * *` 2. Save spawner | Saved; the Scheduled row "Cron test" appears |
| TC-11.7 | negative | mock | As TC-11.1 | 1. Cron `* * * * *` 2. Save spawner | Field error; nothing saved |
| TC-11.8 | boundary | mock | As TC-11.1 | 1. Cron `0,10 * * * *` (10-minute gap inside the hour) 2. Save spawner | Field error; nothing saved |

#### BR-12: Next runs

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-12.1 | positive | mock | Clock 2026-12-17 08:00 Asia/Saigon; new scheduled spawner | 1. Repeats Daily, At 09:00, Time zone Asia/Saigon | Next runs lists exactly three times: 17 Dec 2026 09:00, 18 Dec 09:00, 19 Dec 09:00 |
| TC-12.2 | boundary | mock | As TC-12.1 | 1. Repeats Daily, At 07:00 (already past today) | 18 Dec 07:00, 19 Dec 07:00, 20 Dec 07:00 |
| TC-12.3 | positive | mock | As TC-12.1 | 1. Repeats Weekdays, At 09:00 | 17 Dec (Thu) 09:00, 18 Dec (Fri) 09:00, 21 Dec (Mon) 09:00 (the weekend is skipped) |
| TC-12.4 | positive | mock | As TC-12.1 | 1. Repeats Weekly, On Monday, At 09:00 | 21 Dec 2026 09:00, 28 Dec 2026 09:00, 4 Jan 2027 09:00 |
| TC-12.5 | positive | mock | As TC-12.1 | 1. Repeats Hourly, Minute past the hour 15 | 17 Dec 08:15, 09:15, 10:15 |
| TC-12.6 | positive | mock | As TC-12.1 | 1. Repeats Daily, At 09:00 2. Time zone America/New_York | Times are shown in America/New_York: 17 Dec 09:00, 18 Dec 09:00, 19 Dec 09:00 (at 08:00 Saigon it is 16 Dec 20:00 in New York) |
| TC-12.7 | positive | mock | As TC-12.1 | 1. Repeats Custom (cron), cron `0 9 * * 1`, Asia/Saigon | Same three times as TC-12.4 |
| TC-12.8 | negative | mock | As TC-12.1 | 1. Repeats Custom (cron), cron `0 9 * *` | Next runs shows "Fix the schedule to see the next runs." and no times |
| TC-12.9 | negative | mock | As TC-12.1 | 1. Repeats Custom (cron), cron `*/5 * * * *` | Next runs shows the hint, no times (under the 15-minute gap) |
| TC-12.10 | state | mock | State of TC-12.8 | 1. Correct the cron to `0 9 * * 1` | The hint is replaced by the three times of TC-12.4, without a save |
| TC-12.11 | positive | mock | State of TC-12.1 | 1. Change At to 10:00 | The list updates to 17, 18, 19 Dec 10:00 without a save |

#### BR-13: Time zone defaults to the browser's

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-13.1 | positive | mock | Browser `timezoneId` Asia/Saigon | 1. New spawner 2. When On a schedule | Time zone shows Asia/Saigon |
| TC-13.2 | positive | mock | Browser `timezoneId` America/New_York | 1. New spawner 2. When On a schedule | Time zone shows America/New_York |
| TC-13.3 | positive | mock | Browser Asia/Saigon; new scheduled spawner "Berlin nightly", Daily 09:00, skill update-wiki | 1. Change Time zone to Europe/Berlin 2. Save spawner 3. Reopen it | Time zone shows Europe/Berlin |
| TC-13.4 | negative | mock | Browser America/New_York; "Nightly docs" saved with Asia/Saigon | 1. Open "Nightly docs" | Time zone shows Asia/Saigon (the browser default applies only to a new spawner) |

#### BR-14: What and Who checks unchanged

Who-section model and effort checks are proved by the BR-41 and BR-42 cases.

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-14.1 | negative | mock | New By command spawner, command sync-docs, What = skill | 1. Pick no skill 2. Save spawner | The skill field shows a field error; nothing saved |
| TC-14.2 | negative | mock | New By command spawner, command sync-docs, What = custom prompt | 1. Leave the prompt empty (0 characters) 2. Save spawner | The prompt shows a field error |
| TC-14.3 | boundary | mock | As TC-14.2 | 1. Prompt of 1 character 2. Save spawner | Saved |
| TC-14.4 | boundary | mock | As TC-14.2 | 1. Prompt of exactly 4000 characters 2. Save spawner | The counter shows 4000 of 4000; saved |
| TC-14.5 | boundary | mock | As TC-14.2 | 1. Prompt of 4001 characters 2. Save spawner | The prompt shows a field error; nothing saved |
| TC-14.6 | positive | mock | As TC-14.2 | 1. Look under the prompt | Warning text "Don't paste passwords or tokens. This text is stored." and a character counter |
| TC-14.7 | negative | mock | MSW answers 422 for a skill missing from the repo | 1. New spawner, skill that is not on the repo 2. Save spawner | The skill field shows a field error; input kept |
| TC-14.8 | positive | mock | Project has agents A and B; another project has agent C | 1. New spawner 2. Open the agent field | Only the project default option and this project's agents A and B are offered |

#### BR-15: Switching the trigger type on edit

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-15.1 | state | mock | By command spawner "Wiki" (id `<id>`), command update-wiki | 1. Open "Wiki" 2. When On a schedule, Daily 09:00 3. Save changes 4. Open tab Scheduled | "Wiki" is listed under Scheduled and no longer under By command |
| TC-15.2 | state | mock | After TC-15.1 | 1. Open `/desk/spawners?spawner=<id>` | The pane opens the same spawner "Wiki" (same id), When On a schedule |
| TC-15.3 | state | mock | After TC-15.1 | 1. Open "Wiki" 2. Set When to By command | Command is empty and no label is set (the command settings were dropped on save) |
| TC-15.4 | state | mock | Scheduled "Nightly docs", Custom cron `0 9 * * 1` | 1. Open it 2. When By command, command nightly-docs 3. Save changes 4. Reopen it and set When to On a schedule | It is listed under By command after step 3; in step 4 the cron `0 9 * * 1` is not shown (schedule settings dropped) |
| TC-15.5 | state | mock | By command "Wiki" | 1. Open it 2. When On a schedule 3. When back to By command (no save) | Command update-wiki and its labels are still filled in (the draft keeps the other type's fields until save) |
| TC-15.6 | negative | mock | By command "Wiki" | 1. Open it 2. When On a schedule, Daily 09:00 3. Cancel | "Wiki" stays under By command with command update-wiki |

#### BR-16: Header switch saves with the form

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-16.1 | negative | mock | "Nightly docs" On | 1. Open it 2. Turn the header switch to Off 3. Cancel | The row switch still shows On; reopening shows "On" in the header |
| TC-16.2 | positive | mock | "Nightly docs" On | 1. Open it 2. Header switch Off 3. Save changes 4. Reload the page | The row shows Off (faint text, switch off) and stat "Next run: none while off", before and after reload |
| TC-16.3 | positive | mock | "Nightly docs" Off | 1. Open it 2. Header switch On 3. Save changes | The row shows On with a "Next run …" stat |
| TC-16.4 | positive | mock | Spawners page | 1. New scheduled spawner "Off one", Daily 09:00, skill update-wiki 2. Header switch Off 3. Save spawner | The new row is Off, stat "Next run: none while off" |
| TC-16.5 | negative | mock | "Nightly docs" On | 1. Open it 2. Header switch Off (no save) | The row switch in the list still shows On while the pane is open |

#### BR-17: Row switch saves at once

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-17.1 | positive | mock | "Nightly docs" On, no pane open | 1. Click the switch "Enable spawner Nightly docs" | The switch shows Off at once; no pane opens; after reload it is still Off |
| TC-17.2 | positive | mock | "Nightly docs" Off | 1. Click its row switch | The switch shows On; no pane opens; still On after reload |
| TC-17.3 | negative | mock | MSW answers the toggle with an error | 1. Click the row switch of "Nightly docs" (On) | The switch shows Off, then flips back to On, and an error toast shows |

#### BR-18: Footer for create and edit

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-18.1 | positive | mock | "Nightly docs" exists | 1. Open it | Pane "Edit spawner"; footer left "Delete spawner"; footer right "Cancel" then "Save changes" |
| TC-18.2 | positive | mock | Spawners page | 1. Click "New spawner" | Pane "New spawner"; no "Delete spawner"; footer right "Cancel" then "Save spawner" |

#### BR-19: Delete asks first

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-19.1 | positive | mock | "Nightly docs" open in the pane | 1. Click footer "Delete spawner" | A dialog titled "Delete the spawner Nightly docs?" with body "Runs it started stay on the Runs page." and buttons "Keep it" and "Delete spawner" |
| TC-19.2 | positive | mock | Spawners page | 1. Click "More actions for Nightly docs" 2. Choose Delete | The same dialog opens |
| TC-19.3 | negative | mock | Dialog of TC-19.1 open | 1. Click "Keep it" | The dialog closes; the pane still shows "Nightly docs" unchanged; the row is still listed |
| TC-19.4 | negative | mock | Dialog of TC-19.2 open | 1. Click "Keep it" | The dialog closes, the row is still listed, and focus is back on "More actions for Nightly docs" |

#### BR-20: Deleted spawner leaves the list; its runs stay

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-20.1 | positive | mock | Dialog of TC-19.1 open | 1. Click "Delete spawner" 2. Reload | The button reads "Deleting…" while pending; then the dialog and pane close and "Nightly docs" is no longer listed, also after reload |
| TC-20.2 | positive | mock | Runs fixture with a schedule run from "Nightly docs"; "Nightly docs" deleted | 1. Open the Runs page | The run is still listed with "Spawned by Nightly docs" |
| TC-20.3 | positive | mock | Runs fixture with a comment run from "update-wiki"; "update-wiki" deleted | 1. Open the Runs page | The run is still listed with its command update-wiki |
| TC-20.4 | negative | mock | MSW answers the delete with an error | 1. Delete "Nightly docs" from the dialog | The dialog stays open with an error and a request id; the row is still listed |

#### BR-21: Row content per kind

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-21.1 | positive | mock | "update-wiki" with runs in the last 30 days | 1. Open the Spawners page, tab All | Its row has a switch, the slash icon (screen-reader text "By command"), name, sentence, and a stat with the runs in 30 days and the last run |
| TC-21.2 | positive | mock | "Nightly docs" On, `nextRunAt` 2026-12-21 09:00 Asia/Saigon | 1. Open the Spawners page | Its row has a switch, the clock icon (screen-reader text "Scheduled"), name, the sentence "On Mondays at 09:00 Asia/Saigon, run skill update-wiki with the project default agent." and a stat "Next run <relative time>" |
| TC-21.3 | negative | mock | A scheduled spawner Off | 1. Open the Spawners page | Its stat reads "Next run: none while off" |

#### BR-22: Tabs

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-22.1 | positive | mock | "update-wiki" and "Nightly docs" exist | 1. Open the Spawners page | Tabs All, By command, Scheduled; All is selected and both rows are listed |
| TC-22.2 | positive | mock | As TC-22.1 | 1. Click "By command" | Only "update-wiki" is listed; the URL has `tab=command` |
| TC-22.3 | positive | mock | As TC-22.1 | 1. Click "Scheduled" | Only "Nightly docs" is listed; the URL has `tab=schedule` |
| TC-22.4 | positive | mock | State of TC-22.3 | 1. Reload | Scheduled is still selected and only "Nightly docs" is listed |
| TC-22.5 | boundary | mock | Only By command spawners exist | 1. Click "Scheduled" | Empty state "No scheduled spawners" |
| TC-22.6 | boundary | mock | Only scheduled spawners exist | 1. Click "By command" | Empty state "No command spawners" |
| TC-22.7 | boundary | mock | No spawners | 1. Open the Spawners page | Empty state "No spawners yet" on All |
| TC-22.8 | negative | mock | As TC-22.1 | 1. Open `/desk/spawners?tab=bogus` | All is selected and both rows are listed |

#### BR-23: Scheduled firing starts a ticketless run

Not e2e: needs a real fire time (wall clock or a Temporal retry); proved by the worker firing workflow test, core int `processSpawnerFiring` and the dev-server schedule test (spec ## Testing).

#### BR-24: Scheduled run shows its spawner and Schedule · owner

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-24.1 | positive | mock | Runs fixture: a schedule run, no ticket, spawner name "Nightly docs", triggered by the owner "Alex Admin" | 1. Open the Runs page | The run's row shows the clock icon and "Spawned by Nightly docs" where a ticket would be; no "Open in provider" link |
| TC-24.2 | positive | mock | As TC-24.1 | 1. Look at the row's Triggered by cell | The clock icon and "Schedule · Alex Admin" |
| TC-24.3 | positive | mock | As TC-24.1 | 1. Open the run's page | The "Spawned by" fact shows "Nightly docs" in place of the ticket summary; Triggered by shows the clock icon and "Schedule · Alex Admin"; no "Chain on this ticket" section |
| TC-24.4 | negative | mock | Runs fixture: a comment run from "update-wiki" on an issue | 1. Open the Runs page and the run's page | It shows its ticket and command as before; Triggered by shows the commenter's avatar and name, not "Schedule" |

#### BR-25: Firing while the last run is active is skipped

Not e2e: needs a real fire time (wall clock or a Temporal retry); proved by core int `processSpawnerFiring` and the schedule options-builder unit (spec ## Testing).

#### BR-26: Off spawner's times pass with no run

Not e2e: needs a real fire time (wall clock or a Temporal retry); proved by core int `processSpawnerFiring` (spec ## Testing).

#### BR-27: Same fire time twice gives one run

Not e2e: needs a Temporal retry of the same fire time; proved by `migrate.int.test.ts`, core int and the worker workflow and replay tests (spec ## Testing).

#### BR-28: Paused for a connection or a suspended org

The firing half is not e2e (needs a real fire time); proved by core int (spec ## Testing).

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-28.1 | state | mock | Fixture: scheduled spawner "Nightly docs" Paused, reason connection | 1. Open the Spawners page | The row shows Paused with "A connection needs reconnecting" |
| TC-28.2 | state | mock | Fixture: By command spawner "update-wiki" Paused, reason connection | 1. Open the Spawners page | The row shows Paused with "A connection needs reconnecting" (both kinds) |
| TC-28.3 | state | mock | Fixture: the organization is suspended, so the Spawners list answers 403 | 1. Open the Spawners page | No spawner rows show, and no row shows "Organization suspended" |
| TC-28.4 | state | local | Scheduled "Nightly docs" and By command "update-wiki" exist; a platform admin suspends the org | 1. As the project admin, open the Spawners page | The list is refused with 403 and no rows show |
| TC-28.5 | negative | local | State of TC-28.4; trusted mapped commenter as in TC-3.1 | 1. Post `/update-wiki` on an issue labelled docs 2. Open the Runs page | No run appears for that comment |
| TC-28.6 | state | local | State of TC-28.4 | 1. The platform admin lifts the suspension 2. Open the Spawners page | Both rows ("Nightly docs", "update-wiki") show again, and neither shows Paused |

#### BR-29: Owner can no longer start runs

The firing half (firings start no run) is not e2e: the owner's `run:create` is server-derived; proved by core int and api int (spec ## Testing).

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-29.1 | permission | mock | Fixture: scheduled "Nightly docs" Paused, reason owner cannot run | 1. Open the Spawners page | The row shows Paused with "Owner can no longer start runs" |
| TC-29.2 | negative | mock | Fixture: scheduled "Nightly docs" not paused | 1. Open the Spawners page | No Paused status on the row |

#### BR-30: Saving or turning on takes ownership and clears Paused

Not e2e: the owner's `run:create` is server-derived; proved by api int `rules.int.test.ts` and core int `intake.int.test.ts` (spec ## Testing).

#### BR-31: Run now

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-31.1 | state | local | Scheduled "Nightly docs" Off, owned by admin A; signed in as admin A | 1. More actions for Nightly docs > Run now | Toast "Run started"; the Runs page gets a new run (`expect.poll`) with "Spawned by Nightly docs" and no ticket |
| TC-31.2 | state | local | As TC-31.1 but On | 1. More actions for Nightly docs > Run now | Toast "Run started"; one new run with "Spawned by Nightly docs" |
| TC-31.3 | permission | local | "Nightly docs" last saved by admin A; signed in as admin B with `run:create` | 1. Run now on "Nightly docs" 2. Open the new run | Triggered by shows admin B's avatar and name (as any person-started run), not "Schedule" and not admin A |
| TC-31.4 | positive | local | After TC-31.1 | 1. Open the new run's page 2. Look at the fake provider's issues | The run page shows "Spawned by Nightly docs" in place of a ticket; no comment was posted on any fake-provider ticket for this run |

#### BR-32: Run now while a run is active

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-32.1 | negative | local | A Run now run from "Nightly docs" is still active (not final) | 1. Run now on "Nightly docs" again | Error toast "A run from this spawner is still going."; the Runs page still has one run from it; the row is unchanged |
| TC-32.2 | boundary | local | The run from TC-32.1 has reached a final state | 1. Run now on "Nightly docs" | Toast "Run started"; a second run appears |

#### BR-33: Run now while Paused

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-33.1 | negative | mock | Fixture: "Nightly docs" Paused, reason connection | 1. Click "More actions for Nightly docs" | Run now is disabled, with help text "A connection needs reconnecting" |
| TC-33.2 | negative | mock | Fixture: "Nightly docs" Paused, reason owner cannot run | 1. Open its More menu | Run now is disabled, with help text "Owner can no longer start runs" |
| TC-33.3 | negative | mock | Fixture: the organization is suspended, so the Spawners list answers 403 | 1. Open the Spawners page | No row and no More menu show, so Run now cannot be reached |
| TC-33.4 | positive | mock | Fixture: "Nightly docs" not paused | 1. Open its More menu | Run now is enabled |

#### BR-34: No Run now on command rows

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-34.1 | negative | mock | "update-wiki" exists | 1. Click "More actions for update-wiki" | The menu has no Run now |
| TC-34.2 | positive | mock | "Nightly docs" exists | 1. Click "More actions for Nightly docs" | The menu has Run now |

#### BR-35: Members and viewers have no Spawners

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-35.1 | permission | local | Signed in as a project member | 1. Open the project desk | The project nav has no "Spawners" item |
| TC-35.2 | permission | local | Signed in as a project member | 1. Open `/desk/spawners` | A not-allowed page; no spawner list, no "New spawner", no row switches or More menus |
| TC-35.3 | permission | local | Signed in as a project viewer | 1. Open the project desk | The project nav has no "Spawners" item |
| TC-35.4 | permission | local | Signed in as a project viewer | 1. Open `/desk/spawners` | A not-allowed page; no spawner list or controls |
| TC-35.5 | permission | local | Member; "Nightly docs" exists with id `<id>` | 1. Open `/desk/spawners?spawner=<id>` | A not-allowed page; no pane, no Delete spawner, no switch |
| TC-35.6 | permission | local | Member | 1. Open `/desk/rules` | Lands on `/desk/spawners` and sees the not-allowed page |
| TC-35.7 | permission | local | Signed in as a project admin | 1. Open the project desk 2. Click "Spawners" | The Spawners page with "New spawner" shows |

#### BR-36: Other org or project gets not found

Not e2e: cross-org and cross-project needs a second org; proved by api int through the real guard (spec ## Testing).

#### BR-37: Agent without a working credential

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-37.1 | positive | mock | "Nightly docs" names agent "No-cred agent", which has no working credential | 1. Open the Spawners page | The row warns "No-cred agent has no working credential. Runs from this spawner will fail." |
| TC-37.2 | positive | mock | As TC-37.1 | 1. Open "Nightly docs" | The form shows the same warning |
| TC-37.3 | state | mock | "New spawner" pane; agents "No-cred agent" and "Working agent" | 1. Pick "No-cred agent" 2. Pick "Working agent" | Step 1 shows the warning; after step 2 it is gone |
| TC-37.4 | negative | mock | "update-wiki" names an agent with a working credential | 1. Open the Spawners page and its form | No credential warning on row or form |

#### BR-38: Deleting an agent a spawner names is refused

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-38.1 | negative | local | Project has a default agent and a second agent "Docs agent"; scheduled "Nightly docs" names "Docs agent" | 1. Open Agent & settings 2. Delete "Docs agent" and confirm | The delete is refused with a message naming that a spawner uses it, listing "Nightly docs"; "Docs agent" is still listed |
| TC-38.2 | negative | local | As TC-38.1 but By command "update-wiki" names "Docs agent" instead | 1. Delete "Docs agent" | Refused with a message naming that a spawner uses it; the agent stays |
| TC-38.3 | positive | local | State of TC-38.1 | 1. Delete "Nightly docs" on the Spawners page 2. Delete "Docs agent" | The agent delete succeeds and "Docs agent" leaves the list |

#### BR-39: Past runs keep the name they were spawned with

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-39.1 | positive | mock | Spawner now named "Docs nightly"; runs fixture has a schedule run with frozen name "Nightly docs" | 1. Open the Runs page | The run shows "Spawned by Nightly docs" |
| TC-39.2 | positive | mock | As TC-39.1 | 1. Open that run's page | The "Spawned by" fact shows "Nightly docs" |
| TC-39.3 | state | mock | "Nightly docs" and a schedule run spawned by it | 1. Rename it to "Docs nightly" 2. Save changes 3. Open the Runs page | The list row reads "Docs nightly"; the run still shows "Spawned by Nightly docs" |

#### BR-40: Setup and audit say spawner

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-40.1 | positive | mock | Project setup at the spawner step | 1. Read the step | It shows "Add your first spawner" and "Also add the follow-up spawner"; no text says "routing rule" |
| TC-40.2 | positive | mock | As TC-40.1 | 1. Look at the step's form | When is fixed to By command, with no switch to On a schedule |
| TC-40.3 | positive | mock | As TC-40.1 | 1. Fill command update-wiki and skill 2. Click "Save spawners and finish" 3. Open the Spawners page, tab By command | The new spawner is listed under By command |
| TC-40.4 | positive | mock | Setup ready page, project with no spawner | 1. Open the ready page | It shows "No spawner yet" and "Add a spawner to trigger runs" |
| TC-40.5 | positive | mock | Project audit fixture with an entry for a spawner change | 1. Open the project audit page | The entry names "spawner"; no entry says "routing rule" |

#### BR-41: Model in the Who section

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-41.1 | positive | mock | New spawner, agent whose provider model list loads | 1. Open Model | "Default model" first, then the provider's models, then "Other model…" |
| TC-41.2 | negative | mock | Agent whose provider model list cannot be loaded (one case per reason the seed offers: unreachable, rejected, disabled) | 1. Open Model | Standard model names, with a note saying why the list could not be loaded; "Other model…" still offered |
| TC-41.3 | boundary | mock | Model "Other model…" picked | 1. Type 1 character 2. Save spawner | Saved |
| TC-41.4 | boundary | mock | As TC-41.3 | 1. Type 200 characters 2. Save spawner | Saved |
| TC-41.5 | boundary | mock | As TC-41.3 | 1. Type 201 characters 2. Save spawner | Model shows a field error; nothing saved |
| TC-41.6 | boundary | mock | As TC-41.3 | 1. Leave the text empty 2. Save spawner | Model shows a field error; save is blocked |
| TC-41.7 | state | mock | New spawner; agent A picked; Model set to a provider model | 1. Pick agent B | Model shows "Default model" |
| TC-41.8 | positive | mock | Agent "Claude main" with default model `<model>` picked | 1. Leave Model at Default model | Help reads "Default model of Claude main is <model>, set on Agent & settings." |

#### BR-42: Effort follows the agent kind

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-42.1 | positive | mock | New spawner, a Claude agent picked | 1. Open Effort | "Default" first, then only the Claude kind's levels from the seed |
| TC-42.2 | negative | mock | New spawner, an OpenCode agent picked | 1. Look at Effort | Effort is disabled at Default with the note "This agent has no effort setting; its default applies." |
| TC-42.3 | positive | mock | As TC-42.2, command and skill filled | 1. Save spawner 2. Reopen it | Saved with no effort: Effort shows Default (disabled) |
| TC-42.4 | state | mock | Claude agent, Effort high | 1. Pick the OpenCode agent 2. Pick the Claude agent again | After step 1 Effort is cleared to Default and disabled; after step 2 it shows Default |
| TC-42.5 | state | mock | Claude agent, Effort max | 1. Pick a Codex agent (levels without max) | Effort is cleared to Default; the list shows only Codex's levels |
| TC-42.6 | state | mock | Claude agent, Effort high; seed has a Codex agent whose levels include high | 1. Pick the Codex agent 2. Save spawner 3. Reopen | Effort still shows high |
| TC-42.7 | positive | mock | New spawner, agent "Project default agent"; the project default agent is Claude | 1. Open Effort | Default then the Claude kind's levels |

#### BR-43: Footer left side

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-43.1 | positive | mock | "Nightly docs" exists | 1. Open it | The footer's left side shows "Delete spawner" as a danger button with the trash icon |
| TC-43.2 | negative | mock | Spawners page | 1. Click "New spawner" | The footer's left side is empty |
| TC-43.3 | boundary | mock | Phone viewport (as `phone-pages.spec.ts`) | 1. Open "Nightly docs" | The pane shows "Delete spawner" in its footer |

### Open questions

- Q1 (BR-3, TC-3.2; BR-6, TC-6.1/TC-6.4): the sources say a nameless command spawner shows "the command as its name" but not whether it reads `update-wiki` or `/update-wiki`. Until answered, the cases assert the text contains update-wiki.
- Q2 (BR-5, TC-5.3 to TC-5.6): the sentences for Hourly, Daily, Weekdays and Custom are given only as openings ("Every hour at :15", …); the sources do not say whether Hourly, Daily and Weekdays add the time zone as the Weekly example does, nor how the sentence reads with no labels or a named agent. Until answered, the cases assert only the opening.
- Q3 (BR-8, TC-8.1/8.2; BR-9, TC-9.1 to 9.5; BR-11, TC-11.x; BR-14, TC-14.1/14.2/14.5/14.7; BR-41, TC-41.5/41.6): the sources give no message text for the duplicate-name, command, cron, skill, prompt and model field errors ("as today" refers to the code). BR-11 also does not fix which field carries the cron error (spec flow 7 says "Repeats/Cron"). Until answered, the cases assert that a field error shows on the named field (Cron for BR-11) and nothing is saved.
- Q4 (BR-12, TC-12.x): the date and time format of Next runs is not stated. Until answered, the cases assert the three dates and times in order, in the chosen zone.
- Q5 (BR-14, TC-14.4/14.5): the counter format and whether the prompt box stops typing at 4000 characters are not stated. Until answered, TC-14.4 asserts the counter shows 4000 and the save succeeds, and TC-14.5 asserts that a 4001-character prompt cannot be saved.
- Q6 (BR-17, TC-17.3; BR-20, TC-20.4): the error toast text and the dialog error text are not stated. Until answered, the cases assert an error toast or an error with a request id is shown.
- Q7 (BR-21, TC-21.1/21.2): the format of the command-row stat ("as today", `ruleStats`) and of the relative time in "Next run <relative>" is not stated, nor what a Paused scheduled row shows as its stat. Until answered, TC-21.1 asserts a runs-in-30-days count and a last run are shown and TC-21.2 asserts text starting "Next run".
- Q8 (BR-28, TC-28.6): the list is refused with 403 while the org is suspended and the rows show again after the lift, which is the only end-to-end proof of the clearing; the sources give no user path that puts a fake-provider connection into "needs reconnecting" and back. Until answered, the connection reason's display is proved by TC-28.1/28.2 (mock) and its clearing by api int.
- Q9 (BR-31, TC-31.3): proving "owned by the presser" needs a second admin with `run:create` in the local seed; the sources do not say the local helpers create one. Until answered, TC-31.1 shows the presser (admin A) in Triggered by.
- Q10 (BR-31, TC-31.4): the sources say the fake provider records comments but not how a tester sees them. Until answered, the case asserts no comment appears on the fake-provider ticket view used by other local specs.
- Q11 (BR-32, TC-32.1): keeping a run active (not final) on demand needs a fake-pod control the sources do not name. Until answered, the case presses Run now twice in a row right after the first start.
- Q12 (BR-38, TC-38.1/38.2): the refusal message text is not stated beyond "naming that a spawner uses it" and "lists schedule spawners by name". Until answered, the cases assert the message contains "spawner" and, for TC-38.1, "Nightly docs".
- Q13 (BR-41, TC-41.2): the reason notes (`fallbackNote` per reason) have no text in the sources. Until answered, the case asserts a note is shown next to the standard names, one per reason the existing `rule-model.spec.ts` cases cover (TC-23/24/29 kept).
- Q14 (BR-42, TC-42.1/42.5/42.6): the exact level lists per agent kind are not stated (the spec cites Claude low/high/max and Codex low/high only as a test example). Until answered, the cases assert the levels the `perAgentModels` seed gives; TC-42.6 exists only if that seed has a Codex agent listing high (spec Agent call), else the keep half stays with `RuleForm.test.tsx`.
- Q15 (BR-43, TC-43.1): how an e2e spec observes "styled as a danger button" (an attribute, role or class) is not stated. Until answered, the case asserts the button's visible label and trash icon and the danger variant as the ds Button exposes it.
- Q16 (BR-40, TC-40.4): the sources do not say when the ready page shows "Add a spawner to trigger runs" versus "No spawner yet". Until answered, the case asserts both texts appear on the ready page of a project with no spawner.
- Q17 (BR-7): the Name limit 1-256 characters (spec Limits) has no rule of its own, so 256/257 boundaries are not written; BR-7 covers only the empty name. Until answered, no 257-character case.
