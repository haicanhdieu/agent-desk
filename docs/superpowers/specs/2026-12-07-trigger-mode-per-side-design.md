<!-- dev-plan: kind=spec id=trigger-mode-per-side rev=2 hash=6a385d1879e7 source=issue#434 -->
# Trigger mode per side design

Status: draft. Sensitive paths: migrations (0060, new RLS table `webhook_targets`), webhooks (intake gate, hook registration), secrets/tokens (plugin connect code reads the credential and the per-connection webhook secret), RLS/`withOrg` (new org table), worker poll. Label: `review:sensitive`.
Source: issue #434

## Summary

A project has one "Trigger mode" (Webhook / Polling), shown only under Board, that silently also decides the repository side of a mixed project. Webhook is offered and is the default for every provider and sign-in method, even where no hook can exist, and nothing records whether a hook was registered.
After this change each side (repository, board) has its own mode and interval when the two sides use different connections, and one shared row when they use the same connection. Modes are exclusive per side. Polling is always the default. Webhook is offered only where the side's connection can carry a hook; saving Webhook registers the hook for that one repository or board on demand (no cap) and records the result; a failed try keeps Webhook offered with the last reason; a Webhook side whose hook is found failed shows a warning with "Switch to polling".
Affects org owners/admins and project-scoped admins (who change modes), readers of the Desk > Agent tab, and every existing project (migrated, and its Webhook sides re-checked once at deploy).

## Business rules

Confirmed by the human at planning time.

### Goal

Each side hears comments by exactly one mode that really delivers. Webhook is offered only when the side's connection can carry one. Saving Webhook adds the hook for that repository or board at once, or says why it cannot. A Webhook side that loses its hook shows a warning with "Switch to polling".

### Actors

| Actor | May do |
| ----- | ------ |
| Org owner/admin | Create projects (`project:create`, org); see connections (`connection:read`, org); connect and reconnect (`connection:create`, org); change each side's mode and interval (`project:update`); press Switch to polling (`project:update`); press Check now (`run:create`). |
| Project-scoped admin | `project:update` on that project only. Saving Webhook registers a hook through the org's connection; this needs no new permission, because the mode change is the action and `project:update` already guards it (`route-access.ts:42`; AGENTS.md "never grant access ad hoc"). Sees availability only through project routes, because a project grant gives no org-level `connection:read` (`access.ts` ORG_LEVEL). |
| Custom role with `agent:read` but no `project:update` | Sees the modes read-only, with no Switch action. |
| Member / viewer | Cannot open Desk > Agent (route guard `agent:read`); an API change answers 403. On the Projects list sees the warning but not the Switch link. |
| Provider (outside, untrusted) | Accepts or refuses a hook, sends webhooks, answers polls. |

### Rules

Surface: UI (the Desk > Agent > Repository and board tab, setup step 1, the Projects list and the other compact status surfaces are the outermost places a person sees the mode, its options and its health); API for validation and access (BR-7, BR-8, BR-12, BR-14); webhook for the intake gate (BR-16).

| Id    | Category            | Rule |
| ----- | ------------------- | ---- |
| BR-1  | conditional-display | When repository and board use the same connection, an admin opening Repository and board → sees one Trigger mode row and one interval covering both. |
| BR-2  | conditional-display | When they use different connections → a row and an interval in Repository and in Board. |
| BR-3  | conditional-display | In setup step 1 → one mode choice for the same connection; one per group when they differ. |
| BR-4  | conditional-display | When a side's connection cannot carry a hook (method without hooks, or deployment not set up) → that side offers only Polling, with a one-line reason and fix. |
| BR-5  | conditional-display | When a side's connection can carry a hook, or has app-level delivery configured → both modes are offered; if an earlier Webhook save failed for that repo or board, Webhook stays offered and its last failure reason shows under it. |
| BR-6  | default             | In setup → every side's mode is preselected as Polling, even when Webhook is offered; an API create without a mode saves Polling on every side. |
| BR-7  | validation          | When a caller saves Webhook on a side whose connection cannot carry a hook → 400 naming that side's field and the reason; nothing changes. |
| BR-8  | validation          | When a caller sends different modes or intervals for the two sides of a same-connection project → 400. |
| BR-9  | conditional-display | Next to each side's options → the plugin's tip and a "Setup guide" link to its runbook URL. |
| BR-10 | state               | When a side is saved as Webhook but its hook was found failed (reconnect or deploy re-check) → that side shows a warning with the reason and "Switch to polling"; the Projects list shows the warning. |
| BR-11 | state               | When an admin presses Switch to polling → that side is Polling, the warning goes, and its last checked / next check show; a reload keeps it. |
| BR-12 | permission          | When a member or viewer changes a mode via the API → 403, nothing saved, nothing registered; the tab is not reachable; on the Projects list they see the warning without the Switch link. |
| BR-13 | permission          | When a role with `agent:read` but no `project:update` opens the tab → read-only modes, no Switch. |
| BR-14 | tenancy             | When an admin of P1 only, or a user of another org, changes P2's mode → 404, and no hook is added. |
| BR-15 | side-effect         | When a comment is posted on a Polling side → a run starts after that side's next poll. |
| BR-16 | side-effect         | When a webhook arrives for a Polling side → no run starts; the delivery is listed in ignored events with "side uses polling". |
| BR-17 | side-effect         | When a comment is posted on a Webhook side → one run starts from the webhook; that side is never polled. |
| BR-18 | side-effect         | When an admin saves Webhook on a side (create or change) and the provider accepts → the hook exists on the provider for that repo or board, the mode shows Webhook, and the next comment starts a run within seconds. |
| BR-19 | health              | When a mixed project has one healthy and one failing side → the failing side's own section shows its problem; the other side does not hide it. |
| BR-20 | side-effect         | When an admin presses Check now → only the polling sides are checked; with none, Check now is not offered (API 409). |
| BR-21 | audit               | When an admin changes a side's mode or interval → the audit log shows the side, the old value and the new value. |
| BR-22 | compat              | After upgrade → each project shows its old mode and interval on both sides. |
| BR-23 | compat              | After upgrade → each side already on Webhook shows "checking webhooks", then either works normally (hook found or added) or shows the BR-10 warning; Polling sides show nothing new. |
| BR-24 | limit               | When an admin saves Webhook on a repo or board of a connection that already has 20 or more hooked repos or boards → the hook is still added (no cap). |
| BR-25 | edge                | When a side switches from Polling to Webhook → a comment posted shortly before the switch still starts exactly one run. |
| BR-26 | edge                | When two saves (or two projects) need a hook on the same repo or board, or one already exists → only one hook exists, and one comment starts one run. |
| BR-27 | validation          | When an admin saves Webhook and the provider refuses or fails (missing role, rate limit, unreachable, timeout) → the save shows the reason under that side's mode, and the side keeps its previous mode; on create, the project is not created and every setup pick is kept. |
| BR-28 | state               | When an admin fixes the cause (for example, gets the role) and saves Webhook again → the hook is added and the mode is saved. |
| BR-29 | state               | When an admin reconnects a connection whose Webhook sides had lost their hooks → those sides are re-checked; the warning clears when the hook is back, or stays with the new reason. |
| BR-30 | conditional-display | When a connection is just connected → no hook is added on the provider until a project saves Webhook on one of its repos or boards. |
| BR-31 | side-effect         | When a Webhook side switches to Polling or its project is deleted → the hook stays on the provider; comments on a Polling side still start runs only by polling (BR-15, BR-16). |

### Not observable

- The runbook fixes (docs only).
- The shared availability rule in core; its effect is seen through BR-4, BR-5 and BR-7.
- Per-side poll cursors; covered by BR-15 and BR-25.
- Storing reason codes only, never provider text; covered by BR-27 showing generic reasons.

### States

Side mode (per side; one value for both sides of a same-connection project):

- Polling → Webhook: only with a registered hook, registered at save.
- Webhook → Polling: always allowed.
- A Webhook side whose hook is later found failed (by a reconnect or the deploy re-check) stays Webhook and shows the warning; it is never switched automatically.
- At a Polling → Webhook switch, that side is polled one last time, so no comment is missed.
- Webhook → Polling: that side's cursor starts at the switch; the hook is kept.

Hook record (per connection and repository/board path):

- none → registered | failed, on a Webhook save.
- registered | failed → re-checked on reconnect, for the paths used by Webhook sides.
- Existing Webhook sides start as "checking" at deploy, then become registered | failed.

### Limits and validation

- Mode per side: `webhook | polling`. Interval per side: 300, 600, 900 or 1800 seconds.
- Create and update validate each side against its own connection's capability, then register on demand.
- Default: an omitted mode on create is always Polling, and setup always preselects Polling. Webhook is never a default; it is used only when the person picks it. This replaces the requirement's "default to Webhook only when available".
- A same-connection project ("same connection" means the same connection id) refuses different modes or intervals for its two sides (400).
- No cap on how many repositories or boards of one connection get hooks; one hook per Webhook side.
- A save with Webhook waits on one provider call. If the provider gives no answer in time, the save fails with reason "provider unavailable" and nothing changes.

Webhook can be offered on a side when its connection can carry a hook, which is a fact about the connection:

