<!-- dev-plan: kind=spec id=network-phase-profiles rev=3 hash=672cba92f1db source=issue#733 -->
# Network access profiles per phase design

Status: draft. Sensitive paths: run Job/runner, secrets/tokens (the policy in the Job Secret), RLS (a new table), migrations. Label `review:sensitive`, high-effort security review.
Source: issue #733

## Summary

A runner's setup script needs wide network access; the agent needs less. Today one setting covers both, so an admin opens too much for the agent or breaks the setup.
Each runner gets two network profiles, **Setup** and **Agent run**, each with its own level, allowed sites and package-manager checkbox. Owners and admins edit them one at a time on the Network access tab.
A run's setup script and every setup test follow Setup. Everything after setup follows Agent run. Blocked sites name the phase that blocked them.
Existing runners show their current values in both profiles. New runners start with both at Limited with package managers on.

This builds on #697 (merged as #727). "#697 BR-n" below is a rule of `docs/superpowers/specs/2026-12-27-run-network-access-design.md`; a plain "BR-n" is a rule of this spec. That spec is updated in the same PR as this change; "The #697 spec" under Architecture lists what changes in it.

## Business rules

Confirmed by the human at planning time.

### Goal

An admin opens wide access for the setup script only, and the agent keeps less. Success: setup installs from a package site and the agent cannot reach that site.

### Actors

| Actor | May do |
| ----- | ------ |
| Owner, admin | View (`setup:read`) and change (`setup:update`) both profiles |
| Member, viewer | Neither view nor change the profiles; see the blocked sites of runs they can read (`run:read`) |
| Setup script, setup test, agent, terminal user | Held to a profile; cannot change one |
| Ticket source, webhook sender | Never touch a profile |

Terms: network profile, setup phase, agent phase. No provider name.

