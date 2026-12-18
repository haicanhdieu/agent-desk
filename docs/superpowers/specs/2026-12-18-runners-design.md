<!-- dev-plan: kind=spec id=runners rev=8 hash=0f1ef19b6e87 source=issue#550 -->
# Runners design

Status: draft. Sensitive paths: migrations (`0081_runners.sql` new table, columns, constraints and rollout trigger; `0082_runners_backfill.sql` data backfill; numbers follow #541's), RLS/`withOrg` (new project-scope table `runners` under `orgPolicy()`, RLS and isolation tests extended), auth/access control (new `runnerId` path param, target resolver case, `routeAccess` entries for every runner route, in-service `secret:update` check for Duplicate, audit interceptor target and payload), secrets/tokens (server-side copy of secret values on Duplicate, Secret cleanup on runner delete), run Job/runner (a run's size, variables, secrets and setup script now come from its runner; intake in `packages/core/src/intake/process-ticket-event.ts` records the runner, with no webhook route or signature change).
Source: issue #550

## Summary

A project has one runner today: its size sits on Limits and its variables, secrets and setup script on Workspace setup, so every run from every spawner gets the same pod.
Project admins can now keep up to 20 named runners per project, each with its own size, variables, secrets and versioned setup script, on a new Runners page (Configure > Runners, `/desk/runners`, replacing Workspace setup).
Each spawner picks a runner in a new fourth Where section (or follows the project default runner), and each run starts on, and keeps, its spawner's runner; run detail shows which runner it used.
Existing projects get one "Default" runner holding today's size, entries and script versions, and every spawner follows it, so runs behave exactly as before.
This change is built on the Spawners code (#541), which is not on main yet; the plan starts after #541 is merged.

## Business rules

Confirmed by the human at planning time.

### Goal

A project admin keeps several named runners (size, variables, secrets, setup script) on one Runners page and picks one per spawner under Where, so a heavy build and a small triage job get different pods and secrets; each run starts on, and keeps, its spawner's runner.

### Actors

| Actor | May do |
| ----- | ------ |
| Project or org owner/admin (holds `setup:read`, `setup:update`, `secret:update`, `project:update`, `setup:test`, `rule:create`, `rule:update`, project level; ADR-0104 §Roles) | Lists, creates, renames, duplicates, makes default and deletes runners; edits size, variables, secrets and setup script; tests setup; picks a runner on a spawner. |
| Member, viewer (no `setup:read`, no `rule:read`) | No Runners page, no Where section; 403 from the runner routes. |
| A role with `setup:read` and no write permission, or `rule:update` without `setup:read` | No built-in role is like this and roles cannot be edited (ADR-0104 §Roles); only a test fixture reaches it. Reads only, or sees Where locked. |
| Outside parties (ticket source, SCM webhook sender) | Never touch runners; a run they trigger through a command spawner starts on that spawner's runner. |
| Admin of another project or org | Gets not found for the runner. |

Permissions per field are exactly the requirement's table (ADR-0104 §Model, never granted in a handler):

| Action | Permission (project level) |
| ------ | -------------------------- |
| See runners, pick one in the spawner form | `setup:read` |
| Create (blank), rename, make default, delete; edit variables and script | `setup:update` |
| Duplicate | `setup:update` and `secret:update`, always, whether or not the source has secrets; never `project:update` |
| Change a runner's size | `project:update` |
| Add, replace, remove a secret | `secret:update` |
| Test setup | `setup:test` |
| Choose a runner on a spawner | `rule:create`, `rule:update` (plus `setup:read` to see the list) |

A blank New runner needs `setup:update` only (Agent call, see below). Make default is the General tab's "Use as the project default" checkbox and needs `setup:update`; without it the General form, the checkbox included, is read-only (answers.md Coverage gaps R48).

### Rules

Surface: UI (Runners page, spawner form and list, Limits, run detail, project audit page): every change reaches a person through these screens; the API and worker changes show only through them.

| Id | Category | Rule |
| -- | -------- | ---- |
| BR-1 | navigation | When an admin opens Configure in the project nav, they see Runners (not Workspace setup) and it opens /desk/runners with the page title Runners. |
| BR-2 | navigation | When an admin opens /desk/setup, they land on /desk/runners with the default runner open, on the Environment tab for ?tab=environment and on the Setup script tab otherwise. |
| BR-3 | persistence | When an existing project is opened after the upgrade, Runners lists one runner "Default" with the Default badge and the project's previous size, variables, secrets and setup versions, every spawner shows Project default, and runs start as before. |
| BR-4 | conditional-display | When the Runners page lists a runner, its row shows name, Default badge (default only), size, variable count, secret count, setup version and its use: "Used by N spawners", "Used by 1 spawner", or "Not used yet" for none (followers of Project default counted on the default runner), with no spawner names. |
| BR-5 | conditional-display | When an admin opens a runner, the edit pane shows General, Environment and Setup script tabs. |
| BR-6 | persistence | When an admin presses New runner, a "New runner" dialog asks for the name; after Create runner the new runner opens on its General tab and shows in the list, also after a reload, with the platform default size, no variables or secrets, and "No setup script" on its Setup script tab (Minh's decision, answers.md Coverage gaps R6). |
| BR-7 | validation | When a runner is saved with an empty name or one over 64 characters, the admin sees a Name error and nothing is saved. |
| BR-8 | validation | When a runner is saved with a name another runner of the project has (any case), the admin sees a Name error. |
| BR-9 | validation | When a description over 200 characters is entered, the admin sees an error and nothing is saved. |
| BR-10 | limit | When the project has 20 runners, New runner and Duplicate are refused with a limit error. |
| BR-11 | validation | When a runner size below 1 millicore or 1 MiB is saved, the field shows "Enter a size above 0"; when a size above the project maximum is saved, it shows "Runner size is larger than this project's maximum"; in both cases nothing is saved (answers.md Gate C). |
| BR-12 | conditional-display | When a runner's size is above the project maximum (maximum lowered later), its row shows "Above maximum" and its General tab warns "Runner size is above the project maximum. New runs on this runner will fail until you lower it." |
| BR-13 | state-transition | When an admin duplicates a runner, the name is prefilled "<name> copy" and after Duplicate runner a new runner appears with the same size, variables, secret names and the current script as version 1 "Copied from <name>"; secret values are never shown; the source is unchanged. |
| BR-14 | state-transition | When an admin ticks "Use as the project default" on a runner's General tab and presses Save changes, with no confirm, that runner gets the Default badge and the previous default loses it; exactly one runner has it, also after a reload (answers.md Coverage gaps R48). |
| BR-15 | state-transition | When an admin presses Delete runner on a deletable runner, a dialog asks first; Keep it changes nothing; Delete runner removes it and its variables and secrets from the list. |
| BR-16 | state-transition | When an admin tries to delete the default runner, it is refused: "<name> is the default runner", "Make another runner the default first, then delete this one." |
| BR-17 | state-transition | When an admin presses Delete runner on a runner a spawner picks (On or Off), the refusal names those spawners and says to pick another runner under Where first; the runner stays (copy: UI and Storybook; names come with the refusal, answers.md T11). |
| BR-18 | state-transition | When an admin tries to delete a runner that a run still uses (not final, paused, or a kept session that can be reopened), it is refused and the dialog shows why; the runner stays. |
| BR-19 | side-effect | When a runner is deleted, its finished runs still show its name and their setup version in the Runner fact on run detail, with the name no longer a link. |
| BR-20 | persistence | When an admin adds a variable or secret on one runner, it shows on that runner's Environment tab only, also after a reload; today's add, edit, replace and remove behaviour holds per runner. |
| BR-21 | limit | When one runner reaches 500 entries or 256 KiB, adding there is refused with the limit error, and adding on another runner still works. |
| BR-22 | validation | When an admin adds a name already on the same runner, they see "already exists"; the same name on another runner is allowed. |
| BR-23 | persistence | When an admin saves a script version on one runner, that runner's version and history advance and other runners' are unchanged; View and Restore act on that runner's history. |
| BR-24 | side-effect | When an admin tests setup on a runner, the test runs that runner's editor script with that runner's variables and the secrets that script names; another runner's values are absent. |
| BR-25 | conditional-display | When a runner's Setup script tab opens, the last-test banner shows that runner's last test. |
| BR-26 | state-transition | When an admin starts a setup test on one runner while a test runs on another, the earlier test is ended. |
| BR-27 | conditional-display | When any runner's Setup script tab is open, the Plugins panel shows the same project plugins with "Same for every runner". |
| BR-28 | conditional-display | When an admin opens Limits, it shows Capacity and Run lifecycle and no Runner size section. |
| BR-29 | conditional-display | When an admin opens a spawner form, a fourth section Where ("The runner each run starts on") follows Who, offering Project default first (naming the current default runner) then each runner by name with its size. |
| BR-30 | conditional-display | When a runner is picked under Where, the admin sees its size, variable count, secret count and setup version, and "Open <name> on Runners" opens that runner on the Runners page. |
| BR-31 | calculation | When Where changes, the summary sentence ends "…on runner <name>" for a picked runner and "…on the project default runner" for Project default (copy: UI and Storybook). |
| BR-32 | conditional-display | When the picked runner is above the project maximum, Where warns that runs from this spawner will fail until it is made smaller, and Save still works. |
| BR-33 | conditional-display | When a spawner names a runner, its list row shows a runner chip with the runner name, also while that runner is the project default; a spawner on Project default shows none. |
| BR-34 | conditional-display | When the setup wizard reaches its spawner step, it has no Where, and the spawner it creates uses Project default. |
| BR-35 | permission | When a person who can edit spawners but cannot read runners opens the form, Where is locked with a line saying the spawner keeps its runner, and a save keeps the runner. (Fixture role, env BR-29 precedent.) |
| BR-36 | side-effect | When a spawner on runner X fires (command, schedule or Run now), the run's pod gets X's size, X's variables and secrets and X's latest saved script version, and none of another runner's. |
| BR-37 | conditional-display | When a run that started after the upgrade is opened, run detail shows a Runner fact "<name>, setup v<n>" with the runner it started on and its setup version, in place of today's Setup version fact (the version shows once), no size, and the name opens that runner's Setup script tab; a run from before the upgrade shows no Runner fact and today's Setup version fact. |
| BR-38 | state-transition | When a runner's size or script changes after a run started, that run and its resumes keep the old size and script; a resume gets the runner's current variables and secrets. |
| BR-39 | persistence | When a runner is renamed, past runs keep the old name and spawners show the new one. |
| BR-40 | permission | When a member or viewer opens /desk/runners, they see no Runners nav and the Forbidden page; the runner routes answer 403. |
| BR-41 | permission | When an admin of another project or org requests a runner, it is not found; a spawner cannot be saved with another project's runner. |
| BR-42 | side-effect | When a runner is created, changed or deleted, or its entries, script, size or a setup test change, the project audit page shows an entry naming the runner in bold: "<past> an environment variable on runner <name>", "<past> a secret on runner <name>", "updated the setup script on runner <name>", "started a setup test on runner <name>", "changed the size of runner <name> for <project>", and for the runner itself "created runner <name>", "updated runner <name>", "removed runner <name>", "set default runner <name>" (a duplicate reads "created runner <copy name>"); the entry still names the runner after it is deleted; never a secret value or script text. |
| BR-43 | feedback-state | When the Runners page loads or fails to load, it shows a loading state, and an error state with retry (AGENTS.md rule 10). |
| BR-44 | validation | When a spawner is saved with a runner deleted since the form opened, the admin sees a Where error and nothing is saved. |
| BR-45 | calculation | When an admin opens a runner's General tab, Runs at once beside its size is worked out from that runner's size and the project maximum; changing the size field updates it. |
| BR-46 | calculation | When the project has several runners, the Runs page and run detail slot texts ("It holds one of your N slots") use the default runner's size; making another runner default changes N to match it. |
| BR-47 | conditional-display | When an admin opens a runner's Setup script tab, it says "Setup tests run at the platform default size", and a setup test on a runner of any size runs at that size. |
| BR-48 | conditional-display | When a runner in use (the default, or one a spawner picks) has a failed, changed or untested setup script, Desk pages show the setup warning banner naming that runner and linking to its Setup script tab; with several, the first of them (default first, then by name); a runner that is neither the default nor picked by a spawner never raises it. |
| BR-49 | state-transition | When a runner other than the default is made the default through its General tab, the next run of a spawner on Project default starts on the new default, its Where line names the new default, and the Used by count moves to it; runs already started keep their runner. |
| BR-50 | navigation | When a run failed in setup, its end note offers "Open runner <name>", which opens that runner's Setup script tab; once that runner is deleted the note keeps its text and offers no runner action (no "Open Runners", no default runner); the ticket link stays ("Open PR #N" / "Open issue #N"), and the Runner fact shows the name unlinked; a run from before the upgrade (no runner recorded) that failed in setup keeps today's action, relabelled "Open Runners", which opens the default runner's Setup script tab. |
| BR-51 | state-transition | When a duplicate cannot copy every secret, no runner is created, the admin sees an error, and the list is unchanged. |
| BR-52 | conditional-display | When an admin opens a runner's General tab, it shows the same use text as its list row ("Used by N spawners", "Used by 1 spawner", or "Not used yet" for none) and no spawner names (answers.md T11, Spec gaps). |
| BR-53 | state-transition | When an admin makes a runner the default through its General tab, a spawner that names that runner keeps its runner chip, and a spawner on Project default still shows none (answers.md T12). |
| BR-54 | side-effect | When the runner size, a variable or secret, or the setup script is changed, or a setup test started, through the project-level settings (the setup wizard's runner size and Prepare workspace steps, or an older client), the change lands on the default runner and the project audit page shows an entry naming the default runner that reads the same as the runner-route entry for that change (BR-42 sentences), never a secret value or script text (answers.md Gate AR, Gate AR (round 2)). |
| BR-55 | conditional-display | When the project audit page shows entries written before the upgrade (project target, such as a runner size, variable or setup script change), they read exactly as they did before the upgrade (answers.md Gate AR (round 2)). |
| BR-56 | conditional-display | When an admin opens the default runner's General tab, "Use as the project default" is checked and disabled with the help "Make another runner the default to change this."; on any other runner it is unchecked and can be ticked, and ticking it makes the form dirty so Save changes is enabled (answers.md Coverage gaps R48). |
| BR-57 | feedback-state | When Save changes on General succeeds, the admin sees the toast "<name> is now the default runner" if that save made the runner default, and "Runner saved" otherwise (answers.md Coverage gaps R48). |
| BR-58 | feedback-state | When Save changes on General saves the name, description and size but making the runner default fails, the General form shows a Banner with the problem's title, the saved changes stay after a reload, and the runner is not the default; when the first save fails, the field or form error shows and the default does not change (answers.md Coverage gaps R48). |
| BR-59 | conditional-display | When an admin opens a runner, the pane header offers Duplicate and Delete runner and no Make default action (answers.md Coverage gaps R48). |
| BR-60 | permission | When a person who can read runners but lacks `setup:update` opens a runner's General tab, the form, "Use as the project default" included, is read-only (fixture role, env BR-29 precedent; answers.md Coverage gaps R48). |
| BR-61 | state-transition | When a runner above the project maximum is made the default through General, the save succeeds, it gets the Default badge, and the above-maximum warning still shows (answers.md Coverage gaps R48). |

### Not observable

- The plan's order after #541 and the migration numbers: no user sees build order; the effect is covered by BR-29 to BR-35.
- The setup state's field name `RunnerDto.setupState`: effect BR-48.
- Duplicate needs `secret:update` as well as `setup:update`, always, and no `project:update`: no built-in role splits them; effect BR-13.
- The run's runner id is cleared when its runner is deleted: effect BR-19, BR-50.
- No size is recorded on a run for display: nothing to see.
- A run with no spawner uses the default runner: only old or unlinked runs; effect covered by BR-36 and BR-38.
- The permission split between `setup:update`, `project:update` and `secret:update`: no built-in role holds one without the others.
- Secrets are stored outside Postgres: BR-13 and BR-20 cover what is seen.
- Rows the previous app version writes during rollout join the default runner.
- `projects.runner_*` mirrors the current default runner's size during rollout, written by a size change on the default and by Make default, never by a non-default runner: only the previous app version reads it; testing N3.
- The new item route params keep `:name` and `:version`: API naming, no user sees it.
- The Setup script body moves from `DeskSetup.tsx` to `RunnerSetupScript.tsx` unchanged: behaviour unchanged, covered by BR-23 to BR-27.

### States

- Default flag: exactly one default runner per project at all times. Make default (`setup:update`) moves the flag; the old default loses it (ADR-0111 default-agent pattern). Two admins making different runners default at once leave one default, the later (Agent call).
- An admin makes a runner default from its General tab: ticking "Use as the project default" and pressing Save changes, with no confirm. On the default runner the box is checked and disabled, so the default cannot be un-made, only moved by making another runner default (answers.md Coverage gaps R48; `apps/web/src/components/AgentPane.tsx` precedent). The pane header holds only Duplicate and Delete runner.
- A project always has at least one runner: the default cannot be deleted.
- Delete is refused for the default; for a runner any spawner picks, On or Off (Agent call); and for a runner with a run not final or with a reopenable kept session (ADR-0111 §Delete, `apps/api/src/agents/blocking-runs.ts`).
- Spawner runner choice: Project default (`runner_id` null, follows whichever runner is default at intake, as `rules.agent_id` null does) or one named runner of the same project.
- Run: runner id and name frozen at intake; size frozen when the run context loads and kept for resumes; setup script version frozen at first start; variables and secrets read at each pod creation, resume included.
- Make default is allowed for a runner above the project maximum: the General save succeeds and its above-maximum warning stays (answers.md Coverage gaps R48).

### Limits and validation

- Name: required, trimmed before the check (Agent call), 1 to 64 characters, unique per project in any case.
- New runner opens a "New runner" dialog that asks only for the name (same name rules); Create runner creates the blank runner and opens it on its General tab. Not the mockup's instant row: Minh's decision (answers.md Coverage gaps R6).
- Description: optional, at most 200 characters.
- Size: at least 1 millicore and 1 MiB, at most the project maximum on save (`runner_over_maximum`, copy "Runner size is larger than this project's maximum"; hierarchical-resource spec BR-8). Below the minimum the field shows "Enter a size above 0" (`RUNNER_ZERO`) and no size request is sent (answers.md Gate C). A maximum lowered later below a runner's size is allowed (hierarchical-resource spec BR-31).
- New blank runner: size null (platform default), no variables, no secrets, no script (Agent call).
- Variables and secrets per runner: today's name rules and reserved names; value up to 8 KiB, one line; secret at least 6 characters; 500 entries and 256 KiB of names and values per runner. The 500 cap stays deployment-set as today (`PROJECT_ENV_MAX_ENTRIES`).
- Each runner owns its variables and secrets; there is no project-wide shared set in v1.
- Setup script: up to 64 KiB, versioned per runner, change note up to 200 characters.
- Runners per project: 20; the 21st (New or Duplicate) is refused with a limit error.
- Duplicate: name prefilled "<name> copy"; the copied script becomes version 1 with the note "Copied from <name>", not the whole history (Agent call); a taken name gets the name error. Secret values are copied on the server, never returned, shown or logged; Duplicate is all or nothing.
- Duplicate of a runner above the project maximum: the copy keeps the size and shows Above maximum like its source (Agent call).

### Edge cases

- Save changes on General with the default box ticked saves name, description and size first, then makes the runner default. If the first save fails (field or form error), the default is not changed. If only the make-default call fails, the name, description and size changes stay saved and the form shows the Banner with the problem title (answers.md Coverage gaps R48; precedent `apps/web/src/features/desk/agent.form.ts` edit: update, then setDefault, error from the ApiError title). After that failure the box stays ticked, as the admin left it, so pressing Save changes again retries making the runner default (Agent call).
- Two creates with the same name: one succeeds, the other gets the name error. Two creates racing for the 20th slot: one gets the limit error.
- Spawner form open while its picked runner is deleted elsewhere: delete is refused while a spawner picks it, so only an unsaved pick races; the save is refused with a Where field error (Agent call).
- Runner edited after a run started: the run keeps its size and script, also on resume; variable and secret changes reach only pods created after the save.
- Runner renamed: past runs keep the frozen name; spawners show the new one.
- Runner above the project maximum: runs on it fail at once (`run_exceeds_allocation`, ADR-0109 verdicts); spawner and runner show the warning; it can still be made default from General, with the warning (answers.md Coverage gaps R48).
- Duplicate when the secret store fails mid-copy: nothing is created (BR-51).
- Setup test: one active test per project (workspace-setup spec §Lifecycle); a test started on runner B ends one in flight on runner A (Agent call to keep it).
- A setup test pod runs at the platform default size, whatever the runner's size, and the Setup script tab says so. Runner-sized setup tests admitted through the gate are a follow-up issue, not this change.
- Old runs (from before the upgrade) have no runner: run detail shows no Runner fact and keeps today's Setup version fact.
- Old run (from before the upgrade) that failed in setup: its end note keeps today's action, relabelled "Open Runners", which opens the default runner's Setup script tab; its script was backfilled onto the default runner, so this is not the deleted-runner case.
- Runner deleted after its runs ended: the Runner fact keeps the frozen name, unlinked; a setup-failed end note keeps its text and offers no runner action (no "Open Runners", no default runner, no setup-test action); the ticket link stays ("Open PR #N" / "Open issue #N").
- Rows the previous app version writes during rollout (env rows, script versions, setup tests without a runner) belong to the default runner (Agent call).
- During rollout `projects.runner_*` always mirrors the current default runner's size, so the previous app version sizes pods as the default runner says: a size change on the default runner writes it; Make default writes the new default's size (both null when that size is null) in the same change that moves the flag; a non-default runner's size, create, duplicate and delete never write it.
- Project delete: its runners, entries and their Secrets go with it (today's rule).

### Tenancy and permission

- Every runner read and write is project level under `withOrg` plus the project filter (AGENTS.md rule 4).
- An admin on P1 gets not found for P2's runners; org B never sees org A's. A P1 spawner cannot pick a P2 runner: the save is refused as if the runner did not exist (ADR-0104 §Guard order).
- Member and viewer: Forbidden page on `/desk/runners`, no nav item, 403 from the routes.
- Spawner form without `setup:read`: Where locked, the runner kept on save. A new spawner in that state uses Project default (Agent call). The spawner row chip still shows the runner name, because `RuleDto` carries it.
- The runner list carries counts only; spawner names reach a caller only through the rules list (`rule:read`) and the delete refusal.
- Tenant data touched: `runners`, `project_env_vars`, `setup_script_versions`, `setup_tests`, `rules`, `runs`, `projects` (size during rollout) and the project's env Secrets, all of the caller's org and project.

### Lifecycle, compatibility and side effects

- Create (blank or Duplicate), change, delete. No archive. Script history kept per runner; secret values never restorable.
- Delete removes the runner's variables, secrets (Secrets deleted through the store) and script history; finished runs keep the frozen runner name and their setup version on run detail. No size is kept on a run for display; recording it is a follow-up issue.
- Audit: runner create, update and delete; env and script entries name their runner; never a value or script text. Runner sub-resource rows read "<past> an environment variable on runner <name>", "<past> a secret on runner <name>", "updated the setup script on runner <name>" and "started a setup test on runner <name>", runner name in bold; the size row reads "changed the size of runner <name>" and keeps today's projects tail ("… for <project>"). Runner rows themselves read "created runner <name>", "updated runner <name>", "removed runner <name>" and "set default runner <name>", no article, the same shape as agent rows, and a Duplicate reads "created runner <copy name>". A row whose runner was deleted still names it (the stored runner name). Rows written before the upgrade with a project target read as they do today.
- The project-level compat routes (env, setup-script, setup-tests, and `PATCH` project `runnerSize`) write the default runner, and their audit entries name that runner the same way the runner routes do.
- Migration: each project gets "Default" (is default, size from today's project size, today's entries and versions). Spawners stay on Project default.
- `/desk/setup` redirects to `/desk/runners` with the default runner open (`tab=environment` opens Environment, otherwise Setup script). Internal keys and the `setup:*` permissions keep their names.
- Limits loses its Runner size section and keeps Capacity and Run lifecycle.
- Setup wizard: the Add agent step's runner size and the optional Prepare workspace step write the default runner (Agent call).
- Runs at once shows per runner on its General tab, from that runner's size; the Runs page and run detail slot counts come from the default runner's size, so a one-runner project sees today's numbers.
- The project setup warning banner covers the first runner in use (the default or one a spawner picks) in a warning state, default first then by name, names it and links to its Setup script tab, worked out from each runner's `RunnerDto.setupState`.
- Run detail: a Runner fact "<name>, setup v<n>" for runs with a runner (in place of today's separate Setup version fact), linked to that runner's Setup script tab while it exists and unlinked once deleted, no size; runs from before the upgrade show no Runner fact and keep today's Setup version fact. A run that used no setup script shows the name without the setup part (Agent call).
- Run detail end note for a run that failed in setup: "Open runner <name>" (today "Open workspace setup"); no runner action once the runner is deleted (no "Open Runners", no default runner); "Open Runners" for a run from before the upgrade. The ticket link ("Open PR #N" / "Open issue #N") is today's and unchanged in every shape of the note; #550 changes only the runner action (Agent call; `apps/web/src/features/runs/detail.map.ts` `setupEndNote` builds the ticket link on its own).
- Spawner list row: runner chip whenever the spawner names a runner, even while it is the current default; none on Project default.
- Runner list row and General: "Used by N spawners" counts the spawners whose runs start on it, so the default runner counts the spawners on Project default. One text for both places: "Used by 3 spawners", "Used by 1 spawner", and "Not used yet" for zero; no separate General copy.
- After Save changes on General the admin sees a toast "<name> is now the default runner" when that save made the runner default, otherwise "Runner saved" (answers.md Coverage gaps R48).
- No ticket comment, notification or live event added.
- Runners is built on top of the Spawners code (#541: Where joins the spawner form, `rules.runner_id`, the Spawners list chip), which is not on main yet (main 2f27fb6: migrations end at 0078, no Where form to extend). The plan starts only after #541 is merged; the Runners migrations come right after #541's numbers; the spawner-side tests go into the files #541 creates.
- ADR-0107 (env and script per runner) and ADR-0109 (reservation from the runner) and the Spawners spec change in the same PR.

### Out of scope

- Image, node selector, tolerations, runtime class, disk and workspace size per runner (they stay platform settings, `RUN_POD_*`).
- Run lifecycle per runner: time limit, idle end, keep times, auto resumes and runs per ticket stay project-wide on Limits.
- Runners shared across projects or set at org level.
- Picking a runner at trigger time (in the comment or on Run now).
- Renaming anything else in the DB or API.
- Follow-up release: re-run the fill, set `runner_id` not null on the env and script tables, drop the old uniques and indexes, the rollout trigger and `projects.runner_*`, validate the runs FK.

## Architecture

Confirmed by the human at planning time.

### Overview

```mermaid
flowchart LR
    subgraph web["apps/web"]
        RP["Runners page /desk/runners"]:::new
        WH["Spawner form Where, row chip (on #541's form)"]:::changed
        RD["Run detail Runner fact, Limits, audit sentences, setup banner"]:::changed
    end
    subgraph contracts["packages/contracts"]
        CS["runners schemas, route groups, runnerId param, RuleDto/RunDto/SetupTestDto fields"]:::changed
    end
    subgraph api["apps/api"]
        RM["runners module (CRUD, size, default, duplicate, delete)"]:::new
        SM["setup services (per runner; project routes as default-runner compat)"]:::changed
        AU["audit interceptor and view (runner target)"]:::changed
        RS["rules, runs, projects services"]:::changed
    end
    subgraph core["packages/core"]
        RR["runners/resolve (run's runner, else project default)"]:::new
        IN["intake (records runner id and name)"]:::changed
    end
    subgraph worker["apps/worker"]
        AC["run and setup-test activities (size, env, script from the runner)"]:::changed
    end
    PG[("Postgres: runners, runner_id columns, trigger (0081, 0082)")]:::changed
    SS["SecretStore (get/put/delete)"]
    GATE["Resource gate (ADR-0109)"]
    K8S["Kubernetes Job via KubeGateway (shape unchanged)"]

    RP -->|"runner CRUD, env, script, tests"| RM
    RP --> SM
    WH -->|"rule create/update with runnerId"| RS
    RD -->|"RunDto.runner, RunnerDto list"| RS
    RM -->|"rows under withOrg"| PG
    RM -->|"Duplicate copy, delete cleanup"| SS
    SM --> PG
    RM --> AU
    SM --> AU
    IN --> RR
    IN -->|"runs.runner_id, runner_name"| PG
    AC --> RR
    AC -->|"reserve the runner's effective size"| GATE
    AC -->|"env and secrets by runner at each pod"| SS
    AC -->|"podJob/buildRunJob"| K8S

    classDef new fill:#e6f4ea,stroke:#1e7e34
    classDef changed fill:#fff4e0,stroke:#b26a00
```

- contracts: runner schemas (`packages/contracts/src/schemas/runners.ts`), route table groups, route access (new param `runnerId`), `RuleDto`, `SetupTestDto` and `RunDto` fields. Contracts first (AGENTS.md rule 1).
- db: the `runners` table, new columns, two migrations and a rollout trigger (`docs/conventions/architecture.md` §5).
- core: `packages/core/src/runners/` resolves a run's runner (its `runner_id`, else the project default) and its effective size; used by intake (`process-ticket-event.ts` and #541's spawner firing and Run now intake), worker and api. It is in core because api and worker share it (Agent call).
- api: new `apps/api/src/runners/` module (CRUD, size, default, duplicate, delete); the `apps/api/src/setup/*` services take a runner id; the project-level setup routes stay as compat aliases on the default runner.
- worker: activities read the run's runner for size, env and script; the setup-test activity reads the test's runner env. No workflow code change.
- web: Runners route and screen, Where in the spawner form, Limits loses Runner size, run detail Runner fact. `web -> contracts` only.
- runner image: no change.
- Layering: apps -> core -> db, contracts; web -> contracts only (AGENTS.md rule 2).

### Data model

Migration: `packages/db/migrations/0081_runners.sql` (schema, expand) and `packages/db/migrations/0082_runners_backfill.sql` (data, its own migration), numbered right after whatever numbers #541 lands with (0081/0082 if #541 lands 0079/0080 and nothing more; renumbered to match what lands). Applied migrations are never edited (`docs/conventions/database.md` §5, AGENTS.md rule 8).

```mermaid
erDiagram
    projects ||--|{ runners : "has (new; exactly one is_default)"
    runners ||--o{ project_env_vars : "owns (runner_id, added; cascade)"
    runners ||--o{ setup_script_versions : "owns (runner_id, added; cascade)"
    runners |o--o{ setup_tests : "tested on (runner_id, added; set null)"
    runners |o--o{ rules : "picked by (runner_id, added; null = project default; no action)"
    runners |o--o{ runs : "started on (runner_id, added; set null; runner_name frozen)"
```

#### runners (new; scope: project)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| `id` | uuid | no | random | pk | added | |
| `org_id` | uuid | no | none | `runners_org_idx` | added | RLS key |
| `project_id` | uuid | no | none | fk `projects` on delete cascade | added | |
| `name` | text | no | none | `runners_project_name_lower_key` unique (project_id, lower(name)); `runners_name_check` char_length 1-64 | added | Trimmed before the check |
| `description` | text | yes | none | `runners_description_check` null or at most 200 | added | |
| `is_default` | boolean | no | false | `runners_project_default_key` partial unique (project_id) where is_default | added | Exactly one per project |
| `size` | jsonb | yes | none | `runners_size_check` null or an object with exactly `cpuMillicores` and `memoryMiB`, JSON numbers >= 1 | added | Typed by `RunnerSizeSchema`; null means the platform default |
| `created_by` | text | yes | none | | added | |
| `created_at` | timestamptz | no | now | | added | |
| `updated_at` | timestamptz | no | now | | added | |

RLS: `orgPolicy()`, ENABLE + FORCE RLS, grants SELECT/INSERT/UPDATE/DELETE to `agentdesk_app` (agents table precedent, `docs/conventions/database.md` §2-§4).

#### project_env_vars (changed; scope: project)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| `runner_id` | uuid | yes (not null in the follow-up release) | none | fk `runners` on delete cascade; unique `project_env_vars_runner_name_key` (runner_id, name); index (runner_id, kind, name collate "C") | added | Each runner owns its entries |
| (constraint) `project_env_vars_project_name_key` | unique | | | | removed | Replaced by (runner_id, name) |

Secret names stay `org-{orgId}-env-{entryId}`, so no Secret moves. RLS: unchanged.

#### setup_script_versions (changed; scope: project)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| `runner_id` | uuid | yes (not null in the follow-up release) | none | fk `runners` on delete cascade; unique `setup_script_versions_runner_version_key` (runner_id, version) | added | Versioned per runner |
| (constraint) `setup_script_versions_project_version_key` | unique | | | | removed | Replaced by (runner_id, version) |

The table keeps no UPDATE/DELETE grant: the cascade runs as an RI action, as project delete already does. RLS: unchanged.

#### setup_tests (changed; scope: project)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| `runner_id` | uuid | yes | none | fk `runners` on delete set null; `setup_tests_runner_created_idx` (runner_id, created_at desc) | added | Latest test per runner; SET NULL so a running test keeps its row and ends normally (Agent call) |

RLS: unchanged.

#### rules (changed; scope: project)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| `runner_id` | uuid | yes | none | fk `runners` on delete no action; `rules_runner_idx` | added | Null follows the project default runner, as `agent_id` does. NO ACTION (not RESTRICT) so a project delete cascades rules and runners in one statement; a racing runner delete gets 23503, mapped to 409 (Agent call) |

RLS: unchanged.

#### runs (changed; scope: project)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| `runner_id` | uuid | yes | none | fk `runners` on delete set null, NOT VALID (validated in the follow-up release); `runs_runner_idx` | added | Recorded at intake (0024 precedent for NOT VALID) |
| `runner_name` | text | yes | none | | added | Frozen at intake; null for runs from before the upgrade |

No `runs.runner_size` column. RLS: unchanged.

#### Rollout trigger and backfill

- Rollout trigger (in 0081): BEFORE INSERT on `project_env_vars`, `setup_script_versions` and `setup_tests` sets `runner_id` to the project's default runner when it is null, so a row the previous app version writes during rollout lands on the default runner. It runs as invoker under RLS and is dropped in the follow-up release (Agent call).
- Backfill 0082: per org (`set_config('app.org_id', …)`, as `0048_agent_configs_backfill.sql`), per project: insert "Default" (`is_default`, size from `projects.runner_*`, null if either is null) when the project has none; set `runner_id` on env rows, script versions and setup tests where it is null. Rules and runs untouched. Idempotent.
- Project create seeds "Default" in the same transaction as the project, default agent and poll cursor (`docs/conventions/database.md` §6, multi-agent precedent).
- During rollout `projects.runner_cpu_millicores` / `runner_memory_mib` stay, with no schema change, and always mirror the current default runner's size (both null when its size is null), so the previous app version, which reads them, sizes pods as the default runner. They are written only by `PATCH /api/projects/:projectId` `runnerSize` (compat), `PUT /api/runners/:runnerId/size` when that runner is the default, and Make default (the new default's size), each in the same transaction as the runner write; never by a non-default runner's size, create, duplicate or delete (delete can't touch the default; create and duplicate make non-default runners). `ProjectDto.runnerSize` / `UpdateProjectRequest.runnerSize` stay and mean the default runner's size (multi-agent compat precedent: agents.get/put act on the default agent).

### API

All routes are project level: `withOrg` plus the project filter; item routes resolve the project from `runnerId` (new case in `apps/api/src/access/target-resolver.ts`). Guard order per ADR-0104; another org's or project's runner is 404.

| Method | Path | Who may call it | Request | Response | Contract |
| ------ | ---- | --------------- | ------- | -------- | -------- |
| GET | `/api/projects/:projectId/runners` | `setup:read`, project | `PageQuery` | 200 `Page<RunnerDto>`, order is_default desc, lower(name), id | `routes.runners.list` |
| POST | `/api/projects/:projectId/runners` | `setup:update`, project; with `sourceRunnerId` also `secret:update` (in-service check) | `CreateRunnerRequest` | 201 `RunnerDto`; 409 name taken (`/name`); 409 cap 20; 422 `/sourceRunnerId` not in the project; 403 without `secret:update` on Duplicate | `routes.runners.create` |
| GET | `/api/runners/:runnerId` | `setup:read`, project | none | 200 `RunnerDto` | `routes.runners.get` |
| PATCH | `/api/runners/:runnerId` | `setup:update`, project | `UpdateRunnerRequest` | 200 `RunnerDto`; 409 name taken | `routes.runners.update` |
| PUT | `/api/runners/:runnerId/size` | `project:update`, project | `PutRunnerSizeRequest` | 200 `RunnerDto`; 409 `runner_over_maximum`, pointer `/size/<field>`; on the default runner also writes `projects.runner_*` | `routes.runners.size` |
| POST | `/api/runners/:runnerId/default` | `setup:update`, project | none | 200 `RunnerDto`; writes `projects.runner_*` with the new default's size | `routes.runners.setDefault` |
| DELETE | `/api/runners/:runnerId` | `setup:update`, project | none | 204; 409 default runner; 409 a rule names it (names up to 5); 409 a run not final or with a kept session | `routes.runners.remove` |
| GET | `/api/runners/:runnerId/env` | `setup:read`, project | as today | as today | `routes.runnerEnv.list` |
| POST | `/api/runners/:runnerId/env-vars` | `setup:update`, project | as today | as today; caps per runner | `routes.runnerEnv.createVar` |
| PUT | `/api/runners/:runnerId/env-vars/:name` | `setup:update`, project | as today | as today | `routes.runnerEnv.updateVar` |
| DELETE | `/api/runners/:runnerId/env-vars/:name` | `setup:update`, project | none | 204 | `routes.runnerEnv.removeVar` |
| POST | `/api/runners/:runnerId/env-secrets` | `secret:update`, project | as today | as today; caps per runner | `routes.runnerEnv.createSecret` |
| PUT | `/api/runners/:runnerId/env-secrets/:name` | `secret:update`, project | as today | as today | `routes.runnerEnv.updateSecret` |
| DELETE | `/api/runners/:runnerId/env-secrets/:name` | `secret:update`, project | none | 204 | `routes.runnerEnv.removeSecret` |
| GET | `/api/runners/:runnerId/setup-script` | `setup:read`, project | none | as today | `routes.runnerSetupScript.get` |
| PUT | `/api/runners/:runnerId/setup-script` | `setup:update`, project | as today | as today | `routes.runnerSetupScript.put` |
| GET | `/api/runners/:runnerId/setup-script/versions` | `setup:read`, project | `PageQuery` | as today | `routes.runnerSetupScript.versions` |
| GET | `/api/runners/:runnerId/setup-script/versions/:version` | `setup:read`, project | none | as today | `routes.runnerSetupScript.version` |
| POST | `/api/runners/:runnerId/setup-tests` | `setup:test`, project | as today | as today; `SetupTestDto.runnerId` | `routes.runnerSetupTests.create` |
| GET | `/api/runners/:runnerId/setup-tests/latest` | `setup:read`, project | none | as today | `routes.runnerSetupTests.latest` |
| POST, PATCH | `/api/projects/:projectId/rules`, `/api/rules/:ruleId` (from #541) | `rule:create` / `rule:update`, project | gains optional nullable `runnerId` | 422 `/runnerId` when not in the project; `RuleDto` gains `runnerId`, `runnerName` | `routes.rules` |
| (compat) | `/api/projects/:projectId/env`, `env-vars`, `env-secrets`, `setup-script`, `setup-tests` and `PATCH /api/projects/:projectId` `runnerSize` | unchanged permissions | unchanged | unchanged; act on the default runner (`runnerSize` writes the default runner's size and `projects.runner_*`) | existing routes |

- New `packages/contracts/src/schemas/runners.ts`:
  - `RunnerName` (trimmed, 1-64), `RunnerDescription` (0-200), `RUNNERS_MAX_PER_PROJECT = 20`.
  - `RunnerSetupState`, DTO field `setupState`, the one name every area uses: `{ version: int | null (null = no script or empty), lastTest: { status: SetupTestStatus, exitCode: int | null, finishedAt: Timestamp | null, matchesCurrentScript: boolean } | null }`. These are the raw fields `setupWarningOf` (`apps/web/src/features/setup-script/map.ts`) reads, so the banner rule stays in web and is computed per runner without extra reads (Agent call).
  - `RunnerDto` `{ id, projectId, name, description | null, isDefault, size: RunnerSize | null, effectiveSize: RunnerSize, aboveMaximum: boolean, variables: int, secrets: int, setupState: RunnerSetupState, usage: { rules: int, blockingRuns: int }, createdAt, updatedAt }`. `usage.rules` counts rules with this `runner_id`, plus rules on Project default for the default runner. Counts only, no spawner names (`AgentDto.usage` precedent, `packages/contracts/src/schemas/agents.ts`). Counts, usage and setup state come from grouped/lateral queries; the script hash is compared in SQL, so no script body is read for the list.
  - `CreateRunnerRequest` `{ name, description?, sourceRunnerId? }`; `UpdateRunnerRequest` `{ name?, description? }`; `PutRunnerSizeRequest` `{ size: RunnerSize | null }`.
- `RunnerSizeSchema` (`schemas/resources.ts`) is reused as the jsonb type of `runners.size`.
- `RuleDto` gains `runnerId: Id.nullable()` and `runnerName: string | null`; create and update requests gain an optional nullable `runnerId`. The name lets the row chip and the locked Where show the runner without `setup:read` (Agent call).
- `SetupTestDto` gains `runnerId: Id.nullable()`.
- `RunDto` gains `runner: { id: Id.nullable(), name: string } | null`: null for runs from before the upgrade (`runs.runner_name` null), `id` null once the runner is deleted. Run detail shows "<name>, setup v<n>" with the existing `setupScriptVersion`; no size.
- Route table: new groups `runners`, `runnerEnv`, `runnerSetupScript`, `runnerSetupTests`, mirroring the old groups so audit action ids stay distinct and old keys keep their meaning (Agent call). Route keys mirror the old groups' key names (Agent call): `runners.list|create|get|update|size|setDefault|remove`; `runnerEnv.list|createVar|updateVar|removeVar|createSecret|updateSecret|removeSecret`; `runnerSetupScript.get|put|versions|version`; `runnerSetupTests.create|latest`.
- Item params: new `runnerEnvEntryParams = { runnerId: uuid, name: EnvName }` and `runnerSetupVersionParams = { runnerId: uuid, version: <the same int schema as setupVersionParams> }` beside `envEntryParams` / `setupVersionParams` in `routes.ts`, the same schemas with `runnerId` where those have `projectId`. The existing project params and routes are not renamed in this PR.
- `route-access.ts`: `ProjectParam` gains `runnerId`; one entry per route above.
- Duplicate is `sourceRunnerId` on create, not a second resource (Agent call). It always also requires `secret:update`, whether or not the source has secrets, and never `project:update` (the copy repeats a saved size, even one above the maximum). Without it: 403, nothing created, checked before any SecretStore call, through the in-service `can(access, permission, { projectId })` check (`apps/api/src/assignments/assignments.service.ts`, `can` in `packages/contracts/src/access.ts`). The route entry stays `setup:update` (one permission per route).
- Size is a one-per-parent sub-document so it keeps its own permission, one permission per route (Agent call). It uses the existing `validateRunnerSize` and `ResourceConflictException`. When the runner is the default it also writes `projects.runner_*` in the same transaction.
- Make default follows `agents.setDefault`. In the same transaction that moves the flag, under the project row lock, it writes `projects.runner_*` with the new default's size (both columns null when that size is null).
- `PATCH /api/projects/:projectId` `runnerSize` (compat) writes the default runner's `size` and `projects.runner_*` in one transaction.
- Delete follows `apps/api/src/agents/agents.service.ts` delete and `blocking-runs.ts` (refusal wording as agents). The API keeps its 409 for the default runner; the dialog copy ("<name> is the default runner", then "Make another runner the default first, then delete this one.") is web's, from BR-16, with no API copy change.
- End, events (SSE) and terminal of a setup test stay on `/api/setup-tests/:setupTestId/…`, authz unchanged.
- Rule create/update resolve `runnerId` as `rules.service.ts` resolves the agent; no extra permission.
- Compat: the project-level env, setup-script and setup-tests routes keep their paths, bodies and permissions and act on the default runner; `PATCH /api/projects/:projectId` `runnerSize` writes the default runner. The setup wizard keeps using them.
- Locking: runner create, duplicate, make default and delete lock the project row (`FOR UPDATE`, as `project-env.service` `lockProject`), so the cap, the name and the single default are serialized; env writes lock the runner row. `PUT /api/runners/:runnerId/size` also locks the project row before it reads `is_default`, so a size change racing a Make default can't leave `projects.runner_*` holding a runner that is no longer the default (Agent call).
- Audit mechanism (Agent call): the service that writes a runner records it for the audit row through the request context, as `recordAuditChange` does today: new `recordAuditRunner({ id, name })` sets `RequestContext.auditRunner`. When it is set, `AuditInterceptor` writes `targetType 'runners'`, `targetId <runner id>` and merges `runnerName` into the payload (a `runnerName` sent in the body is dropped first, as `withChange` drops a forged from/to). Runner routes record their runner (create and duplicate: the new one; delete: the deleted one, name read before delete); the compat routes (env, setup-script, setup-tests start) record the default runner they wrote, so a compat row and a runner-route row look the same. `AUDIT_ENV_BY_ACTION` gains the `runnerEnv.*` actions, so runner env rows carry `{ kind, name }` like the project ones. The typed `project.runner_size.updated` entry, written by both `PATCH /api/projects/:projectId` `runnerSize` and `PUT /api/runners/:runnerId/size`, gets target `runners:<runner id>` and payload `{ projectId, runnerId, runnerName, before, after }` (numbers only otherwise); its action id stays, so old rows still read. View: `audit.service.ts` adds `runners` to the target lookups (name, projectId, as agents); `audit-view.ts` `labelOf` falls back to the stored `runnerName` when the runner was deleted, shown only to a viewer who sees `row.projectIds[0]`. No value and no script text in any row (`redactBody` unchanged).
- Audit sentences in web:
  - `apps/web/src/features/audit/describeAction.ts`: a runner sub-resource branch, taken before `requestPhrase`, when `dto.target.type === 'runners'`, `dto.target.label` is not null and the route key's group is `runnerEnv`, `runnerSetupScript`, `runnerSetupTests` or one of the compat groups `projectEnv`, `setupScript`, `setupTests` (so a compat row reads exactly like a runner-route row). It returns `[plain(' <past> <phrase> on runner '), strong(label)]`: `createVar|updateVar|removeVar` -> "<created|updated|removed> an environment variable on runner **<name>**"; `createSecret|updateSecret|removeSecret` -> "<past> a secret on runner **<name>**"; `put` (setup script) -> "updated the setup script on runner **<name>**"; `create` (setup tests) -> "started a setup test on runner **<name>**". The past tense comes from the existing PAST table, except setup-test create, which is "started".
  - Runner rows themselves (`runners.create|update|remove|setDefault`) go through today's `requestPhrase` with `GROUP_NOUN` `runners: 'runner'` and `KEY_NOUN` `'runners.setDefault': 'default runner'`, no article and no "the", as agent rows read: "created runner **Large build**", "updated runner **Large build**", "removed runner **Large build**", "set default runner **Large build**". No new code path. `GROUP_NOUN` also gains `runnerEnv: 'environment variable'`, `runnerSetupScript: 'setup script'`, `runnerSetupTests: 'setup test'` for the label-null fallback. Duplicate audits as create, since it is create with `sourceRunnerId`: "created runner **<copy name>**".
  - `apps/web/src/features/audit/map.ts` `tail`, `project.runner_size.updated`: when `target.type === 'runners'` and the label is not null, "changed the size of runner **<name>**" followed by today's `projectsFor` tail; otherwise today's "changed the runner size" + `projectsFor`.
  - Old rows (target type `projects` or none, written before the upgrade) never take the new branches, so they read as today.
  - A runner-target row with a null label (runner deleted and no stored `runnerName` shown to this viewer) falls back to today's label-less sentence ("created an environment variable", "changed the runner size for <projects>") (Agent call).
- No webhook or WebSocket change. The existing `/api/setup-tests/:setupTestId/end` is left as is (out of scope).

Naming: every path follows `docs/conventions/backend.md` §12 (plural nouns, lowercase-hyphen, resource-named params `:projectId` and `:runnerId`, at most two ids, non-CRUD actions as a `POST` or `PUT` to a noun sub-resource, existing resource names `env`, `env-vars`, `env-secrets`, `setup-script`, `setup-tests`, `default` reused). The item params `:name` and `:version` under `/api/runners/:runnerId/…` are kept as the existing project routes name them: they are natural keys, not ids, and §12's resource-name rule targets a bare `:id`; the runner routes and the compat routes keep one name for the same param. The existing project routes are not renamed in this PR; a §12 wording for natural-key params is a follow-up issue.

### Folder structure

Paths checked on disk at 2f27fb6 and again at 6a554c8 (the drawing's baseline commit) against `apps/web/design/next-stories/runners/`; files the Spawners build (#541) adds are marked "from #541". Every product file the approved drawing changes is named, plus the wiring those changes need (answers.md G10). Files the drawing only clones unchanged (`components/AuditRow.module.css`, `components/RunnerSizeFields.module.css`) and its relative import paths (the drawing's `screens/DeskAudit.tsx`, `DeskMembers.tsx`, `DeskSkills.tsx`, `projectShellFrame.tsx`, `components/AuditRow.tsx` and `mocks/rules.ts` differ only in those) are left out.

```text
packages/contracts/
└── src/
    ├── schemas/
    │   ├── runners.ts                          # A  RunnerName, RunnerDescription, RUNNERS_MAX_PER_PROJECT, RunnerSetupState, RunnerDto, Create/Update/PutRunnerSize requests
    │   ├── runners.test.ts                     # A  name 0/1/64/65 and trimmed, description 200/201, RunnerDto has no names field
    │   ├── rules.ts                            # M  RuleDto runnerId, runnerName; create/update runnerId
    │   ├── runs.ts                             # M  RunDto.runner { id | null, name } | null
    │   └── setup.ts                            # M  SetupTestDto.runnerId
    ├── index.ts                                # M  export runners schemas
    ├── routes.ts                               # M  groups runners, runnerEnv, runnerSetupScript, runnerSetupTests
    ├── routes.test.ts                          # M  new groups
    ├── route-access.ts                         # M  ProjectParam runnerId; entries per runner route
    └── route-access.test.ts                    # M  new entries

packages/db/
├── migrations/
│   ├── 0081_runners.sql                        # A  runners table, runner_id columns, constraints, indexes, rollout trigger (number after #541's)
│   ├── 0082_runners_backfill.sql               # A  Default runner per project, runner_id on env rows, versions, setup tests
│   └── meta/
│       ├── 0081_snapshot.json                  # A
│       ├── 0082_snapshot.json                  # A
│       └── _journal.json                       # M
├── src/schema/app.ts                           # M  runners table, new columns
└── test/
    ├── migrate.int.test.ts                     # M  describe "migrations 0081 and 0082 on old-schema data"
    ├── rls.int.test.ts                         # M  runners row in the insert set
    ├── tenant-isolation-catalog.int.test.ts    # M  covers runners
    └── applied-migrations.sha256               # M  new lines only

packages/core/
├── src/
│   ├── runners/
│   │   ├── index.ts                            # A  exports
│   │   └── resolve.ts                          # A  a run's runner (runner_id, else project default) and effective size
│   ├── intake/
│   │   ├── process-ticket-event.ts             # M  records runner_id and runner_name at intake
│   │   └── process-spawner-firing.ts           # M  (from #541) schedule firing and Run now record the runner
│   └── index.ts                                # M  export runners
└── test/
    ├── runners/                                # A  runner resolution tests
    ├── intake.int.test.ts                      # M  describe "runner resolution"
    └── kube/job-spec.test.ts                   # M  runner name is not a label value

apps/api/
├── src/
│   ├── runners/
│   │   ├── runners.module.ts                   # A
│   │   ├── runners.controller.ts               # A  runner, size, default routes
│   │   ├── runners.service.ts                  # A  CRUD, size, make default, delete (reuses agents/blocking-runs.ts)
│   │   └── runner-duplicate.ts                 # A  server-side secret copy, all or nothing
│   ├── setup/
│   │   ├── project-env.controller.ts           # M  runner routes; project routes as default-runner compat
│   │   ├── project-env.service.ts              # M  takes a runner id; caps per runner
│   │   ├── setup-script.controller.ts          # M  runner routes; compat
│   │   ├── setup-script.service.ts             # M  versions per runner
│   │   ├── setup-tests.controller.ts           # M  runner routes; compat
│   │   └── setup-tests.service.ts              # M  test on a runner; one active test per project
│   ├── access/target-resolver.ts               # M  runnerId case
│   ├── rules/rules.service.ts                  # M  resolve runnerId; RuleDto runnerId, runnerName
│   ├── runs/runs.service.ts                    # M  RunDto.runner
│   ├── projects/projects.service.ts            # M  create seeds Default; runnerSize writes the default runner; maxConcurrentRuns from it
│   ├── resources/org-resources.service.ts      # M  default runner's size
│   ├── audit/
│   │   ├── audit-changes.ts                    # M  recordAuditRunner / takeAuditRunner; runner_size entry target and payload
│   │   ├── audit.interceptor.ts                # M  runner target, runnerName merge, AUDIT_ENV_BY_ACTION runnerEnv.*
│   │   ├── audit.interceptor.test.ts           # M
│   │   ├── audit.service.ts                    # M  runners target lookup
│   │   ├── audit-view.ts                       # M  runner label, deleted-runner fallback
│   │   └── audit-view.test.ts                  # M
│   ├── common/request-context.ts               # M  auditRunner
│   └── app.module.ts                           # M  RunnersModule
└── test/
    ├── runners.int.test.ts                     # A  runner routes, duplicate, delete, access
    ├── project-env.int.test.ts                 # M  retargeted per runner; compat
    ├── setup-script.int.test.ts                # M  retargeted per runner; compat
    ├── setup-tests.int.test.ts                 # M  per runner; compat
    ├── rules.int.test.ts                       # M  runnerId (cases in #541's file)
    ├── runs.int.test.ts                        # M  RunDto.runner
    ├── projects.int.test.ts                    # M  runnerSize on the default runner, maxConcurrentRuns
    └── audit-changes.int.test.ts               # M  runner routes and compat routes name the runner

apps/worker/
├── src/activities/
│   ├── run.activities.impl.ts                  # M  loadRun size, recordedSetupScript, env by runner
│   ├── project-env.ts                          # M  env by runner id
│   └── setup-test.activities.impl.ts           # M  the test's runner env; deleted runner fails non-retryable
└── test/
    ├── project-env.int.test.ts                 # M
    ├── run.activities.int.test.ts              # M
    └── setup-test.activities.int.test.ts       # M

apps/web/
├── scripts/parity.mjs                          # M  DeskSetup script entries renamed DeskRunnerScript*
├── src/
│   ├── app/routes/
│   │   ├── o.$org.p.$project.desk.runners.tsx  # A  /desk/runners, setup:read guard, search runner/tab/varsPage/secretsPage/page
│   │   ├── o.$org.p.$project.desk.setup.tsx    # M  redirect only: beforeLoad redirect to /desk/runners; no longer renders DeskSetup
│   │   └── o.$org.p.$project.desk.agent.tsx    # M  no longer reads project.runnerSize / defaultRunnerSize for Limits and passes no size to limits.save; onSaveLimits(limits)
│   ├── features/
│   │   ├── runners/
│   │   │   ├── queries.ts                      # A
│   │   │   ├── mutations.ts                    # A  General save: PATCH, PUT size, then make default; runnerRequest, runnerErrorsOf, RUNNER_ZERO moved in from desk/agent.form.ts
│   │   │   ├── mutations.test.ts               # A  General save sequence (request order); the #367 runner-size cases moved in from desk/agent.form.test.ts
│   │   │   ├── map.ts                          # A  the one "Used by" mapper for list row and General, and row text
│   │   │   ├── map.test.ts                     # A
│   │   │   └── runners.route.test.tsx          # A  describe "runners route: General size and derived concurrency (#367)": the agent route's #367 cases moved in (TC-9.1 to 9.3, #499, TC-3.1, TC-8.1, TC-8.4, TC-5.1, TC-9.4), each on a fixture runner's General tab at /desk/runners, TC tags kept
│   │   ├── desk/
│   │   │   ├── agent.form.ts                   # M  useSaveLimits saves limits only (no runner argument, no runner errors); capacityOf drops the runner block; its runner-size helpers move to features/runners
│   │   │   ├── agent.form.test.ts              # M  useSaveLimits cases drop the runner option; the projects request never carries runnerSize; runner-size cases move to features/runners/mutations.test.ts
│   │   │   └── agent.route.test.tsx            # M  its #367 runner-size cases move to features/runners/runners.route.test.tsx; TC-28.1 stays as a Limits case; the L272 case keeps its assertion with a new comment; the #444 admin case drops runner size and asserts no "CPU (cores)" on Limits; the emptied #367 describe is removed
│   │   ├── setup-script/                       # M  every file takes a runner id; useSetupWarning.ts and map.ts read the runners list (banner selector)
│   │   │   ├── map.ts                          # M  props type imported from RunnerSetupScript
│   │   │   ├── map.test.ts                     # M  imports SETUP_SCRIPT_STARTER from RunnerSetupScript
│   │   │   ├── setup.route.test.tsx            # M  imports SETUP_SCRIPT_STARTER from RunnerSetupScript
│   │   │   └── useSetupWarning.test.tsx        # A  reads the runners list, picks the first in-use runner in a warning state
│   │   ├── setup/
│   │   │   └── setup.route.test.tsx            # M  BR-34: the wizard's spawner has runnerId null
│   │   ├── runs/
│   │   │   ├── detail.map.ts                   # M  Runner fact, setup-failed end note in three shapes (runner linked; runner deleted: ticket link only; before the upgrade: "Open Runners" + ticket link)
│   │   │   └── detail.map.test.ts              # M
│   │   ├── audit/
│   │   │   ├── describeAction.ts               # M  runner sub-resource branch; runner group nouns
│   │   │   ├── describeAction.test.ts          # M
│   │   │   ├── map.ts                          # M  runner_size row on a runner target
│   │   │   ├── map.test.ts                     # M
│   │   │   └── map.changes.test.ts             # M  size before/after for both target shapes
│   │   └── chrome/nav.ts                       # M  "Runners"
│   ├── screens/
│   │   ├── DeskRunners.tsx                     # A  page header, RunnerList, runner pane (Duplicate, Delete runner) and tabs; General form with "Use as the project default"
│   │   ├── deskRunners.test.tsx                # A  Runners screen, pane header and General form cases (BR-5, BR-6, BR-8, BR-14, BR-52, BR-56 to BR-61) and the #367 size and capacity cases moved from desk.test.tsx
│   │   ├── DeskRunners.module.css              # A
│   │   ├── RunnerSetupScript.tsx               # A  DeskSetup's Setup script body (editor, last-test banner, test panel and log, side panel with Plugins and Version history), unchanged in behaviour, with SETUP_SCRIPT_STARTER and the types it uses
│   │   ├── runnerSetupScript.test.tsx          # A  deskSetup.test.tsx cases, every case kept, rendering RunnerSetupScript
│   │   ├── DeskSetup.tsx                       # D  with its own frame and Script/Environment tabs
│   │   ├── deskSetup.test.tsx                  # D  moved to runnerSetupScript.test.tsx
│   │   ├── index.ts                            # M  drop DeskSetup exports; export RunnerSetupScript, SETUP_SCRIPT_STARTER and the moved types
│   │   ├── SetupWorkspace.tsx                  # M  imports SETUP_SCRIPT_STARTER from RunnerSetupScript
│   │   ├── DeskSetupEnvironment.tsx            # M  per runner; copy "on this runner"; doc comment no longer names DeskSetup
│   │   ├── DeskAgent.tsx                       # M  onSaveLimits(limits) with no runner size; Limits doc comment "the capacity the organization gave this project"
│   │   ├── DeskAgentPanels.tsx                 # M  Limits loses Runner size
│   │   ├── desk.test.tsx                       # M  Limits: no Runner size section, onSaveLimits called with the limits only; the #367 runner-size cases move to screens/deskRunners.test.tsx
│   │   ├── DeskRules.tsx                       # M  (from #541) RulePane passes `where` through to RuleForm
│   │   ├── RunDetail.tsx                       # M  RunDetailLinks.runner for the Runner fact link; the setup link's doc reads "the Runners page, for a run from before the upgrade"
│   │   ├── runDetail.test.tsx                  # M  the Runner fact links to RunDetailLinks.runner when given, plain text without it
│   │   ├── RunSidePanel.tsx                    # M  Runner fact
│   │   ├── DeskFrame.tsx                       # M  per-runner setup warning banner, button "Open runner"
│   │   ├── desk.stories.tsx                    # M  Runners, Spawner Where, Limits and frame stories; DeskSetup* script stories become DeskRunnerScript*
│   │   ├── runDetail.stories.tsx               # M  Runner fact and setup-failed note stories
│   │   └── storyIds.ts                         # M  DeskRunnerScript* and the new screen stories
│   ├── components/
│   │   ├── RunnerList.tsx                      # A  (+ .module.css, .stories.tsx, .test.tsx)
│   │   ├── RunnerDialog.tsx                    # A  (+ .module.css, .stories.tsx, .test.tsx)
│   │   ├── DeleteRunnerDialog.tsx              # A  (+ .module.css, .stories.tsx, .test.tsx)
│   │   ├── RunnerWhere.tsx                     # A  (+ .module.css, .stories.tsx, .test.tsx)
│   │   ├── index.ts                            # M  exports the new components
│   │   ├── RuleForm.tsx                        # M  (from #541) Where section (+ stories, test)
│   │   ├── RuleSentence.tsx                    # M  (from #541) runner clause (+ stories)
│   │   ├── RuleRow.tsx                         # M  (from #541) runner chip (+ stories)
│   │   ├── Composites.test.tsx                 # M  (cases also in #541) RuleRow runner chip, RuleSentence runner clause
│   │   ├── RunnerSizeFields.tsx                # M  maximum may be unknown; above-max copy "on this runner" (+ stories, test)
│   │   ├── AuditRow.stories.tsx                # M  runner-target rows
│   │   └── pageTitle.ts                        # M  DESK_CRUMB "Runners"
│   ├── test/coverage.test.ts                   # M  board checks renamed with the DeskRunnerScript* stories
│   └── mocks/
│       ├── index.ts                            # M  exports the runner fixtures
│       ├── types.ts                            # M  RunDetailData.runner
│       ├── runDetail.tsx                       # M  Runner fact on the run-detail fixtures; setup-failed note in its three shapes (runner exists, runner deleted, before the upgrade)
│       ├── runners.ts                          # A  view fixtures built from dto/runners.ts
│       ├── shellMenus.tsx                      # M  "Runners"
│       ├── dto/
│       │   ├── runners.ts                      # A  RunnerDto fixtures: the drawing's set in API order (Default, GPU experiments, Large build, Nightly dependency check, Triage, the long-name runner), the one set stories, Vitest and mock e2e read; `migratedRunnerFixtures` (BR-3's `runners-migrated` scenario, derived from today's fixtures)
│       │   ├── rules.ts                        # M  runnerId, runnerName
│       │   ├── runs.ts                         # M  runner (null, { id, name }, { id: null, name })
│       │   └── audit.ts                        # M  runner-target and compat entries
│       └── msw/
│           ├── handlers.ts                     # M  runner handlers; env, script, test state per runner; invoicer-api's runnerSize and maxConcurrentRuns mirror its default runner; `runners-migrated` scenario
│           └── contract.test.ts                # M  parse the new fixtures, `migratedRunnerFixtures` included
└── e2e/
    ├── mock/
    │   ├── runners.spec.ts                     # A  BR-14 on Large build; BR-61 its own case on GPU experiments
    │   ├── desk-setup*.spec.ts                 # M  cases moved into runners.spec.ts or retargeted
    │   ├── spawners.spec.ts                    # M  (from #541) Where, chip
    │   ├── setup.spec.ts                       # M  wizard, BR-34, BR-54
    │   ├── resources-limits.spec.ts            # M  runner-size cases move to the runner General tab
    │   ├── runs-board.spec.ts                  # M  slot count from the default runner
    │   └── run.spec.ts                         # M  Runner fact, setup-failed end note (deleted runner: no runner action, the PR link still shows)
    └── local/
        ├── runners.spec.ts                     # A  serial: its own Default and Large runners, made through the API, not fixtures
        ├── helpers.ts                          # M  podLimits lifted in; setRunnerSize retargeted
        ├── project-env.spec.ts                 # M  URLs and helpers retargeted
        ├── project-env-runs.spec.ts            # M  URLs and helpers retargeted
        └── resources-runner-size.spec.ts       # M  URLs and helpers retargeted

docs/
├── adr/
│   ├── 0107-run-sandbox-and-secrets.md         # M  env and script per runner, setup test env per runner, Duplicate copy
│   ├── 0109-capacity-and-admission.md          # M  reservation from the run's runner, recorded on the run
│   ├── 0104-access-control-rbac.md             # M  ProjectParam gains runnerId
│   └── 0102-tenancy-and-data-access.md         # M  tenant tables gain runners
└── superpowers/specs/2026-12-17-spawners-design.md  # M  Where section
```

### Third-party libraries

| Library | New or existing | Used for | Approval |
| ------- | --------------- | -------- | -------- |
| zod | existing | runner schemas | existing |
| drizzle-orm | existing | `runners` table and columns | existing |
| NestJS | existing | runners module | existing |
| Temporal | existing | workflows unchanged | existing |
| TanStack Router / Query / Form | existing | Runners route, queries, forms | existing |
| setup-script editor components | existing | Setup script tab, unchanged | existing |

No new library.

### Services and integrations

| Service | New or existing | How it is used |
| ------- | --------------- | -------------- |
| Postgres | existing | new table, columns, rollout trigger |
| SecretStore | existing | get/put/delete; the API now also reads env secret values, only for Duplicate's server-side copy |
| Temporal | existing | workflows unchanged |
| Kubernetes via KubeGateway | existing | Job spec shape unchanged; size and env now come from the run's runner |
| Resource gate (ADR-0109) | existing | gets the run's runner size through the existing reservation |

### Configuration

| Name | Kind | Added or changed | Where it is set | Default | Used by | Purpose |
| ---- | ---- | ---------------- | --------------- | ------- | ------- | ------- |
| `PROJECT_ENV_MAX_ENTRIES` | env var | changed (now caps each runner; name kept) | `.env.example`, `packages/core/src/config.ts` | 500 | `apps/api/src/setup/project-env.service.ts` | Entry cap per runner |

No new env var or flag. The runner cap is the contracts constant `RUNNERS_MAX_PER_PROJECT = 20`.

### Other decisions

- Worker: no workflow code or signal change, so no replay or `patched()` need. `SetupTestWorkflow` input stays `{ orgId, setupTestId }`. Activities carry `orgId` and read under `withOrg`.
- Which runner a run uses (core helper): `runs.runner_id`. Intake always records `runner_id` and `runner_name` (the spawner's runner, else the default at intake) (Agent call). When both are null (run queued by the previous version during rollout, or in flight from before the upgrade), the first activity that needs it records the project's current default on the run once (update … where runner_id is null and runner_name is null), and later reads use it. When `runner_id` is null but `runner_name` is set (runner deleted after the run ended), reads fall back to the current default without recording.
- `loadRun` reads the run's runner size instead of `projects.runner_*` and reserves its effective size; `RunContext` keeps `allocation.runner` for resumes, so a runner edited after the run loaded keeps the run's size (ADR-0109 reservation rule; no new column).
- `recordedSetupScript` picks the newest version from the run's runner history and records it once; the body is loaded by (`runner_id`, version).
- `loadProjectEnv` reads by runner id at every pod creation, resume included.
- Setup-test activity loads the test's runner env (named secrets only); the script comes from the test row as today. Pod size unchanged: platform default. A test whose runner was deleted (`runner_id` null) fails non-retryable with "the runner was deleted".
- Idempotency unchanged: versions and size recorded once; Secret and Job create-if-absent.
- Runner and Kubernetes: no Job spec shape change; `podJob`/`buildRunJob` already take `runnerSize` and `projectEnv`, only their source changes. Runner name and description never reach a spec or label (AGENTS.md rule 6).
- Provider-agnostic: no provider code; `runner` and `runners` are generic names (AGENTS.md rule 3). "Runner" also names `images/runner`; the requirement uses it for the per-project pod configuration.
- Untrusted text: the feature reads no ticket, comment or repo text. Admin-entered runner name, description, variable values and script are data: shown escaped; names and values reach the pod only as env values; the script only as a file (ADR-0107 §Job and pod).
- Secrets: names stay `org-{orgId}-env-{entryId}`; no Secret moves. Duplicate flow (Agent call): (1) in a transaction: checks, read the source's entries and latest script; (2) outside any transaction, bounded concurrency (10, as `PROJECT_ENV_READ_CONCURRENCY`): `get` each source secret and `put` it under the new entry id; a missing value gives 409 naming the entry ("has no stored value; replace it, then duplicate"); any store failure is the fixed-message 500 (`storeOp`) and deletes the Secrets already put; (3) in a transaction: re-check, insert the runner, entries and script v1 "Copied from <name>"; on failure delete the new Secrets when no row points to them (createSecret flow precedent). Values are never returned, logged, audited or in errors. Runner delete: collect secret entry ids, delete rows (cascade), then delete the Secrets through SecretStore after commit, failures logged only. A setup test gets only the secrets its script names, from its runner. `redactBody` unchanged; audit records kind, name and runner id, never a value.
- Events and live updates: none new. Setup test SSE unchanged. Runner screens refresh by query invalidation.
- Failure and observability: a runner above the project maximum fails its runs with `run_exceeds_allocation` at the gate; `RunnerDto.aboveMaximum` lets the form warn. Project-level figures that need one size (`maxConcurrentRuns` in `projects.service.ts`, which the Runs page slot count uses; org resources rows in `org-resources.service.ts`) read the default runner. Runs at once per runner is computed in web from `effectiveSize` and the project maximum (`RunnerSizeFields` runsAtOnce); no API field. Logs carry the runner id on create, duplicate, delete and Secret failures, never values. Scale: at most 20 runners per project; the list in a fixed number of queries.
- Run detail: Runner fact from `RunDto.runner` and `setupScriptVersion`; no size for any run (`runs.reserved_*` is cleared at run end, `run-status.activity.ts`). It replaces the Setup version fact for runs with a runner; runs with `runner` null keep today's Setup version fact. Web only.
- BR-50 targets: a setup-failed run whose runner was deleted has `RunDto.runner.id` null; web shows the end note's text, which offers no runner action (no "Open Runners", no default runner); the ticket link stays ("Open PR #133" / "Open issue #N", which today's `setupEndNote` in `apps/web/src/features/runs/detail.map.ts` already builds from `run.ticket.url`); the frozen name shows unlinked; no API field or default-runner lookup for it. A run from before the upgrade (`RunDto.runner` null) keeps today's action, relabelled "Open Runners", linking straight to `/desk/runners?tab=script` with no runner id, which opens the default runner's Setup script tab (the list order puts the default first), so no extra read on run detail (Agent call). Web tells the two cases apart by `runner === null` vs `runner.id === null`. New code does not link to the old `/desk/setup` path, and does not use bare `projectPaths().setup` either, because with no tab that path opens General. The `/desk/setup` redirect stays only for old bookmarks.
- Sensitive paths: migrations, RLS/`withOrg`, auth/access, secrets, run Job/runner (see the status line); `review:sensitive`.
- ADR: no new ADR; updated in the same PR: ADR-0107 (env and script per runner, setup test env per runner, Duplicate copy), ADR-0109 (reservation from the run's runner, recorded on the run), ADR-0104 (`ProjectParam` gains `runnerId`), ADR-0102 (tenant tables gain `runners`). The Spawners spec changes in the same PR.
- Prerequisite: the plan starts only after #541 is merged and rebases on that main. Spawner-side code and tests go into the files #541 creates (rule form Where, RuleRow chip, Spawners firing and Run now intake, `spawners.spec.ts`), not into new files.

## UI and Storybook

Screens and components this changes:

- New route `/desk/runners` (`o.$org.p.$project.desk.runners.tsx`): guard `requireProjectPermission(..., 'setup:read', project)`; chrome `{ item: 'setup', crumb: 'Runners', fill: true }`. Search (Zod, bad input falls back): `runner` (uuid; absent opens the default runner, Agent call; an unknown or deleted id opens the default runner, no error page, Agent call), `tab` (`general` | `environment` | `script`, absent = general), `varsPage`, `secretsPage`, `page` (version history).
- `/desk/setup` (`o.$org.p.$project.desk.setup.tsx`) becomes the redirect only, a `beforeLoad` redirect (`replace: true`) to `/desk/runners` (default runner): `tab=environment` -> `tab=environment`, anything else -> `tab=script`; keeps `varsPage`, `secretsPage`, `page` (the Spawners spec's `/desk/rules` redirect pattern). It no longer renders `DeskSetup`, which is deleted.
- Nav: "Workspace setup" -> "Runners" (`features/chrome/nav.ts`, `pageTitle.ts` DESK_CRUMB, `mocks/shellMenus.tsx`); chrome key `setup`, `rights.setup` and icon `terminal` kept; `projectPaths().setup` points at `/desk/runners`; new path helper `runner(id, tab?)`.
- Entry points: Configure > Runners; the setup warning banner; the run detail Runner fact and setup-failed end note; Where's "Open <name> on Runners" link; the setup wizard workspace step's link.
- `DeskRunners` (new screen): page header (title "Runners", the meta line, header button New runner), `RunnerList`, runner pane and tabs General, Environment, Setup script. The pane header holds the h2 runner name with its Default and Above maximum chips, then Duplicate and Delete runner. Its General form groups Name and Description (a single-line TextInput), then a "Size" section (h3, `RunnerSizeFields`), then a "Use" section (h3) with the "Used by" text and the "Use as the project default" checkbox; footer Cancel / Save changes. The checkbox follows `components/AgentPane.tsx` exactly as it is today: ds `Checkbox` with `aria-label` "Use as the project default", the AgentPane layout (`styles.check`), and the help line under the label (answers.md Coverage gaps R48, Gate P2). States: loading (route pending Skeleton: 3 list rows + pane block), error (today's `RouteLoadError` from `components/RouteStates.tsx`, as `DeskMembers` uses it: the problem title, detail, request ID and Retry; not a hand-made Banner; the story's "The server did not answer." is only its fixture title; answers.md Gate P2), 403 (route EmptyState), empty (EmptyState "No runners yet" with New runner; should not occur, drawn for AGENTS.md rule 10).
- `RunnerList` (new component, own component rather than SkillList, same master-detail layout as Skills, Agent call): rows of name, Default chip, Above maximum chip, size, "N variables · N secrets · setup vN", "Used by N spawners". States: default, selected, default badge, above maximum, not used, no setup script, long name (ellipsis).
- Pane header states: Duplicate and Delete runner only, on every runner (no Make default, answers.md Coverage gaps R48); read-only (no `setup:update`: no New, Duplicate, Delete).
- General tab states: default runner (checkbox checked, disabled, with help), other runner (checkbox unticked), make default ticked (dirty), saving (Save aria-busy, fields and checkbox disabled), make-default failed after the fields saved (form Banner with the API problem's title, saved name, description and size shown, checkbox still ticked, Save changes enabled, no toast; the story's "Large build could not be made the default runner." is only a fixture of that title, not client copy; answers.md Gate P2), make-default save error (box ticked and the first save refused: Name field error, size field error, or form Banner for a problem with no field; no toast, Default badge unmoved), checkbox read-only (no `setup:update`: disabled, keeps its state), dirty, field errors, form error, above maximum (`RunnerSizeFields` banner), maximum unknown (no `project:update`), size read-only, name/description read-only, all read-only (no footer). Runs at once per runner as `RunnerSizeFields` shows it today.
- Environment tab: `DeskSetupEnvironment` reused, with all of today's states, per runner; changes are the "on this runner" copy and its group headings "Environment variables" and "Secrets" going from h2 to h3 under the pane's h2.
- Setup script tab: today's Workspace setup editor unchanged in behaviour (shell highlighting, line numbers, + marks, last-test banner, change note, Discard, Save version N, Test setup with phases, log and End test, side panel with Plugins and Version history with View and Restore), with all of today's states (not tested, passed, failed, changed, ended, test running, stale/conflict, empty, versions loading/error/empty/paged, load error), per runner. The Setup script body of `DeskSetup` (editor, last-test banner, test panel and log, side panel with Plugins and Version history) moves, unchanged in behaviour, into new `screens/RunnerSetupScript.tsx`, rendered in the runner's Setup script tab, so today's script editor stays in one place. Test setup / Test again, Save version N and the "Unsaved changes" chip with the meta text move from the old page header into the tab's head row (the existing `setupDeskHead` row), because the page header now belongs to Runners; their labels, order and behaviour, and the editor itself, stay exactly as today (answers.md Gate P2). Once the runner has a last test or a test is running, that meta text ends with "Setup tests run at the platform default size." `SETUP_SCRIPT_STARTER` moves with it, since `SetupWorkspace.tsx` imports it. `screens/DeskSetup.tsx` is deleted with its own frame and Script/Environment tabs (replaced by the runner pane's General, Environment and Setup script tabs), and its exports leave `screens/index.ts`. The types the body uses (`SavedSetupScript`, `LastSetupTest`, `SetupTestView`) move with it, and `screens/index.ts` exports them and `SETUP_SCRIPT_STARTER` from `RunnerSetupScript`; `DeskSetupTab` and `DeskSetupProps` go; the imports of `SETUP_SCRIPT_STARTER` from `@/screens/DeskSetup` in `features/setup-script/map.test.ts` and `setup.route.test.tsx` point at the new file, so there is one starter and nothing is renamed beyond the move (Agent call).
- "Used by" mapper (`features/runners/map.ts`): one function from `usage.rules` to "Used by N spawners" / "Used by 1 spawner" / "Not used yet", used by both the `RunnerList` row and General.
- `RunnerDialog` (new): New and Duplicate modes; states new, duplicate, saving, name error, limit reached (warn Banner, no submit button), server error (err Banner with the problem title and request ID), phone.
- `DeleteRunnerDialog` (new, `DeleteAgentDialog` pattern): title "Delete the runner <name>?" in every state; states confirm, deleting, blocked default, blocked by spawners (names loading or not readable: count only; names loaded: up to 5 names and "and N more"), blocked by runs, blocked by server (409 race), error (err Banner with the problem title and request ID), hostile name, phone. A blocked state shows its reason in a warn Banner and only a Close button.
- `RunnerWhere` (new) and `RunnerWhereSection` (its "Where" h3 heading and line around it): the Where section body for `RuleForm`. States: project default picked, runner picked (with the "What a run gets" summary), above maximum (warning), runners loading (cards disabled, aria-busy, "Loading runners…"), runners load error (InlineStatus; pick kept and saved as is), gone (picked runner deleted: a checked card "<name> (unavailable)" with "Deleted since this spawner was saved.", the gone error, save refused), save refused (the Where error from the `/runnerId` pointer), locked (no `setup:read`), locked on Project default. Locked and load error show the kept pick by name (`RuleDto.runnerName`, or "Project default") instead of the cards.
- `RuleForm` (from #541): Where section after Who, hidden with `commandOnly`. `RuleSentence`: runner clause. `RuleRow`: runner chip whenever `runnerId` is not null (also when it is the current default), none on Project default.
- Drawing on main, promotion onto #541 (answers.md Gate P2): #541 is not on main, so the next stories draw Where as its own `RunnerWhere` plus `RunnerWhereSection`, added to main's cloned `RuleForm` after its existing sections (with a `where` passthrough on `RulePane`), and the spawner screens as DeskRulesWhere* on the Routing rules board. When the stories are promoted (after #541 is merged), `RunnerWhereSection` goes into #541's `RuleForm` after Who, the `RuleSentence` runner clause and the `RuleRow` chip are applied to #541's versions, and DeskRulesWhere, DeskRulesWhereProjectDefault, DeskRulesWhereAboveMax, DeskRulesWhereGone and DeskRulesWhereLocked become DeskSpawnerWhere* stories on the Spawners board. No DeskRulesWhere* story and no Routing rules board change lands in the product.
- `LimitsPanel` (`DeskAgentPanels.tsx`): no Runner size section; Save sends only limits; Capacity states kept; `DeskAgentLimitsRunner*` stories removed. The wiring follows (answers.md G10): `DeskAgent` `onSaveLimits(limits)` takes no runner size; the agent route (`o.$org.p.$project.desk.agent.tsx`) no longer reads `project.runnerSize` for Limits or passes a size to save; `features/desk/agent.form.ts` `useSaveLimits` saves limits only.
- `RunnerSizeFields`: the maximum may be unknown (`maximum` null: Runs at once, its help sentence and the above-max banner hidden); above-max copy "on this runner".
- `RunSidePanel`: Runner fact replaces the Setup fact for runs with a runner; its link comes from a new `RunDetailLinks.runner` (that runner's Setup script tab, absent once the runner is deleted), beside today's `setup` link, which the Setup fact of a run from before the upgrade keeps. States: linked (runner exists), unlinked (runner deleted, `runner.id` null), no setup script (`setupScriptVersion` null: name only), setup failed note, no runner (`runner` null, run from before the upgrade: today's Setup fact). No size state. Setup-failed end note: "Open runner <name>" and the ticket link (runner exists); text kept, no runner action, the ticket link only (runner deleted, `runner.id` null); "Open Runners" and the ticket link (run from before the upgrade). The ticket link ("Open PR #133" / "Open issue #N") is the one today's `setupEndNote` builds. `RunDetailLinks.setup`'s doc reads "the Runners page, for a run from before the upgrade".
- `DeskFrame` `SetupWarningBanner`: states failed, changed, untested, each naming the runner; none (no in-use runner warns, or the list is loading or failed: no banner, as today); button "Open runner". `features/setup-script/useSetupWarning.ts` + `setupWarningOf` read the runners list instead of the project script and latest test, pick the first in-use runner (`isDefault` or `usage.rules` > 0) in a warning state (default first, then name), computing the warning per runner from `RunnerDto.setupState` with today's `setupWarningOf` rule; one list read for every Desk page instead of two reads per runner (Agent call).
- Audit row (`AuditRow`, Audit table): runner env/secret/script/setup-test row naming its runner in bold, runner size row naming its runner with the projects tail, deleted-runner row (stored name), old project-target row (unchanged). No new loading, empty or error states: the Audit page's existing ones apply.
- Setup wizard: spawner step has no Where; workspace step unchanged on screen and writes the default runner through the compat routes; copy unchanged, since a new project has one runner (Agent call).

Permissions per screen (UI only; the API decides): Runners nav, page, list, Where list and setup warning need `setup:read`. New runner, Delete, Name, Description, the "Use as the project default" checkbox, variables and script Save/Discard/Restore need `setup:update`; without it buttons are hidden and fields read-only, the checkbox shown disabled with its state (answers.md Coverage gaps R48; buttons hidden, as Run now is hidden without its permission; Agent call). Duplicate needs `setup:update` + `secret:update`, always, not `project:update`; hidden without both. Size needs `project:update`; without it read-only and the maximum is not shown. Secrets need `secret:update` (existing canWrite). Test setup needs `setup:test`; hidden without it. Where is editable with `rule:create`/`rule:update` plus `setup:read`, locked without `setup:read`. General Save sends only the fields the person may change; no footer when none. Delete block spawner names only with `rule:read` (count only without it). Spawner row chip shown to anyone who sees the spawner list (`rule:read`), no `setup:read` needed. Built-in roles: owner and admin hold every permission above; member and viewer have no `setup:read`: no Runners nav and a 403 page.

User flows:

1. Open Runners: Configure > Runners -> the list (default first, then by name, the same order as the API; Agent call) + the default runner open on General.
2. Select a runner: click a row (link to `?runner=<id>`, tab kept) -> its pane.
3. Edit General: Name, Description, Size, "Use as the project default" -> Save changes (footer) -> toast "Runner saved" (or "<name> is now the default runner", flow 8) -> the list row updates. Cancel resets to saved values, the checkbox included. Leaving the tab or runner drops unsaved General edits (Limits tab pattern). Save sends PATCH for name/description and PUT size only for what changed and what the person may change. The writes go one after another and stop at the first failure (PATCH, then PUT size); what saved stays saved (answers.md Spec gap G7; `features/desk/agent.form.ts` `edit`). Failures: 409 name taken -> Name field error, no size write; 409 `runner_over_maximum` (pointer `/size/<field>`) -> size field errors (existing runnerErrors mapping); other -> form Banner; input kept.
4. Environment: today's two lists (variables, secrets) for this runner; add, edit, replace, remove as today.
5. Setup script: today's editor, test, versions and restore, for this runner. A test started on another runner ends this one; this tab then shows today's "ended" result; no new warning before starting (Agent call).
6. New runner: header New runner -> dialog "New runner" (Name) -> Create runner -> the new runner opens on General, focus on its h2. Blank: platform default size, no variables, no secrets, no script. A "New runner" dialog asks for the name, not the mockup's instant row: Minh's decision (answers.md Coverage gaps R6).
7. Duplicate: pane header Duplicate -> dialog "Duplicate <name>", Name prefilled "<name> copy", note on what is copied -> Duplicate runner -> the copy opens on General. All or nothing: on failure nothing is created, the dialog shows the error and keeps the name.
8. Make default (General tab, not the pane header; answers.md Coverage gaps R48, `AgentPane.tsx` pattern): on a runner that is not the default, tick "Use as the project default" -> the form is dirty -> Save changes -> PATCH name/description and PUT size for what changed (as flow 3), then POST make default, no confirm -> toast "<name> is now the default runner" (saved name) -> the Default badge moves in the list, the checkbox shows checked and disabled with its help; Where's "Now: <name>" and the list "Used by" counts update. When only the checkbox changed, Save sends only the make-default call. Allowed for a runner above the maximum; its General warning stays. On the default runner the checkbox is checked and disabled. Failures (BR-58, answers.md Spec gap G7): (a) the first save fails: a duplicate-name 409 on the PATCH shows the error under Name and sends no size write and no make-default call; a 409 `runner_over_maximum` on the PUT size shows under its size field and sends no make-default call; a problem with no field shows the form Banner; in each case no toast, the box stays ticked, input kept, the Default badge does not move, and the runner is not default after a refetch. (b) Make default fails after the fields saved -> form Banner with the problem title; the form shows the saved name, description and size (not the old values), the box stays ticked and Save changes stays enabled; no toast; the list row shows the new name and the Default badge stays on the old default; no write is undone. Pressing Save changes again sends only make default (Agent call: a retry never resends saved fields; mirrors AgentPane's partial save). The save returns one outcome, as `agent.form.ts` `edit` does (`EditResult` { ok, defaultChanged, error }): which writes saved, whether the default moved, the form error and the field errors; the General form reads its toast, Banner and field errors from it (Agent call). Undone by ticking the box on the old default (Agent call).
9. Delete: pane header Delete runner -> dialog. Blocked at once, with no request, when the list DTO shows it would be refused (Agent call): the default runner (`isDefault`), a runner spawners pick (`usage.rules` > 0), a runner with unfinished runs (`usage.blockingRuns` > 0). Otherwise Confirm -> Delete runner -> the default runner opens. Spawner names in the block: with `rule:read`, one rules list read (first page, pageSize 100) filtered by `runnerId` on the client gives up to 5 names, "and N more" from the count; while it loads, when it fails, or without `rule:read`, the block shows the count only. A 409 at delete time (a spawner picked it or a run started since the list loaded) shows as the blocked-by-server state with the server's title and detail, which names the spawners.
10. At the cap (20): New runner and Duplicate stay visible; the dialog shows the limit message and no submit button; a 409 cap response maps to the same message.
11. Spawner Where: open a spawner -> Where (after Who) -> Project default or a runner (radio cards) -> summary of the picked runner + link -> Save. Above maximum: warning, save allowed. Runner deleted since the form opened: Where error, save refused. Without `setup:read`: locked, keeps its runner.
12. Run detail: Runner fact name link (`RunDetailLinks.runner`) -> that runner's Setup script tab; failed in setup -> end note action "Open runner <name>" -> the same tab, beside the ticket link today's `setupEndNote` builds ("Open PR #133" / "Open issue #N"). Runner deleted since (`runner.id` null): the fact shows the frozen name unlinked, and the end note keeps its text and offers no runner action (no "Open Runners", no default runner); the ticket link stays. Run from before the upgrade (`runner` null) that failed in setup: today's Setup version fact, and the end note action "Open Runners" -> `/desk/runners?tab=script` (no runner id, `RunDetailLinks.setup`) -> the default runner's Setup script tab; the ticket link stays. The actions are what `setupEndNote` builds (the runner action and the ticket link); the fixtures' "Test version 5" and "Copy /code-review" buttons are today's fixture content in `mocks/runDetail.tsx`, which the mapper never builds, so no setup-test action is added to the mapper (Agent call).
13. Setup warning: any Desk page but Runners shows the banner for the first in-use runner in a warning state -> "Open runner" -> that runner's Setup script tab.

Data on screen: reads under keys `['org', org, 'projects', projectId, 'runners', …]` (item keys under the runner id): runners list, env lists per runner and kind, script/versions/version/latest test per runner; the plugins query stays project-wide; project resources (`project:update`) for the maximum on General. The list DTO (`RunnerDto`, counts only, with `setupState` and `usage`) feeds the list, Where, General, the banner and the delete block with no extra reads; the one extra read is the delete dialog's spawner names, from the rules list query (shared key with the Spawners page, first page, pageSize 100), only with `rule:read`. Writes: create/duplicate (invalidate the list, navigate to the new id); update and size (invalidate the list and the rules list); make default as the last step of General's Save, after the PATCH/PUT succeeded (invalidate the list and the rules list once, after the whole save, also when a step failed after another saved, so the list row shows the saved name and the Default badge where the server has it; Agent call); the writes run one after another and stop at the first failure, with no rollback, since each request commits on its own (answers.md Spec gap G7); after a partial save the form's base becomes the saved values, so only make default is left dirty, and the Default badge moves only when the list refetches; delete (invalidate the list, open the default); env writes (invalidate that runner's env and the list); script save and test end (invalidate versions/latest and the list). No optimistic updates outside the rule toggle (frontend.md §3). Setup test stream: today's SSE per test. Spawner form: Where reads the runners list only with `setup:read`; `RuleDto` `runnerId` + `runnerName`. Run detail: `RunDto.runner` plus the existing `setupScriptVersion`. Limits save (`useSaveLimits`, `features/desk/agent.form.ts`) writes limits only, no runner size (answers.md G10). Secrets are never cached; Duplicate's response carries no values.

Forms: TanStack Form with the contracts request schemas (`CreateRunnerRequest`, `UpdateRunnerRequest`, `PutRunnerSizeRequest`; rule create/update gain `runnerId`), problem pointers mapped with `fieldErrorsFromProblem` (`/name`, `/description`, `/size/<field>`, `/runnerId` -> Where error), input kept on failure, pending submit, errors after the first submit then revalidated on change (`revalidateLogic`). Size fields keep `RunnerSizeFields`' not-a-number guard. Env and script forms unchanged. On General with "Use as the project default" ticked, a field error from the PATCH or the size write keeps the box ticked and every typed value; nothing is made default until a save with no error (answers.md Spec gap G7). The size refusal is mapped by its pointer `/size/<field>`, so the screen does not depend on the status code (Agent call).

Visual system: tokens only, no new color, font or spacing scale (frontend.md §5). Closest screen: Desk Skills (master-detail) with the Workspace setup editor and side column inside the Setup script tab. Badges are LabelChips: Default as existing badges; "Above maximum" with tone `idle` on the list row, the pane header and its Where card (the text says it, so it is not colour only), and the warning colour comes from the warn Banner on General and the warn InlineStatus under Where (answers.md Gate P2). A `warn` tone for LabelChip is a ds change and goes to a follow-up issue, not this PR. Where cards are RadioCard (`ds/Choice.tsx`).

Layout: a Desk page fits the window; header, tab strip and General footer fixed; list and tab body scroll. List column beside the pane as Skills; at phone width (≤639px) the list sits above the pane with a capped height. Setup script tab: editor column with the Plugins/Version history column beside it; below 1280px that column moves under the editor (Agent call). Where cards full width in the spawner pane.

Accessibility (frontend.md §10): runner list rows are links (`aria-current="page"` on the open one) in a region "Runners list". Tabs from ds (roving), labelled "Runner sections". Dialogs trap focus and return it to the opener; after create/duplicate focus goes to the new runner's h2 (tabIndex -1); after delete to the default runner's h2. Where is a radio group of native radios (RadioCard) labelled by the "Where" heading; above maximum is text, not color only. Badges are text. The General checkbox is the ds `Checkbox` with `aria-label` "Use as the project default" and the help line under the label, exactly as AgentPane has it today, in tab order after Size and before the footer (answers.md Gate P2). Adding `aria-describedby` to the ds Checkbox (for AgentPane and Runners together) goes to a follow-up issue. Field errors via `Field error`. Headings: h1 page, h2 runner name, h3 sections inside tabs. The warning banner names the runner in text; its button "Open runner" sits in the same banner.

Copy (ui-ux wording, following the existing screens, the mockup and the business rules; Agent call unless a line is marked as decided):

- Page: title "Runners"; meta "A runner is the pod a run starts in: its size, variables, secrets and setup script. Each spawner picks one under Where."; header button "New runner"; empty state "No runners yet" / "A runner holds the size, variables, secrets and setup script a run starts with." with New runner; load error: `RouteLoadError` with the API problem's title, detail and request ID, and Retry (no client copy; answers.md Gate P2).
- List: region "Runners list"; "Default"; "Above maximum"; size "4 cores · 8 GB", "1 core · 2 GB" for one core (`RunnerSizeFields` units); "2 variables · 1 secret · setup v2" / "… · no setup script"; "Used by 3 spawners" / "Used by 1 spawner" / "Not used yet".
- Pane: h2 runner name with the chips "Default" and "Above maximum"; "Duplicate", "Delete runner"; tabs "General", "Environment", "Setup script"; tab strip label "Runner sections".
- General: Name help "Shown under Where on each spawner and on every run it starts."; "Description optional", help "Up to 200 characters."; section "Size" with `RunnerSizeFields`' copy (help "CPU and memory reserved for each run.", followed by "Runs at once is worked out from your project's maximum." only when the maximum is shown); section "Use" with the "Used by" text and the checkbox; above max "Runner size is above the project maximum. New runs on this runner will fail until you lower it."; "Used by" shows the list row's text from the same mapper: "Used by 3 spawners" / "Used by 1 spawner" / "Not used yet", from `usage.rules` (counts only; on the default runner it includes spawners on Project default); checkbox "Use as the project default", on the default runner with help "Make another runner the default to change this." (decided, R48); footer Cancel / Save changes; toast "Runner saved", or "<name> is now the default runner" when the save made it default (decided, R48); make-default failure: form Banner titled with the API problem's title, no client copy (decided, R48, Gate P2). Errors: "Give the runner a name.", "Use 64 characters or fewer.", "Use 200 characters or fewer.", "Another runner in this project is called <name>." (decided, Gate P2); <name> is the stored name of the runner that has it, matched without case against the runners list the page holds; if no listed runner matches, the typed name (decided, Gate C)
- RunnerDialog: "New runner" / "Duplicate <name>"; field Name, help "Shown under Where on each spawner and on every run it starts."; Cancel, "Create runner" / "Duplicate runner"; duplicate note "Copies its size, variables, secrets and setup script (as version 1). Secret values are copied on the server and never shown."; limit "This project has 20 runners, the most it can have. Delete one to add another."; server error: the problem title and "Request ID: <id>"
- Name taken (RunnerDialog and General, decided at gate C): "Another runner in this project is called <name>." <name> is the stored name of the runner that has it, matched without case against the runners list the page holds; if no listed runner matches, the typed name.
- DeleteRunnerDialog: "Delete the runner <name>?" / "Its variables, secrets and setup script go with it. Runs it started keep its name." / Keep it / Delete runner / Deleting…; blocked default "<name> is the default runner" / "Make another runner the default first, then delete this one." (decided, BR-16); spawners "A spawner uses this runner" / "<n> spawners use this runner", with names "Move <name>, <name> and 2 more to another runner under Where, then delete this one." and count only "Move it to another runner under Where, then delete this one." for one spawner and "Move them to another runner under Where, then delete this one." for more (decided, Gate P2); runs "<name> has runs still going" / "Wait for them to finish, or stop them, then delete this runner."; server 409: its title and detail as the API words them; every blocked state has the one button "Close"; error: the problem title and "Request ID: <id>".
- Environment intro: "in this project" -> "on this runner" ("Every run and setup test on this runner gets these as environment variables. …"); the rest unchanged.
- Setup script: meta "Runs use the saved version" -> "Runs on this runner use the saved version"; empty "No setup script: runs on this runner start the agent right after cloning."; Not tested banner "Test runs the editor's script in a throwaway workspace with this runner's variables and secrets. Setup tests run at the platform default size." (decided: replaces "with the same steps as a real run"); This test facts: new "Runner" "<name>", new "Size" "Platform default"; Credentials "Repo token and this runner's variables and secrets. Claude is not started."; Plugins aside/help "Same for every runner".
- Where: heading "Where", line "The runner each run starts on"; option "Project default", description "Follows whichever runner is the default. Now: <name>."; each runner card: name (with the "Above maximum" chip when it is above the maximum), its description, aside size; loading "Loading runners…"; summary heading "What a run gets", chips size / N variables / N secrets / setup vN ("no setup script" when it has none), help "A run keeps the runner it started with, also when it resumes. A change here applies from the next run.", link "Open <name> on Runners"; warning "<name> is above the project maximum. Runs from this spawner will fail until it is made smaller."; locked "You can’t see the runner list. This spawner keeps its runner." (follows `RuleForm.tsx` agentLocked help); gone: the checked card "<name> (unavailable)" with "Deleted since this spawner was saved." (follows the "(unavailable)" option of `RuleForm.tsx` for a gone agent) and the error "This runner no longer exists. Pick another runner or the project default before you save." (follows `RuleForm.tsx` agent gone help; decided, Gate P2), the same line when a save is refused with the `/runnerId` pointer; locked and load error show the kept pick ("<name>", or "Project default"); load error "Could not load the runners. This spawner keeps its runner."
- Sentence: "… with agent Builder on runner Large build." / "… on the project default runner." (follows the Spawners sentence "with the project default agent").
- Row chip: the runner name (`RuleDto.runnerName`), sr-only "Runner" before it, on every spawner that names a runner. The row's sentence leaves the runner clause out so the chip is not repeated (Agent call).
- Run detail: fact term "Runner", value "<name>, setup v<n>" (decided): `runner.name` linked to the runner's Setup script tab while `runner.id` is set, plain text once it is null; ", setup v<n>" from `setupScriptVersion`, left out when that is null (today's Setup fact is hidden then too; Agent call); the failed note after it as today ("failed, exit N"). Runs from before the upgrade keep "Setup Version N". End note action "Open workspace setup" -> "Open runner <name>"; once the runner was deleted (`runner.id` null) the note keeps its text and offers no runner action (no "Open Runners", no default runner); "Open Runners" for runs from before the upgrade (decided). The ticket link stays in every shape ("Open PR #133" / "Open issue #N", as today; decided, answers.md G9).
- Setup warning banner: failed "The last setup test of runner <name> failed" / "Runs on it still start, but setup may fail in them. Open the runner to see the log."; changed "The setup script of runner <name> changed since the last passing test" / "Runs on it use the saved script as it is. Test it again to be sure it still works."; untested "The setup script of runner <name> has not passed a test yet" / "Runs on it use the saved script as it is. Test it on its Setup script tab to be sure it works."; button "Open workspace setup" -> "Open runner".
- Audit (decided): runner sub-resource rows put the runner after "on runner": "<past> an environment variable on runner **<name>**", "<past> a secret on runner **<name>**", "updated the setup script on runner **<name>**", "started a setup test on runner **<name>**"; size "changed the size of runner **<name>**" plus today's projects tail, numbers only as today. Compat-route rows read the same, naming the default runner they wrote. A deleted runner reads with the stored `runnerName`, same sentence. Old rows with a project target read as today. Runner rows themselves (create, update, delete, make default) use the nouns "runner" and "default runner" in today's `requestPhrase` shape, noun straight before the label, no article and no "the", as agent rows read: "created runner **Large build**", "updated runner **Large build**", "removed runner **Large build**", "set default runner **Large build**"; Duplicate goes through create: "created runner **<copy name>**". A runner row whose label is missing (viewer cannot see its project) keeps today's label-less form ("<past> an environment variable") (Agent call).

Next stories: `apps/web/design/next-stories/runners/` (drawn on main 2f27fb6; approved by the human at gate P2 with no change, answers.md Gate P2). New and changed stories, by their product titles (in Storybook they show under `Next/runners/`; the folder also holds the unchanged stories cloned with them):

- `Components/RunnerList` (new): Default, Selected, AboveMaximum, NotUsed, NoSetupScript, LongName.
- `Components/RunnerDialog` (new): New, Duplicate, Saving, NameTaken, LimitReached, ServerError, Phone.
- `Components/DeleteRunnerDialog` (new): Confirm, Deleting, BlockedDefault, BlockedBySpawners (names), BlockedBySpawnersCount (count only), BlockedByRuns, BlockedByServer, ServerError, HostileName, Phone.
- `Components/RunnerWhere` (new): ProjectDefault, Picked, AboveMaximum, Loading, LoadError, Gone, SaveRefused, Locked, LockedProjectDefault.
- `Components/RuleForm` (changed): WhereProjectDefault, WhereRunnerPicked, WhereAboveMaximum, WhereGone, WhereLocked.
- `Components/RuleSentence` (changed): SlotsRunner, SlotsProjectDefaultRunner, PlainRunner.
- `Components/RuleRow` (changed): RunnerChip, RunnerChipDefaultRunner (names the current default runner), RunnerProjectDefault.
- `Components/RunnerSizeFields`: MaximumUnknown (new), AboveMaximum (copy changed).
- `Components/AuditRow` (changed; a shared component, so stories for the new sentence shapes, Agent call): RunnerEnvChanged, RunnerSecretChanged, RunnerScriptUpdated, RunnerSetupTestStarted (a compat-route row naming the default runner), RunnerSizeChanged (with projects tail), RunnerDeleted (stored name), RunnerCreated ("created runner **Large build**") and RunnerMadeDefault ("set default runner **Large build**"), from new entries in `mocks/dto/audit.ts`; existing rows (including the project-target `project.runner_size.updated`) unchanged. RunnerCreated and RunnerMadeDefault give the runners group noun and the KEY_NOUN row a story each (Agent call).
- `Screens/Desk`, Runners page (new): DeskRunners (default runner open on General, box checked and disabled with its help), DeskRunnersLoading, DeskRunnersError, DeskRunnersEmpty, DeskRunnerNotDefault, DeskRunnerGeneralDirty, DeskRunnerGeneralSaving, DeskRunnerGeneralErrors, DeskRunnerGeneralReadOnly, DeskRunnerAboveMax, DeskRunnerMaxUnknown, DeskRunnerGeneralMakeDefault (checkbox ticked, dirty), DeskRunnerGeneralMakeDefaultError (form Banner with the problem title, saved values shown, box ticked, Save changes enabled), DeskRunnerGeneralMakeDefaultSaveError (box ticked, Name field error from a duplicate name; answers.md Spec gap G7), DeskRunnerNew, DeskRunnerDuplicate, DeskRunnerDeleteConfirm, DeskRunnerDeleteBlocked, DeskRunnersPhone, DeskRunnersSideMenu (was DeskSetupSideMenu). DeskRunners shows the default runner's "Use as the project default" checked and disabled with its help, DeskRunnerNotDefault shows it unticked, DeskRunnerGeneralReadOnly shows it disabled, and no story has a header Make default (R48).
- `Screens/Desk`, Setup script tab (renamed from today's DeskSetup* script stories, today's states inside the runner pane, with the platform-default-size copy): DeskRunnerScript, DeskRunnerScriptTest, DeskRunnerScriptStale, DeskRunnerScriptConflict, DeskRunnerScriptEmpty, DeskRunnerScriptVersionsError, DeskRunnerScriptLoading, DeskRunnerScriptLoadError, DeskRunnerScriptPaged, DeskRunnerScriptVersionsLoading, DeskRunnerScriptVersionsEmpty, DeskRunnerScriptPhone.
- `Screens/Desk`, Environment tab (renamed from DeskSetupEnvironment*, "on this runner" intro): DeskRunnerEnvironment, DeskRunnerEnvironmentEmpty, DeskRunnerEnvironmentLoading, DeskRunnerEnvironmentError, DeskRunnerEnvironmentAdding, DeskRunnerEnvironmentAddSecret, DeskRunnerEnvironmentEditing, DeskRunnerEnvironmentSaving, DeskRunnerEnvironmentSecretReplace, DeskRunnerEnvironmentRemove, DeskRunnerEnvironmentFieldErrors, DeskRunnerEnvironmentNameTaken, DeskRunnerEnvironmentLimit, DeskRunnerEnvironmentSaveError, DeskRunnerEnvironmentGone, DeskRunnerEnvironmentPaged, DeskRunnerEnvironmentAdded, DeskRunnerEnvironmentReadOnly, DeskRunnerEnvironmentSecretsReadOnly, DeskRunnerEnvironmentTesting.
- `Screens/Desk`, spawner Where (new, drawn on the Routing rules board and promoted as DeskSpawnerWhere* on the Spawners board, see "Drawing on main, promotion onto #541" above): DeskRulesWhere (runner picked), DeskRulesWhereProjectDefault, DeskRulesWhereAboveMax, DeskRulesWhereGone (save refused), DeskRulesWhereLocked.
- `Screens/Desk`, per-runner setup warning (the banner names the runner, button "Open runner"): DeskSkillsSetupWarning (changed, changed script), DeskSkillsSetupWarningFailed (new), DeskSkillsSetupWarningUntested (new), DeskRulesSideMenuSetupWarning (changed).
- `Screens/Desk`, Limits: DeskAgentLimitsCapacity (new) and today's DeskAgentLimits* states without Runner size; the DeskAgentLimitsRunner* stories are removed.
- `Screens/Run detail`: RunSetupFailed (changed: Runner fact, action "Open runner Large build" and the PR link), RunRunnerFact (new, linked), RunRunnerNoSetupScript (new, name only), RunSetupFailedRunnerDeleted (new, as drawn: end note text kept, no runner action, "Open PR #133" kept; Runner fact unlinked), RunSetupFailedPreUpgrade (new: `runner` null, today's Setup fact, action "Open Runners" to `/desk/runners?tab=script`, PR link kept).
- No toast story: the toasts "Runner saved" and "<name> is now the default runner" are covered by the BR-57 component and e2e cases (answers.md Gate P2).
- `Next/runners/Screens/Spawners Where` and `Next/runners/Components/SpawnerFormWhere` (design only, added at Minh's request on 2026-12-18, in `on-spawners/` beside `src/`): Where after Who in #541's Spawner add and edit form, on #541's drawing in `next-stories/spawners/`, so the promoted look can be reviewed now. Boards: DeskSpawnerWhereNewCommand (Project default), DeskSpawnerWhereNewSchedule (runner picked), DeskSpawnerWhereEdit, DeskSpawnerWhereAboveMax, DeskSpawnerWhereGone (save refused), DeskSpawnerWhereLocked, DeskSpawnerWhereLoading, DeskSpawnerWhereLoadError; component states CommandProjectDefault, ScheduleRunnerPicked, AboveMaximum, RunnerGone, Locked, Loading, LoadError. The form's sentence card and the list rows there are still #541's; the runner clause and chip join them on promotion. These files are not in the manifest and are not promoted: promotion still lands Where as "Drawing on main, promotion onto #541" says, and deletes them with the folder.
- `Next/runners/Overview` and `Next/runners/Prototype` (design only, added at Minh's request on 2026-12-18, reworked the same day): the entry point to the drawing is one clickable prototype, `prototype/RunnersPrototype.tsx` at the folder root, that wires the Runners page (list, General, Environment, Setup script, New, Duplicate, Delete with its refusals) and the Spawners board with Where into one project shell, with in-memory state, so a person can click through the flow. `Overview.mdx` embeds it with a short list of things to try, then again started on the Spawners board (story SpawnersPrototype, "Spawners with Where, clickable"). Storybook now also loads `design/next-stories/**/*.mdx` and sorts a slug's Overview first (`.storybook/main.ts`, `.storybook/preview.ts`). Not promoted; deleted with the folder.

**Blocker: stories first.** The plan's first task promotes the next stories into `apps/web/src`; before it is done, no task that implements this UI in `apps/web/src/{app,features}` or wires it to data starts. Promote adds each new screen story to `screens/storyIds.ts` `screenStories` (the frozen board keys already point at the renamed exports: DeskSetup* -> DeskRunnerScript*, DeskSetupEnvironment* -> DeskRunnerEnvironment*, DeskSetupSideMenu -> DeskRunnersSideMenu, and the DeskAgentLimitsRunner* boards -> DeskAgentLimitsCapacity, DeskRunnerAboveMax, DeskRunnerGeneralErrors, DeskRunnerGeneralReadOnly, DeskRunnerGeneralSaving), lands the spawner parts on #541's files as "Drawing on main, promotion onto #541" says, and switches the stories from the local fixture types in `mocks/dto/runners.ts` to the `@agentdesk/contracts` types the API section adds (`RunnerDto`, `RuleDto.runnerId`/`runnerName`, `RunDto.runner`, `SetupTestDto.runnerId`, audit target `runners`), so those contract schemas land no later than that task (answers.md Gate P2). No UI implementation work begins until that is done.

Drawn and promoted pieces:

- Fixtures: `mocks/dto/runners.ts` `RunnerDto` per the Architecture section (usage counts only; `setupState` covering none, passed, failed, changed and untested), drawn as invoicer-api's runners in API order: Default (the default, 2 CPU / 4 GB, used by 5 spawners, one blocking run, script passed), GPU experiments (above the project maximum, 12 / 48 against the fixture maximum 8 / 32, untested script), Large build (4 / 8, not above the maximum, used by 1 spawner r1, script passed), Nightly dependency check (not used, failed last test: the "an unused runner is ignored" banner case), Triage (no setup script), plus the long-name runner (`longNameRunnerFixture`, passed but changed since); one fixture file feeds stories, Vitest and mock e2e (answers.md G8); the stories use it as drawn (DeskRunnerAboveMax and DeskRulesWhereAboveMax on GPU experiments; make-default, dirty, errors and Duplicate on Large build; delete confirm and empty script on Triage); `RuleDto` fixtures gain `runnerId`/`runnerName` (r1 on Large build, r2 naming Default, the rest on Project default); `RunDto` fixtures gain `runner` (linked Large build, `id` null "Old build box", and null); `mocks/runners.ts` holds the view fixtures (list rows, Where options, setup warnings, audit rows); `mocks/runDetail.tsx` carries the Runner fact on the run-detail fixtures and the setup-failed note in its three shapes, `mocks/types.ts` gains `RunDetailData.runner`, and `mocks/index.ts` exports the runner fixtures (answers.md G10). The local e2e's own Default and Large runners are made through the API, not fixtures.
- Not drawn, because they are not presentational: `features/runners/map.ts`, `useSetupWarning`/`setupWarningOf`, `describeAction` and the audit map, the routes and the `/desk/setup` redirect, `features/chrome/nav.ts`, `projectPaths`, the MSW handlers; the stories draw the audit sentences as view rows in `mocks/runners.ts`, and nav and crumb by editing the cloned `mocks/shellMenus.tsx` and `pageTitle.ts`.
- Product files: the Architecture "Folder structure" tree names every product file the drawing changes, with a CSS Module beside `DeskRunners.tsx` and each new component (frontend.md); the drawing's relative import paths are not product changes and are left out (Agent call; answers.md G10 says so), and so are `components/AuditRow.module.css` and `components/RunnerSizeFields.module.css`, which are the same as today.
- Tests that move: `screens/deskSetup.test.tsx` becomes `screens/runnerSetupScript.test.tsx` (same cases, rendering the new component); the `DeskSetup*` stories in `screens/desk.stories.tsx` become `DeskRunnerScript*` with their storyIds updated.
- The drawing was cloned from `apps/web/src` at main 2f27fb6 (`screens/DeskSetup.tsx`, `screens/DeskSetupEnvironment.tsx`, `screens/DeskSkills.tsx` (layout), `screens/DeskAgentPanels.tsx`, `screens/DeskFrame.tsx`, `screens/DeskRules.tsx`, `screens/RunSidePanel.tsx`, `screens/RunDetail.tsx`, `components/RuleForm.tsx`, `components/RuleRow.tsx`, `components/RuleSentence.tsx`, `components/RunnerSizeFields.tsx`, `components/AuditRow.tsx`, with their story files). Spawner-side stories, component tests and mock e2e go into the files #541 creates.

## Testing

Confirmed by the human at planning time.

| Rule | Behaviour | Layer | Where the test lives | E2E env |
| ---- | --------- | ----- | -------------------- | ------- |
| BR-1 | Configure > Runners opens `/desk/runners` titled Runners | route test, e2e | `apps/web/src/app/routes/*.route.test.tsx` pattern; `apps/web/e2e/mock/runners.spec.ts` | mock |
| BR-2 | `/desk/setup` replace-redirects to the default runner, tab mapped, paging params kept | route test (`bareRedirect.route.test.tsx` pattern), e2e | routes test; `e2e/mock/runners.spec.ts` | mock |
| BR-3 | Upgraded project shows one Default runner with its old size, entries, versions; spawners on Project default; runs start as before | integration, e2e | `packages/db/test/migrate.int.test.ts`; api int list after migration; the worker int case "a run on a migrated project gets the same size, setup version and env as before" (runs start as before; not e2e); `e2e/mock/runners.spec.ts` (mock scenario `runners-migrated`, `migratedRunnerFixtures`) | mock |
| BR-4 | Row shows name, badge, size, counts, setup version, "Used by N spawners", no names | unit, component/story, integration, contract | `apps/web/src/features/runners/map.test.ts` ("Used by N spawners" / "Used by 1 spawner" / "Not used yet" from `usage.rules`, on the fixtures Default (5), Large build (1) and Nightly dependency check (0)); `RunnerList` test and story; `apps/api/test/runners.int.test.ts` (counts, `aboveMaximum`, setup state, `usage.rules` counts Project-default followers on the default runner only, `usage.blockingRuns`, no names); `packages/contracts/src/schemas/runners.test.ts`; `e2e/mock/runners.spec.ts` | mock |
| BR-5 | Pane has General, Environment, Setup script tabs | component, e2e | `screens/deskRunners.test.tsx` Runners screen cases; `e2e/mock/runners.spec.ts` (New runner opens the "New runner" dialog; Create runner opens the new runner on General, R6) | mock |
| BR-6 | New runner dialog asks for the name; blank create opens on General and persists with platform default size, no entries, no script | integration, component, e2e | `runners.int.test.ts`; `RunnerDialog` test and story (title "New runner", name field, Create runner; no instant row tested anywhere, R6); `screens/deskRunners.test.tsx` Runners screen cases (after Create runner the new runner is open on General, its h2 focused); `e2e/mock/runners.spec.ts` | mock |
| BR-7 | Empty or over-64 name: Name error, nothing saved | contract, component, e2e | `runners.test.ts` (0/1/64/65, trimmed); `RunnerDialog` test and `screens/deskRunners.test.tsx` General form cases; `e2e/mock/runners.spec.ts` | mock |
| BR-8 | Duplicate name any case: Name error | integration, component, e2e | `runners.int.test.ts` (409 any case); `RunnerDialog` test and `screens/deskRunners.test.tsx` General form cases (typed "LARGE BUILD" shows "Another runner in this project is called Large build."; a 409 with no match in the runners list shows the typed name); `e2e/mock/runners.spec.ts` | mock |
| BR-9 | Description over 200: error | contract, component, e2e | `runners.test.ts` (200/201); `screens/deskRunners.test.tsx` General form cases; `e2e/mock/runners.spec.ts` | mock |
| BR-10 | 21st create or duplicate refused | integration, e2e | `runners.int.test.ts` (21st create, 21st duplicate, two creates racing for slot 20 end with 20); `e2e/mock/runners.spec.ts` | mock |
| BR-11 | Size below 1 refused with "Enter a size above 0", above maximum with the `runner_over_maximum` field error | unit, integration, route test, e2e | `packages/core/test/resources/validation.test.ts` (`validateRunnerSize`, existing); `apps/web/src/features/runners/mutations.test.ts` (the moved form check: a size below 1 millicore or 1 MiB gives "Enter a size above 0" and sends nothing); `runners.int.test.ts` `PUT /api/runners/:runnerId/size` 409 `runner_over_maximum` pointer `/size/<field>` (today's code, `projects.int.test.ts` "a runner size above the project maximum is 409 runner_over_maximum"); `apps/web/src/features/runners/runners.route.test.tsx` (TC-8.1 on Large build: CPU 9 gets the 409 `runner_over_maximum` error on its field, the entry kept and aria-invalid, no toast, the stored size still 4 / 8; TC-8.4: a size of 0 refused inline, nothing sent); `e2e/mock/runners.spec.ts` on GPU experiments (General shows 12 CPU / 48 GB; type a CPU above the fixture maximum of 8, Save changes: the field error "Runner size is larger than this project's maximum" shows, no toast, and after an in-app refetch the row still reads 12 CPU / 48 GB; on Large build a CPU or a memory of 0, Save changes: the field shows "Enter a size above 0", no toast, no size request, and the row still reads "4 cores · 8 GB"; the 1 millicore / 1 MiB boundary stays at unit) | mock |
| BR-12 | Above-maximum badge and General warning | unit, component/story, integration, route test, e2e | `features/runners/map.test.ts` ("Above maximum" on GPU experiments, none on Large build); `RunnerList` story; `runners.int.test.ts` (`aboveMaximum`); `apps/web/src/features/runners/runners.route.test.tsx` (TC-8.1: a size above the maximum refused on its field on General); `e2e/mock/runners.spec.ts` (GPU experiments: row "Above maximum" and the General warning; Large build has neither) | mock |
| BR-13 | Duplicate copies size, variables, secret names, script v1 "Copied from <name>"; values never shown | integration, component, e2e | `runners.int.test.ts` with `MemorySecretStore` (new entry and Secret per copied secret with the same value; no value in response, audit or logs; size copied; source entry with no stored value gives 409 naming it; T10 permission cases); `RunnerDialog` test; `screens/deskRunners.test.tsx` Runners screen cases (Duplicate offered only with `setup:update` + `secret:update`, also without `project:update`); `e2e/mock/runners.spec.ts` (Duplicate hidden for a fixture role without `secret:update`); `e2e/local/runners.spec.ts` (copied secret reaches a run) | mock, local |
| BR-14 | Exactly one default after making a runner default through General, also after reload | integration, unit, component/story, e2e | db int (partial unique rejects a second default); `runners.int.test.ts` (two parallel make-defaults end with exactly one, and `projects.runner_*` equals that runner's size; `usage.rules` moves; make default on a runner above the maximum is 200 and copies its size into `projects.runner_*`); `RunnerWhere` test ("Now: <name>"); `screens/deskRunners.test.tsx` General form cases (`DeskRunners` General pane, modelled on `AgentPane.test.tsx` "the project default is checked and disabled with its help" and "the default checkbox starts unchecked and is sent when ticked"; Save changes opens no confirm dialog); `apps/web/src/features/runners/mutations.test.ts` (recorded request order, as `features/desk/agent.form.test.ts` "calls set-default after the test when it is ticked": name/description and size writes as today, then POST `/api/runners/:runnerId/default` last; no default call when the box is not ticked; with `setup:update` and no `project:update` no size write and still the default call; list, rules and project queries invalidated after make default, the project query because it carries the slot count N); `e2e/mock/runners.spec.ts` (open Large build on General, tick "Use as the project default", Save changes, no confirm; toast "Large build is now the default runner"; the Default badge moves; one Default after an in-app refetch; the new default's box is checked and disabled with its help; the pane header shows only Duplicate and Delete runner); `e2e/local/runners.spec.ts` (made default through General) | mock, local |
| BR-15 | Delete dialog: Keep it changes nothing; Delete runner removes it | component/story, integration, e2e | `DeleteRunnerDialog` test and story; `runners.int.test.ts`; `e2e/mock/runners.spec.ts` | mock |
| BR-16 | Default runner delete refused with its copy | integration, component/story, e2e | `runners.int.test.ts` (409); `DeleteRunnerDialog` test and story ("<name> is the default runner" then "Make another runner the default first, then delete this one."); `e2e/mock/runners.spec.ts` (same text) | mock |
| BR-17 | Delete refused for a runner a spawner picks (On or Off), naming the spawners | integration, component, e2e | `runners.int.test.ts` (409 detail with names capped at 5; Off spawner still blocks; delete racing a spawner save maps 23503 to 409); `DeleteRunnerDialog` test (text from the 409 detail); `e2e/mock/runners.spec.ts` (names from the MSW 409 detail) | mock |
| BR-18 | Delete refused while a run is not final, paused or has a kept session | integration, component, e2e | `runners.int.test.ts`; `DeleteRunnerDialog` test; `e2e/mock/runners.spec.ts` | mock |
| BR-19 | After delete, finished runs keep the name and setup version, unlinked | integration, e2e | `packages/core/test/intake.int.test.ts` (`runner_name` frozen at intake); `apps/api/test/runs.int.test.ts` (`runner.id` null, name kept after delete); `e2e/local/runners.spec.ts` | local |
| BR-20 | Entries per runner, after reload; today's add/edit/replace/remove per runner | integration, e2e | `apps/api/test/project-env.int.test.ts` retargeted to `/api/runners/:runnerId/…` (an entry of runner A never in B's list); `e2e/mock/runners.spec.ts` (`desk-setup-environment*.spec.ts` cases retargeted) | mock |
| BR-21 | 500 entries / 256 KiB per runner; another runner still accepts | integration, e2e | `project-env.int.test.ts` (caps per runner under the runner-row lock); `e2e/mock/runners.spec.ts` | mock |
| BR-22 | Same name twice on one runner refused; on two runners allowed | integration, e2e | `project-env.int.test.ts`; `e2e/mock/runners.spec.ts` | mock |
| BR-23 | Script versions per runner; View and Restore per runner | integration, e2e | `apps/api/test/setup-script.int.test.ts` retargeted (each runner starts at v1; saving A leaves B's version); `e2e/mock/runners.spec.ts` (`desk-setup.spec.ts` cases retargeted) | mock |
| BR-24 | Setup test runs that runner's script and named secrets only | integration, e2e | `apps/worker/test/setup-test.activities.int.test.ts` ("createSetupTestJob project env" retargeted; another runner's secret never reaches the test Secret; deleted runner fails non-retryable); `apps/api/test/setup-tests.int.test.ts` (`matchesCurrentScript` against the runner's saved script); `e2e/local/runners.spec.ts` (`--fake-setup-fail` on one runner fails, default passes) | local |
| BR-25 | Last-test banner shows that runner's last test | component/story, e2e | `screens/deskSetup.test.tsx` moved to `screens/runnerSetupScript.test.tsx` with every case kept; `features/setup-script/setup.route.test.tsx` and `map.test.ts` (importing `SETUP_SCRIPT_STARTER` from `RunnerSetupScript`) kept green under the runner tab; DeskRunnerScript* story per state, with the `coverage.test.ts` board checks and `parity.mjs` entries renamed with them; `e2e/mock/runners.spec.ts` (`desk-setup-layout.spec.ts` kept green) | mock |
| BR-26 | A test started on runner B ends one running on A | integration | `setup-tests.int.test.ts` | — |
| BR-27 | Plugins panel the same on every runner, "Same for every runner" | component/story, e2e | `screens/runnerSetupScript.test.tsx` (moved setup screen cases kept green); DeskRunnerScript* story; `e2e/mock/runners.spec.ts` | mock |
| BR-28 | Limits has no Runner size section; Save limits sends limits only | unit, component, route test, e2e | the Limits describe in `screens/desk.test.tsx`; `apps/web/src/features/desk/agent.form.test.ts` (`useSaveLimits` cases drop the `runner` option; one case asserts the projects request never carries `runnerSize`, also when every limit changed; its "runner size (#367)" describe and the `runnerRequest` case move to `features/runners/mutations.test.ts`, retargeted to `PUT /api/runners/:runnerId/size`: a changed size sent whole, an unchanged one sends nothing, a CPU or memory above the maximum lands on its field with the entry kept and a fitting retry clears it, a size of 0 refused before any request; never deleted; `capacityOf` runner cases follow whatever part of it the General size fields keep, moved, never deleted); `apps/web/src/screens/desk.test.tsx` ("runner size and capacity (#367)" cases move to `screens/deskRunners.test.tsx` (`DeskRunners` General pane, with `RunnerSizeFields`); the Limits describe gains "no Runner size section" and "Save limits calls `onSaveLimits` with the limits only (one argument)"); the agent route (`o.$org.p.$project.desk.agent.tsx`, which no longer reads `project.runnerSize` for Limits) is covered by `desk.test.tsx`, `e2e/mock/resources-limits.spec.ts` and its route test `apps/web/src/features/desk/agent.route.test.tsx` (TC-28.1 "Platform capacity is not set. Runs wait until the operator sets it." leaves the #367 describe for a Limits case with the same assertion; the line-272 case keeps its assertion, one PATCH with `timeoutSeconds` only, and its comment reads "Runs at once is derived: no maxConcurrentRuns, and Limits sends no runnerSize."; the #444 admin case drops the runner size part and asserts Capacity, Save limits, the other tabs and no "CPU (cores)" field on Limits; the emptied #367 describe is removed; its other #367 cases move to `features/runners/runners.route.test.tsx`, never deleted); `e2e/mock/resources-limits.spec.ts` (TC-3.1, TC-4.2 runner half, TC-8.x, TC-9.x and the #499 case move to the runner General tab, relabelled, never deleted) | mock |
| BR-29 | Where section after Who: Project default (naming the default) then runners with size | component/story, e2e | `RuleForm.test.tsx` (from #541), `RunnerWhere` test and story; `e2e/mock/spawners.spec.ts` (from #541) | mock |
| BR-30 | Picked runner summary and "Open <name> on Runners" link | component/story, e2e | `RunnerWhere` test and story; `e2e/mock/spawners.spec.ts` | mock |
| BR-31 | Sentence ends "…on runner <name>" / "…on the project default runner" | component/story, e2e | `components/Composites.test.tsx` (`RuleSentence` cases) and `RuleSentence` story; `e2e/mock/spawners.spec.ts` | mock |
| BR-32 | Above-maximum warning under Where; Save works | component/story, e2e | `RunnerWhere` test and story; `e2e/mock/spawners.spec.ts`; `e2e/local/runners.spec.ts` (maximum lowered below Large through the API: next run from the Large spawner fails at the gate) | mock, local |
| BR-33 | Row chip whenever the spawner names a runner, also the current default; none on Project default | component/story, e2e | `components/Composites.test.tsx` `RuleRow` cases (chip text from `RuleDto.runnerName`, no runners list read) and story; `e2e/mock/spawners.spec.ts` (chip on a spawner pinned to the current default too) | mock |
| BR-34 | Wizard spawner step has no Where; spawner uses Project default | component, e2e | `apps/web/src/features/setup/setup.route.test.tsx` (the rule the wizard creates is sent with no `runnerId`, or with `runnerId` null); `e2e/mock/setup.spec.ts` | mock |
| BR-35 | Where locked without `setup:read`; save keeps the runner | component/story, e2e | `RuleForm.test.tsx`, `RunnerWhere` Locked story; `e2e/mock/spawners.spec.ts` (fixture role) | mock |
| BR-36 | Firing gives the runner's size, env and latest script version only | integration, e2e | `apps/worker/test/run.activities.int.test.ts` (loadRun reserves the run's runner effective size; `recordedSetupScript` reads by (`runner_id`, version); env from the run's runner at each pod creation); `apps/worker/test/project-env.int.test.ts`; `intake.int.test.ts` describe "runner resolution"; `e2e/local/runners.spec.ts` (`job.json` limits equal Large, Large's `agentdesk: env` hash lines; Project default spawner gives the default's; Run now on a scheduled spawner on Large) | local |
| BR-37 | Runner fact "<name>, setup v<n>" replaces Setup version; linked; pre-upgrade run keeps today's fact | contract, integration, unit, story, e2e | contract unit (`RunDto.runner` `{ id: nullable, name } \| null`, no size); `runs.int.test.ts` (null before upgrade, `{ id, name }` after intake, `{ id: null, name }` after delete); `apps/web/src/features/runs/detail.map.test.ts` (link while `id` set, plain when null, name only when `setupScriptVersion` is null, no separate Setup version fact with a runner, today's fact with `runner` null); `RunSidePanel` stories; `apps/web/src/screens/runDetail.test.tsx` (the Runner fact's name links to `RunDetailLinks.runner` when given and is plain text without it; a run from before the upgrade keeps the Setup fact's `setup` link); `e2e/mock/run.spec.ts`; `e2e/local/runners.spec.ts` | mock, local |
| BR-38 | Resume keeps size and script; reads env fresh | integration, e2e | `run.activities.int.test.ts` (R1-1 case extended: pod limits stay the reserved size after the runner is edited); `e2e/local/runners.spec.ts` (edit Large's variable and size, stop and resume: new env hash line, same limits and setup version) | local |
| BR-39 | Rename: past runs keep the old name, spawners show the new | integration, e2e | `intake.int.test.ts`; `runs.int.test.ts`; `e2e/local/runners.spec.ts` | local |
| BR-40 | Member/viewer: no nav, Forbidden page, 403 | integration, e2e | api int per route (Security tests); `e2e/mock/runners.spec.ts` (UI gating with role fixtures; reader role: the default checkbox is disabled); `e2e/local/runners.spec.ts` (member: no nav, 403 page, API refuses create) | mock, local |
| BR-41 | Another project or org: not found; spawner cannot pick another project's runner | integration | api int per route; `rules.int.test.ts` (422 `/runnerId`) | — |
| BR-42 | Audit names the runner in the decided sentences; still after delete; no value or script text | integration, unit | `apps/api/test/audit-changes.int.test.ts` (runner create, update, size, default, duplicate, delete; target `runners:<id>`, payload `runnerName`; a body `runnerName` dropped; compat routes name the default runner; after make default a compat write names the new default); `apps/api/src/audit/audit.interceptor.test.ts`; `apps/api/src/audit/audit-view.test.ts` (`labelOf` live name, deleted runner falls back to stored `runnerName` for a viewer who sees the project); `apps/web/src/features/audit/describeAction.test.ts` and `map.test.ts` (fixtures in the drawn `mocks/dto/audit.ts`: env var, secret, script and size sentences on runner **Large build**, the compat-route setup test row "started a setup test on runner **Default**", the size row with today's projects tail ("… for invoicer-api"), the name in bold; runner rows "created runner **Large build**", "updated runner **Large build**", "removed runner **Large build**", "set default runner **Large build**", and a duplicate "created runner **Large build copy**" (`GROUP_NOUN` `runners: 'runner'`, `KEY_NOUN` `'runners.setDefault': 'default runner'`); compat fixture reads word for word as the runner-route row; deleted-runner fixture with the stored name "Old build box"; no value or script text); `map.changes.test.ts` (size before/after for both target shapes) | — |
| BR-43 | Runners page loading and error with retry | component/story, e2e | `screens/deskRunners.test.tsx` Runners screen cases and stories; `e2e/mock/runners.spec.ts` (MSW 500 then retry) | mock |
| BR-44 | Save with a runner deleted since the form opened: Where error | component/story, e2e | `RuleForm.test.tsx`, `RunnerWhere` Gone story; `e2e/mock/spawners.spec.ts` | mock |
| BR-45 | Runs at once on General from that runner's size | component, route test, e2e | `RunnerSizeFields.test.tsx` (existing); `screens/deskRunners.test.tsx` General tab cases (passes that runner's size); `apps/web/src/features/runners/runners.route.test.tsx` (describe "runners route: General size and derived concurrency (#367)", each case on a fixture runner's General tab at `/desk/runners` with its TC tag kept: TC-9.1 to 9.3 Runs at once is a status, not a textbox, recalculated live from the typed CPU and memory against the fixture maximum 8 / 32, same typed values and expected counts as today; #499 a runner whose size is null shows the platform default the API gives; TC-3.1 saving a changed size sends exactly one `PUT /api/runners/:runnerId/size` with the size, no `PATCH /api/projects/:projectId`, no `maxConcurrentRuns`, and the store holds the new size; TC-8.1 and TC-8.4 as under BR-11; TC-5.1 as under N4; TC-9.4 a project with no limits shows Runs at once 0 with "No limits set yet." on General); `e2e/mock/runners.spec.ts` | mock |
| BR-46 | Slot texts use the default runner's size; make default changes N | integration, unit, e2e | `apps/api/test/projects.int.test.ts` ("sets the runner size and the DTO derives maxConcurrentRuns" kept on the default runner; a non-default runner's size leaves `maxConcurrentRuns` and `projects.runner_*` unchanged; making it default changes both); `features/runs/map.test.ts` slot text unchanged; `e2e/mock/runs-board.spec.ts` | mock |
| BR-47 | Setup tests at the platform default size; the tab says so | integration, e2e | `setup-test.activities.int.test.ts` (a runner sized above the platform default still gets platform default pod limits); `e2e/mock/runners.spec.ts` (the line); `e2e/local/runners.spec.ts` (test pod `job.json` limits are the platform default even on Large) | mock, local |
| BR-48 | Banner names the first in-use runner in a warning state; unused runners never | unit, integration, story, e2e | `features/setup-script/map.test.ts` (selector over the runner list applying `setupWarningOf` to each raw `setupState`, default first then name, unused ignored, none gives no banner, existing cases kept; unordered input); `apps/web/src/features/setup-script/useSetupWarning.test.tsx` (reads the list); `runners.int.test.ts` (`setupState`: none, untested, passed, failed, changed); `DeskFrame` story per state; `e2e/mock/runners.spec.ts` (no banner at first: Nightly dependency check and GPU experiments are unused and ignored, the in-use runners passed; after saving a change to Large build's script the banner names Large build and opens its Setup script tab) | mock |
| BR-49 | New default (made through General): next Project-default run uses it; Where line and Used by move; started runs keep theirs | integration, component, e2e | core int (Project-default spawner resolves to the new default at intake); `runners.int.test.ts`; `RunnerWhere` test; `e2e/mock/spawners.spec.ts` (Where "Now: <name>" after making a runner default through General on Runners); `e2e/local/runners.spec.ts` (make Large default through General: tick "Use as the project default", Save changes; the Project default spawner's next run gets Large; the earlier run keeps its runner) | mock, local |
| BR-50 | Setup-failed note: "Open runner <name>"; no runner action once deleted, the ticket link stays; pre-upgrade "Open Runners" to the default runner's Setup script tab | unit, story, e2e | `features/runs/detail.map.test.ts` "failed in setup" describe (actions "Open runner <name>" targeting that runner's Setup script tab, then the ticket link, when `runner.id` is set; with `runner.id` null, on a PR run, the title and body are kept and the actions are exactly the ticket link, `[Open PR #N]`, none targeting `/desk/runners` (no "Open Runners", no default runner, no setup-test action); with `runner` null the action "Open Runners" targets `/desk/runners?tab=script` with no runner id, asserted exactly, never `/desk/setup`; existing "timed out" and "without a setup stage" cases kept, and the issue-run ticket link covered by the existing ticket-link wording cases); `RunSidePanel` stories RunSetupFailed, RunSetupFailedRunnerDeleted (as drawn: no runner action, the PR link kept), RunSetupFailedPreUpgrade; `e2e/mock/run.spec.ts` (three cases: "Open runner <name>" opens that runner's Setup script tab; with `runner.id` null no runner action shows ("Open runner", "Open Runners") and the "Open PR #N" link still does; a pre-upgrade run's "Open Runners" opens the default runner's Setup script tab) | mock |
| BR-51 | Duplicate that cannot copy every secret creates nothing | integration, component, e2e | `runners.int.test.ts` (failing-store `MemorySecretStore` variant: no runner, no entry, no orphan Secret); `RunnerDialog` test; `e2e/mock/runners.spec.ts` (MSW error: list unchanged) | mock |
| BR-52 | General "Used by N spawners" equals the row, no names | component, e2e | `screens/deskRunners.test.tsx` General form cases (`DeskRunners` General pane: "Used by 3 spawners" / "Used by 1 spawner" / "Not used yet" from `usage.rules`, same mapper as the row, no spawner name in the pane, never "No spawner uses this runner yet."); `e2e/mock/runners.spec.ts` (General of Default reads "Used by 5 spawners" and Large build "Used by 1 spawner", each equal to its row; no fixture spawner name in the pane) | mock |
| BR-53 | After making a runner default through General, a spawner naming it keeps its chip; Project default has none | component, e2e | `components/Composites.test.tsx` `RuleRow` cases (chip reads only `runnerId`/`runnerName`, never the default flag; `runnerId` null shows none after the default moves); `e2e/mock/spawners.spec.ts` (make Large build default through General on Runners (tick, Save changes), then the Spawners list: the spawner naming Large build (r1) keeps its chip, the Project default spawner has none) | mock |
| BR-54 | Project-level writes land on the default runner; audit entry names it like the runner-route entry | integration, unit, e2e | `audit-changes.int.test.ts` compat case (each compat route writes the default runner and its entry names it, no value or script text); `project-env.int.test.ts`, `setup-script.int.test.ts`, `setup-tests.int.test.ts`, `projects.int.test.ts` compat cases; BR-42 web units (compat rows read as runner-route rows); `e2e/mock/setup.spec.ts` (wizard size and Prepare workspace land on the default runner in Runners) | mock |
| BR-55 | Entries written before the upgrade read exactly as before | unit | the existing old-row cases, tagged BR-55: `apps/web/src/features/audit/describeAction.test.ts` and `map.test.ts` ("old project-target rows are unchanged", including the existing "words a runner size change" case kept unchanged) and `apps/api/src/audit/audit-view.test.ts` (old project-target row labelled as today); no new test | — |
| BR-56 | Default runner's box checked and disabled with help; another runner's box unticked, ticking makes the form dirty | component/story, e2e | `screens/deskRunners.test.tsx` General form cases (on the default runner "Use as the project default" checked and disabled with help "Make another runner the default to change this."; on another runner unticked, ticking enables Save changes, Cancel resets it); DeskRunners, DeskRunnerNotDefault and DeskRunnerGeneralMakeDefault stories; `e2e/mock/runners.spec.ts` (the new default's box checked and disabled with its help) | mock |
| BR-57 | Toast "<name> is now the default runner" when the save made it default, else "Runner saved" | component, e2e | `screens/deskRunners.test.tsx` General form cases (toast with the name as saved in the same Save; "Runner saved" otherwise); `e2e/mock/runners.spec.ts` (toast "Large build is now the default runner") | mock |
| BR-58 | Make default fails after the fields saved: Banner with the problem title, saved name, description and size kept (also after a refetch), runner not default, no write undone; the first save fails: field or form error, no later write, no make-default call, default unchanged | unit, component/story, e2e | `apps/web/src/features/runners/mutations.test.ts`, recording the sent requests as `features/desk/agent.form.test.ts` does: (part 1) box ticked, MSW make-default POST answers a problem with a title: the name/description and size writes are sent and succeed, then the POST fails; the save outcome says the fields were saved and the runner is not the default (`defaultChanged` false, the error is the problem title); no request is sent after the failing one and none undoes a write (no PATCH back to the old name, no size write back); the MSW store holds the new name, description and size, with the default flag still on the old default; (part 2) a 409 duplicate name on the name/description write sends no size write and no POST `/api/runners/:runnerId/default`, and the error maps to the name field; a 409 `runner_over_maximum` on the size write sends no default call, its error goes to `/size/<field>`, and the name/description write was sent before it and stays saved. `screens/deskRunners.test.tsx` General form cases: (part 1) after that outcome the form shows the saved name, description and size (not the old values) with the Banner (problem title), the box still ticked and Save changes still enabled, no toast; (part 2) box ticked: a duplicate name shows the error under Name, a size refusal (`/size/cpu`) shows under its size field, a problem with no field (MSW 500 with a title on the name/description write) shows the form Banner; in each case no toast, the box stays ticked, the Default badge does not move. Stories DeskRunnerGeneralMakeDefaultError (Banner after the fields saved) and DeskRunnerGeneralMakeDefaultSaveError (box ticked, Name field error), each registered in `screens/storyIds.ts`. `e2e/mock/runners.spec.ts`: (1) Large on General, tick the box, change name, description and size, Save changes with the MSW make-default failure: the Banner shows the problem title, no toast, the badge stays; then open another runner and come back (an in-app refetch stands in for the reload, because the MSW store is lost on a full page reload in mock mode): the new name shows in the list row and on General, and the Default badge has not moved; (2) tick the box, type a name another runner already has, Save changes: the Name error shows, the Default badge stays on the old default, and after the same in-app refetch the runner is still not default. No api int case: the field writes and make-default are separate requests, and each commits on its own | mock |
| BR-59 | Pane header has Duplicate and Delete runner, no Make default | component/story, e2e | `screens/deskRunners.test.tsx` pane header cases and story (only "Duplicate" and "Delete runner" on any runner); `e2e/mock/runners.spec.ts` (the pane header shows only Duplicate and Delete runner) | mock |
| BR-60 | Without `setup:update` the General form, checkbox included, is read-only | component/story, e2e | `screens/deskRunners.test.tsx` General form cases (box disabled, read-only form); DeskRunnerGeneralReadOnly story; `e2e/mock/runners.spec.ts` BR-40 UI gating (reader role fixture: the default checkbox is disabled) | mock |
| BR-61 | A runner above the maximum can be made default through General; the warning stays | integration, component, e2e | `runners.int.test.ts` (make default on a runner above the maximum is 200 and copies its size into `projects.runner_*`); `screens/deskRunners.test.tsx` General form cases on GPU experiments (the box is enabled; after Save changes the toast "GPU experiments is now the default runner" shows and the warning "Runner size is above the project maximum. New runs on this runner will fail until you lower it." still shows); story DeskRunnerAboveMax (drawn); `e2e/mock/runners.spec.ts`, its own case (open GPU experiments on General, tick "Use as the project default", Save changes, no confirm dialog; the Default badge moves to GPU experiments and its above-maximum warning still shows) | mock |
| — | N1: migrations 0081/0082 on old-schema data (one Default per project, size matching or null, runner_id on env rows, versions, setup tests; rules and runs null; idempotent) | integration | `packages/db/test/migrate.int.test.ts` | — |
| — | N2: rollout trigger puts a null `runner_id` row on the default runner, under RLS as `agentdesk_app` | integration | db int | — |
| — | N3: compat routes act on the default runner and still write `projects.runner_*`; their audit entries name the default runner. `projects.runner_*` always mirrors the current default runner's size: `PUT /api/runners/:runnerId/size` on the default writes it, on a non-default runner leaves it unchanged; Make default copies the new default's size into it, both columns null when that size is null, in the same transaction as the flag; two parallel make-defaults leave it equal to the final default's size; create, duplicate and delete leave it unchanged; `PATCH /api/projects/:projectId` `runnerSize` keeps writing both | integration | api int compat cases; `apps/api/test/runners.int.test.ts` and `projects.int.test.ts` (mirror cases); `audit-changes.int.test.ts` | — |
| — | N4: permission split per route (size `project:update`, secrets `secret:update`, Duplicate `setup:update` + `secret:update`, no `project:update`) | integration, route test | api int with fixture roles; `apps/web/src/features/runners/runners.route.test.tsx` TC-5.1 (with `setup:update` and no `project:update`, the size fields are read-only and the maximum and Runs at once are not drawn, the "maximum unknown" state; Save changes stays for name and description and sends no size write) | — |
| — | N5: a run with no spawner or an unknown runner uses the current default, recorded once on the run | integration | `run.activities.int.test.ts`; `intake.int.test.ts` | — |
| — | N6: constraints, cascades, SET NULL, NO ACTION mapped to 409, `orgPolicy()` | integration | `migrate.int.test.ts`, `rls.int.test.ts`, `tenant-isolation-catalog.int.test.ts` | — |
| — | N7: Secret names unchanged; a duplicated secret gets a new entry id and Secret with the same value | integration | `runners.int.test.ts` | — |
| — | N8: runner delete cascades rows, deletes Secrets after commit, a failing store delete is logged and the runner is still gone | integration | `runners.int.test.ts` | — |
| — | N9: `RunnerDto` carries no spawner names; a caller with `setup:read` and no `rule:read` learns counts only | contract, integration | `runners.test.ts`; `runners.int.test.ts` | — |

Only the DeskSetup script stories (from the deleted `DeskSetup.tsx`) are renamed DeskRunnerScript* by the move; the `DeskSetupEnvironment*` stories belong to `DeskSetupEnvironment.tsx`, which is not deleted, so the tests keep the names the UI section gives them (DeskRunnerEnvironment*) (Agent call).

BR-52 and BR-53 need no api or local case of their own: the counts and `runnerId` are already proved at api int under BR-4 and BR-14/BR-49, and both rules are web-only display (Agent call).

The local spec `apps/web/e2e/local/runners.spec.ts` (new, serial) uses one project with runners Default and Large of different sizes, different `E2E_` variable values, a secret, and scripts at different versions; runs start by fake comment or by Run now, never by a schedule firing. Existing local specs `project-env.spec.ts`, `project-env-runs.spec.ts`, `resources-runner-size.spec.ts` keep their cases on the default runner (URLs and helpers retargeted only). One new local spec with these cases, everything else mock (the full local suite takes about 95 minutes; each case reuses the serial setup) (Agent call). No fake pod change: size via `job.json`, env via the existing `E2E_` hash lines, script via the run detail setup version and the existing `--fake-setup-fail` marker (Agent call).

### Not provable by e2e

- BR-3's "runs start as before": nothing on the mock screens can show how a run starts; proved by `migrate.int.test.ts` and the worker int case "a run on a migrated project gets the same size, setup version and env as before" (answers.md Gate C).
- BR-26 (one active test per project): a race between two tests; mock e2e cannot drive the server and local adds only time. Proved at api int (`setup-tests.int.test.ts`).
- BR-41 (cross-org and cross-project not found): api int per route proves every route; one local case under BR-40 covers the role path.
- BR-42 and BR-54 audit content: proved by api int `audit-changes.int.test.ts` and the web audit units; the audit page itself is already e2e-covered by `org-audit.spec.ts`; BR-54's landing on the default runner is mock e2e in `setup.spec.ts`. BR-54 gets no local e2e case: the compat routes are API-level and the audit content is api int; the wizard path is mock e2e, and the existing local `project-env*.spec.ts` and `resources-runner-size.spec.ts`, kept on the default runner, already drive the project-level routes end to end (Agent call).
- BR-55: audit sentences of old rows, proved at unit by the tagged existing old-row cases; no new test.
- N1 to N9: no UI; db, api and worker int, contract unit.

### Fakes and fixtures

- New fakes: none. Existing: `MemorySecretStore` (copy, delete; a failing-store variant for BR-51), `FakeKubeGateway` and the fake pod (`packages/core/src/kube/fake-pod.mjs`, `job.json`), `FakeTemporalClient`, fake provider `FakeStore`, MSW with contract-parsed fixtures. No network in tests (testing.md §4).
- New `apps/web/src/mocks/dto/runners.ts`: the approved drawing's set, as drawn, in API order:
  - Default: the default runner, 2 CPU / 4 GB, used by 5 spawners, one blocking run, script passed.
  - GPU experiments: above the maximum, 12 CPU / 48 GB against the fixture maximum of 8 / 32, script untested.
  - Large build: 4 / 8, not above the maximum, used by 1 spawner (r1), script passed.
  - Nightly dependency check: not used, last test failed; the "an unused runner is ignored" banner case.
  - Triage: no setup script.
  - The long-name runner.
- They are parsed with the contracts schema in `mocks/msw/contract.test.ts`, with `mocks/runners.ts` view fixtures. One fixture file feeds stories, Vitest and mock e2e, so no test uses another set (answers.md G8). Each DTO carries `setupState` (raw fields, never a computed state) and `usage { rules, blockingRuns }` counts only.
- `mocks/dto/runners.ts` also holds `migratedRunnerFixtures` (answers.md Gate C): invoicer-api's one Default runner as 0082 backfills today's pre-upgrade fixtures, derived from `projectFixtures`, `environmentFixtures` and `setupScriptFixtures`, not new values: size 4 cores / 16 GB (the project's `runnerSize`), the entries of `environmentFixtures` (DB_HOST, LOG_LEVEL, REGION; secrets NPM_TOKEN, SENTRY_DSN), setup script version 1 of `setupScriptFixtures` (note "Restore .NET tools before restore"), and every rule with `runnerId` null. MSW serves it under the mock scenario `runners-migrated`, seeded in sessionStorage before the first load (the `mocks/msw/plugins.ts` pattern). It is parsed in `mocks/msw/contract.test.ts`, used by BR-3 only, and no story uses it.
- Which fixture each case uses (answers.md G8): BR-14 mock e2e on Large build; BR-61 its own mock e2e case on GPU experiments; BR-11, BR-12 and the BR-61 component case on GPU experiments wherever they need a runner above the maximum; BR-49 and BR-53 mock cases on Large build. The local spec keeps its own Default and Large runners, made through the API, which are not fixtures.
- `mocks/dto/rules.ts` gains `runnerId`/`runnerName` as drawn (r1 on Large build; r2 naming Default, the current default, for the BR-33 chip; the rest null, on Project default); MSW make-default flips which runner is default for BR-53. `mocks/dto/runs.ts` gains `runner` (null pre-upgrade; `{ id, name }`; `{ id: null, name }` deleted; setup-failed runs in all three shapes for BR-50, the pre-upgrade one with a `setupScriptVersion`). `mocks/runDetail.tsx` carries the Runner fact and the setup-failed note in its three shapes, `mocks/types.ts` `RunDetailData.runner`, and `mocks/index.ts` exports the runner fixtures (answers.md G10).
- `mocks/dto/audit.ts` gains runner-target entries (target `runners`, label the runner name, payload `runnerName`), with the drawn names (Large build, Default for the compat row, "Old build box" for the deleted runner): env var and secret created/updated/deleted, setup script saved, setup test started, size changed (with projects), runner created/updated/deleted/made default, one compat-route entry, one deleted-runner entry; the existing project-target entries (including #367's runner size row) stay as the old-row cases.
- MSW `mocks/msw/handlers.ts`: env, setup-script and setup-test state keyed by runner; runner list, create (with `sourceRunnerId`), update, size, default, delete handlers with 409/422 variants (name taken, cap, default, picked by spawners with names in the detail, run still going, `runner_over_maximum`, 403 for a duplicate without `secret:update`, 500 for a failed copy), plus a make-default failure with a problem title for the General Banner case (R48); for BR-58 the update and size handlers write the MSW runner store, so a refetch after a make-default failure returns the saved name, description and size, and the handlers have a 409 name-taken problem with the `/name` pointer on the update, a 409 `runner_over_maximum` with a `/size/<field>` pointer on the size, and a problem with no field pointer (answers.md Spec gap G7). For `runners.route.test.tsx` (G11) the runner store is mutable per test like `mockDb.state.projects`, a runner whose size is null gets its `effectiveSize` from the project row's `defaultRunnerSize` in `mockDb`, and the size handler refuses a size above the project maximum the resources handlers give with 409 `runner_over_maximum` and a `/size/<field>` pointer and leaves the stored size. The MSW store keeps invoicer-api's `ProjectDto.runnerSize` and `maxConcurrentRuns` in step with its default runner (the `projects.runner_*` mirror decided in Spec gaps), worked out against the fixture maximum 8 / 32 as `derivedMaxConcurrentRuns` does: floor of maximum over size for each dimension, the lower one wins. So the store starts at 2 / 4 and 4, and the make-default handler recomputes them (answers.md Gate C). A Vitest case or story that read invoicer-api's old 4 / 16 and 2 slots is moved (the #367 cases to General, as decided) or updated to the mirrored values, never deleted.
- Role fixtures: setup reader without `setup:update` (General read-only, default checkbox disabled, R48); `setup:update` without `project:update` (size read-only, Duplicate still offered with `secret:update`); `setup:update` without `secret:update` (Duplicate not offered, API 403); `rule:update` without `setup:read` (BR-35, chip still shown from `runnerName`); `setup:read` without `rule:read` (counts only, N9).
- Local seed: projects from the `helpers.ts` wizard helpers; runners, entries and scripts created through the API; `setRunnerSize` retargeted to a runner; `podLimits` lifted from `resources-runner-size.spec.ts` into `helpers.ts`. Backend data through the real path; fake secret values only.
- Migrations: `migrate.int.test.ts` describe "migrations 0081 and 0082 on old-schema data" (renamed to the final numbers when the plan starts after #541 merges) seeds a project with size null, one with only CPU set, one with size set, env rows of both kinds, three script versions, a setup test, a rule and a run; then checks one Default runner per project, size matching or null; `runner_id` on every env row, version and setup test; rules and runs `runner_id` and `runner_name` null; a second default rejected (23505); the same env name on two runners allowed and twice on one rejected; the same version number on two runners allowed; deleting a runner cascades env and versions, sets `runs.runner_id` and `setup_tests.runner_id` null and keeps `runs.runner_name`, and is blocked while a rule names it; a project delete cascades runners and rules together; 0082 applied twice adds nothing; a project made after 0082 through the API has its Default runner; `applied-migrations.sha256` gains only the new lines; org B's app role cannot read org A's runner. Worker int: a run on a migrated project gets the same size, setup version and env as before.
- Worker and time: no new workflow, signal or timer. If `RunContext` gains runner fields, an activity test proves a context recorded before the change still loads and resumes, plus a replay test over an existing recorded history. `recordedSetupScript` records once per run; a retry after a newer save on the same runner gets the original; the runner recorded once for a run with none (N5) is not changed by a retry after the default moves.
- Determinism: concurrency cases (two make-defaults, asserting `projects.runner_*` equals whichever runner is default at the end, two creates at the cap, two same-name creates, delete racing a spawner save or an intake, two setup tests on two runners) use `Promise.all` on real Postgres and assert the end state, never the winner; list order default first, then lower(name), then id; tests never assert generated ids; the General save sequence (R48) unit test awaits each mutation and asserts the recorded request order, never timing, and component and mock e2e wait for the toast or Banner text, not a delay; the BR-58 mock e2e uses an in-app refetch (open another runner, come back) for "after a reload", never `page.reload()`, because the MSW store is lost on a full reload in mock mode, and each step waits for the Banner, the field error or the row text; the BR-58 unit asserts the recorded request list (which writes were sent, none after the failing one, none undoing a write), never timing; the banner selector is tested on unordered input; mock e2e fixes the clock (`page.clock.setFixedTime`, `timezoneId`); local e2e polls with `expect.poll`, starts runs by fake comment or by Run now, never by a schedule firing, serial mode, pod size read from `job.json`; the setup test stream uses the existing fake EventSource / backlog pattern.

### Security tests

- Every new or changed route (runner list, create/duplicate, get, update, size, make default, delete; env, setup-script and setup-test routes under a runner, the item routes `/api/runners/:runnerId/env-vars/:name`, `/api/runners/:runnerId/env-secrets/:name` and `/api/runners/:runnerId/setup-script/versions/:version` with today's `EnvName` and version param checks (422 on a bad name or version); compat project routes; rule create/update with `runnerId`): allowed, 403 per missing permission, 404 for another project's runner (admin on P1 gets 404 on P2's runner), 404 cross-org, 401 signed out, through the real guard (`project-env.int.test.ts` "access" pattern). The `target-resolver.ts` `runnerId` case is unit-tested.
- Field level: `setup:update` without `project:update` cannot change size (403, nothing saved); `secret:update` gates secret writes only; `setup:read` only reads.
- Duplicate: 403 without `secret:update` (source with and without secrets), 403 without `setup:update`, nothing created in either; allowed without `project:update`; the in-service `can` check runs before any secret read. No value in any response, error, audit row, log line or Secret name (extending the env BR-17 case); the API reads the value only through `SecretStore` inside the copy; a source runner of another project as `sourceRunnerId` is 422 with nothing read.
- Runner list: counts only, no rule names, for any caller; names reach a caller only through the rules list (`rule:read`) or the delete 409 detail (`setup:update`).
- Run detail: `RunDto.runner` follows the run's existing access; no new route.
- Rules: a `runnerId` of another project or org is refused (422 `/runnerId`, no existence leak across orgs). Intake fails closed: a rule whose runner belongs to another project is never run.
- RLS: the `rls.int.test.ts` insert set gains a `runners` row; the catalog test covers it; the rollout trigger runs as invoker and cannot read another org's default runner.
- Untrusted text (AGENTS.md rule 6): runner name and description reach no shell, prompt, label or Job spec field (`job-spec` unit: the name is not a label value); hostile-name story for the delete dialog; the script stays a file.
- Redaction (AGENTS.md rule 5): a printed secret of the run's runner and of the tested runner is `***` (existing redaction cases kept on a runner).
- Role-based e2e: the BR-40 local case.
- The deleted-runner audit fallback is tested at the API (`audit-view.ts` `labelOf`), and the web units only check that the sentence uses the label it is given, since the web never sees whether the runner exists (Agent call).

### Coverage risks

- api (floor 70/60, baseline 92.8 lines): new `apps/api/src/runners/`, the retargeted setup services and the audit interceptor, audit-changes, audit.service and audit-view changes; covered by the api int cases and the audit unit cases above; 80% on changed lines.
- worker (floor 68/58, baseline 70.8): loadRun, recordedSetupScript, project env load, setup-test activity; worker int cases.
- core: intake runner resolution and `packages/core/src/runners/` (core unit and int). If `packages/core/src/kube/job-spec.ts` changes (run-sandbox 86/65), every branch gets a unit case; the secret copy (secrets-tokens 84/73 if under `apps/api/src/secrets/**`) and any `apps/api/src/intake/**` change (webhooks 90/75) likewise.
- web (floor 60, baseline 95.4 lines): `RunnerSetupScript.tsx` keeps the moved `deskSetup` cases, so deleting `DeskSetup.tsx` drops no covered lines; Runners screen, General "Used by" and the default checkbox and save sequence (R48) with its failure branches (G7: make-default failure after the fields saved, 409 on the name write, 409 `runner_over_maximum` on the size write, problem with no field), dialogs, Where, RuleRow chip, run detail Runner fact and its `RunDetailLinks.runner` link and setup-failed note (three shapes; a deleted runner keeps only the ticket link), `useSaveLimits` without a runner size and `DeskAgent.tsx` `onSaveLimits(limits)` (the #367 runner-size cases moved, not dropped, so the removed lines take no covered lines with them; the agent route's #367 route cases move to `features/runners/runners.route.test.tsx`, which the web ratchet measures), mappers, the audit runner sentences (describeAction, map), the banner selector and the redirect route need component, unit and route tests, not only e2e (e2e is not measured), or the ratchet drops.
- db: migration and trigger covered by int. No threshold or baseline is lowered (testing.md §10).

## Agent calls

- Agent call: New (blank) runner needs `setup:update` only (business: a blank runner has no size and no secrets; not observable with built-in roles).
- Agent call: a spawner that is Off still blocks its runner's delete (business: the requirement says "a runner a spawner picks", with no On condition).
- Agent call: the runner name is trimmed before the checks (business: the spawner name rule, spawners spec §Limits).
- Agent call: a new blank runner has size null (platform default), no variables, no secrets, no script (business: mockup Main "No setup script: runs on this runner start the agent right after cloning.").
- Agent call: Duplicate prefills "<name> copy" and copies the script as version 1 "Copied from <name>", not the whole history (business: mockup Main `duplicate` and `addRunner`).
- Agent call: a copy of a runner above the project maximum keeps the size and shows Above maximum (business: a copy is not a size save; refusing would block duplicating).
- Agent call: two concurrent make-defaults leave one default, the later (business: exactly one default per project must hold).
- Agent call: saving a spawner whose picked runner was deleted since the form opened is refused with a Where error (business: agent-gone pattern, multi-agent spec).
- Agent call: after a make-default failure on General the box stays ticked, as the admin left it, so pressing Save changes again retries making the runner default (business: the agent pane keeps the form value the same way; nothing the admin typed is lost).
- Agent call: keep one active setup test per project, so a test on runner B ends one on runner A (business: workspace-setup spec §Lifecycle).
- Agent call: rows the previous app version writes during rollout belong to the default runner (business: spawners spec rollout-rows precedent).
- Agent call: a new spawner made without `setup:read` uses Project default (business: the locked Where keeps the runner it has, and a new spawner has none).
- Agent call: the setup wizard's Add agent runner size and Prepare workspace steps write the default runner (business: the requirement keeps the wizard on the default runner).
- Agent call: a run that used no setup script shows the runner name without the setup part (business, ui-ux: today's Setup fact is hidden then too).
- Agent call: the runner resolution helper lives in `packages/core/src/runners/` (architecture: shared by api and worker, backend.md §1).
- Agent call: `RunnerDto.setupState` carries the raw fields `setupWarningOf` reads (architecture: the banner rule stays in web and is computed per runner without extra reads).
- Agent call: `RuleDto` carries `runnerName` (architecture: the row chip and locked Where show the runner without `setup:read`).
- Agent call: new route groups `runners`, `runnerEnv`, `runnerSetupScript`, `runnerSetupTests` mirror the old groups and their key names (architecture: audit action ids stay distinct and old keys keep their meaning).
- Agent call: `setup_tests.runner_id` is ON DELETE SET NULL (architecture: a running test keeps its row and ends normally).
- Agent call: `rules.runner_id` is ON DELETE NO ACTION, a racing delete's 23503 mapped to 409 (architecture: a project delete cascades rules and runners in one statement).
- Agent call: a rollout trigger puts null-`runner_id` inserts on the default runner (architecture: business edge case "rollout rows belong to the default runner").
- Agent call: Duplicate is `sourceRunnerId` on create, not a second resource (architecture: one create path, same cap and name checks).
- Agent call: runner size is its own `PUT /api/runners/:runnerId/size` sub-document (architecture: size keeps its own permission, one permission per route).
- Agent call: `PUT /api/runners/:runnerId/size` locks the project row before it reads `is_default` (architecture: a size change racing a Make default can't leave `projects.runner_*` holding a runner that is no longer the default).
- Agent call: services record the written runner for the audit row through the request context (`recordAuditRunner`) (architecture: the same mechanism as `recordAuditChange` today).
- Agent call: a runner-target audit row with a null label falls back to today's label-less sentence (architecture, ui-ux: no new copy needed and nothing unrecorded is stated).
- Agent call: intake always records `runner_id` and `runner_name`, and a run with neither records the current default once on first need (architecture: rollout and in-flight runs keep working with one read path).
- Agent call: Duplicate copies secrets in three steps (read in a transaction, copy outside it with bounded concurrency 10, insert in a transaction; cleanup on failure) (architecture: the createSecret flow in `project-env.service.ts`).
- Agent call: a pre-upgrade run's "Open Runners" links to `/desk/runners?tab=script` with no runner id, and the screen opens the default runner (architecture: no API field and no extra read on run detail).
- Agent call: no `runner` param opens the default runner (ui-ux: `/desk/setup` can redirect without a fetch).
- Agent call: an unknown or deleted `runner` id opens the default runner, no error page (ui-ux: as bad search input falls back).
- Agent call: the setup wizard's copy is unchanged (ui-ux: a new project has one runner).
- Agent call: the runner list orders default first, then by name (ui-ux: the same order as the API).
- Agent call: no new warning before starting a setup test that will end another runner's test (ui-ux: today's "ended" result already shows on that tab).
- Agent call: after a make-default failure Save changes retries only make default, never the saved fields (ui-ux: mirrors AgentPane's partial save).
- Agent call: a default is undone by ticking the box on the old default and saving (ui-ux: as before, the old default is made default again the same way).
- Agent call: General's Save invalidates the list and the rules list once, after the whole save including make default, also when a step failed after another saved, and after make default also the project query, which carries the slot count N (answers.md Gate C) (ui-ux: make default is the last step of the save, and the list row then shows the saved name and the Default badge where the server has it).
- Agent call: General's Save returns one outcome, as `agent.form.ts` `edit` does (`EditResult` { ok, defaultChanged, error }), and the form reads its toast, Banner and field errors from it (ui-ux: the unit test checks the outcome and the component test the screen).
- Agent call: the size refusal on General is mapped by its pointer `/size/<field>` (ui-ux: the screen does not depend on the status code).
- Agent call: the delete dialog blocks at once from the list counts (ui-ux: no request is sent that the list already shows will be refused).
- Agent call: `RunnerList` is its own component with the Skills master-detail layout (ui-ux: row content differs from SkillList).
- Agent call: the types the Setup script body uses (`SavedSetupScript`, `LastSetupTest`, `SetupTestView`) move with it into `RunnerSetupScript`, `screens/index.ts` exports them and `SETUP_SCRIPT_STARTER` from there, `DeskSetupTab` and `DeskSetupProps` go, and the two test imports of `SETUP_SCRIPT_STARTER` point at the new file (ui-ux: keeps one starter, nothing renamed beyond the move).
- Agent call: the copy lines not marked as decided follow the existing screens, the mockup and the business rules (ui-ux: the requirement gives only some of the wording).
- Agent call: the spawner row's sentence leaves the runner clause out (ui-ux: the chip is not repeated).
- Agent call: controls a person may not use are hidden (ui-ux: as Run now is hidden without its permission).
- Agent call: AuditRow gains stories for the new sentence shapes (ui-ux: a shared component, AGENTS.md rule 10).
- Agent call: AuditRow also gains RunnerCreated and RunnerMadeDefault stories (ui-ux: the runners group noun and the KEY_NOUN row each have a story).
- Agent call: below 1280px the Setup script side column moves under the editor (ui-ux: nav, list and side column leave the editor too narrow; the mockup draws three columns only at 1280).
- Agent call: one runners list read feeds the setup warning on every Desk page (ui-ux: instead of two reads per runner).
- Agent call: only the DeskSetup script stories are renamed DeskRunnerScript*; the `DeskSetupEnvironment*` stories keep the names the UI section gives them (testing: `DeskSetupEnvironment.tsx` is not deleted, and the move names only the script body).
- Agent call: BR-52 and BR-53 get no api or local case of their own (testing: counts and `runnerId` are proved at api int under BR-4 and BR-14/BR-49; both rules are web-only display).
- Agent call: one new local spec, everything else mock (testing: the full local suite takes about 95 minutes; each case reuses the serial setup).
- Agent call: no fake pod change (testing: size via `job.json`, env via the `E2E_` hash lines, script via the run detail setup version and `--fake-setup-fail`).
- Agent call: the deleted-runner audit fallback is tested at the API, and the web units only check the label they are given (testing: the web never sees whether the runner exists).
- Agent call: BR-54 gets no local e2e case (testing: compat routes are API-level, the audit content is api int, the wizard path is mock e2e, and the existing local specs already drive the project-level routes).
- Agent call: the General save-sequence unit test lives in `features/runners/mutations.test.ts`, recording request order the way `features/desk/agent.form.test.ts` does (testing: an existing pattern; no new fake).
- Agent call: with `setup:update` and no `project:update` the save-sequence test expects no size write and still the default call (testing: size is read-only for that role, N4; a size write would be refused).
- Agent call: the "is now the default runner" toast is asserted with the name as saved in the same Save (testing: the runner's name after the save).
- Agent call: one api int case proves make default on a runner above the maximum is 200 and copies its size into `projects.runner_*` (testing: R48 keeps it allowed; the route is unchanged, this only proves it).
- Agent call: the BR-58 unit asserts the make-default failure through the save outcome (fields saved, `defaultChanged` false, the error set to the problem title) (testing: `agent.form.test.ts`, the pattern the answer names, reports it that way).
- Agent call: the BR-58 unit also asserts that no request is sent after the failing one and that none undoes an earlier write (testing: that is what "no write is undone" checks).
- Agent call: in the BR-58 size-refusal unit case, the name/description write is asserted to be sent before the size write and to stay saved (testing: the save order; only the size and default calls are affected).
- Agent call: the BR-58 component test uses one size field (`/size/cpu`) for the size refusal and an MSW 500 with a title on the name/description write for the problem with no field (testing: one of each proves the mapping, which the mutations unit proves per pointer).
- Agent call: the BR-58 part 2 mock e2e "after it reloads" is the same in-app refetch as part 1 (testing: the MSW store is lost on a full page reload in mock mode).
- Agent call: the new story DeskRunnerGeneralMakeDefaultSaveError is registered in `apps/web/src/screens/storyIds.ts` like the other DeskRunner* states (testing: so the `src/test/coverage.test.ts` board checks see it).
- Agent call: the setup-failed note's ticket link ("Open PR #N" / "Open issue #N") is today's and unchanged in every shape of the note; #550 changes only the runner action (business: `apps/web/src/features/runs/detail.map.ts` `setupEndNote` builds it on its own).
- Agent call: the note's actions are what `setupEndNote` builds (the runner action and the ticket link); the fixtures' "Test version 5" and "Copy /code-review" buttons stay today's fixture content in `mocks/runDetail.tsx`, and no setup-test action is added to the mapper (ui-ux: the mapper never builds them, and adding one would be scope beyond #550).
- Agent call: the drawing's relative import paths are not product changes and are left out of the product file list (ui-ux: answers.md G10 says so).
- Agent call: the runner-size helpers of `features/desk/agent.form.ts` (`runnerRequest`, `runnerErrorsOf`, `RUNNER_ZERO`) move to `features/runners`, where the General tab maps the `PUT /api/runners/:runnerId/size` pointers `/size/<field>` with the same messages (architecture: no copy forks).
- Agent call: TC-28.1 ("platform capacity not set") moves out of the #367 describe of `features/desk/agent.route.test.tsx` into the main "desk agent route" describe, which opens Limits by default, with its title and assertion unchanged (architecture and testing: that describe holds the Limits page's cases).
- Agent call: the #444 admin case in `agent.route.test.tsx` is retitled "an admin keeps the full page: Capacity, save and the other tabs" and asserts the Capacity section, the Save limits button, the menu links as today and that `queryByLabelText('CPU (cores)')` is null (testing: the human's answer drops the runner size part and asks for no "CPU (cores)" field on Limits).
- Agent call: `features/runners/runners.route.test.tsx` uses the existing route test harness (`renderRoute`, MSW `server`/`routeHandler`, `mockDb`, `resourcesScenarioHandlers`, `tenantAccessFixtures`) and copies today's `captureWrites` helper and `withoutProjectUpdate` access override from `agent.route.test.tsx`; no shared test helper is added (architecture and testing: every route test keeps its own local helpers).
- Agent call: the MSW runner handlers in `mocks/msw/handlers.ts` work out a null-size runner's `effectiveSize` from the project row's `defaultRunnerSize` in `mockDb`, never a fixed 1 CPU / 2 GB (architecture and testing: one platform default in the mock store, the value the API gives as `RunnerDto.effectiveSize`, so the #499 case can change it).
- Agent call: TC-9.1 to 9.3 open Large build with its stored size set to 4 CPU / 16 GB in the MSW runner store before the render, as today's case seeds the project row (testing: the drawn Large build is 4 / 8, and only a 4 / 16 start gives today's counts 2, 2, 6, 2 for the same typed values).
- Agent call: #499 opens Nightly dependency check, the drawn runner whose size is null, with the project row's `defaultRunnerSize` set to 2 CPU / 4 GB, as today's case does, and expects the fields to read 2 and 4 (testing: a value other than 1 / 2, so a hard-coded default fails).
- Agent call: TC-3.1, TC-8.1 and TC-8.4 use Large build; TC-3.1 types 2 and 4, waits for the "Runner saved" toast and asserts the recorded writes equal exactly one `PUT /api/runners/<Large build id>/size` with body `{ size: { cpuMillicores: 2000, memoryMiB: 4096 } }` and that the store holds that size; TC-8.1 types CPU 9 and asserts the field error "Runner size is larger than this project's maximum", the value 9 kept with aria-invalid, no "Runner saved" toast and the stored size still 4 / 8 (testing: Large build is inside the maximum, so its stored size can be checked as unchanged; 9 is above the fixture maximum of 8).
- Agent call: TC-5.1 changes the description, presses Save changes and asserts the recorded writes are one `PATCH /api/runners/:runnerId` with the description and no `PUT /api/runners/:runnerId/size` (testing: proves Save changes stays for name and description and sends no size write).
- Agent call: the test table also lists `runners.route.test.tsx` under BR-11 (TC-8.1, TC-8.4) and N4 (TC-5.1), beside BR-12 and BR-45 (testing: those cases prove the field error with nothing saved and that size needs `project:update`; listing a test under a rule it proves adds no scope).
- Agent call: the BR-11 mock e2e refuses an above-maximum CPU on GPU experiments and checks after an in-app refetch that its saved 12 / 48 is kept (testing: G8 says GPU experiments wherever a case needs a runner above the maximum; this also shows a refused save leaves the saved size).
- Agent call: the BR-48 mock e2e starts with no banner (the unused Nightly dependency check and GPU experiments are ignored, the in-use runners passed) and then saves a change to Large build's script so the "changed" warning names Large build (testing: the drawn set has no in-use runner in a warning state, and the drawn `runnerSetupWarnings.changed` is that banner).
- Agent call: the BR-52 mock e2e reads Default ("Used by 5 spawners") and Large build ("Used by 1 spawner") (testing: the drawn set has no runner used by 2).
- Agent call: the BR-42 web audit sentences use the drawn `mocks/dto/audit.ts` names (Large build, Default for the compat row, "Old build box" for the deleted runner) (testing: one fixture file feeds stories and Vitest).
- Agent call: the BR-50 deleted-runner unit uses a PR run and asserts the actions list equals `[Open PR #N]` exactly; an issue run is covered by the existing ticket-link wording cases (testing: one assertion proves both "the ticket link stays" and "no runner action").
- Agent call: the #367 runner-size unit cases in `agent.form.test.ts` and component cases in `desk.test.tsx` move to `features/runners/mutations.test.ts` and `screens/deskRunners.test.tsx`, retargeted to the runner size write, never deleted (testing: never delete a test to get green; the behaviour moved to General).

### Decisions made for Minh by the Opus stand-in

Minh asked an Opus agent to answer the team's questions and gates for him; each decision and its reason is below for his review (recorded word for word in `answers.md`).

- Tiers: no tiers question was sent and every role used the default medium tier, running on Opus. Reason: Minh asked that an Opus agent address the team's concerns instead of him, and this session offers only Opus subagents.
- T1: each runner owns its variables and secrets, Duplicate copies them, and there is no project-wide shared set in v1. Reason: the requirement's data model and migration (env rows get `runner_id`, unique per runner) only fit ownership, and it keeps one read path at pod creation and setup test with today's lists unchanged; a shared layer with overrides would be new scope for a follow-up issue.
- T2: a spawner on "Project default" keeps `runner_id` null and its next run uses whatever runner is the default then. Reason: this is how `rules.agent_id` null already works, the requirement's data model says so, and the migration leaves every spawner null so runs behave as today; pinning would make "Project default" mean something different for runners than for agents.
- T3: Duplicate copies secret values on the server, never returned, shown or logged; it is all or nothing and needs `secret:update` as well as `setup:update`. Reason: the requirement and mockup say values are copied and the person duplicating already holds `secret:update`, so the copy gives them nothing new; names only would add a "value needed" entry state to the UI and to run failure handling for no safety gain.
- T4: setup test pods stay at the platform default size, and the Setup script tab says so; runner-sized setup tests through the gate go to a follow-up issue. Reason: the setup test pod has no size today and ADR-0109's gate admits runs only, so an ungated runner-sized test would start pods up to the project maximum outside admission, and gating tests changes the gate workflow, outside #550.
- T5: Workspace setup is renamed Runners (Configure > Runners at `/desk/runners`); `/desk/setup` redirects to the default runner (`tab=environment` opens Environment, otherwise Setup script); internal keys and `setup:*` permissions keep their names. Reason: the requirement and mockup say Workspace setup becomes Runners and the page is now a list of runners; only visible copy and the path change, as Spawners kept "rules" underneath.
- T6: Runs at once shows per runner on its General tab, and the Runs page and run detail slot counts come from the default runner's size. Reason: the smallest change, it matches the architecture call that derived concurrency reads the default runner, and existing one-runner projects see today's numbers; runner-aware slot counts are a follow-up if they confuse.
- T7: not asked; it was handed off to the business area, and its answer was later replaced by T9. Reason: the business area had already made the call on run detail.
- T8: the setup warning banner names the first runner in a warning state, default first then by name, counting only runners in use (the default or one a spawner picks), and links to its Setup script tab; the runner list carries each runner's setup state. Reason: any runner a spawner uses can break that spawner's runs, so the default alone would hide failures, one line per runner would make the banner long, and leaving unused runners out stops a spare draft runner from nagging every Desk page.
- T9: the run detail Runner fact shows "<name>, setup v<n>" (frozen name, linked while the runner exists, unlinked once deleted); `RunDto` gains `runner { id | null, name } | null`; no size and no `runs.runner_size` column; recording a run's size is a follow-up issue. Reason: `runs.reserved_*` is cleared when a run ends, so a finished run has no size to show, the requirement adds only `runner_id` and `runner_name` to runs, and a column just to display a size is scope creep.
- T10: Duplicate needs `setup:update` and `secret:update` always, whether or not the source has secrets, and never `project:update`. Reason: the requirement lists duplicate under `setup:update`, `project:update` guards changing a size and a copy repeats a saved size, T3 added `secret:update`, and a fixed rule keeps the UI and the 403 test depending on the role, not on what the source holds.
- T11: `RunnerDto.usage` carries counts only `{ rules, blockingRuns }`; spawner names come from the rules list (with `rule:read`) and the delete 409 detail; the list row and General show "Used by N spawners". Reason: it follows the `AgentDto.usage` precedent, keeps spawner names from a caller with `setup:read` but no `rule:read`, and the requirement asks only for a count on the row and names on the delete refusal.
- T12: the spawner row chip shows whenever the spawner names a runner, even the current default; a spawner on Project default shows none. Reason: under T2 a named runner stays when the default moves, so the chip marks a real difference, and it needs only `RuleDto.runnerId` and `runnerName`, so it works without `setup:read`.
- Gate AR round 1: change the design (option 2). Reason: the gaps below had to be closed before the design was confirmed.
- Gate AR round 1: once a run's runner is deleted, the setup-failed end note keeps its text and offers no action, and the Runner fact shows the frozen name unlinked; while the runner exists the action stays "Open runner <name>". Reason: the frozen name has nothing to open once the runner is gone, and falling back to the default runner would open a runner the run did not use.
- Gate AR round 1: testing must cover BR-52 (General's "Used by N spawners" matches the row and names no spawner) and BR-53 (a spawner naming the new default keeps its chip; Project default has none). Reason: testing stopped at BR-51, so two business rules had no test.
- Gate AR round 1: every area uses one name for the runner's setup state, `RunnerDto.setupState`, holding the raw fields, with the warning worked out in web by today's `setupWarningOf`. Reason: the areas used two names and two shapes for the same data.
- Gate AR round 1: the project-level compat routes write the default runner and their audit entries name that runner, as the runner routes do. Reason: the requirement says "env and script entries name their runner".
- Gate AR round 1: the spec says Runners is built on the Spawners code (#541), which is not on main, so the plan starts after #541 merges, the migrations follow #541's numbers and spawner-side tests go into #541's files. Reason: main (2f27fb6) has no Where form to extend and its migrations end at 0078.
- Gate AR round 2: the audit sentences are settled in architecture's shape: runner sub-resource rows read "… on runner <name>" with the name in bold, the size row reads "changed the size of runner <name>" with today's projects tail, compat rows read like runner-route rows, old project-target rows read as today, and runner rows keep ui-ux's nouns. Reason: today's `describeAction` puts the label straight after the noun, so a runner env row would read "updated environment variable <runner name>", and the size row named no runner, against the requirement.
- Gate AR round 2: testing traces BR-54 by its id (the `audit-changes.int.test.ts` compat case) and adds an audit map/describeAction unit for the new sentences. Reason: testing still listed BR-1 to BR-53, and the new sentences had no unit.
- Gate AR round 2: a run from before the upgrade that failed in setup keeps today's action, relabelled "Open Runners", which opens the default runner's Setup script tab; business adds the case to BR-50. Reason: such a run has `runner` null, not a deleted runner, and its script was backfilled onto the default runner, so it does not contradict the deleted-runner rule.
- Gate AR round 2: the Runner fact replaces the Setup version fact for runs with a runner, and runs from before the upgrade keep today's Setup version fact. Reason: ui-ux and business now both say so.
- Gate AR round 3: confirm the design with no change (option 1), leaving two picks to the spec writer. Reason: all round 2 changes landed in every area, and the two gaps left were only which test tag and which link target to use.
- Gate AR round 3 (spec writer pick): BR-55 is tagged on the existing unit case "old project-target rows are unchanged" (`describeAction.test.ts`, `map.test.ts`) and the `audit-view.test.ts` old-row label case; no new test. Reason: those cases already prove that old rows read as before.
- Gate AR round 3 (spec writer pick): the pre-upgrade "Open Runners" action links straight to `/desk/runners?tab=script` with no runner id, which opens the default runner's Setup script tab; new code links neither to `/desk/setup` nor to bare `projectPaths().setup`; the `detail.map` unit asserts this target; the `/desk/setup` redirect stays only for old bookmarks, covered by the BR-2 route test. Reason: bare `projectPaths().setup` with no tab opens General, and the old path is only a redirect.
- Spec gap (API naming): the new item paths `/api/runners/:runnerId/env-vars/:name`, `/api/runners/:runnerId/env-secrets/:name` and `/api/runners/:runnerId/setup-script/versions/:version` keep the project routes' params `:name` and `:version`, with the same `EnvName` and version param schemas as `envEntryParams` and `setupVersionParams`, only with `runnerId` where those have `projectId`; the existing project routes are not renamed in this PR, and a §12 wording for natural-key params goes to a follow-up issue. Reason: §12's rule is aimed at a bare `:id`, and `:name` and `:version` are natural keys, not ids; today's env, setup-script and skills routes in `routes.ts` use them, so the compat routes and the runner routes keep one name for the same param; renaming only the new routes would give one resource two param names, and renaming the old routes as well is scope creep beyond #550.
- Spec gap (`DeskSetup.tsx`): ui-ux holds. The Setup script body of `DeskSetup` (the editor, last-test banner, test panel and log, side panel with Plugins and Version history) is extracted into `screens/RunnerSetupScript.tsx`, unchanged in behaviour, and rendered in the runner's Setup script tab; `SETUP_SCRIPT_STARTER` moves with it, since `SetupWorkspace.tsx` imports it; `screens/DeskSetup.tsx` is deleted, with its own frame and Script/Environment tabs, and its exports leave `screens/index.ts`; `o.$org.p.$project.desk.setup.tsx` becomes the redirect only; `deskSetup.test.tsx` moves to a `RunnerSetupScript` test, and the DeskSetup* stories become DeskRunnerScript* (storyIds updated). Reason: once the route is only a redirect, nothing renders `DeskSetup` as a page, and its frame and tabs are replaced by the runner page's General, Environment and Setup script tabs; moving the body out rather than copying it keeps today's script editor in one place and unchanged, as Minh asked in the Spawners run.
- Spec gap (runner-row audit wording): runner rows use today's `requestPhrase` shape, with no article and no "the", the same way agent rows read: "created runner **Large build**", "updated runner **Large build**", "removed runner **Large build**" and "set default runner **Large build**"; Duplicate goes through create, so it reads "created runner **<copy name>**"; this needs `GROUP_NOUN` `runners: 'runner'` and `KEY_NOUN` `'runners.setDefault': 'default runner'`, and no new code path. Reason: `describeAction.ts` puts the noun straight before the label ("created agent X", "set default agent X"), and `remove` maps to "removed"; adding "a" or "the" would take a special case just for runners; Gate AR round 2 kept ui-ux's nouns for these rows, not new sentence shapes.
- Spec gap ("Used by" on General): General shows the same text as the list row, from the same mapper: "Used by 3 spawners", "Used by 1 spawner", and "Not used yet" for zero; "No spawner uses this runner yet." is dropped. Reason: T11 and BR-52 say General's "Used by" matches the list row; one mapper with one string per count keeps them in step, and lets testing's BR-52 component test and e2e check exact text.
- Spec gap (`projects.runner_*` during rollout): it always mirrors the current default runner's size; `PUT /api/runners/:runnerId/size` writes it when that runner is the default; Make default writes it with the new default's size (both columns null when that size is null), in the same transaction that moves the flag, under the project row lock; a non-default runner's size, create, duplicate and delete never write it; N3 gains these cases. Reason: the requirement says `projects.runner_*` is still written for the default runner during rollout; it exists so the previous app version, which still reads that column, sees the size the default runner really has, and if a default size edit, or a change of default, left the column stale, that version would size pods wrongly.
- Spec gap (default-runner delete refusal): the dialog shows "<name> is the default runner" and then BR-16's line "Make another runner the default first, then delete this one." Reason: the headline already says it is the default runner, so "The default runner can't be deleted." only repeats it; BR-16's line also reads like the dialog's other refusals ("Move them to another runner under Where, then delete this one.", "...then delete this runner.").
- Coverage gap R6 (Runners mockup): keep the dialog. New runner opens a "New runner" dialog that asks for the name, then Create runner opens the new runner on General; recorded as Minh's decision, not an Agent call. Reason: the requirement's text says only "New runner: blank, or Duplicate an existing one"; the instant row is drawn only in the mockup (not in the repo, so the decider went by the ui-ux area's reading of it). Names are required and unique, so an instant row would need a made-up name and would leave stray "New runner" rows counting toward the 20-runner cap, and the dialog matches Duplicate's own name dialog.
- Coverage gap R48 (General: name, description, size, make default): Make default goes on the General tab, as the requirement says, the way the agent pane does it today: a checkbox "Use as the project default" in the General form. On the default runner it is checked and disabled, with help "Make another runner the default to change this." Ticking it makes the form dirty; Save changes sends name/description and size as today, then the make-default call, with no confirm. Toast "<name> is now the default runner" when the save made it default, otherwise "Runner saved"; a make-default failure shows the form Banner with the problem title. It needs `setup:update` (read-only without it) and stays allowed above the maximum, with the warning. The pane header keeps only Duplicate and Delete runner. The BR-14, BR-49 and BR-53 component and e2e cases make a runner default through General. The API, the make-default route and the `projects.runner_*` mirroring stay as decided. Reason: the requirement lists make default under General, and today's AgentPane (`components/AgentPane.tsx`, "Use as the project default" checkbox, disabled on the default) already puts the default choice inside the edit form, so this follows both. A header button that saves at once next to a General form with its own Save would also leave it unclear what happens to unsaved General edits.
- Spec gap G7 (BR-58 tests): add the test cases and keep both parts in BR-58. (1) Saved changes stay after a make-default failure: a unit case in `apps/web/src/features/runners/mutations.test.ts` (box ticked, the make-default POST fails with an MSW problem with a title; the name/description and size writes are sent and succeed, then the POST fails; the outcome says the fields were saved and the runner is not the default; no write is undone; the MSW store holds the new name, description and size, with the default flag still on the old default); a General form component case (the form shows the saved name, description and size, not the old values, with the Banner; the box still ticked and Save changes still enabled; no toast); the BR-58 case in `e2e/mock/runners.spec.ts` extended (after the Banner, open another runner and come back, an in-app refetch standing in for the reload because the MSW store is lost on a full page reload in mock mode; the new name shows in the list row and on General, and the Default badge has not moved); no new api int case, since the field writes and make-default are separate requests that each commit on their own. (2) When the first save fails, the default does not change: a unit case in `mutations.test.ts` (a duplicate-name 409 on the name/description write sends no size write and no POST `/api/runners/:runnerId/default`; a 409 `runner_over_maximum` on the size write also sends no default call, and its error goes to `/size/<field>`); a General form component case (with the box ticked, a duplicate name shows the error under Name, a size refusal under its size field, and a problem with no field shows the form Banner; in each case no toast, the box stays ticked and the Default badge does not move); the story DeskRunnerGeneralMakeDefaultSaveError (box ticked, Name field error); a mock e2e case in `runners.spec.ts` (tick the box, type a name another runner already has, press Save changes: the Name error shows, the Default badge stays on the old default, and the runner stays not default after it reloads). All of these are listed under BR-58 in the test table, and the line leaves Open questions. The answer calls the size refusal a 422; the repo and the Architecture section return 409 for it, so the spec says 409. Reason: every behaviour in a business rule needs a test (AGENTS.md Workflow; docs/conventions/testing.md §1), and both parts are what the admin sees when a save half-works; dropping them would leave the save order untested, and the save order is the riskiest part of moving Make default into the form (R48); `features/desk/agent.form.test.ts` already has this pattern for the agent pane (it records the requests sent, checks the set-default call goes last, and maps field errors), so the cases are cheap and stay inside #550.
- Gate P2: approve the next stories in `apps/web/design/next-stories/runners/` as drawn (option 1), with no change to any story, and settle the drawing's spec gaps in the spec: (1) `RunnerDto`, `RuleDto.runnerId`/`runnerName`, `RunDto.runner`, `SetupTestDto.runnerId` and the `runners` audit target go into `@agentdesk/contracts` as the API section says, and the stories switch from the local fixture types in `mocks/dto/runners.ts` to the contract types when they are promoted; (2) Where is drawn on main as `RunnerWhere` plus `RunnerWhereSection` and DeskRulesWhere* stories, and on promotion (after #541 is merged) `RunnerWhereSection` goes into #541's `RuleForm` after Who, the `RuleSentence` runner clause and the `RuleRow` chip are applied to #541's versions, and DeskRulesWhere, DeskRulesWhereProjectDefault, DeskRulesWhereAboveMax, DeskRulesWhereGone and DeskRulesWhereLocked become DeskSpawnerWhere* stories on the Spawners board, with no DeskRulesWhere* story and no Routing rules board change in the product; (4) "Above maximum" is a LabelChip with tone `idle` (the text says it, so it is not colour only), the warning colour comes from the warn Banner on General and the warn InlineStatus under Where, and a `warn` LabelChip tone goes to a follow-up issue; (5) the checkbox follows AgentPane exactly as it is today (ds `Checkbox` with `aria-label` "Use as the project default", help line under the label), "its help tied with aria-describedby" leaves the Accessibility paragraph, and `aria-describedby` on the ds Checkbox goes to a follow-up issue; (7) Test setup / Test again, Save version N and the "Unsaved changes" chip with the meta text move from the old page header into the Setup script tab's head row (the existing `setupDeskHead` row), with labels, order, behaviour and the editor unchanged; (10) the Runners load error uses today's `RouteLoadError` (`components/RouteStates.tsx`: problem title, detail, request ID, Retry) as `DeskMembers` does, "The server did not answer." is only the story's fixture title, the make-default Banner shows the API problem's title ("Large build could not be made the default runner." is only a fixture of it), and "Another runner in this project is called <name>." and the Where save-refused line stay as drawn; (12) the delete block's count-only line reads "Move it to another runner under Where, then delete this one." for one spawner and "Move them …" for more; (15) promote adds the new screen stories to `storyIds` `screenStories`; (16) no toast story, the toasts being covered by the BR-57 component and e2e cases; every other gap (3, 6, 8, 9, 11, 13, 14) is kept as drawn; the "Next stories" line names the folder and its stories. Reason: the drawn components and screens match the spec and the earlier answers (General with the checkbox (R48), the Where states, the delete blocks, the Runner fact and setup-failed note (T9, BR-50, pre-upgrade "Open Runners" to `/desk/runners?tab=script`), the setup warning banner (T8) and Limits without Runner size), and the Setup script editor is today's code with only the actions moved into the tab; the gaps left are about spec wording and how the stories get promoted onto #541, so they are fixed in the spec, and the warn tone and Checkbox `aria-describedby` go to follow-ups because both are ds changes outside #550.
- Spec gap G8 (test fixtures): the tests use the approved drawing's set, the runners in `mocks/dto/runners.ts` as drawn; one fixture file feeds stories, Vitest and mock e2e, so the tests can't use a different set from the stories. "Fakes and fixtures" lists them in API order: Default (the default runner, 2 CPU / 4 GB, used by 5 spawners, one blocking run, script passed), GPU experiments (above the maximum, 12 CPU / 48 GB against the fixture maximum of 8 / 32, script untested), Large build (4 / 8, not above the maximum, used by 1 spawner (r1), script passed), Nightly dependency check (not used, last test failed; the "an unused runner is ignored" banner case that Light triage stood for), Triage (no setup script) and the long-name runner. "Light triage" and "Large build, above the maximum" are dropped everywhere. The BR-14 mock e2e stays on Large build (tick, Save changes, toast "Large build is now the default runner", the badge moves, one Default after the refetch); BR-61 gets its own mock e2e case in `runners.spec.ts` on GPU experiments (made default through General with no confirm, the Default badge moves to it, and the above-maximum warning still shows); BR-11, BR-12 and the BR-61 component case use GPU experiments wherever they need a runner above the maximum; the BR-49 and BR-53 mock cases keep Large build. The local spec keeps its own Default and Large runners, which are made through the API and are not fixtures. Reason: Gate P2 approved the drawing with no change to any story, and the spec says the fixtures are shared by stories, Vitest and mock e2e, so a second set would either change approved stories or break that sharing; the drawing's set also covers more, since an above-maximum runner and a used non-default runner are two fixtures, so BR-14 and BR-61 are each tested on their own instead of hiding inside one case.
- Spec gap G9 (BR-50 after a runner is deleted): "no action" means no runner action. Once the run's runner is deleted (`runner.id` null), the setup-failed end note keeps its text and drops "Open runner <name>" and every other action that targets a runner: no "Open Runners", no default runner, and no setup-test action. It keeps the ticket link today's `setupEndNote` already builds ("Open PR #133" / "Open issue #N"). BR-50, the deleted-runner edge case, the UI copy, flow 12 and the BR-50 targets line say "offers no runner action (no "Open Runners", no default runner); the ticket link stays". The `detail.map` unit, with `runner.id` null, asserts the actions are exactly the ticket link and none targets `/desk/runners`; the `run.spec.ts` mock e2e asserts no runner action shows and the PR link still does; the RunSetupFailedRunnerDeleted story stays as drawn. Reason: Gate AR round 1 took the runner action away because the frozen name has nothing to open and falling back to the default runner would open the wrong runner; the ticket link has nothing to do with the runner, and today's `detail.map.ts` `setupEndNote` adds it on its own, so removing it would be a change outside #550, and the approved story already reads it this way.
- Spec gap G10 (product files): the FILES list and the Folder structure tree name every product file the approved drawing changes, plus the wiring those changes need. Added under `apps/web/src`: `screens/RunDetail.tsx` (`RunDetailLinks.runner` for the Runner fact link; the setup link's doc says "the Runners page, for a run from before the upgrade"), `screens/DeskAgent.tsx` (`onSaveLimits(limits)` with no runner size, and the Limits doc comment; next to `DeskAgentPanels.tsx`), `screens/DeskRules.tsx` (from #541: `RulePane` passes `where` through to `RuleForm`), `screens/DeskRunners.module.css`, `components/RunnerList.module.css`, `RunnerDialog.module.css`, `DeleteRunnerDialog.module.css` and `RunnerWhere.module.css` (each beside its component), `components/index.ts` (exports the new components), `mocks/runDetail.tsx` (the Runner fact on the run-detail fixtures and the setup-failed note in its three shapes), `mocks/types.ts` (`RunDetailData.runner`), `mocks/index.ts` (exports the runner fixtures); because Limits no longer saves a runner size, also `app/routes/o.$org.p.$project.desk.agent.tsx` (no longer reads `project.runnerSize` for Limits or passes a size to save) and `features/desk/agent.form.ts` and `agent.form.test.ts` (`useSaveLimits` saves limits only). `AuditRow.module.css` and `RunnerSizeFields.module.css`, which are the same as today, and the drawing's relative import paths are left out. Reason: the folder tree is what the plan is built from, so a changed file missing from it would be missed in the plan or added without anyone reviewing it; all of these come from changes already approved (Gate P2, BR-28, BR-37/BR-50, Where on #541's form), and per-component CSS Modules are required by `docs/conventions/frontend.md`, so this adds no scope beyond #550.
- Spec gap G11 (`features/desk/agent.route.test.tsx`): move them, don't delete any. Size and Runs at once now live on the runner's General tab, so the "#367" route cases move with them, into a new route test `features/runners/runners.route.test.tsx`, describe "runners route: General size and derived concurrency (#367)"; each case opens `/desk/runners` on a fixture runner's General tab and keeps its TC tag. TC-9.1 to 9.3: Runs at once is a status, not a textbox, and recalculates live from the typed CPU and memory against the fixture maximum (8 / 32), with the same typed values and expected counts as today. #499: a runner whose size is null shows the platform default the API gives, not a fixed 1 core and 2 GB, with the store's platform default set to something other than 1 / 2. TC-3.1: saving a changed size sends exactly one `PUT /api/runners/:runnerId/size` with the size, no `PATCH /api/projects/:projectId` and no `maxConcurrentRuns`, and the store holds the new size. TC-8.1: a size above the maximum gets the 409 `runner_over_maximum` error on its field, the entry kept and aria-invalid, no toast, the stored size unchanged. TC-8.4: a size of 0 is refused inline and nothing is sent. TC-5.1: with `setup:update` and no `project:update`, the size fields are read-only and the maximum and Runs at once are not drawn (the "maximum unknown" state); Save changes stays for name and description and sends no size write. TC-9.4: a project with no limits shows Runs at once 0 with "No limits set yet." on General. These stay in `agent.route.test.tsx`, changed: TC-28.1 (platform capacity not set) moves out of the #367 describe into a Limits case with the same assertion; the line-272 case keeps its assertion (one PATCH with `timeoutSeconds` only) and its line-285 comment becomes "Runs at once is derived: no maxConcurrentRuns, and Limits sends no runnerSize."; the #444 case "an admin keeps the full page: editable runner size, save and the other tabs" drops the runner size part and asserts Capacity, Save limits and the other tabs, and that there is no "CPU (cores)" field on Limits (BR-28 at route level); then the emptied #367 describe is removed. The Folder structure adds `features/runners/runners.route.test.tsx` and says what moves from and stays in `agent.route.test.tsx`; the test table names `agent.route.test.tsx` under BR-28 and `runners.route.test.tsx` under BR-12 and BR-45; the line leaves Open questions. Reason: AGENTS.md and testing.md §1 say never delete a test to get green; these cases prove behaviour that still exists and only moved to General (BR-45, BR-12, N4), and route tests are measured by the web coverage ratchet while e2e is not; TC-28.1 is not about runner size, and the approved drawing keeps that banner on Limits, so it stays.
- Spec gap G12 (`screens/setup.stories.tsx`): no change; it leaves the Folder structure and Open questions. That file holds the setup wizard stories ("Screens/Setup": Setup1 to Setup4, SetupWorkspace, SetupReady), not the DeskSetup* stories; the 33 DeskSetup* exports are in `screens/desk.stories.tsx`, which already carries the DeskSetup* to DeskRunnerScript* rename. The wizard's screens and copy are unchanged, so its stories, the `Screens/Setup` storyIds and the parity entries stay as they are, and promote does not copy the drawing's `setup.stories.tsx` into `apps/web/src`. Reason: the file's only differences from the drawing are the "Next/runners" title and the relative import paths, which G10 already leaves out, and the rename happens in `desk.stories.tsx`; listing an unchanged file as changed would add a plan task with nothing to do, or invite an edit outside #550.
- Gate A (rev 1, hash 22e590014eb2): change it, file naming only. The design, business rules, API, data model, stories and test plan match every answer in `answers.md` (T1 to T12, Gate AR rounds 1 to 3, the spec gaps, R6, R48, G7 to G12 and Gate P2); the spec keeps "rule" naming in the DB and API (`rules.runner_id`, `/api/rules`, `rule:*`), keeps the setup script editor unchanged (moved whole into `RunnerSetupScript.tsx`), includes stories and e2e cases, and adds nothing outside #550. Six naming fixes, nothing else changed: (1) the Folder structure adds `apps/web/src/screens/deskRunners.test.tsx` next to `DeskRunners.tsx`, and every Runners screen, General form, General pane, General tab and pane header test in the test table (BR-5, BR-6, BR-7, BR-9, BR-13, BR-14, BR-43, BR-45, BR-52, BR-56 to BR-61) names it; the `desk.test.tsx` note in the tree and in BR-28 says the #367 cases move there; (2) the Folder structure adds `apps/web/src/features/setup-script/useSetupWarning.test.tsx`, which BR-48 names; (3) RuleRow and RuleSentence cases live in `apps/web/src/components/Composites.test.tsx` (where #541's plan adds its RuleRow cases too): the tree adds it, the `RuleRow.tsx` note no longer says "test", and BR-31, BR-33 and BR-53 name it; (4) BR-28 names the Limits describe in `screens/desk.test.tsx` instead of a `DeskAgentPanels` component test; (5) the `packages/contracts/src/access.ts` line leaves the Folder structure, because `ProjectParam` is defined in `route-access.ts`, already listed, and the ADR-0104 wording stays; (6) BR-34 names `apps/web/src/features/setup/setup.route.test.tsx` (the rule the wizard creates is sent with no `runnerId`, or with `runnerId` null), added to the tree under `features/`. Reason: the Folder structure is what the plan is built from (answers.md G10), so a test named only by a label, or a file that does not exist (`RuleRow.test.tsx`, a DeskAgentPanels test, `ProjectParam` in `access.ts`), would leave the plan with tasks that have no file to write, or a change with no home; each was checked against the code on main and #541's plan, and they add no behaviour, no story and no scope beyond #550.
- Gate C (rev 3, hash 8658d6db010b): change it (option 2). The E2E section is sound (rules match row for row, every e2e rule has cases, BR-26, BR-41, BR-42 and BR-55 have their "Not e2e" lines); the eight open questions settle as below, the "### Open questions" list and every "(Depends on Qn)" tag go, and the rev is bumped. Change 2 rewords the approved BR-11; changes 1, 4 and 8 also edit ## Testing; no change adds a rule or changes a rule's env. (Q1) BR-3 is asserted against the mock scenario `runners-migrated`, one Default runner derived from invoicer-api's pre-upgrade fixtures (4 / 16, 3 variables and 2 secrets, setup v1, every spawner on Project default) as `migratedRunnerFixtures`; "runs start as before" is left to `migrate.int.test.ts` and the worker int case. Reason: a migrated project is today's fixtures run through the backfill, so deriving it from them proves the one-runner view without inventing values that break G8's shared-set rule, and nothing on the mock screens can show how a run starts. (Q2) Below the minimum the field shows today's "Enter a size above 0" (`RUNNER_ZERO`), nothing is sent and the saved size stays; BR-11 names both messages. Reason: the boxes are in cores and GB and round to whole millicores and MiB, so 0 is the value a person can type below the minimum, and BR-11 as written wrongly gave the above-maximum text for it. (Q3) The name error names the stored name ("Another runner in this project is called Large build." when "LARGE BUILD" is typed), falling back to the typed name only if no listed runner matches; BR-8's wording does not change. Reason: the message says another runner is called that, which is only true of the stored name, and the page already holds the runners list to look it up. (Q4) The slot cases use run 62, the idle invoicer-api run, with runner Large build; the MSW store mirrors the default runner's size into the project at the fixture maximum 8 / 32 (2 / 4 and 4 slots at first, 2 after Large build is made default), the Runs page header gets its own case, and the BR-14 `mutations.test.ts` case also asserts the project query is invalidated after make default. Reason: the slot sentence comes from `idleSlotNote` on an idle run and reads `ProjectDto.maxConcurrentRuns`, which MSW held as a fixed 2, so without the mirror the case could not tell the default runner's count from Large build's. (Q5) TC-24.3 stays and reads the setup test pod's own log file. Reason: the setup test Job carries the runner's env (`buildSetupTestJob` passes `projectEnv`, with only the secrets the script names), and `fake-pod.mjs` calls `logEnv` on every fresh start, `RUN_MODE=setup_test` included. (Q6) A run on a runner above a lowered maximum fails at the gate with `run_exceeds_allocation`: Failed, the list note "Failed: run size is larger than this project's maximum", and no Job for the run. Reason: `admit` returns `fail` before any pod is made when the run's size exceeds the project maximum, and `features/runs/map.ts` turns that code into exactly that status note. (Q7) Pod limits are asserted from the fake cluster's `job.json` with the shared `podLimits` helper, and the `E2E_` hash checks read the fake pod log with `podLogLines`. Reason: run detail shows no size (T9), and `resources-runner-size.spec.ts` already proves pod size this way in local e2e, so it is the established screen-free proof. (Q8) TC-36.5 stays in `e2e/local/runners.spec.ts`, and Determinism names Run now as the local stand-in for a schedule firing ("runs start by fake comment or by Run now, never by a schedule firing"); the BR-36 row adds "Run now on a scheduled spawner on Large", and schedule firing stays with `intake.int.test.ts` "runner resolution". Reason: the merged Spawners spec uses Run now in its own local e2e because a wall-clock firing is not deterministic, and BR-36 names Run now, so this covers it without a timer. Placeholders "<user>", "setup v<m>", "setup v<v>" and "<r>" stay as written; each case's Given names where the test reads the value at run time, and no test hard-codes them.

## Open questions

- None.

## E2E requirements

These rules are requirements. Each is what a user can see at the UI (Runners page, spawner form and list, Limits, run detail, project audit page); the feature is done when every case below passes as an e2e spec. Derived from this spec's business rules and answers.md, the workspace env and secrets spec, the workspace setup spec, the spawners spec and the hierarchical resource allocation spec, not from the code.

Mock cases start from the spec's drawn fixtures (## Testing › Fakes and fixtures), signed in as a project admin unless a case names a fixture role. "Drawn runner set" means, in API order: Default (the default, 2 cores · 4 GB, used by 5 spawners, one blocking run, last test passed), GPU experiments (12 cores · 48 GB, above the fixture maximum of 8 cores / 32 GB, not used, untested), Large build (4 cores · 8 GB, used by spawner r1, last test passed), Nightly dependency check (size not set, not used, last test failed), Triage (no setup script) and the long-name runner (passed, changed since); spawner r1 names Large build, r2 names Default, and the rest follow Project default. In mock, "after a reload" is an in-app refetch (open another runner, then come back), because the MSW store is lost on a full page reload (spec ## Testing › Fakes and fixtures, Determinism). Local cases use the serial setup of `e2e/local/runners.spec.ts`: one project with runners Default (the default) and Large of different sizes, different `E2E_` variable values, a secret, and scripts at different versions, all made through the API; runs start by fake comment or by Run now, never by a schedule firing.

Surface: UI (Runners page, spawner form and list, Limits, run detail, project audit page): every change reaches a person through these screens; the API and worker changes show only through them.

### Rules

| Id | Category | Rule | Source |
| -- | -------- | ---- | ------ |
| BR-1 | navigation | When an admin opens Configure in the project nav, they see Runners (not Workspace setup) and it opens /desk/runners with the page title Runners. | spec §Rules |
| BR-2 | navigation | When an admin opens /desk/setup, they land on /desk/runners with the default runner open, on the Environment tab for ?tab=environment and on the Setup script tab otherwise. | spec §Rules; §Lifecycle (redirect) |
| BR-3 | persistence | When an existing project is opened after the upgrade, Runners lists one runner "Default" with the Default badge and the project's previous size, variables, secrets and setup versions, every spawner shows Project default, and runs start as before. | spec §Rules; §Lifecycle (migration) |
| BR-4 | conditional-display | When the Runners page lists a runner, its row shows name, Default badge (default only), size, variable count, secret count, setup version and its use: "Used by N spawners", "Used by 1 spawner", or "Not used yet" for none (followers of Project default counted on the default runner), with no spawner names. | spec §Rules; answers.md T11 |
| BR-5 | conditional-display | When an admin opens a runner, the edit pane shows General, Environment and Setup script tabs. | spec §Rules |
| BR-6 | persistence | When an admin presses New runner, a "New runner" dialog asks for the name; after Create runner the new runner opens on its General tab and shows in the list, also after a reload, with the platform default size, no variables or secrets, and "No setup script" on its Setup script tab (Minh's decision, answers.md Coverage gaps R6). | spec §Rules; answers.md Coverage gaps R6 |
| BR-7 | validation | When a runner is saved with an empty name or one over 64 characters, the admin sees a Name error and nothing is saved. | spec §Rules; §Limits and validation |
| BR-8 | validation | When a runner is saved with a name another runner of the project has (any case), the admin sees a Name error. | spec §Rules; §Limits and validation |
| BR-9 | validation | When a description over 200 characters is entered, the admin sees an error and nothing is saved. | spec §Rules; §Limits and validation |
| BR-10 | limit | When the project has 20 runners, New runner and Duplicate are refused with a limit error. | spec §Rules; §Limits and validation |
| BR-11 | validation | When a runner size below 1 millicore or 1 MiB is saved, the field shows "Enter a size above 0"; when a size above the project maximum is saved, it shows "Runner size is larger than this project's maximum"; in both cases nothing is saved (answers.md Gate C). | spec §Rules; hierarchical-resource spec BR-8; answers.md Gate C |
| BR-12 | conditional-display | When a runner's size is above the project maximum (maximum lowered later), its row shows "Above maximum" and its General tab warns "Runner size is above the project maximum. New runs on this runner will fail until you lower it." | spec §Rules; hierarchical-resource spec BR-31 |
| BR-13 | state-transition | When an admin duplicates a runner, the name is prefilled "<name> copy" and after Duplicate runner a new runner appears with the same size, variables, secret names and the current script as version 1 "Copied from <name>"; secret values are never shown; the source is unchanged. | spec §Rules; §Limits and validation (Duplicate) |
| BR-14 | state-transition | When an admin ticks "Use as the project default" on a runner's General tab and presses Save changes, with no confirm, that runner gets the Default badge and the previous default loses it; exactly one runner has it, also after a reload (answers.md Coverage gaps R48). | spec §Rules; answers.md Coverage gaps R48 |
| BR-15 | state-transition | When an admin presses Delete runner on a deletable runner, a dialog asks first; Keep it changes nothing; Delete runner removes it and its variables and secrets from the list. | spec §Rules; §States |
| BR-16 | state-transition | When an admin tries to delete the default runner, it is refused: "<name> is the default runner", "Make another runner the default first, then delete this one." | spec §Rules; §States |
| BR-17 | state-transition | When an admin presses Delete runner on a runner a spawner picks (On or Off), the refusal names those spawners and says to pick another runner under Where first; the runner stays (copy: UI and Storybook; names come with the refusal, answers.md T11). | spec §Rules; answers.md T11 |
| BR-18 | state-transition | When an admin tries to delete a runner that a run still uses (not final, paused, or a kept session that can be reopened), it is refused and the dialog shows why; the runner stays. | spec §Rules; §States (ADR-0111 §Delete) |
| BR-19 | side-effect | When a runner is deleted, its finished runs still show its name and their setup version in the Runner fact on run detail, with the name no longer a link. | spec §Rules; §Lifecycle |
| BR-20 | persistence | When an admin adds a variable or secret on one runner, it shows on that runner's Environment tab only, also after a reload; today's add, edit, replace and remove behaviour holds per runner. | spec §Rules; workspace-env-secrets spec (flows) |
| BR-21 | limit | When one runner reaches 500 entries or 256 KiB, adding there is refused with the limit error, and adding on another runner still works. | spec §Rules; §Limits and validation; workspace-env-secrets spec BR-16, BR-26 |
| BR-22 | validation | When an admin adds a name already on the same runner, they see "already exists"; the same name on another runner is allowed. | spec §Rules; workspace-env-secrets spec BR-14 |
| BR-23 | persistence | When an admin saves a script version on one runner, that runner's version and history advance and other runners' are unchanged; View and Restore act on that runner's history. | spec §Rules; workspace-setup spec |
| BR-24 | side-effect | When an admin tests setup on a runner, the test runs that runner's editor script with that runner's variables and the secrets that script names; another runner's values are absent. | spec §Rules |
| BR-25 | conditional-display | When a runner's Setup script tab opens, the last-test banner shows that runner's last test. | spec §Rules |
| BR-26 | state-transition | When an admin starts a setup test on one runner while a test runs on another, the earlier test is ended. | spec §Rules; workspace-setup spec §Lifecycle |
| BR-27 | conditional-display | When any runner's Setup script tab is open, the Plugins panel shows the same project plugins with "Same for every runner". | spec §Rules |
| BR-28 | conditional-display | When an admin opens Limits, it shows Capacity and Run lifecycle and no Runner size section. | spec §Rules |
| BR-29 | conditional-display | When an admin opens a spawner form, a fourth section Where ("The runner each run starts on") follows Who, offering Project default first (naming the current default runner) then each runner by name with its size. | spec §Rules; spawners spec |
| BR-30 | conditional-display | When a runner is picked under Where, the admin sees its size, variable count, secret count and setup version, and "Open <name> on Runners" opens that runner on the Runners page. | spec §Rules |
| BR-31 | calculation | When Where changes, the summary sentence ends "…on runner <name>" for a picked runner and "…on the project default runner" for Project default (copy: UI and Storybook). | spec §Rules |
| BR-32 | conditional-display | When the picked runner is above the project maximum, Where warns that runs from this spawner will fail until it is made smaller, and Save still works. | spec §Rules |
| BR-33 | conditional-display | When a spawner names a runner, its list row shows a runner chip with the runner name, also while that runner is the project default; a spawner on Project default shows none. | spec §Rules; answers.md T12 |
| BR-34 | conditional-display | When the setup wizard reaches its spawner step, it has no Where, and the spawner it creates uses Project default. | spec §Rules |
| BR-35 | permission | When a person who can edit spawners but cannot read runners opens the form, Where is locked with a line saying the spawner keeps its runner, and a save keeps the runner. (Fixture role, env BR-29 precedent.) | spec §Rules; workspace-env-secrets spec BR-29 (fixture role) |
| BR-36 | side-effect | When a spawner on runner X fires (command, schedule or Run now), the run's pod gets X's size, X's variables and secrets and X's latest saved script version, and none of another runner's. | spec §Rules; §States (Run) |
| BR-37 | conditional-display | When a run that started after the upgrade is opened, run detail shows a Runner fact "<name>, setup v<n>" with the runner it started on and its setup version, in place of today's Setup version fact (the version shows once), no size, and the name opens that runner's Setup script tab; a run from before the upgrade shows no Runner fact and today's Setup version fact. | spec §Rules |
| BR-38 | state-transition | When a runner's size or script changes after a run started, that run and its resumes keep the old size and script; a resume gets the runner's current variables and secrets. | spec §Rules; §States (Run) |
| BR-39 | persistence | When a runner is renamed, past runs keep the old name and spawners show the new one. | spec §Rules; §Edge cases |
| BR-40 | permission | When a member or viewer opens /desk/runners, they see no Runners nav and the Forbidden page; the runner routes answer 403. | spec §Rules; §Tenancy and permission |
| BR-41 | permission | When an admin of another project or org requests a runner, it is not found; a spawner cannot be saved with another project's runner. | spec §Rules; §Tenancy and permission (ADR-0104 §Guard order) |
| BR-42 | side-effect | When a runner is created, changed or deleted, or its entries, script, size or a setup test change, the project audit page shows an entry naming the runner in bold: "<past> an environment variable on runner <name>", "<past> a secret on runner <name>", "updated the setup script on runner <name>", "started a setup test on runner <name>", "changed the size of runner <name> for <project>", and for the runner itself "created runner <name>", "updated runner <name>", "removed runner <name>", "set default runner <name>" (a duplicate reads "created runner <copy name>"); the entry still names the runner after it is deleted; never a secret value or script text. | spec §Rules; §Lifecycle (Audit) |
| BR-43 | feedback-state | When the Runners page loads or fails to load, it shows a loading state, and an error state with retry (AGENTS.md rule 10). | spec §Rules (AGENTS.md rule 10) |
| BR-44 | validation | When a spawner is saved with a runner deleted since the form opened, the admin sees a Where error and nothing is saved. | spec §Rules; §Edge cases |
| BR-45 | calculation | When an admin opens a runner's General tab, Runs at once beside its size is worked out from that runner's size and the project maximum; changing the size field updates it. | spec §Rules; hierarchical-resource spec BR-9 |
| BR-46 | calculation | When the project has several runners, the Runs page and run detail slot texts ("It holds one of your N slots") use the default runner's size; making another runner default changes N to match it. | spec §Rules; §Lifecycle |
| BR-47 | conditional-display | When an admin opens a runner's Setup script tab, it says "Setup tests run at the platform default size", and a setup test on a runner of any size runs at that size. | spec §Rules; §Edge cases |
| BR-48 | conditional-display | When a runner in use (the default, or one a spawner picks) has a failed, changed or untested setup script, Desk pages show the setup warning banner naming that runner and linking to its Setup script tab; with several, the first of them (default first, then by name); a runner that is neither the default nor picked by a spawner never raises it. | spec §Rules; §Lifecycle (setup warning) |
| BR-49 | state-transition | When a runner other than the default is made the default through its General tab, the next run of a spawner on Project default starts on the new default, its Where line names the new default, and the Used by count moves to it; runs already started keep their runner. | spec §Rules |
| BR-50 | navigation | When a run failed in setup, its end note offers "Open runner <name>", which opens that runner's Setup script tab; once that runner is deleted the note keeps its text and offers no runner action (no "Open Runners", no default runner); the ticket link stays ("Open PR #N" / "Open issue #N"), and the Runner fact shows the name unlinked; a run from before the upgrade (no runner recorded) that failed in setup keeps today's action, relabelled "Open Runners", which opens the default runner's Setup script tab. | spec §Rules |
| BR-51 | state-transition | When a duplicate cannot copy every secret, no runner is created, the admin sees an error, and the list is unchanged. | spec §Rules; §Edge cases |
| BR-52 | conditional-display | When an admin opens a runner's General tab, it shows the same use text as its list row ("Used by N spawners", "Used by 1 spawner", or "Not used yet" for none) and no spawner names (answers.md T11, Spec gaps). | spec §Rules; answers.md T11, Spec gaps |
| BR-53 | state-transition | When an admin makes a runner the default through its General tab, a spawner that names that runner keeps its runner chip, and a spawner on Project default still shows none (answers.md T12). | spec §Rules; answers.md T12 |
| BR-54 | side-effect | When the runner size, a variable or secret, or the setup script is changed, or a setup test started, through the project-level settings (the setup wizard's runner size and Prepare workspace steps, or an older client), the change lands on the default runner and the project audit page shows an entry naming the default runner that reads the same as the runner-route entry for that change (BR-42 sentences), never a secret value or script text (answers.md Gate AR, Gate AR (round 2)). | spec §Rules; answers.md Gate AR, Gate AR (round 2) |
| BR-55 | conditional-display | When the project audit page shows entries written before the upgrade (project target, such as a runner size, variable or setup script change), they read exactly as they did before the upgrade (answers.md Gate AR (round 2)). | spec §Rules; answers.md Gate AR (round 2) |
| BR-56 | conditional-display | When an admin opens the default runner's General tab, "Use as the project default" is checked and disabled with the help "Make another runner the default to change this."; on any other runner it is unchecked and can be ticked, and ticking it makes the form dirty so Save changes is enabled (answers.md Coverage gaps R48). | spec §Rules; answers.md Coverage gaps R48 |
| BR-57 | feedback-state | When Save changes on General succeeds, the admin sees the toast "<name> is now the default runner" if that save made the runner default, and "Runner saved" otherwise (answers.md Coverage gaps R48). | spec §Rules; answers.md Coverage gaps R48 |
| BR-58 | feedback-state | When Save changes on General saves the name, description and size but making the runner default fails, the General form shows a Banner with the problem's title, the saved changes stay after a reload, and the runner is not the default; when the first save fails, the field or form error shows and the default does not change (answers.md Coverage gaps R48). | spec §Rules; answers.md Coverage gaps R48, Spec gap G7 |
| BR-59 | conditional-display | When an admin opens a runner, the pane header offers Duplicate and Delete runner and no Make default action (answers.md Coverage gaps R48). | spec §Rules; answers.md Coverage gaps R48 |
| BR-60 | permission | When a person who can read runners but lacks `setup:update` opens a runner's General tab, the form, "Use as the project default" included, is read-only (fixture role, env BR-29 precedent; answers.md Coverage gaps R48). | spec §Rules; answers.md Coverage gaps R48; workspace-env-secrets spec BR-29 (fixture role) |
| BR-61 | state-transition | When a runner above the project maximum is made the default through General, the save succeeds, it gets the Default badge, and the above-maximum warning still shows (answers.md Coverage gaps R48). | spec §Rules; answers.md Coverage gaps R48 |

### Test cases

#### BR-1: Runners in Configure

| Case   | Type     | Env  | Given | Steps | Expected |
| ------ | -------- | ---- | ----- | ----- | -------- |
| TC-1.1 | positive | mock | Admin, drawn runner set, on any Desk page of the project. | 1. Open Configure in the project nav. | Configure lists "Runners"; it lists no "Workspace setup". |
| TC-1.2 | positive | mock | Admin, drawn runner set, on any Desk page of the project. | 1. Open Configure in the project nav. 2. Click "Runners". | The URL is the project's /desk/runners; the page title (h1) reads "Runners". |
| TC-1.3 | positive | mock | Admin, drawn runner set. | 1. Open the project's /desk/runners directly. | The page title reads "Runners"; the "Runners list" region lists the runners with Default first; the Default runner is open on its General tab (spec UI flow 1). |

#### BR-2: /desk/setup lands on Runners

| Case   | Type     | Env  | Given | Steps | Expected |
| ------ | -------- | ---- | ----- | ----- | -------- |
| TC-2.1 | positive | mock | Admin, drawn runner set. | 1. Open the project's /desk/setup?tab=environment. | The URL is /desk/runners with tab=environment; the pane's h2 is "Default"; the "Environment" tab is selected. |
| TC-2.2 | positive | mock | Admin, drawn runner set. | 1. Open the project's /desk/setup with no query. | The URL is /desk/runners; the pane's h2 is "Default"; the "Setup script" tab is selected. |
| TC-2.3 | boundary | mock | Admin, drawn runner set. | 1. Open the project's /desk/setup?tab=script. | The URL is /desk/runners; the pane's h2 is "Default"; the "Setup script" tab is selected. |
| TC-2.4 | negative | mock | Admin, drawn runner set. | 1. Open the project's /desk/setup?tab=foo. | The URL is /desk/runners; the pane's h2 is "Default"; the "Setup script" tab is selected (any value other than environment). |

#### BR-3: Upgraded project has one Default runner

| Case   | Type        | Env  | Given | Steps | Expected |
| ------ | ----------- | ---- | ----- | ----- | -------- |
| TC-3.1 | positive    | mock | Admin; mock scenario `runners-migrated`, seeded in sessionStorage before the first load (the `mocks/msw/plugins.ts` pattern). In it invoicer-api has one runner, Default, built from today's pre-upgrade fixtures the way 0082 backfills them: size 4 cores / 16 GB (the project's `runnerSize`), the entries of `environmentFixtures` (DB_HOST, LOG_LEVEL, REGION; secrets NPM_TOKEN, SENTRY_DSN), setup script version 1 of `setupScriptFixtures` (note "Restore .NET tools before restore"), and every rule with `runnerId` null. | 1. Open Configure > Runners. | The list has exactly one row, "Default", with the "Default" chip, "4 cores · 16 GB" and "3 variables · 2 secrets · setup v1". |
| TC-3.2 | positive | mock | As TC-3.1. | 1. Open Configure > Runners. 2. Open the "Environment" tab of Default. | "Environment variables" lists DB_HOST "db.internal.example.com", LOG_LEVEL "info" and REGION "eu-west-1"; "Secrets" lists NPM_TOKEN and SENTRY_DSN by name, with values masked. |
| TC-3.3 | positive | mock | As TC-3.1. | 1. Open Configure > Runners. 2. Open the "Setup script" tab of Default. | The version history lists only version 1 ("Restore .NET tools before restore"), and the editor holds its script. |
| TC-3.4 | positive    | mock | As TC-3.1. | 1. Open the Spawners page. 2. Open each spawner. | No spawner row shows a runner chip; in each spawner's Where, "Project default" is picked and reads "Follows whichever runner is the default. Now: Default." |

Not e2e: runs start as before; proved by `migrate.int.test.ts` and the worker int case 'a run on a migrated project gets the same size, setup version and env as before'.

#### BR-4: Runner row content

| Case   | Type     | Env  | Given | Steps | Expected |
| ------ | -------- | ---- | ----- | ----- | -------- |
| TC-4.1 | positive | mock | Admin, drawn runner set. | 1. Open Configure > Runners. 2. Read the Default row. | The row shows "Default", the "Default" chip, "2 cores · 4 GB", a counts line "<n> variables · <n> secrets · setup v<n>" whose numbers match Default's Environment tab and current setup version, and "Used by 5 spawners". |
| TC-4.2 | positive | mock | Admin, drawn runner set. | 1. Open Configure > Runners. 2. Read the Large build row. | The row shows "Large build", "4 cores · 8 GB" and "Used by 1 spawner"; it has no "Default" chip. |
| TC-4.3 | boundary | mock | Admin, drawn runner set. | 1. Open Configure > Runners. 2. Read the Nightly dependency check row. | The row shows "Not used yet". |
| TC-4.4 | positive | mock | Admin, drawn runner set. | 1. Open Configure > Runners. 2. Read the Triage row. | The counts line ends "· no setup script". |
| TC-4.5 | negative | mock | Admin, drawn runner set; the Spawners page shows the names of r1 and r2. | 1. Open Configure > Runners. 2. Read every row. | No row shows the name of any spawner (neither r1's nor r2's); the use text is a count only. |
| TC-4.6 | positive | mock | Admin, drawn runner set. | 1. Open Configure > Runners. 2. Make Triage used by pointing a Project-default spawner's Where at it (Spawners page, Save changes). 3. Open Configure > Runners. | The Default row reads "Used by 4 spawners" and the Triage row "Used by 1 spawner": a Project-default follower counts on the default runner until it names another runner. |

#### BR-5: Runner pane tabs

| Case   | Type     | Env  | Given | Steps | Expected |
| ------ | -------- | ---- | ----- | ----- | -------- |
| TC-5.1 | positive | mock | Admin, drawn runner set. | 1. Open Configure > Runners. 2. Click the Large build row. | The pane's h2 is "Large build"; the tab strip "Runner sections" holds "General", "Environment" and "Setup script", in that order; "General" is selected. |
| TC-5.2 | positive | mock | Admin, drawn runner set. | 1. Open Configure > Runners (Default open). | The tab strip "Runner sections" holds "General", "Environment" and "Setup script". |

#### BR-6: New runner

| Case   | Type        | Env  | Given | Steps | Expected |
| ------ | ----------- | ---- | ----- | ----- | -------- |
| TC-6.1 | positive    | mock | Admin, drawn runner set. | 1. Open Configure > Runners. 2. Press "New runner". | A dialog titled "New runner" opens with one field, Name (help "Shown under Where on each spawner and on every run it starts."), and the buttons "Cancel" and "Create runner". |
| TC-6.2 | positive    | mock | Admin, drawn runner set. Data: name "Nightly build". | 1. Press "New runner". 2. Fill Name with "Nightly build". 3. Press "Create runner". | The dialog closes; the pane's h2 is "Nightly build", focused, on the "General" tab; the list has a row "Nightly build" with "Not used yet". |
| TC-6.3 | positive | mock | As TC-6.2, after Create runner. | 1. Read General. 2. Open the "Environment" tab. 3. Open the "Setup script" tab. | General shows the platform default size (the project's platform default, not a typed size); Environment shows the empty texts "No environment variables yet. Add one to pass a setting to every run." and "No secrets yet. Add one for the tokens and passwords your setup or agent needs."; Setup script shows "No setup script: runs on this runner start the agent right after cloning." |
| TC-6.4 | positive | mock | As TC-6.2, after Create runner. | 1. Click the Triage row. 2. Click the "Nightly build" row. | "Nightly build" is still in the list and opens with the same platform default size, no variables or secrets and no setup script. |
| TC-6.5 | negative    | mock | Admin, drawn runner set. | 1. Press "New runner". 2. Fill Name with "Nightly build". 3. Press "Cancel". | The dialog closes; the list has no "Nightly build" row and the same runners as before. |

#### BR-7: Name required, at most 64 characters

| Case   | Type     | Env  | Given | Steps | Expected |
| ------ | -------- | ---- | ----- | ----- | -------- |
| TC-7.1 | negative | mock | Admin, drawn runner set. Data: name empty. | 1. Press "New runner". 2. Leave Name empty. 3. Press "Create runner". | Name shows "Give the runner a name."; the dialog stays open; no runner is added to the list. |
| TC-7.2 | boundary | mock | Admin, drawn runner set. Data: name of 3 spaces. | 1. Press "New runner". 2. Fill Name with 3 spaces. 3. Press "Create runner". | Name shows "Give the runner a name." (the name is trimmed); no runner is added. |
| TC-7.3 | boundary | mock | Admin, drawn runner set. Data: name of 65 characters ("a" × 65). | 1. Press "New runner". 2. Fill Name with the 65-character value. 3. Press "Create runner". | Name shows "Use 64 characters or fewer."; no runner is added. |
| TC-7.4 | boundary | mock | Admin, drawn runner set. Data: name of 64 characters ("b" × 64). | 1. Press "New runner". 2. Fill Name with the 64-character value. 3. Press "Create runner". | The runner opens on General with that name as its h2; the list has its row. |
| TC-7.5 | boundary | mock | Admin, drawn runner set. Data: name "x". | 1. Press "New runner". 2. Fill Name with "x". 3. Press "Create runner". | The runner "x" opens on General and is in the list. |
| TC-7.6 | negative | mock | Admin, drawn runner set; Triage open on General. | 1. Clear Name. 2. Press "Save changes". 3. Click the Large build row, then the Triage row. | After step 2 Name shows "Give the runner a name." and no "Runner saved" toast shows; after step 3 the row and h2 still read "Triage". |
| TC-7.7 | boundary | mock | Admin, drawn runner set; Triage open on General. Data: name of 65 characters ("c" × 65). | 1. Fill Name with the 65-character value. 2. Press "Save changes". 3. Click the Large build row, then the Triage row. | After step 2 Name shows "Use 64 characters or fewer." and no toast shows; after step 3 the runner is still "Triage". |

#### BR-8: Name unique in the project, any case

| Case   | Type     | Env  | Given | Steps | Expected |
| ------ | -------- | ---- | ----- | ----- | -------- |
| TC-8.1 | negative | mock | Admin, drawn runner set. | 1. Press "New runner". 2. Fill Name with "Large build". 3. Press "Create runner". | Name shows "Another runner in this project is called Large build."; the dialog stays open; the list has one "Large build" row. |
| TC-8.2 | negative | mock | Admin, drawn runner set. | 1. Press "New runner". 2. Fill Name with "LARGE BUILD". 3. Press "Create runner". | Name shows "Another runner in this project is called Large build." (the stored name, not the typed "LARGE BUILD"); the dialog stays open; no runner is added. |
| TC-8.3 | negative | mock | Admin, drawn runner set; Triage open on General. | 1. Fill Name with "Default". 2. Press "Save changes". 3. Click the Large build row, then the Triage row. | After step 2 Name shows "Another runner in this project is called Default." and no toast shows; after step 3 the runner is still "Triage". |
| TC-8.4 | negative | mock | Admin, drawn runner set; Large build open. | 1. Press "Duplicate". 2. Replace the prefilled name with "Triage". 3. Press "Duplicate runner". | Name shows "Another runner in this project is called Triage."; no runner is added. |
| TC-8.5 | positive | mock | Admin, drawn runner set; Triage open on General. | 1. Fill Name with "Triage nightly". 2. Press "Save changes". | The toast "Runner saved" shows; the row and h2 read "Triage nightly". |

#### BR-9: Description at most 200 characters

| Case   | Type     | Env  | Given | Steps | Expected |
| ------ | -------- | ---- | ----- | ----- | -------- |
| TC-9.1 | boundary | mock | Admin, drawn runner set; Triage open on General. Data: description of 201 characters ("d" × 201). | 1. Fill Description with the 201-character value. 2. Press "Save changes". 3. Click the Large build row, then the Triage row. | After step 2 Description shows "Use 200 characters or fewer." and no toast shows; after step 3 Description holds Triage's previous description. |
| TC-9.2 | boundary | mock | Admin, drawn runner set; Triage open on General. Data: description of 200 characters ("e" × 200). | 1. Fill Description with the 200-character value. 2. Press "Save changes". 3. Click the Large build row, then the Triage row. | The toast "Runner saved" shows; after step 3 Description holds the 200-character value. |
| TC-9.3 | positive | mock | Admin, drawn runner set; Triage open on General with a description. | 1. Clear Description. 2. Press "Save changes". | The toast "Runner saved" shows (Description is optional). |

#### BR-10: At most 20 runners

| Case    | Type     | Env  | Given | Steps | Expected |
| ------- | -------- | ---- | ----- | ----- | -------- |
| TC-10.1 | boundary | mock | Admin; the project has 19 runners (drawn set plus runners made with New runner). | 1. Press "New runner". 2. Fill Name with "Runner 20". 3. Press "Create runner". | "Runner 20" opens on General; the list has 20 rows. |
| TC-10.2 | boundary | mock | Admin; the project has 20 runners. | 1. Press "New runner". | "New runner" is shown; the dialog shows "This project has 20 runners, the most it can have. Delete one to add another." and has no "Create runner" button. |
| TC-10.3 | boundary | mock | Admin; the project has 20 runners; Large build open. | 1. Press "Duplicate". | "Duplicate" is shown; the dialog shows "This project has 20 runners, the most it can have. Delete one to add another." and has no "Duplicate runner" button. |
| TC-10.4 | negative | mock | Admin; the list shows 19 runners; the MSW create handler answers the cap 409 (another admin took the 20th slot). | 1. Press "New runner". 2. Fill Name with "Late runner". 3. Press "Create runner". | The dialog shows "This project has 20 runners, the most it can have. Delete one to add another."; no "Late runner" row is added. |

#### BR-11: Size within 1 millicore / 1 MiB and the project maximum

| Case    | Type     | Env  | Given | Steps | Expected |
| ------- | -------- | ---- | ----- | ----- | -------- |
| TC-11.1 | boundary | mock | Admin, drawn runner set (maximum 8 cores / 32 GB); GPU experiments open on General showing 12 CPU / 48 GB. | 1. Fill CPU with 9. 2. Press "Save changes". 3. Click the Large build row, then the GPU experiments row. | After step 2 the CPU field shows "Runner size is larger than this project's maximum" and no "Runner saved" toast shows; after step 3 the row still reads "12 cores · 48 GB". |
| TC-11.2 | boundary | mock | Admin, drawn runner set; Large build open on General (4 / 8). | 1. Fill Memory with 33 (GB). 2. Press "Save changes". 3. Click the Triage row, then the Large build row. | After step 2 the memory field shows "Runner size is larger than this project's maximum" and no toast shows; after step 3 the row still reads "4 cores · 8 GB". |
| TC-11.3 | boundary | mock | Admin, drawn runner set; Large build open on General. | 1. Fill CPU with 8 and Memory with 32. 2. Press "Save changes". | The toast "Runner saved" shows; the row reads "8 cores · 32 GB". |
| TC-11.4 | boundary | mock | Admin, drawn runner set; Large build open on General. | 1. Fill CPU with 0. 2. Press "Save changes". 3. Click the Triage row, then the Large build row. | After step 2 the CPU field shows "Enter a size above 0", no toast shows and no size request is sent; after step 3 the row still reads "4 cores · 8 GB". |
| TC-11.5 | boundary | mock | Admin, drawn runner set; Large build open on General. | 1. Fill Memory with 0. 2. Press "Save changes". 3. Click the Triage row, then the Large build row. | After step 2 the memory field shows "Enter a size above 0" and no toast shows; after step 3 the row still reads "4 cores · 8 GB". |

#### BR-12: Above maximum shown

| Case    | Type     | Env  | Given | Steps | Expected |
| ------- | -------- | ---- | ----- | ----- | -------- |
| TC-12.1 | positive | mock | Admin, drawn runner set (GPU experiments 12 / 48 against maximum 8 / 32). | 1. Open Configure > Runners. | The GPU experiments row shows the "Above maximum" chip. |
| TC-12.2 | positive | mock | Admin, drawn runner set. | 1. Click the GPU experiments row. | General warns "Runner size is above the project maximum. New runs on this runner will fail until you lower it."; the pane header shows the "Above maximum" chip beside the h2. |
| TC-12.3 | negative | mock | Admin, drawn runner set. | 1. Click the Large build row. | Neither the Large build row nor its pane shows "Above maximum"; General shows no above-maximum warning. |
| TC-12.4 | state    | mock | Admin, drawn runner set; GPU experiments open on General. | 1. Fill CPU with 8 and Memory with 32. 2. Press "Save changes". | The toast "Runner saved" shows; the row and pane no longer show "Above maximum"; the warning is gone. |

#### BR-13: Duplicate

| Case    | Type       | Env   | Given | Steps | Expected |
| ------- | ---------- | ----- | ----- | ----- | -------- |
| TC-13.1 | positive   | mock  | Admin, drawn runner set; Large build open. | 1. Press "Duplicate". | A dialog titled "Duplicate Large build" opens; Name is prefilled "Large build copy"; it shows "Copies its size, variables, secrets and setup script (as version 1). Secret values are copied on the server and never shown."; buttons "Cancel" and "Duplicate runner". |
| TC-13.2 | state      | mock  | Admin, drawn runner set; note Large build's variable and secret counts. | 1. Open Large build. 2. Press "Duplicate". 3. Press "Duplicate runner". | "Large build copy" opens on General; its row reads "4 cores · 8 GB", the same variable and secret counts as Large build and "setup v1". |
| TC-13.3 | state      | mock  | As TC-13.2, after Duplicate runner. | 1. Open the "Environment" tab of Large build copy. | The variables list has the same names and values as Large build's; the secrets list has the same names, each value masked; no secret value shows anywhere on the page. |
| TC-13.4 | state      | mock  | As TC-13.2, after Duplicate runner. | 1. Open the "Setup script" tab of Large build copy. | The version history has only version 1, with the note "Copied from Large build"; the editor holds Large build's current script. |
| TC-13.5 | state      | mock  | As TC-13.2, after Duplicate runner. | 1. Click the Large build row. | Large build still reads "4 cores · 8 GB", the same counts and setup version as before, and "Used by 1 spawner". |
| TC-13.6 | negative   | mock  | Admin, drawn runner set; Large build open. | 1. Press "Duplicate". 2. Press "Cancel". | No runner is added; the list is unchanged. |
| TC-13.7 | permission | mock  | Fixture role with `setup:update` and without `secret:update`. | 1. Open Configure > Runners. 2. Click the Large build row. | The pane header offers no "Duplicate". |
| TC-13.8 | positive | local | Local serial setup; Large has a secret. | 1. Open Large and press "Duplicate". 2. Press "Duplicate runner" (name "Large copy"). 3. On the Spawners page, point a command spawner's Where at "Large copy" and save. 4. Start a run of that spawner by fake comment. 5. Read the run's pod log. | The run's pod log, read with `podLogLines` (as `project-env-runs.spec.ts` does), holds the `E2E_` hash line of the secret with the same hash as the `E2E_` hash line of that secret in the pod log of a run on Large, read the same way: the copied secret reached the run. |

#### BR-14: Make default through General

| Case    | Type        | Env   | Given | Steps | Expected |
| ------- | ----------- | ----- | ----- | ----- | -------- |
| TC-14.1 | state       | mock  | Admin, drawn runner set; Large build open on General. | 1. Tick "Use as the project default". 2. Press "Save changes". | No confirm dialog opens; the Large build row shows the "Default" chip; the Default row no longer shows it. |
| TC-14.2 | state       | mock  | As TC-14.1, after Save changes. | 1. Click the Triage row, then the Large build row. | Exactly one row in the list shows the "Default" chip, Large build's. |
| TC-14.3 | state       | mock  | As TC-14.1, after Save changes. | 1. Click the Default row. | Default's "Use as the project default" is unchecked and can be ticked. |
| TC-14.4 | negative    | mock  | Admin, drawn runner set; Large build open on General. | 1. Change Description to "Builds". 2. Press "Save changes" without ticking the box. | The "Default" chip stays on the Default row; Large build has none. |
| TC-14.5 | state       | local | Local serial setup (Default is the default). | 1. Open Large on General. 2. Tick "Use as the project default". 3. Press "Save changes". 4. Reload the page. | Large shows the "Default" chip; Default does not; exactly one runner has it. |

#### BR-15: Delete a deletable runner

| Case    | Type  | Env  | Given | Steps | Expected |
| ------- | ----- | ---- | ----- | ----- | -------- |
| TC-15.1 | state | mock | Admin, drawn runner set; Triage open. | 1. Press "Delete runner". | A dialog asks "Delete the runner Triage?" with "Its variables, secrets and setup script go with it. Runs it started keep its name." and the buttons "Keep it" and "Delete runner". |
| TC-15.2 | negative | mock | As TC-15.1, dialog open. | 1. Press "Keep it". | The dialog closes; Triage is still in the list and open. |
| TC-15.3 | state | mock | As TC-15.1, dialog open. | 1. Press "Delete runner". 2. Click the Large build row, then the Default row. | The Triage row is gone; the Default runner opens (h2 "Default"); after step 2 the list still has no Triage. |

#### BR-16: Default runner cannot be deleted

| Case    | Type     | Env  | Given | Steps | Expected |
| ------- | -------- | ---- | ----- | ----- | -------- |
| TC-16.1 | negative | mock | Admin, drawn runner set; Default open. | 1. Press "Delete runner". | The dialog "Delete the runner Default?" shows "Default is the default runner" and "Make another runner the default first, then delete this one."; its only button is "Close"; it has no "Delete runner" button. |
| TC-16.2 | negative | mock | As TC-16.1, dialog open. | 1. Press "Close". | Default is still in the list with the "Default" chip. |

#### BR-17: Runner picked by a spawner cannot be deleted

| Case    | Type     | Env  | Given | Steps | Expected |
| ------- | -------- | ---- | ----- | ----- | -------- |
| TC-17.1 | negative | mock | Admin (has `rule:read`), drawn runner set; spawner r1 (On) names Large build. | 1. Open Large build. 2. Press "Delete runner". | The dialog shows "A spawner uses this runner" and a line that names r1 and says to move it to another runner under Where, then delete this one; its only button is "Close". |
| TC-17.2 | negative | mock | Admin, drawn runner set; r1 turned Off on the Spawners page. | 1. Open Large build. 2. Press "Delete runner". | The dialog still refuses with "A spawner uses this runner" naming r1; only "Close". |
| TC-17.3 | negative | mock | As TC-17.1, dialog open. | 1. Press "Close". | Large build is still in the list with "Used by 1 spawner". |
| TC-17.4 | negative | mock | Admin, drawn runner set; MSW delete answers 409 "picked by spawners" with spawner names in its detail for Triage (a spawner picked it after the list loaded). | 1. Open Triage. 2. Press "Delete runner". 3. Press "Delete runner" in the dialog. | The dialog shows the server's title and detail, naming the spawners; its only button is "Close"; Triage stays in the list. |

#### BR-18: Runner with a run still going cannot be deleted

| Case    | Type     | Env  | Given | Steps | Expected |
| ------- | -------- | ---- | ----- | ----- | -------- |
| TC-18.1 | negative | mock | Admin; mock scenario where Triage, not the default and picked by no spawner, has a blocking run (a run not final, paused or with a reopenable kept session). | 1. Open Triage. 2. Press "Delete runner". | The dialog shows "Triage has runs still going" and "Wait for them to finish, or stop them, then delete this runner."; its only button is "Close". |
| TC-18.2 | negative | mock | Admin, drawn runner set; MSW delete answers 409 "run still going" for Triage (a run started after the list loaded). | 1. Open Triage. 2. Press "Delete runner". 3. Press "Delete runner" in the dialog. | The dialog shows the server's title and detail; its only button is "Close"; after closing, Triage is still in the list. |

#### BR-19: Deleted runner's finished runs keep its name

| Case    | Type        | Env   | Given | Steps | Expected |
| ------- | ----------- | ----- | ----- | ----- | -------- |
| TC-19.1 | positive | local | Local serial setup; runner "Spare" made through the API with a setup script (version 1); a command spawner on Spare. | 1. Start a run of that spawner by fake comment and wait until it ends. 2. Point the spawner's Where at Project default and save. 3. On Runners, delete Spare. 4. Open the run's detail. | The side panel's "Runner" fact reads "Spare, setup v1"; "Spare" is plain text, not a link. |

#### BR-20: Variables and secrets per runner

| Case    | Type        | Env  | Given | Steps | Expected |
| ------- | ----------- | ---- | ----- | ----- | -------- |
| TC-20.1 | positive | mock | Admin, drawn runner set; Large build open on "Environment". Data: E2E_ONLY_LARGE = "1". | 1. Press "Add variable". 2. Fill Name and Value. 3. Press "Add variable". 4. Click the Triage row, then the Large build row, and open "Environment". | The toast "Added E2E_ONLY_LARGE" shows; after step 4 Large build's variables list has E2E_ONLY_LARGE with value 1. |
| TC-20.2 | negative    | mock | As TC-20.1, after the add. | 1. Click the Triage row. 2. Open "Environment". | Triage's variables list has no E2E_ONLY_LARGE. |
| TC-20.3 | positive | mock | Admin, drawn runner set; Large build open on "Environment"; <user> is the signed-in admin's name, read from the mock session at run time. Data: secret E2E_LARGE_TOKEN = "secret-123". | 1. Press "Add secret". 2. Fill Name and Value. 3. Press "Add secret". 4. Click the Triage row and open "Environment". | Large build's secrets list shows E2E_LARGE_TOKEN with a mask and "Set just now by <user>", never the value; Triage's secrets list has no E2E_LARGE_TOKEN. |
| TC-20.4 | positive | mock | Admin; E2E_SHARED = "a" added on Large build and E2E_SHARED = "b" on Triage. | 1. On Large build's "Environment", press "Edit" on E2E_SHARED. 2. Fill Value with "c". 3. Press "Save". 4. Open Triage's "Environment". | Large build's E2E_SHARED reads "c"; Triage's E2E_SHARED still reads "b". |
| TC-20.5 | positive | mock | Admin; secret E2E_LARGE_TOKEN on Large build; <user> is the signed-in admin's name, read from the mock session at run time. | 1. Press "Replace" on E2E_LARGE_TOKEN. 2. Fill "New value" with "secret-456". 3. Press "Save". | The row's line reads "Set just now by <user>"; no value shows. |
| TC-20.6 | positive | mock | Admin; E2E_SHARED on Large build and on Triage. | 1. On Large build's "Environment", press "Remove" on E2E_SHARED. 2. Press "Remove variable" in the dialog "Remove E2E_SHARED?". 3. Open Triage's "Environment". | E2E_SHARED is gone from Large build's list; Triage's E2E_SHARED is still there. |
| TC-20.7 | positive | mock | Admin; secret E2E_LARGE_TOKEN on Large build. | 1. Press "Remove" on E2E_LARGE_TOKEN. 2. Press "Remove secret". 3. Click Triage, then Large build, and open "Environment". | E2E_LARGE_TOKEN is gone from Large build's secrets list. |

#### BR-21: Entry caps per runner

| Case    | Type     | Env  | Given | Steps | Expected |
| ------- | -------- | ---- | ----- | ----- | -------- |
| TC-21.1 | boundary | mock | Admin; mock scenario where Large build has 500 entries (MSW answers the entry-cap 409 on Large build's add). | 1. Open Large build's "Environment". 2. Press "Add variable", fill E2E_EXTRA = "1", press "Add variable". | A form Banner titled "Too many entries" shows the server's message; the typed input is kept; E2E_EXTRA is not in the list. |
| TC-21.2 | positive | mock | As TC-21.1. | 1. Open Triage's "Environment". 2. Add variable E2E_EXTRA = "1". | The toast "Added E2E_EXTRA" shows and Triage's list has E2E_EXTRA. |
| TC-21.3 | boundary | mock | Admin; mock scenario where Large build's names and values are at 256 KiB (MSW answers the size 409 on Large build's add). | 1. Open Large build's "Environment". 2. Add variable E2E_EXTRA = "1". | A form Banner titled "Too large" shows the server's message; the typed input is kept; E2E_EXTRA is not in the list. |
| TC-21.4 | positive | mock | As TC-21.3. | 1. Open Triage's "Environment". 2. Add variable E2E_EXTRA = "1". | Triage's list has E2E_EXTRA. |

#### BR-22: Entry name unique per runner

| Case    | Type     | Env  | Given | Steps | Expected |
| ------- | -------- | ---- | ----- | ----- | -------- |
| TC-22.1 | negative | mock | Admin; variable E2E_DUP = "1" added on Large build. | 1. On Large build's "Environment", add variable E2E_DUP = "2". | Name shows "E2E_DUP already exists. A name can be used once, as a variable or a secret."; the typed value is kept; E2E_DUP still reads "1". |
| TC-22.2 | negative | mock | Admin; variable E2E_DUP added on Large build. | 1. On Large build's "Environment", add secret E2E_DUP = "secret-123". | Name shows "E2E_DUP already exists. A name can be used once, as a variable or a secret."; no secret E2E_DUP is listed. |
| TC-22.3 | positive | mock | Admin; variable E2E_DUP added on Large build. | 1. Open Triage's "Environment". 2. Add variable E2E_DUP = "3". | Triage's list has E2E_DUP = 3; Large build's E2E_DUP still reads "1". |

#### BR-23: Script versions per runner

| Case    | Type        | Env  | Given | Steps | Expected |
| ------- | ----------- | ---- | ----- | ----- | -------- |
| TC-23.1 | positive | mock | Admin, drawn runner set; Large build at setup v<n>. | 1. Open Large build's "Setup script". 2. Add a line to the script and a change note "e2e". 3. Press "Save version <n+1>". | Large build's version history lists version n+1 with the note "e2e" first; its row reads "setup v<n+1>". |
| TC-23.2 | positive | mock | As TC-23.1, after the save; Default was at setup v<m> (m = Default's version as its row on Runners reads it before TC-23.1's save). | 1. Open Default's "Setup script". | Default's row still reads "setup v<m>"; its version history has no new version. |
| TC-23.3 | positive | mock | Admin, drawn runner set; Large build has more than one version. | 1. Open Large build's "Setup script". 2. Press "View" on an older version. | The older version of Large build's script is shown. |
| TC-23.4 | positive | mock | As TC-23.3. | 1. Restore the older version with "Restore", as today's Workspace setup does. 2. Open Default's "Setup script". | Large build's script holds the restored version's text; Default's script and version history are unchanged. |

#### BR-24: Setup test uses that runner's script and values

| Case    | Type        | Env   | Given | Steps | Expected |
| ------- | ----------- | ----- | ----- | ----- | -------- |
| TC-24.1 | positive | local | Local serial setup; Large's saved script holds the `--fake-setup-fail` marker; Default's passes. | 1. Open Large's "Setup script". 2. Press "Test setup" and wait for the result. 3. Open Default's "Setup script" and do the same. | Large's test fails; Default's test passes. |
| TC-24.2 | positive | local | Local serial setup; Default's saved script passes. | 1. Open Default's "Setup script". 2. Add the `--fake-setup-fail` marker in the editor without saving. 3. Press "Test setup". | The test fails: it ran the editor's script, not the saved one. |
| TC-24.3 | positive | local | Local serial setup; Large and Default have different `E2E_` variable values; Large's saved script names Large's `E2E_` secret. | 1. Open Large's "Setup script". 2. Press "Test setup" and wait for the result. | The setup test pod's log, `<FAKE_STATE_DIR>/kube/setup-test-<id>/log` (id from the runner's setup test API, read as `podLogLines` reads a run's log), holds the `agentdesk: env` hash lines of Large's `E2E_` variable and of the secret the script names, and no hash line of Default's `E2E_` value. |

#### BR-25: Last-test banner per runner

| Case    | Type     | Env  | Given | Steps | Expected |
| ------- | -------- | ---- | ----- | ----- | -------- |
| TC-25.1 | positive | mock | Admin, drawn runner set. | 1. Open Nightly dependency check's "Setup script". | The last-test banner says the last test failed. |
| TC-25.2 | positive | mock | Admin, drawn runner set. | 1. Open Large build's "Setup script". | The last-test banner says the last test passed. |
| TC-25.3 | positive | mock | Admin, drawn runner set. | 1. Open GPU experiments' "Setup script". | The banner reads "Test runs the editor's script in a throwaway workspace with this runner's variables and secrets. Setup tests run at the platform default size." (not tested). |
| TC-25.4 | positive | mock | Admin, drawn runner set. | 1. Open the long-name runner's "Setup script". | The last-test banner says the last test passed and the script changed since. |

#### BR-26: A new test ends one on another runner

Not e2e: a race between two tests; mock e2e cannot drive the server and local adds only time; proved by api int `setup-tests.int.test.ts` (spec ## Testing).

#### BR-27: Plugins the same on every runner

| Case    | Type     | Env  | Given | Steps | Expected |
| ------- | -------- | ---- | ----- | ----- | -------- |
| TC-27.1 | positive | mock | Admin, drawn runner set. | 1. Open Large build's "Setup script". | The Plugins panel shows the project's plugins and "Same for every runner". |
| TC-27.2 | positive | mock | Admin, drawn runner set. | 1. Open Large build's "Setup script" and note the plugins. 2. Open Default's "Setup script". | Default's Plugins panel lists the same plugins and shows "Same for every runner". |

#### BR-28: Limits has no Runner size

| Case    | Type     | Env  | Given | Steps | Expected |
| ------- | -------- | ---- | ----- | ----- | -------- |
| TC-28.1 | positive | mock | Admin, drawn project. | 1. Open the project's agent page on its Limits tab. | Limits shows the sections "Capacity" and "Run lifecycle"; it has no "Runner size" section and no "CPU (cores)" field. |

#### BR-29: Where section in the spawner form

| Case    | Type     | Env  | Given | Steps | Expected |
| ------- | -------- | ---- | ----- | ----- | -------- |
| TC-29.1 | positive | mock | Admin, drawn runner set; spawner r1. | 1. Open the Spawners page. 2. Open r1 ("Edit spawner"). | The form's sections read When, What, Who, Where in that order; Where has the line "The runner each run starts on". |
| TC-29.2 | positive | mock | As TC-29.1. | 1. Open r1. 2. Read Where's options. | The first option is "Project default" with "Follows whichever runner is the default. Now: Default."; then one card per runner by name with its size ("Large build" with "4 cores · 8 GB", "GPU experiments" with the "Above maximum" chip). |
| TC-29.3 | positive | mock | Admin, drawn runner set. | 1. Open the Spawners page. 2. Press "New spawner". | The "New spawner" form has the Where section after Who, with "Project default" first. |

#### BR-30: Picked runner summary and link

| Case    | Type       | Env  | Given | Steps | Expected |
| ------- | ---------- | ---- | ----- | ----- | -------- |
| TC-30.1 | positive   | mock | Admin, drawn runner set; r1 names Large build. | 1. Open r1. | Where shows "What a run gets" with Large build's size "4 cores · 8 GB", "<n> variables", "<n> secrets" and "setup v<n>" equal to Large build's row on Runners, and the link "Open Large build on Runners". |
| TC-30.2 | positive | mock | As TC-30.1. | 1. Open r1. 2. Click "Open Large build on Runners". | The Runners page opens with Large build open (h2 "Large build"). |
| TC-30.3 | positive   | mock | Admin, drawn runner set. | 1. Open r1. 2. Pick "Triage" under Where. | The summary shows Triage's size and counts with "no setup script" and the link "Open Triage on Runners". |
| TC-30.4 | negative   | mock | Admin, drawn runner set; a spawner on Project default. | 1. Open that spawner. | "Project default" is picked; no "What a run gets" summary and no "Open … on Runners" link show. |

#### BR-31: Summary sentence names the runner

| Case    | Type        | Env  | Given | Steps | Expected |
| ------- | ----------- | ---- | ----- | ----- | -------- |
| TC-31.1 | positive | mock | Admin, drawn runner set; r1 names Large build. | 1. Open r1. | The summary sentence ends "on runner Large build." |
| TC-31.2 | positive | mock | As TC-31.1. | 1. Open r1. 2. Pick "Project default" under Where. | The sentence ends "on the project default runner." |
| TC-31.3 | positive | mock | As TC-31.1. | 1. Open r1. 2. Pick "Triage" under Where. | The sentence ends "on runner Triage." |

#### BR-32: Above-maximum runner picked under Where

| Case    | Type        | Env   | Given | Steps | Expected |
| ------- | ----------- | ----- | ----- | ----- | -------- |
| TC-32.1 | positive    | mock  | Admin, drawn runner set. | 1. Open r1. 2. Pick "GPU experiments" under Where. | Where warns "GPU experiments is above the project maximum. Runs from this spawner will fail until it is made smaller." |
| TC-32.2 | positive    | mock  | As TC-32.1, GPU experiments picked. | 1. Press "Save changes". | The save succeeds (the pane closes and the list refetches); r1's row shows the runner chip "GPU experiments". |
| TC-32.3 | negative    | mock  | Admin, drawn runner set. | 1. Open r1. 2. Pick "Large build". | No above-maximum warning shows under Where. |
| TC-32.4 | positive | local | Local serial setup; a command spawner on Large; the project maximum lowered through the API below Large's size and still at or above Default's. | 1. Open the spawner (Where shows the warning) and leave it. 2. Start a run of it by fake comment. | The run reaches Failed without starting: the run's status polls to failed, the Runs list row reads "Failed: run size is larger than this project's maximum", and the fake cluster has no `kube/run-<id>/job.json` for that run (no pod was made). |

#### BR-33: Runner chip on the spawner row

| Case    | Type     | Env  | Given | Steps | Expected |
| ------- | -------- | ---- | ----- | ----- | -------- |
| TC-33.1 | positive | mock | Admin, drawn runner set. | 1. Open the Spawners page. | r1's row shows a runner chip "Large build". |
| TC-33.2 | boundary | mock | Admin, drawn runner set (r2 names Default, the current default). | 1. Open the Spawners page. | r2's row shows a runner chip "Default". |
| TC-33.3 | negative | mock | Admin, drawn runner set. | 1. Open the Spawners page. | A spawner on Project default shows no runner chip. |
| TC-33.4 | state    | mock | Admin, drawn runner set. | 1. Open r1. 2. Pick "Project default". 3. Press "Save changes". | r1's row no longer shows a runner chip. |

#### BR-34: Setup wizard spawner step

| Case    | Type     | Env  | Given | Steps | Expected |
| ------- | -------- | ---- | ----- | ----- | -------- |
| TC-34.1 | negative | mock | Admin starting the setup wizard of a new project. | 1. Go through the wizard to its spawner step. | The spawner step has no "Where" section and no runner choice. |
| TC-34.2 | positive | mock | As TC-34.1. | 1. Finish the spawner step and the wizard. 2. Open the Spawners page. 3. Open the spawner the wizard made. | Its row shows no runner chip; its Where has "Project default" picked. |

#### BR-35: Where locked without runner read

| Case    | Type       | Env  | Given | Steps | Expected |
| ------- | ---------- | ---- | ----- | ----- | -------- |
| TC-35.1 | permission | mock | Fixture role with `rule:update` and without `setup:read`; drawn runner set. | 1. Open the Spawners page. 2. Open r1. | Where shows "Large build" and "You can’t see the runner list. This spawner keeps its runner."; no runner cards are shown. |
| TC-35.2 | permission | mock | As TC-35.1. | 1. Open r1. 2. Change the spawner's Name or another What field. 3. Press "Save changes". 4. Open r1 again. | The save succeeds; Where still shows "Large build"; r1's row shows the chip "Large build". |
| TC-35.3 | permission | mock | As TC-35.1. | 1. Open a spawner on Project default. | Where shows "Project default" and the locked line. |

#### BR-36: A fired run gets its runner's pod

| Case    | Type        | Env   | Given | Steps | Expected |
| ------- | ----------- | ----- | ----- | ----- | -------- |
| TC-36.1 | positive | local | Local serial setup; a command spawner on Large. | 1. Start a run of the spawner by fake comment. | The run's pod limits, read from the fake cluster's `kube/run-<id>/job.json` with the `podLimits` helper lifted into `helpers.ts` (as `resources-runner-size.spec.ts` does today), equal Large's size, not Default's. |
| TC-36.2 | positive | local | As TC-36.1. | 1. Start a run of the spawner by fake comment. 2. Read the run's pod log. | The run's pod log, read with `podLogLines` (as `project-env-runs.spec.ts` does), holds the `E2E_` hash lines of Large's variable and secret values and none of Default's. |
| TC-36.3 | positive | local | As TC-36.1; Large's latest saved script is version v (v = Large's latest version from its setup-script API after the serial setup). | 1. Start a run by fake comment. 2. Open its detail. | The "Runner" fact reads "Large, setup v<v>". |
| TC-36.4 | positive | local | Local serial setup; a command spawner on Project default (Default is the default). | 1. Start a run by fake comment. 2. Read the run's pod log. 3. Open its detail. | The pod limits (from `kube/run-<id>/job.json`, read with `podLimits`), the `E2E_` hash lines (in the run's pod log, read with `podLogLines`) and the "Runner" fact are Default's ("Default, setup v<Default's latest>"). |
| TC-36.5 | positive | local | Local serial setup; a scheduled spawner on Large; the admin holds `run:create`; v = Large's latest version from its setup-script API after the serial setup. | 1. On the Spawners page, open the spawner's More menu. 2. Press "Run now". 3. Open the new run's detail from the Runs page. | The toast "Run started" shows; the run's pod limits, read from `kube/run-<id>/job.json` with `podLimits`, equal Large's size and its "Runner" fact reads "Large, setup v<v>". |

#### BR-37: Runner fact on run detail

| Case    | Type       | Env   | Given | Steps | Expected |
| ------- | ---------- | ----- | ----- | ----- | -------- |
| TC-37.1 | positive   | mock  | Admin; run fixture with runner Large build (linked) and a setup version. | 1. Open the run's detail. | The side panel shows the fact "Runner" with "Large build, setup v<n>"; there is no separate Setup version fact and no size. |
| TC-37.2 | positive | mock  | As TC-37.1. | 1. Click "Large build" in the Runner fact. | The Runners page opens on Large build's "Setup script" tab. |
| TC-37.3 | negative   | mock  | Admin; run fixture from before the upgrade (no runner) with setup version N. | 1. Open the run's detail. | There is no "Runner" fact; the Setup fact reads "Version N". |
| TC-37.4 | positive   | local | Local serial setup; a command spawner on Large; Large's latest script is version v (v = Large's latest version from its setup-script API after the serial setup). | 1. Start a run by fake comment. 2. Open its detail. 3. Click the runner name. | The fact reads "Large, setup v<v>"; the click opens Large's "Setup script" tab. |

#### BR-38: Started runs keep size and script; resumes read env fresh

| Case    | Type  | Env   | Given | Steps | Expected |
| ------- | ----- | ----- | ----- | ----- | -------- |
| TC-38.1 | state | local | Local serial setup; a run on Large started by fake comment, its pod limits recorded from `kube/run-<id>/job.json` with `podLimits`. | 1. Change Large's size and save. 2. Stop the run's session. 3. Resume it. | After the resume, once `job.json`'s `createdAt` (polled) is later than the stop, its limits, read with `podLimits`, equal the size the run started with, not Large's new size. |
| TC-38.2 | state | local | As TC-38.1; the run shows "Large, setup v<v>" (v = Large's latest version from its setup-script API before step 1). | 1. Save a new script version on Large. 2. Stop the run's session. 3. Resume it. | The run's "Runner" fact still reads "Large, setup v<v>". |
| TC-38.3 | state | local | As TC-38.1. | 1. Edit Large's `E2E_` variable to a new value. 2. Stop the run's session. 3. Resume it. 4. Read the run's pod log. | The resumed run's pod log, read with `podLogLines`, holds the `E2E_` hash line of the new value. |

#### BR-39: Rename

| Case    | Type        | Env   | Given | Steps | Expected |
| ------- | ----------- | ----- | ----- | ----- | -------- |
| TC-39.1 | positive | local | Local serial setup; a finished run on Large; a spawner naming Large; v = Large's latest version from its setup-script API after the serial setup. | 1. Rename Large to "Large renamed" on General and save. 2. Open the finished run's detail. | Its "Runner" fact still reads "Large, setup v<v>". |
| TC-39.2 | positive | local | As TC-39.1, after the rename. | 1. Open the Spawners page. 2. Open the spawner. | The row chip reads "Large renamed"; Where shows "Large renamed" picked. |
| TC-39.3 | positive | local | As TC-39.1, after the rename. | 1. Start a new run of the spawner by fake comment. 2. Open its detail. | Its "Runner" fact reads "Large renamed, setup v<v>". |

#### BR-40: Members and viewers have no Runners

| Case    | Type       | Env   | Given | Steps | Expected |
| ------- | ---------- | ----- | ----- | ----- | -------- |
| TC-40.1 | permission | mock  | Signed in with the member role fixture. | 1. Open the project nav. | No "Runners" item is shown. |
| TC-40.2 | permission | mock  | Signed in with the member role fixture. | 1. Open the project's /desk/runners. | The Forbidden page shows; no runner list. |
| TC-40.3 | permission | mock  | Signed in with the viewer role fixture. | 1. Open the project's /desk/runners. | The Forbidden page shows; no runner list. |
| TC-40.4 | permission | local | Local serial setup; signed in as a project member. | 1. Open the project nav. 2. Open /desk/runners. 3. Send `POST /api/projects/:projectId/runners` with `{ "name": "Member runner" }`. | No "Runners" nav item; the Forbidden page; the API answers 403 and the admin's Runners list has no "Member runner". |
| TC-40.5 | permission | local | As TC-40.4. | 1. Send `GET /api/projects/:projectId/runners`. 2. Send `DELETE /api/runners/:runnerId` for Large. | Both answer 403; Large is still in the admin's list. |

#### BR-41: Another project's or org's runner

Not e2e: api int per route proves every route, and one local case under BR-40 covers the role path; proved by api int per route and `rules.int.test.ts` (spec ## Testing).

#### BR-42: Audit entries name the runner

Not e2e: audit content is proved by api int `audit-changes.int.test.ts` and the web audit units, and the audit page itself is already e2e-covered by `org-audit.spec.ts`; proved by integration and unit (spec ## Testing).

#### BR-43: Runners page loading and error

| Case    | Type     | Env  | Given | Steps | Expected |
| ------- | -------- | ---- | ----- | ----- | -------- |
| TC-43.1 | state    | mock | Admin; the runners list response is held back. | 1. Open Configure > Runners. | A loading state shows in place of the list and pane. |
| TC-43.2 | negative | mock | Admin; MSW answers the runners list with a 500 problem with a title and request ID. | 1. Open Configure > Runners. | The page shows the problem title, its detail, the request ID and a "Retry" button. |
| TC-43.3 | positive | mock | As TC-43.2; the next list request succeeds. | 1. Press "Retry". | The runners list shows the drawn runners with Default open. |

#### BR-44: Where error for a runner deleted since the form opened

| Case    | Type     | Env  | Given | Steps | Expected |
| ------- | -------- | ---- | ----- | ----- | -------- |
| TC-44.1 | negative | mock | Admin, drawn runner set; MSW rule update answers 422 with the `/runnerId` pointer (the picked runner was deleted elsewhere). | 1. Open r1. 2. Pick "Triage". 3. Press "Save changes". | Where shows "This runner no longer exists. Pick another runner or the project default before you save."; the pane stays open; after reopening, r1 still names Large build. |
| TC-44.2 | negative | mock | Admin; mock scenario where a spawner's saved runner is no longer in the runners list. | 1. Open that spawner. 2. Press "Save changes". | Where shows a checked card "<name> (unavailable)" with "Deleted since this spawner was saved." and the error "This runner no longer exists. Pick another runner or the project default before you save."; nothing is saved. |
| TC-44.3 | positive | mock | As TC-44.2. | 1. Pick "Project default". 2. Press "Save changes". | The save succeeds and the spawner's row shows no runner chip. |

#### BR-45: Runs at once per runner

| Case    | Type        | Env  | Given | Steps | Expected |
| ------- | ----------- | ---- | ----- | ----- | -------- |
| TC-45.1 | positive | mock | Admin, drawn runner set (maximum 8 cores / 32 GB). | 1. Open Large build on General (4 / 8). | Runs at once reads 2 and cannot be typed in. |
| TC-45.2 | positive | mock | As TC-45.1. | 1. Fill CPU with 2 (do not save). | Runs at once reads 4. |
| TC-45.3 | positive | mock | Admin, drawn runner set. | 1. Open Default on General (2 / 4). | Runs at once reads 4. |
| TC-45.4 | boundary    | mock | Admin, drawn runner set. | 1. Open Large build on General. 2. Fill CPU with 1 and Memory with 16 (do not save). | Runs at once reads 2 (the lower of the CPU and memory counts). |

#### BR-46: Slot texts use the default runner's size

| Case    | Type        | Env  | Given | Steps | Expected |
| ------- | ----------- | ---- | ----- | ----- | -------- |
| TC-46.1 | positive | mock | Admin, drawn runner set (Default 2 / 4 is the default, fixture maximum 8 / 32); run 62, the idle invoicer-api run, with `runner` Large build (`runRunnerFixtures.linked`). | 1. Open run 62's detail. | Run 62's detail reads "It holds one of your 4 slots. It ends on its own after 30 minutes with nobody attached." This is Default's Runs at once; Large build's would be 2. |
| TC-46.2 | positive | mock | As TC-46.1. | 1. Make Large build the default through General (tick, Save changes). 2. Open run 62's detail again. | Run 62's detail reads "It holds one of your 2 slots. It ends on its own after 30 minutes with nobody attached." |
| TC-46.3 | positive | mock | As TC-46.1; <r> is the running count the Runs page reads at run time. | 1. Open the Runs page. 2. Make Large build the default through General (tick, Save changes). 3. Open the Runs page again. | After step 1 the header reads "Slots <r> of 4 in use"; after step 3 it reads "Slots <r> of 2 in use". |

#### BR-47: Setup tests at the platform default size

| Case    | Type        | Env   | Given | Steps | Expected |
| ------- | ----------- | ----- | ----- | ----- | -------- |
| TC-47.1 | positive    | mock  | Admin, drawn runner set (Large build has a last test). | 1. Open Large build's "Setup script". | The tab's meta text ends "Setup tests run at the platform default size." |
| TC-47.2 | positive    | mock  | Admin, drawn runner set (GPU experiments untested). | 1. Open GPU experiments' "Setup script". | The not-tested banner includes "Setup tests run at the platform default size." |
| TC-47.3 | positive    | mock  | Admin, drawn runner set. | 1. Open Large build's "Setup script". 2. Press "Test setup". | The test's facts show "Runner" "Large build" and "Size" "Platform default". |
| TC-47.4 | positive | local | Local serial setup; Large is larger than the platform default size. | 1. Open Large's "Setup script". 2. Press "Test setup". | The setup test pod's limits, read from `kube/setup-test-<id>/job.json` with `podLimits`, are the platform default size, not Large's. |

#### BR-48: Setup warning for runners in use

| Case    | Type     | Env  | Given | Steps | Expected |
| ------- | -------- | ---- | ----- | ----- | -------- |
| TC-48.1 | negative | mock | Admin, drawn runner set (in-use runners passed; Nightly dependency check failed and GPU experiments untested, both unused). | 1. Open the project's Skills page. | No setup warning banner shows. |
| TC-48.2 | positive | mock | Admin, drawn runner set. | 1. Save a change to Large build's script ("Save version <n+1>"). 2. Open the Skills page. | The banner reads "The setup script of runner Large build changed since the last passing test" / "Runs on it use the saved script as it is. Test it again to be sure it still works." with the button "Open runner". |
| TC-48.3 | positive | mock | As TC-48.2, banner shown. | 1. Press "Open runner". | Large build's "Setup script" tab opens. |
| TC-48.4 | positive | mock | Admin, drawn runner set. | 1. Point a Project-default spawner's Where at "Nightly dependency check" and save. 2. Open the Skills page. | The banner reads "The last setup test of runner Nightly dependency check failed" / "Runs on it still start, but setup may fail in them. Open the runner to see the log." |
| TC-48.5 | positive | mock | Admin, drawn runner set. | 1. Point a Project-default spawner's Where at "GPU experiments" and save. 2. Open the Skills page. | The banner reads "The setup script of runner GPU experiments has not passed a test yet" / "Runs on it use the saved script as it is. Test it on its Setup script tab to be sure it works." |
| TC-48.6 | boundary | mock | Admin, drawn runner set. | 1. Point one Project-default spawner at "Nightly dependency check" and another at "GPU experiments", saving each. 2. Open the Skills page. | The banner names GPU experiments only (first by name). |
| TC-48.7 | boundary | mock | Admin, drawn runner set. | 1. Save a change to Default's script and to Large build's script. 2. Open the Skills page. | The banner names Default only (the default comes first). |

#### BR-49: A new default takes over Project default

| Case    | Type  | Env   | Given | Steps | Expected |
| ------- | ----- | ----- | ----- | ----- | -------- |
| TC-49.1 | state | mock  | Admin, drawn runner set. | 1. Make Large build the default through General (tick "Use as the project default", Save changes). 2. Open a spawner on Project default. | Where's "Project default" reads "Follows whichever runner is the default. Now: Large build." |
| TC-49.2 | state | mock  | Admin, drawn runner set (Default "Used by 5 spawners": r2 and the Project-default followers; Large build "Used by 1 spawner": r1). | 1. Make Large build the default through General. 2. Read the list. | Large build reads "Used by 5 spawners" (r1 and the followers); Default reads "Used by 1 spawner" (r2). |
| TC-49.3 | state | local | Local serial setup; a command spawner on Project default; one earlier run of it on Default; v = Large's latest version from its setup-script API after the serial setup. | 1. Open Large on General, tick "Use as the project default", press "Save changes". 2. Start a new run of the spawner by fake comment. | The new run's "Runner" fact reads "Large, setup v<v>". |
| TC-49.4 | state | local | As TC-49.3, after the new default. | 1. Open the earlier run's detail. | Its "Runner" fact still reads "Default, setup v<n>". |

#### BR-50: Setup-failed end note

| Case    | Type       | Env  | Given | Steps | Expected |
| ------- | ---------- | ---- | ----- | ----- | -------- |
| TC-50.1 | positive | mock | Admin; PR run fixture that failed in setup with runner Large build (linked). | 1. Open the run's detail. 2. Press "Open runner Large build" in the end note. | The note offers "Open runner Large build" and "Open PR #<n>"; the press opens Large build's "Setup script" tab. |
| TC-50.2 | negative   | mock | Admin; PR run fixture that failed in setup whose runner "Old build box" was deleted. | 1. Open the run's detail. | The end note keeps its text; it offers no "Open runner …" and no "Open Runners"; "Open PR #<n>" is still there; the "Runner" fact shows "Old build box" as plain text. |
| TC-50.3 | positive | mock | Admin; run fixture from before the upgrade (no runner) that failed in setup. | 1. Open the run's detail. 2. Press "Open Runners". | The note offers "Open Runners" and its ticket link; the press opens the Runners page with the Default runner on its "Setup script" tab. |

#### BR-51: Failed duplicate creates nothing

| Case    | Type     | Env  | Given | Steps | Expected |
| ------- | -------- | ---- | ----- | ----- | -------- |
| TC-51.1 | negative | mock | Admin, drawn runner set; MSW create with a source answers 500 (a secret could not be copied) with a title and request ID. | 1. Open Large build. 2. Press "Duplicate". 3. Press "Duplicate runner". | The dialog shows the problem title and "Request ID: <id>" and keeps the name "Large build copy". |
| TC-51.2 | negative | mock | As TC-51.1, after the error. | 1. Press "Cancel". | The list has no "Large build copy" and the same runners as before. |

#### BR-52: General shows the row's use text

| Case    | Type     | Env  | Given | Steps | Expected |
| ------- | -------- | ---- | ----- | ----- | -------- |
| TC-52.1 | positive | mock | Admin, drawn runner set. | 1. Open Default on General. | The "Use" section reads "Used by 5 spawners", the same as Default's row. |
| TC-52.2 | positive | mock | Admin, drawn runner set. | 1. Open Large build on General. | The "Use" section reads "Used by 1 spawner", the same as its row; the pane shows no spawner name (not r1's). |
| TC-52.3 | boundary | mock | Admin, drawn runner set. | 1. Open Nightly dependency check on General. | The "Use" section reads "Not used yet". |

#### BR-53: Chips after the default moves

| Case    | Type  | Env  | Given | Steps | Expected |
| ------- | ----- | ---- | ----- | ----- | -------- |
| TC-53.1 | state | mock | Admin, drawn runner set. | 1. Make Large build the default through General (tick, Save changes). 2. Open the Spawners page. | r1's row still shows the runner chip "Large build". |
| TC-53.2 | state | mock | As TC-53.1. | 1. Make Large build the default through General. 2. Open the Spawners page. | A spawner on Project default still shows no runner chip. |

#### BR-54: Project-level writes land on the default runner

The audit part is not e2e: proved by api int `audit-changes.int.test.ts` and the web audit units (spec ## Testing, Not provable by e2e). The landing on the default runner is mock e2e in `setup.spec.ts`:

| Case    | Type        | Env  | Given | Steps | Expected |
| ------- | ----------- | ---- | ----- | ----- | -------- |
| TC-54.1 | positive | mock | Admin starting the setup wizard of a new project. Data: runner size 3 cores / 6 GB. | 1. In the wizard's Add agent step, set the runner size to 3 cores and 6 GB. 2. Finish the wizard. 3. Open Configure > Runners. | The only runner, "Default", reads "3 cores · 6 GB". |
| TC-54.2 | positive | mock | Admin starting the setup wizard of a new project. | 1. In the Prepare workspace step, write a setup script and save it. 2. Finish the wizard. 3. Open Default's "Setup script". | Default's editor holds that script and its row reads "setup v1". |

#### BR-55: Old audit entries unchanged

Not e2e: audit sentences of rows written before the upgrade; proved by unit (the tagged existing old-row cases in `describeAction.test.ts`, `map.test.ts` and `audit-view.test.ts`) (spec ## Testing).

#### BR-56: Default checkbox on General

| Case    | Type     | Env  | Given | Steps | Expected |
| ------- | -------- | ---- | ----- | ----- | -------- |
| TC-56.1 | positive | mock | Admin, drawn runner set. | 1. Open Default on General. | "Use as the project default" is checked and disabled, with the help "Make another runner the default to change this." |
| TC-56.2 | negative | mock | Admin, drawn runner set. | 1. Open Large build on General. | "Use as the project default" is unchecked and enabled; "Save changes" is disabled. |
| TC-56.3 | state    | mock | As TC-56.2. | 1. Tick "Use as the project default". | "Save changes" becomes enabled. |

#### BR-57: Save toast

| Case    | Type     | Env  | Given | Steps | Expected |
| ------- | -------- | ---- | ----- | ----- | -------- |
| TC-57.1 | positive | mock | Admin, drawn runner set; Large build open on General. | 1. Tick "Use as the project default". 2. Press "Save changes". | The toast reads "Large build is now the default runner". |
| TC-57.2 | negative | mock | Admin, drawn runner set; Large build open on General. | 1. Change Description to "Builds". 2. Press "Save changes". | The toast reads "Runner saved". |
| TC-57.3 | boundary | mock | Admin, drawn runner set; Large build open on General. | 1. Fill Name with "Large builder". 2. Tick "Use as the project default". 3. Press "Save changes". | The toast reads "Large builder is now the default runner" (the name as saved). |

#### BR-58: Partial save of General

| Case    | Type     | Env  | Given | Steps | Expected |
| ------- | -------- | ---- | ----- | ----- | -------- |
| TC-58.1 | negative | mock | Admin, drawn runner set; MSW make-default answers a problem with a title. Data: name "Large build v2", description "Builds", CPU 3. | 1. Open Large build on General. 2. Tick "Use as the project default". 3. Fill Name, Description and CPU. 4. Press "Save changes". | The General form shows a Banner with the problem's title; no toast shows; the form shows "Large build v2", "Builds" and CPU 3; the box stays ticked and "Save changes" is enabled; the "Default" chip stays on Default. |
| TC-58.2 | positive | mock | As TC-58.1, after the Banner. | 1. Click the Triage row. 2. Click the "Large build v2" row. | The row and General show "Large build v2", "Builds" and CPU 3; the "Default" chip is still on Default; "Use as the project default" is unchecked. |
| TC-58.3 | negative | mock | Admin, drawn runner set. | 1. Open Large build on General. 2. Tick "Use as the project default". 3. Fill Name with "Triage". 4. Press "Save changes". 5. Click the Default row, then the Large build row. | After step 4 Name shows "Another runner in this project is called Triage.", no toast shows and the "Default" chip stays on Default; after step 5 Large build is still named "Large build" and is not the default. |
| TC-58.4 | negative | mock | Admin, drawn runner set (maximum 8 / 32). | 1. Open Large build on General. 2. Tick "Use as the project default". 3. Fill CPU with 9. 4. Press "Save changes". | The CPU field shows "Runner size is larger than this project's maximum"; no toast shows; the box stays ticked; the "Default" chip stays on Default. |
| TC-58.5 | negative | mock | Admin, drawn runner set; MSW answers the name/description save with a 500 problem with a title and no field pointer. | 1. Open Large build on General. 2. Tick "Use as the project default". 3. Change Description. 4. Press "Save changes". | A form Banner with the problem's title shows; no toast shows; the box stays ticked; the "Default" chip stays on Default. |

#### BR-59: Pane header actions

| Case    | Type     | Env  | Given | Steps | Expected |
| ------- | -------- | ---- | ----- | ----- | -------- |
| TC-59.1 | positive | mock | Admin, drawn runner set. | 1. Open Large build. | The pane header offers "Duplicate" and "Delete runner" and no other action (no Make default). |
| TC-59.2 | positive | mock | Admin, drawn runner set. | 1. Open Default. | The pane header offers "Duplicate" and "Delete runner" and no Make default. |

#### BR-60: General read-only without setup:update

| Case    | Type       | Env  | Given | Steps | Expected |
| ------- | ---------- | ---- | ----- | ----- | -------- |
| TC-60.1 | permission | mock | Setup reader fixture role (`setup:read`, no `setup:update`); drawn runner set. | 1. Open Configure > Runners. 2. Open Large build on General. | Name and Description are read-only; "Use as the project default" is unchecked and disabled. |
| TC-60.2 | permission | mock | As TC-60.1. | 1. Open Default on General. | "Use as the project default" is checked and disabled. |

#### BR-61: Above-maximum runner made default

| Case    | Type  | Env  | Given | Steps | Expected |
| ------- | ----- | ---- | ----- | ----- | -------- |
| TC-61.1 | state | mock | Admin, drawn runner set. | 1. Open GPU experiments on General. 2. Tick "Use as the project default". 3. Press "Save changes". | No confirm dialog opens; the GPU experiments row gets the "Default" chip and Default loses it; General still warns "Runner size is above the project maximum. New runs on this runner will fail until you lower it."; the row still shows "Above maximum". |
