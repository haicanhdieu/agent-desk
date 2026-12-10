<!-- dev-plan: kind=spec id=project-scoped-github-app rev=3 hash=03d37bdb00c6 source=issue#458 -->
# Project-scoped GitHub App and project-owned connections design

Status: draft. Sensitive paths: run Job/runner (token mint for the run comes from the project's own connection), webhooks (per-connection secret, global GitHub route loses its secret, re-registration), secrets/tokens (App private key, pending-setup Secret, Secret copies), auth (connection permission levels, install callback re-check), RLS/withOrg and migrations (0065, 0066, 0067, bootstrap copy step).
Source: issue #458

## Summary

GitHub App identity and credentials come from shared deployment config, so every project connects through the same App and no project can bring its own. The wider problem is that connections are managed by the org admin, while each project (team) owns its repository and its git setup. After this change each project owns its connections. A new project-level **Connections** page (the org Connections page moved to the project) is where a project admin connects plugins, including GitHub through the project's own GitHub App (App ID, slug, .pem key, then install through the project's slug). All of that project's GitHub calls use that App; there is no platform App and no fallback. The **Repository and board** page then has two sections: Repository (pick a connected plugin of repository type, then a repository) and Board (pick a connected plugin of board type, then a board). Members and viewers cannot see either page.

## Business rules

Confirmed by the human at planning time.

### Goal

Each project owns its connections to code hosts and boards. A project admin connects, reconnects and disconnects plugins on the project's Connections page, then sets the repository and the board on the project's Repository and board page, each by picking a connected plugin of that type and then a repository or board from it. For GitHub, the admin connects through the project's own GitHub App, and every GitHub call for that project (runner git, polling, webhooks, comments, repository and board lists) uses that App. The repository and the board are independent (repository only, board only, both or neither; different plugins, or one connection for both). Agent Desk itself runs no GitHub identity; it only provides runners.

### Actors

| Actor | May do |
| ----- | ------ |
| Project admin or owner (of that project) | Connect, reconnect and disconnect plugins on the project's Connections page; set, change and clear the repository and the board on Repository and board; manage provider-user mappings; connect the project's GitHub App. Their own project only. |
| Org admin or owner | The same on every project of the org, through the org-wide grant; has no separate Connections page. |
| Project member, viewer | Cannot open Connections or Repository and board (no menu entry, no-access page, 403 on their API calls), as today for Repository and board. They keep the project, run and status information they see today elsewhere, without links into the two pages. |
| Admin of another project or another org | Nothing: 404. |
| Worker and runner | Use the project's connection credential to mint tokens, poll and comment. |
| GitHub (outside party) | Answers are untrusted data. |

### Rules

Surface: UI (the project's Connections page and Repository and board page; the project admin does everything there, and they are the outermost surface the change reaches. The retired org routes and the access rules are also asserted at the API).

The repository and the board are independent: repository only, board only, both or neither. They may use different plugins (for example a GitHub repository and a Jira board), and one connection may serve both. Runs need a repository; ticket intake needs a board. In rules kept from earlier rounds, "side" reads as a section of the Repository and board page, and "remove a side" is the Clear action of BR-48.

| Id | Category | Rule |
| -- | -------- | ---- |
| BR-1 | happy-path | When a project admin on the project's Connections page picks GitHub, chooses "GitHub App", enters App ID, slug and picks a .pem key file, then presses "Continue to {provider}", they go to that App's install page on GitHub. |
| BR-2 | validation | When the admin presses "Continue to {provider}" with a missing field, a non-numeric App ID, or a file that is not a PEM key, they see a field error on that step and nothing is saved. There is no separate Save step; the entered values are kept only until the install returns. |
| BR-3 | happy-path | When the admin finishes the install on GitHub, they return to the project's Connections page and see a new GitHub connection, working, with the account name, App ID and slug, and the key shown only as "set". If they leave GitHub without installing, no connection appears. |
| BR-4 | happy-path | When a project has a working repo side and a mapped user with run:create comments a command on a ticket of its working board side, or on a pull request of its repo, a run starts and git and gh in the runner pod use a token from the repo side's connection. |
| BR-5 | permission | When two projects have different Apps or connections, each project's runs, polling, comments and webhooks use only its own, never the other's. |
| BR-6 | state-transition | The Repository section and the Board section each show their own state: no connected plugin of that type, not set, working, needs reconnect, or hook not working. No repository set: no run starts. No board set: no ticket intake. A section not set does no polling, has no hook and records nothing. |
| BR-7 | state-transition | When the admin reconnects a GitHub App connection on the Connections page with a new key or App ID and finishes the install, the connection shows the new App ID and slug. Tokens minted from then on use the new App; a run already in its pod keeps its token until its next refresh (BR-27). |
| BR-8 | state-transition | When the admin presses Disconnect on a connection on the Connections page, a confirm names the section(s) it serves; on confirm, with no run in progress (BR-20), the connection leaves the page and those sections become not set; a section using another connection is untouched. Run history and ticket links stay. The page says "Agent Desk cannot remove old webhooks at the provider. Delete the old webhook in the provider's settings." and a late delivery is refused (BR-33). |
| BR-9 | edge | When the saved key does not match the App, or the installation is not of that App, the connection shows "needs reconnect" on its side or sides and a run start fails with a plain reason that never contains the key. |
| BR-10 | edge | When a stopped run is resumed after the project's repo changed or was disconnected, resume is refused with a plain reason ("this run's repository is no longer the project's") and nothing starts. A stopped run on the unchanged repo resumes as before. |
| BR-11 | security | When any credential is saved or read, no screen, API response, run output, event, log or audit entry contains the secret. The audit shows who changed it and when, without values. |
| BR-12 | compatibility | When a deployment no longer provides a GitHub App, a project connected through the old platform App shows "needs reconnect" on its sides and starts no runs until its admin connects its own App. A run already in its pod keeps its token until it expires. Pasted-token connections keep working. |
| BR-13 | security | When an install return is for a project the user cannot administer, it is refused and no connection is created. |
| BR-14 | permission | When a webhook arrives for a project's connection, it is verified with that connection's secret, and an event with a bad signature does nothing. |
| BR-15 | compatibility | When a project's connection is a provider with no App setup, its tab shows no App section and it behaves as before. |
| BR-16 | happy-path | When a project admin connects a plugin on the project's Connections page (form or redirect, as today), the connection shows there as working with its account name, and on no other project's page. |
| BR-17 | validation | When a project admin opens the plugin picker in the Repository section, only this project's connections whose plugin has the repository type are offered; in the Board section only those with the board type. A plugin with both types (for example GitHub) is offered in both. |
| BR-18 | happy-path | When a project admin switches the board to another board or connection and the project has no blocking run, the board side shows the new board. Polling and webhooks follow it, and earlier runs keep their ticket links. |
| BR-19 | happy-path | When a project admin switches the repo and the project has no blocking run, the repo side shows the new repo, and later runs use it. |
| BR-20 | state-transition | When a project admin tries to switch the repo or the board, remove a side, or disconnect, while the project has a run waiting to start, starting, running, idle or paused, it is refused (409) with "n runs are still in progress. Wait for them to finish or stop them, then try again." and a "View runs in progress" link, and nothing changes. A stopped or finished run does not block. Connecting a side that has nothing yet is never blocked. |
| BR-21 | state-transition | When a project admin disconnects a connection, it clears only the side or sides that connection serves (BR-8); it is not refused for being in use. The project then keeps working on the remaining side as BR-42 and BR-43 say. |
| BR-22 | conditional-display | When an admin creates a project in the wizard, the project is created with no repository and no board and opens on Repository and board, where the sections say "Connect a repository plugin first." and "Connect a board plugin first.", each with "Open Connections". |
| BR-23 | conditional-display | When an org admin opens org settings, there is no Connections entry, and the old Connections address is not found. |
| BR-24 | permission | When an org owner or admin opens any project's Repository and board tab, they can connect, disconnect and switch there. |
| BR-25 | compatibility | When the release is applied, every project that used a connection still has its repo and board linked, with its own copy of that connection, its secrets and its provider-user mappings. The old shared connection no longer exists anywhere, and no project sees or edits another project's copy. |
| BR-26 | happy-path | When a project admin manages provider-user mappings, they open them from the connection on the project's Connections page, and a mapping applies to that connection only. |
| BR-27 | edge | When a run's token refresh fails because the repo connection needs reconnect, the run keeps running and its page shows "Git access needs reconnecting" with who can fix it. After the admin reconnects, the next refresh restores git with no restart. If the token expires first, git and gh in the pod fail until then. |
| BR-28 | edge | When a run is in its pod and the admin replaces the key or App, the run is not restarted. Its next refresh uses the new App, and a failure there follows BR-27. |
| BR-29 | permission | When a user attaches a terminal to a run during or after a connection change, attach is checked as before. The pod, its token and the session are not cut. git and gh work until the token expires. |
| BR-30 | state-transition | When a side's connection needs reconnect, that side's polling pauses with the reason and Check now on it is refused. After reconnect, polling resumes on the next cycle and the warning clears. The other side is unaffected. |
| BR-31 | state-transition | When a project is switched to a new board, tickets seen on the old board start no new runs, and the new board is polled from its current state with no replay of old comments. |
| BR-32 | side-effect | When an admin saves Webhook mode on a side, the hook is registered on the project's repo or board at the provider. When the connection is disconnected, the side is switched or the project is deleted, Agent Desk cannot remove the hook at the provider. The tab says to delete it in the provider's settings, and the retired hook is refused when it fires (BR-33). |
| BR-33 | permission | When a delivery arrives at the route of a removed or retired connection, it is refused (401 or 404) and starts nothing and posts nothing. |
| BR-34 | side-effect | When a run finishes, its result comment goes to the ticket it started on and its PR link to the repo it started on, posted as that side's connection identity (the App bot, or the token's account). |
| BR-35 | permission | When a comment comes from a side's own bot identity, it never starts a run by itself. A follow-up bot comment keeps the origin run's owner (ADR-0034) and is judged by this project's connections, not another project's. |
| BR-36 | conditional-display | When a connection is new, the connection on the Connections page and each section using it say "No people mapped yet", and a commenter's command from that side starts no run and gets no reply until an admin maps them on that connection. |
| BR-37 | side-effect | When an admin connects, reconnects, disconnects, switches repo or board, re-registers a hook, or changes a mapping, the project's audit shows who did what and when, without secrets. These entries are no longer in the org audit. |
| BR-38 | compatibility | When a run finished or stopped before a switch is reopened or has its result viewed, it keeps its own ticket and repo links. Resume is BR-10. |
| BR-39 | edge | When a project admin saves a switch while a run is being created for the project, one of them wins: either the run is created on the old target and the switch is refused as in BR-20, or the switch applies and the run is created on the new target. Never a run with a mix. |
| BR-40 | state-transition | When the release is applied and a project's side was in Webhook mode on a copied connection, the side is registered again automatically when the worker boots. Once it is done, the tab shows no warning and a comment on that side starts a run. |
| BR-41 | conditional-display | When a Webhook side is not yet registered after the release, or the automatic re-register fails, that side shows "hook is not working" with the reason, a "Register again" action and a "Switch to polling" action. Register again clears the warning when the provider accepts and shows the reason when it refuses. A comment on that side starts no run until it is registered or switched to polling. |
| BR-42 | conditional-display | When a project has a working repository and no board set, it does no board polling, has no board hook, takes no ticket intake and records nothing for the board. The Board section says "No board set. No tickets will be picked up." Commands on pull requests of its repository still start runs. |
| BR-43 | conditional-display | When a project has a working board and no repository set, no run starts, the board is not polled, no hook is registered, nothing is recorded and no reply is posted. The Repository section says "No repository set. Runs cannot start." |
| BR-44 | happy-path | When a project's repo and board use different providers (for example a GitHub repo and a Jira board), a mapped user's command on a Jira ticket starts a run that works in the GitHub repo, opens its pull request there, and posts the result comment on the Jira ticket. Each side has its own connection, mappings, state and trigger mode. |
| BR-45 | happy-path | When one connection serves both sections (for example GitHub issues and the GitHub repository), both sections show that connection, and disconnecting it clears both. |
| BR-46 | state-transition | When only one side's connection needs reconnect, only that side is affected. A repo side that needs reconnect starts no run. A board side that needs reconnect takes no ticket intake, but pull request commands on a working repo side still start runs. |
| BR-47 | happy-path | When a project admin connects a side that has nothing yet while runs are active, it is allowed and no running run changes. |
| BR-48 | state-transition | When a project admin presses Clear on one section and confirms ("Clear the repository?" / "Clear the board?", "The connection stays on Connections."), only that section becomes not set and its trigger mode, polling and hook go with it; the connection stays on Connections, shown "Not used" when it serves neither section. Refused as BR-20 while runs are in progress; history and ticket links stay. |
| BR-49 | happy-path | When a project admin opens the project's Connections page, they see the project's connections (plugin, account, state, and "Repository", "Board", both, or "Not used") and the available plugins, each with its type (repository, board, or both). |
| BR-50 | conditional-display | When the project has no connection whose plugin has the repository type, the Repository section shows "Connect a repository plugin first." with "Open Connections" and no picker; the Board section likewise with "Connect a board plugin first.". |
| BR-51 | happy-path | When a project admin in the Repository section picks a connected plugin, then a repository from that connection's list, and saves, the section shows the plugin, account and repository, and later runs use it. |
| BR-52 | happy-path | When a project admin in the Board section picks a connected plugin, then a board from that connection's list, and saves, the section shows the plugin, account and board, and polling or webhooks follow it. |
| BR-53 | validation | When a project admin changes the plugin in a section, the repository or board choice is emptied and Save stays off until one is picked from the new connection's list. |
| BR-54 | permission | When a project member or viewer opens the project's Connections address or the Repository and board address, they see the no-access page ("You don't have access") and none of the content; the API calls behind them (list connections, repositories, boards, provider users, mappings; connect, reconnect, disconnect, set, Clear) answer 403. An admin of another project or org gets 404. (Repository and board: unchanged from today, 0032.) |
| BR-55 | conditional-display | When a project member or viewer opens the project menu, it has no "Connections" and no "Repository and board" entry; a project owner or admin, or an org owner or admin, sees both. |
| BR-56 | edge | When a project admin connects the same plugin account that the project already has, no second connection is made; the existing one is refreshed (reconnected) and keeps its sections. A different account of the same plugin becomes a second connection. |
| BR-57 | conditional-display | When a project's repository or board needs attention (needs reconnect, unavailable, no repository, no board), a member or viewer on the Runs or run page sees the notice text with "Ask an admin of this project to fix it." and no "Open Connections"; a project admin sees "Open Connections". Members keep Check now where it shows today. |
| BR-58 | conditional-display | When a member or viewer views the project list, project switcher, shell repo line or a run header, they see the repository, board and connection status text as today, with no link into Connections or Repository and board; on a project row with no repository, the "Connect" link shows only to a project admin. |

### Not observable

- The deployment keys `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_PRIVATE_KEY` and `GITHUB_WEBHOOK_SECRET` are removed from config. No user sees this; BR-12 covers its effect.
- Runner image, Job spec and terminal attach do not change: the worker mints the token and the pod receives only the token. BR-4, BR-5, BR-7 and BR-29 cover the effect.
- The private key is never in the run pod env or Job spec beyond the minted token. BR-11 covers it.
- Per-section trigger-mode rows follow the section; a cleared section has none (Agent call below). BR-6 covers the effect.
- A plugin's "type" is the existing manifest capability (`code` = repository, `board` = board); no new field. BR-17 and BR-49 cover the effect.

### States

- Each section (Repository, Board): no connected plugin of that type, not set, working, needs reconnect, hook not working (BR-6, BR-41, BR-50). Moves are made by a project admin or an org admin, or by the worker (webhook registration, polling pause).
- Each connection on the Connections page: working or needs reconnect, serving "Repository", "Board", both ("Repository and board") or "Not used" (BR-49).
- Switching the repository or the board, Clear on a section and Disconnect are forbidden while the project has a run waiting to start, starting, running, idle or paused; setting a section that has nothing yet is never blocked (BR-20, BR-47, BR-48). Stopped and finished runs do not block.
- Disconnect clears only the section or sections the connection serves (BR-8, BR-21, BR-45). Clear empties one section's link only; the connection stays, shown "Not used" when it serves neither section (BR-48).
- A connection from the old platform App, or with a key that does not match, is in needs reconnect (BR-9, BR-12).
- A project with no repository starts no run, polls nothing, registers no hook, replies to nothing and records nothing; with no board it takes no ticket intake, does no board polling, has no board hook and records nothing for the board; pull-request commands on a working repository still start runs (BR-6, BR-42, BR-43, BR-46).
- Webhook section after the release: registered automatically at worker boot, or pending, or failed (BR-40, BR-41).

### Limits and validation

- GitHub App method: App ID digits; slug the App's own slug; private key a .pem file that is a PEM private key, size cap set in contracts, read in the browser, sent once and cleared after the request; shown only as "set" (BR-1, BR-2, BR-3).
- The values are checked when the admin presses "Continue to {provider}": a missing field, a non-numeric App ID or a non-PEM file gives a field error there and nothing is saved; there is no separate Save step and the values are kept only until the install returns (BR-2).
- A connection shows non-secret display values that its plugin declares (GitHub: "App ID", "App slug", and "Private key" shown as "set"); display only, never a secret (BR-3, BR-7, BR-11).
- Section pickers: the plugin list is the project's connections whose plugin has that type; the repository or board list is that connection's list (BR-17). Changing the plugin empties the choice and Save stays off until one is picked (BR-53).
- Failures show field errors via problem+json pointers and a Banner with the request id.

### Edge cases