- **Setup phase**: the `setup` init container, which clones, installs the pinned tools and runs the setup script. It exists only on a fresh start of a runner with a setup script or with plugins in setup (#743: the agent is Claude Code or Codex, the runner has no Setup only secrets and, without a script, Agent run is not Full); with plugins in setup it also installs the repository plugins, before the script.
- **Agent phase**: everything after it: agent, terminal, and the repository plugins unless they are in setup.

### Rules

Surface: UI (Runners page, run page, setup test log, project audit page: where each effect is finally seen).

| Id    | Category            | Rule |
| ----- | ------------------- | ---- |
| BR-1  | conditional-display | When an owner or admin opens the Network Access tab and its profile dropdown → they see "Setup" with "Runs the setup script and setup tests. Installs packages, tools and plugins. With Setup only secrets or OpenCode, a run installs plugins under Agent run." and "Agent run" with "Runs the agent and its tools.". |
| BR-2  | conditional-display | When an admin picks a profile → the form below shows that profile's own level, allowed sites and package-manager checkbox. |
| BR-3  | persistence         | When an admin saves one profile → after a reload it shows the saved values and the other profile is unchanged. |
| BR-4  | persistence         | When an admin edits one profile and switches to the other without saving → the edits are dropped, and switching back shows the saved values. |
| BR-5  | validation          | When an admin saves a profile with a bad or over-limit line → the error names the line, and neither profile changes. |
| BR-6  | persistence         | When an admin creates a runner, or a new project gets its Default runner → both profiles show Limited with Allow package managers checked and no allowed sites. |
| BR-7  | persistence         | When an admin opens a runner from before the release → both profiles show the values the runner had. |
| BR-8  | persistence         | When an admin duplicates a runner → the copy has both profiles' values. |
| BR-9  | side-effect         | When a new run's setup script calls a site → it is allowed or blocked by the Setup profile, whatever Agent run says. |
| BR-10 | side-effect         | When setup has succeeded and the agent, the terminal user or a repository plugin calls a site → it is allowed or blocked by the Agent run profile, from the agent's first call. A plugin install that runs in setup (#743) follows Setup. |
| BR-11 | permission          | When Setup allows a site that Agent run does not → nothing in the agent phase reaches it, also through something the setup script left behind. |
| BR-12 | side-effect         | When the two profiles have different levels, Full with None or Limited included, in either order → each phase follows its own level. |
| BR-13 | side-effect         | When a setup test runs → it follows the Setup profile only, plugin installs included. |
| BR-14 | state-transition    | When the setup script fails or times out → the run ends as a setup failure as today, and the agent never starts. |
| BR-15 | state-transition    | When an admin saves either profile while a run has a pod, also while it is still in setup → that run keeps both profiles it started with. |
| BR-16 | state-transition    | When a run gets a new pod, or a setup test starts → it uses the profiles saved at that time. |
| BR-17 | state-transition    | When a run is resumed, reopened or requeued and continues its session → setup does not run again, and it follows the Agent run profile. |
| BR-18 | side-effect         | When a correctly set up run has any pair of levels → it still reads its ticket, clones, calls the model, pushes and opens a pull request. |
| BR-19 | feedback-state      | When a run cannot get the limit of either profile → its agent does not start and the run page says "the network limit could not be set up". |
| BR-20 | conditional-display | When anyone who can read a run opens its Blocked sites → each site shows the phase that blocked it ("Setup" or "Agent run"); a site blocked in both is one entry naming both, with the "some paths" mark on the phase it applies to. |
| BR-21 | conditional-display | When a run from before the release has blocked sites → they are listed without a phase. |
| BR-22 | feedback-state      | When a setup test is blocked from a site → its log names the site, as today, without a phase (a test only ever uses the Setup profile). |
| BR-23 | side-effect         | When an admin changes a profile → the project audit page shows who, when, which profile, old and new values; an unchanged save adds nothing. |
| BR-24 | permission          | When a member or viewer opens the profiles → Forbidden; they can neither read nor change them. |
| BR-25 | permission          | When an admin of another project or org asks for the runner's profiles → not found. |
| BR-26 | permission          | When a person can read but not change runners (fixture role only) → they can switch profiles and read both, read-only. |
| BR-27 | persistence         | When two admins save different profiles of one runner at once → both saves are kept; for the same profile the last save wins and both are in the audit log. |
| BR-28 | conditional-display | When an admin opens either profile → the text says when a saved change applies (#697 BR-45), and that a resumed run uses only the Agent run profile. Agent run's text says "A resumed run does not run setup again, so only this profile applies to it.". |

BR-1 and BR-6 are the human's answers T2 and T1.

### Not observable

- A new phase (for example, a post-run step) adds one profile value, one entry in the dropdown and a one-line migration that adds the value to the database's fixed list. There are no rows to write for existing runners. No third profile ships now, so no user sees it and no rule covers it. "Adding a profile" under Data model says how.
- **The human's decision:** the database enforces the list of profiles. This replaces the requirement's "A new profile needs no schema change".
- The stored value is a code, in the column `profile_code`. People only ever see the names "Setup" and "Agent run".
- The worker picks the profile by phase name. Its effect is BR-9 and BR-10.

### States

- No new run status or pause reason.
- The requirement's "a setup failure keeps the run in setup" means the run fails at the setup stage, as today (BR-14). It is not a new waiting state.
- No rule switch happens in a live pod: each phase has its own container and its own way out through the gateway.

### Limits and validation

Per profile, the fields, grammar and limits of #697:

| Input | Rule |
| ----- | ---- |
| Level | Required: None, Limited or Full |
| Allowed sites | At most 500 rules per profile, 1,000 characters a line, same grammar |
| Allow package managers | Checkbox |

New runner: both profiles Limited, no allowed sites, package managers on. Any pair of levels may be saved; Agent run is not forced to be tighter than Setup.

### Edge cases

| Case | Outcome |
| ---- | ------- |
| No setup script | With plugins in setup (#743: the agent is Claude Code or Codex, the runner has no Setup only secrets and Agent run is not Full), a fresh run has a setup phase: the clone, tool install and plugin install follow Setup. Otherwise it has none, and everything, the clone and tool install included, follows Agent run. |
| Agent run looser than Setup | Allowed. |
| A setup test passes, but a repository plugin is blocked in a run | Possible only where the run installs plugins under Agent run (Setup only secrets, or OpenCode): the test uses Setup. The run warns and goes on. |
| Runner deleted before the pod starts | None in both phases, as #697. |
| Project with no runner row | Full in both phases, as today. |
| Admin saves Agent run while a run is in setup | That run keeps the old one (BR-15). |
| A setup process still runs when setup ends | It must not serve the agent (BR-11). |
| Setup is Full and the agent's limit cannot be put in place | The setup script may already have run; the agent still does not start (BR-19). |
| The two profiles are too large together to be given to the pod | The start is refused with BR-19's reason. |
| A save or a duplicate served by the old API while the new one replaces it | It can miss the saved profiles, so a copy can be looser than its source. Accepted by the human; ADR-0113 states it. |
| A tab opened before the release | It keeps rendering. A network save there fails (404) and stores nothing until the page is reloaded. |

### Tenancy and permission

- No new permission, role or grant. Both permissions below are project-level.
- `setup:read` reads the profiles, `setup:update` changes them, `run:read` reads a run's blocked sites and their phase, but no rule.
- Tenant data touched: the runner's network profiles and the run's blocked sites. Every query goes through `withOrg` and filters by `project_id`.
- Another project's or org's runner is 404. Member and viewer get 403, before any id lookup (ADR-0104 guard order).
- Blocked site names are untrusted: host only, redacted, plain text. The phase comes from Agent Desk, never from text the run writes.

### Lifecycle, compatibility and side effects

- Profiles are created with the runner, copied by Duplicate and deleted with it. No version history.
- One audit entry per saved profile, naming the profile.
- **Existing runners.** The requirement says they get "the same profile values in both phases (Full, as in #697)". #697 is already on main, so a runner may now be None or Limited. Each runner shows its current values in both profiles; a Limited runner stays Limited.
- Blocked sites saved before the release show no phase.
- The acceptance line "show up in the run log" means the Blocked sites section of the run page. There is no run event per blocked site (ADR-0110).
- No ticket comment or notification.

**What this replaces in #697:** its BR-26 (setup held exactly as the agent) gives way to the per-phase rules here. Its BR-3, BR-4, BR-7, BR-14 to BR-19, BR-32, BR-38 and BR-40 now hold per profile. The full list of edits to that spec is in "The #697 spec" under Architecture.

### Out of scope

- A profile per agent or per ticket.
- Org-wide default profiles.

## Architecture

Confirmed by the human at planning time.

### Overview

```mermaid
flowchart LR
    subgraph apps
        WEB["Network access tab, Blocked sites, audit (apps/web)"]
        API["runners, runs, audit (apps/api)"]
        WORKER["pod start, blocked site writer (apps/worker)"]
    end
    READER["profile reader, policy, Job spec (packages/core)"]
    PG[("Postgres: runner_network_profiles, run_blocked_sites")]
    subgraph pod["run pod (Kubernetes)"]
        GW["gateway: one process, one socket per profile"]
        SETUP["setup container"]
        AGENT["agent container"]
    end
    BROKER["credential broker (unchanged)"]
    WEB -->|"PUT one profile; read runners, sites, audit"| API
    API -->|"rows per profile, audit"| PG
    API --> READER
    WORKER --> READER
    READER -->|"read both profiles"| PG
    WORKER -->|"Job and Secret, policy version 2"| pod
    SETUP -->|"setup socket"| GW
    AGENT -->|"agent socket"| GW
    GW --> BROKER
    GW -->|"blocked log line with profile"| WORKER
    WORKER -->|"profile_kinds"| PG
    classDef new stroke-width:3px
    classDef changed stroke-dasharray:4 3
    class READER new
    class WEB,API,WORKER,PG,GW,SETUP,AGENT changed
```

Thick border: holds a new module. Dashed: changed. The diagram shows a pod whose two containers are both locked.

"Profile" is `setup` or `agent`. A "locked container" is one whose profile is None or Limited.

**One gateway process opens one socket per profile, each on its own volume, and each container mounts only its own.** The `setup` init container and the `agent` container are already separate, and `agent` starts only after `setup` exits 0. So nothing switches, signals or restarts, one pod can hold two profiles, and a container cannot reach the other profile's socket. Setup's processes and connections end with its container.

Rejected:

- One socket with rules switched on a signal: the signal would come from a container running untrusted code. With a looser Agent run, a setup script that sends it early could send out its Setup only secrets.
- Two gateway sidecars: same isolation, but a second Node process stays up for the whole run in the runner's memory (#697 measured about 66 MB idle for one).

By layer:

- `packages/contracts`: the profile enum and API types. It holds no labels.
- `packages/db`: the table and the new column.
- `packages/core`: policy, gateway, Job spec, and one profile reader (`src/runners/network-profiles.ts`) that serves both api and worker.
- `apps/api`: route and audit. `apps/worker`: pod start and blocked sites. `apps/web`: imports contracts only.

**Contract types**

- `NetworkProfile = z.enum(['setup', 'agent'])` in `schemas/network-access.ts`. The values equal the container names `SETUP_CONTAINER` and `RUN_CONTAINER`.
- `RunnerDto.networkProfiles`: one `RunnerNetworkAccess` per profile, a record keyed by the enum with all keys required.
- `RunnerDto.networkAccess` stays, marked deprecated, with the `agent` profile's values, for Runners pages opened before the release. New web code does not read it. It goes with the old columns.
- `PutRunnerNetworkAccessRequest` is unchanged: one profile's full setting.
- `BlockedSite` gains `profiles: { profile, kind }[]`, empty for sites stored before this change. `kind` stays, as the widest. It is the API answer only; the gateway and the worker's log parser stop using it.
- `AuditEntryDto` gains `networkProfile: NetworkProfile | null`.

### Data model

Migration: `0104_runner_network_profiles.sql` and `0105_run_blocked_sites_profiles.sql`. Check both numbers again when building.

```mermaid
erDiagram
    runners ||--o{ runner_network_profiles : "has one per profile (new)"
    runs ||--o{ run_blocked_sites : "has one per host"
```

#### runner_network_profiles (new; scope: org by RLS, project by `project_id`)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| `org_id` | uuid | no | none | index `runner_network_profiles_org_idx` | added | No foreign key of its own, as `run_blocked_sites` |
| `project_id` | uuid | no | none | none | added | No foreign key of its own |
| `runner_id` | uuid | no | none | primary key with `profile_code` | added | References `runners(id)`, on delete cascade |
| `profile_code` | text | no | none | primary key with `runner_id` | added | Check `runner_network_profiles_profile_code_check`: `setup`, `agent` |
| `level` | text | no | none | none | added | Check `none`, `limited`, `full`. No default: a writer must choose |
| `allowed_rules` | text[] | no | `{}` | none | added | |
| `allow_package_managers` | boolean | no | `true` | none | added | |
| `updated_at` | timestamptz | no | `now()` | none | added | |

Primary key: `runner_network_profiles_pkey` (`runner_id`, `profile_code`); it also indexes the foreign key.

RLS: `orgPolicy()`, ENABLE and FORCE, and grants SELECT, INSERT, UPDATE, DELETE to `agentdesk_app`, all in the same migration.

The column is `profile_code` because it holds the code, not the shown name, and the database enforces a fixed list, not free text (the human's decision; it follows database.md §3, `text` with a `CHECK` that matches the contracts enum). A core integration test compares the check's list with `NetworkProfile.options`, so a value added in only one place fails.

Only the column has this name. The API (`:profile`, `networkProfiles`, `BlockedSite.profiles`, `networkProfile`), the policy file and the gateway log line keep theirs: there the value sits in a typed enum.

A profile code must also be a valid container name and fit in `gateway-shared-<profile>`: lower case, digits and inner hyphens, at most 32 characters. The database list does not state this form, so a contracts test checks every `NetworkProfile` value against it.

#### run_blocked_sites (changed; scope: org by RLS, project)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| `profile_kinds` | jsonb | no | `{}` | none | added | For example `{"setup":"site","agent":"path"}`; parsed with Zod on read. The keys are the same profile codes; the database does not check them |

RLS: unchanged. The primary key stays (`run_id`, `host`): an old worker's upsert targets it, and one row per site keeps the count and paging meaning. The writer already holds the run's row lock, so it can merge the jsonb safely.

#### runners (unchanged columns)

The three network columns stay and are no longer updated.

**Which values are read**

1. A runner with no profile row reads its three columns for `setup` and `agent` only. This is one fixed list in the reader; adding a profile never changes it.
2. As soon as it has one row, a missing `setup` or `agent` is None, never the columns. They are stale by then, and the level's default is `full`.
3. Any other profile without a row is None, on every runner.

There is no backfill in this change. The old API is still live after the migration and writes only the columns; rows filled then would hide an admin's later, possibly tighter, save.

**Which values are written**

- Create (a new runner, and a new project's Default runner): rows `setup` and `agent`, each `limited`, no rules, package managers on. The old level column also gets `limited`, since its default is `full`.
- Duplicate: both rows. An old API during the roll-over is the exception; see "Rollout and setup".
- First save of a runner that has no rows: `setup` and `agent` from the columns, then the changed profile, and no row for any other profile. One transaction, under the existing `lockProject`.
- A save on a runner that already has a row writes the saved profile only. It never fills another missing one from the columns.
- A later release backfills the remaining rows and drops the columns. After that a missing row always reads as None.

**Adding a profile**

A new profile is one value in `NetworkProfile` and one entry in `apps/web/src/components/networkProfiles.ts`, which holds all of the profile's texts, and one small migration that replaces the check on `profile_code` with the longer list (drop, add `NOT VALID`, validate, as migration `0076`), with `app.ts`. No backfill, no row to write by hand.

- Create, duplicate, the reader and `networkProfiles` go through the enum's values. Three places name a profile and stay as they are: the fixed list for the old columns (`setup`, `agent`), the setup test (`setup`) and the deprecated `networkAccess` (`agent`).
- A runner without a row for the new profile reads None for it, and the dropdown shows None, until an admin saves it. That is a normal value, not a missing step.
- A runner made after the change gets its row at creation, Limited with package managers on, like the others.
- A container's profile is the one with its name. The setup test, where both containers use `setup`, is the one exception.
- The check's list and the fixed list for the old columns are two different lists. The first grows with a new profile, the second never does.
- Readers ship before writers (database.md §5). A reader asks only for the codes it knows and ignores any other row, and an unknown key in `profile_kinds` is skipped, never an error. Otherwise an old API or worker would fail during that later roll-over.
- The reader and the step that picks the rows of the first save take the list of names as an argument that defaults to `NetworkProfile.options`, so a test can ask for a later profile. Such a test stores no row for that name; the database would refuse it. The policy builder takes no such list: it builds what it is given for the pod.
- Building the phase itself (its container) is that feature's own work.

### API

| Method | Path | Who may call it | Request | Response | Contract |
| ------ | ---- | --------------- | ------- | -------- | -------- |
| PUT (new) | `/api/runners/:runnerId/network-profiles/:profile` | `setup:update`, project level: `project('setup:update', 'runnerId')` | `PutRunnerNetworkAccessRequest` | `RunnerDto`, with `networkProfiles` | `runners.networkProfile` |
| PUT (removed) | `/api/runners/:runnerId/network-access` | n/a | n/a | 404 | `runners.networkAccess` |
| GET (changed answer) | The existing `runners.list` and `runners.get` | `setup:read`, project level | unchanged | `RunnerDto` with `networkProfiles` | `runners.list`, `runners.get` |
| GET (changed answer) | `/api/runs/:runId/blocked-sites` | `run:read`, project level | unchanged | `BlockedSite` with `profiles` | `runs.blockedSites` |
| GET (changed answer) | The existing audit lists | unchanged | unchanged | `AuditEntryDto` with `networkProfile` | unchanged |

- An unknown profile name is 400.
- The old path is removed because one resource must not have two paths, and `network-access` names a one-instance document, which it no longer is.
- No new read route.
- Audit pages hide the request rows of both routes: `PUT runners.networkAccess` (stored since #697) and `PUT runners.networkProfile`.
- WebSocket: no change. A terminal attaches to the `agent` container and enters that container's room when `AGENTDESK_LOCKED=1`. Webhooks: none.

Naming: every path follows `docs/conventions/backend.md` §12. The profile is addressed by its natural key, as `/env-vars/:name` is.

### Folder structure

The `apps/web` tree also holds the files the UI and testing areas name.

```text
packages/contracts/src/
├── schemas/
│   ├── network-access.ts            # M  NetworkProfile, BlockedSite.profiles
│   ├── network-access.test.ts       # M
│   ├── runners.ts                   # M  networkProfiles, deprecated networkAccess
│   ├── runners.test.ts              # M
│   ├── audit.ts                     # M  networkProfile
│   └── audit.test.ts                # M
├── routes.ts                        # M  new route in, old one out
├── routes.test.ts                   # M
├── route-access.ts                  # M  new route in, old one out
├── route-access.test.ts             # M
└── role-matrix.test.ts              # M
```

```text
packages/db/
├── src/schema/
│   └── app.ts                                 # M  table and column
├── migrations/
│   ├── 0104_runner_network_profiles.sql       # A  table, RLS, grants
│   ├── 0105_run_blocked_sites_profiles.sql    # A  profile_kinds
│   └── meta/                                  # M
└── test/
    ├── migrate.int.test.ts                    # M
    ├── rls.int.test.ts                        # M
    ├── tenant-isolation-catalog.int.test.ts   # M
    ├── run-blocked-sites-schema.test.ts       # M
    └── applied-migrations.sha256              # M
```

```text
packages/core/
├── src/
│   ├── runners/
│   │   ├── network-profiles.ts      # A  reader of both profiles and its fallback
│   │   ├── resolve.ts               # M
│   │   ├── network-policy.ts        # M
│   │   └── index.ts                 # M
│   ├── gateway/
│   │   ├── main.ts                  # M  one socket per profile
│   │   ├── policy.ts                # M  version 2
│   │   ├── server.ts                # M
│   │   ├── blocked-log.ts           # M  BlockedReport and its schema
│   │   └── index.ts                 # M
│   └── kube/
│       ├── job-spec.ts              # M  lock per container
│       ├── fake-gateway.ts          # M  a route per phase
│       └── fake-pod.mjs             # M  prompt calls wait for the agent phase
└── test/
    ├── runners/
    │   ├── network-profiles.int.test.ts   # A  reader and its fallback
    │   ├── network-policy.test.ts         # M
    │   └── resolve.int.test.ts            # M
    ├── gateway/
    │   ├── main.test.ts             # M
    │   ├── policy.test.ts           # M
    │   └── server.test.ts           # M
    └── kube/
        ├── job-spec.test.ts         # M
        ├── fake-gateway.test.ts     # M
        ├── fake-pod.test.ts         # M
        └── real-gateway.test.ts     # M
```

```text
apps/api/
├── src/
│   ├── runners/
│   │   ├── runners.service.ts       # M  save, create, read
│   │   ├── runners.controller.ts    # M  new route
│   │   └── runner-duplicate.ts      # M  copies both profiles
│   ├── projects/
│   │   └── projects.service.ts      # M  Default runner
│   ├── audit/
│   │   ├── audit-changes.ts         # M  names the profile
│   │   ├── audit-changes.test.ts    # M
│   │   ├── audit-view.ts            # M
│   │   ├── audit-view.test.ts       # M
│   │   └── audit.service.ts         # M  hides both request rows
│   └── runs/
│       └── runs.service.ts          # M  blocked sites read
└── test/
    ├── runners.int.test.ts          # M
    ├── runs.int.test.ts             # M
    ├── authz.int.test.ts            # M
    ├── scope.int.test.ts            # M
    └── helpers/
        └── runners.ts               # M
```

```text
apps/worker/
├── src/activities/
│   ├── run.activities.impl.ts         # M  profile per container, Secret size
│   ├── setup-test.activities.impl.ts  # M  Setup for both containers
│   ├── blocked-sites.ts               # M  kinds per profile
│   └── setup-test-events.ts           # M  uses BlockedReport
└── test/
    ├── run.activities.int.test.ts         # M
    └── setup-test.activities.int.test.ts  # M
```

```text
scripts/
├── smoke-broker.sh                  # M  policy version 2, mixed pods
├── broker-gate/
│   ├── pod.ts                       # M  a shared folder per profile, mixed pods
│   ├── main.ts                      # M
│   └── check.ts                     # M  which container is locked, not one flag per case
├── broker-gate-pod.test.ts          # M  parses the policy file
├── broker-gate-check.test.ts        # M  a mixed pod case; its own `version: 1` is the grant's and stays
└── runner-context.test.ts           # M  starts the bundle with the new policy, expects the new log line
```

```text
apps/web/
├── src/
│   ├── app/routes/
│   │   └── o.$org.p.$project.desk.runners.tsx   # M  profile in the URL, form key
│   ├── components/
│   │   ├── networkProfiles.ts                   # A  one entry per profile with all its texts
│   │   ├── index.ts                             # M  exports them
│   │   ├── RunnerNetworkFields.tsx              # M  texts per profile
│   │   ├── RunnerNetworkFields.stories.tsx      # M  Setup and Agent variants
│   │   ├── RunnerNetworkFields.test.tsx         # M
│   │   ├── RunBlockedSites.tsx                  # M  phases per site
│   │   ├── RunBlockedSites.stories.tsx          # M  BothPhases, NoPhase
│   │   ├── RunBlockedSites.test.tsx             # M
│   │   └── AuditRow.stories.tsx                 # M  RunnerNetworkChanged, RunnerNetworkChangedBeforeProfiles
│   ├── screens/
│   │   ├── DeskRunnerNetwork.tsx                # M  profile dropdown above the form
│   │   ├── desk.stories.tsx                     # M  dropdown, two new stories
│   │   ├── runDetail.stories.tsx                # M  RunBlockedSites shows phases
│   │   └── storyIds.ts                          # M  new story ids
│   ├── features/
│   │   ├── runners/
│   │   │   ├── map.ts                           # M
│   │   │   └── mutations.ts                     # M  saves one profile
│   │   ├── runs/
│   │   │   └── detail.map.ts                    # M
│   │   └── audit/
│   │       ├── describeAction.ts                # M  new key beside the old one
│   │       └── describeAction.test.ts           # M
│   └── mocks/
│       ├── runners.ts                           # M  networkDrafts, runnerAuditRows
│       ├── runDetail.tsx                        # M  blockedSites
│       ├── dto/
│       │   ├── runners.ts                       # M
│       │   └── runs.ts                          # M
│       └── msw/
│           ├── db.ts                            # M
│           ├── handlers.ts                      # M
│           └── contract.test.ts                 # M
└── e2e/
    ├── local/
    │   ├── helpers.ts                           # M  no profile given sets both
    │   └── run-network-access.spec.ts           # M
    └── mock/
        ├── runners-network.spec.ts              # M
        ├── run-blocked-sites.spec.ts            # M
        └── project-audit.spec.ts                # M
```

```text
docs/
├── adr/
│   ├── 0104-access-control-rbac.md                   # M  hidden audit request row
│   ├── 0107-run-sandbox-and-secrets.md               # M  Access, Job and pod, Network, gaps
│   ├── 0108-run-lifecycle.md                         # M  a new pod reads the profiles
│   ├── 0109-capacity-and-admission.md                # M  limit on a mixed pod
│   ├── 0110-live-view-terminal-sse-transcript.md     # M  profiles on blocked sites
│   └── 0113-build-ci-and-deployment.md               # M  deploy order, both roll-over limits
├── conventions/
│   └── security.md                                   # M  run pod rules
├── superpowers/specs/
│   └── 2026-12-27-run-network-access-design.md       # M  every statement this change makes untrue
└── runbooks/
    ├── platform-setup.md                             # M
    └── network-access-cluster-check.md               # M
```

### Third-party libraries

None new.

### Services and integrations

| Service | New or existing | How it is used |
| ------- | --------------- | -------------- |
| Kubernetes | existing | One more emptyDir per locked profile; lock per container |
| Postgres | existing | One new table, one new column |
| Credential broker | existing | Its code does not change |

### Configuration

No new setting, flag, env var or secret. The constant `GATEWAY_SHARED_DIR` now names the parent folder of the per-profile folders.

### Other decisions

**Worker**

- No workflow change and no `patched()`. Both starts stay in `createRunSecretAndJob` and `createSetupTestJob`.
- Profile per container:

| Pod | `setup` container | `agent` container |
| --- | ----------------- | ----------------- |
| Fresh run with a setup script | setup | agent |
| Fresh run with no setup script, plugins in setup (#743) | setup | agent |
| Any other fresh run with no setup script | none | agent |
| Resume, requeue or reopen that continues the saved session | none | agent |
| Setup test | setup | setup |

- Only profiles of containers the pod really has count. Setup Limited with Agent run Full, on a resume, is today's Full pod.
- **Always reachable.** Both profiles get today's full list, built once: the model API, the run's repository, its ticket and the Gateway secret hosts. A setup test keeps its own list: no ticket, and the model API and Gateway sites without credentials.
- `UNSET_NETWORK` (Full) and `NO_NETWORK` (None) apply to both profiles as they do today.
- Retry rules are unchanged: the policy stays one key of the Job Secret, so `grantKept`, `isLocked` and the emptying of a leftover policy keep working.

**Pod**

- `LockedPodInput` says which containers are locked and by which profile. The pod gets the gateway when at least one is.
- Each locked profile has its own emptyDir, `gateway-shared-<profile>`, mounted read-only in its container at today's path `/run/agentdesk-gateway`. So `room.sh`, `entrypoint.sh` and the attach scripts do not change. The gVisor annotations are written per volume.
- Mixed pod (one container Full, one locked):
  - The Full container has today's Full shape: `RuntimeDefault` seccomp, broker proxy env, broker CA mount, no room.
  - The locked one has the locked shape.
  - CPU and memory limits are on the pod only, none on either container: the worker refuses a locked pod whose container has its own limit.
  - `ndots:1` applies to the whole pod, and the platform env names of both shapes are reserved.
- A Full `setup` can see the broker proxy key, as in a Full pod today, and could leave it on the workspace volume. The locked agent still cannot use it to reach the broker directly: its only way out is its gateway socket. This is an escape case in the image check.
- `BROKER_CA_PATH` lies on a volume both containers share. A Full container mounts a file there; a locked one copies over it.
- `fetch-tools` runs when the container that installs the tools is locked: `setup` when the pod has one, else `agent`.
- Repository plugins install in the `setup` container, under Setup, on a fresh start with plugins in setup (#743: the agent is Claude Code or Codex, the runner has no Setup only secrets and, without a setup script, Agent run is not Full). Otherwise they install in the `agent` container, under Agent run: they never run beside Setup only secrets, and a resume installs nothing (ADR-0107).
- Rules reach the pod only as a mounted file.

**Policy file and secrets**

- The policy file becomes `{ version: 2, profiles: { <profile>: { rules, always } } }`, holding only the locked profiles in use. In a locked shape the gateway alone keeps the proxy key and the policy.
- A Secret holds at most 1 MiB. Two policies at the very top of the limits are about 1.0 MB, and project variables may add 256 KiB. The worker adds up the Secret's size before writing and refuses the start with "the network limit could not be set up" when it does not fit. Real rules are far shorter (1,000 rules of 60 characters are 60 KB). This is a known gap in ADR-0107.

**Blocked log and live updates**

- The log line gets its own type and Zod schema in core, `BlockedReport { host, kind, profile? }`, used by `onBlocked`, `createBlockedLog`, the fake cluster, the worker's parser and both sinks.
- The gateway sets `profile` from the socket the request came in on, so code in the run cannot fake it.
- A line with no profile, or one the worker does not know, still stores the site, with nothing in `profile_kinds` for that line. Pods started before the release write such lines.
- The worker's in-memory batch keeps the kinds per profile.
- The status frame is unchanged. The count rises per site. A second profile added to a listed site shows at the next load.
- No run event per blocked site. Setup test events keep their payload.

**Failure and scale**

- The startup probe passes only when every socket answers. Any failure ends the start with today's reason; nothing runs open.
- When `setup` fails or times out, the `agent` container never starts, so its profile is never used.
- When `setup` is Full and `agent` cannot be locked, setup may already have run; the agent does not start (exit 84).
- Runner lists load profiles in one `inArray` query.

**ADRs.** No new ADR; ADR-0107 covers the topic. The ADRs in the folder structure are updated in the same PR. ADR-0107 also says the blocked log line is "host only"; the code logs host and kind, and that wording is fixed too.

**The #697 spec.** `docs/superpowers/specs/2026-12-27-run-network-access-design.md` is updated in the same PR, together with ADR-0107: the PR that builds this change. Every statement this change makes untrue is corrected, wherever it stands. Ids are kept and nothing else is rewritten. Line numbers below are at `92ebea35`.

| Part of that spec | What changes |
| ----------------- | ------------ |
| Summary, Actors | One setting per runner; who is held to which profile; "The run" includes its setup script |
| Business rules, in both places they stand (`## Business rules` and the table under `## E2E requirements`) | BR-1 to BR-5, BR-7, BR-26, BR-29, BR-30, BR-32, BR-38, BR-40, BR-45, BR-46 |
| States, Lifecycle | Which profile a kept, new or resumed pod uses; create and duplicate |
| Limits and validation | "The setup script, setup tests and runs follow the same rules" (line 140); 500 rules, now per profile |
| Architecture | Contracts, Worker, Locked pod (gateway, volumes, mixed pod), Rollout order |
| Data model | `runners` columns as fallback, `runner_network_profiles`, `profile_kinds` |
| API | The save route and its naming note, `networkProfiles`, `BlockedSite.profiles`, the audit entry |
| Other decisions | The blocked-site log line, the policy file, the setup test statement |
| UI | The tab and its form (694-695), when a change applies (742), the audit row text (776), always reachable and the text under it (749-750), the flows for a change while a run is going and for a new or duplicated runner (713-719) |
| Testing | The BR-26 row (824); T-6, T-13, T-15, T-22 where they speak of one setting or one lock for the whole pod; T-34 (883) |
| E2E cases | TC-26.2 (1291); TC-40.1 (1368) and TC-40.4 (1371) for the audit sentence; the cases that send `PUT .../network-access` (TC-41.3, TC-41.4, TC-42.1, TC-42.2); the cases of the rules above where their steps or expected texts change |

- Before calling it done, the builder also searches the file for "setting", "same rules", "network-access", "networkAccess" and "network access on".
- Its version marker is stamped again with the dev-plan script, never by hand.
- The #697 plan names the spec's old hash, so the script's `check` then calls that plan `stale`. That plan is already built (#727) and is not changed.

## UI and Storybook

Screens and components this changes:

- `/o/$org/p/$project/desk/runners?tab=network` (`DeskRunnerNetwork`): a "Profile" dropdown first, above the read-only line, the save error and the form. No new route or tab. Each option shows its name and line. States: each profile shown, profile list open, unsaved, saving (dropdown disabled), line error, save error, read-only (dropdown works, fields do not), package manager list open, phone. Loading, load error, empty and permission denied stay the Runners page's own.
- `RunnerNetworkFields`: takes the profile and shows its own texts; the level, sites and checkbox look as today. States: Setup and Agent run, level list open, Limited with no rules, None, Full, line error, saving, read-only.
- `RunBlockedSites` on the run page: the phases of each site, with the "some paths" mark per phase. States: one phase per site, both phases with the mark on either, both or none of them, an old line with no phase, collapsed, one site, a long site name (cut, phase kept), paged, page loading, loading, error.
- Audit pages (`AuditRow`): the sentence names the profile in bold. The changes table keeps its three rows (Network access, Allowed sites, Allow package managers) and gets no "Profile" row. An entry from before profiles looks as today.
- `components/networkProfiles.ts` (new): the texts of each profile. The build changes it from what is drawn: see "One entry per profile" below.
- Reused as is: `CardSelect` (the dropdown; no new component), `PackageManagerListDialog`, `Pagination`, `Banner`, `Toast`.
- No change: Setup script tab, onboarding, setup test log and banner.

User flows:

- **Edit.** Open the tab (Setup shows first), pick a profile, edit the level, sites or checkbox, Save changes, toast. Only that profile is sent and changed.
- **Switch.** Switching the profile with unsaved edits drops them, as leaving the tab or runner does.
- **Refused save.** As today, on the profile it came from: the input is kept and the sites box takes the focus. The refusal is dropped when the profile changes.
- **Address.** The picked profile is in the URL as `profile`. The first profile leaves it out; a bad value falls back to the first. Opening another runner or leaving the Network access tab drops it.
- **Blocked.** Blocked sites names the phase or phases, live and after the run ends. A phase added to a listed site shows at the next load.
- **Setup fails after a blocked call.** The existing "setup failed" notice shows, and Blocked sites shows the site with Setup.

Behaviour and data:

- Key the form, the save state map and the remount by runner and profile. The dropdown sits outside the part keyed by profile: `CardSelect` picks on arrow keys with its list open, so a remount would close the list and lose the focus. The form changes without moving the focus.
- **One entry per profile.** All of a profile's texts live in one entry, so adding a phase means adding one entry (the human's change after the stories). `components/networkProfiles.ts` is one record keyed by the contracts `NetworkProfile` enum, each entry with: name, description, when a change applies, always-reachable heading, ticket line, optional setup test paragraph. A profile without an entry fails typecheck. The order is the enum's order. The dropdown, `RunnerNetworkFields`, Blocked sites, the toast and the audit wording (`features/audit/describeAction.ts`) all read it.
- The next stories spread these texts over `components/networkProfiles.ts` (names), `screens/DeskRunnerNetwork.tsx` (`PROFILE_DESCRIPTIONS`) and `components/RunnerNetworkFields.tsx` (`PROFILE_TEXT`), with a local enum. The build must not keep that. What a person sees does not change.
- Values come from the runner list query. A save invalidates `runnersKey` and the runner key; no optimistic update. The contracts request schema validates one profile.
- Blocked sites keeps its query, paging and live count. `kind` gives the mark only when `profiles` is empty.
- Role: `setup:update` edits; `setup:read` only is read-only and can switch; member and viewer have no Runners page. `run:read` sees the phase, no rule and no link to the setting. The API is the authority.
- Layout: the dropdown is first in the scrolling body; header, tabs and footer stay fixed. In Blocked sites the site name is cut first, the phase never.
- Tokens only, no new color, font or spacing. The phase uses the existing muted `.mark` style and is text, never color only.

Copy (all other copy, level descriptions included, stays):

| Where | Text |
| ----- | ---- |
| Dropdown label | "Profile" |
| Option Setup | "Setup": "Runs the setup script and setup tests. Installs packages, tools and plugins. With Setup only secrets or OpenCode, a run installs plugins under Agent run." |
| Option Agent run | "Agent run": "Runs the agent and its tools." |
| Setup, when a change applies | "Runs and setup tests that start after you save use the new setting for their setup script. A resumed run does not run its setup script again: it uses only the Agent run setting." |
| Agent run, when a change applies | "Runs that start after you save use the new setting. So do runs that come back from a pause, a stop or the queue. A running run keeps its old one: stop its session to cut it off, and resume it to pick up the change. A resumed run does not run setup again, so only this profile applies to it." |
| Setup, always reachable: heading | "At every level, the setup script can reach:" |
| Setup, always reachable: list | Today's four lines, the ticket line with "(a setup test has none)" |
| Setup, below the list | "Setup tests use this profile too, but do not get the Gateway secrets or the agent's credential." |
| Agent run, always reachable: heading | "At every level, the agent can reach:" |
| Agent run, always reachable: list | Today's four lines, the ticket line as "The run's ticket on the ticket source"; no setup test paragraph |
| Blocked site, one phase | "example.com, Setup" |
| Blocked site, some paths | "example.com, Agent run (some paths)" |
| Blocked site, both phases | "example.com, Setup, Agent run (some paths)": phases in profile order |
| Blocked site, no phase | As today: "example.com" or "example.com, some paths" |
| Toast | "Setup network access saved" / "Agent run network access saved" |
| Audit entry | "updated network access for the **Setup** profile on runner **Large build**": the profile and the runner name are bold, as the actor's name before them. The same with "Agent run" |
| Audit entry, runner name unknown | "updated network access for the **Setup** profile on a runner". The same with "Agent run" |
| Audit entry from before profiles (`networkProfile` null) | As today: "updated the network access on runner **Large build**", or "updated the network access on a runner" |

New stories: `DeskRunnerNetworkAgent`, `DeskRunnerNetworkProfileOpen`, `RunnerNetworkFields` `Agent`, `RunBlockedSites` `BothPhases` and `NoPhase`, `AuditRow` `RunnerNetworkChangedBeforeProfiles`. The others exist today and are redrawn. New screen stories are listed in `screens/storyIds.ts` `screenStories`.

Next stories: `apps/web/design/next-stories/network-phase-profiles/`, approved by the human:

- `Next/network-phase-profiles/Screens/Desk`: #DeskRunnerNetworkAgent, #DeskRunnerNetworkProfileOpen, #DeskRunnerNetworkLimited, #DeskRunnerNetworkLevelOpen, #DeskRunnerNetworkNoRules, #DeskRunnerNetworkNone, #DeskRunnerNetworkFull, #DeskRunnerNetworkDirty, #DeskRunnerNetworkSaving, #DeskRunnerNetworkLineError, #DeskRunnerNetworkSaveError, #DeskRunnerNetworkReadOnly, #DeskRunnerNetworkPackageList, #DeskRunnerNetworkPhone
- `Next/network-phase-profiles/Components/RunnerNetworkFields`: #Agent, #Limited, #LevelOpen, #LimitedNoRules, #None, #Full, #LineError, #Saving, #ReadOnly
- `Next/network-phase-profiles/Components/RunBlockedSites`: #BothPhases, #NoPhase, #Few, #Collapsed, #One, #LongName, #Paged, #PageLoading
- `Next/network-phase-profiles/Screens/Run detail`: #RunBlockedSites, #RunBlockedSitesCollapsed, #RunBlockedSitesEnded, #RunBlockedSitesQueued, #RunBlockedSitesReconnecting, #RunBlockedSitesPaged, #RunBlockedSitesPageLoading
- `Next/network-phase-profiles/Components/AuditRow`: #RunnerNetworkChanged, #RunnerNetworkChangedBeforeProfiles

**Blocker: stories first.** The plan's first task promotes the next stories into `apps/web/src`; before it is done, no task that implements this UI in `apps/web/src/{app,features}` or wires it to data starts. No UI implementation work begins until that is done.

## Testing

Confirmed by the human at planning time.

Where tests live:

- contracts: `packages/contracts/src`
- db int: `packages/db/test`
- core: `packages/core/test/{runners,kube,gateway}`
- api int: `apps/api/test/{runners,runs,authz,scope}.int.test.ts`
- worker int: `apps/worker/test/{run.activities,setup-test.activities}.int.test.ts`
- web: component and route tests beside the source, plus stories
- image: `scripts/smoke-broker.sh` with `scripts/broker-gate/pod.ts` (CI job `images / build`)
- mock e2e: the `runners-network`, `run-blocked-sites` and `project-audit` specs in `apps/web/e2e/mock`
- local e2e: `apps/web/e2e/local/run-network-access.spec.ts`

| Rule | Behaviour | Layer | Where the test lives | E2E env |
| ---- | --------- | ----- | -------------------- | ------- |
| BR-1 | The dropdown shows both names and lines, exact text | component/story, e2e | web | mock |
| BR-2 | The form shows the picked profile | component/story, e2e | web | mock |
| BR-3 | One profile saved, the other unchanged | contract, integration, e2e | contracts, api int | mock, local |
| BR-4 | Unsaved edits are dropped on a switch; back shows the saved values | component/story, e2e | web | mock |
| BR-5 | A bad line changes nothing in either profile | contract, integration, e2e | contracts, api int | mock |
| BR-6 | Created and Default runners: both profiles Limited, package managers on, no sites | integration, e2e | api int | mock, local |
| BR-7 | A runner from before the release shows its values in both | integration, e2e | core int (reader), api int | mock (display) |
| BR-8 | Duplicate copies both | integration, e2e | api int | mock |
| BR-9 | Setup is held to Setup | unit, integration, e2e | core, worker int, image | local |
| BR-10 | The agent is held to Agent run from its first call | unit, integration, e2e | core, worker int, image | local |
| BR-11 | Nothing left by setup widens the agent | unit, integration | core (Job spec), image | — |
| BR-12 | Mixed levels, both orders | unit, integration, e2e | core (Job spec), worker int, image | local |
| BR-13 | A setup test uses Setup in both its containers | unit, integration, e2e | core (Job spec), worker int | local |
| BR-14 | Setup fails or times out; the agent never starts | integration, e2e | existing `images/runner/test/entrypoint.test.ts`, worker int | local (fails) |
| BR-15 | A save during a run, also during setup, changes nothing in it | integration, e2e | worker int | local |
| BR-16 | A new pod or setup test takes the saved values | integration, e2e | worker int | local |
| BR-17 | Resume, reopen and requeue use Agent run only | unit, integration, e2e | core (Job spec), worker int | local |
| BR-18 | A correct run works at any pair | integration, e2e | worker int, image | local (mixed pairs) |
| BR-19 | The limit cannot be put in place | integration, e2e | worker int, image | mock (text) |
| BR-20 | Phase on blocked sites, one entry for both | integration, component/story, e2e | db int, worker int, api int, web | mock, local |
| BR-21 | Old sites without a phase | integration, component/story, e2e | db int, api int, web | mock |
| BR-22 | The setup test log names the site, no phase | integration, component/story, e2e | worker int, web | local (existing TC-26.1 and TC-31.1 of #697, on the Setup profile) |
| BR-23 | Audit entry with profile, old and new values. Mock: the new sentence, a changes table with exactly today's three rows (no "Profile" row), and one old entry with today's words. Local: a save of each profile gives an entry naming that profile | integration, component/story, e2e | api int, web | mock, local |
| BR-24 | Member and viewer are refused | contract, integration, e2e | contracts, api int | mock, local |
| BR-25 | Another project or org gets not found | integration, e2e | api int | local |
| BR-26 | Read-only with profile switching | integration, component/story, e2e | api int, web | mock |
| BR-27 | Two admins at once: different profiles both kept; same profile, last save wins, both audited | integration, e2e | api int | local |
| BR-28 | Each profile's text on when a change applies, and that a resumed run uses only Agent run, exact sentence on Agent run | component/story, e2e | web | mock |
| — | Both profiles of a run hold the same always-reachable list, at different levels too; a setup test keeps its own, with no ticket | unit | core `network-policy.test.ts` | — |
| — | A runner with only the old columns (Full, Limited with rules, None) reads the same for both; with one row, the other profile is None even when the columns say Full (either row missing) | integration | core int | — |
| — | The first save writes both rows, the unsaved profile with the old values; the old columns are unchanged | integration | api int | — |
| — | `networkAccess` equals Agent run, also after a Setup save and after an Agent run save; the old route answers 404 and stores nothing | integration | api int | — |
| — | Migration, from the last one before this change, in two orgs: empty table, the list check on `profile_code` (`setup` and `agent` accepted; `post-run`, `Setup` and an empty text refused with the check's name), the other checks, one row per runner and `profile_code`, cascade, RLS, grants; old blocked rows get `{}`; an old worker's upsert works | integration | db `migrate.int.test.ts` | — |
| — | Adding a profile: `networkProfiles`, the route parameter, `BlockedSite.profiles` and the audit field take their names from `NetworkProfile`; keys are compared with `NetworkProfile.options`, not a typed-out pair | contract | contracts | — |
| — | Adding a profile, reader called with `post-run`: a runner with its two rows reads None, no row written, no error; a runner with no row and columns at Full reads Full for `setup` and `agent`, None for `post-run` | integration | core int | — |
| — | Adding a profile, the step of the first save that picks the rows to write, called with `post-run`: fills `setup` and `agent` from the columns and gives `post-run` nothing from them | integration | core int | — |
| — | A save on a runner that has one row and lacks another never fills the missing one from the columns; saving the missing profile creates its row | integration | api int | — |
| — | The values in the check on `profile_code` (read with `pg_get_constraintdef`) and `NetworkProfile.options` are equal sets | integration | core `network-profiles.int.test.ts` (`db` imports no other package) | — |
| — | The reader, called with only `setup` on a runner that has both rows, returns `setup` alone and no error | integration | core int | — |
| — | A blocked site whose `profile_kinds` also holds `post-run` is returned with its known profiles only | integration | api `runs.int.test.ts` | — |
| — | Every value of `NetworkProfile.options` is a valid container name and fits in `gateway-shared-<profile>`: lower case, digits and inner hyphens, at most 32 characters | contract | contracts | — |
| — | The policy file holds exactly the locked profiles it is given, for each value of `NetworkProfile.options`; `networkPolicyOf` takes no profile name | unit | core | — |
| — | Create, Default runner and duplicate write one row for each of `NetworkProfile.options` | integration | api int | — |
| — | The exact audit sentence for Setup and for Agent run, each with and without a runner name, profile and runner name bold; an entry with no profile keeps today's words, with and without a runner name | unit | web `describeAction.test.ts` | — |
| — | The dropdown shows one entry per profile value; a value with no entry in `components/networkProfiles.ts` fails `pnpm typecheck`, pinned with `// @ts-expect-error` | component/story, typecheck | web | — |
| — | First start, retry, resume, requeue and reopen each read the saved profiles; a retry leaves no policy of the failed attempt | integration | worker int | — |
| — | Only profiles of containers the pod has count: Setup Limited with Agent run Full, resumed, is a Full pod | integration | worker int | — |
| — | No setup script and no plugins in setup: one container under Agent run, the clone and tool install included | unit, integration | core (Job spec), worker int | — |
| — | Setup Full and the agent cannot be locked: the agent does not start and the reason is shown | integration | worker int, image | — |
| — | Too large a Secret is refused with BR-19's reason, no Secret and no Job; just under the limit starts | integration | worker int | — |
| — | A log line with no or an unknown profile stores the site, counted once, with nothing in `profile_kinds`; a later line with a known profile adds it and leaves the count | integration | worker int | — |
| — | Setup then agent merge into one row, the count rises once; a second read of the log changes nothing; two followers at once lose no profile | integration | worker int | — |
| — | One socket failing, probe with one socket silent, version 1 policy refused | unit | core `test/gateway` | — |

Main local flow (BR-9, BR-10, BR-20): Setup allows `pkg.e2e.test`, Agent run does not. A call queued during a held setup gets 200. After release the agent's same call gets 403, and the run page lists the site under the agent phase only.

BR-18 local: Setup Full with Agent run None, and Setup None with Agent run Full. Each reads its ticket, clones, calls the model, pushes and opens a pull request. The equal pairs are the existing BR-20 cases of #697.

Existing tests whose rule changes are rewritten, never just deleted:

- #697 TC-26.2 ("a setup test and a run block the same calls"): a setup test follows Setup and the agent follows Agent run. The #697 spec changes with it; documents have no test, so review checks that the spec and the test titles agree.
- The old audit sentence "updated the network access on runner …":
  - `apps/web/e2e/mock/project-audit.spec.ts` TC-40.4 (line 337): its entry gets a profile and the new sentence.
  - `apps/web/e2e/local/run-network-access.spec.ts` `auditRows` and `openEntry` (lines 793, 800), used by TC-40.1 to TC-40.3 and TC-44.1: they take the profile and find rows by the new sentence. `networkOf` there reads `networkProfiles`, not the deprecated `networkAccess`.
  - `apps/web/src/features/audit/describeAction.test.ts` (lines 95-96) stays as the case for an entry with no profile, and the old route's words (lines 100-101) stay.
- `run.activities.int.test.ts` "a run takes its runner's network access", `network-policy.test.ts`, the `runners.networkAccess` entries in the contracts, `authz` and `scope` tests, and MSW `contract.test.ts`: per profile and on the new route.

Determinism:

- Phase order comes from `--fake-setup-hold` and `release-setup`, never sleeps.
- "The agent never starts" is asserted after the run reached its failed state, from the pod's files.
- "Keeps its profile" reads the save back before the next call.
- Blocked sites are polled to the expected count, then compared as sets of site and phase.
- For two admins at once, the test compares the last answer with the stored value, not a fixed winner.

No workflow or replay test: no workflow code changes. Every plan task still names its failing test first.

### Not provable by e2e

- BR-11: the fake pod has no room or containers. Proven by the Job spec and the built image.
- The refusal behind BR-19: the fake cluster has no lock to lose. Worker integration and image; mock shows only the text.
- The fallback behind BR-7: the local stack never has a runner without rows. Core and api integration; mock shows only the display.
- BR-14's timeout: the fake runs no script. `entrypoint.test.ts`.
- A new profile needs only one value, one entry with its texts and a one-line migration: no user sees it in this change. Contract, core, api and db integration, and web. No test stores a row with a third name, since the database refuses it. Running a real third phase is not covered: it needs its own container, which this change does not add.
- The roll-over limit for a duplicate: accepted by the human as a known limit, so it has no test.
- The Secret size refusal: worker integration.
- `networkAccess` for old tabs, and log lines with no profile: only an old web app or an old pod shows them. Api and worker integration.

### Fakes and fixtures

No network in tests. Existing: the real gateway code in `FakeKubeGateway`, `*.e2e.test` names on the dev fake hosts, `MemorySecretStore`, MSW, the broker gate hosts.

Changed fake pod, one route per phase (the gateway, or direct for Full):

- Prompt calls (`--fake-broker-calls`) start only when the agent phase starts, after setup passed. On a resume they start as today.
- Calls queued in the `broker-calls` file while `--fake-setup-hold` holds setup use Setup's route; later ones use the agent container's route.
- In a setup test both routes are Setup's.
- A named `session` opened in setup is closed at the switch.
- `fake-pod.test.ts` gets a case for each, and one that a failed setup sends no prompt call.

Changed or new fixtures:

- `mocks/dto/runners.ts`: runners whose profiles differ, and one from before the release. MSW's new runner has both profiles Limited with package managers on.
- `mocks/dto/runs.ts`: sites blocked in setup, in agent, in both, and with no phase.
- `mocks/msw/{db,handlers}.ts`: per profile, all parsed by `mocks/msw/contract.test.ts`.
- `setRunnerNetworkById` in `e2e/local/helpers.ts` and `apps/api/test/helpers/runners.ts`: no profile given sets both, so other specs keep their meaning.
- New api helper: a runner with only the old columns (its rows deleted as the owner inside the org's context).

### Security tests

Real guard and RLS, never mocked.

- The new `PUT`, for both profiles: owner and admin allowed; member and viewer 403, also for an unknown runner id; P1 admin on a P2 runner 404; org B 404; signed out 401; `setup:read` alone cannot save. The same list for the reads that carry the profiles.
- Unknown profile name: 400, no row, no audit entry.
- `runner_network_profiles`: two-org RLS leak test, forced RLS, project filter.
- Image, from the agent and an attached terminal, for Setup/Agent run pairs Full/Limited, Limited/Limited and None/Limited, each attempt with an allowed call as control:
  - no Setup socket, volume or policy file;
  - the broker proxy key, written to `/workspace` by a Full setup, does not reach the broker directly or widen the agent;
  - a background process left by setup is gone and carries no traffic.
- Image, the CA file at `BROKER_CA_PATH`, both orders (Full setup then locked agent; locked setup then Full agent): an HTTPS call works in each container.
- The profile of a blocked site comes from the socket: a request naming another profile in a header or Host does not change it. The worker treats the log line as untrusted, and the host stays redacted.
- Audit pages, project and org: the request rows of the old and the new route are both hidden; the change entries of both still show; old entries keep their wording.
- Webhooks and terminal attach authorization: not changed.

### Coverage risks

Nothing is lowered.

- `run-sandbox` (86 lines, 65 branches): covered by the Job spec cases by level pair, no script, resume and setup test.
- `run-network-gateway` (90, 85): covered by one socket failing, the probe with one socket silent, and the version 1 policy refused.
- `images/runner` is not measured; the image check covers it.

## Today and what to build

Confirmed by the human at planning time. Checked against the code at `92ebea35`.

### Today

| Part of the requirement | Today | What the code does now | Where |
| ----------------------- | ----- | ---------------------- | ----- |
| #697 landed first | exists | Merged as 9c4a4bfd (#727) | `main` |
| Profile picker on the tab | missing | One form per runner | `apps/web/src/components/RunnerNetworkFields.tsx:34-132`, `apps/web/src/screens/DeskRunnerNetwork.tsx:28-95` |
| Profile values | missing | One `networkAccess` on `RunnerDto`; the value shape exists | `packages/contracts/src/schemas/runners.ts:50`, `packages/contracts/src/schemas/network-access.ts:129-157` |
| Storage | partial | Three columns on `runners` | `packages/db/src/schema/app.ts:288-294` |
| Save route | partial | `PUT …/network-access`, no profile; audits only a real change | `packages/contracts/src/route-access.ts:100`, `apps/api/src/runners/runners.service.ts:509-546` |
| Read permission | exists | `setup:read` | `packages/contracts/src/route-access.ts:95,97` |
| New runner, new project, duplicate | partial | Work for one value | `apps/api/src/runners/runners.service.ts:429`, `apps/api/src/projects/projects.service.ts:931-940`, `apps/api/src/runners/runner-duplicate.ts:58-66,161-168` |
| Each phase under its own rules | missing | One policy per pod, read and compiled once | `packages/core/src/kube/job-spec.ts:160,467`, `packages/core/src/gateway/main.ts:47`, `packages/core/src/gateway/server.ts:195` |
| Mixed levels | missing | `locked` is one flag for the whole pod | `packages/core/src/kube/job-spec.ts:505` |
| Setup phase | partial | `setup` init container only on a fresh start with a script | `packages/core/src/kube/job-spec.ts:610-619,768`, `images/runner/entrypoint.sh:384-516` |
| Setup test under Setup | partial | One policy from the one setting; two containers when there is a script | `apps/worker/src/activities/setup-test.activities.impl.ts:281-287,411`, `packages/core/src/kube/job-spec.ts:818-850` |
| Setup failure stays in setup | exists | Setup exits 78, the agent never starts | `images/runner/entrypoint.sh:504-506` |
| New pods only | exists | The setting is read at each pod start | `apps/worker/src/activities/run.activities.impl.ts:1406-1407` |
| Blocked sites per phase | missing | Log line is `{host, kind}`; one row per run and host | `packages/core/src/gateway/blocked-log.ts:13`, `packages/db/src/schema/app.ts:886` |
| Audit | partial | Old and new values, no profile | `apps/api/src/audit/audit-changes.ts:45,216-240`, `packages/contracts/src/schemas/audit.ts:73-75` |
| E2E with real phases | missing | The fake pod is one process with one proxy; its calls start before setup ends | `packages/core/src/kube/fake-gateway.ts:393-431,511-529`, `packages/core/src/kube/fake-pod.mjs:653` |

### Work items

| Id | Build or change | Today | Where | For |
| -- | --------------- | ----- | ----- | --- |
| WI-1 | New: profile enum, `networkProfiles` on `RunnerDto` (deprecated `networkAccess` stays, agent values), `profiles` on `BlockedSite`, `networkProfile` on the audit entry, save route per profile and its access entry | One setting: `network-access.ts:129-160`, `routes.ts:672` | `packages/contracts` | BR-1 to BR-3, BR-20, BR-23 to BR-26 |
| WI-2 | New: table `runner_network_profiles` (primary key `runner_id`, `profile_code`; check `runner_network_profiles_profile_code_check`: `setup`, `agent`) with RLS, FORCE, grants; column `profile_kinds` on `run_blocked_sites` | Three runner columns: `app.ts:289-294` | `packages/db` | BR-3, BR-7, BR-20, BR-21 |
| WI-3 | New: one reader of both profiles; old columns only when the runner has no profile row, else a missing profile is None. It asks only for the codes it is given (default `NetworkProfile.options`) and ignores other rows, so a later profile needs no row, only the migration that widens the check, and the old columns never answer for a later profile | `resolve.ts:14-23` | `packages/core/src/runners` | BR-6, BR-7, BR-16 |
| WI-4 | Change: policy version 2, one socket and one blocked log per profile, own log line type `BlockedReport`, probe of every socket | `gateway/main.ts:41-85`, `policy.ts:13-30`, `blocked-log.ts:6-14` | `packages/core/src/gateway` | BR-9 to BR-12, BR-19, BR-20 |
| WI-5 | Change: lock per container, one shared volume per profile, gVisor notes per volume, mixed pods | One `locked` flag: `job-spec.ts:505-593,646-649,687` | `packages/core/src/kube/job-spec.ts` | BR-9 to BR-13, BR-17, BR-18 |
| WI-6 | Change: the worker starts runs and setup tests with the right profiles, checks the Secret's size, stores the profile of each blocked site | `run.activities.impl.ts:1406-1407,1635-1642,1696`, `setup-test.activities.impl.ts:262-287,397-413`, `blocked-sites.ts:18-171` | `apps/worker` | BR-9 to BR-22 |
| WI-7 | Change: save per profile; create and the Default runner write both as Limited with package managers on, duplicate copies both; the audit entry names the profile, request rows of the old and new route hidden; blocked sites read | `runners.service.ts:121-135,429,509-546`, `projects.service.ts:931-940`, `runner-duplicate.ts:58-66,159-168`, `audit-changes.ts:216-245`, `audit.service.ts:21`, `runs.service.ts:973-992` | `apps/api` | BR-3, BR-5 to BR-8, BR-20, BR-21, BR-23 to BR-27 |
| WI-8 | Change: start by promoting the approved next stories with `next-stories.mjs`, then put all of a profile's texts in one entry per profile in `components/networkProfiles.ts`, keyed by the contracts enum; profile dropdown kept outside the part keyed by profile, form keyed by runner and profile, copy, blocked site phase, audit wording, stories, mocks; both profiles' texts say a resumed run uses only Agent run | `DeskRunnerNetwork.tsx`, `RunnerNetworkFields.tsx`, `RunBlockedSites.tsx`, `describeAction.ts:68,79` | `apps/web` | BR-1 to BR-5, BR-20, BR-21, BR-23, BR-26, BR-28 |
| WI-9 | Change: fake cluster with a gateway or a direct route per phase; prompt calls wait for the agent phase; calls queued in a held setup use Setup | One env and one gateway: `fake-gateway.ts:411-567`, `fake-pod.mjs:653` | `packages/core/src/kube` | The local e2e of BR-9, BR-10, BR-12, BR-13, BR-20 |
| WI-10 | Change: built-image check with setup and agent under different profiles, both mixed orders | One policy: `scripts/broker-gate/pod.ts:376-391`, `scripts/smoke-broker.sh` | `scripts` | BR-11, BR-12, BR-18, BR-19 |
| WI-11 | Change: ADR 0104, 0107, 0108, 0109, 0110, 0113, `security.md`, `platform-setup.md`, `network-access-cluster-check.md`; ADR-0113 states both roll-over limits (save and duplicate); the #697 spec wherever this change makes it untrue, then restamped with the dev-plan script | One setting per pod | `docs` | The requirement's open question 2 |
| WI-12 | Change: mock and local e2e | Network, blocked-site and audit specs in `apps/web/e2e/{mock,local}`; they find audit rows by the old sentence (`e2e/mock/project-audit.spec.ts:337`, `e2e/local/run-network-access.spec.ts:793,800`) | `apps/web/e2e` | Every BR with an e2e |

### Reuse

- `parseNetworkRule`, `PutRunnerNetworkAccessRequest`, `PACKAGE_MANAGER_GROUPS` (`packages/contracts/src/schemas/network-access.ts`): WI-1, WI-7, WI-8.
- `alwaysReachable`, `networkPolicyOf` (`packages/core/src/runners/network-policy.ts`): WI-3, WI-6.
- `startGateway` (`packages/core/src/gateway/server.ts:29-42`): already one policy, listener and `onBlocked` per call. WI-4.
- `room.sh` and `room-relay.pl`: a fixed socket path, so a different volume at that path needs no change. WI-5.
- `RunnerNetworkFields`, `CardSelect`, `networkRequest`, `toNetworkDraft`: WI-8.
- `lockProject`, `runnerNetworkAuditEntry`: WI-7.
- `setRunnerNetworkById`, `testRunner` in the local e2e: WI-12.
- The table shape of `run_blocked_sites` (migration 0103): WI-2.

### Could break

| What | Why | Protected by |
| ---- | --- | ------------ |
| Readers of the three `runners` columns: `resolve.ts:14-23`, `setup-test.activities.impl.ts:262-264`, `runner-duplicate.ts:61-63`, `runners.service.ts:121-129` | They would read stale values | The one reader (WI-3) |
| `networkAccessOfRunner(null)` and `UNSET_NETWORK` | Both need an answer per phase | Both apply to both profiles |
| "Is this pod locked", asked of the Secret key `network-policy` | A second key would break it and the retry | The policy stays one key |
| `runs.blocked_site_count`, the total of the page | A phase in the primary key would change what it counts | The primary key stays |
| `scripts/broker-gate/pod.ts:387`, `scripts/smoke-broker.sh` | They build policies and locked Jobs with the same functions | WI-10 |
| `limitDropped` in `real-gateway.ts:155-162` | Reported when any container has its own memory limit | A mixed pod keeps the pod-level limit |
| Exit 84 and a failed gateway step | They mean "the network limit could not be set up" | Meaning unchanged |
| Open PR #724 | Shares `route-access.ts`, `routes.ts`, their tests, `describeAction.ts`, `mocks/msw/handlers.ts` and two API int tests | Small merge conflicts at most |

### Rollout and setup

- **Order:** migration, then the worker with its matching runner image on all replicas, then the API on all replicas, then the web app. A new web app against an old API finds no `networkProfiles`.
- The worker must not go back afterwards: an old one reads only the old columns and ignores saved profiles.
- A new worker with an old runner image, or the reverse, refuses locked pods, since the policy version does not match. Full pods work.
- During the API roll-over an old API writes only the columns, so a save made there on a runner that already has rows is not applied. It lasts minutes; ADR-0113 states it.
- In the same window an old API that duplicates a runner with profile rows copies only the old columns, so the copy can be looser than the source's saved profiles. The copy has no rows and keeps those values until someone saves it. Accepted by the human: no code for it; ADR-0113 states it next to the limit for saves.
- Pods from before the change keep their own image and version 1 policy. The new worker reads their log lines and stores the site without a phase.
- No workflow code changes, so there is no Temporal replay risk.
- No new setting, secret, service or dependency. The migrations only add; `devbox run db-reset` is not needed.

### Order and size

WI-1 and WI-2, then WI-3 to WI-5, then WI-6 and WI-7, then WI-8 to WI-12. One step of WI-8 comes before all of them: promoting the next stories is the plan's first task (the blocker in "UI and Storybook"). Commits follow the work items in this order, so a reviewer can read the change in steps.

One PR for the whole change, docs included, with no split even over about 5,000 lines (human: "1 pr for all"). This is an exception to the size guide in `AGENTS.md`; the PR body says so and names the human's decision.

### Checked

| Doubt | What was run or read | Result |
| ----- | -------------------- | ------ |
| Can the gateway change its rules when setup finishes (the requirement's open question 1)? | A script with the real `startGateway` | Changing the policy after start changes nothing, and it is not needed: two gateways in one process on two sockets each enforced only their own rules, each with its own blocked log |
| Does the CA file work in a mixed pod? | An offline script on a local Debian image, uid 10001, shared run volume, both orders | Works. Kubernetes' own subPath mount was not covered; the image check and the cluster runbook cover it |
| Does an open tab accept the extra field? | `packages/contracts/src/client/api.ts:128-146` | Yes: the production client does not parse answers. Check again in review against the final API shape |
| Do separate volumes work on real Kubernetes and gVisor? | Cannot be tested here, and the image check does not prove it | Stays a known gap in ADR-0107, with steps in the cluster runbook (WI-11) |

## Agent calls

- Agent call: no "copy one profile to the other" button and no post-run profile (business: neither is asked for)
- Agent call: any pair of levels may be saved (business: the requirement says the form works as today and states no cross-check)
- Agent call: if the agent's limit cannot be put in place, the agent does not start, with #697's reason text (business: a limited agent must never run open)
- Agent call: nothing setup leaves behind may give the agent setup's access (business: it is the point of the change)
- Agent call: the 500-rule limit counts per profile (business: each profile's form works as today)
- Agent call: one audit entry per saved profile, naming the profile; an unchanged save writes none (business: the requirement asks who, when, old and new)
- Agent call: each existing runner shows its current values in both profiles, so a Limited runner stays Limited (business: resetting it to Full would open it silently)
- Agent call: blocked sites saved before the release show no phase (business: it was not recorded, and guessing would mislead)
- Agent call: a site blocked in both phases is one entry naming both, with the "some paths" mark per phase (business: keeps the count and paging meaning)
- Agent call: one profile reader in core serves api and worker (architecture: one place for the fallback)
- Agent call: the column name is `profile_code` (architecture: it holds the code, not the shown name)
- Agent call: only the column is renamed; the API, the policy file and the log line keep their names (architecture: there the value sits in a typed enum)
- Agent call: a core integration test compares the check's list with `NetworkProfile.options` (architecture: a value added in only one place then fails)
- Agent call: no database check on the keys of `profile_kinds` (architecture: only the worker writes them, through the enum, and a second check would have to change with every new profile)
- Agent call: no backfill; a runner with no row reads the old columns for `setup` and `agent` only, one with any row reads None for a missing profile (architecture: the old API still writes only the columns after the migration)
- Agent call: a later profile that was never saved on an existing runner is None there until an admin saves it (business: it must not open anything silently)
- Agent call: the reader and the step that picks the rows of the first save take the list of names as an argument that defaults to `NetworkProfile.options` (architecture, testing: without it no test can show that a later profile reads None and never the old columns)
- Agent call: the primary key of `run_blocked_sites` stays (architecture: an old worker's upsert targets it, and one row per site keeps the count)
- Agent call: a start whose Secret does not fit is refused (architecture: real rules are far shorter, so a second Secret with its own cleanup is not worth it)
- Agent call: leaving the Network access tab drops `profile` from the URL (ui-ux: the tab change spreads the old search, so it must be explicit)
- Agent call: the profile entries live in `components/networkProfiles.ts` as one record keyed by the contracts enum (ui-ux: a new profile without an entry then fails typecheck)
- Agent call: the profile order is the enum's order (ui-ux: no reason recorded)
- Agent call: the dropdown label is "Profile" (ui-ux: no reason recorded)
- Agent call: the suggested "Locked to tighter rules" is left out (ui-ux: untrue when Agent run is Full)
- Agent call: only texts that would be wrong for one profile are split (ui-ux: frontend.md §8 bans copy rewrites)
- Agent call: a Blocked sites line names its phases in profile order, with "(some paths)" after the phase it applies to (ui-ux: no reason recorded)

## Open questions

None.

## E2E requirements

These rules are requirements. Each is what a user can see at the UI (Runners page, run page, setup test log, project audit page); the feature is done when every case below passes as an e2e spec. Derived from this spec's business rules and #697 (`docs/superpowers/specs/2026-12-27-run-network-access-design.md`), not from the code.

### Rules

| Id    | Category            | Rule | Source |
| ----- | ------------------- | ---- | ------ |
| BR-1  | conditional-display | When an owner or admin opens the Network Access tab and its profile dropdown → they see "Setup" with "Runs the setup script and setup tests. Installs packages, tools and plugins. With Setup only secrets or OpenCode, a run installs plugins under Agent run." and "Agent run" with "Runs the agent and its tools.". | This spec §Business rules |
| BR-2  | conditional-display | When an admin picks a profile → the form below shows that profile's own level, allowed sites and package-manager checkbox. | This spec §Business rules |
| BR-3  | persistence         | When an admin saves one profile → after a reload it shows the saved values and the other profile is unchanged. | This spec §Business rules |
| BR-4  | persistence         | When an admin edits one profile and switches to the other without saving → the edits are dropped, and switching back shows the saved values. | This spec §Business rules |
| BR-5  | validation          | When an admin saves a profile with a bad or over-limit line → the error names the line, and neither profile changes. | This spec §Business rules |
| BR-6  | persistence         | When an admin creates a runner, or a new project gets its Default runner → both profiles show Limited with Allow package managers checked and no allowed sites. | This spec §Business rules |
| BR-7  | persistence         | When an admin opens a runner from before the release → both profiles show the values the runner had. | This spec §Business rules |
| BR-8  | persistence         | When an admin duplicates a runner → the copy has both profiles' values. | This spec §Business rules |
| BR-9  | side-effect         | When a new run's setup script calls a site → it is allowed or blocked by the Setup profile, whatever Agent run says. | This spec §Business rules |
| BR-10 | side-effect         | When setup has succeeded and the agent, the terminal user or a repository plugin calls a site → it is allowed or blocked by the Agent run profile, from the agent's first call. A plugin install that runs in setup (#743) follows Setup. | This spec §Business rules |
| BR-11 | permission          | When Setup allows a site that Agent run does not → nothing in the agent phase reaches it, also through something the setup script left behind. | This spec §Business rules |
| BR-12 | side-effect         | When the two profiles have different levels, Full with None or Limited included, in either order → each phase follows its own level. | This spec §Business rules |
| BR-13 | side-effect         | When a setup test runs → it follows the Setup profile only, plugin installs included. | This spec §Business rules |
| BR-14 | state-transition    | When the setup script fails or times out → the run ends as a setup failure as today, and the agent never starts. | This spec §Business rules |
| BR-15 | state-transition    | When an admin saves either profile while a run has a pod, also while it is still in setup → that run keeps both profiles it started with. | This spec §Business rules |
| BR-16 | state-transition    | When a run gets a new pod, or a setup test starts → it uses the profiles saved at that time. | This spec §Business rules |
| BR-17 | state-transition    | When a run is resumed, reopened or requeued and continues its session → setup does not run again, and it follows the Agent run profile. | This spec §Business rules |
| BR-18 | side-effect         | When a correctly set up run has any pair of levels → it still reads its ticket, clones, calls the model, pushes and opens a pull request. | This spec §Business rules |
| BR-19 | feedback-state      | When a run cannot get the limit of either profile → its agent does not start and the run page says "the network limit could not be set up". | This spec §Business rules |
| BR-20 | conditional-display | When anyone who can read a run opens its Blocked sites → each site shows the phase that blocked it ("Setup" or "Agent run"); a site blocked in both is one entry naming both, with the "some paths" mark on the phase it applies to. | This spec §Business rules |
| BR-21 | conditional-display | When a run from before the release has blocked sites → they are listed without a phase. | This spec §Business rules |
| BR-22 | feedback-state      | When a setup test is blocked from a site → its log names the site, as today, without a phase (a test only ever uses the Setup profile). | This spec §Business rules |
| BR-23 | side-effect         | When an admin changes a profile → the project audit page shows who, when, which profile, old and new values; an unchanged save adds nothing. | This spec §Business rules |
| BR-24 | permission          | When a member or viewer opens the profiles → Forbidden; they can neither read nor change them. | This spec §Business rules |
| BR-25 | permission          | When an admin of another project or org asks for the runner's profiles → not found. | This spec §Business rules |
| BR-26 | permission          | When a person can read but not change runners (fixture role only) → they can switch profiles and read both, read-only. | This spec §Business rules |
| BR-27 | persistence         | When two admins save different profiles of one runner at once → both saves are kept; for the same profile the last save wins and both are in the audit log. | This spec §Business rules |
| BR-28 | conditional-display | When an admin opens either profile → the text says when a saved change applies (#697 BR-45), and that a resumed run uses only the Agent run profile. Agent run's text says "A resumed run does not run setup again, so only this profile applies to it.". | This spec §Business rules; #697 BR-45 |

### Test cases

#### BR-1: profile dropdown

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-1.1 | positive | mock | Signed in as project admin; a runner, on the Runners page | 1. Open the runner's "Network access" tab (Configure > Runners > the runner). 2. Open the "Profile" dropdown. | Before step 2 the dropdown shows "Setup". Open, it lists "Setup" with "Runs the setup script and setup tests. Installs packages, tools and plugins. With Setup only secrets or OpenCode, a run installs plugins under Agent run." and then "Agent run" with "Runs the agent and its tools." |

#### BR-2: the form follows the picked profile

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-2.1 | positive | mock | Signed in as project admin; a runner with Setup at Limited, rule `setup.example.com`, package managers checked, and Agent run at Limited, rule `agent.example.com`, package managers unchecked; tab open | 1. Read the form. 2. Open "Profile" and pick "Agent run". | First: Limited, "Allowed sites" `setup.example.com`, "Allow package managers" checked. After the pick: Limited, "Allowed sites" `agent.example.com` only, "Allow package managers" unchecked |
| TC-2.2 | positive | mock | Signed in as project admin; a runner with Setup at Full and Agent run at None; tab open | 1. Read the form. 2. Pick "Agent run" in "Profile". 3. Pick "Setup". | Setup shows Full with "Sessions can reach any domain.", Agent run shows None with "Sessions can't reach the internet.", Setup shows Full again; "Allowed sites" and "Allow package managers" are not shown at either level |

#### BR-3: one profile is saved, the other is unchanged

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-3.1 | positive | mock | Signed in as project admin; a runner with both profiles at Limited, no rules, package managers checked; tab open | 1. On "Setup", enter `pkg.example.com` in "Allowed sites". 2. Click "Save changes". 3. Reload and open the tab. 4. Pick "Agent run". | The toast reads "Setup network access saved". After the reload Setup shows `pkg.example.com`; Agent run shows Limited, no allowed sites, package managers checked |
| TC-3.2 | positive | local | A runner with Setup at Full and Agent run at Limited, rule `agent.e2e.test`, package managers checked; signed in as project admin; tab open | 1. Pick "Agent run". 2. Pick level None and click "Save changes". 3. Reload, open the tab and read both profiles. | The toast reads "Agent run network access saved". After the reload Agent run shows None; Setup still shows Full |
| TC-3.3 | positive | local | A runner with both profiles at Limited, no rules; signed in as project admin; tab open | 1. On "Setup", enter `pkg.e2e.test`, clear "Allow package managers" and click "Save changes". 2. Reload, open the tab and read both profiles. | Setup shows `pkg.e2e.test` with the checkbox unchecked; Agent run shows no allowed sites with the checkbox checked |

#### BR-4: unsaved edits are dropped on a switch

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-4.1 | state | mock | Signed in as project admin; a runner with Setup at Limited, rule `saved.example.com`; tab open on Setup | 1. Change "Allowed sites" to `unsaved.example.com` and clear "Allow package managers", without saving. 2. Pick "Agent run". 3. Pick "Setup". 4. Reload and open the tab. | After step 3 and after the reload Setup shows `saved.example.com` with the checkbox as saved; `unsaved.example.com` is in neither profile; no toast |
| TC-4.2 | state | mock | Signed in as project admin; a runner with Agent run at Limited; tab open | 1. Pick "Agent run". 2. Pick level Full without saving. 3. Pick "Setup". 4. Pick "Agent run". | Agent run shows Limited, its saved level |

#### BR-5: a bad or over-limit line changes neither profile

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-5.1 | negative | mock | Signed in as project admin; a runner with Setup rule `a.example.com` and Agent run rule `b.example.com`, both Limited; tab open | 1. On "Setup", add as line 2 `https://example.com`. 2. Click "Save changes". 3. Reload, open the tab and read both profiles. | `Line 2: "https://example.com" is not a valid rule. Leave out https://.` is shown; no toast; after the reload Setup has only `a.example.com` and Agent run only `b.example.com` |
| TC-5.2 | negative | mock | Signed in as project admin; a runner with Setup rule `a.example.com` and Agent run rule `b.example.com`, both Limited; tab open | 1. Pick "Agent run". 2. Add as line 2 `example.com:8080`. 3. Click "Save changes". 4. Reload, open the tab and read both profiles. | `Line 2: "example.com:8080" is not a valid rule. Leave out the port.` is shown; no toast; after the reload both profiles are as before |
| TC-5.3 | boundary | mock | Signed in as project admin; a runner with Setup rule `a.example.com` and Agent run rule `b.example.com`, both Limited; tab open | 1. On "Setup", replace "Allowed sites" with 500 different lines `s1.example.com` to `s500.example.com`. 2. Click "Save changes". 3. Reload, open the tab and read both profiles. | "Setup network access saved"; Setup has 500 rules; Agent run has only `b.example.com` |
| TC-5.4 | boundary | mock | Signed in as project admin; a runner with Setup rule `a.example.com` and Agent run rule `b.example.com`, both Limited; tab open | 1. Replace Setup's "Allowed sites" with 501 different lines `s1.example.com` to `s501.example.com`. 2. Click "Save changes". 3. Reload, open the tab and read both profiles. | "Use 500 rules or fewer." is shown; no toast; after the reload both profiles are as before |
| TC-5.5 | boundary | mock | Signed in as project admin; a runner with Setup rule `a.example.com` and Agent run rule `b.example.com`, both Limited; tab open | 1. Pick "Agent run". 2. Add as line 2 a rule of exactly 1,000 characters (`example.com/` then 988 × `a`). 3. Click "Save changes". 4. Reload, open the tab and read both profiles. | "Agent run network access saved"; Agent run has both lines; Setup is unchanged |
| TC-5.6 | boundary | mock | Signed in as project admin; a runner with Setup rule `a.example.com` and Agent run rule `b.example.com`, both Limited; tab open | 1. Pick "Agent run". 2. Add as line 2 a rule of 1,001 characters (`example.com/` then 989 × `a`). 3. Click "Save changes". 4. Reload, open the tab and read both profiles. | "Line 2 is longer than 1,000 characters." is shown; no toast; after the reload both profiles are as before |

#### BR-6: new runner and Default runner

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-6.1 | positive | mock | Signed in as project admin; on the Runners page | 1. Create a runner, giving only a name. 2. Open the runner's "Network access" tab. 3. Read Setup, then pick "Agent run". | Both profiles show Limited, "Allow package managers" checked, "Allowed sites" empty |
| TC-6.2 | positive | local | Signed in as project admin; on the Runners page | 1. Create a runner, giving only a name. 2. Reload, open its "Network access" tab and read both profiles. | Both profiles show Limited, "Allow package managers" checked, "Allowed sites" empty |
| TC-6.3 | positive | local | Signed in as an org owner who can create projects | 1. Create a new project. 2. Open the "Network access" tab of its Default runner and read both profiles. | Both profiles show Limited, "Allow package managers" checked, "Allowed sites" empty |

#### BR-7: a runner from before the release

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-7.1 | positive | mock | Signed in as project admin; the mocked runner from before the release, with its value Full | 1. Open the runner's "Network access" tab. 2. Read Setup, then pick "Agent run". | Both profiles show Full |
| TC-7.2 | positive | mock | Signed in as project admin; a mocked runner from before the release with Limited, rule `old.example.com`, package managers unchecked | 1. Open the runner's "Network access" tab. 2. Read Setup, then pick "Agent run". | Both profiles show Limited, `old.example.com`, checkbox unchecked |

#### BR-8: duplicate copies both profiles

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-8.1 | positive | mock | Signed in as project admin; a runner with Setup at Full and Agent run at Limited, rule `agent.example.com`, package managers unchecked | 1. Duplicate the runner and confirm the dialog. 2. Open the copy's "Network access" tab and read both profiles. | The copy shows Setup at Full, and Agent run at Limited with `agent.example.com` and the checkbox unchecked |

#### BR-9: setup is held to the Setup profile

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-9.1 | positive | local | Setup at Limited with rule `pkg.e2e.test`, Agent run at Limited with no rules, both with package managers unchecked, on a runner with a setup script; a fresh run whose setup is held (`--fake-setup-hold`) | 1. Start the run. 2. While setup is held, queue a call to `https://pkg.e2e.test/` (`broker-calls` file). 3. Open the run page. | The call is answered with 200; "Blocked sites" does not list `pkg.e2e.test` |
| TC-9.2 | negative | local | Setup at Limited with no rules, Agent run at Limited with rule `pkg.e2e.test`, both with package managers unchecked, on a runner with a setup script; a fresh run whose setup is held (`--fake-setup-hold`) | 1. Start the run. 2. While setup is held, queue a call to `https://pkg.e2e.test/` (`broker-calls` file). 3. Open the run page. | The call is refused with 403; "Blocked sites" shows "pkg.e2e.test, Setup" |

#### BR-10: after setup the Agent run profile applies

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-10.1 | negative | local | Setup at Limited with rule `pkg.e2e.test`, Agent run at Limited with no rules, both with package managers unchecked, on a runner with a setup script; a fresh run whose setup is held (`--fake-setup-hold`) | 1. Start the run. 2. While setup is held, queue a call to `https://pkg.e2e.test/`. 3. Release setup (`release-setup`). 4. Have the agent call the same URL. 5. Open the run page. | The call in setup is answered with 200; the agent's call gets 403; "Blocked sites" shows "pkg.e2e.test, Agent run" and does not name Setup |
| TC-10.2 | positive | local | Setup at Limited with no rules, Agent run at Limited with rule `agent.e2e.test`, both with package managers unchecked, on a runner with a setup script; a fresh run whose setup is held (`--fake-setup-hold`) | 1. Start the run. 2. Release setup. 3. Have the agent call `https://agent.e2e.test/`. 4. Open the run page. | The call is answered; no "Blocked sites" section |
| TC-10.3 | negative | local | Setup at Limited with rule `pkg.e2e.test`, Agent run at Limited with no rules, both with package managers unchecked, on a runner with a setup script; a fresh run whose setup is held (`--fake-setup-hold`) | 1. Start a run whose agent's first prompt calls `https://pkg.e2e.test/` (`--fake-broker-calls`). 2. Release setup. 3. Open the run page. | The first call of the agent is refused with 403; "Blocked sites" shows "pkg.e2e.test, Agent run" |

#### BR-11: nothing left by setup widens the agent

Not e2e: the fake pod has no room or containers; proved by unit (core Job spec) and integration on the built image (spec ## Testing).

#### BR-12: each phase follows its own level

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-12.1 | negative | local | A runner with Setup at Full and Agent run at None (Limited: no rules, package managers unchecked), on a runner with a setup script; a fresh run whose setup is held (`--fake-setup-hold`) | 1. Start the run. 2. While setup is held, queue a call to `https://other.e2e.test/`. 3. Release setup. 4. Have the agent call the same URL. 5. Open the run page. | The call in setup is answered; the agent's call is refused with 403; "Blocked sites" shows "other.e2e.test, Agent run" |
| TC-12.2 | positive | local | A runner with Setup at None and Agent run at Full (Limited: no rules, package managers unchecked), on a runner with a setup script; a fresh run whose setup is held (`--fake-setup-hold`) | 1. Start the run. 2. While setup is held, queue a call to `https://other.e2e.test/`. 3. Release setup. 4. Have the agent call the same URL. 5. Open the run page. | The call in setup is refused with 403; the agent's call is answered; "Blocked sites" shows "other.e2e.test, Setup" |
| TC-12.3 | negative | local | A runner with Setup at Full and Agent run at Limited (Limited: no rules, package managers unchecked), on a runner with a setup script; a fresh run whose setup is held (`--fake-setup-hold`) | 1. Start the run. 2. While setup is held, queue a call to `https://other.e2e.test/`. 3. Release setup. 4. Have the agent call the same URL. 5. Open the run page. | The call in setup is answered; the agent's call is refused with 403; "Blocked sites" shows "other.e2e.test, Agent run" |
| TC-12.4 | positive | local | A runner with Setup at Limited and Agent run at Full (Limited: no rules, package managers unchecked), on a runner with a setup script; a fresh run whose setup is held (`--fake-setup-hold`) | 1. Start the run. 2. While setup is held, queue a call to `https://other.e2e.test/`. 3. Release setup. 4. Have the agent call the same URL. 5. Open the run page. | The call in setup is refused with 403; the agent's call is answered; "Blocked sites" shows "other.e2e.test, Setup" |

#### BR-13: a setup test follows Setup only

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-13.1 | positive | local | A runner with Setup at Limited with rule `pkg.e2e.test` and Agent run at None; a setup script that calls `https://pkg.e2e.test/` (Q2) | 1. Run the setup test. 2. Open the log. | The call is answered; the log has no "Network access blocked pkg.e2e.test." line; the test passes |
| TC-13.2 | negative | local | A runner with Setup at None and Agent run at Full; a setup script that calls `https://other.e2e.test/` and fails on error (Q2) | 1. Run the setup test. 2. Open the log. | The log has "Network access blocked other.e2e.test."; the test is shown as failed |
| TC-13.3 | negative | local | A runner with Setup at Limited with no rules and Agent run at Limited with rule `plugins.e2e.test`, both with package managers unchecked; a repository plugin that installs from `plugins.e2e.test` (Q3) | 1. Run the setup test. 2. Open the log. | The log has "Network access blocked plugins.e2e.test." |

#### BR-14: failed setup ends the run

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-14.1 | state | local | A runner with Setup at Limited with no rules and Agent run at Full, on a setup script that fails; a run whose first prompt calls `https://other.e2e.test/` (`--fake-broker-calls`) | 1. Start the run. 2. Wait for it to end. 3. Open the run page. | The run has failed at the setup stage and the page shows the existing "setup failed" notice; there is no agent output and no result of the prompt call |
| TC-14.2 | state | local | A runner with Setup at Limited with no rules and package managers unchecked, on a setup script that calls a site and then fails; setup held | 1. Start the run. 2. While setup is held, queue a call to `https://other.e2e.test/`. 3. Release setup so that it fails. 4. Open the run page. | The run has failed with the "setup failed" notice; "Blocked sites" shows "other.e2e.test, Setup" |

Timeout not e2e: the fake runs no script; proved by `images/runner/test/entrypoint.test.ts` (spec ## Testing).

#### BR-15: a run keeps both profiles it started with

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-15.1 | state | local | Setup at Limited with rule `pkg.e2e.test`, Agent run at Limited with rule `agent.e2e.test`, both with package managers unchecked, on a runner with a setup script; a fresh run whose setup is held (`--fake-setup-hold`) | 1. Start the run. 2. While setup is held, save Setup at None and Agent run at Full; reload the tab to confirm. 3. Queue a call to `https://pkg.e2e.test/`. 4. Release setup. 5. Have the agent call `https://agent.e2e.test/` and `https://other.e2e.test/`. | `pkg.e2e.test` is answered in setup; in the agent phase `agent.e2e.test` is answered and `other.e2e.test` is refused with 403 |
| TC-15.2 | state | local | A runner with Agent run at None; a working run whose call to `https://other.e2e.test/` was refused | 1. Save Agent run at Full; reload the tab to confirm. 2. Have the same run call the URL again. | The call is still refused with 403 |
| TC-15.3 | state | local | A runner with Agent run at Limited with rule `agent.e2e.test`; a working run that has called it successfully | 1. Save Setup at Full, then Agent run at None; reload the tab to confirm. 2. Have the same run call `https://agent.e2e.test/` and `https://other.e2e.test/`. | `agent.e2e.test` is still answered; `other.e2e.test` is refused with 403 |

#### BR-16: new pods and setup tests take the saved profiles

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-16.1 | state | local | A runner with a setup script, both profiles first at Limited with rule `old.e2e.test`, then both saved with only `new.e2e.test` (package managers unchecked); setup held | 1. Start a new run. 2. While setup is held, queue calls to `https://new.e2e.test/` and `https://old.e2e.test/`. 3. Release setup. 4. Have the agent call both URLs. | In both phases `new.e2e.test` is answered and `old.e2e.test` is refused with 403 |
| TC-16.2 | state | local | A runner with Agent run at Limited with rule `agent.e2e.test`; a run paused by "Stop" after a successful call | 1. Save Agent run at None. 2. Click Resume on the run. 3. Have it call `https://agent.e2e.test/`. | The call is refused with 403 |
| TC-16.3 | state | local | A runner with Setup first at Limited with rule `pkg.e2e.test`, then saved at None; a setup script that calls `https://pkg.e2e.test/` (Q2) | 1. Run the setup test. 2. Open the log. | The log has "Network access blocked pkg.e2e.test." |

#### BR-17: a continued session follows Agent run only

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-17.1 | state | local | A runner with Setup at Limited with rule `pkg.e2e.test` and Agent run at Limited with no rules, package managers unchecked, on a runner with a setup script; a run paused by "Stop" after its setup passed | 1. Click Resume. 2. Have the agent call `https://pkg.e2e.test/`, without releasing any setup. 3. Open the run page. | The agent runs without a setup phase; the call is refused with 403; "Blocked sites" shows "pkg.e2e.test, Agent run" |
| TC-17.2 | state | local | A runner with Setup at Limited with rule `pkg.e2e.test` and Agent run at Limited with no rules, package managers unchecked, on a runner with a setup script; a finished run that can be reopened | 1. Reopen the run. 2. Have the agent call `https://pkg.e2e.test/`, without releasing any setup. 3. Open the run page. | The agent runs without a setup phase; the call is refused with 403; "Blocked sites" shows "pkg.e2e.test, Agent run" |
| TC-17.3 | state | local | A runner with Setup at Limited with rule `pkg.e2e.test` and Agent run at Limited with no rules, package managers unchecked, on a runner with a setup script; Auto requeue on; a run that reaches its time limit after its setup passed | 1. Let the run be requeued and start again. 2. Have the agent call `https://pkg.e2e.test/`, without releasing any setup. 3. Open the run page. | The agent runs without a setup phase; the call is refused with 403; "Blocked sites" shows "pkg.e2e.test, Agent run" |

#### BR-18: a correct run works at mixed pairs

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-18.1 | positive | local | A runner with Setup at Full and Agent run at None, with a setup script, on a project with a correctly set up agent, repository and ticket source (fake stack) | 1. Start a run on a ticket. 2. Watch it on the run page until it ends its work. 3. Open the ticket's repository on the fake code host. | The run reads the ticket, clones, gets model answers, pushes its branch and opens a pull request that the run page and the code host show; "Blocked sites" has no entry for the code host, ticket source or model API |
| TC-18.2 | positive | local | A runner with Setup at None and Agent run at Full, with a setup script, on a project with a correctly set up agent, repository and ticket source (fake stack) | 1. Start a run on a ticket. 2. Watch it on the run page until it ends its work. 3. Open the ticket's repository on the fake code host. | The run reads the ticket, clones, gets model answers, pushes its branch and opens a pull request that the run page and the code host show; "Blocked sites" has no entry for the code host, ticket source or model API |

Equal pairs are the existing #697 BR-20 cases (spec ## Testing).

#### BR-19: limit cannot be set up

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-19.1 | negative | mock | Signed in as project admin; a new run refused because the limit could not be set up | 1. Open the run page. | The run is failed with "Failed after 3s: the network limit could not be set up" (duration per the fixture) and "The agent did not start." under the title |
| TC-19.2 | negative | mock | Signed in as project admin; a paused run whose resume was refused for that reason | 1. Open the run page. | The run is still paused and shows "Resume failed: the network limit could not be set up" |
| TC-19.3 | boundary | mock | Signed in as project admin; a paused run whose resume failed for another reason | 1. Open the run page. | The page does not say "the network limit could not be set up" |

#### BR-20: blocked sites name their phase

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-20.1 | positive | mock | Signed in as project admin; a run with `setup.example.com` blocked in setup and `agent.example.com` blocked in the agent phase | 1. Open the run page. | "Blocked sites" shows "setup.example.com, Setup" and "agent.example.com, Agent run" |
| TC-20.2 | positive | mock | Signed in as project admin; a run with `example.com` blocked in both phases, only some paths in the agent phase | 1. Open the run page. | One entry: "example.com, Setup, Agent run (some paths)" |
| TC-20.3 | boundary | mock | Signed in as project admin; a run with `a.example.com` blocked in both phases with only some paths in setup, `b.example.com` with some paths in both, and `c.example.com` with some paths in neither | 1. Open the run page. | The entries read "a.example.com, Setup (some paths), Agent run", "b.example.com, Setup (some paths), Agent run (some paths)" and "c.example.com, Setup, Agent run" |
| TC-20.4 | positive | mock | Signed in as project admin; a run with one site blocked on some paths in the agent phase only | 1. Open the run page. | The entry reads "example.com, Agent run (some paths)"; no path is shown |
| TC-20.5 | permission | mock | Signed in as member, then as viewer; a run they can read with sites blocked in both phases | 1. Open the run page. | Both see each site with its phase, with no rule shown and no link to the runner setting |
| TC-20.6 | positive | local | Setup at Limited with no rules, Agent run at Limited with no rules, both with package managers unchecked, on a runner with a setup script; a fresh run whose setup is held (`--fake-setup-hold`) | 1. Start the run and open its run page. 2. While setup is held, queue a call to `https://both.e2e.test/`. 3. Release setup. 4. Have the agent call the same URL. 5. Reload the run page. | "Blocked sites" lists `both.e2e.test` once, as "both.e2e.test, Setup, Agent run", and the count is "1 site" |

#### BR-21: blocked sites from before the release

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-21.1 | positive | mock | Signed in as project admin; a run from before the release with `old.example.com` blocked entirely and `paths.example.com` blocked on some paths | 1. Open the run page. | The entries read "old.example.com" and "paths.example.com, some paths", with no phase |

#### BR-22: setup test log has no phase

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-22.1 | positive | local | A runner with Setup at None and a setup script that calls `https://a.e2e.test/` twice and `https://b.e2e.test/` once, then fails (Q2) | 1. Run the setup test. 2. Read the failure banner. 3. Click "View log". | The log has one line each "Network access blocked a.e2e.test." and "Network access blocked b.e2e.test.", with no "Setup" or "Agent run" on them; the banner detail reads "Network access blocked a.e2e.test and 1 more. The log lists them all." |
| TC-22.2 | positive | local | A runner with Setup at None and a setup script that calls only `https://a.e2e.test/` and then fails (Q2) | 1. Run the setup test. 2. Read the banner and the log. | The banner detail and the log line read "Network access blocked a.e2e.test.", with no phase |

#### BR-23: audit entries name the profile

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-23.1 | positive | mock | Signed in as project admin; an audit page with one Setup change, one Agent run change and one change from before profiles | 1. Open the project audit page. 2. Open the changes of each entry. | The entries read "<who> updated network access for the Setup profile on runner <runner name>", with the profile and runner name in bold, the same with "Agent run", and, for the old one, "<who> updated the network access on runner <runner name>". Each changes table has exactly the rows "Network access", "Allowed sites" and "Allow package managers" and no "Profile" row |
| TC-23.2 | positive | local | Signed in as project admin; a runner with both profiles at Limited, no rules | 1. Save Setup at Full. 2. Open the project audit page. | One new entry reading "<who> updated network access for the Setup profile on runner <runner name>", with the profile and runner name in bold, with the admin, the time, and "Network access" old Limited and new Full |
| TC-23.3 | positive | local | Signed in as project admin; a runner with both profiles at Limited, no rules | 1. Pick "Agent run", add `agent.e2e.test`, clear "Allow package managers" and save. 2. Open the project audit page. | One new entry reading "<who> updated network access for the Agent run profile on runner <runner name>", with the profile and runner name in bold, with old and new values for "Allowed sites" and "Allow package managers" |
| TC-23.4 | negative | local | Signed in as project admin; a runner with saved profiles; the audit page entries noted | 1. Send `PUT /api/runners/<id>/network-profiles/setup` with the values Setup already has. 2. Send the same for `agent` with its values. 3. Reload the project audit page. | No new entry |

#### BR-24: member and viewer are refused

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-24.1 | permission | mock | Signed in as member | 1. Open the Runners page URL with `?runner=<id>&tab=network`. | A Forbidden page; no profile, level, rules or checkbox is shown |
| TC-24.2 | permission | mock | Signed in as viewer | 1. Open the Runners page URL with `?runner=<id>&tab=network`. | A Forbidden page; no profile, level, rules or checkbox is shown |
| TC-24.3 | permission | local | Signed in as member; an existing runner of their project with both profiles at Limited | 1. Open the runner's `tab=network` URL. 2. Send `GET /api/runners/<id>`. 3. Send `PUT /api/runners/<id>/network-profiles/setup` with `{level: "full", allowedRules: [], allowPackageManagers: true}`. 4. Send the same to `.../network-profiles/agent`. 5. As admin, open the tab and read both profiles. | A Forbidden page; every request gets 403; both profiles are unchanged |
| TC-24.4 | permission | local | Signed in as viewer; an existing runner of their project with both profiles at Limited | 1. Open the runner's `tab=network` URL. 2. Send `GET /api/runners/<id>`. 3. Send `PUT /api/runners/<id>/network-profiles/setup` with `{level: "full", allowedRules: [], allowPackageManagers: true}`. 4. Send the same to `.../network-profiles/agent`. 5. As admin, open the tab and read both profiles. | A Forbidden page; every request gets 403; both profiles are unchanged |
| TC-24.5 | permission | local | Signed in as org owner; a runner with both profiles at Limited | 1. Open the runner's "Network access" tab. 2. Save Setup at Full. 3. Pick "Agent run" and save None. 4. Reload and read both. | Both saves succeed; Setup shows Full and Agent run None |

#### BR-25: another project or org gets not found

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-25.1 | permission | local | A runner in project P2 with both profiles at Limited; signed in as admin of project P1 only, same org | 1. Send `GET /api/runners/<that runner id>`. 2. Send `PUT /api/runners/<that runner id>/network-profiles/setup` with `{level: "full", allowedRules: [], allowPackageManagers: true}`. 3. Send the same to `.../network-profiles/agent`. 4. As an admin of the runner's own project, open the tab and read both profiles. | All three requests get 404 with no runner or profile data; both profiles are unchanged |
| TC-25.2 | permission | local | A runner in org A with both profiles at Limited; signed in as admin of org B | 1. Send `GET /api/runners/<that runner id>`. 2. Send `PUT /api/runners/<that runner id>/network-profiles/setup` with `{level: "full", allowedRules: [], allowPackageManagers: true}`. 3. Send the same to `.../network-profiles/agent`. 4. As an admin of the runner's own project, open the tab and read both profiles. | All three requests get 404 with no runner or profile data; both profiles are unchanged |

#### BR-26: read-only with profile switching

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-26.1 | permission | mock | Signed in with a fixture role holding `setup:read` without `setup:update`; a runner with Setup at Limited with rule `setup.example.com` and Agent run at Limited with rule `agent.example.com` | 1. Open the runner's "Network access" tab. 2. Try to edit "Allowed sites", the checkbox and the level. 3. Pick "Agent run" in "Profile". 4. Try the same edits. | Each profile shows its own rule; the profile dropdown works; level, rules and checkbox cannot be changed on either; "You can see these but not change them." is shown; no "Cancel" or "Save changes" |

#### BR-27: two admins save at once

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-27.1 | state | local | Two admins of the same project, both with the "Network access" tab of a runner with both profiles at Limited open | 1. Admin A, on "Setup", picks Full and clicks "Save changes". 2. Admin B, without reloading, picks "Agent run", picks None and clicks "Save changes". 3. Both reload and read both profiles. | Both see Setup at Full and Agent run at None |
| TC-27.2 | state | local | Two admins of the same project; a runner with Setup at Limited | 1. Admin A and admin B send `PUT /api/runners/<id>/network-profiles/setup` at the same time, A with level `none` and B with level `full`. 2. Read the runner with `GET /api/runners/<id>`. 3. Open the project audit page. | Both requests succeed; the stored Setup level is that of the save that was applied last (compared with its answer, no fixed winner); the audit page has two Setup entries, one by A and one by B |

#### BR-28: when a change applies

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-28.1 | positive | mock | Signed in as project admin; a runner with Setup at Limited | 1. Open the runner's "Network access" tab. 2. Pick "Setup" in "Profile". | The text "Runs and setup tests that start after you save use the new setting for their setup script. A resumed run does not run its setup script again: it uses only the Agent run setting." is shown |
| TC-28.2 | positive | mock | Signed in as project admin; a runner with Agent run at Limited | 1. Open the runner's "Network access" tab. 2. Pick "Agent run" in "Profile". | The text "Runs that start after you save use the new setting. So do runs that come back from a pause, a stop or the queue. A running run keeps its old one: stop its session to cut it off, and resume it to pick up the change. A resumed run does not run setup again, so only this profile applies to it." is shown |
| TC-28.3 | positive | mock | Signed in as project admin; a runner with Setup at Full | 1. Open the runner's "Network access" tab. 2. Pick "Setup" in "Profile". | The text "Runs and setup tests that start after you save use the new setting for their setup script. A resumed run does not run its setup script again: it uses only the Agent run setting." is shown |
| TC-28.4 | positive | mock | Signed in as project admin; a runner with Agent run at None | 1. Open the runner's "Network access" tab. 2. Pick "Agent run" in "Profile". | The text "Runs that start after you save use the new setting. So do runs that come back from a pause, a stop or the queue. A running run keeps its old one: stop its session to cut it off, and resume it to pick up the change. A resumed run does not run setup again, so only this profile applies to it." is shown |

### Open questions

- Q1 (BR-10): no source says how a local e2e makes a call as the terminal user or as a repository plugin in the fake pod. Until answered, the cases assert the agent's calls only.
- Q2 (BR-13, TC-13.1, TC-13.2; also TC-16.3, TC-22.1, TC-22.2): the spec says both routes of a setup test are Setup's, but also that the fake runs no script, and does not say how a local setup test makes its calls. Until answered, the cases assert the setup test log and banner the sources word.
- Q3 (BR-13, TC-13.3): no source says how the fake stack installs a repository plugin in a setup test. Until answered, the case asserts the blocked line in the log for the plugin's site.
- Q4 (BR-14, TC-14.1, TC-14.2): no source says how the local fake pod is made to fail setup. Until answered, the cases assert the failed run, the "setup failed" notice and what Blocked sites shows.