- the method registers a hook per connection and the deployment is ready for it (for example, the board tool's deployment key and secret are set); or
- the connection uses app-level delivery and the deployment has it configured.

Otherwise the side offers Polling only, with the reason and a fix (for example, "webhooks are not set up on this deployment", or "this sign-in method cannot add webhooks").

Saving Webhook on a side (create or change) registers the hook for that side's repository or board right away, unless a registered one is already recorded for it:

- On success: the hook is recorded as registered and the mode is saved.
- On failure (for example, no admin or Maintainer role on that repository, rate limited, provider unreachable): nothing is saved, and the answer carries the reason; the side keeps its previous mode.
- After a failed save for a repository or board, Webhook stays offered and shows the last failure reason for it, so the person can retry; a retry calls the plugin again.
- A connection-wide skip (`secret_missing`, `key_not_deployment` on a per-target connection) hides Webhook on that whole connection: every side on it offers Polling only, with the reason and fix. A reconnect clears it and Webhook is offered again.
- On create, when a picked Webhook fails to register, the whole create is refused (400 on that side's mode field, with the reason) and nothing is created. In setup, all picks are kept, so the person can pick Polling and continue.
- App-level delivery needs no registration, so saving Webhook on it is immediate.

### Edge cases

- Registration refused (role, permission) → save refused with the reason; previous mode kept; retry allowed after the fix.
- Provider rate limit or outage at save → refused with "try again later"; nothing changes.
- Two admins save Webhook on the same repository at the same time, or two projects use the same board → one hook only (no duplicate); both saves succeed.
- A hook already exists at the provider for our address (from before this change) → no second hook; it is recorded as registered.
- Reconnect with a credential that lost the role → the Webhook sides on it get the warning; Switch to polling, or fix and reconnect.
- A hook deleted at the provider later → not noticed until the next save or reconnect; the per-side health shows the silence ("no webhook since").
- Connection needs reconnect, or plugin removed → modes kept; existing health states unchanged.
- Mixed project with one side on Webhook and one on Polling → only the Polling side is polled; Check now polls only the Polling sides, and answers 409 with no Polling side.
- Switch while comments arrive → at most one run per comment (dedupe).
- Webhook → Polling → the hook is kept; its later deliveries are listed as ignored events (BR-16).
- Project deleted → its hooks are kept on the provider; their deliveries match no project (existing unmatched-delivery handling, ADR-0039).
- Deploy re-check of a Webhook side fails → warning on that side; runs from an earlier hook that still exists keep working.

### Tenancy and permission

- `withOrg` on every read and write; project data is also filtered by project id; the tenant comes from the session.
- Another org's project → 404. An admin of P1 only → 404 on P2. A member or viewer changing a mode → 403 before any lookup; nothing is registered.
- Registration uses only the project's own connection in its own org, with org id and connection id in the hook address. No other tenant's connection is touched. The registered path comes from the project row, or from the validated create body's own connection lists under the session's org.
- Per-path hook results are shown only for paths of projects the viewer can see (`project:read`), or org-wide with `connection:read`. Reason codes only.

Per route (ADR-0036):

| Route / screen | Permission | Level | Tenant data touched |
| -------------- | ---------- | ----- | ------------------- |
| `POST /api/projects` | `project:create` (any) | org | project row (both sides), `webhook_targets` rows of the chosen connections |
| `PATCH /api/projects/:projectId` | `project:update` (any) | project | project row, `webhook_targets` rows of the project's connections, poll schedule |
| `GET /api/projects/:projectId/connection` | `project:read` (any) | project | project row, `webhook_targets`, `inbound_events`, poll cursors |
| `GET /api/projects/:projectId/ignored` | `project:read` (any) | project | `inbound_events` of the project |
| `POST /api/projects/:projectId/connection/poll` | `run:create` (any) | project | poll cursors, poll workflow |
| `GET /api/connections`, `GET /api/connections/:connectionId/repos`, `/boards` | `connection:read` (any) | org | connections, `webhook_targets` |
| `POST /api/connections/:provider`, `POST /api/connections/:provider/callback`, `POST /api/connections/:connectionId/reconnect` | `connection:create` (any) | org | connection, `webhook_targets` of that connection |
| `GET /api/providers` | signed-in user | none | manifest data only |
| Webhook intake `POST /webhooks/:provider/:orgId/:connectionId` | signature (constant time) | n/a | `inbound_events`, runs |
| `WebhookCheckWorkflow`, boot step, reconcile | system, `orgId` in input | org | `webhook_targets`, projects of that org |
| Desk > Agent tab | `agent:read` to view, `project:update` to edit, `run:create` for Check now | project | as the routes above |
| Setup step 1 | `project:create` | org | connections, repos, boards, providers |

### Lifecycle, compatibility and side effects

- New: a mode and an interval per side on projects; per connection and repository/board path, a hook record (status, reason, time), written by Webhook saves, reconnects and the deploy re-check, and deleted with the connection.
- Mode and interval changes are audited per side (`audit.ts:35-36`). Hook results are not audited.
- Hooks are never removed by Agent Desk (human); they go only when someone deletes them at the provider.
- Existing projects copy their single mode and interval to both sides.
- At deploy, every side already on Webhook is re-checked once. Its hook is registered when missing (never duplicated) and recorded; until done, that side shows "checking webhooks". A failure gives the warning. Polling sides and connections with no Webhook side get no provider call.
- Behaviour change: Polling projects no longer start runs from a live hook.
- Behaviour change: connecting no longer adds hooks. Hooks already on the provider from earlier connects stay; on Polling sides they deliver only ignored events.
- Behaviour change: new projects default to Polling.
- Supersedes ADR-0013 (Webhook default, one mode) and the multi-provider spec's BR-10 (`2026-12-04-multi-provider-projects-design.md`, modes from the board manifest only).
- Runbooks fixed: `docs/runbooks/connect-trello.md` line 118 and `docs/runbooks/connect-gitlab.md` line 229 ("Use Polling", "first 20").
- What a user sees happen: a hook appears on the provider for a repository or board when its side saves Webhook; at deploy, hooks appear for the sides already on Webhook if they were missing; runs start only through each side's mode; a dropped webhook on a Polling side is listed in ignored events; mode and interval changes appear in the audit log; no ticket comments change.

### Out of scope

- No hook registration at connect, and no bulk registration of every eligible repository or board (human).
- No removal of hooks that no Webhook side uses any more (human).

## Architecture

Confirmed by the human at planning time.

### Overview

```mermaid
flowchart LR
    classDef new fill:#e6f4ea,stroke:#1e7a34
    classDef changed fill:#fff4e5,stroke:#b26a00

    subgraph web["apps/web"]
        WEB["Desk Agent tab, Setup step 1, SetupReady, compact status"]:::changed
    end
    subgraph api["apps/api"]
        PROJ["projects.service (create / update / connection)"]:::changed
        CONN["connections.service (connect / reconnect)"]:::changed
        HOOKIN["webhooks.controller"]
    end
    subgraph core["packages/core"]
        AVAIL["providers/trigger-modes.ts"]:::new
        REG["providers/webhook-registration.ts"]:::new
        GATE["intake/process-ticket-event.ts (side gate)"]:::changed
    end
    subgraph worker["apps/worker"]
        CHECK["WebhookCheckWorkflow + boot step + reconcile"]:::new
        POLL["poll per side + finalSides"]:::changed
    end
    subgraph plugins["plugins (via plugin-sdk 1.1.0)"]
        PLUG["registerWebhookTarget, deploymentReady, webhookTip, docsUrl"]:::changed
    end
    PG[("Postgres: projects, webhook_targets, connections, inbound_events")]:::changed
    TEMP[("Temporal")]
    PROV["Provider APIs"]

    WEB -->|"per-side mode, interval (contracts DTOs)"| PROJ
    PROJ -->|"triggerModesOf(connection, path)"| AVAIL
    PROJ -->|"Webhook save: register one path"| REG
    CONN -->|"reconnect: start webhook-check"| TEMP
    PROJ -->|"final poll, schedule sync"| TEMP
    TEMP --> CHECK
    TEMP --> POLL
    CHECK -->|"register unchecked Webhook paths"| REG
    REG -->|"one call per target"| PLUG
    PLUG -->|"create or reuse hook"| PROV
    REG -->|"upsert row under withOrg"| PG
    PROV -->|"signed webhook"| HOOKIN
    HOOKIN --> GATE
    GATE -->|"ignored_side_polling or run"| PG
    POLL -->|"poll Polling sides only"| PROV
```

By layer:

- **plugin-sdk** (contract 1.1.0, additive):
  - `ConnectPart.registerWebhookTarget?(ctx, {url, secret, path})` returns `{status:'registered', scope:'target'|'account'}` or `{status:'skipped', reason, scope:'target'|'connection'}`. It throws `PluginError` to mean failed. It MUST NOT create a hook when one for `url` already exists on that target.
  - `WebhookPart.deploymentReady?(): boolean`.
  - Manifest gets `webhookTip?` and `docsUrl?` (absolute https).
  - The old `registerWebhook` is deprecated and kept only as a fallback: it is called on save and treated as account scope.
  - Testkit checks cover the new methods, including "registering twice creates one hook".
- **plugins** (github, gitlab, trello, jira, fake): implement the above. Each registers one target per call. The bulk listing and `MAX_HOOKS` are removed. Plugins import only plugin-sdk (ADR-0045).
- **packages/contracts**: enums, DTO fields, audit field list.
- **packages/db**: migration 0060, Drizzle schema.
- **packages/core**:
  - `providers/trigger-modes.ts`: the pure availability rule.
  - `providers/webhook-registration.ts`: `registerWebhookPath(...)`. It makes one plugin call through the host and writes the result row under `withOrg`. The api and the worker both use it.
  - The intake gate in `intake/process-ticket-event.ts`, which also writes `inbound_events.side`.
  - Names in `temporal-names.ts`: `WORKFLOW.webhookCheck`, `webhookCheckWorkflowId`, `pollFinalWorkflowId`.
- **apps/api**: saving a side as Webhook registers that path synchronously; reconnect clears results and starts a re-check; DTOs and validation per side; Polling default.
- **apps/worker**: `WebhookCheckWorkflow`, used for reconnect and the deploy re-check; a boot step and the daily reconcile start it; per-side poll and the final poll.
- **apps/web**: contracts only.
- **Runner and Kubernetes**: no change.

Layering follows rule 2 (`apps → core → db → contracts`; `web → contracts`).

#### Availability rule (core `triggerModesOf(connection, path)`)

Webhook is offered before any hook exists. The save proves it by registering. A failed try is a 400 with the reason, the option stays offered, and the last reason is shown.

- Polling is offered when the manifest's intake lists it (it always does today).
- Webhook requires the manifest's intake to list webhook, and then:
  - app-level delivery (the method needs no own hook): offered only when `deploymentReady()`. Otherwise it is not offered and the reason is `deployment_not_ready`.
  - per-target delivery (the plugin can register):
    - When `connections.webhook_reason` is set (a connection-scope skip: `secret_missing`, `key_not_deployment`), Webhook is not offered on any path of that connection. The side is Polling only, with that reason and its fix. `ConnectionDto.webhook.available = false`. A reconnect clears the reason and Webhook comes back.
    - Otherwise Webhook is offered. `webhookReason` = the path row's (or the `''` row's) reason when it is failed or skipped, else null. A per-path failure keeps Webhook offered; a retry save calls the plugin again.
  - neither: not offered.
- Default: Polling always.
- A saved Webhook side shows the warning and Switch to polling when its row is failed or skipped, when the connection has a reason, or when an app-level side is not ready. With no row it shows pending.

#### Provider adapters

- GitHub token / person: `registerWebhookTarget(path=repo)`. If the account is not admin on the repo, the result is skipped `no_permission`. An existing hook for the URL is reused. For the App method, delivery is app-level and `deploymentReady` means `GITHUB_WEBHOOK_SECRET` is set.
- GitLab: the project is looked up by path. Below Maintainer the result is skipped `no_permission`. An existing hook is reused.
- Trello: the path is the board. A missing app secret gives skipped `secret_missing` with scope connection. A pasted key that is not the deployment's key gives skipped `key_not_deployment` with scope connection. An existing hook for the URL and board is reused.
- Jira: one site hook, registered with scope account (row path `''`). An existing hook is reused.
- Fake: scripted outcomes through the existing dev-marker pattern, plus existing-hook tracking. `deploymentReady` means `FAKE_WEBHOOK_SECRET` is set.
- No caps anywhere.
- Tips and `docsUrl` come from the manifests; no provider names in the web (rule 3; ADR-0045).

#### Plugin tips and setup help

Each plugin supplies one short `webhookTip`: plain text, at most 200 characters, no markup (enforced in the manifest schema; the web renders it as text). It sits next to `docsUrl`. No tip mentions a repository or board cap.

| Plugin | `webhookTip` |
| ------ | ------------ |
| github | "Webhooks need admin rights on the repository. With the GitHub App, the deployment's GITHUB_WEBHOOK_SECRET must be set." |
| gitlab | "Webhooks need the Maintainer or Owner role on the GitLab project, and GitLab must be able to reach this Agent Desk address." |
| trello | "Webhooks need the deployment's own Trello API key and secret (TRELLO_API_KEY, TRELLO_API_SECRET). A pasted key from another app can only poll." |
| jira | "Webhooks need a Jira account that is allowed to create webhooks (Jira admin)." |
| fake | "Test provider: webhooks work when the deployment sets FAKE_WEBHOOK_SECRET." |

- The generic provider help copy in `apps/web/src/mocks/connection.ts` is replaced by these tips, via `ProviderDto.webhookTip` and `docsUrl`.
- The setup step's ping / relay help is display-only. The web replaces the local-cluster / relay text with the provider's `webhookTip` and shows the side's registration result from `ProjectConnectionDto.registration` (status and reason). No new API field: `ProviderDto.webhookTip` / `docsUrl` and `ProjectConnectionDto.registration` already carry everything the screen needs.
- The runs-list connection banner (`toConnectionWarning` in `apps/web/src/features/runs/map.ts`) stops hardcoding "GitHub" and names the side's provider from the provider catalog (`displayName`), per rule 3.

### Data model

Migration: `packages/db/migrations/0060_trigger_mode_per_side.sql` plus Drizzle meta (rule 8: no applied migration is edited). The migration creates no `webhook_targets` rows and calls no provider; Webhook sides without a row are what the deploy re-check picks up.

```mermaid
erDiagram
    %% webhook_targets is new; projects, connections, inbound_events change
    connections ||--o{ webhook_targets : "has hook results per path (new)"
    connections ||--o{ projects : "code side (code_connection_id)"
    connections ||--o{ projects : "board side (board_connection_id)"
    projects ||--o{ inbound_events : "receives (side added)"
```

#### projects (changed; scope: org, project)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| code_trigger_mode | text | no | 'polling' | CHECK in ('webhook','polling') | added | Code side mode; backfilled per org from `trigger_mode` (FORCE RLS loop, as in 0055). |
| code_poll_interval_seconds | integer | no | none (backfilled) | CHECK in (300,600,900,1800) | added | Code side interval; backfilled per org from `poll_interval_seconds`. |
| trigger_mode | text | no | 'polling' | existing CHECK | changed (default from 'webhook') | Board side; for one connection, the project. |
| (constraint) projects_one_trigger_per_connection_check | | | | CHECK | added | `code_connection_id <> board_connection_id OR code_trigger_mode = trigger_mode`. Agent call: the database enforces the mode only; the interval match for one connection is held by the api and the contracts schema (BR-8). |

RLS: unchanged.

#### connections (changed; scope: org)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| webhook_reason | text | yes | null | | added | Connection-wide skip reason (`secret_missing`, `key_not_deployment`) from the last registration. A reconnect clears it. |

RLS: unchanged.

#### webhook_targets (new; scope: org)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| org_id | uuid | no | | index (org_id) | added | Tenant. |
| connection_id | uuid | no | | PK part; FK → connections, on delete cascade | added | |
| path | text | no | | PK part | added | Repository or board path; `''` = account-wide. Parameterised in SQL. |
| status | text | no | | CHECK in ('registered','failed','skipped') | added | |
| reason | text | yes | null | | added | `WebhookReason` code only, never provider text. |
| checked_at | timestamptz | yes | | | added | |

PK (connection_id, path). One row per repository or board we tried, so a second project on the same path reuses it.
RLS: `org_isolation` policy; ENABLE + FORCE RLS; app grants. All access through `withOrg` (rule 4). RLS leak test.

#### inbound_events (changed; scope: org, project)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| side | text | yes | null | CHECK in ('board','code') | added | Side the event was resolved to; NULL on old rows. Feeds per-side "last webhook event". |

RLS: unchanged.

### API

No new endpoint.

| Method | Path | Who may call it | Request | Response | Contract |
| ------ | ---- | --------------- | ------- | -------- | -------- |
| POST | `/api/connections/:provider` | org `connection:create` | unchanged | unchanged | Connect registers nothing (the inline `registerWebhook` call is removed). |
| POST | `/api/connections/:provider/callback` | org `connection:create` | unchanged | unchanged | Same as above. |
| POST | `/api/connections/:connectionId/reconnect` | org `connection:create` | unchanged | unchanged | Deletes that connection's `webhook_targets` rows and its `webhook_reason`, then starts `webhook-check-{connectionId}`, terminating any run in progress so the latest credential wins. |
| GET | `/api/connections` | org `connection:read` | none | `ConnectionDto[]` | `ConnectionDto` + `webhook: { delivery: 'per_target'|'app_level'|'none', available: boolean, reason: WebhookReason|null }` (connection-wide: can this connection get webhooks at all; no "pending" at connect). `available` is false when `webhook_reason` is set (per_target), when `deploymentReady()` is false (app_level, reason `deployment_not_ready`), or when delivery is none; otherwise true. |
| GET | `/api/connections/:connectionId/repos` | org `connection:read` | unchanged | `RepoDto[]` | `RepoDto` + `triggerModes: TriggerMode[]`, `webhookReason: WebhookReason|null` for that path. After a per-path failed or skipped try, `triggerModes` still includes webhook and `webhookReason` carries the last reason. When the connection has `webhook_reason`, `triggerModes` is polling only and `webhookReason` is that connection reason. |
| GET | `/api/connections/:connectionId/boards` | org `connection:read` | unchanged | `BoardDto[]` | `BoardDto` + `triggerModes`, `webhookReason`, as for repos. |
| GET | `/api/providers` | signed-in user | none | `ProviderDto[]` | `ProviderDto` + `webhookTip: string|null`, `docsUrl: string|null`. |
| POST | `/api/projects` | org `project:create` | `CreateProjectRequest`: `triggerMode` becomes optional; + `codeTriggerMode`, `codePollIntervalSeconds` (optional). An omitted mode is Polling. | `ProjectDto` | `ProjectDto` + `codeTriggerMode`, `codePollIntervalSeconds`; `triggerMode`/`pollIntervalSeconds` stay as the board side (for one connection, the project). |
| PATCH | `/api/projects/:projectId` | project `project:update` | `UpdateProjectRequest` + `codeTriggerMode`, `codePollIntervalSeconds` | `ProjectDto` | As above. |
| GET | `/api/projects/:projectId/connection` | project `project:read` | none | `ProjectConnectionDto` | Additive: top level stays the board side, plus `modes` and `registration {status, reason, checkedAt}`; gains `code: TriggerSideDto | null` (null for one connection). |
| GET | `/api/projects/:projectId/ignored` | project `project:read` | unchanged | unchanged | Now also lists `ignored_side_polling` rows. |
| POST | `/api/projects/:projectId/connection/poll` | project `run:create` | none | unchanged | Polls only the Polling sides; 409 when none polls, or when all are paused or backing off. |

Contracts (`packages/contracts`, additive, contracts first):

- `enums.ts`: `WebhookRegistrationStatus` = `registered | failed | skipped | not_applicable | pending` (pending: a Webhook side whose path has no result yet, while a re-check runs).
- `WebhookReason`, the one set for every area: `no_permission` (the account cannot add a hook on that repository or board: not admin, below Maintainer, no admin webhook right), `key_not_deployment` (a pasted key that is not the deployment's own app key), `secret_missing` (the deployment's app secret is not set, so registration is impossible), `deployment_not_ready` (app-level delivery is not configured on the deployment), and the `PluginError` codes `reauth`, `unavailable`, `rate_limited`, `not_found`, `conflict`. `pending` and `not_applicable` are statuses, not reasons.
- `TriggerSideDto` (each side in `ProjectConnectionDto`): mode, modes, registration (row status; `not_applicable` for app-level; `pending` for a Webhook side with no row), last webhook event by `inbound_events.side`, polling from that side's cursor and interval.
- Intake outcome `ignored_side_polling`, shown in the existing ignored list; no schema change (outcome is free text).
- `schemas/audit.ts` + `codeTriggerMode` and `codePollIntervalSeconds`. Registration results are not audited.
- `docsUrl` must be absolute https; contracts refuse a relative or non-https value.

Create and update behaviour:

- Each side's mode is checked against `triggerModesOf(connection, path)`. Webhook on a connection with `webhook_reason` set is refused with a 400 and that reason, before any plugin call.
- For each side being saved as Webhook on a per-target connection, the api calls `registerWebhookPath` synchronously, outside any transaction, before the insert or update (at most 2 sides and a few provider calls each).
  - Registered: the save goes ahead. The call is made even when a row already says registered: it confirms the hook still exists and creates none if it does.
  - Failed or skipped: the result is recorded (path row, or `connections.webhook_reason` for a connection-scope skip). The answer is 400 with pointer `/triggerMode` or `/codeTriggerMode` and the reason, and nothing is saved. After a per-path result Webhook stays offered, and a retry save calls the plugin again; after a connection-scope skip Webhook is hidden on that connection until a reconnect.
- An omitted mode is Polling and needs no registration.
- App-level sides make no call; they need `deploymentReady`.
- One connection: the board fields set both sides; a different code value is a 400.
- A side moved to Polling resets only its own cursor. A side moved from Polling to Webhook gets one best-effort final poll, `PollOnceWorkflow` `{finalSides:[side]}`, id `poll-final-{projectId}-{side}`, started after commit. The schedule is then re-synced.

Webhook intake: the signature check is unchanged and comes first (constant time, no DB read before it). After resolution, a project whose event side is Polling gets `ignored_side_polling`. This is decided per project in the fan-out (ADR-0039) and applies to the webhook channel only.

Naming: no path is added or renamed; the change keeps the existing paths as they are (ADR-0036 guard order and rule 7 unchanged). The existing `/api/connections/:connectionId/reconnect` and `/api/projects/:projectId/connection/poll` keep their names; renaming them is out of scope.

### Folder structure

```text
packages/plugin-sdk/
└── src/
    ├── plugins.ts                        # M  registerWebhookTarget (no second hook), deploymentReady; registerWebhook deprecated
    ├── manifest.ts                       # M  webhookTip, docsUrl (absolute https)
    ├── values.ts                         # M  WebhookTargetResult schema, reason codes, scopes
    ├── version.ts                        # M  CONTRACT_VERSION 1.1.0
    ├── index.ts                          # M  exports
    └── testkit/checks.ts                 # M  new-method checks, "registering twice creates one hook"
packages/plugin-sdk/test/
├── testkit.test.ts                       # M  new checks pass for a conforming fake plugin, fail for one that creates a second hook
└── schemas.test.ts                       # M  WebhookTargetResult and manifest webhookTip/docsUrl (https only)

plugins/
├── github/
│   ├── src/connect.ts                    # M  one-repo registration, no_permission skip, MAX_HOOKS and bulk listing removed
│   ├── src/webhook.ts                    # M  deploymentReady (GITHUB_WEBHOOK_SECRET)
│   ├── src/manifest.ts                   # M  webhookTip (table above) and absolute runbook docsUrl
│   ├── test/connect.test.ts              # M  every registration branch, no second hook, no cap
│   └── test/contract.test.ts             # M  testkit checks and manifest fields
├── gitlab/
│   ├── src/connect.ts                    # M  one project by path, Maintainer check, no cap
│   ├── src/manifest.ts                   # M  webhookTip (table above) and absolute runbook docsUrl
│   ├── test/connect.test.ts              # M  every registration branch, no second hook, no cap
│   └── test/contract.test.ts             # M  testkit checks and manifest fields
├── trello/
│   ├── src/connect.ts                    # M  one board, connection-scope skips (secret_missing, key_not_deployment), no cap
│   ├── src/manifest.ts                   # M  webhookTip (table above) and absolute runbook docsUrl
│   ├── test/connect.test.ts              # M  every registration branch, no second hook, no cap
│   └── test/contract.test.ts             # M  testkit checks and manifest fields
├── jira/
│   ├── src/connect.ts                    # M  account-scope site hook
│   ├── src/manifest.ts                   # M  webhookTip (table above) and absolute runbook docsUrl
│   ├── test/connect.test.ts              # M  every registration branch, no second hook
│   └── test/contract.test.ts             # M  testkit checks and manifest fields
└── fake/
    ├── src/connect.ts                    # M  scripted registration outcome via the dev marker
    ├── src/store.ts                      # M  existing-hook tracking, outcome markers
    ├── src/dev.ts                        # M  dev routes webhook-outcome and hooks list
    ├── src/webhook.ts                    # M  deploymentReady (FAKE_WEBHOOK_SECRET)
    ├── src/manifest.ts                   # M  webhookTip (table above) and docsUrl
    ├── test/connect.test.ts              # M  every registration branch, no second hook
    ├── test/contract.test.ts             # M  testkit checks and manifest fields
    └── test/store.test.ts                # M  hook marker

packages/contracts/
└── src/
    ├── enums.ts                          # M  WebhookRegistrationStatus, WebhookReason
    └── schemas/
        ├── connections.ts                    # M  ConnectionDto.webhook; RepoDto/BoardDto triggerModes and webhookReason
        ├── providers.ts                      # M  webhookTip (plain text, at most 200 characters), docsUrl
        ├── projects.ts                       # M  ProjectDto code fields, Create/Update requests, ProjectConnectionDto (modes, registration, code)
        ├── audit.ts                          # M  codeTriggerMode, codePollIntervalSeconds
        ├── projects.test.ts                  # M  schema tests
        ├── connections.test.ts               # M  schema tests
        ├── providers.test.ts                 # M  tip non-empty when present, length bound, absolute https docsUrl
        └── audit.test.ts                     # M  schema tests

packages/db/
├── src/schema/app.ts                     # M  projects and connections columns, webhookTargets table, inbound_events.side
├── migrations/
│   ├── 0060_trigger_mode_per_side.sql    # A  per-org backfill, checks, defaults, table, RLS
│   └── meta/
│       ├── _journal.json                 # M  drizzle meta
│       └── 0060_snapshot.json            # A  drizzle meta
└── test/
    ├── migrate.int.test.ts               # M  from 0059: backfill per side, checks, polling defaults
    ├── rls.int.test.ts                   # M  webhook_targets leak test
    └── applied-migrations.sha256         # not touched: pinned at 47 entries, unmaintained since 0046

packages/core/
├── src/
│   ├── providers/trigger-modes.ts        # A  availability rule (triggerModesOf, side registration status)
│   ├── providers/webhook-registration.ts # A  registerWebhookPath (one plugin call, row upsert under withOrg)
│   ├── providers/index.ts                # M  exports
│   ├── temporal-names.ts                 # M  WORKFLOW.webhookCheck, webhookCheckWorkflowId, pollFinalWorkflowId
│   └── intake/process-ticket-event.ts    # M  ignored_side_polling gate on the webhook channel, write inbound_events.side
└── test/
    ├── providers/trigger-modes.test.ts   # A  every availability branch and reason
    ├── providers/webhook-registration.int.test.ts # A  row writes, connection-scope reason, reuse of an existing hook
    └── intake-side-polling.int.test.ts   # A  webhook to a Polling side ignored with its side, poll channel not gated, per-project fan-out

apps/api/
├── src/
│   ├── connections/connections.service.ts # M  no registration at connect; reconnect clears and starts the check; DTO and per-path availability; resumeRevokedPolling per side
│   ├── projects/projects.service.ts      # M  per-side validation, sync registration, polling default, cursors, final poll, connection DTO per side, pollNow
│   ├── projects/project-schedules.ts     # M  schedule while any side polls, smallest interval
│   └── audit/audit-changes.ts            # M  code-side audited fields
├── src/audit/audit-changes.test.ts       # M  per-side fields
└── test/
    ├── projects.int.test.ts              # M  per side: allowed, 403, 404, cross-tenant, P1/P2, 400 with reason, retry, default polling, final poll, health
    ├── connections.int.test.ts           # M  no hook at connect, reconnect clears and starts the check, per-path availability
    ├── connections-token.int.test.ts     # M  no hook at token connect
    ├── webhooks.int.test.ts              # M  signed delivery to a Polling side: ignored row with side, no run; signature still first
    ├── providers.int.test.ts             # M  tip and docsUrl
    ├── upgrade.int.test.ts               # M  api side of the upgrade: old mode and interval on both sides, Webhook sides show pending before the check
    ├── audit-changes.int.test.ts         # M  per-side audit
    └── helpers/fixtures.ts               # M  per-side payloads

apps/worker/
├── src/
│   ├── workflows/webhook-check.workflow.ts  # A  WebhookCheckWorkflow
│   ├── workflows/index.ts                # M  export
│   ├── workflows/schedules.workflow.ts   # M  reconcile starts lost checks
│   ├── activities/webhook-check.activity.ts # A  listUncheckedWebhookPaths, registerWebhookPath activity
│   ├── activities/types.ts               # M  wiring
│   ├── activities/index.ts               # M  wiring
│   ├── activities/reconcile.activity.ts  # M  wiring
│   ├── activities/poll.activity.ts       # M  per-side due polling, finalSides, pause rule
│   ├── webhook-check-boot.ts             # A  ensureWebhookChecks (deploy re-check)
│   └── main.ts                           # M  call the boot step
└── test/
    ├── webhook-check.workflow.test.ts    # A  time-skipping: retry, rate-limit sleep, idempotent
    ├── webhook-check.replay.test.ts      # A  replay (resource-gate.replay.test.ts pattern)
    ├── webhook-check-boot.test.ts        # A  boot finds only Webhook sides without a row
    ├── webhook-check.activities.int.test.ts # A  activities against Testcontainers + fake: only Webhook-side paths without a row, row in its own org, connection-scope reason stored
    ├── webhook-check-upgrade.int.test.ts # A  db at 0059, migrate, ensureWebhookChecks + activities: hooks only for Webhook-side paths, rows per org, failure shows the warning, second run adds no hook
    ├── reconcile.test.ts                 # M  reconcile starts lost checks
    ├── reconcile.int.test.ts             # M  reconcile starts lost checks
    ├── workflows-in-process.test.ts      # M  in-process case for coverage
    └── poll.int.test.ts                  # M  side by mode, interval per side, final poll, Webhook side not polled

apps/web/
├── scripts/parity.mjs                    # M  register the approved boards
├── src/
│   ├── features/setup/map.ts             # M  modes from RepoDto/BoardDto, Polling preselected
│   ├── features/setup/mutations.ts       # M  per-side body
│   ├── features/projects/map.ts          # M  per-side status and warning; worse side for compact status
│   ├── features/runs/map.ts              # M  banner per side, provider name from catalog, plugin tip instead of relay text
│   ├── features/desk/mutations.ts        # M  per-side body
│   ├── features/chrome/useShellData.ts   # M  RepoBlock fed the worse side
│   ├── features/audit/changeRows.ts      # M  code-side labels
│   ├── screens/Setup1.tsx                # M  per-side mode groups, last-failure line, per-side errors
│   ├── screens/SetupReady.tsx            # M  per-side Trigger rows when mixed
│   ├── screens/DeskAgentPanels.tsx       # M  ConnectionPanel per side, sameConnection
│   ├── screens/DeskAgent.tsx             # M  per-side wiring
│   ├── screens/desk.stories.tsx          # M  desk stories below
│   ├── screens/setup.stories.tsx         # M  setup stories below
│   ├── screens/storyIds.ts               # M  story ids for the approved boards
│   ├── components/TriggerModeSetting.tsx # M  modes, reason, read-only, setting up, last failure, checking
│   ├── components/TriggerModeSetting.stories.tsx # M  states below
│   ├── components/ConnectionRow.tsx      # M  connection-level Webhooks line
│   ├── components/ConnectionRow.stories.tsx # M  OrgConnectionsWebhook
│   ├── app/routes/o.$org.p.$project.desk.agent.tsx # M  per-side save, read-only, Switch to polling, refetch while pending
│   ├── app/routes/o.$org.projects.new.$step.tsx    # M  per-side setup wiring
│   ├── mocks/types.ts                    # M  fixture types
│   ├── mocks/connection.ts               # M  per-side copy; generic provider help and relay ping copy replaced by plugin tips and the registration result; reason copy from the one set
│   ├── mocks/dto/projects.ts             # M  per-side mode, interval, registration incl. pending
│   ├── mocks/msw/handlers.ts             # M  handlers
│   ├── mocks/msw/connections.ts          # M  scenarios per side status
│   ├── mocks/msw/shellScenarios.ts       # M  failed save and retry, warning after re-check, two projects on one repo, read-only reader
│   └── mocks/msw/contract.test.ts        # M  parse every new fixture
│   (web unit tests next to the changed files: features/projects/map.test.ts, features/setup/map.test.ts,
│    features/runs/map.test.ts, features/desk/agent.tabs.route.test.tsx, features/setup/setup.route.test.tsx,
│    features/audit/changeRows.test.ts, TriggerModeSetting component test)
└── e2e/
    ├── local/trigger-mode.spec.ts        # A  mixed vs same, registration failure and retry, Switch to polling, gate, final poll
    ├── local/mixed-project.spec.ts       # M  per-side cases
    ├── local/connection-health.spec.ts   # M  per-side cases
    ├── local/rbac-project-admin-desk.spec.ts # M  lower role cannot change the mode, P1-only admin 404
    ├── local/helpers.ts                  # M  createProjectWith per side (default Polling), scriptWebhookOutcome, fakeHooks, waitForSideRegistration
    ├── local/*.spec.ts                   # M  each `deliver: 'webhook'` call targets a side saved Webhook explicitly
    ├── mock/trigger.spec.ts              # M  states, tips, app-level side
    ├── mock/setup-repo-board.spec.ts     # M  groups, Polling preselected, create failure keeps picks
    ├── mock/agent-tabs.spec.ts           # M  side states, tips, loading, error
    ├── mock/desk-access.spec.ts          # M  read-only
    └── mock/setup.spec.ts                # M  SetupReady mixed

scripts/
└── e2e-local.ts                          # M  per-side body; webhook scenario saves Webhook explicitly

design/prototype/project/
├── canvas.json                           # M  register the approved boards
├── DeskAgentConnectionSame.dc.html     # A  approved board
├── DeskAgentConnectionMixed.dc.html    # A  approved board
├── DeskAgentConnectionSettingUp.dc.html# A  approved board
├── DeskAgentConnectionWebhookFailed.dc.html# A  approved board
├── DeskAgentConnectionLastFailure.dc.html# A  approved board
├── DeskAgentConnectionWebhookUnavailable.dc.html# A  approved board
├── DeskAgentConnectionWebhookMissing.dc.html# A  approved board
├── DeskAgentConnectionChecking.dc.html # A  approved board
├── DeskAgentConnectionAppLevel.dc.html # A  approved board
├── DeskAgentConnectionReadOnly.dc.html # A  approved board
├── DeskAgentConnectionSaveError.dc.html# A  approved board
├── DeskAgentConnectionLoading.dc.html  # A  approved board
├── DeskAgentConnectionError.dc.html    # A  approved board
├── Setup1MixedModes.dc.html            # A  approved board
├── Setup1SameConnectionModes.dc.html   # A  approved board
├── Setup1WebhookUnavailable.dc.html    # A  approved board
├── Setup1WebhookLastFailure.dc.html    # A  approved board
├── Setup1WebhookFailed.dc.html         # A  approved board
├── Setup1WebhookWaiting.dc.html        # A  approved board
├── Setup1WebhookChecking.dc.html       # A  approved board
├── Setup1WebhookFailedAfterCreate.dc.html# A  approved board
├── Setup1WebhookReceived.dc.html       # A  approved board
├── SetupReadyMixed.dc.html             # A  approved board
├── ProjectsWebhookMissing.dc.html      # A  approved board
├── ProjectsMemberWebhookMissing.dc.html# A  approved board
├── RunsProblemsWebhookSilent.dc.html   # A  approved board
└── OrgConnectionsWebhook.dc.html       # A  approved board

docs/
├── adr/
│   ├── 0050-trigger-mode-per-side-and-on-demand-webhooks.md # A  new ADR
│   ├── 0013-webhook-and-polling-intake.md # M  amended-by line
│   ├── 0045-provider-plugin-sdk-and-independent-plugin-packages.md # M  amended-by line
│   └── README.md                         # M  index
└── runbooks/
    ├── connect-trello.md                 # M  line 118
    ├── connect-gitlab.md                 # M  line 229 and the 20-cap row
    ├── connect-github-app-local.md       # M  on-demand hooks
    └── connect-jira.md                   # M  on-demand hooks, no cap
```

### Third-party libraries

| Library | New or existing | Used for | Approval |
| ------- | --------------- | -------- | -------- |
| None new | existing | All work uses existing libraries. | existing |

### Services and integrations

| Service | New or existing | How it is used |
| ------- | --------------- | -------------- |
| Provider APIs (GitHub, GitLab, Trello, Jira) | existing | Existing hook endpoints, now one target per call, only for Webhook sides. |
| Temporal | existing | One new short workflow (`WebhookCheckWorkflow`), a one-off `PollOnceWorkflow` start, the existing schedule. |
| Postgres | existing | Migration 0060 and the new RLS table. |
| SecretStore | existing | Credential and per-connection webhook secret read by name through the plugin host; the secret is kept on reconnect so existing hooks still verify. |

### Configuration

No config change. Uses `PUBLIC_ORIGIN`, `GITHUB_WEBHOOK_SECRET`, `TRELLO_API_KEY` / `TRELLO_API_SECRET` and `FAKE_WEBHOOK_SECRET` through the existing configs.

### Other decisions

- **Worker, `WebhookCheckWorkflow({orgId, connectionId})`**, id `webhook-check-{connectionId}`:
  1. Activity `listUncheckedWebhookPaths` returns the distinct paths of this connection used by a Webhook side that have no row; bounded by the number of projects.
  2. For each path, the activity `registerWebhookPath` (core) runs with `ACTIVITY_RETRY`. A `rate_limited` error with a reset time makes the workflow sleep with a durable timer. Paths run one at a time.
  Every step is idempotent (no second hook, rows upserted). It gets a replay test.
- **Boot step `ensureWebhookChecks`** (`apps/worker/src/webhook-check-boot.ts`, called from `main.ts`, like `ensureResourceGate`): it lists orgs (as gate-restore does); under `withOrg` it finds connections with Webhook sides that have no row, then starts the workflow for each; "already started" is fine. This is the deploy re-check. The daily `ReconcileWorkflow` does the same for starts that were lost.
- **Poll**: one schedule per project, at the smallest interval among the Polling sides; it exists when any side polls. `pollOnce` polls a side only when it is in Polling mode and due (`last_polled_at` + its interval, with 10% tolerance). An optional `PollInput.finalSides` polls the named sides exactly once, whatever their mode, and never pauses the schedule; old inputs keep working. The board pause pauses the schedule (as today); a code side that is the only polled side may pause it too. `project-schedules.ts` sync and `connections.service.resumeRevokedPolling` use the per-side columns.
- **Events and live updates**: no SSE change. The web refetches while a side shows pending (re-check running).
- **Failure, observability, scale**: provider work is bounded by the number of Webhook sides, not account size; a save makes a few calls. A slow provider slows only that save, bounded by the plugin fetch timeouts, and the failure is shown as the reason. Log line `webhook registration provider= connectionId= status= reason= scope=` (codes only, rule 5). A hook deleted at the provider is noticed on the next save or reconnect; per-side health ("no webhook since") shows the silence meanwhile. If the final-poll start fails, it is logged and comments since the last poll can be missed; the save still succeeds.
- **Secrets**: no new secret; only codes are stored or logged.
- **Unused hooks are never removed** (human).
- **Sensitive paths**: migrations, webhooks (intake gate, registration), secrets/tokens, worker poll, RLS (new table). Label `review:sensitive`.
- **ADR**: new ADR-0050 (`docs/adr/0050-trigger-mode-per-side-and-on-demand-webhooks.md`), "Trigger mode per side, exclusive, Polling by default; webhooks registered on demand per target". It amends ADR-0013 (one mode, Webhook default) and ADR-0045 (SDK 1.1).

## UI and Storybook

Screens and components this changes:

- **Desk > Agent > Repository and board** (`/o/$org/p/$project/desk/agent?tab=github`), `ConnectionPanel` in `DeskAgentPanels.tsx`: gains `repository.trigger?` and `board.trigger` per side (mode, interval, availability, last heard, warning) and a `sameConnection` flag. States: loading / error (existing), ready same-connection, ready mixed, Webhook unavailable per side (option hidden + reason), setting up the webhook (side's controls disabled), setup failed (reason block), last failure (side on Polling with a failed or skipped registration: muted line, Webhook still offered), app-level (not applicable: Webhook offered, no hook of its own, no "Setting up" state), saved Webhook with no hook (warning + Switch to polling), checking (pending after deploy or reconnect), saving (latest pick shows), save error per side, read-only, side needs reconnect / unavailable (existing `SideStatus`). One "Check now" at the bottom when any side polls, with the caption "Checks only the sides on Polling." Loading shows "Loading the repository connection" / "Loading the board connection" per section; error shows "Could not load the connection. Try again." with the request ID and "Retry".
- **`TriggerModeSetting`** (component): props `modes: TriggerMode[]` (available), `unavailable?: { reason: string; fix?: string; tip?: string; href?: string }`, `readOnly?: boolean`, `label` (aria-label per side). With one mode available there is no SegmentedControl for the mode; it is shown as text, and the interval control stays when polling. States: Default, SettingUp, SetupFailed, Unavailable, LastFailure, Checking, AppLevel, ReadOnly, Error.
- **Setup step 1** (`/o/$org/projects/new/repo`), `Setup1Connections`: per-side mode groups; `errors.mode` per side. States: same / mixed groups, Webhook unavailable per side, last failure for the picked repository/board (Webhook still offered), Webhook failed on Continue, after create: waiting for the first comment / checking / failed after create (display only); existing loading / empty / error of the lists unchanged; empty connection list = no mode group.
- **SetupReady**: one Trigger row per side when mixed ("Repository trigger Polling, every 10 min", "Board trigger Webhook"), and the "Listening for your first command" line names each side's state, e.g. "Board: Webhook set up, no comment yet. Repository: last checked 20s ago (polling)."
- **Compact status surfaces**: Projects list (`ProjectRow`), project switcher, side menu `RepoBlock` (`useShellData`), Desk frame, runs-list connection banner (`toConnectionWarning`). They are fed a status that picks the worse side; no new component.
- **Connections page** (`OrgConnections`, `ConnectionRow`), from `ConnectionDto.webhook`: delivery `app_level` and available → "Webhooks sent by the app"; available false → "Webhooks off: {reason}"; `per_target` and available → no line.
- Reused from `@/ds` / `@/components`: `Banner`, `InlineStatus`, `SegmentedControl`, `RadioCard`, `AppLink`, `KeyValue`, `SettingsSection`. No new shared component. No new route.

User flows:

1. **Same connection** (repository and board on one connection id): one Trigger mode row in the Board section, as today; its help says it covers both. One save registers for both paths; the first failing reason is shown.
2. **Different connections**: the Repository section gains its own Trigger mode row (plus Last event / Last checked for that side); the Board section keeps its own. Each row offers only its own connection's available modes. A Polling side shows "Check every" next to its own mode, and that interval saves only that side. Last event shows only for a Webhook side, last checked only for a Polling side.
3. **Webhook not offered on a side**: only when the connection can never get one: `ConnectionDto.webhook.available` false (or the `ProjectConnectionDto` side's `modes` lacks webhook), with reasons `secret_missing`, `key_not_deployment`, `deployment_not_ready`, or delivery `none`. The row shows "Polling" only (no Webhook option), a one-line reason and fix, the provider tip and the "Setup guide" link. A reconnect that clears a connection-wide skip brings Webhook back.
3a. **Section layout per side**: each section shows Connection, Status, the repository or board, then "Trigger mode" (Webhook | Polling), "Check every" (5 / 10 / 15 / 30 min) for a Polling side, the help line, and "Last event" (Webhook side, e.g. "comment, 2 min ago, accepted (webhook)", or "none yet") or "Last checked" (Polling side, e.g. "20s ago, no new comments (polling)").
4. **Saving Webhook on the Desk**: the row shows `InlineStatus` (StatusIcon starting) "Setting up the webhook…" and that side's controls are disabled until the answer. Success: Webhook saved, no toast, Last event row "none yet". Failure (400 with pointer `/triggerMode` or `/codeTriggerMode` and a reason code): the row goes back to the saved mode and shows, `role=alert`, "Could not set up the webhook: {reason}." plus the fix, tip and "Setup guide". Network / 5xx: existing "Something went wrong. Try again."
5. **Last failure on the Desk**: a side on Polling whose `registration.status` is failed or skipped shows a muted line "Last webhook setup failed: {reason}." plus the fix, tip and "Setup guide" under the row; Webhook stays offered, and picking it again retries.
6. **Change mode fails otherwise**: the saved mode shows again with the problem title under that side's row (existing latest-pick-wins behaviour, now per side).
7. **Saved Webhook with no working hook** (deploy re-check failed, or hook lost): warning Banner at the top of that side's section, above the connection rows, with "Switch to polling"; that side's "Last event" reads "none yet". Pressing it saves Polling for that side at once with the default interval, with no confirm; focus moves to that side's mode control. The runs-list banner and the Projects list show the same warning, linking to the tab. No extra retry action; the fix line says what to do.
8. **Checking after deploy or reconnect**: a Webhook side with `registration.status = pending` shows "Checking the webhook…" under the row and as its "Last event" value, and no warning; the project connection query refetches every 5 s only while any side is pending (commented override, frontend.md §3).
9. **Setup step 1**: same connection = one mode group below both pickers (today's place); different connections = a mode group at the end of each section (Repository, Board). A mode group shows as soon as the side has a working connection. Every side is preselected as Polling, even when Webhook is offered. The picked repository/board's `webhookReason` (from `RepoDto` / `BoardDto`) shows the last-failure line under that side's group, with Webhook still offered. Continue with Webhook shows pending (existing `saving`); a 400 for a side shows the same reason block under that side's mode group, every pick kept; the person can pick Polling and Continue.
10. **Setup step 1 after create** (display only; the Continue rule is unchanged, no new block): "Waiting for webhook ping" becomes "Waiting for the first comment". The side's registration result shows, so a failed hook differs from silence: registered / not_applicable → status "Waiting for the first comment" with "Webhook set up. Waiting for the first comment."; pending → "Waiting for the first comment" with "Checking the webhook…"; first comment arrived → "First comment received at {at}" with "The run starts now."; failed / skipped → the failure block (reason, fix, tip, "Setup guide") with Webhook still offered. "Webhook ping received at {at}" becomes "First comment received at {at}". In the aside, the generic local-cluster / relay banner (`pingHelpTitle/Body/CheckAgain/Tail`) is replaced by a "Setting up webhooks on {Provider}" banner holding the plugin's `webhookTip` and "Setup guide": one per Webhook-side provider, deduplicated, none when the plugin has no tip. The "Check again" link stays, as a refetch.
11. **App-level side (not applicable)**: the side offers Webhook with no hook registered; the row shows a muted "Delivered by the app; this {repository|board} needs no webhook of its own." under its mode, in either mode. Saving Webhook makes no provider call, so there is no "Setting up" state.
12. **Silent-webhook banner**: `webhookSilentBody` (`mocks/connection.ts`) and the `toConnectionWarning` body become "Comments posted since then have not started runs. {webhookTip} Or switch this {repository|board} to polling, which needs no public URL." (tip left out when null), naming the side's provider from the catalog; its title reads "No webhooks from {Provider} since {time}", and its actions stay "Switch to polling", "Check again" and "Connection details".
13. **Projects list**: the row status reads "{Side}: no webhook on {Provider}" (e.g. "Board: no webhook on Jira") with "Switch to polling" for an admin; a member sees the same status without the link.
14. **Lower roles**: member / viewer cannot open the tab (guard `agent:read`); a reader with `agent:read` but no `project:update` sees the mode as read-only text (e.g. "Polling · check every 10 min", "Webhook") with no Switch to polling button (the warning text stays). No disabled-but-clickable control.

Data on screen:

- Desk panel reads `ProjectDto.triggerMode` / `codeTriggerMode` (+ per-side interval) and `ProjectConnectionDto` (top level = board side, `.code` = code side, null for one connection), each with `mode`, `modes`, `registration`, last webhook event and polling. Project-scoped admins have no `connection:read`, so the Desk panel uses only project routes.
- Setup reads `ConnectionDto.webhook` and the per-path `RepoDto` / `BoardDto` `triggerModes` and `webhookReason`; tip and link from `ProviderDto.webhookTip` / `docsUrl`.
- Availability is part of data the screen already loads; no separate loading state.
- Write: `useSaveTrigger` sends the per-side body (shape from contracts), same mutation scope per project so picks on both sides serialise; on success set the project cache and invalidate the connection and projects list (existing). Not optimistic beyond "pick shows at once, revert on failure". Server 400 / 409 shown under that side's row from the problem title; the pointer maps to the side's field.
- Mappers in `features/projects/map.ts` and `features/setup/map.ts`, with unit tests.

Copy:

- Row term "Trigger mode" (both sides); aria-labels "Repository trigger mode" / "Board trigger mode".
- Same-connection help: "Covers the repository and the board. Webhook is near-instant. Polling works without a public URL; runs start up to one interval later."
- Mode help: "Webhook is near-instant. Polling works without a public URL; runs start up to one interval later. Only the chosen mode starts runs."
- Unavailable line: "Webhook is not available for this connection: {reason}." then the fix sentence.
- Reason and fix by `WebhookReason`:
  - `no_permission` → "the account cannot add webhooks to this {repository|board}." / "Reconnect with an account that can, or use Polling."
  - `key_not_deployment` → "the key is not this deployment's key." / "Reconnect with the deployment's key, or use Polling."
  - `secret_missing`, `deployment_not_ready` → "webhooks are not set up on this deployment." / "Ask your operator to set them up, or use Polling."
  - `reauth` → "the sign-in expired." / "Reconnect, then try again."
  - `not_found` → "{Provider} could not find this {repository|board}." / "Check it still exists and the account can see it, or use Polling."
  - `rate_limited` → "{Provider} is limiting requests." / "Try again in a few minutes, or use Polling."
  - `conflict`, `unavailable` → "{Provider} refused to add a webhook." / "Try again later, or use Polling."
- Setting up: "Setting up the webhook…". Setup failed: "Could not set up the webhook: {reason}.". Last failure: "Last webhook setup failed: {reason}.". Checking: "Checking the webhook…".
- Warning (saved Webhook, no hook): title "No webhook on {Provider}", body "Comments on this {repository|board} do not start runs. {Reason} {webhookTip}", action "Switch to polling".
- Setup group label: "How Agent Desk hears about new comments" (same) / "…on the repository" / "…on the board" (mixed). Help "Only the modes this connection can use are listed." replaces "Only the modes the board's tool offers are listed".
- Compact status for mixed: prefix the side when not ok, e.g. "Board: Polling failed: token revoked". The runs banner names the side's provider from the catalog (removes the hardcoded "GitHub", rule 3).
- SetupReady: "Repository trigger" / "Board trigger" rows when mixed; "Trigger" when same.
- Runbook link text "Setup guide", target `ProviderDto.docsUrl`, opens in a new tab with `rel="noopener noreferrer"`; hidden when null.
- Connections page: "Webhooks sent by the app"; "Webhooks off: {reason}".
- Setup after create: "Waiting for the first comment"; "Webhook set up. Waiting for the first comment."; "First comment received at {at}" / "The run starts now."; aside banner title "Setting up webhooks on {Provider}".
- Desk: "Checks only the sides on Polling." (under Check now); "Loading the repository connection" / "Loading the board connection"; "Could not load the connection. Try again."; Last event "none yet".
- SetupReady listening line: "Board: Webhook set up, no comment yet. Repository: last checked 20s ago (polling)." (per-side state); rows "Repository trigger {mode}, every {n} min" / "Board trigger {mode}".
- Projects list: "{Side}: no webhook on {Provider}".
- Runs banner title: "No webhooks from {Provider} since {time}".
- App-level row: "Delivered by the app; this {repository|board} needs no webhook of its own."
- Silent-webhook banner: "Comments posted since then have not started runs. {webhookTip} Or switch this {repository|board} to polling, which needs no public URL."
- Each plugin's `webhookTip` replaces every generic provider help line (the ping help body and the relay sentence of `webhookSilentBody`); `providerCopy` `webhookDescription` stays as the mode description only, and the reinstall hint stays. No cap tip.
- No copy names a repository/board cap.

Accessibility and layout: each SegmentedControl is named per side; the reason line and error are linked with `aria-describedby`; the warning Banner is `live="polite"`, the save error `role=alert`; status is never colour-only; focus stays on the control after save. KeyValue rows (termWidth 150) wrap reason / tip at narrow widths; the phone board stacks sections; only the tab body scrolls (PanelScroll). Setup per-side groups sit inside each section; aside width unchanged. Tokens only: warn Banner for the missing hook, `muted` help and last-failure lines, `faint` reason.

Stories:

- Components/TriggerModeSetting: Default, SettingUp, SetupFailed, Unavailable, LastFailure, Checking, AppLevel, ReadOnly, Error.
- Screens/desk: DeskAgentConnectionSame, DeskAgentConnectionMixed, DeskAgentConnectionSettingUp, DeskAgentConnectionWebhookFailed, DeskAgentConnectionLastFailure, DeskAgentConnectionWebhookUnavailable, DeskAgentConnectionWebhookMissing, DeskAgentConnectionChecking, DeskAgentConnectionAppLevel, DeskAgentConnectionReadOnly, DeskAgentConnectionSaveError, DeskAgentConnectionLoading, DeskAgentConnectionError.
- Screens/setup: Setup1MixedModes, Setup1SameConnectionModes, Setup1WebhookUnavailable, Setup1WebhookLastFailure, Setup1WebhookFailed, Setup1WebhookWaiting, Setup1WebhookChecking, Setup1WebhookFailedAfterCreate, Setup1WebhookReceived, SetupReadyMixed.
- Screens (compact status): ProjectsWebhookMissing, ProjectsMemberWebhookMissing, RunsProblemsWebhookSilent.
- Components/ConnectionRow: OrgConnectionsWebhook (the two connection-level states).
- Fixtures in `@/mocks` (`mocks/connection.ts`, `mocks/dto/projects.ts`, msw handlers / scenarios).

Prototype: approved by the human, with no changes asked. Boards:

- `design/prototype/project/DeskAgentConnectionSame.dc.html`
- `design/prototype/project/DeskAgentConnectionMixed.dc.html`
- `design/prototype/project/DeskAgentConnectionSettingUp.dc.html`
- `design/prototype/project/DeskAgentConnectionWebhookFailed.dc.html`
- `design/prototype/project/DeskAgentConnectionLastFailure.dc.html`
- `design/prototype/project/DeskAgentConnectionWebhookUnavailable.dc.html`
- `design/prototype/project/DeskAgentConnectionWebhookMissing.dc.html`
- `design/prototype/project/DeskAgentConnectionChecking.dc.html`
- `design/prototype/project/DeskAgentConnectionAppLevel.dc.html`
- `design/prototype/project/DeskAgentConnectionReadOnly.dc.html`
- `design/prototype/project/DeskAgentConnectionSaveError.dc.html`
- `design/prototype/project/DeskAgentConnectionLoading.dc.html`
- `design/prototype/project/DeskAgentConnectionError.dc.html`
- `design/prototype/project/Setup1MixedModes.dc.html`
- `design/prototype/project/Setup1SameConnectionModes.dc.html`
- `design/prototype/project/Setup1WebhookUnavailable.dc.html`
- `design/prototype/project/Setup1WebhookLastFailure.dc.html`
- `design/prototype/project/Setup1WebhookFailed.dc.html`
- `design/prototype/project/Setup1WebhookWaiting.dc.html`
- `design/prototype/project/Setup1WebhookChecking.dc.html`
- `design/prototype/project/Setup1WebhookFailedAfterCreate.dc.html`
- `design/prototype/project/Setup1WebhookReceived.dc.html`
- `design/prototype/project/SetupReadyMixed.dc.html`
- `design/prototype/project/ProjectsWebhookMissing.dc.html`
- `design/prototype/project/ProjectsMemberWebhookMissing.dc.html`
- `design/prototype/project/RunsProblemsWebhookSilent.dc.html`
- `design/prototype/project/OrgConnectionsWebhook.dc.html`

Interactive prototype: `design/prototype/interactive/index.html` (the Repository and board tab is live).

**Blocker: Storybook first.** Before any task that implements this UI in `apps/web/src/{app,features}` or wires it to data starts, the related Storybook stories are added or updated and reviewed: every changed or new `ds/`, `components/` and `screens/` piece has a story for each state above (default, loading, empty, error, and the others the spec names), fed from `@/mocks` fixtures, matching the approved prototype boards, with each new board registered in `canvas.json`, `screens/storyIds.ts` and `scripts/parity.mjs` together. No UI implementation work begins until that is done.

## Testing

Confirmed by the human at planning time.

Registration on save is synchronous, so save tests assert right after the response. The background `WebhookCheckWorkflow` serves reconnect and the deploy re-check. BR-6 tests follow the human's answer (Polling is always the default).

| Rule | Behaviour | Layer | Where the test lives | E2E env |
| ---- | --------- | ----- | -------------------- | ------- |
| BR-1 | Same connection: one Trigger mode row | unit, component, e2e | `features/projects/map.test.ts`; `features/desk/agent.tabs.route.test.tsx`; `e2e/local/trigger-mode.spec.ts` | local |
| BR-2 | Mixed: a row in Repository and in Board | unit, component, e2e | `features/projects/map.test.ts`; `agent.tabs.route.test.tsx` ("a mixed project shows a Trigger mode row in Repository and in Board"); `e2e/local/trigger-mode.spec.ts` | local |
| BR-3 | Setup: one group same, one per section mixed | unit, component, e2e | `features/setup/map.test.ts`; `features/setup/setup.route.test.tsx`; `e2e/local/trigger-mode.spec.ts`; `e2e/mock/setup-repo-board.spec.ts` | local, mock |
| BR-4 | Polling only with reason and fix when no hook possible | unit, integration, e2e | `packages/core/test/providers/trigger-modes.test.ts`; `apps/api/test/connections.int.test.ts` (per-path `triggerModes`, `webhookReason` through `expectContract`); `e2e/local/trigger-mode.spec.ts` (with BR-7); `e2e/mock/agent-tabs.spec.ts` | local, mock |
| BR-5 | Both modes offered; last failure reason shown, Webhook still offered | unit, integration, e2e | `trigger-modes.test.ts`; `connections.int.test.ts`; `e2e/local/trigger-mode.spec.ts` (with BR-27); `e2e/mock/agent-tabs.spec.ts` | local, mock |
| BR-6 | Polling preselected; API create without a mode saves Polling, no hook call | integration, unit, e2e | `apps/api/test/projects.int.test.ts` ("a create without a mode saves Polling on both sides and makes no hook call"); `features/setup/map.test.ts` ("setup preselects Polling even when Webhook is offered"); `e2e/local/trigger-mode.spec.ts`; `e2e/mock/setup-repo-board.spec.ts` | local, mock |
| BR-7 | 400 on Webhook where the connection cannot carry a hook | unit, integration, e2e | `projects.int.test.ts` (400 pointer `/triggerMode` or `/codeTriggerMode`, no provider call, nothing saved; after one save returns skipped `secret_missing` with connection scope, a Webhook save on any other path of that connection is 400 with no provider call and `/repos`/`/boards` offer Polling only); `connections.int.test.ts` ("a reconnect clears the connection-wide skip and Webhook is offered again"); `trigger-modes.test.ts` (`webhook_reason` set → Polling only with that reason; per-path failed row → Webhook still offered); `e2e/local/trigger-mode.spec.ts` (scripted connection-wide `secret_missing`: Webhook no longer offered on any board of that connection, with reason and fix; a direct PATCH answers 400 naming the side; reconnect with the marker cleared: Webhook offered again) | local |
| BR-8 | 400 on different modes/intervals for one connection | integration, contract | `projects.int.test.ts`; `packages/db/test/migrate.int.test.ts` (CHECK `projects_one_trigger_per_connection_check`); `packages/contracts/src/schemas/projects.test.ts` | — |
| BR-9 | Plugin tip and "Setup guide" link | contract, unit, component, e2e | contracts (absolute https `docsUrl`, tip bounded); `plugins/*/test/contract.test.ts`; web component test (visible link text, `rel="noopener noreferrer"`); `e2e/mock/agent-tabs.spec.ts` | mock |
| BR-10 | Warning with reason and Switch to polling; Projects list warning | component, unit, e2e | `TriggerModeSetting` component test; route test; Projects list mapper; `e2e/local/trigger-mode.spec.ts` (with BR-29) | local |
| BR-11 | Switch to polling saves only that side; reload keeps it | component, e2e | route test (only that side PATCHed); `e2e/local/trigger-mode.spec.ts` (with BR-29) | local |
| BR-12 | Member/viewer: 403, nothing registered; tab blocked; no Switch link | integration, e2e | `projects.int.test.ts` roles block (zero hook calls on 403); `e2e/local/rbac-project-admin-desk.spec.ts` | local |
| BR-13 | `agent:read` without `project:update`: read-only | component, e2e | web route test (read-only); `e2e/mock/desk-access.spec.ts` | mock |
| BR-14 | P1-only admin or other org: 404, no hook | integration, e2e | `projects.int.test.ts` (zero hook calls on 404); `e2e/local/rbac-project-admin-desk.spec.ts` | local |
| BR-15 | Polling side: run after its next poll | integration, e2e | `apps/worker/test/poll.int.test.ts` ("a mixed project with board Webhook and code Polling polls only the code side", injected Clock, 10% tolerance); schedule calls via FakeTemporalClient in `projects.int.test.ts`; `e2e/local/trigger-mode.spec.ts` | local |
| BR-16 | Webhook to a Polling side: no run, ignored "side uses polling" | integration, e2e | `packages/core/test/intake-side-polling.int.test.ts`; `apps/api/test/webhooks.int.test.ts` ("a delivery for a Polling side starts no run and is recorded ignored_side_polling"); `e2e/local/trigger-mode.spec.ts` | local |
| BR-17 | Webhook side: one run from the webhook; never polled | integration, e2e | `poll.int.test.ts`; `e2e/local/trigger-mode.spec.ts` | local |
| BR-18 | Webhook save: hook exists for that path, next comment starts a run | integration, e2e | `projects.int.test.ts` with the fake (create and PATCH with Webhook make one call for that path, store a registered row, save the mode; a webhook for that path starts a run); `e2e/local/trigger-mode.spec.ts` | local |
| BR-19 | Mixed health per side | integration, unit, e2e | `projects.int.test.ts` ("mixed project health reports each side": events by `inbound_events.side`, registration per side incl. pending); `features/projects/map.test.ts`; `features/runs/map.test.ts`; `e2e/local/trigger-mode.spec.ts` | local |
| BR-20 | Check now polls only Polling sides; 409 with none | integration, e2e | `projects.int.test.ts`; `poll.int.test.ts`; `e2e/local/trigger-mode.spec.ts` | local |
| BR-21 | Audit shows side, old and new value | integration, unit, e2e | `apps/api/test/audit-changes.int.test.ts`; `apps/api/src/audit/audit-changes.test.ts`; `features/audit/changeRows.test.ts`; `e2e/local/trigger-mode.spec.ts` | local |
| BR-22 | Upgrade copies mode and interval to both sides | integration | `migrate.int.test.ts` from `startPgAt('0059_poll_cursor_side')` | — |
| BR-23 | Upgrade: Webhook sides checking, then working or warned | integration | upgrade-style test (db at 0059 with Webhook, Polling and mixed projects in two orgs on fake connections; migrate; run `ensureWebhookChecks`; run the activities; hook calls only for Webhook sides' paths, rows in each project's own org; scripted failure shows the BR-10 warning via `projects.connection`; a second run adds no hook) in `apps/worker/test/webhook-check-upgrade.int.test.ts`; boot selection unit in `apps/worker/test/webhook-check-boot.test.ts`; api half (old modes on both sides, Webhook sides pending) in `apps/api/test/upgrade.int.test.ts`; reconcile in `apps/worker/test/reconcile.test.ts` / `reconcile.int.test.ts` | — |
| BR-24 | No cap on hooked repos/boards | unit, integration | `plugins/{github,gitlab,trello}/test/connect.test.ts` (one path, no listing or count check); `projects.int.test.ts` ("a connection with 20 hooked paths still gets a hook for a 21st on save", fake hook record seeded with 20) | — |
| BR-25 | Polling→Webhook final poll: one run | integration, e2e | `projects.int.test.ts` (starts `poll-final-{projectId}-{side}` after commit; a failed start still saves); `poll.int.test.ts` (`finalSides`, schedule never paused); `e2e/local/trigger-mode.spec.ts` | local |
| BR-26 | One hook per path; one run per comment | unit, integration, e2e | plugin units for github, gitlab, jira, trello, fake (existing hook for the URL: no POST, registered); `projects.int.test.ts` (two projects on one repo, and the same project saved twice: one hook; each save still calls the plugin to confirm); `e2e/local/trigger-mode.spec.ts` (with BR-31) | local |
| BR-27 | Provider refusal: reason shown, previous mode kept; create refused, picks kept | integration, unit, e2e | `projects.int.test.ts` per outcome (failed code, skipped `no_permission`, `rate_limited`, unreachable/timeout as the fake can script: 400 naming the side, previous mode kept, row recorded; on create no project row, cursor or schedule); core `packages/core/test/providers/webhook-registration.int.test.ts` (row per outcome; connection-wide skip writes `connections.webhook_reason`); `e2e/local/trigger-mode.spec.ts`; `e2e/mock/setup-repo-board.spec.ts` (setup create failure keeps every pick) | local, mock |
| BR-28 | Fix the cause and save again: hook added | integration, e2e | `projects.int.test.ts` ("after a failed Webhook save, Webhook is still offered with the last reason; a retry save calls the plugin again and, once the cause is fixed, saves Webhook"); `e2e/local/trigger-mode.spec.ts` | local |
| BR-29 | Reconnect re-checks Webhook sides | integration, e2e | `connections.int.test.ts` (reconnect deletes the connection's rows and `webhook_reason`, starts `webhook-check-{id}` terminating a running one on FakeTemporalClient, registers nothing inline); `apps/worker/test/webhook-check.activities.int.test.ts` (only Webhook-side paths re-registered); `e2e/local/trigger-mode.spec.ts` (checking, then warning; reconnect with success clears it) | local |
| BR-30 | Connect adds no hook | integration, e2e | `connections.int.test.ts` and `connections-token.int.test.ts` (fake hook record empty after connect, callback and token connect); `e2e/local/trigger-mode.spec.ts` | local |
| BR-31 | Hooks kept on switch to Polling | integration, e2e | `projects.int.test.ts` ("switching the last Webhook side of a path to Polling removes no hook and another project's hook on that path still delivers"); `e2e/local/trigger-mode.spec.ts` (P1 to Polling: hook stays, run in P2 only; P2 to Polling: still one hook) | local |
| — | `WebhookCheckWorkflow`: paths one at a time, `ACTIVITY_RETRY`, rate-limit sleep, idempotent, replay | unit (time-skipping), integration | `apps/worker/test/webhook-check.workflow.test.ts`; `webhook-check.replay.test.ts`; in-process case in `workflows-in-process.test.ts`; `webhook-check.activities.int.test.ts` (`listUncheckedWebhookPaths` bounded to Webhook-side paths with no row) | — |
| — | Plugin per-path registration branches; deprecated `registerWebhook` fallback as account scope | unit | plugin `connect.test.ts` with stubbed fetch (GitHub not admin, GitLab below Maintainer → skipped `no_permission`; Trello connection-scope skips; Jira account scope path `''`); SDK testkit checks in `packages/plugin-sdk/test/testkit.test.ts`; deprecated fallback in `packages/core/test/providers/webhook-registration.int.test.ts` (the host calls it) | — |
| — | Setup step after create: "Waiting for the first comment", registration result, plugin tip instead of relay help (display only) | unit, component, e2e | `features/setup/map.test.ts` (it.each over registered, failed with reason, connection-wide skip, not applicable, polling: label and tip per state; never the old ping or relay copy); `features/setup/setup.route.test.tsx` (waiting line, result and the provider's tip; no "webhook relay" text); `e2e/mock/setup-repo-board.spec.ts` (waiting line and tip for a registered side; failure reason for a failed side); setup stories (smoke + axe) | mock |
| — | Side states shown, hidden, failed, skipped and not applicable (app-level) | unit, integration, e2e | `trigger-modes.test.ts` rows (app-level with `deploymentReady` true → both modes, status not_applicable, no row needed; false → Polling only, `deployment_not_ready`); `projects.int.test.ts` ("saving Webhook on an app-level side makes no hook call and saves"; with the fake built with `deploymentReady` false in test config, "answers 400 deployment_not_ready"); `e2e/mock/trigger.spec.ts` / `agent-tabs.spec.ts` (app-level side offers Webhook with no hook, "not applicable" wording, no warning); `e2e/local/trigger-mode.spec.ts` (project on a fake `app` connection, app-level, `FAKE_WEBHOOK_SECRET` defaults to `dev` per `plugins/fake/src/config.ts:7`: saves Webhook, the fake hook record stays empty, a webhook comment starts one run) | mock, local |
| — | Per-provider tips | contract, integration, component, e2e | `plugins/{github,gitlab,jira,trello,fake}/test/contract.test.ts` (non-empty `webhookTip` within the length bound, absolute https `docsUrl`); `packages/contracts/src/schemas/providers.test.ts`; `apps/api/test/providers.int.test.ts` (`GET /api/providers` returns each plugin's tip and docsUrl); `TriggerModeSetting` component test and `features/setup/map.test.ts` (tip and Setup guide shown instead of the generic help; no provider name hardcoded in web code, tip text from the fixture); `e2e/mock/agent-tabs.spec.ts` and `setup-repo-board.spec.ts` (two providers show their own tips) | mock |
| — | RLS on `webhook_targets` | integration | `packages/db/test/rls.int.test.ts` (read and insert across orgs); forced-RLS check in `migrate.int.test.ts` | — |

Failing tests first (fail on main today, rule 9): `projects.int` "saving Webhook on a side registers a hook for that path and stores the result", "a create without a mode saves Polling and makes no hook call", "a failed Webhook save answers 400 naming the side and keeps the previous mode", "creating a mixed project checks the code side against the code connection", "mixed project health reports each side"; `connections.int` "connecting registers no hook"; `webhooks.int` "a delivery for a Polling side starts no run and is recorded ignored_side_polling"; `poll.int` "a mixed project with board Webhook and code Polling polls only the code side"; Trello unit "without the deployment secret returns skipped secret_missing"; `agent.tabs.route` "a mixed project shows a Trigger mode row in Repository and in Board".

### Not provable by e2e

- BR-8: the web never sends two modes or intervals for one connection (it shows one row), so no user flow reaches it; proved by the `projects.int` 400 tests, the db CHECK and the contracts schema.
- BR-22, BR-23: need a database from before the change; e2e stacks start on the new schema. Proved by `migrate.int` and the upgrade-style worker test `webhook-check-upgrade.int.test.ts` (with the api half in `upgrade.int.test.ts`); reconcile (daily timer) by the time-skipping reconcile test.
- BR-24: needs 20 or more already-hooked paths on one connection; there is no counter left to hit, and seeding 20 projects per e2e run is slow. Proved by plugin units and the `projects.int` test with a seeded fake hook record.
- `WebhookCheckWorkflow` rate-limit sleep and retries: timers; time-skipping workflow test.
- Real provider answers (Jira site hook with Basic or OAuth, GitHub App URL on QA, GitLab role limits): network; plugin units prove our branches; manual QA listed in the PR.
- App-level `deploymentReady` false: needs the stack restarted without the secret; proved by the core table and the `projects.int` test with test config.
- Runbook fixes: docs only.

### Fakes and fixtures

- Existing: FakeStore plugins, FakeTemporalClient (api), time-skipping env (worker), MemorySecretStore, MSW, stubbed fetch for real plugins.
- New in the fake plugin: `registerWebhookTarget` per path that records each hook (connection, path, url) in FakeStore and creates none when one exists for that url; `deploymentReady` from `FAKE_WEBHOOK_SECRET`.
- New dev routes: `POST /dev/fake/connections/:externalId/webhook-outcome` with `{path?, outcome: registered | failed:<code> | skipped:<reason>[:connection] | rate_limited:<seconds>}` (marker file, like revoke, `store.ts:225-242`, `dev.ts`; default registered), and `GET /dev/fake/hooks?externalId=` listing recorded hooks.
- Existing tests: no inline registration at connect any more; the default registered outcome keeps today's `triggerMode: 'webhook'` creates green (e2e `createProjectWith` `helpers.ts:1095-1120`, api `test/helpers/fixtures.ts:80`, `projects.int`). Any assertion of a hook at connect becomes "no hook".
- Web fixtures: `mocks/dto/projects.ts` per-side mode, interval, registration (status, reason) incl. pending; connection, repo/board (per-path `triggerModes`, `webhookReason`) and provider (`webhookTip`, absolute `docsUrl`) DTO fixtures; `mocks/msw/connections.ts` and `shellScenarios.ts` scenarios for side states, the failed-save problem (400 with side pointer) and retry success, warning after re-check, two projects on one repo, a read-only reader, and a pending side that flips on refetch; `mocks/connection.ts` copy per side; `mocks/msw/contract.test.ts` parses every new fixture; stories per the UI section incl. last-failure and checking (smoke + axe).
- Local e2e helpers: `createProjectWith` per side (mode optional, default Polling); `scriptWebhookOutcome`, `fakeHooks`, `waitForSideRegistration` (`expect.poll`).
- The 28 existing `deliver: 'webhook'` calls in `apps/web/e2e/local/*` and `scripts/e2e-local.ts` each target a side saved Webhook explicitly (BR-6 default is Polling; BR-16 gate).
- Determinism: save-time registration is synchronous, so tests assert right after the response; re-check (reconnect, boot) waits with `expect.poll` in e2e and runs activities directly or time-skipping in worker tests; fake markers and hook records are stack-wide, so specs use random external ids and counts filtered by connection; health ages come from the injected Clock / web `now`; triggered polls instead of waiting for intervals.

### Security tests

- Save per side: admin allowed; member 403 before lookup; P1-only admin 404 on P2; org B 404; a foreign code or board connection 404; every refusal makes no provider call and saves nothing.
- The registered path always comes from the project row or the validated create body's own connection lists under the session's org, never from another org's connection.
- Results stored and logged as enum codes; the credential and webhook secret never appear in rows, logs, workflow history or activity results (activities return codes and counts).
- `webhook_targets`: RLS leak test; writes only under `withOrg`; the boot step and reconcile iterate orgs and never write across.
- Tip and `docsUrl` only from the manifest; contracts refuse a non-https or relative `docsUrl`.
- Gate after signature: a bad signature to a Polling side is 401 and runs no query.
- Paths are parameterised in SQL (test with a path containing quotes); never put in shell or k8s specs.
- Lower-role e2e: `rbac-project-admin-desk.spec.ts` (member cannot change the mode; P1-only admin 404 on P2; no hook recorded).

### Coverage risks

- `plugins/*/src/connect.ts` (secrets-tokens group, 84/73): per-path register, existing-hook reuse, each skip reason.
- `apps/api/src/intake/**` (webhooks group, 90/75): gate branches.
- worker (68/58): in-process case for `WebhookCheckWorkflow`; boot step unit.
- core, plugin-sdk, plugin-fake (80/70): availability table, `registerWebhookPath`, deprecated fallback, fake markers and hook record.
- web (60), changed lines 80%: mappers and `TriggerModeSetting` states in unit / component tests.
- No threshold or baseline is lowered.

## Agent calls

- Agent call: "same connection" means the same connection id (business: no further reason given in the area file).
- Agent call: a webhook delivered to a Polling side is listed in ignored events with the reason "side uses polling", outcome `ignored_side_polling` (business: existing ignored-events pattern).
- Agent call: on create, when a picked Webhook fails to register, the whole create is refused (400 on that side's mode field, with the reason) and nothing is created; setup keeps all picks (business: matches the change path, and a project silently created on Polling would hide the failure).
- Agent call: app-level delivery needs no registration, so saving Webhook on it is immediate (business: nothing to register).
- Agent call: a same-connection project refuses different modes or intervals for its two sides with 400 (business: follows from one mode and one interval per connection; no further reason given).
- Agent call: a reconnect re-checks the hooks of the Webhook sides on that connection; connections with no Webhook side get no provider call (business: "Reconnect" is the fix the warning offers).
- Agent call: if the provider gives no answer in time, the save fails with reason "provider unavailable" and nothing changes (business: no further reason given in the area file).
- Agent call: hook registration results are not audited; the mode change that caused them is (business: they are system facts).
- Agent call: existing projects copy their single mode and interval to both sides (business: no further reason given in the area file).
- Agent call: for app-level delivery whose deployment is not ready, Webhook is hidden (architecture: there is no plugin call a retry could make; only the operator can fix it).
- Decided by the human, not an agent call: a connection-wide skip (`secret_missing`, `key_not_deployment` on a per-target connection) hides Webhook on that whole connection (Polling only, with reason and fix; `ConnectionDto.webhook.available = false`); a reconnect clears it. A per-path failure still keeps Webhook offered with the last reason.
- Agent call: unused hooks are not removed (architecture: a path can be shared by another project, switching back needs no new hook, a stray delivery is recorded as ignored, and removal needs a new plugin method that was not asked for). Confirmed by the human.
- Agent call: no new route (ui-ux: no further reason given in the area file).
- Agent call: "Switch to polling" saves at once with the default interval, no confirm (ui-ux: reversible setting, existing pattern).
- Agent call: a reader with `agent:read` but no `project:update` sees read-only text, not a disabled control (ui-ux: AGENTS.md "web hides, API decides").
- Agent call: one "Check now" at the bottom of the panel when any side polls (ui-ux: poll-now is project-level; two buttons that do the same thing confuse).
- Agent call: availability comes on DTOs the screen already loads, so there is no separate loading state (ui-ux: depends on architecture putting it on existing DTOs, which it does).
- Agent call: a side's controls are disabled while "Setting up the webhook…" is in flight (ui-ux: a second pick would race the provider call).
- Agent call: no extra retry action next to the missing-hook warning (ui-ux: the requirement names only Switch to polling; the fix line says what to do).
- Agent call: the Connections page `ConnectionRow` shows a Webhooks line only for connection-level facts (ui-ux: per-repo/board results live on each project side).
- Agent call: a saved Webhook side that is pending shows the checking line, not the no-hook warning (ui-ux: right after deploy every Webhook side is pending; a warning would be a false alarm).
- Agent call: the project connection query refetches every 5 s only while a side is pending (ui-ux: the deploy re-check is short; 5 s feels live and stops by itself).
- Agent call: `not_found` and `rate_limited` get their own reason lines (ui-ux: their fixes differ).
- Agent call: BR-6 tests follow the human's answer (Polling is always the default) (testing: the human's answer wins over older text).
- Agent call: `webhookTip` is plain text, at most 200 characters, no markup, enforced in the manifest schema (architecture: the web renders it as text).
- Agent call: no new API field for the setup step; `ProviderDto.webhookTip` / `docsUrl` and `ProjectConnectionDto.registration` carry what it needs (architecture: existing data is enough).
- Agent call: "Webhook ping received at {at}" becomes "First comment received at {at}" (ui-ux: it is the first real comment, not a ping).
- Agent call: no generic fallback text when a plugin has no tip; the aside banner is left out (ui-ux: the human asked for plugin tips instead of the generic help).
- Agent call: the "Check again" link stays, as a refetch (ui-ux: existing action, still useful).
- Agent call: the silent-webhook banner keeps its existing shape, with provider detail only from the plugin (ui-ux: smallest change that drops the relay text).
- Agent call: no local e2e for the setup step's display change (testing: it is display-only over data the local specs already prove through BR-18 and BR-27; mock is the lowest layer that shows it).
- Agent call: the fake plugins also declare a tip and docsUrl (testing: the local and mock flows then exercise the same path as real providers).
- Agent call: one fake `webhook-outcome` marker route plus one `hooks` list route (testing: existing marker pattern, no new dependency, covers every outcome and the hook count).

## Open questions

- None.

## E2E requirements

These rules are requirements. Each is what a user can see at the UI (Desk > Agent > Repository and board tab, setup step 1, the Projects list and the other compact status surfaces), through the API (validation and access: BR-7, BR-12, BR-14, BR-20) and through the webhook intake (BR-16); the feature is done when every case below passes as an e2e spec. Derived from this spec's business rules and its UI and Testing sections, not from the code.

### Rules

| Id    | Category            | Rule                                                                                                                                                                                              | Source                      |
| ----- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| BR-1  | conditional-display | When repository and board use the same connection, an admin opening Repository and board → sees one Trigger mode row and one interval covering both.                                              | spec § Business rules       |
| BR-2  | conditional-display | When they use different connections → a row and an interval in Repository and in Board.                                                                                                           | spec § Business rules       |
| BR-3  | conditional-display | In setup step 1 → one mode choice for the same connection; one per group when they differ.                                                                                                        | spec § Business rules       |
| BR-4  | conditional-display | When a side's connection cannot carry a hook (method without hooks, or deployment not set up) → that side offers only Polling, with a one-line reason and fix.                                    | spec § Business rules       |
| BR-5  | conditional-display | When a side's connection can carry a hook, or has app-level delivery configured → both modes are offered; if an earlier Webhook save failed for that repo or board, Webhook stays offered and its last failure reason shows under it. | spec § Business rules |
| BR-6  | default             | In setup → every side's mode is preselected as Polling, even when Webhook is offered; an API create without a mode saves Polling on every side.                                                  | spec § Business rules       |
| BR-7  | validation          | When a caller saves Webhook on a side whose connection cannot carry a hook → 400 naming that side's field and the reason; nothing changes.                                                        | spec § Business rules       |
| BR-8  | validation          | When a caller sends different modes or intervals for the two sides of a same-connection project → 400.                                                                                            | spec § Business rules       |
| BR-9  | conditional-display | Next to each side's options → the plugin's tip and a "Setup guide" link to its runbook URL.                                                                                                       | spec § Business rules       |
| BR-10 | state               | When a side is saved as Webhook but its hook was found failed (reconnect or deploy re-check) → that side shows a warning with the reason and "Switch to polling"; the Projects list shows the warning. | spec § Business rules |
| BR-11 | state               | When an admin presses Switch to polling → that side is Polling, the warning goes, and its last checked / next check show; a reload keeps it.                                                      | spec § Business rules       |
| BR-12 | permission          | When a member or viewer changes a mode via the API → 403, nothing saved, nothing registered; the tab is not reachable; on the Projects list they see the warning without the Switch link.         | spec § Business rules       |
| BR-13 | permission          | When a role with `agent:read` but no `project:update` opens the tab → read-only modes, no Switch.                                                                                                  | spec § Business rules       |
| BR-14 | tenancy             | When an admin of P1 only, or a user of another org, changes P2's mode → 404, and no hook is added.                                                                                                | spec § Business rules       |
| BR-15 | side-effect         | When a comment is posted on a Polling side → a run starts after that side's next poll.                                                                                                            | spec § Business rules       |
| BR-16 | side-effect         | When a webhook arrives for a Polling side → no run starts; the delivery is listed in ignored events with "side uses polling".                                                                     | spec § Business rules       |
| BR-17 | side-effect         | When a comment is posted on a Webhook side → one run starts from the webhook; that side is never polled.                                                                                          | spec § Business rules       |
| BR-18 | side-effect         | When an admin saves Webhook on a side (create or change) and the provider accepts → the hook exists on the provider for that repo or board, the mode shows Webhook, and the next comment starts a run within seconds. | spec § Business rules |
| BR-19 | health              | When a mixed project has one healthy and one failing side → the failing side's own section shows its problem; the other side does not hide it.                                                    | spec § Business rules       |
| BR-20 | side-effect         | When an admin presses Check now → only the polling sides are checked; with none, Check now is not offered (API 409).                                                                              | spec § Business rules       |
| BR-21 | audit               | When an admin changes a side's mode or interval → the audit log shows the side, the old value and the new value.                                                                                  | spec § Business rules       |
| BR-22 | compat              | After upgrade → each project shows its old mode and interval on both sides.                                                                                                                       | spec § Business rules       |
| BR-23 | compat              | After upgrade → each side already on Webhook shows "checking webhooks", then either works normally (hook found or added) or shows the BR-10 warning; Polling sides show nothing new.              | spec § Business rules       |
| BR-24 | limit               | When an admin saves Webhook on a repo or board of a connection that already has 20 or more hooked repos or boards → the hook is still added (no cap).                                             | spec § Business rules       |
| BR-25 | edge                | When a side switches from Polling to Webhook → a comment posted shortly before the switch still starts exactly one run.                                                                           | spec § Business rules       |
| BR-26 | edge                | When two saves (or two projects) need a hook on the same repo or board, or one already exists → only one hook exists, and one comment starts one run.                                             | spec § Business rules       |
| BR-27 | validation          | When an admin saves Webhook and the provider refuses or fails (missing role, rate limit, unreachable, timeout) → the save shows the reason under that side's mode, and the side keeps its previous mode; on create, the project is not created and every setup pick is kept. | spec § Business rules |
| BR-28 | state               | When an admin fixes the cause (for example, gets the role) and saves Webhook again → the hook is added and the mode is saved.                                                                     | spec § Business rules       |
| BR-29 | state               | When an admin reconnects a connection whose Webhook sides had lost their hooks → those sides are re-checked; the warning clears when the hook is back, or stays with the new reason.             | spec § Business rules       |
| BR-30 | conditional-display | When a connection is just connected → no hook is added on the provider until a project saves Webhook on one of its repos or boards.                                                               | spec § Business rules       |
| BR-31 | side-effect         | When a Webhook side switches to Polling or its project is deleted → the hook stays on the provider; comments on a Polling side still start runs only by polling (BR-15, BR-16).                  | spec § Business rules       |

### Test cases

Common setup for `local` cases: the local stack is up with the fake provider; an org owner/admin is signed in; "fake hooks" means the hooks the fake provider lists for a connection (dev route `GET /dev/fake/hooks`); a webhook outcome is scripted through `POST /dev/fake/connections/:externalId/webhook-outcome`. Each case uses random external ids and counts only its own connection's hooks.

#### BR-1: One Trigger mode row for a same-connection project

| Case   | Type       | Env   | Given                                                                                   | Steps                                                                                              | Expected                                                                                                                                                  |
| ------ | ---------- | ----- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-1.1 | positive   | local | A project whose repository and board use the same connection, saved as Polling every 10 min | 1. Open Desk > Agent > Repository and board                                                      | One "Trigger mode" row is shown, in the Board section; one "Check every" control; its help reads "Covers the repository and the board. Webhook is near-instant. Polling works without a public URL; runs start up to one interval later."; the Repository section has no Trigger mode row |
| TC-1.2 | negative   | local | Same project                                                                            | 1. Open Desk > Agent > Repository and board 2. Change "Check every" to 30 min                       | After a reload both sides run on 30 min (one interval covers both); no second interval control appears                                                    |

#### BR-2: A row per side for a mixed project

| Case   | Type     | Env   | Given                                                                                                        | Steps                                                         | Expected                                                                                                                                                                                  |
| ------ | -------- | ----- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-2.1 | positive | local | A project whose repository and board use different connections, both Polling                                 | 1. Open Desk > Agent > Repository and board                   | "Trigger mode" rows (aria-labels "Repository trigger mode" and "Board trigger mode") appear in the Repository section and in the Board section, each with its own "Check every"            |
| TC-2.2 | state    | local | Same mixed project                                                                                           | 1. Change the Repository side "Check every" to 30 min 2. Reload | The Repository side shows 30 min; the Board side keeps its earlier interval                                                                                                               |

#### BR-3: Setup step 1 mode groups

| Case   | Type     | Env   | Given                                                                                  | Steps                                                                                      | Expected                                                                                                                                                              |
| ------ | -------- | ----- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-3.1 | positive | mock  | Setup step 1 with one connection for repository and board                              | 1. Open setup step 1 2. Pick a repository and a board from that connection                  | One mode group labelled "How Agent Desk hears about new comments" sits below both pickers; no second group                                                          |
| TC-3.2 | positive | mock  | Setup step 1 with two different connections                                            | 1. Open setup step 1 2. Pick a repository from one connection and a board from the other    | A mode group at the end of the Repository section ("…on the repository") and one at the end of the Board section ("…on the board")                                   |
| TC-3.3 | positive | local | Two different connections on the local stack                                            | 1. Open setup step 1 2. Pick repository and board from different connections                | Two mode groups, one per section, each offering that connection's modes                                                                                              |
| TC-3.4 | negative | mock  | Setup step 1 with no connection yet for the board side                                  | 1. Open setup step 1                                                                         | The board side shows no mode group (a group shows only once the side has a working connection)                                                                       |

#### BR-4: Polling only when no hook is possible

| Case   | Type     | Env   | Given                                                                                                                                  | Steps                                                                                          | Expected                                                                                                                                                                                                                                 |
| ------ | -------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-4.1 | negative | local | A fake connection with a scripted connection-wide skip `secret_missing`                                                                | 1. Open setup step 1 2. Pick a board of that connection                                         | The side offers Polling only (no Webhook option); the line "Webhook is not available for this connection: webhooks are not set up on this deployment." with the fix "Ask your operator to set them up, or use Polling."                  |
| TC-4.2 | negative | mock  | A project side whose connection reports `key_not_deployment`                                                                           | 1. Open Desk > Agent > Repository and board                                                     | The side shows "Polling" as text with no Webhook option; "Webhook is not available for this connection: the key is not this deployment's key." and "Reconnect with the deployment's key, or use Polling."                                  |
| TC-4.3 | negative | mock  | A side on a deployment whose app-level delivery is not ready (`deployment_not_ready`)                                                  | 1. Open Desk > Agent > Repository and board                                                     | Polling only; the reason "webhooks are not set up on this deployment." with the fix to ask the operator                                                                                                                                 |
| TC-4.4 | positive | mock  | A side on a connection that can carry a hook                                                                                           | 1. Open Desk > Agent > Repository and board                                                     | Both "Webhook" and "Polling" are offered and no unavailable line is shown (the reason shows only where it applies)                                                                                                                      |

#### BR-5: Both modes offered; last failure shown

| Case   | Type     | Env   | Given                                                                                                                                      | Steps                                                                                                                        | Expected                                                                                                                                                                                     |
| ------ | -------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-5.1 | positive | local | A fake per-target connection, default outcome registered                                                                                   | 1. Open setup step 1 2. Pick a repository                                                                                    | The mode group offers Webhook and Polling                                                                                                                                                    |
| TC-5.2 | state    | local | A project on Polling; the fake scripted `skipped:no_permission` for its repository, and a Webhook save on it already failed                 | 1. Open Desk > Agent > Repository and board                                                                                  | Webhook is still offered; the muted line "Last webhook setup failed: the account cannot add webhooks to this repository." is shown with "Reconnect with an account that can, or use Polling." |
| TC-5.3 | positive | mock  | An app-level side (delivery by the app)                                                                                                    | 1. Open Desk > Agent > Repository and board                                                                                  | Both modes offered; the muted line "Delivered by the app; this repository needs no webhook of its own." shows, in either mode; no hook of its own is mentioned                               |
| TC-5.4 | state    | mock  | A side on Polling with a failed registration and reason `rate_limited`                                                                     | 1. Open Desk > Agent > Repository and board                                                                                  | Webhook offered; "Last webhook setup failed: {Provider} is limiting requests." with "Try again in a few minutes, or use Polling."                                                            |

#### BR-6: Polling is the default

| Case   | Type     | Env   | Given                                                                                  | Steps                                                                                                                                  | Expected                                                                                                                                             |
| ------ | -------- | ----- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-6.1 | positive | mock  | Setup step 1; the picked connection offers Webhook                                      | 1. Open setup step 1 2. Pick a repository and a board                                                                                   | Webhook is offered and Polling is the selected mode on every group                                                                                   |
| TC-6.2 | positive | local | The local stack                                                                         | 1. Send `POST /api/projects` with valid connections, repository and board and no `triggerMode` and no `codeTriggerMode` 2. Open the project's Desk > Agent tab | The response and the tab show Polling on both sides; the fake hooks list for the connection has no hook for the repository or the board              |
| TC-6.3 | positive | local | Setup step 1 on the local stack                                                         | 1. Pick a repository and a board 2. Press **Continue** without changing any mode                                                        | The project is created on Polling; no hook is added                                                                                                  |

#### BR-7: 400 when Webhook cannot be carried

| Case   | Type       | Env   | Given                                                                                                                           | Steps                                                                                                                                         | Expected                                                                                                                                                         |
| ------ | ---------- | ----- | ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-7.1 | negative   | local | A project on Polling; its connection has a connection-wide skip `secret_missing` scripted and recorded                           | 1. Send `PATCH /api/projects/:projectId` with `triggerMode: "webhook"` 2. Open Desk > Agent > Repository and board                              | The PATCH answers 400 with pointer `/triggerMode` and the reason `secret_missing`; the tab still shows Polling; the fake hooks list has no new hook              |
| TC-7.2 | negative   | local | A mixed project whose code connection has the skip                                                                              | 1. Send `PATCH` with `codeTriggerMode: "webhook"`                                                                                              | 400 with pointer `/codeTriggerMode` and the reason; the board side is unchanged                                                                                  |
| TC-7.3 | state      | local | The same connection after TC-7.1                                                                                                | 1. Open the board picker of any other board on that connection 2. Reconnect the connection after clearing the scripted marker 3. Open the picker again | Before the reconnect, Webhook is not offered on any board of that connection; after the reconnect, Webhook is offered again                                      |
| TC-7.4 | positive   | local | A connection that can carry hooks                                                                                               | 1. Send `PATCH` with `triggerMode: "webhook"`                                                                                                  | 200; Webhook saved (the contrast case: the 400 is only for connections that cannot carry a hook)                                                                 |

#### BR-8: Different modes for one connection

Not e2e: no user flow reaches it, since the web shows one row for a same-connection project; proved by `projects.int` 400 tests, the db CHECK `projects_one_trigger_per_connection_check` and the contracts schema (spec ## Testing).

#### BR-9: Plugin tip and Setup guide link

| Case   | Type     | Env  | Given                                                                                                     | Steps                                                               | Expected                                                                                                                                                                                  |
| ------ | -------- | ---- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-9.1 | positive | mock | A mixed project whose two sides use two different providers, each with a tip and a docs URL               | 1. Open Desk > Agent > Repository and board                         | Next to each side's options the side's own provider tip is shown (not a generic help line) and a "Setup guide" link that opens in a new tab with `rel="noopener noreferrer"`              |
| TC-9.2 | positive | mock | Setup step 1 with two providers                                                                            | 1. Open setup step 1 2. Pick a repository and a board               | Each side shows its provider's tip and "Setup guide" link                                                                                                                                 |
| TC-9.3 | negative | mock | A provider with no `docsUrl`                                                                               | 1. Open Desk > Agent > Repository and board                         | No "Setup guide" link is shown for that side                                                                                                                                              |

#### BR-10: Warning when a saved Webhook side has no hook

| Case    | Type  | Env   | Given                                                                                                                                       | Steps                                                                                                                                 | Expected                                                                                                                                                                                                                                  |
| ------- | ----- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-10.1 | state | local | A project with a board saved as Webhook; the fake then scripted `skipped:no_permission` and the connection was reconnected so the re-check failed | 1. Open Desk > Agent > Repository and board                                                                                            | A warning Banner at the top of the Board section: title "No webhook on {Provider}", body "Comments on this board do not start runs." plus the reason and fix, action "Switch to polling"; the mode still reads Webhook; "Last event" reads "none yet" |
| TC-10.2 | state | local | Same project                                                                                                                                | 1. Open the Projects list                                                                                                              | The project row shows "Board: no webhook on {Provider}" with a "Switch to polling" link                                                                                                                                                    |
| TC-10.3 | state | local | A mixed project: board Webhook with the warning, repository Polling                                                                         | 1. Open Desk > Agent > Repository and board                                                                                            | The warning shows only in the Board section; the Repository section has no warning                                                                                                                                                         |

#### BR-11: Switch to polling

| Case    | Type  | Env   | Given                                                                              | Steps                                                                                              | Expected                                                                                                                                                                                              |
| ------- | ----- | ----- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-11.1 | state | local | A mixed project with the Board side showing the warning, Repository side on Webhook (registered) | 1. Open Desk > Agent > Repository and board 2. Press **Switch to polling** in the Board section 3. Reload the page | The Board side is Polling with the default interval and no confirm; the warning is gone; "Last checked" and the next check show; focus is on the Board mode control; the Repository side is still Webhook; after the reload the same is shown |
| TC-11.2 | state | local | Same, opened from the Projects list                                                 | 1. Press **Switch to polling** in the project row                                                  | The project's side is Polling and the row no longer shows the warning                                                                                                                                 |

#### BR-12: Member and viewer cannot change a mode

| Case    | Type       | Env   | Given                                                                                           | Steps                                                                                          | Expected                                                                                                                            |
| ------- | ---------- | ----- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| TC-12.1 | permission | local | A project on Polling; a member is signed in                                                      | 1. Send `PATCH /api/projects/:projectId` with `triggerMode: "webhook"`                         | 403; the project is still Polling; the fake hooks list has no new hook                                                              |
| TC-12.2 | permission | local | A viewer is signed in                                                                            | 1. Send the same `PATCH`                                                                       | 403; nothing saved; no hook                                                                                                         |
| TC-12.3 | permission | local | A member is signed in                                                                            | 1. Open `/o/$org/p/$project/desk/agent`                                                         | The tab is not reachable (route guard `agent:read`)                                                                                  |
| TC-12.4 | permission | local | A project with a Webhook side showing the warning; a member is signed in                         | 1. Open the Projects list                                                                       | The row shows "Board: no webhook on {Provider}" and no "Switch to polling" link                                                       |

#### BR-13: Read-only for a reader without project:update

| Case    | Type       | Env  | Given                                                                                                | Steps                                                       | Expected                                                                                                                                                       |
| ------- | ---------- | ---- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-13.1 | permission | mock | A custom role with `agent:read` and without `project:update`; a project with Polling every 10 min    | 1. Open Desk > Agent > Repository and board                 | The mode shows as text ("Polling · check every 10 min"); no mode control and no disabled-but-clickable control                                                  |
| TC-13.2 | permission | mock | Same role; a side saved as Webhook with the warning                                                  | 1. Open Desk > Agent > Repository and board                 | The mode reads "Webhook"; the warning text is shown; there is no "Switch to polling" button                                                                    |
| TC-13.3 | permission | mock | A role with `project:update`                                                                         | 1. Open Desk > Agent > Repository and board                 | The mode controls and "Switch to polling" are available (contrast)                                                                                              |

#### BR-14: Other project or other org gives 404

| Case    | Type       | Env   | Given                                                                                       | Steps                                                                                     | Expected                                                                              |
| ------- | ---------- | ----- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| TC-14.1 | permission | local | An admin of P1 only; P2 on Polling in the same org                                           | 1. Send `PATCH /api/projects/{P2}` with `triggerMode: "webhook"`                           | 404; P2 is still Polling; no hook for P2's repository or board in the fake hooks list |
| TC-14.2 | permission | local | A user signed in to org B; P2 in org A                                                       | 1. Send the same `PATCH` with P2's id                                                      | 404 (not 403); P2 unchanged; no hook added                                            |
| TC-14.3 | permission | local | The same admin of P1 only                                                                    | 1. Send `PATCH /api/projects/{P1}` with `triggerMode: "webhook"`                           | 200; the hook is added for P1's path only (contrast, scope is the project)            |

#### BR-15: Run after the next poll on a Polling side

| Case    | Type        | Env   | Given                                                                              | Steps                                                                                                           | Expected                                                                                                            |
| ------- | ----------- | ----- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| TC-15.1 | side-effect | local | A project with the board side on Polling                                            | 1. Post a command comment on a board ticket through the fake provider 2. Press **Check now** (triggered poll)    | A run starts for that comment after the poll, and is listed in the runs list                                         |
| TC-15.2 | side-effect | local | The same project                                                                    | 1. Post a comment on the fake provider 2. Look at the runs list before any poll                                  | No run exists yet (runs start only after the side's next poll)                                                       |

#### BR-16: Webhook to a Polling side is ignored

| Case    | Type        | Env   | Given                                                                     | Steps                                                                                                                       | Expected                                                                                                                       |
| ------- | ----------- | ----- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| TC-16.1 | side-effect | local | A project with the board side on Polling                                   | 1. Deliver a signed comment webhook for the board through the fake provider 2. Open the project's ignored events list          | No run starts; the delivery is listed in ignored events with "side uses polling"                                                |
| TC-16.2 | negative    | local | The same project                                                           | 1. Deliver a webhook with a bad signature                                                                                    | 401; nothing is listed in ignored events                                                                                       |

#### BR-17: Webhook side runs from the webhook and is never polled

| Case    | Type        | Env   | Given                                                                             | Steps                                                                                        | Expected                                                                                                                                         |
| ------- | ----------- | ----- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| TC-17.1 | side-effect | local | A project with the board side saved as Webhook (registered)                        | 1. Deliver a signed comment webhook for the board                                            | Exactly one run starts for that comment                                                                                                          |
| TC-17.2 | negative    | local | A mixed project: board Webhook, repository Polling                                 | 1. Post a comment on the board ticket without a webhook 2. Press **Check now**               | No run starts from the poll; "Last checked" shows only for the Repository side                                                                    |

#### BR-18: Webhook save adds the hook

| Case    | Type        | Env   | Given                                                                                  | Steps                                                                                                                                    | Expected                                                                                                                                                                           |
| ------- | ----------- | ----- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-18.1 | side-effect | local | A project on Polling; the fake's default outcome is registered                         | 1. Open Desk > Agent > Repository and board 2. Pick Webhook on the Board side                                                            | The row shows "Setting up the webhook…" with that side's controls disabled, then Webhook saved with no toast and "Last event" "none yet"; the fake hooks list has one hook for that board |
| TC-18.2 | side-effect | local | Same project, now on Webhook                                                           | 1. Deliver a signed comment webhook for that board                                                                                       | A run starts within seconds                                                                                                                                                         |
| TC-18.3 | side-effect | local | Setup step 1                                                                           | 1. Pick a repository and a board 2. Pick Webhook on the Board group 3. Press **Continue**                                               | The project is created on Webhook for that side; the fake hooks list has one hook for that board; setup shows "Waiting for the first comment" and "Webhook set up. Waiting for the first comment." |
| TC-18.4 | side-effect | local | An app-level side (fake connection `app`, `FAKE_WEBHOOK_SECRET` default `dev`)         | 1. Pick Webhook on that side and save 2. Deliver a signed comment webhook                                                                | Saved at once with no "Setting up" state; the fake hooks list stays empty; one run starts                                                                                           |

#### BR-19: Mixed project health per side

| Case    | Type   | Env   | Given                                                                                                                                         | Steps                                                                                   | Expected                                                                                                                                         |
| ------- | ------ | ----- | --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| TC-19.1 | state  | local | A mixed project: repository Polling and healthy, board on Webhook with a failed hook                                                           | 1. Open Desk > Agent > Repository and board                                             | The Board section shows its own problem (the warning); the Repository section shows its healthy state ("Last checked" with no new comments); neither hides the other |
| TC-19.2 | state  | local | A mixed project: repository Polling with the connection revoked, board healthy on Webhook                                                      | 1. Open Desk > Agent > Repository and board                                             | The Repository section shows its problem; the Board section shows "Last event" and no problem                                                    |
| TC-19.3 | state  | local | Same as TC-19.1                                                                                                                                | 1. Open the Projects list                                                                | The row shows the failing side prefixed, e.g. "Board: no webhook on {Provider}"                                                                  |

#### BR-20: Check now polls only Polling sides

| Case    | Type        | Env   | Given                                                                 | Steps                                                                                                      | Expected                                                                                                                                  |
| ------- | ----------- | ----- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| TC-20.1 | side-effect | local | A mixed project: board Webhook, repository Polling                     | 1. Open Desk > Agent > Repository and board 2. Press **Check now**                                         | One **Check now** is offered with the caption "Checks only the sides on Polling."; only the Repository side's "Last checked" updates     |
| TC-20.2 | negative    | local | A project with both sides on Webhook                                   | 1. Open Desk > Agent > Repository and board 2. Send `POST /api/projects/:projectId/connection/poll`        | Check now is not offered on the tab; the API answers 409                                                                                  |

#### BR-21: Audit log shows side, old and new value

| Case    | Type  | Env   | Given                                                                  | Steps                                                                                                                | Expected                                                                                                                                   |
| ------- | ----- | ----- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| TC-21.1 | state | local | A mixed project: repository Polling every 10 min                        | 1. Change the Repository interval to 30 min 2. Open the audit log                                                     | An entry shows the repository side's interval with old value 10 min and new value 30 min, and no entry for the board side                 |
| TC-21.2 | state | local | A mixed project: board Polling                                          | 1. Save Webhook on the Board side (provider accepts) 2. Open the audit log                                           | An entry shows the board side's mode changed from Polling to Webhook; no entry records the hook result                                    |
| TC-21.3 | state | local | A project whose Webhook save is refused by the provider                 | 1. Try to save Webhook 2. Open the audit log                                                                          | No entry for the refused change                                                                                                            |

#### BR-22: Upgrade copies mode and interval

Not e2e: e2e stacks start on the new schema; proved by `migrate.int` from `0059_poll_cursor_side` (spec ## Testing).

#### BR-23: Upgrade re-check

Not e2e: needs a database from before the change; proved by the upgrade-style worker test `webhook-check-upgrade.int.test.ts`, `upgrade.int.test.ts` and the reconcile tests (spec ## Testing).

#### BR-24: No cap on hooks

Not e2e: needs 20 or more already-hooked paths on one connection and seeding them per run is slow; proved by plugin units and the `projects.int` test with a seeded fake hook record (spec ## Testing).

#### BR-25: Comment just before the switch

| Case    | Type | Env   | Given                                                                                       | Steps                                                                                                                    | Expected                                                                          |
| ------- | ---- | ----- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| TC-25.1 | edge | local | A project with the board on Polling, no poll since the comment                               | 1. Post a command comment on a board ticket 2. Save Webhook on the Board side (provider accepts)                         | Exactly one run exists for that comment, and it appears without a further poll    |
| TC-25.2 | edge | local | Same project after TC-25.1                                                                   | 1. Press **Check now** if offered, or wait for the next poll window 2. Open the runs list                                 | Still exactly one run for that comment                                            |

#### BR-26: One hook per path, one run per comment

| Case    | Type | Env   | Given                                                                           | Steps                                                                                                               | Expected                                                                                          |
| ------- | ---- | ----- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| TC-26.1 | edge | local | Two projects P1 and P2 on the same board of one connection, both Polling         | 1. Save Webhook on P1 2. Save Webhook on P2                                                                          | Both saves succeed; the fake hooks list has one hook for that board                                |
| TC-26.2 | edge | local | Same two projects on Webhook                                                    | 1. Deliver one signed comment webhook for that board                                                                 | One run starts in each project (one per project); no project gets two runs                         |
| TC-26.3 | edge | local | A project already saved as Webhook                                              | 1. Save Webhook again (re-pick Polling then Webhook)                                                                  | The fake hooks list still has one hook for that path; one comment starts one run                   |
| TC-26.4 | edge | local | A hook already exists at the fake provider for our address, from before         | 1. Save Webhook on that path                                                                                         | The save succeeds; the fake hooks list still has one hook for it                                   |

#### BR-27: Provider refusal keeps the previous mode

| Case    | Type     | Env   | Given                                                                                       | Steps                                                                                                               | Expected                                                                                                                                                                                                                 |
| ------- | -------- | ----- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| TC-27.1 | negative | local | A project on Polling; the fake scripted `skipped:no_permission` for its board              | 1. Pick Webhook on the Board side                                                                                    | A `role=alert` under the Board row reads "Could not set up the webhook: the account cannot add webhooks to this board." with "Reconnect with an account that can, or use Polling."; the row returns to Polling; the fake hooks list has no hook |
| TC-27.2 | negative | local | Same project; the fake scripted `rate_limited:60`                                            | 1. Pick Webhook                                                                                                      | "Could not set up the webhook: {Provider} is limiting requests." with "Try again in a few minutes, or use Polling."; mode stays Polling                                                                                  |
| TC-27.3 | negative | local | Same project; the fake scripted `failed:unavailable`                                         | 1. Pick Webhook                                                                                                      | "Could not set up the webhook: {Provider} refused to add a webhook." with "Try again later, or use Polling."; mode stays Polling                                                                                         |
| TC-27.4 | negative | local | A project on Webhook; the fake scripted `failed:unavailable` for its path                    | 1. Pick Polling, then pick Webhook again                                                                             | The save is refused with the reason; the side keeps its previous mode (Polling)                                                                                                                                          |
| TC-27.5 | negative | local | Setup step 1; the fake scripted a refusal for the picked board                               | 1. Pick a repository and the board 2. Pick Webhook on the Board group 3. Press **Continue**                          | No project is created (it is absent from the Projects list); the reason block shows under the Board mode group; the picked repository, board and every mode pick are kept                                                 |
| TC-27.6 | state    | local | Same setup after TC-27.5                                                                     | 1. Pick Polling on the Board group 2. Press **Continue**                                                             | The project is created on Polling                                                                                                                                                                                        |
| TC-27.7 | negative | mock  | Setup step 1 where the create answers 400 for the board mode field with a reason            | 1. Pick a repository and a board 2. Pick Webhook 3. Press **Continue**                                              | The reason block (reason, fix, tip, "Setup guide") shows under the Board mode group; no navigation; every pick is kept                                                                                                   |
| TC-27.8 | negative | mock  | Network / 5xx on the save                                                                    | 1. Pick Webhook on a Desk side                                                                                       | "Something went wrong. Try again." shows and the saved mode shows again                                                                                                                                                 |

#### BR-28: Fix the cause and save again

| Case    | Type  | Env   | Given                                                                                          | Steps                                                                                                                                       | Expected                                                                                                                                                      |
| ------- | ----- | ----- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-28.1 | state | local | A project on Polling after a refused Webhook save (`skipped:no_permission`)                    | 1. Script the fake outcome back to registered 2. Pick Webhook on the Board side again                                                        | The save succeeds; the mode shows Webhook; the fake hooks list has one hook for that board; the "Last webhook setup failed" line is gone                     |
| TC-28.2 | state | local | Same project before the fix                                                                     | 1. Pick Webhook again without fixing the cause                                                                                               | The refusal shows again and the mode stays Polling (a retry calls the provider again)                                                                         |

#### BR-29: Reconnect re-checks Webhook sides

| Case    | Type  | Env   | Given                                                                                                                | Steps                                                                                                                | Expected                                                                                                                                                            |
| ------- | ----- | ----- | -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-29.1 | state | local | A project with the board on Webhook; the fake scripted `skipped:no_permission` for it                                  | 1. Reconnect the connection 2. Open Desk > Agent > Repository and board straight away 3. Wait for the check to finish | While checking, the Board side shows "Checking the webhook…" and no warning; then the warning "No webhook on {Provider}" with the new reason and "Switch to polling" |
| TC-29.2 | state | local | Same project with the warning                                                                                           | 1. Script the fake outcome to registered 2. Reconnect the connection 3. Wait for the check                            | The warning clears; the Board side shows Webhook with "Last event" "none yet"; the fake hooks list has one hook for it                                              |
| TC-29.3 | state | local | A mixed project on one connection: one side Webhook, the other Polling                                                  | 1. Reconnect that connection                                                                                          | Only the Webhook side shows "Checking the webhook…"; the Polling side shows nothing new                                                                             |

#### BR-30: Connect adds no hook

| Case    | Type         | Env   | Given                                     | Steps                                                                                       | Expected                                                                                                                         |
| ------- | ------------ | ----- | ----------------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| TC-30.1 | side-effect  | local | A new fake connection with repos and boards | 1. Connect the fake provider 2. List the fake hooks for that connection                       | The hooks list is empty                                                                                                          |
| TC-30.2 | side-effect  | local | The same connection                        | 1. Create a project on Polling with a repository and a board 2. List the fake hooks            | Still empty                                                                                                                      |
| TC-30.3 | side-effect  | local | The same connection                        | 1. Save Webhook on one board                                                                 | The fake hooks list has exactly one hook, for that board                                                                         |

#### BR-31: Hooks kept on switch to Polling or delete

| Case    | Type        | Env   | Given                                                                                    | Steps                                                                                                                                  | Expected                                                                                                                                                                  |
| ------- | ----------- | ----- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-31.1 | side-effect | local | P1 and P2 both on Webhook for the same board                                              | 1. Switch P1's board side to Polling 2. List the fake hooks 3. Deliver a signed comment webhook for the board                           | The hook is still listed (one); a run starts in P2 only; P1's delivery is listed in ignored events with "side uses polling"                                              |
| TC-31.2 | side-effect | local | Same, after TC-31.1                                                                       | 1. Switch P2's board side to Polling 2. List the fake hooks                                                                              | Still one hook for the board                                                                                                                                              |
| TC-31.3 | side-effect | local | A project on Webhook                                                                      | 1. Delete the project 2. List the fake hooks 3. Deliver a signed comment webhook for its board                                           | The hook is still listed; the delivery starts no run (unmatched delivery)                                                                                                 |
| TC-31.4 | side-effect | local | A project on Polling after being on Webhook                                               | 1. Post a comment on the board ticket 2. Press **Check now**                                                                              | A run starts only from the poll                                                                                                                                           |

### Open questions

- Q1 (BR-21, TC-21.1): the spec does not give the audit log's row labels for the per-side fields (`codeTriggerMode`, `codePollIntervalSeconds`). Until answered, the case asserts that the entry names the side, the old value and the new value, without fixed text.
- Q2 (BR-19, TC-19.2): the wording of a revoked or failing connection problem per side is only "existing `SideStatus`" in the spec. Until answered, the case asserts that the failing side's own section shows a problem and the other side does not.
- Q3 (BR-3, TC-3.4): the spec says a mode group "shows as soon as the side has a working connection" but gives no wording for the side without a connection. Until answered, the case asserts only that no mode group is shown.
- Q4 (BR-27, TC-27.3): the spec gives no way to script an "unreachable" or "timeout" outcome other than the marker `failed:<code>`; the case uses `failed:unavailable`, whose display line is "{Provider} refused to add a webhook." Until answered, timeout ("provider unavailable") is not separately covered.
- Q5 (BR-26, TC-26.2): the spec says "one comment starts one run" for one project; for two projects on one board it is not stated whether each project gets one run. Until answered, the case asserts no project gets two runs.
- Q6 (BR-20, TC-20.2): the spec does not state the exact text shown when Check now is not offered. Until answered, the case asserts the control is absent.