- Key does not match the App, or the installation is not of that App: needs reconnect on its sections, and a run start fails with a plain reason that never contains the key (BR-9).
- The admin leaves GitHub without installing: no connection appears (BR-3).
- The same plugin account connected again in the project refreshes the existing connection and keeps its sections; another account of the same plugin is a second connection (BR-56).
- A stopped run resumed after the repository changed or was disconnected is refused with "this run's repository is no longer the project's" and nothing starts; the same repository re-selected is not "different" (BR-10).
- A token refresh that fails keeps the run alive and shows "Git access needs reconnecting" (BR-27, BR-28).
- A switch saved while a run is created: one wins, never a mix (BR-39).
- A section that needs reconnect pauses its own polling and refuses Check now; the other section is unaffected (BR-30, BR-46).
- A comment from a side's own bot never starts a run by itself (BR-35).
- Two replicas starting together run the copy once; a source Secret absent during the copy leaves the copy needing reconnect; a failed Secret write aborts startup so it resumes on restart (BR-25).
- A stale page: the server decides the 409; buttons stay enabled (BR-20).

### Tenancy and permission

Project-level `connection:create`, `connection:read` and `connection-user-mapping:*` (they were org-level). Org-level permissions never come from a project grant; an org-scope grant still covers all projects (BR-24). No role or permission row changes: member and viewer hold no `connection:*`, no `connection-user-mapping:*` (0026, 0062) and no `agent:read` (0032), so they cannot open either page (BR-54, BR-55). `GET /projects/:projectId` (ProjectDto) and the health document `GET /projects/:projectId/connection` stay `project:read`, and Check now stays `run:create`, so member screens keep today's status information (BR-57, BR-58). Everything goes through `withOrg` and filters by project; the tenant comes from the session. A project sees and uses only the connections it owns (BR-5, BR-16, BR-17).

### Lifecycle, compatibility and side effects

- Connect, reconnect, disconnect, set, change and Clear by the project's admin; project audit entries without values (BR-37); a project delete removes its connections and their Secrets (architecture).
- Existing data: BR-25. Old platform-App connections need reconnect (BR-12). Release notes say comments on a webhook section in the gap before registration are missed (BR-41).
- Run history, ticket links and poll cursors of repointed projects keep working (BR-25, BR-38).
- A board switch makes old runs read as the new provider (runs derive the provider by join); accepted and shown in notes.
- `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` stay for GitHub sign-in only (ADR-0047).
- Rollback is forward-only: restore from backup, the old code cannot read null connection ids.

Agent calls of the business area are kept in `## Agent calls`.

### Out of scope

None stated.

## Architecture

Confirmed by the human at planning time.

### Overview

```mermaid
flowchart LR
    subgraph web["apps/web"]
        CONN["project Connections page"]:::new
        RB["Repository and board page"]:::changed
    end
    CONN -->|"list, connect, reconnect, disconnect"| API["connections, user-mappings (apps/api)"]:::changed
    RB -->|"connections by capability, repos, boards, PATCH project"| PAPI["projects (apps/api)"]:::changed
    API -->|"connect forms, startConnect, completeConnect with setup"| HOST["provider host + SDK 2.1.0 (packages/core)"]:::changed
    HOST --> GH["github plugin: App setup, JWT, mint, poll, webhooks (plugins/github)"]:::changed
    API -->|"owner rows"| PG[("Postgres: connections, projects")]:::changed
    PAPI -->|"nullable per-side project links"| PG
    API -->|"credential, webhook, pending-setup Secrets"| SS["SecretStore"]
    BOOT["bootstrap copy step (apps/api)"]:::new -->|"copies, repoints, cleanup"| PG
    BOOT -->|"Secret copies"| SS
    WK["worker: poll, webhook-check-boot, run activities"]:::changed -->|"mint per project connection"| HOST
    WK -->|"token Secret"| K8S["Runner Job (unchanged)"]
    GH -->|"App JWT, installation token"| EXT["GitHub API"]
    classDef new fill:#cfe8ff,stroke:#0366d6
    classDef changed fill:#fff3b0,stroke:#b08800
```

Placement (imports stay `apps -> core -> db -> contracts`; plugins import only the SDK, ADR-0045):

- `plugins/github` owns what an App means: setup field meanings, App JWT, the `GET /app` slug check, install URL, OAuth exchange with the project's own client id and secret, installation check, token minting from `ctx.credential` and `ctx.config`. No deployment `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_PRIVATE_KEY` or `GITHUB_WEBHOOK_SECRET`. Provider code stays in `plugins/*` (rule 3). The installation token cache is keyed by App and installation.
- Generic core and SDK seams only, with no provider names: manifest redirect-method `setup` fields; a `setup?` input on `startConnect` and `completeConnect`; `CompletedConnection.webhookSecret?`; `CompletedConnection.displayValues?: { label, value }[]` (non-secret; core stores them in `connections.config` under a generic key and returns them on `ConnectionDto.displayValues`); field kind `secret-file`; the pending-setup Secret; `projectId` in the install state; the project-level callback re-check; the project connection routes.
- Why each seam: the form is shown before the redirect and core renders forms from the manifest; the plugin cannot read the SecretStore (ADR-0045), so core hands it the values; the webhook secret must be the admin's; secrets cannot ride in the redirect state or Postgres; a project admin has no org-level `connection:create`.
- A plugin's "type" (repository or board) is the existing `capabilities: { code, board }` on `ProviderDto` (`packages/contracts/src/schemas/providers.ts`) and `ConnectionDto` (`schemas/connections.ts`), derived from the plugin manifest (`capabilityPluginIds`, `packages/plugin-sdk/src/manifest.ts`). No new "category" field and no "tool" type anywhere. A plugin with both (GitHub, fake) is offered in both sections.
- The two-step section flow uses existing routes: the section's plugin list is `GET /projects/:projectId/connections` filtered by capability in the web; the repository list is `GET …/connections/:connectionId/repos`; the board list is `GET …/connections/:connectionId/boards`; save is `PATCH /projects/:projectId` with `repository` or `board`. Live updates: none; queries are invalidated after connect, disconnect and PATCH, as today.

### Contracts

- `access.ts`: `connection:create`, `connection:read` and `connection-user-mapping:read|create|delete` move from org level to project level (removed from `ORG_LEVEL`). No role row changes (owner and admin already hold them, migration 0026; member and viewer hold none of them). ADR 0052 amends 0036 and 0039 and states that no role migration is needed.
- `route-access.ts`: project entries for every project connection route (below).
- `ProblemSchema` (`packages/contracts/src/problem.ts`) gains an optional `runsInProgress` integer (at least 1).
- `ConnectFieldDto.type` is `'text' | 'url' | 'secret' | 'secret-file'`, with optional `accept: string` (for example `.pem`) and `maxBytes: number`; a `secret-file` is a secret the browser reads from a chosen file and sends as a string. The redirect method DTO gains optional `setup: ConnectFieldDto[]`. SDK and contract version 2.1.0, additive (ADR-0045).
- GitHub setup fields declared by the plugin: `appId` (text), `slug` (text), `privateKey` (secret-file, accept `.pem`), `clientId` (text), `clientSecret` (secret), `webhookSecret` (secret).
- `ConnectionDto` gains `displayValues: { label: string, value: string }[]` (empty when the plugin gives none): a generic list of labelled, non-secret display values any plugin fills. No provider-specific contract field (rule 3). GitHub fills "App ID", "App slug" and "Private key" with the value "set". They are for display only; the reconnect form does not prefill from them.
- `CreateProjectRequest` drops `codeConnectionId`, `connectionId`, `repoPath`, `boardConnectionId` and `boardPath`; it keeps the name and trigger fields only.
- `ProjectDto`: `codeConnectionId`, `repoPath`, `boardConnectionId` and `boardPath` are nullable (`null` means none).

### Data model

Migration: `0065_connection_owner_project.sql` and `0066_resolve_project_owner_guard.sql` now, `0067_connection_owner_not_null.sql` in a later release. Forward-only; drizzle-kit regenerates the journal and snapshot; no applied migration is edited.

```mermaid
erDiagram
    PROJECTS ||--o{ CONNECTIONS : "owns (new owner_project_id)"
    PROJECTS }o--o| CONNECTIONS : "code side (now nullable)"
    PROJECTS }o--o| CONNECTIONS : "board side (now nullable)"
    CONNECTIONS ||--o{ PROVIDER_USER_MAPPINGS : "has (copied per project)"
    CONNECTIONS ||--o{ WEBHOOK_TARGETS : "has"
```

#### connections (changed; scope: project)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| owner_project_id | uuid | yes (until 0067) | none | FK `projects(id)` ON DELETE CASCADE (safety net; code deletes Secrets first); index `connections_owner_project_idx` | added | One project per connection; same-org is guaranteed by `withOrg` and the service, not by the DB. |
| unique key | index | | | `UNIQUE (org_id, owner_project_id, provider, external_id)` | changed from `connections_org_provider_external_id_key (org, provider, external_id)` | Plain unique, no owner-null partial index. `connections_provider_external_id_idx` is kept. |
| `connections_require_owner_trigger` | trigger | | | `BEFORE INSERT` on `connections`, raises `23514` when `owner_project_id` is null | added | A BEFORE INSERT trigger blocks new owner-null rows while a legacy owner-null row can still be updated until the copy step ends (a NOT VALID check is enforced on UPDATE). 0067 sets NOT NULL and drops it. |

Non-secret App values (`appId`, `slug`) are stored in `connections.config`; `privateKey`, `clientId` and `clientSecret` in the connection credential Secret; `webhookSecret` in the connection webhook Secret. Secret names `org-<org>-connection-<id>[-webhook]` are unchanged.

RLS: no new table; `org_isolation` (FORCE) on `connections` and `projects` is unchanged; project data also filters by `project_id`.

#### projects (changed; scope: project)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| code_connection_id | uuid | yes | none | FK connections (no cascade) | changed from NOT NULL | Null means no repository. |
| board_connection_id | uuid | yes | none | FK connections (no cascade) | changed from NOT NULL | Null means no board; independent of the code side. |
| repo_path, board_path | text | no | '' | | unchanged type | `''` means none. |
| `projects_code_side_check` | check | | | | added | `(code_connection_id IS NULL) = (repo_path = '')`. |
| `projects_board_side_check` | check | | | | added | `(board_connection_id IS NULL) = (board_path = '')`. |

The sides are independent (repository only, board only, both or neither), so no check couples them. `projects_one_trigger_per_connection_check` is unchanged: with a null side the comparison is null and the check passes. The existing unique `(code_connection_id, repo_path)` is unaffected (nulls are distinct). `CREATE OR REPLACE FUNCTION projects_default_board_path()` copies `repo_path` into `board_path` only when `NEW.board_connection_id IS NOT NULL`.

RLS: unchanged.

#### 0065 backfill, 0066 and 0067

- 0065 backfill (per org with `set_config('app.org_id', org, true)` like 0063): a connection referenced (code or board) by exactly one project gets that project as owner. Referenced by several or by none: untouched here (the code step handles them). Idempotent.
- 0066: `CREATE OR REPLACE FUNCTION resolve_project(text,text,text,text)`, strict: `AND c.owner_project_id = p.id`; owner `agentdesk_owner` and the grant to `agentdesk_app` are re-asserted. A project with a null side never matches on it.
- 0067 (a later release, after the step ran everywhere): `ALTER owner_project_id SET NOT NULL` (fails with 23502 while an owner-null row is left), then drop the trigger and its function.
- Tables checked, no change: runs, inbound_events, poll_cursors (keyed project and side), webhook_targets and provider_user_mappings (cascade from connection), agents, project_env_vars, roles, role_permissions.

#### Copy step (apps/api bootstrap, after listen; every route but `/healthz` answers 503 until it ends, under `pg_advisory_lock`; `migrate.ts` has no SecretStore)

Per org under `withOrg`, per owner-null connection C (idempotent, resumable), with refs = projects that link C (code or board):

- No refs: delete C's credential and webhook Secrets, then the row.
- One ref (missed by SQL): set the owner.
- Two or more refs, per project P in `created_at` order: copy id C' = uuid-v5(C, P) (deterministic). Write the credential and webhook Secrets under C' names first; then in one transaction insert C' (same provider, capabilities, external_id, account_name, config, status, linked_by_user_id; `webhook_reason` null; owner P), copy `provider_user_mappings` (new ids; same provider_user_id, label, user_id, created_by) and repoint P's code and board side from C to C'.
- When no project references C any more: delete C's Secrets, then the row (webhook_targets and mappings cascade).
- Source Secret missing: copy nothing, log; the copy reads reauth. SecretStore error: abort bootstrap (non-zero exit, the pod restarts, the step resumes); a project is repointed only after its Secrets exist. A re-run finds copies by the deterministic id and skips them.
- Webhooks: copies have no `webhook_targets` rows, so `ensureWebhookChecks` at worker boot re-registers each project's hooks under the new per-connection URLs. Old provider hooks are not removed (no SDK unregister); they answer 401 or 404; a runbook note says so. Polling needs nothing (`poll_cursors` are keyed by project and side). In-flight runs keep working (a separate run Secret; token refresh re-mints from the project's new connection).

### API

Paths are under `/api` (provider in the body, no verbs, `:connectionId` param). Guard order for every project route: org membership, permission (403, before any id lookup), project scope (404), the connection belongs to the project (404). The tenant comes from the session. Every route gets a `routeAccess` entry and runs `checkTenantAccess`. All permissions below are project level.

| Method | Path | Who may call it | Request | Response | Contract |
| ------ | ---- | --------------- | ------- | -------- | -------- |
| GET | /api/projects/:projectId/connections | `connection:read` | none | `ConnectionDto[]` (existing fields, including `capabilities`) each with `usedBy: { code: boolean, board: boolean }` for this project and `displayValues` | connections list; no capability filter param |
| POST | /api/projects/:projectId/connections | `connection:create` | `{ provider, method, fields: Record<string, string up to 16384> }` | 201 `ConnectionDto` | form connect |
| POST | /api/projects/:projectId/connection-requests | `connection:create` | `{ provider, method?, setup?: Record<string, string up to 16384>, connectionId? }` (`connectionId` means reconnect) | 201 `{ url }` | redirect connect, install start |
| PUT | /api/projects/:projectId/connections/:connectionId/credential | `connection:create` | `{ method?, fields }` | 200 `ConnectionDto` | reconnect by form |
| DELETE | /api/projects/:projectId/connections/:connectionId | `connection:create` | none | 204; 409 below | disconnect, new |
| GET | /api/projects/:projectId/connections/:connectionId/repos | `connection:read` | none | `RepoDto[]` (unchanged) | Repository section list |
| GET | /api/projects/:projectId/connections/:connectionId/boards | `connection:read` | none | `BoardDto[]` (unchanged) | Board section list |
| GET | /api/projects/:projectId/connections/:connectionId/provider-users | `connection-user-mapping:create` (as today) | query as today | unchanged | moved under project |
| GET | /api/projects/:projectId/connections/:connectionId/user-mappings | `connection-user-mapping:read` | as today | as today | moved under project |
| POST | /api/projects/:projectId/connections/:connectionId/user-mappings | `connection-user-mapping:create` | as today | as today | moved under project |
| DELETE | /api/projects/:projectId/connections/:connectionId/user-mappings/:mappingId | `connection-user-mapping:delete` | none | 204 | moved under project |
| PATCH | /api/projects/:projectId | `project:update` (plus `connection:read` when it names a connection) | existing fields plus `repository?: { connectionId: uuid, path: string } \| null` and `board?: { connectionId: uuid, path: string } \| null` | 200 `ProjectDto` | `UpdateProjectRequest` extended |
| POST | /api/projects | `project:create` | `{ name?, triggerMode?, pollIntervalSeconds?, codeTriggerMode?, codePollIntervalSeconds? }` | 201 `ProjectDto` with both sides null | `CreateProjectRequest` without connection fields |
| GET | /api/connections/:provider/callback | install state carries `projectId`; re-checks `connection:create` on that project instead of org level | provider redirect | redirect to `/o/<slug>/p/<projectId>/desk/connections` (was org `/settings/connections`) | path kept: it is the provider's registered redirect URL |
| GET | /api/providers | unchanged | | | kept |
| GET | /api/projects/:projectId | `project:read` (unchanged) | | `ProjectDto` | kept, member screens depend on it |
| GET | /api/projects/:projectId/connection (and `/connection/poll`) | `project:read`; Check now stays `run:create` (unchanged) | | health document | kept as is |

- PATCH: an omitted side is unchanged; `null` clears that side (connection id null, path `''`), and `null` on a side that is already empty returns 200 and changes nothing; an object sets it. The connection must be owned by the project (else 404) and have the matching capability, `code` for `repository` and `board` for `board` (else 400 problem).
- DELETE of a connection clears every side of this project that uses it (code and/or board), deletes the cursor rows of cleared sides, then deletes the connection and its Secrets. A project returns to no connection by DELETE of each connection, or by PATCH `repository: null` and `board: null` (the connection stays owned and unused, shown as "Not used").
- 409 on PATCH of `repository` or `board` (set over an existing side, switch or clear) and on DELETE while the project has any run in `queued`, `starting`, `running`, `idle` or `paused` (`done` and the terminal statuses do not block). Body: problem+json `{ type, title, status: 409, detail?, requestId, runsInProgress: number >= 1 }`. Setting a side that has nothing yet is not blocked.
- Run create, and the tickets and skills reads that need the repository, without a repository: 409 problem "no repository connected" (an explicit request only, not intake).
- GitHub connect flow: the admin enters the setup fields; POST `connection-requests` stores them in one pending Secret `org-<org>-connect-setup-<project>-<provider>` (single slot, overwritten per start, deleted on completion), signs the state `{orgId, userId, provider, methodId, projectId}` and calls `startConnect` (the plugin checks the key and that the entered slug equals the `GET /app` slug, and builds the install URL). The callback loads the pending setup, calls `completeConnect({params, setup})` and saves the connection (owner is the project; same project, provider and account updates the existing row). Rotation is running the setup again (the same installation refreshes). A bad key or slug fails at the start with a field error and never echoes secrets.
- Member and viewer: every `connection:read`, `connection:create` and `connection-user-mapping:*` route above answers 403 before any id lookup; another project or org answers 404. The callback for a user without project `connection:create` redirects with an error and saves nothing.
- Retired org routes (removed from `routes.*`, each answers 404): `connections.list`, `install`, `connectForm`, `reconnect`, `sync`, `boards`, `repos`, `userMappings*`, `providerUsers` (and the `connections.sync` GitHub linking).
- Webhook intake routes are unchanged; the deployment-wide GitHub route has no secret and rejects GitHub deliveries; GitHub App deliveries use the per-connection route, verified in constant time with the connection's webhook secret before any DB read.

Naming: every path follows `docs/conventions/backend.md` §12 except `GET /api/connections/:provider/callback`, an existing path kept because it is the provider's registered redirect URL (renaming breaks registered Apps). Recorded exceptions (Agent calls below): `…/connections/:connectionId/user-mappings/:mappingId` nests three ids, above §12's SHOULD of two, because a mapping belongs to a connection that belongs to a project and the project id must stay in the path for scope; the connections, repos and boards lists stay unpaged as today, outside §11 paging, because a project's connection list is small and the repo and board lists are the provider's whole list returned as today (`RepoDto[]`, `BoardDto[]` unchanged).

### Worker, runner, schedules

- Runner image, entrypoint, `git-credential-agentdesk` and the gh wrapper: checked, no change (they read `AGENTDESK_TOKEN_FILE`, `REPO_CLONE_URL` and `GH_TOKEN`). Job spec (`packages/core/src/kube/job-spec.ts`): checked, no change; the Secret `run-{runId}` keys and token file are unchanged and labels carry org, project and run ids but no connection id. Terminal: checked, no change.
- Token minting: `run.activities.impl.ts` (start and resume) loads `d.codeConnectionId` through the host and calls `mintWorkspaceToken`; `token-refresh.ts` re-mints the same way; the connection credential now carries the App's appId and privateKey, so the plugin signs with the project's App. A rotation is picked up at the next mint.
- Null connection ids: `poll.activity.ts` (the inner join skips, intended), `webhook-check.activity.ts` (skip a null side), `run.activities.impl.ts` (a project without a repository has no runs), `process-ticket-event.ts` in core (guard null), `provider-user-mapping.ts` (already accepts a null code connection).
- Missing sides: ticket intake needs a board. A project with only a board (no repository) has no poll schedule, no hook, no reply and nothing recorded (no `ignored_no_repository`). A project with only a repository (no board) has no board polling, no board hook and no ticket intake, and nothing recorded for the board. Run creation without a repository stays 409. Code-side pull-request comment polling or hook for a repo-only project keeps running as before (it needs only the repository). `ProjectSchedules.sync` counts only sides that are set and in polling mode and removes the schedule when none remain; clearing a side deletes its `poll_cursors` row.

### Folder structure

```text
packages/db/
├── migrations/
│   ├── 0065_connection_owner_project.sql         # A  owner column, unique key, checks, trigger function, backfill
│   ├── 0066_resolve_project_owner_guard.sql      # A  strict resolve_project
│   ├── 0067_connection_owner_not_null.sql        # A  validate check, SET NOT NULL (later release)
│   └── meta/_journal.json and generated snapshot # M  drizzle-kit output
├── src/schema/app.ts                             # M  connections.ownerProjectId, nullable project connection columns, new indexes and checks
└── test/                                         # M  migration, RLS and backfill tests (existing files extended)
    └── connection-owner.migration.int.test.ts        # A  0065, 0066, 0067 on existing data

packages/contracts/src/
├── access.ts                                     # M  move permission levels
├── route-access.ts                               # M  project entries for the project connection routes
├── routes.ts                                     # M  new project connection routes, remove org ones, PATCH and POST project bodies
├── problem.ts                                    # M  runsInProgress
└── schemas/{connections,providers,projects}.ts   # M  request and response schemas, secret-file, ConnectionDto.displayValues, nullable project fields, create without connection fields

packages/plugin-sdk/src/{manifest,plugins,values,version}.ts   # M  setup, setup? inputs, webhookSecret?, displayValues?, secret-file, 2.1.0

packages/core/
├── src/providers/credential.ts                   # M  connectSetupSecretName
├── src/providers/host.ts                         # M  host changes, store and return displayValues
├── src/config.ts                                 # M  remove the four App keys and the all-or-none check
├── src/intake/process-ticket-event.ts            # M  null side guard
└── test/config.test.ts                           # M  App keys gone

apps/api/src/
├── connections/
│   ├── connection-ownership-migration.ts         # A  the copy and cleanup step
│   ├── connections.controller.ts                 # M  project routes
│   ├── connections.service.ts                    # M  owner upsert, callback with projectId, redirect to the project Connections page
│   └── install-state.ts                          # M  state carries projectId
├── bootstrap.ts                                  # M  runs the step under the advisory lock after listen; routes but `/healthz` answer 503 until it ends
├── user-mappings/*                               # M  moved under the project (existing controller and service files)
├── projects/projects.service.ts                  # M  PATCH sides with ownership and capability checks, create, delete cleanup
├── projects/project-schedules.ts                 # M  schedule sync per set side
├── runs/runs.service.ts                          # M  left join
├── tickets/tickets.service.ts                    # M  409 without a repository
├── skills/skills.service.ts                      # M  409 without a repository
├── access/*                                      # M  routeAccess entries
├── access/authorize.test.ts                      # M  matrix rows
├── access/route-entry.test.ts                    # M  matrix rows
├── audit/redact-body.ts                          # M  keys re-keyed, fields and setup dropped
├── dev/fake.controller.ts                        # M  null-safe; dev connect owns the connection by project
└── app.module.ts                                 # M

apps/worker/src/
├── activities/poll.activity.ts                   # M  null guard
├── activities/webhook-check.activity.ts          # M  skip a null side
├── activities/run.activities.impl.ts             # M  null guard
└── webhook-check-boot.ts                         # M  null guard, re-register

plugins/github/
├── src/{config,client,connect,code,board,directory,webhook,manifest,index}.ts   # M  project App from ctx, slug install in the plugin, displayValues
└── test/*                                        # M  per-project identity, slug install
plugins/fake/src/{connect,manifest,dev}.ts        # M  observable App identity

apps/web/
├── src/
│   ├── app/routeTree.gen.ts                                              # M  regenerated
│   ├── app/routes/o.$org.p.$project.desk.connections.tsx                 # A  project Connections page
│   ├── app/routes/o.$org.p.$project.desk.connections.$connection.people.tsx       # A  provider users moved under the project
│   ├── app/routes/o.$org.p.$project.desk.connections.$connection.people.test.tsx  # A  moved test
│   ├── app/routes/o.$org.settings.connections.tsx                        # D
│   ├── app/routes/o.$org.settings.connections.$connection.people.tsx     # D
│   ├── app/routes/o.$org.settings.connections.$connection.people.test.tsx  # D
│   ├── app/routes/o.$org.p.$project.desk.agent.tsx                       # M  Repository and board: two sections
│   ├── app/routes/o.$org.p.$project.runs.$run.tsx                        # M  project Connections link, only with connection:read
│   ├── app/routes/o.$org.p.$project.runs.index.tsx                       # M  notice link target and per-project check
│   ├── app/routes/o.$org.projects.new.$step.tsx                          # M  no repo/board step; create without connection
│   ├── app/routes/o.$org.projects.index.tsx                              # M  null-side guard
│   ├── app/routes/provider-return.$kind.$provider.tsx                    # M  return lands on the project Connections page
│   ├── screens/OrgConnections.tsx                                        # R  → screens/ProjectConnections.tsx (copy changed, Disconnect added)
│   ├── screens/connections.stories.tsx                                   # M  retargeted to ProjectConnections
│   ├── screens/DeskAgentPanels.tsx                                       # M  Repository and Board sections (summary, SidePicker, connect-first)
│   ├── screens/Setup1.tsx                                                # M  repo/board pickers removed (PickGroup extracted)
│   ├── screens/setup.stories.tsx                                         # M  wizard drops the repo step
│   ├── screens/ProviderUsers.tsx                                         # M  links under the project
│   ├── components/SidePicker.tsx                                         # A  plugin select then repository/board list, extracted from Setup1 PickGroup
│   ├── components/DisconnectDialog.tsx                                   # A  shared confirm for Disconnect and Clear, with the 409 Banner
│   ├── components/ConnectDialog.tsx                                      # M  setup fields step for redirect methods, secret-file control
│   ├── components/ConnectionRow.tsx                                      # M  "Used for" column, display values, Disconnect in the menu
│   ├── components/CapabilityChips.tsx                                    # M  "Code" becomes "Repository"
│   ├── components/ProjectNotices.tsx                                     # M  project link, no-repository/no-board kinds, per-project check
│   ├── components/ProjectRow.tsx                                         # M  "Connection" column, no-repository note
│   ├── components/AddMappingDialog.tsx                                   # M  links under the project
│   ├── components/pageTitle.ts                                           # M  org Connections title removed
│   ├── features/connections/*                                            # M  queries and mutations take projectId; connections.route.test.tsx moves with the page
│   ├── features/chrome/nav.ts (+ nav.test.ts)                            # M  Connections item before Repository and board; both gated; org item removed
│   ├── features/chrome/appBar.ts, routeChrome.ts                         # M  org Connections removed, people child route
│   ├── features/chrome/useShellData.ts                                   # M  repoOf null-safe; crumb to the project Connections page
│   ├── features/desk/frame.ts (+ frame.test.ts)                          # M  deskRightsOf gains connections
│   ├── features/projects/map.ts                                          # M  null sides per section
│   ├── features/setup/map.ts                                             # M  no repo/board step
│   ├── features/runs/map.ts                                              # M  repoUrlOf('') null; notice links
│   ├── features/onboarding/checklist.ts                                  # M  "Connect a code host" links to the project Connections page
│   ├── features/providerReturn/useProviderReturn.ts                      # M  return to the project Connections page
│   ├── features/audit/describeAction.ts                                  # M  disconnect and repository/board change wording
│   └── mocks/**                                                          # M  project-owned connections with usedBy, per-shape fixtures, handlers, scenarios, stories
└── e2e/
    ├── mock/connect-methods.spec.ts              # M
    ├── mock/connection-missing.spec.ts           # M
    ├── mock/connections-unavailable.spec.ts      # M
    ├── local/helpers.ts                          # M  updated mechanically to the new URLs (no new local cases)
    └── local/trigger-mode.spec.ts                # M  updated mechanically to the new URLs (no new local cases)

docs/
├── adr/0052-project-scoped-connections.md        # A  amends 0036, 0039, 0045
└── runbooks/{platform-setup,connect-github-app-local,local-dev}.md, README.md   # M
README.md                                         # M
.env.example                                      # M  App keys removed
```

The architecture area also lists, without exact paths: stories for every changed component, and the `*connect*` and `connection*` mock e2e specs. The test files of `## Testing` are part of this change.

### Third-party libraries

| Library | New or existing | Used for | Approval |
| ------- | --------------- | -------- | -------- |
| `node:crypto` (built in) | existing | uuid-v5 for the deterministic copy id | existing |
| `zod` | existing | new request and response schemas | existing |

### Services and integrations

| Service | New or existing | How it is used |
| ------- | --------------- | -------------- |
| GitHub API | existing | App JWT, installations list, installation tokens, now with the project's App |
| SecretStore | existing | Credential, webhook and pending-setup Secrets per connection; copies at bootstrap |
| Postgres | existing | connections, projects, new migrations |
| Temporal | existing | the webhook check at worker boot (no workflow change) |

### Configuration

| Name | Kind | Added or changed | Where it is set | Default | Used by | Purpose |
| ---- | ---- | ---------------- | --------------- | ------- | ------- | ------- |
| GITHUB_APP_ID | env var | removed | `packages/core/src/config.ts`, plugin config, `.env.example` | none | github plugin | platform App identity, replaced by the project's App |
| GITHUB_APP_SLUG | env var | removed | same | none | github plugin | same |
| GITHUB_PRIVATE_KEY | env var | removed | same | none | github plugin | same |
| GITHUB_WEBHOOK_SECRET | env var | removed | same | none | api webhook route | the global route has no secret |
| GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET | env var | unchanged | `.env.example` | none | `apps/api/src/auth/auth.ts` only | GitHub sign-in (ADR-0047); the plugin stops reading them |
| BOT_NAME | setting | changed | core config | default no longer uses the slug | comments | no platform slug exists |
| Pending-setup Secret `org-<org>-connect-setup-<project>-<provider>` | secret | added | SecretStore | none | connect setup | one slot, overwritten per start, deleted on complete; name only, never a value |

### Other decisions

- Delivery in three PRs (the 5000-line cap): PR1 plugin App setup and generic seams; PR2 ownership migration, permission levels, project routes, retired org routes; PR3 web (project Connections page, Repository and board sections).
- Permissions: `grant-rules.ts` then lets project-scope roles carry the moved permissions (intended); `authorize.test.ts` rows flip; `routeAccess` entries are added and removed; the `route-entry.ts` callback key is kept. ADR 0052 `docs/adr/0052-project-scoped-connections.md` amends ADR-0036, ADR-0039 and ADR-0045.
- Page gates (web, UI only; the API is the authority): the Connections nav item and route need project `connection:read` (route `beforeLoad` via `requireProjectPermission`); the Repository and board nav item and tab need `agent:read` and `connection:read` on the project (the route keeps its `agent:read` guard, and its first read `GET …/connections` answers 403 without `connection:read`, which shows the no-access RouteError). `deskRightsOf` gains `connections: holds('connection:read')`.
- Audit: `DROPPED_FIELD_BY_ACTION` entries are re-keyed to the new route keys; `fields` and `setup` are dropped; no values are ever audited; the web `describeAction` is updated.
- Workflows: none change, so no replay test is added.
- Old deployment-App connections lose their key and read reauth (PAT connections unaffected). No helm chart exists in the repo; CI variables such as `GITHUB_OUTPUT` are Actions variables, no change.
- Plugins `gitlab`, `jira`, `trello`: checked, no change (generic seams only).
- Sensitive paths: secrets and tokens, webhooks, auth, RLS/`withOrg`, migrations, run Job token mint. `review:sensitive` and a high-effort security review.
- A board switch makes older runs read as the new provider (runs derive the provider by join). Accepted.
- Agent call: the check that the installing person can see the installation (GitHub OAuth) runs only when the App has a client id and secret. Without them the callback trusts `installation_id` from the query; the risk is bounded because the callback first fetches that installation with the App's own key, which refuses an id that is not an installation of this App, so a person can only attach an installation of an App whose private key they already supplied.

## UI and Storybook

Screens and components this changes:

- **Project Connections page** (new route `/o/$org/p/$project/desk/connections`, screen `ProjectConnections`, moved and renamed from `OrgConnections`, same layout): a "Connected" list, then "Available plugins". Entry: project side menu, Configure group, "Connections" (icon key), just before "Repository and board". States: loading, error, empty, ready, connecting; rows working, needs reconnect, unavailable, not used. No read-only or forbidden state of its own: a user without access gets the route's no-access view.
- **ConnectionRow**: the "Tools" column becomes "Used for" (Repository / Board / Repository and board / Not used, from `ConnectionDto.usedBy`); the row shows the connection's display values as "label: value" pairs from `ConnectionDto.displayValues` (GitHub: "App ID", "App slug", "Private key: set"), nothing when the list is empty; the menu has Reconnect, Provider users and Disconnect (Disconnect with `connection:create`; Provider users with `connection-user-mapping:read`).
- **CapabilityChips**: "Code" becomes "Repository" (chips "Repository", "Board").
- **ConnectDialog**: a redirect method that declares setup fields gets a fields step with primary "Continue to {provider}"; a new `secret-file` field kind with one file-pick control (file name only, read in the browser, cleared on failure). Generic, no GitHub code; labels come from the plugin. States: choose, fields, file picked, saving/redirecting, field errors, form error.
- **DisconnectDialog** (new, shared): Disconnect confirm on the Connections page and the Clear confirm on Repository and board. States: confirm (four Disconnect bodies), busy, refused 409.
- **SidePicker** (new, extracted from `Setup1` PickGroup; the wizard no longer uses it): "Connected plugin" select, then the repository or board list. States: list loading, error, empty, ready; connection needs reconnect or unavailable in the picker.
- **Repository and board page** (`/o/$org/p/$project/desk/agent?tab=github`, `DeskAgentPanels` / `ConnectionPanel`): a Repository section and a Board section, each either a summary (plugin, account, repository or board) with Change and Clear, or the SidePicker with Save and Cancel, or the connect-first Banner. Per-section states: loading, error, connect-first, not set (picker), saving, refused 409, set, needs reconnect, webhook pending, webhook warning. Trigger-mode rows show only for a set section. Shapes: no plugins, plugins but not set, repository only, board only, same connection for both, GitHub repository plus Jira board.
- **Provider users page** moves to `/o/$org/p/$project/desk/connections/$connection/people`; entry from the Connections row menu; its crumb "Connections" points to the project Connections page.
- **Provider return**: lands on the project's Connections page; a cancelled or refused return shows the ProviderReturn error with "Back to Connections".
- **New-project wizard**: the repo and board step is removed; the first step is the name; after create it lands on Repository and board.
- **ProjectNotices** (Runs list and run page): link target "Open Connections" goes to the project Connections page and shows only with `connection:create` on this project (the check passes the project id); for others the notice text plus "Ask an admin of this project to fix it."; new kinds "no repository" (runs cannot start) and "no board" (no tickets picked up). Run page: "Git access needs reconnecting" with who can fix it (project admins), no link for member or viewer. Run creation 409 "no repository connected": Banner for all, "Open Connections" only with `connection:create`.
- **ProjectRow and switcher**: the column "GitHub" becomes "Connection"; a row with no repository shows "No repository connected", with a "Connect" link (to Connections) only with `connection:create` on that project; the switcher's repo line is optional. Shell repo line (RepoBlock, `useShellData`): unchanged for all roles, hidden when no repository is set. Run header: repo chip and PR link from the run's own data; repo chip hidden when none.
- **Onboarding checklist**: "Connect a code host" links to the focus project's Connections page, or the wizard when there is no project.
- **Org nav and settings**: the Connections item and org settings tab are removed (tabs: general, members, invitations, audit); the old address is not found.
- Checked, no change: `ds/*`, terminal components, run list, board and paging, project members, audit view, rules and skills pages, platform org lists, invitations, profile, sign-in. ProviderCard, EmptyState, PageHeader, RouteLoadError, Select, Field, RadioCard, Banner, Dialog, KeyValue, SettingsSection, and InlineStatus are reused unchanged.

User flows:

- Connect a plugin (as today): Connections, Available plugins card, Connect, ConnectDialog (method choice if several, then fields), Connect; the row appears in Connected as Working. Failure: field errors or a form Banner with the request id; secrets cleared, text kept.
- Connect GitHub (App): GitHub card, Connect, "GitHub App" method, fields App ID, App slug, Private key (.pem file picker, file name shown), "Continue to {provider}", GitHub install page, provider return, Connections with the GitHub row Working with its account, App ID, App slug and "Private key: set". Failures: a missing field, non-numeric ID, non-PEM file or key-slug mismatch shows field errors on the fields step with the file cleared and App ID and slug kept; a cancelled or refused return shows the ProviderReturn error with "Back to Connections".
- Reconnect (including replacing the key or App): row "Reconnect", the same dialog on the fields step; non-secret fields start empty (display values are not used to prefill); after the install returns the row shows the new display values.
- Disconnect: row menu "Disconnect", a confirm naming the sections it clears, then the row is gone and those sections show not set. On 409 the dialog stays open with the refusal Banner.
- Set the repository: Repository and board, Repository section, "Connected plugin" select (only this project's connections whose plugin has the repository type), the repository list, pick, "Save repository", summary. With no repository-type connection: "Connect a repository plugin first." and "Open Connections".
- Change the repository: summary "Change", inline picker preselected, pick, Save or Cancel. On 409 the Banner shows in the section, the picker stays open and the choice is kept.
- Clear the repository: "Clear", confirm, not set; the connection stays on Connections, "Not used" if it serves neither section. On 409 the Banner shows in the confirm dialog.
- Board: the same flows with the board type.
- Same connection for both, or different plugins (GitHub repository plus Jira board), come from the two selects.
- New project: wizard name, Repository and board (both connect-first), Open Connections, connect, back to Repository and board, pick.
- Webhook warning per section: "Register again" (the existing Check now action, labelled so in this warning only) or "Switch to polling"; a pending section shows the neutral "Setting up the webhook".
- Member or viewer: no menu entry for either page; opening either address shows the no-access view ("You don't have access"), or not found when the project is out of scope.

Copy:

- Connections meta: "Plugins this project is connected to. Pick the repository and board from them on Repository and board."
- Sections "Connected", "Available plugins". Empty: "No plugins connected yet" / "Connect a plugin below. Then pick this project's repository and board."
- Chips "Repository", "Board". Column "Used for": "Repository", "Board", "Repository and board", "Not used". Row menu: "Reconnect", "Provider users", "Disconnect". Display values: "{label}: {value}" from the plugin.
- Disconnect: title "Disconnect {provider}?"; bodies "It serves this project's repository and board. Both will be cleared." / "It serves this project's repository. It will be cleared." / "It serves this project's board. It will be cleared." / "It is not used by this project's repository or board."; webhook note "Agent Desk cannot remove old webhooks at the provider. Delete the old webhook in the provider's settings." when a cleared section is in Webhook mode.
- ConnectDialog: "Continue to {provider}" for every plugin (never a provider-specific label in generic copy); file control "Choose file", then the file name; help "Stored encrypted. It is never shown again."; labels from the plugin (GitHub: "App ID", "App slug", "Private key").
- Repository section: "Repository" / "Where agents write code."; select "Connected plugin"; "Save repository", "Change", "Clear", "Cancel"; connect-first "Connect a repository plugin first." with "Open Connections"; not set "No repository set. Runs cannot start."
- Board section: "Board" / "Where commands come from."; "Save board"; connect-first "Connect a board plugin first." with "Open Connections"; not set "No board set. No tickets will be picked up."
- Clear confirm: "Clear the repository?" / "Clear the board?"; body "The connection stays on Connections."; button "Clear".
- Refusal (BR-20, on Change, Clear and Disconnect): "n runs are still in progress. Wait for them to finish or stop them, then try again." with "View runs in progress".
- Webhook: pending "Setting up the webhook"; warning "hook is not working" with the reason, "Register again", "Switch to polling"; static help line on the webhook row "Agent Desk cannot remove old webhooks at the provider. Delete the old webhook in the provider's settings."
- Mapping state: "No people mapped yet".
- Member or viewer notices: "Ask an admin of this project to fix it."
- Picker empty: "No repositories found" with the hint "This plugin has no repository this project can use. Check what the connection can access, then try again."; on the Board section "No boards found" with the same hint for a board.
- Connection row: a "Used for:" line followed by the section names; an unavailable row shows "{provider} did not answer. Agent Desk will check again." with the state "Unavailable".
- Method choice: title "Connect {provider}", question "How should Agent Desk connect?", one card per method with its plugin-declared name and description (GitHub declares "GitHub App": "This project uses its own GitHub App. You enter its App ID, slug and private key, then install it." and "Personal access token": "Agent Desk acts as you. Comments and pull requests show your login."), then "Cancel" and "Continue".
- Field errors on the setup step (plugin-declared field labels): "Enter the numeric App ID."; "This slug does not match the App ID."; "Choose the private key file (.pem) for this App."; "This file is not a PEM private key. Choose the .pem file {provider} gave you."
- Busy label while redirecting: "Continuing to {provider}…".
- Return error: title "{provider} was not connected", body "The install was cancelled or {provider} refused it. Nothing was changed.", "Request ID:" with the id, and "Back to Connections".
- Webhook warning title: "{provider}: hook is not working", body "Comments on this board do not start runs." followed by the reason, then "Register again" and "Switch to polling".
- Webhook pending Banner: "Setting up the webhook".
- Git access, member or viewer: title "Git access needs reconnecting", body "The repository connection no longer works. Project admins can fix it. Ask an admin of this project to fix it."
- Removed: "Connect a tool", "No connection" / "Not connected" / "Open Connect", "Available tools", "No tools connected yet", the org meta, and every read-only copy of the two pages.

Visual and layout: tokens only; the Connections page follows the `OrgConnections*` boards inside the project shell, keeping responsive rows (phoneHide) and the card grid; the Repository and board sections follow the `DeskAgentConnection*` boards and the wizard step-1 picker, stacked inside PanelScroll with Save and Cancel under the list; dialogs follow `OrgConnectionsConnect*`; phone layouts for both pages.

Data: query key `['project', org, project, 'connections']` on both pages; repositories and boards per connection are fetched only while a picker is open on a working connection; providers as today. Mutations connect, reconnect, disconnect and PATCH section; on success they invalidate the connections list, project detail, connection health and projects list. No optimistic update; busy buttons; dialogs locked while saving.

Accessibility: headed sections; labelled select; radiogroup list; a real file input with a visible label, the file name via `aria-describedby`; dialogs trap and return focus; the 409 Banner has role alert and focus stays; after Save focus goes to the section heading.

Prototype: approved by the human at gate P2; boards (each `design/prototype/project/<Board>.dc.html`): ProjectConnections, ProjectConnectionsConnectFieldErrors, ProjectConnectionsConnectFields, ProjectConnectionsConnectFilePicked, ProjectConnectionsConnectFormError, ProjectConnectionsConnectKeyMismatch, ProjectConnectionsConnectMethod, ProjectConnectionsConnectRedirecting, ProjectConnectionsConnecting, ProjectConnectionsDisconnect, ProjectConnectionsDisconnectBoard, ProjectConnectionsDisconnectNotUsed, ProjectConnectionsDisconnectRefused, ProjectConnectionsDisconnectRepository, ProjectConnectionsDisconnecting, ProjectConnectionsEmpty, ProjectConnectionsError, ProjectConnectionsLoading, ProjectConnectionsNeedsReconnect, ProjectConnectionsNotUsed, ProjectConnectionsPhone, ProjectConnectionsReconnectFields, ProjectConnectionsReturnError, ProjectConnectionsRowMenu, ProjectConnectionsUnavailable, DeskAgentConnectionNoPlugins, DeskAgentConnectionNotSet, DeskAgentConnectionNotSetPhone, DeskAgentConnectionPickerSelected, DeskAgentConnectionPickerLoading, DeskAgentConnectionPickerError, DeskAgentConnectionPickerEmpty, DeskAgentConnectionPickerNeedsReconnect, DeskAgentConnectionRepositoryOnly, DeskAgentConnectionBoardOnly, DeskAgentConnectionChanging, DeskAgentConnectionSaving, DeskAgentConnectionSaveRefused, DeskAgentConnectionClearConfirm, DeskAgentConnectionClearBoardConfirm, DeskAgentConnectionClearing, DeskAgentConnectionClearRefused, DeskAgentConnectionWebhookPending, DeskAgentConnectionWebhookRegisterAgain, RunsNoRepository, RunsNoRepositoryMember, RunsNoBoard, RunsNoBoardMember, RunsGitAccessMember, ProjectsNoRepository, ProjectsNoRepositoryViewer, Setup1NameOnly.

Where a board differs from this spec's text, the spec text wins.

Known gaps in the boards, follow-ups for the build (the spec text above is what is built):

- The provider users page is still drawn at the org route; it moves under the project Connections page.
- The org menu Connections item and the org Settings Connections tab are not removed in the boards; both are removed.
- The `RunsConnectionMissing` boards link to the old org Connections page; the link goes to the project Connections page.
- The project side menu says "Repository connection" in places; the items are "Connections" and "Repository and board".
- No board shows the admin variant of the Git-access notice (with who can fix it and the admin's link).
- No board shows the run-creation 409 "no repository connected" Banner.
- `DeskAgentConnectionSame` and `DeskAgentConnectionMixed` still show the old layout; the same-connection and mixed shapes follow the Repository and Board sections described above.

**Blocker: Storybook first.** Before any task that implements this UI in `apps/web/src/{app,features}` or wires it to data starts, the related Storybook stories are added or updated and reviewed: every changed or new `ds/`, `components/` and `screens/` piece has a story for each state above (default, loading, empty, error, and the others the spec names), fed from `@/mocks` fixtures. No UI implementation work begins until that is done.

Stories: `ProjectConnections` (loading, error, empty, ready, connecting, row states); `ConnectDialog` (plus the App method, fields, file picked, field errors, redirecting); `DisconnectDialog`; `SidePicker`; `ConnectionRow` (with and without display values); `CapabilityChips`; `ConnectionPanel` (no plugins, plugins but not set, repository only, board only, same connection, GitHub repository plus Jira board, changing, refused, clearing, webhook); wizard stories drop the repo step; `ProjectNotices` (no repository, no board, "member: no link, ask an admin"); `ProjectRow` ("no repository, viewer without Connect link"); onboarding checklist; nav story or test showing member and viewer menus with neither item. No read-only or forbidden stories. Mocks: project-owned connections with `usedBy`, lists per connection, and a GitHub provider whose App redirect method declares setup fields including a `secret-file` field.

## Testing

Confirmed by the human at planning time.

Each row's behaviour is the rule's own text, shortened; the rule text in `## Business rules` is authoritative.

| Rule | Behaviour | Layer | Where the test lives | E2E env |
| ---- | --------- | ----- | -------------------- | ------- |
| BR-1 | GitHub App method on the Connections page: App ID, slug, .pem, "Continue to {provider}", then to the App's install page | component/story, unit, e2e | Web ConnectDialog test (setup fields step, .pem read via File API, only file name shown); `plugins/github/test` connect (install URL from the project's slug); mock `project-connections.spec.ts` with `setInputFiles` | mock |
| BR-2 | Missing field, non-numeric App ID or non-PEM file on "Continue to {provider}": field error there, nothing saved | contract, component/story, e2e | Key size cap contract test; web field-error test (missing field, non-numeric App ID, non-PEM, oversized file; file cleared, ID and slug kept); mock `project-connections.spec.ts` | mock |
| BR-3 | Install finished: back on the project Connections page with a working GitHub connection showing App ID, slug and key "set"; abandoned install leaves nothing | contract, unit, integration, component/story, e2e | Contracts test for `ConnectionDto.displayValues` (label and value strings, empty list allowed); `plugins/github/test` connect returns display values App ID, App slug and Private key "set" and never the key; ConnectionRow test renders the pairs; `apps/api/test/connections.int.test.ts` install and callback state tests (kept: tampered, expired, wrong provider, user-bound, foreign org) moved to project routes, callback redirect to `/o/<org>/p/<project>/desk/connections`; web provider-return route test; mock `provider-return.spec.ts` (stubbed return lands on the project Connections page with the new row; cancelled return shows the error) | mock |
| BR-4 | A command on a working board ticket or repo PR starts a run whose git and gh use the repo connection's token | unit, integration, e2e | `plugins/github/test/code.test.ts`, `apps/worker/test/run.activities.int.test.ts` (token minted from the repo side's connection; fake plugin records which identity minted); the pod side in `images/runner/test` | — |
| BR-5 | Two projects use only their own Apps and connections | unit, integration | `plugins/github/test` per call path with two projects and different identities (fails today: the client reads one config); worker poll and comment tests; webhook verification per connection secret | — |
| BR-6 | Each section shows its own state; no repository, no run; no board, no intake; a section not set does nothing | component/story, integration, e2e | `ConnectionPanel` states per shape (it.each over repository only, board only, both same, both different, neither); api and worker int per side: no poll schedule, no webhook_targets row, nothing recorded, fake provider call log empty; mock `repo-board-sections.spec.ts` | mock |
| BR-7 | Reconnect with a new key or App: new App ID and slug shown; later tokens use the new App | unit, integration, component/story | Worker int: mint after key or App replacement uses the new App; a running pod keeps its token; Clock injected, no real sleeps; api int: after reconnect the list returns the new display values; web test: the reconnect form starts with empty non-secret fields | — |
| BR-8 | Disconnect on the Connections page: confirm names the sections; those sections become not set; webhook note | integration, component/story, e2e | `apps/api/test/connections.int.test.ts` and worker int: DELETE of a connection serving only the repo clears only the repo, only the board mirrors, both clears both, different providers leave the other working; history and ticket links unchanged; Secrets removed; cursor of a cleared side removed; DisconnectDialog bodies; mock `project-connections.spec.ts` per-section confirm, then the stubbed sections show not set | mock |
| BR-9 | Key not matching the App, or installation not of the App: needs reconnect; run start fails with a plain reason | unit, integration | `plugins/github/test` (key not matching, installation not of that App); worker int run start fails with a non-secret reason; api int shows needs reconnect; mock `project-connections.spec.ts` needs-reconnect row and section state from stubs | mock |
| BR-10 | Resume of a stopped run after the repo changed or was disconnected is refused with the BR-10 reason | integration | `apps/worker/test/run.activities.int.test.ts` (codeOf at resume) and api resume endpoint int: refused with "this run's repository is no longer the project's", no token minted from the new connection, no pod started, run stays stopped; control: same repo re-selected resumes | — |
| BR-11 | No secret in any screen, response, output, event, log or audit | unit, integration | `packages/core/test/redact.test.ts` (PEM and install-state values); display values never contain the key or client secret (plugin and api tests); `secrets.test.ts`, `credential-secret.test.ts` (name carries orgId and projectId), `packages/core/test/kube/job-spec.test.ts` (no appId or key env), api audit and response tests | — |
| BR-12 | No deployment App: old platform-App connections need reconnect; PAT connections keep working | unit, integration, e2e | `packages/core/test/config.test.ts` (`GITHUB_APP_*` gone), `apps/api/test/auth.int.test.ts` and `skeleton.int.test.ts`, worker int (old platform-App connection fails start with a non-secret reason), `apps/web/e2e/mock/connection-missing.spec.ts`; PAT connections still work | mock |
| BR-13 | Install return for a project the user cannot administer is refused | integration | `apps/api/test/connections.int.test.ts`: callback re-checks project-level `connection:create`; project admin of P1 on P2 refused; member and viewer refused, nothing saved; org admin of another org 404; state tamper, replay and cross-project reuse denied; return to the project only from the signed state | — |
| BR-14 | Webhook verified with the connection's secret; bad signature does nothing | integration | `apps/api/test/webhooks.int.test.ts`: per-connection secret verified before side effects, wrong signature does nothing, constant-time check | — |
| BR-15 | A provider with no App setup shows no App section and behaves as before | contract, unit | plugin-sdk contract tests (setup fields, optional `webhookSecret`, version 2.1.0); one provider-agnostic project-connect test over all five plugins; web ConnectDialog test shows no setup step | — |
| BR-16 | A plugin connected on the Connections page shows there, working, on no other project | integration, e2e | api int: list returns only owned rows with capabilities; P2 admin 404; mock `project-connections.spec.ts`: connect by form stub shows the working row with its account name, another project's Connections page shows the 404 view | mock |
| BR-17 | Section plugin pickers offer only own connections of that type; both-type plugins in both | integration, component/story, e2e | api int: list returns only owned rows with capabilities, picker GET of another project's connection 404, PATCH with a connection lacking the capability 400; web SidePicker filter test (the proof for the client-side filter); mock `repo-board-sections.spec.ts` | mock |
| BR-18 | Board switch with no blocking run: new board shown, polling and webhooks follow | integration, e2e | `apps/api/test/projects.int.test.ts` (PATCH `board`), `apps/worker/test/poll.int.test.ts` (cursor reset, webhook targets rechecked); mock `repo-board-sections.spec.ts`: Change board, save, the section shows the new board | mock |
| BR-19 | Repo switch with no blocking run: new repo shown, later runs use it | integration, e2e | `apps/api/test/projects.int.test.ts` (PATCH `repository`); mock `repo-board-sections.spec.ts`: Change repository, save, the section shows the new repository | mock |
| BR-20 | Switch, Clear or Disconnect refused (409) while a run is queued, starting, running, idle or paused | integration, component/story, e2e | it.each over queued, starting, running, idle, paused (409 for repo switch, board switch, Clear, Disconnect); stopped, done, failed, cancelled succeed; blocking set asserted equal to exactly the five (names read from the contracts `RunStatus`); problem+json carries `runsInProgress`, no secrets, DB unchanged; 403 before 409, other project 404; setting an empty side allowed; DisconnectDialog and section refused stories; mock `project-connections.spec.ts` and `repo-board-sections.spec.ts` banners from a stubbed 409 with `runsInProgress`, buttons enabled | mock |
| BR-21 | Disconnect clears only the sections the connection serves; never refused for being in use | integration, e2e | Disconnect matrix (as BR-8); remaining side keeps working per BR-42 and BR-43; mock `project-connections.spec.ts`: disconnecting a board-only connection leaves the Repository section set | mock |
| BR-22 | Wizard creates a project with no repository and no board and lands on Repository and board with connect-first sections | contract, integration, e2e | Contracts test: `CreateProjectRequest` connection fields rejected or stripped as the schema says; `projects.int` create gives both sides null; wizard tests; mock wizard landing | mock |
| BR-23 | No org Connections entry; old address not found | integration, e2e | "Routes are gone" test: each retired org path answers 404; mock e2e org-settings, side-nav, nav-shell, top-bar, org-switch, drawer drop the Connections item (every other assertion kept) | mock |
| BR-24 | Org owner or admin acts on any project's pages | contract, integration, e2e | `packages/contracts/src/access.test.ts` (levels move org to project, role rows unchanged), `apps/api/test/authz.int.test.ts`, `scope.int.test.ts`, `authorize.test.ts` and `route-entry.test.ts` matrix rows; mock `desk-access.spec.ts` with the org admin fixture: both pages and their actions shown; org admin acts on project pages; project admin allowed on P1, 404 on P2; existing cases (connections.spec TC-3.3, connections-sync-access, connections.int sync and callback re-check) rewritten at the same strength, never deleted | mock |
| BR-25 | After the release every project keeps its links with its own copy, Secrets and mappings | integration | `packages/db/test/migrate.int.test.ts` and `connection-owner.migration.int.test.ts` (0065 on old-schema data, 0066 guard, 0067 on data with no null owners and failing loudly with one) and `apps/api/test/connection-ownership-migration.int.test.ts` (real Postgres as `agentdesk_app`, MemorySecretStore): M1 shared connection used as code by P1, board by P2, both by P3, plus repo-only and board-only projects, each repointed on its own side only; one owned row for a project using one connection on both sides; M2 Secrets copied and independent; M3 mappings copied per project; M4 single project assigned in place; M5 unlinked deleted with Secrets; M6 idempotent; M7 Secrets written before the transaction, failure leaves old row and links intact, re-run reuses the deterministic id; M8 other orgs untouched and RLS; M10 history unchanged; M11 two replicas serialised; M12 `runBootSteps` resolves only when the step ends and rejects when it throws; `wireBoot` answers 503 (except `/healthz`) until the step ends, stops retrying on close and exits 1 on a failed step (`apps/api/test/boot-steps.test.ts`) | — |
| BR-26 | Mappings are opened from the connection on the Connections page and apply to that connection only | integration, e2e | `apps/api/test/user-mappings.int.test.ts` and `packages/db/test/provider-user-mappings.int.test.ts` (project scope); moved people route test; mock `user-mappings.spec.ts` at the project page | mock |
| BR-27 | Failed token refresh keeps the run; "Git access needs reconnecting"; next refresh after reconnect restores git | integration, component/story | Worker int: refresh failure keeps the run running; after reconnect the next refresh restores git; web run page shows "Git access needs reconnecting" with who can fix it | mock |
| BR-28 | Key or App replaced mid-run: no restart; next refresh uses the new App | integration | `apps/worker/test/run.activities.int.test.ts` | — |
| BR-29 | Terminal attach checked as before after a connection change | integration | `apps/api/test/terminal.int.test.ts` (unchanged) | — |
| BR-30 | A needs-reconnect side pauses polling, refuses Check now, resumes after reconnect | integration | `apps/worker/test/poll.int.test.ts` | — |
| BR-31 | New board polled from its current state, no replay, no runs from old-board tickets | integration | `apps/worker/test/poll.int.test.ts` | — |
| BR-32 | Webhook mode registers the hook; Agent Desk cannot remove old hooks and says so | integration, component/story | `packages/core/test/webhook-registration.int` (stays); web help line and Disconnect webhook note | mock |
| BR-33 | Delivery at a removed or retired connection's route is refused and does nothing | integration | `apps/api/test/webhooks.int.test.ts`: 401 or 404, starts nothing, posts nothing | — |
| BR-34 | Result comment to the run's ticket, PR link to its repo, as that side's identity | integration | Worker or api int | — |
| BR-35 | Own-bot comment starts no run; follow-up keeps the origin owner, judged by this project's connections | integration | `packages/core/test` intake and run-owner int | — |
| BR-36 | New connection: "No people mapped yet" on the connection and its sections; commands start nothing until mapped | integration, component/story | api int: new connection has no mappings, command starts no run and gets no reply; web "No people mapped yet" on ConnectionRow and ConnectionPanel | mock |
| BR-37 | Connection and section changes are in the project audit without secrets, not the org audit | integration | `apps/api/test/audit.int.test.ts`, `audit-changes.int.test.ts`; audit redaction keys re-keyed; web `describeAction` test | — |
| BR-38 | Finished or stopped runs keep their own ticket and repo links after a switch | integration | `apps/api/test` | — |
| BR-39 | Switch versus run creation: one wins, never a mix | integration | `apps/api/test/projects.int.test.ts`: two parallel calls | — |
| BR-40 | Copied webhook sides re-registered at worker boot | integration | `apps/worker/test/webhook-check-boot.int.test.ts`: new per-connection URL with the copied webhook Secret, once per project, already registered untouched, idempotent; `webhook-check-upgrade.int` and `webhook-check.replay.test.ts` still pass | — |
| BR-41 | Not yet registered or failed webhook side: "hook is not working", Register again, Switch to polling | component/story, integration, e2e | Web component and mock e2e: pending shows "Setting up the webhook", not registered or failed shows the warning with both actions; worker int: failed registration keeps the side Webhook with the reason and retries next boot | mock |
| BR-42 | Repository and no board: no board polling, hook or intake, nothing recorded; "No board set. No tickets will be picked up."; PR commands still run | integration, component/story, e2e | Shape matrix, repo-only: zero rows in runs, inbound_events and ignored events for the board; PR-comment command on the repo still starts a run; Board section copy; mock `repo-board-sections.spec.ts` | mock |
| BR-43 | Board and no repository: nothing runs, polls, registers, records or replies; "No repository set. Runs cannot start." | integration, component/story, e2e | Shape matrix, board-only: no poll schedule, no webhook registration, no reply, nothing recorded (zero rows, no Temporal schedule or workflow, no webhook_targets row, no outbound plugin call), run create 409 "no repository connected"; Repository section copy; mock `repo-board-sections.spec.ts` | mock |
| BR-44 | Different providers per section: run in the repo, PR there, result on the board ticket | integration | Shape matrix, both-different-providers (fake plus fake-board) in api and worker int; the mixed-section display is the BR-6 mock case | — |
| BR-45 | One connection serves both sections; disconnecting it clears both | integration, e2e | Shape matrix, both-same-connection; copy step keeps one owned row for that project; mock `project-connections.spec.ts`: both sections show the same connection, Disconnect clears both | mock |
| BR-46 | Only the side that needs reconnect is affected | integration, component/story | Repo side needs reconnect starts no run; board side needs reconnect takes no intake while repo commands still start runs; ConnectionPanel per-section state | mock |
| BR-47 | Setting a section that has nothing yet while runs are active is allowed | integration, e2e | api int: allowed, the running run does not change; mock `repo-board-sections.spec.ts`: with active runs stubbed, setting an empty section saves with no refusal Banner | mock |
| BR-48 | Clear empties one section; connection stays, "Not used" when it serves neither | integration, component/story, e2e | `apps/api/test/projects.int.test.ts` (PATCH `repository: null` or `board: null`): clears only that side (connection null, path '', cursor, schedule and webhook target of that side removed), other side untouched; connection and Secrets stay, list shows `usedBy` false for both; same 409 rule; 403 member, 404 other project or org; audit without values; Clear on an already empty side returns 200 and changes nothing; re-adding the same connection works without credentials; delete of a "Not used" connection succeeds with no 409; Clear confirm and "Not used" (stories); mock `repo-board-sections.spec.ts`: Clear the board, the repository section stays set, the connection shows "Not used", re-add it, 409 Banner from a stub | mock |
| BR-49 | Connections page lists the project's connections with "Used for" and the available plugins with their type | component/story, e2e | Web ProjectConnections and ConnectionRow tests and stories; mock `project-connections.spec.ts` | mock |
| BR-50 | No connection of that type: connect-first text with "Open Connections", no picker | component/story, e2e | Web ConnectionPanel test; mock `repo-board-sections.spec.ts` | mock |
| BR-51 | Repository section: pick plugin, then repository, save; later runs use it | integration, component/story, e2e | `projects.int` PATCH `repository` (owned, capability `code`); web SidePicker and save test (await the chosen connection's list); mock `repo-board-sections.spec.ts` | mock |
| BR-52 | Board section: pick plugin, then board, save; polling or webhooks follow | integration, component/story, e2e | `projects.int` PATCH `board` (owned, capability `board`); web SidePicker test; mock `repo-board-sections.spec.ts` | mock |
| BR-53 | Changing the plugin empties the choice; Save stays off until one is picked | component/story, e2e | Web SidePicker test (old list gone after a plugin change, per-connection MSW handler, no sleeps); mock `repo-board-sections.spec.ts` | mock |
| BR-54 | Member or viewer: no-access page on both addresses; their API calls 403; other project or org 404 | integration, component/story, e2e | api int, real guard, it.each over route x role: member and viewer at org and project scope get 403 before any id lookup (a random uuid connectionId gives 403) on every project connection read and write route; project admin P1 allowed on P1, 404 on P2; cross-org 404; contracts `access.test.ts` / role-matrix rows pin that member and viewer hold no `connection:read` or `connection-user-mapping:read`; web route tests render the no-access view (MSW 403); extend mock `desk-access.spec.ts` (member and viewer, no connection data requested); the API 403 is proved in the api int above | mock |
| BR-55 | Member or viewer menu has neither entry; owners and admins see both | component/story, e2e | `nav.test.ts` / `frame.test.ts` table over owner, admin, project admin, member, viewer (and an `agent:read`-only custom grant without `connection:read` sees no Repository and board); mock `desk-access.spec.ts` | mock |
| BR-56 | Same plugin account again refreshes the existing connection; another account is a second connection | integration | Moved connections int | — |
| BR-57 | Members and viewers see notices with "Ask an admin of this project to fix it." and no "Open Connections"; admins see it | component/story, e2e | `run-detail.missing.test.tsx` and `runs.route.test.tsx` keep the notice; link assertions become "no Connections link" for member and viewer, and the admin link goes to `/o/<org>/p/<project>/desk/connections` only with project `connection:read`; ProjectNotices story "member: no link, ask an admin"; extend mock `desk-access.spec.ts` (member on the Runs page sees the notice text without "Open Connections") | mock |
| BR-58 | Members and viewers keep status text in list, switcher, repo line and run header, with no links into the two pages | component/story, e2e | Web tests per place keep their member assertions with one "no link" assertion each; ProjectRow story "no repository, viewer without Connect link"; extend mock `desk-access.spec.ts` (viewer's project list and run header show status text, no link into the two pages) | mock |
| — | ProjectDto and the health document stay 200 for member and viewer (org and project grant), Check now still allowed; the health document has no connection list, repo or board list or secret | integration | api int, real guard (regression guard) | — |
| — | Runner image, entrypoint and credential-helper tests unchanged; core, contracts and db have no github names; core builds and runs with the GitHub plugin absent or app-less | unit | `images/runner/test/*`, plugin-contract and lint-style tests | — |
| — | Route table and `routeAccess` completeness | contract | contracts route-access completeness test over the new and removed routes | — |

### Not provable by e2e

- Real repository work inside a pod: the fake pod runs no such commands. Proved by `images/runner/test/token-file.test.ts` and the worker integration tests above.
- The real provider: no network in tests; plugin tests use recorded payloads and a mocked fetch.
- The copy step and migrations (BR-25): no UI surface; proved on real Postgres in integration tests.
- Token refresh, key replacement mid-run and a stopped run's resume (BR-7, BR-10, BR-28): proved in the worker integration layer.
- Automatic re-register after the copy (BR-40): covered by the worker boot test.
- BR-4, BR-5 and BR-44: a run started from a comment, its token, its PR and its result comment need the full stack (API, worker, fake provider, fake pod); mock e2e stubs cannot show them. Proved by plugin unit tests and api and worker integration tests; the section display is covered by the BR-6 mock case.
- BR-56: whether a second connect makes a new row is decided on the server; a stub would only echo it. Proved in the connections api integration test.
- BR-11: the absence of a secret in logs, events, run output and audit has no screen; proved by redaction unit tests and api response and audit integration tests.
- BR-13: a refused install return needs a forged, replayed or cross-project signed state, which a browser flow cannot produce; proved in `connections.int.test.ts`.
- BR-14 and BR-33: deliveries with bad signatures or to retired connection routes need crafted provider calls with no UI; proved in `webhooks.int.test.ts`.
- BR-15: the behaviour of the other four plugins is a seam contract; proved by the plugin-sdk contract tests and the provider-agnostic project-connect test over all five plugins.
- BR-29: terminal attach rules do not change; proved by the unchanged `terminal.int.test.ts`.
- BR-30 and BR-31: they depend on poll cycles and cursor state over time; proved in `poll.int.test.ts` with time skipping, no real sleeps.
- BR-34 and BR-35: outbound comments and bot-authored comments are provider calls; proved in worker, api and core intake integration tests against the fake provider's call log.
- BR-37: audit entry content and placement are asserted on rows; proved in `audit.int.test.ts` and `audit-changes.int.test.ts`.
- BR-38: links of earlier runs after a switch are data on run rows; proved in api integration tests.
- BR-39: the switch versus run-creation race cannot be timed in a browser; proved by two parallel calls in `projects.int.test.ts`.

### Fakes and fixtures

- `plugins/fake`: per-project identity observable (new, small). `fake` (code and board) and `fake-board` (board only) cover the section filters; no new repo-only fake plugin (the repo-only filter is proved at component and api level; a `fake-code` fixture exists in contracts `providers.test.ts`).
- `apps/web/src/mocks`: available-plugins fixture by type (both, repository only, board only, unavailable); project connections per shape with `usedBy`; per-connection repository and board lists including empty and error; MSW handlers for `/api/projects/:projectId/connections*` (new), org `/api/connections/*` handlers and `githubSync.ts` removed; scenarios "no connected plugin" and "connected plugin with no repositories"; session and permission fixtures per role (owner, admin, project admin, member, viewer) in `mocks/dto/access.ts`; MSW handlers answering 403 problem+json for member and viewer on the project connection routes. Every fixture parsed in `contract.test.ts`.
- Test PEM: a generated RSA key at test time, obviously fake, never a committed real key (new).
- `apps/api/test/helpers/fixtures.ts` is the single fix point for projects with connections (changed); moved local specs and `apps/web/e2e/local/helpers.ts` are updated mechanically to the new URLs, with no new local cases (changed).
- Fake SecretStore that throws on the Nth copy (new, for M7). Existing: MemorySecretStore, old-schema seeding in `migrate.int.test.ts`, `helpers/seed.ts`.
- Injected Clock for JWT iat and exp, fixed test key, no real sleeps, fresh org per DB test.

### Security tests

- Cross-org and cross-project denial for every project connection route, with the real guard and `withOrg`/RLS (never mocked).
- Member and viewer 403 before any id lookup on every project connection read and write route; they cannot see either page; no read-only view exists. ProjectDto and the health document stay readable for them (regression guard).
- Org-level permission not available from a project grant.
- PATCH naming another project's connection 404; picker GET of another project's connection 404; callback returns to the project only from the signed state; web 404 view for another project's Connections page (UI only; API asserted separately).
- Secret redaction in responses, logs, errors and audit; the key never in the pod env beyond the minted token.
- Install-state tamper, expiry, replay, wrong provider and foreign-org tests kept; webhook signature tests.
- RLS leak test for the owner key and the per-side checks as `agentdesk_app`; untrusted text not interpolated into shell; provider repository and board names shown as text only.
- Role-based e2e (mock): member and viewer have no menu entry for either page and get the no-access page on both addresses; an admin sees both pages. Their direct API reads answering 403, and project admin P1 getting 404 on P2, are proved in the api integration tests.

### Coverage risks

- New secret-handling and mint code in `plugins/github/src/code.ts`, the connections service, `apps/api/src/bootstrap.ts` and `apps/api/src/connections/connection-ownership-migration.ts` may fall outside the sensitive coverage groups. Agent call: flag in the PR that a group addition is a human-owned change; `coverage-thresholds.json` is not edited. The tests above target the 90/85 bar.
- New web route and screen files reach 80% of changed lines through component and route tests plus stories (the stories coverage test needs a story per new component).
- Deleting the org page lowers lines; moved tests preserve ratios; the baseline is only raised.
- CI: the api integration shard grows; raise the shard count through `.github/ci-shards.json` only if a shard passes 8 minutes.
- Delivery by three PRs: tests move with their PR (PR1 plugin and seam tests, PR2 ownership, permission and route tests including the rewritten access cases, PR3 web and e2e); no PR leaves a retired-route test red.

## Agent calls

- Agent call: generic seams only in core (redirect method `setup` fields, `startConnect`/`completeConnect` `setup`, `CompletedConnection.webhookSecret`, SDK 2.1.0 additive) (architecture: the App concept stays in the plugin, ADR-0045).
- Agent call: pending-setup Secret `org-<org>-connect-setup-<project>-<provider>`, one slot, overwritten per start, deleted on complete (architecture: SecretStore only, no table).
- Agent call: ownership is one project per connection, no sharing (architecture: follows the human's statement that each team owns its repository and its git setup).
- Agent call: both project connection columns are nullable on their own, with per-side checks and `''` meaning none for `repo_path` and `board_path` (architecture: the sides are independent).
- Agent call: `projects_default_board_path()` copies `repo_path` into `board_path` only when the board connection is set (architecture: otherwise a repo-only project breaks the board check).
- Agent call: PATCH takes `repository` and `board` objects, `null` clears one side, omitted means unchanged (architecture: lets a side be emptied without disconnecting a connection that also serves the other side).
- Agent call: DELETE of a connection clears every side of the project that uses it, deletes the cursor rows of cleared sides, and is refused only for runs in progress (architecture: follows BR-8 and BR-21).
- Agent call: `CreateProjectRequest` drops all connection fields (architecture: with one-project ownership a connection can never belong to a project that does not exist yet, so those fields could only ever 404).
- Agent call: `GET /projects/:projectId/connections` has no capability filter; each `ConnectionDto` carries `capabilities` and the web filters (architecture: the list per project is small; avoids a second query shape).
- Agent call: the project Connections page is its own route beside `desk/members`, not a `?tab=` of `desk/agent` (architecture, ui-ux: like the org page it replaces, it needs a People sub-route, and the human named it a separate page).
- Agent call: the Repository and board nav item and tab need `agent:read` and `connection:read`; the Connections nav item and route need `connection:read`; a member or viewer opening either address gets the no-access view from the route's 403 (architecture: the API is the authority, the nav check only hides).
- Agent call: `GET /projects/:projectId` and the health document stay `project:read` (architecture: the project layout loader and member screens depend on them; they carry no secret, connection list or repo/board list; issue 216 precedent).
- Agent call: a project with only a board or only a repository does nothing on the missing side: no polling, no hook, no reply, nothing recorded; run creation without a repository stays 409 for an explicit request only (architecture, business: the human's answer; `ignored_no_repository` is not added).
- Agent call: code-side pull-request comment polling or hook for a repo-only project keeps running as before (architecture, business: it needs only the repo; PR comments are repo-side intake, not board intake).
- Agent call: reconnect is `PUT .../connections/:connectionId/credential` for forms and `POST .../connection-requests` with `connectionId` for redirects (architecture).
- Agent call: the copy step runs in the api bootstrap under `pg_advisory_lock`, with deterministic copy ids (architecture: `migrate.ts` has no SecretStore; re-runs are safe).
- Agent call: a copy fails loud, aborting bootstrap on a SecretStore error, rather than skipping (architecture).
- Agent call: a BEFORE INSERT owner trigger now and NOT NULL in 0067 in a later release (architecture: a migration cannot wait for code).
- Agent call: `resolve_project` becomes strict on the owner (architecture).
- Agent call: "retire the old row" means delete old rows and Secrets; no table or column is dropped (architecture).
- Agent call: old provider hooks are left in place (architecture: the SDK has no unregister; they answer 401 or 404).
- Agent call: `done` and the terminal statuses do not block; only queued, starting, running, idle and paused do, per project not per connection (architecture, business).
- Agent call: the 409 carries `runsInProgress` (at least 1) in problem+json (architecture, ui-ux: the Banner needs the count).
- Agent call: a connection linked by exactly one project is assigned in place, with no copy and hooks kept (business: nothing is shared).
- Agent call: no automatic switch to polling for a copied webhook side (business).
- Agent call: a project with only one side records nothing in the ignored list for the missing side; per-side trigger-mode rows follow the side, a cleared side has none (business).
- Agent call: Clear (was "Remove side") clears that side's link only, never the connection or its Secrets (business: the human said sides are independent, including neither).
- Agent call: org owners and admins keep no separate page and act on any project through org-wide grants (business).
- Agent call: provider-user mappings move with the connection to the project at the same project-level permission (business).
- Agent call: UI words are "plugin" and "connection", never "tool" (business, ui-ux: the human rejected "tools").
- Agent call: the wizard landing stays on Repository and board; its empty state points to Connections (business: the redesign does not contradict the T8 landing).
- Agent call: an abandoned install leaves nothing visible (business).
- Agent call: changing the plugin in a section empties the choice (business).
- Agent call: connecting the same plugin account again in the project reconnects the existing connection (business: follows today's unique provider and account, now per project).
- Agent call: a member or viewer opening either address sees the existing no-access page, not a redirect (business, ui-ux: a silent redirect hides why; one no-access view for all Desk pages).
- Agent call: members and viewers keep today's connection, repo and board information elsewhere and lose every link into the two pages; notices tell them "Ask an admin of this project to fix it." (ui-ux: it explains why runs do or do not start, and they need to know who can act).
- Agent call: a custom role that can open a page but lacks a write permission sees the page with those controls hidden; no designed state or story (ui-ux: no built-in role has that mix; the API stays the authority).
- Agent call: the provider return lands on the project's Connections page (ui-ux: connecting now happens there).
- Agent call: `DisconnectDialog` is shared and the Clear confirm reuses it; `SidePicker` is extracted from the wizard's PickGroup (ui-ux).
- Agent call: Save in a section is disabled until a connection and an item are picked (ui-ux).
- Agent call: the web has no GitHub-specific code; the setup step is rendered from the plugin's declared fields, with a declared `secret-file` field kind (ui-ux).
- Agent call: the .pem is read client-side, sized by a contracts cap, sent once and cleared after the request (ui-ux).
- Agent call: buttons are not disabled by a pre-check; the server decides and the UI reports the 409 (ui-ux: state can change between load and click).
- Agent call: no new component for the webhook warning; reuse the trigger-mode webhook-missing state, keep the existing Check now action labelled "Register again" in this warning only; a pending side shows the neutral "Setting up the webhook" state (ui-ux).
- Agent call: static help text on the webhook row about old hooks (ui-ux).
- Agent call: the "View runs in progress" link filters the Runs list to the five in-progress statuses when the list filter accepts several, otherwise it links to the default Active view (ui-ux: uses the existing filter without new work).
- Agent call: the business strings of BR-20, BR-42, BR-43 and BR-48 are the single wording and the UI copy must not differ (business, ui-ux: one text avoids two versions).
- Agent call: extend `desk-access.spec.ts` for the member and viewer e2e (testing: it already casts member and viewer through `mock.ts`).
- Agent call: an it.each over route x role so a new read route without the case fails the table (testing).
- Agent call: no new repo-only fake plugin (testing: the repo-only filter is proved at component and api level).
- Agent call: assert the blocking run-status set equals exactly the five statuses so a new status forces a decision (testing).
- Agent call: existing access tests that assert the old policy are rewritten at the same strength, never deleted (testing: the requirement flips project-admin 403 to allowed).
- Agent call: no workflow replay test unless a workflow file changes (testing: architecture plans none).
- Agent call: three-PR delivery, each PR carrying its tests (architecture, testing).
- Agent call: flag in the PR that adding the new files to a sensitive coverage group is a human-owned change (testing).
- Agent call: `ConnectionDto.displayValues` is a generic list of labelled, non-secret display values any plugin fills, carried by `CompletedConnection.displayValues?` and stored in `connections.config`; GitHub fills "App ID", "App slug" and "Private key" = "set" (human: keep BR-3 and BR-7; rule 3 forbids provider-specific contract fields).
- Agent call: display values are for display only; the reconnect form still opens with the non-secret fields empty (ui-ux, human answer).
- Agent call: the GitHub App values are checked when the admin presses "Continue to {provider}", with field errors there and no separate Save step; the values are kept only until the install returns (BR-2 reworded: the method has no save step).
- Agent call: Clear (PATCH `null`) on an already empty side returns 200 and changes nothing (keeps the call idempotent, never a 500).
- Agent call: BR-57 and BR-58 get mock e2e by extending `desk-access.spec.ts`; the other rules without e2e have a stated reason under "Not provable by e2e" (crafted provider or state calls, timed races, or no screen).
- Agent call: `…/user-mappings/:mappingId` keeps three nested ids, a recorded exception to backend.md §12's SHOULD of two (the project id must stay in the path for scope); the connections, repos and boards lists stay unpaged as today (small per-project list; provider lists returned whole, DTOs unchanged).
- Agent call: every e2e in this spec is a mock Playwright spec on MSW stubs; no rule has a local e2e env; rules whose behaviour needs the full stack (BR-4, BR-5, BR-44, BR-56) are under "Not provable by e2e" with their lowest proving layer, and moved local specs are only updated mechanically to the new URLs (human at gate B: "add e2e that use mock stub only, ignore local which require full stack started for testing").
- Agent call (amendment, migration 0068, Advisor D6): BR-10 needs the repository a run started in, which was not stored. Migration `0068_run_repository.sql` adds nullable `runs.code_connection_id` (uuid, no foreign key) and `runs.repo_path` (text), backfilled for started runs from their project's current code side. The worker sets both once, at the run's first start, only where null. Resume compares the stored pair with the project's current code side before any token is minted and fails non-retryable with the BR-10 reason when they differ or the current side is null; a run with no stamp (never started) has no check. The bootstrap copy step repoints `runs.code_connection_id` from the source connection to the copy in the same transaction as the project repoint, so a copied project's runs still match.

## Open questions

- None.
## E2E requirements

These rules are requirements. Each is what a user can see at the UI (the project's Connections page and Repository and board page; the retired org routes and the access rules are also asserted at the API); the feature is done when every case below passes as an e2e spec. Derived from this spec's business rules, not from the code.

### Rules

| Id | Category | Rule | Source |
| -- | -------- | ---- | ------ |
| BR-1 | happy-path | When a project admin on the project's Connections page picks GitHub, chooses "GitHub App", enters App ID, slug and picks a .pem key file, then presses "Continue to {provider}", they go to that App's install page on GitHub. | spec ## Business rules > Rules |
| BR-2 | validation | When the admin presses "Continue to {provider}" with a missing field, a non-numeric App ID, or a file that is not a PEM key, they see a field error on that step and nothing is saved. There is no separate Save step; the entered values are kept only until the install returns. | spec ## Business rules > Rules |
| BR-3 | happy-path | When the admin finishes the install on GitHub, they return to the project's Connections page and see a new GitHub connection, working, with the account name, App ID and slug, and the key shown only as "set". If they leave GitHub without installing, no connection appears. | spec ## Business rules > Rules |
| BR-4 | happy-path | When a project has a working repo side and a mapped user with run:create comments a command on a ticket of its working board side, or on a pull request of its repo, a run starts and git and gh in the runner pod use a token from the repo side's connection. | spec ## Business rules > Rules |
| BR-5 | permission | When two projects have different Apps or connections, each project's runs, polling, comments and webhooks use only its own, never the other's. | spec ## Business rules > Rules |
| BR-6 | state-transition | The Repository section and the Board section each show their own state: no connected plugin of that type, not set, working, needs reconnect, or hook not working. No repository set: no run starts. No board set: no ticket intake. A section not set does no polling, has no hook and records nothing. | spec ## Business rules > Rules |
| BR-7 | state-transition | When the admin reconnects a GitHub App connection on the Connections page with a new key or App ID and finishes the install, the connection shows the new App ID and slug. Tokens minted from then on use the new App; a run already in its pod keeps its token until its next refresh (BR-27). | spec ## Business rules > Rules |
| BR-8 | state-transition | When the admin presses Disconnect on a connection on the Connections page, a confirm names the section(s) it serves; on confirm, with no run in progress (BR-20), the connection leaves the page and those sections become not set; a section using another connection is untouched. Run history and ticket links stay. The page says "Agent Desk cannot remove old webhooks at the provider. Delete the old webhook in the provider's settings." and a late delivery is refused (BR-33). | spec ## Business rules > Rules |
| BR-9 | edge | When the saved key does not match the App, or the installation is not of that App, the connection shows "needs reconnect" on its side or sides and a run start fails with a plain reason that never contains the key. | spec ## Business rules > Rules |
| BR-10 | edge | When a stopped run is resumed after the project's repo changed or was disconnected, resume is refused with a plain reason ("this run's repository is no longer the project's") and nothing starts. A stopped run on the unchanged repo resumes as before. | spec ## Business rules > Rules |
| BR-11 | security | When any credential is saved or read, no screen, API response, run output, event, log or audit entry contains the secret. The audit shows who changed it and when, without values. | spec ## Business rules > Rules |
| BR-12 | compatibility | When a deployment no longer provides a GitHub App, a project connected through the old platform App shows "needs reconnect" on its sides and starts no runs until its admin connects its own App. A run already in its pod keeps its token until it expires. Pasted-token connections keep working. | spec ## Business rules > Rules |
| BR-13 | security | When an install return is for a project the user cannot administer, it is refused and no connection is created. | spec ## Business rules > Rules |
| BR-14 | permission | When a webhook arrives for a project's connection, it is verified with that connection's secret, and an event with a bad signature does nothing. | spec ## Business rules > Rules |
| BR-15 | compatibility | When a project's connection is a provider with no App setup, its tab shows no App section and it behaves as before. | spec ## Business rules > Rules |
| BR-16 | happy-path | When a project admin connects a plugin on the project's Connections page (form or redirect, as today), the connection shows there as working with its account name, and on no other project's page. | spec ## Business rules > Rules |
| BR-17 | validation | When a project admin opens the plugin picker in the Repository section, only this project's connections whose plugin has the repository type are offered; in the Board section only those with the board type. A plugin with both types (for example GitHub) is offered in both. | spec ## Business rules > Rules |
| BR-18 | happy-path | When a project admin switches the board to another board or connection and the project has no blocking run, the board side shows the new board. Polling and webhooks follow it, and earlier runs keep their ticket links. | spec ## Business rules > Rules |
| BR-19 | happy-path | When a project admin switches the repo and the project has no blocking run, the repo side shows the new repo, and later runs use it. | spec ## Business rules > Rules |
| BR-20 | state-transition | When a project admin tries to switch the repo or the board, remove a side, or disconnect, while the project has a run waiting to start, starting, running, idle or paused, it is refused (409) with "n runs are still in progress. Wait for them to finish or stop them, then try again." and a "View runs in progress" link, and nothing changes. A stopped or finished run does not block. Connecting a side that has nothing yet is never blocked. | spec ## Business rules > Rules |
| BR-21 | state-transition | When a project admin disconnects a connection, it clears only the side or sides that connection serves (BR-8); it is not refused for being in use. The project then keeps working on the remaining side as BR-42 and BR-43 say. | spec ## Business rules > Rules |
| BR-22 | conditional-display | When an admin creates a project in the wizard, the project is created with no repository and no board and opens on Repository and board, where the sections say "Connect a repository plugin first." and "Connect a board plugin first.", each with "Open Connections". | spec ## Business rules > Rules |
| BR-23 | conditional-display | When an org admin opens org settings, there is no Connections entry, and the old Connections address is not found. | spec ## Business rules > Rules |
| BR-24 | permission | When an org owner or admin opens any project's Repository and board tab, they can connect, disconnect and switch there. | spec ## Business rules > Rules |
| BR-25 | compatibility | When the release is applied, every project that used a connection still has its repo and board linked, with its own copy of that connection, its secrets and its provider-user mappings. The old shared connection no longer exists anywhere, and no project sees or edits another project's copy. | spec ## Business rules > Rules |
| BR-26 | happy-path | When a project admin manages provider-user mappings, they open them from the connection on the project's Connections page, and a mapping applies to that connection only. | spec ## Business rules > Rules |
| BR-27 | edge | When a run's token refresh fails because the repo connection needs reconnect, the run keeps running and its page shows "Git access needs reconnecting" with who can fix it. After the admin reconnects, the next refresh restores git with no restart. If the token expires first, git and gh in the pod fail until then. | spec ## Business rules > Rules |
| BR-28 | edge | When a run is in its pod and the admin replaces the key or App, the run is not restarted. Its next refresh uses the new App, and a failure there follows BR-27. | spec ## Business rules > Rules |
| BR-29 | permission | When a user attaches a terminal to a run during or after a connection change, attach is checked as before. The pod, its token and the session are not cut. git and gh work until the token expires. | spec ## Business rules > Rules |
| BR-30 | state-transition | When a side's connection needs reconnect, that side's polling pauses with the reason and Check now on it is refused. After reconnect, polling resumes on the next cycle and the warning clears. The other side is unaffected. | spec ## Business rules > Rules |
| BR-31 | state-transition | When a project is switched to a new board, tickets seen on the old board start no new runs, and the new board is polled from its current state with no replay of old comments. | spec ## Business rules > Rules |
| BR-32 | side-effect | When an admin saves Webhook mode on a side, the hook is registered on the project's repo or board at the provider. When the connection is disconnected, the side is switched or the project is deleted, Agent Desk cannot remove the hook at the provider. The tab says to delete it in the provider's settings, and the retired hook is refused when it fires (BR-33). | spec ## Business rules > Rules |
| BR-33 | permission | When a delivery arrives at the route of a removed or retired connection, it is refused (401 or 404) and starts nothing and posts nothing. | spec ## Business rules > Rules |
| BR-34 | side-effect | When a run finishes, its result comment goes to the ticket it started on and its PR link to the repo it started on, posted as that side's connection identity (the App bot, or the token's account). | spec ## Business rules > Rules |
| BR-35 | permission | When a comment comes from a side's own bot identity, it never starts a run by itself. A follow-up bot comment keeps the origin run's owner (ADR-0034) and is judged by this project's connections, not another project's. | spec ## Business rules > Rules |
| BR-36 | conditional-display | When a connection is new, the connection on the Connections page and each section using it say "No people mapped yet", and a commenter's command from that side starts no run and gets no reply until an admin maps them on that connection. | spec ## Business rules > Rules |
| BR-37 | side-effect | When an admin connects, reconnects, disconnects, switches repo or board, re-registers a hook, or changes a mapping, the project's audit shows who did what and when, without secrets. These entries are no longer in the org audit. | spec ## Business rules > Rules |
| BR-38 | compatibility | When a run finished or stopped before a switch is reopened or has its result viewed, it keeps its own ticket and repo links. Resume is BR-10. | spec ## Business rules > Rules |
| BR-39 | edge | When a project admin saves a switch while a run is being created for the project, one of them wins: either the run is created on the old target and the switch is refused as in BR-20, or the switch applies and the run is created on the new target. Never a run with a mix. | spec ## Business rules > Rules |
| BR-40 | state-transition | When the release is applied and a project's side was in Webhook mode on a copied connection, the side is registered again automatically when the worker boots. Once it is done, the tab shows no warning and a comment on that side starts a run. | spec ## Business rules > Rules |
| BR-41 | conditional-display | When a Webhook side is not yet registered after the release, or the automatic re-register fails, that side shows "hook is not working" with the reason, a "Register again" action and a "Switch to polling" action. Register again clears the warning when the provider accepts and shows the reason when it refuses. A comment on that side starts no run until it is registered or switched to polling. | spec ## Business rules > Rules |
| BR-42 | conditional-display | When a project has a working repository and no board set, it does no board polling, has no board hook, takes no ticket intake and records nothing for the board. The Board section says "No board set. No tickets will be picked up." Commands on pull requests of its repository still start runs. | spec ## Business rules > Rules |
| BR-43 | conditional-display | When a project has a working board and no repository set, no run starts, the board is not polled, no hook is registered, nothing is recorded and no reply is posted. The Repository section says "No repository set. Runs cannot start." | spec ## Business rules > Rules |
| BR-44 | happy-path | When a project's repo and board use different providers (for example a GitHub repo and a Jira board), a mapped user's command on a Jira ticket starts a run that works in the GitHub repo, opens its pull request there, and posts the result comment on the Jira ticket. Each side has its own connection, mappings, state and trigger mode. | spec ## Business rules > Rules |
| BR-45 | happy-path | When one connection serves both sections (for example GitHub issues and the GitHub repository), both sections show that connection, and disconnecting it clears both. | spec ## Business rules > Rules |
| BR-46 | state-transition | When only one side's connection needs reconnect, only that side is affected. A repo side that needs reconnect starts no run. A board side that needs reconnect takes no ticket intake, but pull request commands on a working repo side still start runs. | spec ## Business rules > Rules |
| BR-47 | happy-path | When a project admin connects a side that has nothing yet while runs are active, it is allowed and no running run changes. | spec ## Business rules > Rules |
| BR-48 | state-transition | When a project admin presses Clear on one section and confirms ("Clear the repository?" / "Clear the board?", "The connection stays on Connections."), only that section becomes not set and its trigger mode, polling and hook go with it; the connection stays on Connections, shown "Not used" when it serves neither section. Refused as BR-20 while runs are in progress; history and ticket links stay. | spec ## Business rules > Rules |
| BR-49 | happy-path | When a project admin opens the project's Connections page, they see the project's connections (plugin, account, state, and "Repository", "Board", both, or "Not used") and the available plugins, each with its type (repository, board, or both). | spec ## Business rules > Rules |
| BR-50 | conditional-display | When the project has no connection whose plugin has the repository type, the Repository section shows "Connect a repository plugin first." with "Open Connections" and no picker; the Board section likewise with "Connect a board plugin first.". | spec ## Business rules > Rules |
| BR-51 | happy-path | When a project admin in the Repository section picks a connected plugin, then a repository from that connection's list, and saves, the section shows the plugin, account and repository, and later runs use it. | spec ## Business rules > Rules |
| BR-52 | happy-path | When a project admin in the Board section picks a connected plugin, then a board from that connection's list, and saves, the section shows the plugin, account and board, and polling or webhooks follow it. | spec ## Business rules > Rules |
| BR-53 | validation | When a project admin changes the plugin in a section, the repository or board choice is emptied and Save stays off until one is picked from the new connection's list. | spec ## Business rules > Rules |
| BR-54 | permission | When a project member or viewer opens the project's Connections address or the Repository and board address, they see the no-access page ("You don't have access") and none of the content; the API calls behind them (list connections, repositories, boards, provider users, mappings; connect, reconnect, disconnect, set, Clear) answer 403. An admin of another project or org gets 404. (Repository and board: unchanged from today, 0032.) | spec ## Business rules > Rules |
| BR-55 | conditional-display | When a project member or viewer opens the project menu, it has no "Connections" and no "Repository and board" entry; a project owner or admin, or an org owner or admin, sees both. | spec ## Business rules > Rules |
| BR-56 | edge | When a project admin connects the same plugin account that the project already has, no second connection is made; the existing one is refreshed (reconnected) and keeps its sections. A different account of the same plugin becomes a second connection. | spec ## Business rules > Rules |
| BR-57 | conditional-display | When a project's repository or board needs attention (needs reconnect, unavailable, no repository, no board), a member or viewer on the Runs or run page sees the notice text with "Ask an admin of this project to fix it." and no "Open Connections"; a project admin sees "Open Connections". Members keep Check now where it shows today. | spec ## Business rules > Rules |
| BR-58 | conditional-display | When a member or viewer views the project list, project switcher, shell repo line or a run header, they see the repository, board and connection status text as today, with no link into Connections or Repository and board; on a project row with no repository, the "Connect" link shows only to a project admin. | spec ## Business rules > Rules |

### Test cases

Conventions: the admin is a project admin of the project under test unless the case says otherwise. "Connections page" is the project's Connections page `/o/<org>/p/<project>/desk/connections`; "Repository and board" is `/o/<org>/p/<project>/desk/agent?tab=github`. Mock cases run against the mock web app with stubbed API answers.

#### BR-1: GitHub App method leads to the install page

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-1.1 | positive | mock | Project admin on the Connections page; the GitHub provider's App method declares setup fields | 1. In Available plugins press Connect on the GitHub card. 2. Choose the "GitHub App" method, press Continue. 3. Enter App ID `12345` and App slug `my-app`. 4. Press "Choose file" and pick a PEM key file. 5. Press "Continue to GitHub". | The fields step shows the file name after step 4 and the help "Stored encrypted. It is never shown again."; the button reads "Continuing to GitHub…" while busy; the browser goes to the stubbed GitHub install page of the slug `my-app`. |
| TC-1.2 | positive | mock | As TC-1.1, but the plugin is a redirect plugin that declares no setup fields (not GitHub) | 1. Press Connect on its card. 2. Press the primary button. | No fields step is shown; the browser goes straight to the provider's page. |

#### BR-2: Setup fields are checked on Continue

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-2.1 | negative | mock | GitHub App fields step open, App ID `12345`, slug `my-app`, no file chosen | 1. Press "Continue to GitHub". | Field error "Choose the private key file (.pem) for this App." on the private key field; no navigation; no connection added to the page. |
| TC-2.2 | negative | mock | Fields step open, slug `my-app`, PEM file picked, App ID empty | 1. Press "Continue to GitHub". | A field error on App ID; no navigation. |
| TC-2.3 | negative | mock | Fields step open, App ID `abc12` (non-numeric), slug and PEM file filled | 1. Press "Continue to GitHub". | Field error "Enter the numeric App ID."; no navigation. |
| TC-2.4 | negative | mock | Fields step open, App ID and slug filled, a text file that is not a PEM key chosen | 1. Press "Continue to GitHub". | Field error "This file is not a PEM private key. Choose the .pem file GitHub gave you."; the file is cleared (no file name shown); App ID and slug keep their values. |
| TC-2.5 | negative | mock | Fields step open, slug empty, App ID and PEM file filled | 1. Press "Continue to GitHub". | A field error on App slug; no navigation. |
| TC-2.6 | boundary | mock | Fields step open, App ID and slug filled, a PEM file larger than the key size cap | 1. Choose the oversized file. 2. Press "Continue to GitHub". | A field error on the private key; the file is cleared; no navigation. |
| TC-2.7 | negative | mock | Stubbed answer to the connection request: slug does not match the App ID (problem+json pointer on the slug) | 1. Fill all fields with a valid PEM. 2. Press "Continue to GitHub". | Field error "This slug does not match the App ID." on App slug; file cleared; App ID and slug kept; nothing added to Connected. |

#### BR-3: Install finished, connection appears

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-3.1 | positive | mock | Stubbed provider return for this project, then a connections list holding a working GitHub connection with account `acme`, display values App ID `12345`, App slug `my-app`, Private key `set` | 1. Open the stubbed return address for GitHub. | The browser lands on the Connections page; Connected has a GitHub row, working, with account `acme`, "App ID: 12345", "App slug: my-app", "Private key: set"; no key text anywhere on the page. |
| TC-3.2 | negative | mock | Stubbed cancelled or refused provider return | 1. Open the stubbed cancelled return address. 2. Press "Back to Connections". | The error "GitHub was not connected" with "The install was cancelled or GitHub refused it. Nothing was changed.", a "Request ID:" line and "Back to Connections"; after step 2 the Connections page shows no new GitHub row. |

#### BR-4: Command starts a run with the repo connection's token

Not e2e: a run started from a comment, its token and its pod work need the full stack and a fake pod runs no such commands; proved by plugin unit tests and api and worker integration tests (spec ## Testing).

#### BR-5: Two projects use only their own connections

Not e2e: the per-project use of Apps needs the full stack; proved by plugin unit tests, worker poll and comment tests and per-connection webhook verification (spec ## Testing).

#### BR-6: Each section shows its own state

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-6.1 | state | mock | Scenario: no connected plugin | 1. Open Repository and board. | Both sections show their connect-first text ("Connect a repository plugin first.", "Connect a board plugin first.") with "Open Connections". |
| TC-6.2 | state | mock | Scenario: plugins connected, neither section set | 1. Open Repository and board. | Repository shows "No repository set. Runs cannot start."; Board shows "No board set. No tickets will be picked up."; each with its picker. |
| TC-6.3 | state | mock | Scenario: repository set, board not set | 1. Open Repository and board. | Repository shows plugin, account and repository with Change and Clear; Board shows "No board set. No tickets will be picked up."; trigger-mode rows show only in the Repository section. |
| TC-6.4 | state | mock | Scenario: board set, repository not set | 1. Open Repository and board. | Board shows its summary; Repository shows "No repository set. Runs cannot start."; trigger-mode rows only in the Board section. |
| TC-6.5 | state | mock | Scenario: one connection serves both sections | 1. Open Repository and board. | Both sections show the same plugin and account. |
| TC-6.6 | state | mock | Scenario: GitHub repository plus Jira board | 1. Open Repository and board. | Repository shows GitHub and its account and repository; Board shows Jira and its account and board. |
| TC-6.7 | state | mock | Scenario: both set, repository connection needs reconnect, board connection working | 1. Open Repository and board. | Repository shows needs reconnect; Board shows working. |
| TC-6.8 | state | mock | Scenario: board section in Webhook mode, hook not working | 1. Open Repository and board. | Board shows the "hook is not working" warning (see BR-41); the Repository section is unaffected. |

#### BR-7: Reconnect shows the new App

Not e2e: tokens minted after a reconnect and a pod keeping its token are worker behaviour; proved in the worker integration layer, with the api and web tests (spec ## Testing).

#### BR-8: Disconnect names the sections and clears them

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-8.1 | positive | mock | A connection serving only the repository; the board uses another connection; no run in progress | 1. Open the row menu, choose "Disconnect". 2. Read the dialog. 3. Press Disconnect to confirm. | Title "Disconnect GitHub?" with body "It serves this project's repository. It will be cleared."; after confirm the row leaves Connected; Repository and board shows the repository not set and the board unchanged. |
| TC-8.2 | positive | mock | A connection serving only the board | 1. Open its row menu, choose "Disconnect". 2. Confirm. | Body "It serves this project's board. It will be cleared."; after confirm the board is not set and the repository is unchanged. |
| TC-8.3 | positive | mock | One connection serving both sections | 1. Choose "Disconnect" on its row. 2. Confirm. | Body "It serves this project's repository and board. Both will be cleared."; both sections show not set afterwards. |
| TC-8.4 | positive | mock | A connection serving neither section ("Not used") | 1. Choose "Disconnect". 2. Confirm. | Body "It is not used by this project's repository or board."; after confirm the row is gone. |
| TC-8.5 | state | mock | A connection whose cleared section is in Webhook mode | 1. Choose "Disconnect". 2. Read the dialog. | The dialog also says "Agent Desk cannot remove old webhooks at the provider. Delete the old webhook in the provider's settings." |
| TC-8.6 | negative | mock | Disconnect dialog open | 1. Press Cancel. | The dialog closes; the row stays and sections are unchanged. |

#### BR-9: Key not matching the App means needs reconnect

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-9.1 | state | mock | A GitHub connection stubbed as needs reconnect serving the repository | 1. Open the Connections page. 2. Open Repository and board. | The row shows needs reconnect with a Reconnect action; the Repository section shows needs reconnect; no page text contains key material. |

#### BR-10: Resume after repo change is refused

Not e2e: resuming a stopped run after a repo change is decided in the worker and api; proved in the worker and api integration tests (spec ## Testing).

#### BR-11: No secret anywhere

Not e2e: the absence of a secret in logs, events, run output and audit has no screen; proved by redaction unit tests and api response and audit integration tests (spec ## Testing).

#### BR-12: No deployment App means needs reconnect

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-12.1 | state | mock | Connections stubbed: an old platform-App GitHub connection in needs reconnect, and a personal-access-token connection working | 1. Open the Connections page. | The platform-App row shows needs reconnect; the token row shows working; the sections served by the platform-App row show needs reconnect. |
| TC-12.2 | positive | mock | As TC-12.1 | 1. Choose Reconnect on the platform-App row. | The dialog opens on the GitHub App fields step with empty fields. |

#### BR-13: Install return for a project the user cannot administer

Not e2e: a refused install return needs a forged, replayed or cross-project signed state which a browser flow cannot produce; proved in `connections.int.test.ts` (spec ## Testing).

#### BR-14: Webhook verified with the connection's secret

Not e2e: bad-signature deliveries need crafted provider calls with no UI; proved in `webhooks.int.test.ts` (spec ## Testing).

#### BR-15: Provider with no App setup

Not e2e: a seam contract over the other plugins; proved by the plugin-sdk contract tests and the provider-agnostic project-connect test (spec ## Testing).

#### BR-16: Connection shows on this project only

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-16.1 | positive | mock | Project P1 admin on the Connections page; the stubbed form-connect answer returns a working connection with account `acme` | 1. In Available plugins press Connect on a form plugin card. 2. Fill the form fields. 3. Press Connect. | The row appears in Connected as working with account `acme`. |
| TC-16.2 | permission | mock | The same admin has no access to project P2 (stubbed 404 on P2's routes) | 1. Open P2's Connections address. | The not-found view; none of P1's connections shown. |

#### BR-17: Section pickers offer only the right type

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-17.1 | positive | mock | Project connections: a both-type plugin (GitHub), a board-only plugin (fake-board) | 1. Open Repository and board. 2. Open the "Connected plugin" select in Repository. 3. Close it, open the select in Board. | Repository offers GitHub only; Board offers GitHub and the board-only plugin. |
| TC-17.2 | negative | mock | Project connections: only a board-only plugin | 1. Open Repository and board. | Repository shows "Connect a repository plugin first." and no picker; Board offers the plugin. |

#### BR-18: Switch the board

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-18.1 | positive | mock | Board set to `acme/board-a`; a second board `acme/board-b` listed; stubbed PATCH succeeds | 1. In Board press Change. 2. Pick `acme/board-b`. 3. Press "Save board". | The Board section shows `acme/board-b` with its plugin and account. |
| TC-18.2 | positive | mock | Board set; a second connection with its own board list | 1. Press Change. 2. Pick the other plugin in "Connected plugin". 3. Pick a board. 4. Press "Save board". | The section shows the other plugin, account and board. |

#### BR-19: Switch the repository

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-19.1 | positive | mock | Repository set to `acme/api`; `acme/web` listed; stubbed PATCH succeeds | 1. In Repository press Change. 2. Pick `acme/web`. 3. Press "Save repository". | The Repository section shows `acme/web`. |

#### BR-20: Switch, Clear or Disconnect refused while runs are in progress

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-20.1 | negative | mock | Repository set; stubbed PATCH answers 409 with `runsInProgress` 2 | 1. Press Change, pick another repository, press "Save repository". | A Banner "2 runs are still in progress. Wait for them to finish or stop them, then try again." with "View runs in progress"; the picker stays open with the choice kept; the Save button is still enabled. |
| TC-20.2 | negative | mock | Board set; stubbed PATCH answers 409 with `runsInProgress` 1 | 1. Press Change, pick another board, press "Save board". | The Banner for 1 run in the Board section; the picker stays open. |
| TC-20.3 | negative | mock | Repository set; stubbed 409 | 1. Press Clear. 2. Press Clear in the confirm. | The Banner shows inside the confirm dialog; the dialog stays open; the section stays set. |
| TC-20.4 | negative | mock | A connection; stubbed DELETE answers 409 | 1. Choose "Disconnect". 2. Confirm. | The dialog stays open with the refusal Banner; the row stays; buttons enabled. |
| TC-20.5 | boundary | mock | Stubbed 409 first, then a 200 on the same action | 1. Trigger a refused switch. 2. Press Save again. | The second try succeeds and shows the new repository; the Banner is gone. |

#### BR-21: Disconnect clears only what it serves

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-21.1 | positive | mock | Repository on connection A, board on connection B, no run in progress | 1. On the Connections page choose "Disconnect" on B and confirm. 2. Open Repository and board. | Repository still shows its plugin, account and repository; Board shows not set ("No board set. No tickets will be picked up."). |
| TC-21.2 | positive | mock | A connection that serves a section and has no blocking run | 1. Choose "Disconnect" and confirm. | The disconnect is not refused for being in use. |

#### BR-22: New project opens on Repository and board with connect-first sections

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-22.1 | positive | mock | Org admin in the new-project wizard; no connections yet in the new project | 1. Open the wizard. 2. Enter a name. 3. Press the control that creates the project. | The wizard has no repository or board step; the browser lands on Repository and board; Repository says "Connect a repository plugin first." and Board says "Connect a board plugin first.", each with "Open Connections". |
| TC-22.2 | positive | mock | As TC-22.1 | 1. Press "Open Connections" in the Repository section. | The Connections page of the new project opens. |

#### BR-23: No org Connections entry

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-23.1 | negative | mock | Org admin | 1. Open org settings. 2. Look at the tabs and the side navigation, top bar, org switch and drawer. | The tabs are general, members, invitations, audit; no Connections entry appears anywhere. |
| TC-23.2 | negative | mock | Org admin | 1. Open the old address `/o/<org>/settings/connections`. | The not-found view. |

#### BR-24: Org owner or admin acts on any project

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-24.1 | permission | mock | Org admin fixture, not a member of the project | 1. Open the project's menu. 2. Open Connections, then Repository and board. | Both entries show; both pages show their content and actions (connect, Disconnect, Change, Clear). |
| TC-24.2 | permission | mock | Project admin of P1 | 1. Open P1's Connections page. 2. Open P2's Connections address. | P1 loads with its actions; P2 shows the not-found view. |

#### BR-25: Release copy step

Not e2e: the copy step has no UI surface; proved on real Postgres in integration tests (spec ## Testing).

#### BR-26: Provider-user mappings open from the connection

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-26.1 | positive | mock | Project admin; a working connection; provider users and mappings stubbed for that connection | 1. Open the row menu, choose "Provider users". | The page `/o/<org>/p/<project>/desk/connections/<connection>/people` opens; its crumb "Connections" points to the project Connections page; the list shows that connection's mappings. |
| TC-26.2 | positive | mock | Two connections, mappings stubbed per connection | 1. Add a mapping for a provider user on the first connection. 2. Press the crumb "Connections". 3. Open "Provider users" on the second connection. | The mapping shows on the first connection only; the second connection's list does not show it. |

#### BR-27: Token refresh failure on a run

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-27.1 | state | mock | A running run whose project's repository connection needs reconnect (stubbed health); project admin | 1. Open the run page. | The run stays shown as running; the notice "Git access needs reconnecting" says who can fix it (project admins) with an "Open Connections" link to the project Connections page. |
| TC-27.2 | permission | mock | Same run, viewer or member | 1. Open the run page. | Title "Git access needs reconnecting", body "The repository connection no longer works. Project admins can fix it. Ask an admin of this project to fix it."; no link. |
| TC-27.3 | state | mock | Same run, health stubbed as working after reconnect | 1. Reload the run page. | The notice is gone. |

#### BR-28: Key replaced mid-run

Not e2e: replacing a key under a run needs a real pod and worker; proved in `run.activities.int.test.ts` (spec ## Testing).

#### BR-29: Terminal attach after a connection change

Not e2e: terminal attach rules do not change; proved by the unchanged `terminal.int.test.ts` (spec ## Testing).

#### BR-30: Needs-reconnect side pauses polling

Not e2e: depends on poll cycles and cursor state over time; proved in `poll.int.test.ts` with time skipping (spec ## Testing).

#### BR-31: Board switch polls from the current state

Not e2e: depends on poll cycles and cursor state over time; proved in `poll.int.test.ts` (spec ## Testing).

#### BR-32: Webhook registered; old hooks not removed

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-32.1 | state | mock | A section in Webhook mode | 1. Open Repository and board. | The webhook row shows the help line "Agent Desk cannot remove old webhooks at the provider. Delete the old webhook in the provider's settings." |
| TC-32.2 | state | mock | A connection serving a Webhook-mode section | 1. Choose "Disconnect" on its row. | The confirm includes the same webhook note. |
| TC-32.3 | negative | mock | A connection serving only polling sections | 1. Choose "Disconnect". | The confirm has no webhook note. |

#### BR-33: Delivery to a retired route

Not e2e: deliveries to retired connection routes need crafted provider calls with no UI; proved in `webhooks.int.test.ts` (spec ## Testing).

#### BR-34: Result comment and PR link

Not e2e: outbound comments are provider calls; proved in worker and api integration tests against the fake provider's call log (spec ## Testing).

#### BR-35: Own-bot comments

Not e2e: bot-authored comments are provider calls; proved in core intake and run-owner integration tests (spec ## Testing).

#### BR-36: No people mapped yet

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-36.1 | state | mock | A new connection with no mappings serving the repository | 1. Open the Connections page. 2. Open Repository and board. | The connection row and the section using it say "No people mapped yet". |
| TC-36.2 | negative | mock | A connection with at least one mapping | 1. Open the Connections page. | "No people mapped yet" does not show on the row. |

#### BR-37: Project audit

Not e2e: audit entry content and placement are asserted on rows; proved in `audit.int.test.ts` and `audit-changes.int.test.ts` (spec ## Testing).

#### BR-38: Finished runs keep their links

Not e2e: links of earlier runs are data on run rows; proved in api integration tests (spec ## Testing).

#### BR-39: Switch versus run creation

Not e2e: the race cannot be timed in a browser; proved by two parallel calls in `projects.int.test.ts` (spec ## Testing).

#### BR-40: Re-register at worker boot

Not e2e: automatic re-register after the copy is covered by the worker boot test (spec ## Testing).

#### BR-41: Webhook pending or not working

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-41.1 | state | mock | Board section in Webhook mode, registration pending | 1. Open Repository and board. | A neutral Banner "Setting up the webhook"; no warning. |
| TC-41.2 | state | mock | Board section in Webhook mode, not registered, reason `GitHub refused the hook` stubbed | 1. Open Repository and board. | Title "GitHub: hook is not working", body "Comments on this board do not start runs." followed by the reason, with "Register again" and "Switch to polling". |
| TC-41.3 | positive | mock | As TC-41.2, the stubbed re-register accepts | 1. Press "Register again". | The warning is gone. |
| TC-41.4 | negative | mock | As TC-41.2, the stubbed re-register refuses with a reason | 1. Press "Register again". | The warning stays and shows the reason given. |
| TC-41.5 | positive | mock | As TC-41.2 | 1. Press "Switch to polling". | The section shows polling mode and the warning is gone. |

#### BR-42: Repository and no board

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-42.1 | state | mock | Repository set and working, board not set; admin | 1. Open Repository and board. 2. Open the project's Runs page. | Board says "No board set. No tickets will be picked up."; the Repository section is set; the Runs page shows the no-board notice with "Open Connections". |
| TC-42.2 | permission | mock | As TC-42.1, viewer | 1. Open the Runs page. | The no-board notice with "Ask an admin of this project to fix it." and no "Open Connections". |

#### BR-43: Board and no repository

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-43.1 | state | mock | Board set and working, repository not set | 1. Open Repository and board. | Repository says "No repository set. Runs cannot start."; Board shows its summary. |
| TC-43.2 | negative | mock | As TC-43.1; stubbed run creation answers 409 "no repository connected" | 1. Try to start a run with the run-creation control. | A Banner "no repository connected"; for a project admin it has "Open Connections", for a member it does not. |
| TC-43.3 | state | mock | As TC-43.1, admin | 1. Open the Runs page. | The no-repository notice with "Open Connections". |

#### BR-44: Different providers per section

Not e2e: a run from a Jira command, its PR and its result comment need the full stack; proved by integration tests; the mixed display is TC-6.6 (spec ## Testing).

#### BR-45: One connection for both sections

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-45.1 | state | mock | One GitHub connection serving both sections | 1. Open Repository and board. 2. Open the Connections page. | Both sections show the same plugin and account; the row says "Used for:" "Repository and board". |
| TC-45.2 | positive | mock | As TC-45.1, no run in progress | 1. Choose "Disconnect" and confirm. 2. Open Repository and board. | Both sections show not set. |

#### BR-46: Only the side that needs reconnect is affected

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-46.1 | state | mock | Repository connection working, board connection needs reconnect | 1. Open Repository and board. | Repository shows working; Board shows needs reconnect. |
| TC-46.2 | state | mock | Repository connection needs reconnect, board working | 1. Open Repository and board. | Repository shows needs reconnect; Board shows working. |

#### BR-47: Connecting an empty side while runs are active

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-47.1 | positive | mock | Repository set; board not set; the project has active runs stubbed; PATCH for an empty side succeeds | 1. In Board pick a plugin and a board. 2. Press "Save board". | The Board section shows the new board; no refusal Banner. |

#### BR-48: Clear a section

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-48.1 | positive | mock | Both sections set on different connections, no run in progress | 1. In Board press Clear. 2. Read the confirm. 3. Press Clear. | Confirm title "Clear the board?" with "The connection stays on Connections."; Board shows not set; Repository stays set; the board's trigger-mode row is gone. |
| TC-48.2 | positive | mock | As TC-48.1 | 1. In Repository press Clear and confirm. | Confirm title "Clear the repository?"; Repository shows not set. |
| TC-48.3 | state | mock | After TC-48.1 | 1. Open the Connections page. | The board connection stays and shows "Used for:" "Not used". |
| TC-48.4 | positive | mock | After TC-48.1 | 1. In Board pick the same plugin and a board. 2. Press "Save board". | The board is set again without entering credentials. |
| TC-48.5 | negative | mock | Stubbed 409 | 1. Press Clear and confirm. | The refusal Banner shows as in TC-20.3. |
| TC-48.6 | negative | mock | Clear confirm open | 1. Press Cancel. | The dialog closes and the section stays set. |

#### BR-49: Connections page contents

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-49.1 | positive | mock | Connections stubbed: one serving Repository, one Board, one both, one not used; providers of types both, repository only, board only | 1. Open the Connections page. | Connected lists each with plugin, account, state and "Used for:" "Repository", "Board", "Repository and board" and "Not used"; Available plugins lists each plugin with chips "Repository" and/or "Board"; the meta reads "Plugins this project is connected to. Pick the repository and board from them on Repository and board." |
| TC-49.2 | state | mock | No connections | 1. Open the Connections page. | "No plugins connected yet" and "Connect a plugin below. Then pick this project's repository and board." |
| TC-49.3 | state | mock | Connections list pending, then failing | 1. Open the page while the list is pending. 2. Repeat with the list failing. | A loading state, then an error state with a way to retry. |
| TC-49.4 | state | mock | A connection stubbed unavailable | 1. Open the page. | The row shows the state "Unavailable" and "GitHub did not answer. Agent Desk will check again." |

#### BR-50: Connect-first text

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-50.1 | positive | mock | No repository-type connection | 1. Open Repository and board. 2. Press "Open Connections" in Repository. | "Connect a repository plugin first." with no picker; the Connections page opens. |
| TC-50.2 | positive | mock | No board-type connection | 1. Open Repository and board. | Board says "Connect a board plugin first." with "Open Connections" and no picker. |

#### BR-51: Set the repository

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-51.1 | positive | mock | A working GitHub connection; repository not set; its list holds `acme/api` | 1. In Repository pick "Connected plugin" GitHub. 2. Pick `acme/api` from the list. 3. Press "Save repository". | The section shows plugin, account and `acme/api` with Change and Clear. |
| TC-51.2 | state | mock | Repository list pending, then failing, then empty | 1. Pick the plugin in each case. | A loading state; an error state; "No repositories found" with "This plugin has no repository this project can use. Check what the connection can access, then try again." |
| TC-51.3 | negative | mock | Repository not set | 1. Pick the plugin and no repository. | "Save repository" stays off. |

#### BR-52: Set the board

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-52.1 | positive | mock | A working connection with a board list holding `acme/board-a`; board not set | 1. In Board pick the plugin. 2. Pick `acme/board-a`. 3. Press "Save board". | The section shows plugin, account and `acme/board-a`. |
| TC-52.2 | state | mock | Board list empty | 1. Pick the plugin. | "No boards found" with the same hint. |

#### BR-53: Changing the plugin empties the choice

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-53.1 | negative | mock | Two connections with different repository lists; the first plugin and one repository picked | 1. Change "Connected plugin" to the second. | The chosen repository is cleared; the old list is gone, the second's list shows; "Save repository" is off. |
| TC-53.2 | positive | mock | As TC-53.1 | 1. After the change pick a repository from the new list. | "Save repository" is on. |
| TC-53.3 | negative | mock | Board section, same setup | 1. Change the plugin in Board. | The board choice is cleared and "Save board" is off. |

#### BR-54: Member or viewer sees no-access

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-54.1 | permission | mock | Member; stubbed 403 on the connection routes | 1. Open the Connections address. | "You don't have access" and none of the page content; no connection data shown. |
| TC-54.2 | permission | mock | Member | 1. Open the Repository and board address. | "You don't have access" and none of the content. |
| TC-54.3 | permission | mock | Viewer | 1. Open each of the two addresses. | "You don't have access" on both. |
| TC-54.4 | permission | mock | Admin of another project (stubbed 404) | 1. Open the project's Connections address. | The not-found view. |
| TC-54.5 | permission | mock | Project admin | 1. Open both addresses. | Both pages show their content. |

#### BR-55: Menu entries by role

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-55.1 | permission | mock | Member | 1. Open the project menu. | Neither "Connections" nor "Repository and board". |
| TC-55.2 | permission | mock | Viewer | 1. Open the project menu. | Neither entry. |
| TC-55.3 | permission | mock | Project owner, project admin, org owner, org admin (one case each) | 1. Open the project menu. | Both entries, "Connections" just before "Repository and board" in the Configure group. |

#### BR-56: Same plugin account again

Not e2e: whether a second connect makes a new row is decided on the server; a stub would only echo it; proved in the connections api integration test (spec ## Testing).

#### BR-57: Notices for member and viewer versus admin

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-57.1 | permission | mock | Repository needs reconnect; member | 1. Open the Runs page. | The notice text with "Ask an admin of this project to fix it."; no "Open Connections"; Check now still shows where it shows today. |
| TC-57.2 | permission | mock | Same, viewer | 1. Open the Runs page. | Same text, no link. |
| TC-57.3 | permission | mock | Same, project admin | 1. Open the Runs page. 2. Press "Open Connections". | The notice has "Open Connections"; it opens the project Connections page. |
| TC-57.4 | permission | mock | Repository needs reconnect on a run page; member | 1. Open a run page. | The run-page notice has no link. |

#### BR-58: Status text without links for member and viewer

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-58.1 | permission | mock | Viewer; projects, one with a repository and one with none | 1. Open the project list. | The repository and connection status text shows; the row with no repository shows "No repository connected" with no "Connect" link; no link into either page. |
| TC-58.2 | permission | mock | Same, project admin of the project with no repository | 1. Open the project list. | The row shows "No repository connected" with a "Connect" link to the project's Connections page. |
| TC-58.3 | permission | mock | Viewer | 1. Open the project switcher, the shell repo line and a run header. | Status text shows; none links to Connections or Repository and board. |

### Open questions

- Q1 (BR-27, TC-27.1): the spec's UI copy gives the member and viewer text of "Git access needs reconnecting" but no board shows the admin variant. Until answered, the case asserts the title, that project admins are named as who can fix it, and an "Open Connections" link to the project Connections page.
- Q2 (BR-43, TC-43.2): the exact wording of the run-creation 409 Banner is not stated beyond "no repository connected". Until answered, the case asserts that text and the admin-only "Open Connections" link.
- Q3 (BR-2, TC-2.2, TC-2.5, TC-2.6): no source gives the wording of the missing App ID, missing slug or oversized-file field errors. Until answered, those cases assert only that a field error shows on the named field.
- Q4 (BR-9, BR-12, BR-46): the on-screen label for the "needs reconnect" state is not quoted by a source. Until answered, the cases assert the state described in the rule and a Reconnect action.
