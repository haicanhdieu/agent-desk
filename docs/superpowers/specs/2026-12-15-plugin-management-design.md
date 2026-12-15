<!-- dev-plan: kind=spec id=plugin-management rev=3 hash=221ea37be8a8 source=issue#515 -->
# Plugin management design

Status: draft. Sensitive paths: migrations, RLS and `withOrg`, access permissions and roles (`access.ts`), authz, auth and login code, plugin and connection code, run start (run Job path).
Source: issue #515

## Summary

Agent implementations (Claude, Codex, OpenCode) become standalone plugin packages, like connector plugins, and core stops binding to any single agent. A Plugin Management page for platform admins and one for org admins control which agent and connector plugins are available, in the order Platform Admin, Organization Admin, Project Admin. A plugin with no platform setting takes its default from one operator env switch; with no org setting it is enabled when the platform allows it.
GitHub and GitLab login move out of the connector packages into their own packages, and OIDC special cases leave core and api, with no visible change to sign-in. Every plugin folder and package is renamed to one rule, `plugins/<name>-<kind>`, with kinds agent, scm, tracker and login; plugin ids do not change.

## Business rules

Confirmed by the human at planning time.

### Goal

A platform admin, then an org admin, controls which agent and connector plugins exist for orgs and for projects, with a default set by the operator. A project admin sees and can use only what is enabled at both levels above.

### Actors

| Actor | May do |
| ----- | ------ |
| Platform admin | Opens Platform Admin, then Plugins; lists all agent and connector plugins; enables or disables each. |
| Org owner/admin | Opens Organization settings, then Plugins; lists only platform-enabled plugins; enables or disables each for their org. |
| Project admin | Sees only org-enabled agents and connectors in project Agents and Connections. Cannot enable or configure others. Has no Plugins page. |
| Member, viewer, non-admin org user | No Plugins page, no toggles. The API answers 403. |
| Infra operator | Sets the default for plugins with no platform setting through env, not through any screen. |
| Outside party (ticket source, SCM webhook sender) | Its webhooks for a disabled connector plugin are refused with 404 and create no run (BR-15). A disabled agent plugin makes new runs end failed (BR-15). |

### Rules

Surface: UI (two new pages and two changed project pages are what people see; the API serves them).

| Id    | Category           | Rule |
| ----- | ------------------ | ---- |
| BR-1  | permission         | When a platform admin opens Platform Admin, they see a "Plugins" entry → it opens the Plugin Management page. |
| BR-2  | permission         | When a user who is not a platform admin opens the platform Plugins page or calls its API, they get access denied (403) and see no plugin or setting. |
| BR-3  | display            | When a platform admin opens the page, they see every installed agent and connector plugin, grouped as Agents and Connectors, each with name, type and Enabled/Disabled → login methods are not listed. |
| BR-4  | state              | When a platform admin disables a plugin, the row shows Disabled after a reload, and the plugin leaves every org's Plugins list and every project's choices. |
| BR-5  | state              | When a platform admin enables a plugin, the row shows Enabled after a reload, and the plugin returns to org lists. An org that had disabled it before still has it disabled (BR-11). |
| BR-6  | default            | When the operator has not set the env switch, or set it to true, and a plugin has no platform setting, the platform page shows it Enabled and orgs can use it. |
| BR-7  | default            | When the operator set the env switch to false, a plugin with no platform setting shows Disabled on the platform page and is hidden from orgs, until a platform admin enables it. |
| BR-8  | default            | When a platform admin has saved a setting for a plugin, the env switch no longer affects that plugin. |
| BR-9  | permission         | When an org owner or admin opens Organization settings, they see a "Plugins" entry → it opens the org Plugin Management page. A member or viewer sees no entry, and the URL and API answer 403. |
| BR-10 | display            | When an org admin opens the page, they see only plugins enabled at the platform, each Enabled or Disabled for the org → a platform-disabled plugin is absent. |
| BR-11 | default            | When a plugin has no org setting and the platform allows it, the org page shows it Enabled and projects can use it. |
| BR-12 | state              | When an org admin disables a plugin, it shows Disabled after a reload and leaves the choices of every project in that org only. Other orgs are unchanged. |
| BR-13 | state              | When an org admin enables a plugin that the platform allows, projects in that org can choose it again. |
| BR-14 | permission         | When an org admin or any caller tries to enable a plugin the platform has disabled, the request is refused with 404 and nothing changes. |
| BR-15 | error              | When a new run would start on an agent plugin that is disabled at the platform or org (ticket, comment or manual start), the run is created and ends failed, showing a reason that names the plugin as disabled (code `plugin_disabled`) → the run page and list show Failed with that reason. When a webhook arrives for a connector plugin that is disabled, it is refused as for a removed plugin (404 "Unknown provider"): no run is created and nothing is recorded, and setup, connect or edit on a disabled connector is refused (409 `plugin_unavailable`). |
| BR-16 | state              | When a plugin is disabled while a run on it is in progress, the run keeps working to its end with no interruption. |
| BR-17 | state              | When a paused or stopped run is resumed or reopened after its plugin was disabled, the resume works, because the session already exists. |
| BR-18 | display            | When a plugin is disabled, existing runs, transcripts, usage, agent configs and connections stay readable, and the existing agent or connection row shows "Unavailable". |
| BR-19 | conditional-display | When a project admin opens Agents or Connections, the add choices list only agents and connectors enabled at both platform and org. If none is enabled, they see an empty message. |
| BR-20 | validation         | When a project admin or API caller tries to create, edit or reconnect an agent or connection on a disabled plugin, it is refused (409) and nothing is saved. The row stays viewable. |
| BR-21 | state              | When a plugin is re-enabled at both levels, its existing unavailable agents and connections work again with their saved configuration, with no re-entry of secrets. |
| BR-22 | audit              | When a platform or org admin enables or disables a plugin, the Platform audit page (platform toggle) or the Org audit page (org toggle) shows an entry with actor, plugin and new state, and no secret values. |
| BR-23 | compat             | When people sign in after the login refactor, they see the same login page, buttons, errors and redirect as before, for every existing login method. |
| BR-24 | compat             | When a platform admin uses Login methods after the refactor, the page, plugin choices, fields, guidance and callback URLs are unchanged. Existing methods keep working with their saved secrets, and the login plugin ids are unchanged. |
| BR-25 | error              | When the Plugins list fails to load, the admin sees an error with Retry; while loading they see a loading state; a failed toggle shows an error and the row keeps its old state. |
| BR-26 | isolation          | When an admin of org A uses the org Plugins page or API, they never see or change org B's settings. |

### Not observable

- Agent code moves to standalone plugin packages with a separate AgentPackage and manifest in the same registry. No user sees the move. Its effect is covered by BR-3, BR-19 and BR-20, and behaviour is unchanged for existing agents.
- GitHub and GitLab login split into their own packages, and OIDC special cases leave core and the api. Effect covered by BR-23 and BR-24.
- Effective availability is the platform setting AND the org setting, and a platform re-enable restores the org's own saved state. Effect covered by BR-5 and BR-11.
- Where the settings are stored, the sparse rows, and the worker's start-time check. Effect covered by BR-15 to BR-17.

### States

- A plugin at platform level: enabled or disabled, by an explicit platform toggle, or by the env default when no row exists. Allowed moves in both directions, by a platform admin only.
- A plugin at org level: enabled or disabled, only while the platform allows it. Allowed moves in both directions, by an org owner/admin only. Forbidden: enabling when the platform disabled it (BR-14).
- A new run on a disabled agent plugin: created, then failed (BR-15). A webhook for a disabled connector plugin: refused, no run (BR-15). Forbidden: any new run executing on a disabled plugin.
- A run in progress, or a resumed or reopened session, is not interrupted by a disable (BR-16, BR-17).

### Limits and validation

- Plugin id: must be an installed plugin. An unknown id answers 404.
- Enabled: a boolean. There is no free text.
- Env switch: `PLUGINS_DEFAULT_ENABLED=true|false`, unset means enabled, applies only where the platform has no setting.

### Edge cases

- Platform disables while an org setting exists: the org setting is kept and hidden, and applies again on re-enable.
- Concurrent toggles: the last write wins, and there is no partial state.
- A plugin removed from the deployment list: not listed, and existing items show "Unavailable".
- The only or default agent's plugin is disabled: it stays readable and as the default, and new runs fail visibly (BR-15). No auto-switch.
- A rule naming an agent whose plugin is disabled: it stays visible, and a run from it fails (BR-15).
- A retry or double click of the same toggle: idempotent, same final state.
- Env set to false on an existing deployment: plugins with no row become Disabled, as the operator asked. This is a one-time operator impact (see compatibility below).

### Tenancy and permission

- Org settings are scoped by org through `withOrg`, and the org comes from the session, never the body.
- Platform settings are global, readable and writable only through platform routes (platform-admin table).
- Org admin of org A: no read or write on org B.
- Project admin: no read or write on either settings level. The project pickers read only the effective list for their own org.
- The effective list never reveals to an org which plugins other orgs have, or the platform-disabled ones.

### Lifecycle, compatibility and side effects

- Create and change: a setting row appears on the first explicit toggle, and no row means the default.
- Delete or retention: the setting stays until changed. Org deletion removes its rows.
- Audit: every toggle is recorded (BR-22).
- Existing records: agents, connections, rules and runs are never deleted or edited by a disable (BR-18).
- With no env value set, behaviour equals today: all plugins enabled for everyone, with no migration of data needed.
- Setting the env switch to false disables every plugin lacking a platform setting. Admins must enable the ones they want.
- `PROVIDER_PLUGINS` stays the deployment install list, and the platform toggle works inside it.
- Login plugin ids, login method rows and the sign-in experience are unchanged (BR-23, BR-24).
- Side effects: choices appear or disappear on the project Agents and Connections pages; existing items show "Unavailable"; new runs on a disabled agent plugin end as failed with a reason, and webhooks for a disabled connector are refused (404) with no run and no trace; audit entries appear on the Platform and Org audit pages. No notification, ticket comment or SSE event is added. Whether the failed run posts its usual failure comment follows existing run-failure behaviour.

### Out of scope

- Per-project plugin settings: not stated, none added.
- Unifying login discovery with agent and connector discovery: the human put it out of scope. Login keeps its own registry and `platform_login_methods` enablement.

## Architecture

Confirmed by the human at planning time.

### Overview

```mermaid
flowchart LR
    subgraph web_l["apps/web"]
        PP["Platform Plugins page"]:::new
        OP["Org Plugins page"]:::new
        PK["Project agent and connector pickers"]:::changed
    end
    subgraph api_l["apps/api"]
        PC["plugins module (controllers, service)"]:::new
        AG["agents, connections, runs, skills services"]:::changed
    end
    subgraph worker_l["apps/worker"]
        RS["run-start activity"]:::changed
    end
    subgraph core_l["packages/core"]
        AV["PluginAvailability"]:::new
        AR["AgentRegistry"]:::new
        PR["provider registry and host"]:::changed
        LR["LoginRegistry"]:::changed
    end
    subgraph sdk_l["packages/plugin-sdk"]
        SDK["AgentPackage contract 2.6.0"]:::new
    end
    subgraph plugins_l["plugins/*"]
        AP["claude-agent, codex-agent, opencode-agent"]:::new
        LP["github-login, gitlab-login"]:::new
    end
    subgraph data_l["Postgres"]
        PS[("platform_plugin_settings")]:::new
        OS[("org_plugin_settings")]:::new
    end
    PP -->|"PATCH platform plugin"| PC
    OP -->|"PATCH org plugin"| PC
    PK -->|"GET effective plugins"| PC
    PC --> AV
    AG --> AV
    RS -->|"read availability"| AV
    AV -->|"platform row"| PS
    AV -->|"org row via withOrg"| OS
    AR --> SDK
    AP --> SDK
    LP --> SDK
    AR -->|"create runtime"| AP
    LR -->|"create"| LP
    classDef new fill:#d6f5d6,stroke:#2d7a2d
    classDef changed fill:#fff3cd,stroke:#a07800
```

Parts and flow, by layer:

- `packages/plugin-sdk`: new `AgentPackage`, `AgentManifest` and `AgentRuntime` contract in `packages/plugin-sdk/src/agent.ts`. `CONTRACT_VERSION` 2.5.0 to 2.6.0 (additive: the agent contract and an optional `allowInsecureHttp` in the login `create` deps). Agent plugins `plugins/{claude,codex,opencode}-agent` import only `@agentdesk/plugin-sdk`, zod and Node built-ins, and use `PluginDeps.fetch` (guarded).
- `AgentManifest`: id (ProviderIdSchema), contractVersion, displayName, logo, capabilities (label, credentialTypes, baseUrl rule, modelHelp, supportsMaxTurns, credentialOptional, modelOptional, builtinModels, effortLevels), optional pricing provider, secretShapes. `AgentRuntime`: credentialEnv, launchEnv, listModels, checkConnection (the current `AgentAdapter` as plain data with an SDK-owned credential-type enum). The capability plugin id is `<id>-agent`.
- `packages/core`: `AgentRegistry` (`packages/core/src/agents/registry.ts`) with get(id) and list(), the same major check and warn-and-skip as the provider registry, built from the same `PROVIDER_PLUGINS` list. One shared check `assertKnownPluginIds` (`packages/core/src/plugins/ids.ts`) validates the list against provider and agent ids together; an unknown id stops boot; ids are unique across both. `builtin.ts` adds `BUILTIN_AGENT_PACKAGES` and stays the only place importing plugin packages. Removed: `packages/core/src/adapters/agents/*`, `agentAdapterFor`, the contracts `AgentKind` enum, `AGENT_KIND_CAPABILITIES`, `isEffortSupported`. `pricingProviders()` reads manifests.
- `packages/contracts`: `AgentDto.provider` and run `agentKind` become a `ProviderId` string (value set at runtime). New `AgentPluginDto` (manifest capability data for web). New plugin schemas and routes. No DB change for the kind: `agents.provider` is already free text.
- Availability: `packages/core/src/plugins/availability.ts` has the pure rule `effective = (platform ?? PLUGINS_DEFAULT_ENABLED) AND (org ?? true)` and a db-backed `PluginAvailability` (reads both tables; the org row under `withOrg`). No cache. An org row is kept when the platform disables the plugin and is honoured again when the platform re-enables it.
- Hard disable (exact behaviour):
  - Agent plugin: agent create, update, test and models refuse with 409 `plugin_unavailable`. A new run that reaches run start is created, and the worker run-start activity (which reads availability) fails it with failure code `plugin_disabled`, naming the plugin. Resume of a paused or stopped run and all history reads are never blocked.
  - Connector plugin, webhook intake: a disabled connector is treated exactly as a removed plugin today (`apps/api/src/intake/webhooks.controller.ts` `webhookPart`): 404 "Unknown provider", no inbound-event row, no run, no trace. Platform-disabled: the plugin host registry view hides it, so the 404 is the first step. Org-disabled: the org is known only once the connection is resolved, so the same 404 is answered at that point, before any side effect. No signature-free path creates a failed run.
  - Connector plugin, other intake: ticket-source polling and comment intake for a disabled connector start no run (skipped before `processTicketEvent`, no trace).
  - Connector plugin, setup, connect and edit actions (connection connect, reconnect, project connection edit) refuse with 409 `plugin_unavailable`. An existing connection shows Unavailable (plugin host `bind` answers "unavailable" like a removed plugin, ADR-0105).
  - No workflow change, no replay impact.
- `apps/api`: new `apps/api/src/plugins/` module (thin controllers, a service) serving platform, org and project routes. web depends on contracts only and reads capabilities from the plugin routes. The unit of enablement is the plugin id (`github`, `claude`): disabling `github` turns off code, board and directory together.
- Login refactor (separate `LoginRegistry`, always on): `plugins/github-login` and `plugins/gitlab-login` hold `githubLogin` and `gitlabLogin` (ids stay `github` and `gitlab`, a separate namespace from provider ids). `plugins/github-scm` and `plugins/gitlab-scm` (renamed, see Naming below) stop exporting a login. The `oidcLoginAllowingHttp` and `builtinLoginPackages()` identity swap is deleted; `create(deps)` gets the generic optional `allowInsecureHttp`, which `plugins/oidc-login` reads and the registry passes (set only by dev login). `seed-dev-admin.ts` uses `DEV_ISSUER_LOGIN_PLUGIN_ID` exported from core `builtin.ts` (derived from the oidc package's manifest id). OIDC-named gates and codes are renamed (see Other decisions).

### Data model

Migration: 0074 `plugin_settings` (creates both tables), 0075 `plugin_setting_permissions` and 0076 `run_failure_code_plugin_disabled` (see below). Applied migrations are never edited. No backfill: no row means the env default. Login split: no schema change (`platform_login_methods.plugin_id`, slugs and callback URLs are unchanged).

```mermaid
erDiagram
    PLATFORM_PLUGIN_SETTINGS {
        text plugin_id PK
        boolean enabled
    }
    ORG_PLUGIN_SETTINGS {
        uuid org_id PK
        text plugin_id PK
        boolean enabled
    }
    ORGS ||--o{ ORG_PLUGIN_SETTINGS : "has settings (new)"
    PLATFORM_PLUGIN_SETTINGS ||--o{ ORG_PLUGIN_SETTINGS : "same plugin_id, no FK (new)"
    ORGS ||--o{ AGENTS : "owns"
    RUNS }o--|| AGENTS : "uses"
```

#### platform_plugin_settings (new; scope: platform)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| plugin_id | text | no | none | primary | added | provider or agent plugin id; check matches ProviderId pattern |
| enabled | boolean | no | none | none | added | explicit setting |
| updated_at | timestamptz | no | now | none | added | |
| updated_by | text | yes | none | none | added | platform admin user id |

RLS: none. No `org_id`; DML grant to `agentdesk_app`, like `platform_login_methods` and `platform_prompt_templates`. Reached only through the platform path.

#### org_plugin_settings (new; scope: org)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| org_id | uuid | no | none | primary (org_id, plugin_id) | added | RLS column |
| plugin_id | text | no | none | primary (org_id, plugin_id) | added | check as above |
| enabled | boolean | no | none | none | added | |
| updated_at | timestamptz | no | now | none | added | |
| updated_by | text | yes | none | none | added | user id |

RLS: forced RLS via `orgPolicy()`; every access through `withOrg`.

#### role_template_permissions and org built-in roles (changed; scope: org)

Migration 0075 `plugin_setting_permissions`: a hand-written data migration, run as `agentdesk_owner`, idempotent, `on conflict do nothing`. It seeds `plugin-setting:read` and `plugin-setting:update` (condition `any`) for the `owner` and `admin` templates in `role_template_permissions` and into every existing org's built-in `owner` and `admin` roles (same shape as 0053). Both permissions are added to `ORG_LEVEL` in `packages/contracts/src/access.ts`.

RLS: unchanged.

#### runs failure code (changed; scope: org)

Migration 0076 `run_failure_code_plugin_disabled`: drops and re-adds `runs_failure_code_check` to include `plugin_disabled` (shape of 0054, `NOT VALID` then `VALIDATE`).

RLS: unchanged.

### API

Every route has a `routeAccess` entry; the tenant comes from the session; errors are problem+json. The plugin lists are small fixed catalogs returned as arrays (precedent: `GET /api/platform/login-plugins`).

| Method | Path | Who may call it | Request | Response | Contract |
| ------ | ---- | --------------- | ------- | -------- | -------- |
| GET | `/api/platform/plugins` | `platform-setting:read` (platform); 403 if not a platform admin | none | `PluginSettingDto[]` | `routes.platformPlugins` |
| PATCH | `/api/platform/plugins/:pluginId` | `platform-setting:update` (platform); 403; 404 id not installed | `UpdatePluginSettingRequest` `{ enabled }` | `PluginSettingDto` | `routes.platformPlugins` |
| GET | `/api/orgs/:orgId/plugins` | `plugin-setting:read` (org); 403; 404 other org | none | `OrgPluginSettingDto[]`, only platform-enabled plugins | `routes.orgPlugins` |
| PATCH | `/api/orgs/:orgId/plugins/:pluginId` | `plugin-setting:update` (org); 403; 404 other org, unknown id or platform-disabled id | `UpdatePluginSettingRequest` | `OrgPluginSettingDto` | `routes.orgPlugins` |
| GET | `/api/projects/:projectId/plugins` | `project:read` (project); 403; 404 out of scope | none | `AvailablePluginsDto` `{ connectors: ProviderDto[], agents: AgentPluginDto[] }`, effective for the org | `routes.projectPlugins` |
| GET | `/api/orgs/:orgId/available-plugins` | `project:create` (org); 403; 404 other org | none | `AvailablePluginsDto` (project wizard) | `routes.orgPlugins` |

DTOs (new `packages/contracts/src/schemas/plugins.ts`): `PluginKind` = `agent | connector`. `PluginSettingDto` = `{ id, kind, displayName, logo, enabled, explicit }`, where `enabled` is the effective platform state and `explicit: boolean` is true when a platform row exists (false means the env default applies). `OrgPluginSettingDto` = the same fields, where `enabled` is the org's effective state and `explicit` is true when an org row exists. `UpdatePluginSettingRequest` = `{ enabled: boolean }`.

Existing routes changed: agents create, update, test and models, and connection connect, reconnect and edit, return 409 `plugin_unavailable` for a disabled provider (checked server-side, not only hidden in the UI). `GET /api/providers` stays (user scope) and is no longer used by web for choices. The AuditInterceptor writes the platform audit entry for a platform toggle and the org audit entry for an org toggle (no secrets). No WebSocket. No webhook route changes: a disabled connector's webhook answers 404 "Unknown provider" with no side effect (see Hard disable above).

Naming: every path follows `docs/conventions/backend.md` §12 (plural nouns, hyphenated, `:pluginId`, org-admin family `/api/orgs/:orgId/...`, toggle as `PATCH`, filters in the query).

### Folder structure

```text
packages/plugin-sdk/
└── src/
    ├── agent.ts                    # A  AgentManifest, AgentPackage, AgentRuntime, defineAgentPackage, agentPluginId
    ├── index.ts                    # M  exports
    ├── version.ts                  # M  CONTRACT_VERSION 2.6.0
    ├── plugins.ts                  # M  exports
    ├── login.ts                    # M  allowInsecureHttp in login create deps
    └── testkit/
        ├── agent.ts                # A  agent contract test suite (like testkit/login.ts)
        └── index.ts                # M  export the agent suite

plugins/
├── claude-agent/                   # A  package.json, tsconfig.json, vitest.config.ts, src/{index,manifest}.ts, adapter + models files, test/contract.test.ts, adapter tests
├── codex-agent/                    # A  same shape
├── opencode-agent/                 # A  same shape
├── github-login/                   # A  package.json, tsconfig.json, vitest.config.ts, src/{index,login}.ts, tests
├── gitlab-login/                   # A  same shape
├── github-scm/                     # R  plugins/github → plugins/github-scm (package @agentdesk/plugin-github-scm)
│   └── src/
│       ├── login.ts                # D  (and its tests; moves to github-login)
│       └── index.ts                # M  no login export
├── gitlab-scm/                     # R  plugins/gitlab → plugins/gitlab-scm (package @agentdesk/plugin-gitlab-scm)
│   └── src/
│       ├── login.ts                # D  (and its tests; moves to gitlab-login)
│       └── index.ts                # M  no login export
├── jira-tracker/                   # R  plugins/jira → plugins/jira-tracker (package @agentdesk/plugin-jira-tracker)
├── trello-tracker/                 # R  plugins/trello → plugins/trello-tracker (package @agentdesk/plugin-trello-tracker)
├── fake-scm/                       # R  plugins/fake → plugins/fake-scm (package @agentdesk/plugin-fake-scm, exports . and ./dev; holds the `fake` and `fake-board` packages)
├── google-login/                   # R  plugins/google → plugins/google-login (package @agentdesk/plugin-google-login)
├── keycloak-login/                 # R  plugins/keycloak → plugins/keycloak-login (package @agentdesk/plugin-keycloak-login)
└── oidc-login/                     # R  plugins/oidc → plugins/oidc-login (package @agentdesk/plugin-oidc-login)
    └── src/
        ├── index.ts                # M  remove the http variant
        └── login.ts                # M  read allowInsecureHttp

packages/core/
├── src/
│   ├── adapters/agents/            # D  all files (claude, codex, opencode, models-http move to plugins/*)
│   ├── adapters/types.ts           # M  if it references the removed code
│   ├── adapters/project.ts         # M  if it references the removed code
│   ├── agents/registry.ts          # A  AgentRegistry
│   ├── plugins/availability.ts     # A  effective rule and PluginAvailability
│   ├── plugins/ids.ts              # A  assertKnownPluginIds
│   ├── providers/builtin.ts        # M  BUILTIN_AGENT_PACKAGES, login packages, DEV_ISSUER_LOGIN_PLUGIN_ID
│   ├── providers/registry.ts       # M  shared id namespace
│   ├── providers/host.ts           # M  unavailable for a disabled plugin
│   ├── providers/index.ts          # M  exports
│   ├── login/registry.ts           # M  passes allowInsecureHttp
│   ├── index.ts                    # M  exports
│   └── config.ts                   # M  PLUGINS_DEFAULT_ENABLED
└── test/
    ├── plugins/availability.test.ts   # A
    ├── plugins/ids.test.ts            # A
    ├── agents/registry.test.ts        # A
    ├── providers/registry.test.ts     # M  extended
    └── config.test.ts                 # M  PLUGINS_DEFAULT_ENABLED cases

packages/contracts/
└── src/
    ├── schemas/plugins.ts          # A  plugin DTOs and request (+ plugins.test.ts)
    ├── access.ts                   # M  plugin-setting permissions in ORG_LEVEL
    ├── route-access.ts             # M  entries for the new routes
    ├── routes.ts                   # M  platformPlugins, orgPlugins, projectPlugins
    ├── enums.ts                    # M  failure code plugin_disabled
    ├── agent-kinds.ts              # D  non-capability constants such as SKILL_STORE_FOLDER move to a new small file
    └── schemas/{agents,runs,providers}.ts   # M  provider as ProviderId string, AgentPluginDto
    # M role-matrix and route tests

packages/db/
├── src/schema/{platform,app}.ts    # M  the two settings tables
├── migrations/0074_plugin_settings.sql                  # A
├── migrations/0075_plugin_setting_permissions.sql       # A
├── migrations/0076_run_failure_code_plugin_disabled.sql # A
├── migrations/meta/_journal.json   # M  (and A snapshots)
└── test/
    ├── plugin-settings.int.test.ts            # A  RLS as agentdesk_app
    └── tenant-isolation-catalog.int.test.ts   # M

apps/api/
├── src/
│   ├── plugins/{plugins.module,platform-plugins.controller,org-plugins.controller,project-plugins.controller,plugins.service}.ts   # A  (+ tests)
│   ├── app.module.ts               # M  registers the plugins module
│   ├── agents/{agents.service,provider-pipe}.ts   # M  409 plugin_unavailable, registry lookup
│   ├── {connections,rules,runs,skills}/*.service.ts   # M  availability and registry lookups
│   ├── auth/{auth-facade,identity-provider-source,auth,session.guard}.ts   # M  login renames, dev prefix constant
│   ├── dev/fake-oidc.controller.ts # M  exports the issuer prefix constant
│   └── seed-dev-admin.ts           # M  DEV_ISSUER_LOGIN_PLUGIN_ID
└── test/{plugins,agents,connections,projects}.int.test.ts   # A plugins, M the others

apps/worker/
└── src/activities/{run.activities.impl,usage-store,price-sync.activity}.ts   # M  registry lookup, start-time availability (+ tests)

apps/web/
├── src/
│   ├── app/routes/platform.plugins.tsx            # A
│   ├── app/routes/o.$org.settings.plugins.tsx     # A
│   ├── screens/{PlatformPlugins,OrgPlugins}.tsx   # A
│   ├── components/{PluginManagement,PluginRow}.tsx   # A  (+ stories, css)
│   ├── features/platform/plugins.ts               # A  and the org-settings plugin queries
│   ├── features/chrome/{nav,appBar}.ts            # M  menu entries
│   ├── features/desk/map.ts, features/setup/{map,mutations}.ts, app/routes/o.$org.projects.new.$step.tsx, app/routes/o.$org.p.$project.desk.rules.tsx, components/{LiveTerminal.tsx,terminalTheme.ts}, ds/providerLogos.ts, mocks, stories   # M  stop reading AGENT_KIND_CAPABILITIES / AgentKind
│   └── (project agent and connection pickers, sign-in page)   # M  read GET /api/projects/:projectId/plugins; sign-in error-code matching
└── e2e/
    ├── mock/{platform-plugins,org-plugins,project-pickers}.spec.ts   # A
    └── local/plugins.spec.ts, local/helpers.ts                       # A, M

repo and docs:
├── .env.example, process-compose.yaml, scripts/runner-stack.sh, apps/web/playwright.config.ts   # M  agent ids in PROVIDER_PLUGINS; PLUGINS_DEFAULT_ENABLED
├── apps/{api,worker,web}/Dockerfile, pnpm-lock.yaml, eslint.config.mjs   # M  five new workspace packages and the renamed folders (COPY lines, workspace names)
├── apps/api/package.json, apps/worker/package.json if it lists plugins, packages/core/package.json   # M  dependency names
├── apps/api/src/dev/fake.controller.ts, apps/api/test/{plugins,webhook-configuration,user-mappings,skills-links,webhooks,dev-fake,tickets,connections}.int.test.ts, packages/core/src/providers/builtin.ts, packages/core/test/**   # M  import paths only
├── apps/web/e2e/local/helpers.ts, scripts/e2e-local.ts   # M  comments naming plugins/fake
├── .github/workflows/ci.yml, scripts/coverage-check.ts (+ tests), scripts/ci-matrix.test.ts   # M  coverage matrix names and paths (the five new packages added)
├── coverage-thresholds.json, coverage-baseline.json   # M  paths and keys renamed (`plugin-github` to `plugin-github-scm`, and so on), values unchanged, never lowered; a protected-file change that waits for a human
├── scripts/check-plugin-boundaries.ts (+ test)   # M  new name check; test fixtures renamed
├── docs/adr/{0100,0106,0107,0112}.md, docs/conventions/architecture.md   # M  plugin paths and package names only
├── docs/runbooks/{connect-jira,connect-trello}.md and any runbook naming a plugin folder   # M  new folder names
├── docs/adr/{0103,0104,0105,0111}.md   # M
├── docs/adr/0114-plugin-availability.md   # A
├── docs/adr/README.md                  # M
└── docs/runbooks/                      # M  local-dev env table, plugin runbook
```

### Third-party libraries

| Library | New or existing | Used for | Approval |
| ------- | --------------- | -------- | -------- |
| zod | existing | SDK and plugin schemas | existing |
| undici | existing | guarded fetch inside core | existing |
| Drizzle | existing | the two settings tables | existing |
| NestJS | existing | the plugins module | existing |

No new library. The five new workspace packages are listed under Needs approval.

### Services and integrations

| Service | New or existing | How it is used |
| ------- | --------------- | -------------- |
| Postgres | existing | two new tables; org table through `withOrg`, platform table through the platform path |
| SecretStore | existing | no new secrets; an agent plugin never sees it (credentials are passed per call by the host) |
| Temporal | existing | no workflow change; the run-start activity reads availability |
| Kubernetes (KubeGateway) | existing | no Job spec change |
| Provider and model APIs | existing | outbound calls, now through each agent plugin's `PluginDeps.fetch` (guarded) |

### Configuration

| Name | Kind | Added or changed | Where it is set | Default | Used by | Purpose |
| ---- | ---- | ---------------- | --------------- | ------- | ------- | ------- |
| `PLUGINS_DEFAULT_ENABLED` | env var | added | `packages/core/src/config.ts` (`ConfigSchema`), `.env.example`, runbook | unset or blank = true | core availability | Whether a plugin with no platform row is enabled. Org level unaffected |
| `PROVIDER_PLUGINS` | env var | changed | `.env.example`, process-compose.yaml, scripts/runner-stack.sh, playwright config | now `github-code,github-board,claude-agent,codex-agent,opencode-agent` | core registries | Operator install set for connector and agent capability ids; unknown id stops boot; the platform toggle works inside it |

Breaking for operators: an explicit `PROVIDER_PLUGINS` without the `-agent` ids loses agents at upgrade. Stated in ADR-0105 and the runbook; every checked-in env, compose and e2e config lists the ids.

### Other decisions

- Naming (human request at gate AR): the folder is `plugins/<name>-<kind>` and the package is `@agentdesk/plugin-<name>-<kind>`, where `<kind>` is `agent`, `scm`, `tracker` or `login`. The kind names the primary system the provider connects to: `scm` (a code host: GitHub, GitLab, the fake code host), `tracker` (a ticket source with no code host: Jira, Trello), `agent` (a coding agent) and `login` (an identity provider). A provider may offer more than its kind says (GitHub and GitLab also serve a board and a directory); the manifest `offers` lists what it serves, the kind does not. It applies to all plugins, existing and new. The plugin id (manifest `id`) is not renamed: ids are stored in data and operator config, so renaming one would need a data migration or break a deployment. A login id and a connector id may be equal, as today. The API and DTO `PluginKind` stays `agent | connector`; folder kinds `scm` and `tracker` both map to `connector`.
- Rename table (folder and package change; ids stay):

| Kind | Old folder | New folder | New package | Plugin id (unchanged) |
| ---- | ---------- | ---------- | ----------- | --------------------- |
| scm | plugins/github | plugins/github-scm | @agentdesk/plugin-github-scm | `github`; capability ids `github-code`, `github-board` |
| scm | plugins/gitlab | plugins/gitlab-scm | @agentdesk/plugin-gitlab-scm | `gitlab`; `gitlab-code`, `gitlab-board` |
| tracker | plugins/jira | plugins/jira-tracker | @agentdesk/plugin-jira-tracker | `jira`; `jira-board` |
| tracker | plugins/trello | plugins/trello-tracker | @agentdesk/plugin-trello-tracker | `trello`; `trello-board` |
| scm | plugins/fake (two packages `fake` and `fake-board`) | plugins/fake-scm | @agentdesk/plugin-fake-scm (exports `.` and `./dev`) | `fake`, `fake-board` |
| login | plugins/google | plugins/google-login | @agentdesk/plugin-google-login | `google` |
| login | plugins/keycloak | plugins/keycloak-login | @agentdesk/plugin-keycloak-login | `keycloak` |
| login | plugins/oidc | plugins/oidc-login | @agentdesk/plugin-oidc-login | `oidc` |
| login | (inside plugins/github) | plugins/github-login (new) | @agentdesk/plugin-github-login (new) | `github` |
| login | (inside plugins/gitlab) | plugins/gitlab-login (new) | @agentdesk/plugin-gitlab-login (new) | `gitlab` |
| agent | none | plugins/claude-agent (new) | @agentdesk/plugin-claude-agent (new) | `claude`; capability id `claude-agent` |
| agent | none | plugins/codex-agent (new) | @agentdesk/plugin-codex-agent (new) | `codex`; `codex-agent` |
| agent | none | plugins/opencode-agent (new) | @agentdesk/plugin-opencode-agent (new) | `opencode`; `opencode-agent` |

- What stays stable (no data migration, no operator change): `connections.provider` rows, `agents.provider` rows, `platform_login_methods.plugin_id`, slugs and callback URLs, `platform_plugin_settings.plugin_id` and `org_plugin_settings.plugin_id`, `PROVIDER_PLUGINS` capability ids, inbound-event provider keys, secret names, runner folders `images/runner/agents/*` (not plugins), and exported symbols (`githubProvider`, `githubLogin`, `fakeProvider`, `fakeBoardProvider`, `oidcLogin`, ...).
- The rename is mechanical, no behaviour change: each is a `git mv` of the folder plus text updates of the package name and imports. It is done as its own commit (moves and import edits only) before the behaviour commits, so a reviewer can check it. `packages/core` keeps importing plugin packages only in `builtin.ts`. `scripts/check-plugin-boundaries.ts` and `eslint.config.mjs` are generic over `plugins/*`, and the script gets one more check (see Testing). Plans and specs under `docs/superpowers/` are history and are not edited.
- Secrets: none new; settings tables and audit entries hold none.
- Events and live updates: none; web refetches with TanStack Query after a toggle and on focus.
- Failure: 409 `plugin_unavailable` on selection routes; `plugin_disabled` run failure code; connection shows Unavailable; disabled-connector webhooks 404 with no trace, polling and comment intake start no run; an agent run is created and fails at run start with `plugin_disabled`; history readable. Scale: two indexed reads on tiny tables per check, no cache.
- Login renames (same PR as web): `mapOidcProfile` to `mapLoginProfile`, error codes `OIDC_EMAIL_NOT_VERIFIED` and `OIDC_EMAIL_MISSING` to `LOGIN_EMAIL_NOT_VERIFIED` and `LOGIN_EMAIL_MISSING` (api, web sign-in page and tests change together); `session.guard.ts` reads the dev issuer prefix from one constant exported by `fake-oidc.controller.ts`; the `/dev/oidc` path stays.
- Sensitive paths: migrations, RLS and `withOrg`, access permissions and roles, authz, auth and login code, plugin and connection code, run start. Label `review:sensitive`, high-effort security review.
- ADRs: 0105 gets the naming rule in "Plugin parts and boundaries" (kind names the primary system, `offers` lists what it serves, the id is separate and stable) and every path in it is updated, including the login and agent sections and testkit paths; 0103 gets the new login package paths (`plugins/{github,gitlab,google,keycloak,oidc}-login`); 0111 points agents at `plugins/{claude,codex,opencode}-agent`; 0100, 0106, 0107 and 0112 get path updates only; each updated ADR's `Last verified` line is set against the branch. Also update 0103 (login packages, no OIDC special cases, drop the hard-listed ids), 0104 (new org permissions), 0105 (agent plugins, availability, `PROVIDER_PLUGINS` ids, contract 2.6.0, login split, known gaps), 0111 (adapters become agent plugins, `AgentKind` gone, known gap about new kinds); add 0114 `plugin-availability` (hierarchy, defaults, hard disable). No spec or plan is cited from an ADR.
- Runner folders `images/runner/agents/*` stay in the image (a new agent still needs a runner folder and a pinned CLI).
- Follows: plugin boundary, one id namespace, registry major check and additive contract bumps (ADR-0105); plugin-removed behaviour reused for a disabled plugin (ADR-0105); platform routes use `platform-setting:read|update` with a `routeAccess` entry each (ADR-0104); org permission pair `plugin-setting:read|update` in `access.ts` plus a seeding migration (migration 0053); platform tables have no org_id and no RLS, org tables use `orgPolicy()` and `withOrg` (database.md, migration 0073); tenant from the session and the ADR-0104 guard order, other-org records answer 404; no migration for the login split because ids and slugs are unchanged (ADR-0103).

## UI and Storybook

Screens and components this changes:

- New: Platform Plugins, `/platform/plugins` (file `app/routes/platform.plugins.tsx`, chrome item `platformPlugins`). Entry: a "Plugins" item in the Platform menu after Login methods (icon `grid`). Platform admins only; the platform shell refuses everyone else. States: loading (Skeleton rows), empty, error, forbidden, ready.
- New: Organization Plugins, `/o/$org/settings/plugins` (file `app/routes/o.$org.settings.plugins.tsx`, new `ORG_SETTINGS_ORDER` key `plugins`, appended last, label "Plugins", icon `grid`). Entry: last item of the org Settings menu, shown only to a caller holding the org-level permission `plugin-setting:read`; `plugin-setting:update` enables the switches, without it the page is read-only. Same page states.
- New `components/PluginRow` (name, mark, Type "Agent" or "Connector", status, Toggle). Row states: enabled, disabled, busy (aria-busy, switch disabled), read-only (switch disabled, org page without `plugin-setting:update`), and the default marker: when `explicit` is false the status reads "Enabled, default" or "Disabled, default"; when true it reads "Enabled" or "Disabled". Org page rows with no org setting read "Enabled, default".
- New `components/PluginManagement` body shared by both screens (scope prop: platform or org); new screens `screens/PlatformPlugins` and `screens/OrgPlugins`.
- Disable confirm Dialog: open, in flight (buttons disabled, cannot close).
- Page layout (as drawn): the title "Plugins", then the scope's notes as muted paragraphs under the title (platform: the platform note; org: the org note and "Only plugins enabled by the platform are listed."), then the failure banner when a write failed, then two tables, Agents and Connectors, each under its own `h2` and with the same columns Name, Type, Status and a right-aligned switch column; a section with no plugins is not drawn. When the list is empty, an EmptyState replaces the tables. On a phone the tables collapse to labelled cells.
- Forbidden views (as drawn): heading "You don't have access" with a "Go to projects" button; the platform page says "This area is for platform admins."; the org page says "This page is for organization admins."
- Agent row, Unavailable (as drawn): the status reads "Unavailable" and the only action is a "View" button (no Edit, no menu).
- Connection row, plugin disabled (as drawn): the status reads "Unavailable" and the row adds the line "<name> is turned off. Existing settings are kept."
- Org page default markers use the same text as the platform page.
- Changed: project Agents pane (ProviderPicker) and Add connection pane (ConnectorPicker) are fed the organization's effective plugin list and list only enabled plugins. The agent picker gains an empty state; the connector picker keeps its existing empty state.
- Changed: AgentRow and ConnectionRow gain an "Unavailable" state when their plugin is disabled.
- Login plugins are not listed and get no new UI. `components/PluginList.tsx` is the unrelated repo-plugins list of workspace setup: not reused, not renamed.
- Reused: DataTable, PageHeader, EmptyState, RouteLoadError, Banner, ds Toggle, InlineStatus, ProviderMark, Dialog, Skeleton.

User flows:

- Platform: open Plugins; two sections (Agents, Connectors); flip a switch. Enable applies at once. Disable opens the confirm Dialog, then applies. The row shows busy ("Working…"), then the new state; invalidate the platform list, org list and project picker queries. A failed save keeps the row's old state and shows an error banner above the tables with the failure title and the request id (not a toast).
- Organization: same flow; the list holds only plugins the platform allows. A platform-disabled plugin (explicit, or off by the operator default) is absent. No row saved at org level means Enabled.
- Project: the pickers offer only enabled plugins. An existing agent or connection whose plugin was disabled later stays readable, shows "Unavailable", and cannot be edited into or newly selected. New runs that use it fail; running runs continue; paused or stopped runs can be resumed; history stays readable.
- Failures: 403 shows the forbidden state; 5xx or network shows RouteLoadError with Retry; a write failure shows an error banner with the request id above the tables; a project admin who tries to reach the org or platform page gets the forbidden state.

Copy:

- Title "Plugins"; sections "Agents" and "Connectors"; columns Name, Type, Status; statuses "Enabled", "Disabled", "Enabled, default", "Disabled, default".
- Platform note: "Turning a plugin off makes it unavailable to every organization."
- Org notes: "Only plugins enabled by the platform are listed." and "Turning a plugin off makes it unavailable to every project in this organization."
- Disable confirm: title "Disable <name>?"; body "<the note above> New runs that use it will fail. Runs already going keep working and past runs stay readable. Paused runs can still be resumed."; buttons "Cancel", "Disable" ("Disabling…" in flight).
- Write-failure banner title: "Could not enable <name>", "Could not disable <name>", with "Request ID: <id>" under it.
- Empty: platform "No plugins installed"; org "No plugins are enabled for this platform yet".
- Project agent picker empty: "No agents are enabled for this organization. Ask an organization admin."
- Row label: "Unavailable".

Accessibility and layout: Toggle is a `role=switch` with `aria-label="Enable <name>"`; the confirm Dialog traps focus and returns it to the switch; status has text plus icon; sections are `h2`; busy row `aria-busy`; errors `role=alert`. Narrow layout uses DataTable `data-label` cells as Login methods; the page scrolls inside main with a fixed header. Design tokens only; spacing copied from `LoginMethodRow.module.css`. No new icon and no new token.

Data on screen: query keys in `features/platform/plugins.ts` and the org-settings plugin queries; one PATCH per plugin; the project pickers read the org effective plugin list (agent and connector plugins share one DTO shape, so the agent picker is built from it, not from a contracts constant). No live stream; refetch after write and on window focus. UI only hides or disables controls; the API is the authority (ADR-0104).

Stories (Storybook): the stories drawn under the next-stories folder below are the product stories to promote. Fixtures: plugin DTO fixtures (agent and connector, explicit true and false, enabled and disabled), a platform menu `plugins` entry in `mocks/shellMenus.tsx`, `OrgSettingsTabKey` gains `plugins` in `mocks/types.ts`, MSW handlers and scenarios shared with mock e2e; screen ids are added to `screens/storyIds.ts`.

Next stories: `apps/web/design/next-stories/plugin-management/`, approved by the human as drawn with no requested changes:

- Components/PluginRow: #Enabled, #Disabled, #EnabledDefault, #DisabledDefault, #Busy, #ReadOnly, #LongName
- Components/PluginManagement: #Platform, #Org, #OrgReadOnly, #PlatformEmpty, #OrgEmpty, #RowBusy, #WriteFailed, #DisableConfirm, #Disabling
- Screens/Platform: #PlatformPlugins, #PlatformPluginsLoading, #PlatformPluginsEmpty, #PlatformPluginsError, #PlatformPluginsForbidden, #PlatformPluginsDisableConfirm, #PlatformPluginsDisabling, #PlatformPluginsBusy, #PlatformPluginsToggleFailed, #PlatformPluginsPhone
- Screens/OrgSettings: #OrgPlugins, #OrgPluginsLoading, #OrgPluginsEmpty, #OrgPluginsError, #OrgPluginsReadOnly, #OrgPluginsForbidden, #OrgPluginsDisableConfirm
- Components/ProviderPicker: #NoneEnabled
- Components/AgentRow: #Unavailable
- Components/ConnectionRow: #PluginDisabled

**Blocker: stories first.** The plan's first task promotes the next stories into `apps/web/src`; before it is done, no task that implements this UI in `apps/web/src/{app,features}` or wires it to data starts. No UI implementation work begins until that is done.

## Testing

Confirmed by the human at planning time.

Effective availability: effective = (platform row ?? env default) AND (org row ?? true). The env default never applies at the org level. An org row is kept when the platform disables and is honoured again when the platform re-enables. A disabled plugin hard-fails new runs only. Login plugins are in neither list.

| Rule | Behaviour | Layer | Where the test lives | E2E env |
| ---- | --------- | ----- | -------------------- | ------- |
| BR-1 | platform admin sees a "Plugins" entry that opens the page | component/story (web route) | nav and platform route tests, `PlatformPlugins` story | mock (`platform-plugins.spec.ts`) |
| BR-2 | non-platform-admin gets 403 on the platform page and API, sees nothing | integration + component | `apps/api/test/plugins.int.test.ts`, `authz.int.test.ts`; route test (forbidden state) | local (RBAC case: member and org admin 403, no nav item) |
| BR-3 | page lists every installed agent and connector plugin grouped Agents / Connectors with name, type, status; login methods absent | integration + component/story | `plugins.int.test.ts` (incl. no login id), route test, stories | mock (`platform-plugins.spec.ts`); local (`platform-plugins.spec.ts`) |
| BR-4 | platform disable: row Disabled after reload; plugin leaves every org list and project choice | integration + component | `plugins.int.test.ts` (platform PATCH then org list and project plugin list), route test | local (`platform-plugins.spec.ts`, `org-plugins.spec.ts`) |
| BR-5 | platform enable: row Enabled after reload; returns to org lists; org's own earlier disable still holds | unit + integration | `availability.test.ts` (`it.each`), `plugins.int.test.ts` | local (re-enable case) |
| BR-6 | env switch unset or true, no platform row: Enabled, orgs can use it | unit + integration | `config.test.ts`, `availability.test.ts`, `plugins.int.test.ts` | — (see Not provable by e2e) |
| BR-7 | env switch false, no platform row: Disabled and hidden from orgs until enabled | unit + integration | `config.test.ts`, `availability.test.ts`, `plugins.int.test.ts` | local, gated: stack with `PLUGINS_DEFAULT_ENABLED=false` and `E2E_PLUGIN_DEFAULT_OFF=1`; skipped and reported as not run otherwise |
| BR-8 | a saved platform row makes the env switch irrelevant for that plugin | unit + integration | `availability.test.ts`, `plugins.int.test.ts` | local, gated (enable one plugin on a default-off stack) |
| BR-9 | org owner/admin sees "Plugins" in Organization settings; member and viewer see no entry, URL and API 403 | integration + component | `plugins.int.test.ts`, `authz.int.test.ts`, org settings nav test | mock (`org-plugins.spec.ts`); local (RBAC case) |
| BR-10 | org page lists only platform-enabled plugins with org status; platform-disabled absent | integration + component | `plugins.int.test.ts`, route test | mock (`org-plugins.spec.ts`); local (`org-plugins.spec.ts`) |
| BR-11 | no org row and platform allows: Enabled, projects can use it | unit + integration | `availability.test.ts`, `plugins.int.test.ts` | local (fresh-org case) |
| BR-12 | org disable: Disabled after reload, leaves choices of projects in that org only | integration + component | `plugins.int.test.ts` (org A disable, org B unchanged), route test | local (`org-plugins.spec.ts`) |
| BR-13 | org enable of a platform-allowed plugin: projects can choose it again | integration | `plugins.int.test.ts` | local (`org-plugins.spec.ts`, disable then enable) |
| BR-14 | enabling a platform-disabled plugin is refused 404, nothing changes | integration | `plugins.int.test.ts` | — (see Not provable by e2e) |
| BR-15 | new run on a disabled agent plugin (ticket, comment, manual) is created and ends Failed with a reason naming the plugin (`plugin_disabled`); run page and list show it. A webhook for a disabled connector is refused 404 "Unknown provider" (as a removed plugin): no run, no event stored | integration + component | run-start activity test in `apps/worker/test/` (Testcontainers, `FakeKubeGateway`, no Job created, code `plugin_disabled`); webhook int test in `apps/api/test/` (disabled connector: 404, zero runs and zero stored events, same response as an unknown provider; enabled connector unchanged); run page route test | local (run case: new agent run fails visibly); connector webhook refusal is not e2e |
| BR-16 | disable while a run is in progress: run continues to its end | integration (worker, time skipping) | `apps/worker/test/` workflow test with the availability test fake | local (smoke; lowest proof is the worker test) |
| BR-17 | paused or stopped run resumes or reopens after disable; no availability gate on resume | integration | worker test, api resume/reopen int test | local (run case: pause, disable, resume) |
| BR-18 | runs, transcripts, usage, agent configs and connections stay readable; row shows "Unavailable" | integration + component/story | runs, agents, connections int tests (200); `AgentRow`/`ConnectionRow` Unavailable stories and route tests | mock (project pickers spec); local (old transcript opens) |
| BR-19 | project Agents and Connections add choices list only plugins enabled at both levels; empty message if none | integration + component/story | agents, connections, projects int tests; picker route tests; picker empty stories | mock (project pickers spec); local (`org-plugins.spec.ts`) |
| BR-20 | create, edit or reconnect on a disabled plugin refused 409 `plugin_unavailable`, nothing saved, row viewable | integration | agents and connections int tests | local (project admin direct API call refused) |
| BR-21 | re-enable at both levels: unavailable agents and connections work again with saved config and secrets | integration | agents and connections int tests (disable, re-enable, same row works, credential still present) | local (re-enable case) |
| BR-22 | each toggle shows on the Platform audit or Org audit page with actor, plugin, new state, no secrets | integration + component | `plugins.int.test.ts`, audit tests | local (audit case, pattern `platform-login-methods.spec.ts`) |
| BR-23 | sign-in unchanged for every existing login method | unit + integration | moved `login.test.ts` files, `login-registry.test.ts`, `login-resolve.test.ts`, testkit login suite per new package; `auth`, `authz`, `fake-oidc`, `login-setup`, `seed-dev-admin` int tests keep assertions; new cases: dev-login on accepts http issuer, off or production refuses it | local (existing `sign-in-oidc`, `login-first-run`, `onboarding-signin`) and mock (`sign-in-methods`), rerun by name |
| BR-24 | Login methods page, plugin choices, fields, guidance, callback URLs, ids and saved secrets unchanged | integration + unit | `login-methods.int.test.ts`, `login-setup.int.test.ts`; test that a stored row with plugin id `github` or `gitlab` still resolves after the split; grep/lint test for no `oidc` literal gate in core and api | local and mock (existing `platform-login-methods`, rerun by name) |
| BR-25 | list load error with Retry, loading state, failed toggle shows error and keeps old state | component/story | route tests (MSW `serverError`), stories Loading, Error | mock (`platform-plugins.spec.ts`, `org-plugins.spec.ts`) |
| BR-26 | admin of org A never sees or changes org B's settings | integration | `packages/db/test/plugin-settings.int.test.ts` (RLS as `agentdesk_app`), `plugins.int.test.ts` (404) | local (RBAC case, cross-org) |
| — | X1: agent plugin package: manifest, credential env, launch env, model list, connection check, one id namespace, duplicate id stops boot, major mismatch, disabled left out | unit (plugin-sdk testkit) | `testkit/agent.ts` run by `plugins/{claude,codex,opencode}-agent/test/contract.test.ts`; `packages/core/test/providers/registry.test.ts`; `defineAgentPackage` unit | — |
| — | X2: plugin boundaries (agent, scm, tracker and login plugins import only plugin-sdk and zod; core holds no agent names); naming rule: folder `plugins/<name>-<kind>` and package `@agentdesk/plugin-<name>-<kind>` with kind agent, scm, tracker or login | unit (script test) | `scripts/check-plugin-boundaries.test.ts` (fixtures renamed) plus new cases: folder `plugins/foo` with no kind suffix fails; folder `plugins/foo-bar` with an unknown kind fails; `plugins/foo-connector` (the retired kind) fails; a package name that does not match its folder fails; `plugins/foo-agent` with `@agentdesk/plugin-foo-agent` passes, and one passing case each for `-scm`, `-tracker` and `-login` (folder pattern `^[a-z0-9]+(-[a-z0-9]+)*-(agent\|scm\|tracker\|login)$`); the existing import-boundary cases pass for all four kinds; lint | — |
| — | X3: contracts: schemas, route table, `routeAccess`, agent id as string, unknown id 404, no free text | contract | `packages/contracts/src/*.test.ts` | — |
| — | X4: settings tables: migration 0074 on populated DB, no row = default, platform table global | integration (db) | `plugin-settings.int.test.ts`, `tenant-isolation-catalog.int.test.ts` | — |
| — | X5: webhook on a disabled connector: 404 as for a removed plugin, no run created, no event stored; setup, connect and edit on it 409 `plugin_unavailable` (BR-15, BR-20) | integration | `apps/api/test/` webhook int tests, connections int tests | — |
| — | X6: mechanical plugin rename (`plugins/<name>-<kind>`; ids, stored data, runner folders and exported symbols unchanged) | rename proof, no new behaviour | moved plugin tests rerun by name in the new folders (for example `pnpm --filter @agentdesk/plugin-github-scm exec vitest run <file> -t "<case>"` for the contract, webhook and connect cases, and the contract test file of every other renamed plugin, including `plugins/fake-scm`); `pnpm typecheck` for core, api, worker, web and the plugins; the `pnpm-lock.yaml` diff reviewed to show only workspace name changes; `coverage-baseline.json` keys renamed with values unchanged and `coverage-thresholds.json` paths updated, stated under `## Coverage exceptions` as a rename only; the api int cases importing the fake scm plugin (`dev-fake`, `webhooks`, `tickets`) and `packages/core/test/providers/registry.test.ts` pass unchanged apart from the import path | — |

Other layers: unit (core) `packages/core/test/plugins/availability.test.ts` and `config.test.ts`; plugins: the moved adapter tests (`agents`, `codex`, `opencode`, `opencode.address`) and moved login tests (`plugins/github-login`, `plugins/gitlab-login`); the moved tests of the renamed plugins; worker: activity tests with Testcontainers and `FakeKubeGateway` (start, resume), a time-skipping workflow test for the in-flight run, and a replay test only if workflow code changes (none planned); web: route tests with MSW, stories with axe smoke, `mocks/msw/contract.test.ts` for the fixtures.

E2E specs:

- Mock: `platform-plugins.spec.ts` (list, toggle with confirmation, error, empty), `org-plugins.spec.ts` (list only platform-enabled, toggle), project pickers spec (disabled plugin omitted, existing row "Unavailable").
- Local: `platform-plugins.spec.ts` (platform disable removes it from the org page), `org-plugins.spec.ts` (org disable removes it from project options; project admin's direct API create refused with 409), default/re-enable case (fresh org all enabled; platform disable then re-enable keeps the org's explicit disable), run case (pause a run, disable the plugin at platform, resume continues, new run fails visibly with the disabled reason, old transcript opens), audit case (platform and org audit pages show toggles), RBAC case (member and project admin 403 and no nav item; one direct call to enable a platform-disabled plugin).
- Local, gated: env default off, only on a stack started with `PLUGINS_DEFAULT_ENABLED=false` and `E2E_PLUGIN_DEFAULT_OFF=1`; otherwise skipped and reported as not run.
- Rerun by name, no new spec: local `sign-in-oidc`, `platform-login-methods`, `login-first-run`, `onboarding-signin`, `agents-runs`; mock `sign-in-methods`, `platform-login-methods`.

### Not provable by e2e

- BR-6: unit and api integration prove the default; every other local spec runs on the default stack.
- BR-14: api integration is the lowest layer; the UI has no control for it, and one direct call sits in the local RBAC case.
- BR-16: the worker time-skipping test is the lowest layer; the local run case is a smoke check.
- BR-23 http issuer on or off: api integration, because production mode cannot be flipped in e2e.
- BR-15 connector webhook refusal and X5: the webhook and connections integration tests are the lowest layer; the sender sees only a 404.
- X6: a pure rename; typecheck, moved tests, lockfile and baseline checks prove it; the existing login and agent run specs rerun by name are the regression proof.
- X1 to X4: agent package contract, boundaries, contracts and tables are proved by testkit, script, contracts, db and api tests; nothing a person sees beyond BR-3, BR-19 and BR-20. Existing agent run specs rerun as regression for X1.

### Fakes and fixtures

- Existing: `plugins/fake-scm` (package `@agentdesk/plugin-fake-scm`, exports `.` and `./dev`, ids unchanged), the fake pod and cluster, `FakeKubeGateway`, `MemorySecretStore`, `FakeTemporalClient`, the fake issuer at `/dev/oidc`, the injected http for agent plugins (becomes an injected fake `deps.fetch`).
- New: plugin-list DTO fixtures and MSW handlers/scenarios (`apps/web/src/mocks/dto`, `mocks/msw/scenarios.ts`); local e2e helpers `setPlatformPlugin`, `setOrgPlugin`, `listPlugins` in `apps/web/e2e/local/helpers.ts` with state reset after each spec; an availability test fake for the worker; the agent testkit suite.

### Security tests

- Platform admin allowed; org admin 403 on platform routes; member 403 on org routes.
- Org A cannot read or set org B's settings (404, never 403); the tenant comes from the session, not the body.
- An org admin cannot enable a platform-disabled plugin through the API (404).
- A project admin on P1 gets nothing for P2; a disabled plugin is refused on create and update by direct API call (409 `plugin_unavailable`).
- Toggles are audited; settings responses and audit entries hold no secrets.
- A webhook for a disabled connector is refused 404 like an unknown provider, with no run and no stored event (no signature-free path creates a run); enabled connectors keep the constant-time signature check before any side effect.
- Login plugins never appear in either list.
- An http OIDC issuer is refused outside dev login, and the login plugin fetch is the guarded one unless dev login is on and not production.
- All through the real guard and `withOrg`; no mocked access check.

### Coverage risks

- Moved agent adapter and login code must take their tests along so the `core` and plugin package floors and baselines hold; an unavoidable drop goes in `## Coverage exceptions`, never a threshold change.
- The OIDC removal touches the auth sensitive group, kept up by the unchanged auth int tests.
- The availability and enforcement code sits next to the tenancy and access paths, so it needs the int cases above.
- 80% patch coverage on the new web pages needs route tests, not only e2e.
- The webhook, connect and client sensitive groups are touched only if connectors change beyond the login split; the rename moves their paths in `coverage-thresholds.json` (rename only, floors unchanged), and the baseline keys are renamed with values unchanged.

No bug fixes (feature). No network: fake provider and recorded payloads; agent plugins get a fake `fetch`; local e2e uses the fake pod. Migration 0074 applies on a populated DB with no row meaning default; applied migrations are not edited. Determinism: audit time through `Clock`; no sleeps (`findBy`, `expect.poll`); local specs that change platform-wide settings run serial and restore defaults in `afterAll`; unique org names with a random suffix; time-skipping env for the worker.

## Needs approval

- New workspace package `plugins/claude-agent` (@agentdesk/plugin-claude-agent): the Claude agent plugin. approved by the human
- New workspace package `plugins/codex-agent` (@agentdesk/plugin-codex-agent): the Codex agent plugin. approved by the human
- New workspace package `plugins/opencode-agent` (@agentdesk/plugin-opencode-agent): the OpenCode agent plugin. approved by the human
- The naming rule renames these five packages; their count and purpose are unchanged, and the renames of the eight existing packages add no package.
- New workspace package `plugins/github-login` (@agentdesk/plugin-github-login): GitHub login split out of the connector package. approved by the human
- New workspace package `plugins/gitlab-login` (@agentdesk/plugin-gitlab-login): GitLab login split out of the connector package. approved by the human

## Agent calls

- Agent call: Login plugins are not in the Plugin Management lists (business: they are managed as login methods, ADR-0103).
- Agent call: One list entry per agent kind and per connector provider (business: matches the project Connections choices).
- Agent call: Toggles are audited on the Platform and Org audit pages (business: precedent in the login-provider-plugins spec).
- Agent call: The org level has no env default; no org setting means enabled when the platform allows it (business: follows the human's single-switch answer).
- Agent call: A reopen or resume of an existing session counts as a resume and works (business: the session already exists).
- Agent call: No auto-switch of the default agent when its plugin is disabled (business: avoids a silent change).
- Agent call: The failed run's reason text names the plugin generically ("plugin disabled"), without provider names in generic code (business: rule 3, provider-agnostic names).
- Agent call: Sparse settings tables, one row per plugin id; absent row = env default (platform) or enabled (org) (architecture: matches "no setting" defaults).
- Agent call: Disabling a connector plugin turns off its code, board and directory together (architecture: the unit of enablement is the plugin id).
- Agent call: The platform page lists only plugins installed through `PROVIDER_PLUGINS` (architecture: the toggle works inside the install set).
- Agent call: Default `PROVIDER_PLUGINS` gains the three agent ids and the breakage for explicit lists is documented (architecture: agents are now plugins and must be installed).
- Agent call: A separate `AgentRegistry`, composed with the provider registry by the shared `assertKnownPluginIds` (architecture: separate manifest kind, one id namespace).
- Agent call: No availability cache (architecture: two indexed reads on tiny tables).
- Agent call: Org-disabled connector webhook: 404 "Unknown provider" is answered once the connection's org is resolved, before any side effect (architecture: the org is unknown earlier).
- Agent call: Plugin ids stay unchanged and only folders and packages are renamed (architecture: renaming ids would need a data migration of connections, agents, login methods and operator config).
- Agent call: The fake plugin keeps its two packages (`fake` code and board, `fake-board` board-only) in one folder `plugins/fake-scm`, named by its primary system, a code host (architecture: they share one local store).
- Agent call: Board-only providers (Jira, Trello) use the kind `tracker` (architecture: AGENTS.md calls them ticket sources, and `board` would clash with the `-board` capability ids).
- Agent call: The API and DTO `PluginKind` stays `agent | connector`; folder kinds `scm` and `tracker` both map to `connector` (architecture: the requirement's words and the web grouping).
- Agent call: `scripts/check-plugin-boundaries.ts` gets one more check that the folder matches `^[a-z0-9]+(-[a-z0-9]+)*-(agent|scm|tracker|login)$` and the package is `@agentdesk/plugin-<folder>`, with a boundary test case (architecture: the rule cannot drift).
- Agent call: The rename is done as its own commit (moves and import edits only) before the behaviour changes (architecture: a reviewer can check it is only moves).
- Agent call: The rename is proved by the moved tests rerun by name, typecheck, the lockfile diff and the baseline keys, not by new e2e (testing: behaviour does not change).
- Agent call: Run failure code `plugin_disabled`; selection refusals are 409 `plugin_unavailable` (architecture: distinct, typed outcomes).
- Agent call: `GET /api/providers` stays; project and wizard choices use `/api/projects/:projectId/plugins` and `/api/orgs/:orgId/available-plugins` (architecture: filtered effective lists).
- Agent call: `/dev/oidc` path stays and its prefix becomes one shared constant (architecture: it is a fake of the OIDC protocol and seeded rows store its issuer URL).
- Agent call: OIDC-named API gates and error codes are renamed together with the web sign-in page (architecture: remove OIDC special cases from core and api).
- Agent call: Login ids `github` and `gitlab` equal the connector provider ids; the registries are separate namespaces and this is documented (architecture: avoids a migration).
- Agent call: Runner folders stay in the image (architecture: ADR-0111 known gap, out of scope).
- Agent call: Org and platform audit entries are written by the existing AuditInterceptor (architecture: existing mechanism).
- Agent call: The org page is the last Settings item, gated by `plugin-setting:read`, read-only without `plugin-setting:update` (ui-ux: matches the existing menu pattern).
- Agent call: Platform-disabled plugins are hidden on the org page, not greyed out (ui-ux: business BR-10).
- Agent call: Agents and connectors are two sections of one table per page (ui-ux: one shared PluginRow).
- Agent call: Disable asks for confirmation, enable does not (ui-ux: disabling reaches every lower level).
- Agent call: Writes are pessimistic: busy row, then invalidate platform, org and project picker queries (ui-ux: as Login methods).
- Agent call: The default marker reads the DTO flag `explicit` plus the effective `enabled`; the UI hardcodes no default (ui-ux: the operator sets the default).
- Agent call: The menu item reuses the existing `grid` icon (ui-ux: no new icon).
- Agent call: Copy follows the existing sentence-case style (ui-ux: consistency).
- Agent call: The agent contract suite lives in `packages/plugin-sdk/src/testkit/agent.ts` (testing: mirrors `testkit/login.ts`).
- Agent call: Specs that change platform-wide state run serial and restore defaults in `afterAll` (testing: settings are global).
- Agent call: The env-default-off local e2e is gated like the dev-login-off cases (testing: it needs a differently configured stack).
- Agent call: The login refactor is proved by rerunning existing login specs and tests by name, not new e2e (testing: behaviour does not change).

## E2E requirements

These rules are requirements. Each is what a user can see at the UI (two new pages and two changed project pages are what people see; the API serves them); the feature is done when every case below passes as an e2e spec. Derived from this spec's business rules, not from the code.

### Rules

| Id    | Category            | Rule | Source |
| ----- | ------------------- | ---- | ------ |
| BR-1  | permission          | When a platform admin opens Platform Admin, they see a "Plugins" entry → it opens the Plugin Management page. | spec ## Business rules > Rules |
| BR-2  | permission          | When a user who is not a platform admin opens the platform Plugins page or calls its API, they get access denied (403) and see no plugin or setting. | spec ## Business rules > Rules |
| BR-3  | display             | When a platform admin opens the page, they see every installed agent and connector plugin, grouped as Agents and Connectors, each with name, type and Enabled/Disabled → login methods are not listed. | spec ## Business rules > Rules |
| BR-4  | state               | When a platform admin disables a plugin, the row shows Disabled after a reload, and the plugin leaves every org's Plugins list and every project's choices. | spec ## Business rules > Rules |
| BR-5  | state               | When a platform admin enables a plugin, the row shows Enabled after a reload, and the plugin returns to org lists. An org that had disabled it before still has it disabled (BR-11). | spec ## Business rules > Rules |
| BR-6  | default             | When the operator has not set the env switch, or set it to true, and a plugin has no platform setting, the platform page shows it Enabled and orgs can use it. | spec ## Business rules > Rules |
| BR-7  | default             | When the operator set the env switch to false, a plugin with no platform setting shows Disabled on the platform page and is hidden from orgs, until a platform admin enables it. | spec ## Business rules > Rules |
| BR-8  | default             | When a platform admin has saved a setting for a plugin, the env switch no longer affects that plugin. | spec ## Business rules > Rules |
| BR-9  | permission          | When an org owner or admin opens Organization settings, they see a "Plugins" entry → it opens the org Plugin Management page. A member or viewer sees no entry, and the URL and API answer 403. | spec ## Business rules > Rules |
| BR-10 | display             | When an org admin opens the page, they see only plugins enabled at the platform, each Enabled or Disabled for the org → a platform-disabled plugin is absent. | spec ## Business rules > Rules |
| BR-11 | default             | When a plugin has no org setting and the platform allows it, the org page shows it Enabled and projects can use it. | spec ## Business rules > Rules |
| BR-12 | state               | When an org admin disables a plugin, it shows Disabled after a reload and leaves the choices of every project in that org only. Other orgs are unchanged. | spec ## Business rules > Rules |
| BR-13 | state               | When an org admin enables a plugin that the platform allows, projects in that org can choose it again. | spec ## Business rules > Rules |
| BR-14 | permission          | When an org admin or any caller tries to enable a plugin the platform has disabled, the request is refused with 404 and nothing changes. | spec ## Business rules > Rules |
| BR-15 | error               | When a new run would start on an agent plugin that is disabled at the platform or org (ticket, comment or manual start), the run is created and ends failed, showing a reason that names the plugin as disabled (code `plugin_disabled`) → the run page and list show Failed with that reason. When a webhook arrives for a connector plugin that is disabled, it is refused as for a removed plugin (404 "Unknown provider"): no run is created and nothing is recorded, and setup, connect or edit on a disabled connector is refused (409 `plugin_unavailable`). | spec ## Business rules > Rules |
| BR-16 | state               | When a plugin is disabled while a run on it is in progress, the run keeps working to its end with no interruption. | spec ## Business rules > Rules |
| BR-17 | state               | When a paused or stopped run is resumed or reopened after its plugin was disabled, the resume works, because the session already exists. | spec ## Business rules > Rules |
| BR-18 | display             | When a plugin is disabled, existing runs, transcripts, usage, agent configs and connections stay readable, and the existing agent or connection row shows "Unavailable". | spec ## Business rules > Rules |
| BR-19 | conditional-display | When a project admin opens Agents or Connections, the add choices list only agents and connectors enabled at both platform and org. If none is enabled, they see an empty message. | spec ## Business rules > Rules |
| BR-20 | validation          | When a project admin or API caller tries to create, edit or reconnect an agent or connection on a disabled plugin, it is refused (409) and nothing is saved. The row stays viewable. | spec ## Business rules > Rules |
| BR-21 | state               | When a plugin is re-enabled at both levels, its existing unavailable agents and connections work again with their saved configuration, with no re-entry of secrets. | spec ## Business rules > Rules |
| BR-22 | audit               | When a platform or org admin enables or disables a plugin, the Platform audit page (platform toggle) or the Org audit page (org toggle) shows an entry with actor, plugin and new state, and no secret values. | spec ## Business rules > Rules |
| BR-23 | compat              | When people sign in after the login refactor, they see the same login page, buttons, errors and redirect as before, for every existing login method. | spec ## Business rules > Rules |
| BR-24 | compat              | When a platform admin uses Login methods after the refactor, the page, plugin choices, fields, guidance and callback URLs are unchanged. Existing methods keep working with their saved secrets, and the login plugin ids are unchanged. | spec ## Business rules > Rules |
| BR-25 | error               | When the Plugins list fails to load, the admin sees an error with Retry; while loading they see a loading state; a failed toggle shows an error and the row keeps its old state. | spec ## Business rules > Rules |
| BR-26 | isolation           | When an admin of org A uses the org Plugins page or API, they never see or change org B's settings. | spec ## Business rules > Rules |

### Test cases

Shared wording, from the spec's ## UI and Storybook: page title "Plugins"; sections "Agents" and "Connectors"; columns Name, Type, Status; statuses "Enabled", "Disabled", "Enabled, default", "Disabled, default"; each switch is labelled "Enable <name>". Disable opens a dialog titled "Disable <name>?" with buttons "Cancel" and "Disable"; enable applies at once. Local specs that change platform-wide settings run serially and restore defaults afterwards; each case uses a fresh org with a random-suffix name.

#### BR-1: Platform Plugins entry

| Case   | Type       | Env  | Given | Steps | Expected |
| ------ | ---------- | ---- | ----- | ----- | -------- |
| TC-1.1 | positive   | mock | Signed in as a platform admin. | 1. Open the Platform Admin menu. 2. Select the "Plugins" entry. | The menu lists "Plugins" after "Login methods". The Plugins page opens with the title "Plugins". |
| TC-1.2 | permission | mock | Signed in as a user who is not a platform admin. | 1. Open the app shell menus. | No Platform Admin menu and no "Plugins" platform entry is shown. |

#### BR-2: Platform plugins denied to non-platform-admins

| Case   | Type       | Env   | Given | Steps | Expected |
| ------ | ---------- | ----- | ----- | ----- | -------- |
| TC-2.1 | permission | local | Signed in as an org admin who is not a platform admin. | 1. Open `/platform/plugins` directly. | The page shows the heading "You don't have access", the text "This area is for platform admins." and a "Go to projects" button. No plugin name and no switch is shown. |
| TC-2.2 | permission | local | Signed in as an org member. | 1. Send `GET /api/platform/plugins`. 2. Send `PATCH /api/platform/plugins/claude` with `{ "enabled": false }`. | Both responses are 403. The body names no plugin. The Platform Admin menu has no "Plugins" entry for this user. |
| TC-2.3 | permission | local | Signed in as an org admin; the Claude plugin is Enabled at the platform. | 1. Send `PATCH /api/platform/plugins/claude` with `{ "enabled": false }` (403 expected). 2. Sign in as a platform admin and open Platform Admin, then Plugins. | The PATCH answers 403. The Claude row still shows Enabled. |

#### BR-3: Platform list of plugins

| Case   | Type     | Env   | Given | Steps | Expected |
| ------ | -------- | ----- | ----- | ----- | -------- |
| TC-3.1 | positive | mock  | Signed in as a platform admin; the mock scenario holds agent and connector plugins, some Enabled and some Disabled. | 1. Open Platform Admin, then Plugins. | Two sections, "Agents" and "Connectors", each under its own heading, with the columns Name, Type and Status. Agent rows show Type "Agent", connector rows show Type "Connector". Every row shows an Enabled or Disabled status and a switch. |
| TC-3.2 | positive | local | Signed in as a platform admin; the stack installs the default `PROVIDER_PLUGINS` (agents claude, codex, opencode and the GitHub connector). | 1. Open Platform Admin, then Plugins. | The Agents section lists the Claude, Codex and OpenCode plugins. The Connectors section lists the installed connector plugins. |
| TC-3.3 | negative | local | Signed in as a platform admin; login methods (for example Google, Keycloak, OIDC) exist on the stack. | 1. Open Platform Admin, then Plugins. 2. Look for any login-only plugin (Google, Keycloak, OIDC). | No login-only plugin is listed in either section. |
| TC-3.4 | state    | mock  | Signed in as a platform admin; the mock scenario returns an empty plugin list. | 1. Open Platform Admin, then Plugins. | An empty state "No plugins installed" replaces the tables. |

#### BR-4: Platform disable

| Case   | Type     | Env   | Given | Steps | Expected |
| ------ | -------- | ----- | ----- | ----- | -------- |
| TC-4.1 | state    | local | Signed in as a platform admin; the Codex agent plugin is Enabled. | 1. Open Platform Admin, then Plugins. 2. Flip the "Enable Codex" switch. 3. In the dialog "Disable Codex?" press "Disable". 4. Reload the page. | The dialog body contains "Turning a plugin off makes it unavailable to every organization." After the reload the Codex row shows Disabled. |
| TC-4.2 | state    | local | The Codex plugin was just disabled at the platform; a project exists in an org that had it Enabled. | 1. Sign in as that org's admin and open Organization settings, then Plugins. 2. As project admin of that org, open the project Agents and press the control to add an agent. | The org Plugins page does not list Codex. The add-agent choices do not offer Codex. |
| TC-4.3 | negative | local | The Codex plugin is Enabled at the platform. | 1. Flip the "Enable Codex" switch. 2. In the dialog "Disable Codex?" press "Cancel". 3. Reload the page. | The dialog closes. The Codex row still shows Enabled before and after the reload. |

#### BR-5: Platform enable

| Case   | Type  | Env   | Given | Steps | Expected |
| ------ | ----- | ----- | ----- | ----- | -------- |
| TC-5.1 | state | local | The Codex plugin is Disabled at the platform. | 1. As platform admin open Plugins and flip the "Enable Codex" switch (no dialog). 2. Reload. 3. As an org admin open Organization settings, then Plugins. | The row shows Enabled after the reload. The org page lists Codex again. |
| TC-5.2 | state | local | Org A disabled Codex in its own Plugins page; the platform then disabled and re-enabled Codex. | 1. As org A's admin open Organization settings, then Plugins. | Codex is listed and shows Disabled for org A (its own earlier disable still holds). |

#### BR-6: Env default on

Not e2e: every other local spec runs on the default stack, so unit and api integration prove the default; proved by unit and api integration (`config.test.ts`, `availability.test.ts`, `plugins.int.test.ts`) (spec ## Testing).

#### BR-7: Env default off

| Case   | Type  | Env                                                                                                  | Given | Steps | Expected |
| ------ | ----- | ---------------------------------------------------------------------------------------------------- | ----- | ----- | -------- |
| TC-7.1 | state | local, gated (stack with `PLUGINS_DEFAULT_ENABLED=false` and `E2E_PLUGIN_DEFAULT_OFF=1`; otherwise skipped and reported as not run) | A fresh stack with no platform plugin setting saved. | 1. As platform admin open Platform Admin, then Plugins. 2. As an org admin open Organization settings, then Plugins. | The platform page shows every plugin as Disabled (marked "Disabled, default"). The org page lists none of them. |

#### BR-8: Saved setting overrides the env switch

| Case   | Type  | Env                                       | Given | Steps | Expected |
| ------ | ----- | ----------------------------------------- | ----- | ----- | -------- |
| TC-8.1 | state | local, gated (same stack as TC-7.1) | Env default off; no platform setting saved. | 1. As platform admin open Plugins and flip the "Enable Claude" switch. 2. Reload. 3. As an org admin open Organization settings, then Plugins. | Claude shows "Enabled" (no default marker) on the platform page and is listed for the org. Other plugins stay "Disabled, default". |

#### BR-9: Org Plugins entry

| Case   | Type       | Env   | Given | Steps | Expected |
| ------ | ---------- | ----- | ----- | ----- | -------- |
| TC-9.1 | positive   | mock  | Signed in as an org owner. | 1. Open Organization settings. 2. Select the "Plugins" entry. | "Plugins" is the last item of the Settings menu. The org Plugins page opens. |
| TC-9.2 | positive   | mock  | Signed in as an org admin. | 1. Open Organization settings. | The "Plugins" entry is present and opens the org Plugins page. |
| TC-9.3 | permission | mock  | Signed in as an org member, then as a viewer (two runs). | 1. Open Organization settings. 2. Open `/o/<org>/settings/plugins` directly. | No "Plugins" entry is in the menu. The direct URL shows "You don't have access", "This page is for organization admins." and a "Go to projects" button. |
| TC-9.4 | permission | local | Signed in as an org member, then as a viewer (two runs). | 1. Send `GET /api/orgs/<orgId>/plugins`. 2. Send `PATCH /api/orgs/<orgId>/plugins/claude` with `{ "enabled": false }`. | Both answer 403 and return no plugin data. |

#### BR-10: Org list only shows platform-enabled plugins

| Case    | Type     | Env   | Given | Steps | Expected |
| ------- | -------- | ----- | ----- | ----- | -------- |
| TC-10.1 | display  | mock  | Signed in as an org admin; the scenario has plugins Enabled and Disabled for the org. | 1. Open Organization settings, then Plugins. | The title is "Plugins". The notes shown are "Only plugins enabled by the platform are listed." and "Turning a plugin off makes it unavailable to every project in this organization." Agents and Connectors sections list rows with Enabled or Disabled. |
| TC-10.2 | negative | local | The platform disabled the Codex plugin. | 1. As that org's admin open Organization settings, then Plugins. | Codex is absent from the list; the platform-enabled plugins are present. |
| TC-10.3 | state    | mock  | Signed in as an org admin; the scenario returns an empty list. | 1. Open Organization settings, then Plugins. | An empty state "No plugins are enabled for this platform yet" is shown. |

#### BR-11: Org default is Enabled

| Case    | Type     | Env   | Given | Steps | Expected |
| ------- | -------- | ----- | ----- | ----- | -------- |
| TC-11.1 | positive | local | A fresh org with no org plugin settings; the platform allows all plugins. | 1. As the org admin open Organization settings, then Plugins. 2. As project admin open the project Agents and press the control to add an agent. | Every listed plugin shows "Enabled, default". The add-agent choices include the platform-enabled agents. |

#### BR-12: Org disable

| Case    | Type      | Env   | Given | Steps | Expected |
| ------- | --------- | ----- | ----- | ----- | -------- |
| TC-12.1 | state     | local | Org A and org B both have the Codex plugin Enabled; each has a project. | 1. As org A's admin open Organization settings, then Plugins. 2. Flip "Enable Codex" and press "Disable" in the dialog. 3. Reload. 4. As project admin in org A open the add-agent choices. | The dialog body contains "Turning a plugin off makes it unavailable to every project in this organization." After the reload the Codex row shows Disabled. Org A's add-agent choices do not offer Codex. |
| TC-12.2 | isolation | local | Same as TC-12.1, after org A disabled Codex. | 1. As org B's admin open Organization settings, then Plugins. 2. As project admin in org B open the add-agent choices. | Codex shows Enabled for org B and is offered in its add-agent choices. |

#### BR-13: Org enable

| Case    | Type  | Env   | Given | Steps | Expected |
| ------- | ----- | ----- | ----- | ----- | -------- |
| TC-13.1 | state | local | Org A disabled Codex; the platform allows it. | 1. As org A's admin flip "Enable Codex" on the org Plugins page (no dialog). 2. Reload. 3. As project admin of org A open the add-agent choices. | The row shows Enabled after the reload. Codex is offered again in the add-agent choices. |

#### BR-14: Enabling a platform-disabled plugin

Not e2e: the UI has no control for it; proved by api integration (`plugins.int.test.ts`), with one direct call inside the local RBAC case (spec ## Testing).

#### BR-15: New run on a disabled plugin

Webhook refusal for a disabled connector (404 "Unknown provider", no run, nothing recorded) and 409 `plugin_unavailable` on connector setup are not e2e: proved by the webhook and connections integration tests (spec ## Testing, X5). The cases below cover the agent run.

| Case    | Type     | Env   | Given | Steps | Expected |
| ------- | -------- | ----- | ----- | ----- | -------- |
| TC-15.1 | negative | local | A project with an agent on the Claude plugin; the Claude plugin is disabled at the platform. | 1. As a project member start a run manually on that agent. 2. Open the run page. 3. Open the project's runs list. | A run is created. The run page and the list show Failed with a reason that names the plugin as disabled (code `plugin_disabled`). No Job or session starts. |
| TC-15.2 | negative | local | Same project; the Claude plugin is Enabled at the platform and disabled only at the org. | 1. Start a run manually on that agent. 2. Open the run page. | The run shows Failed with the same disabled-plugin reason. |
| TC-15.3 | positive | local | Same project; the Claude plugin is Enabled at both levels. | 1. Start a run manually on that agent. | The run starts and does not fail with a disabled-plugin reason. |

#### BR-16: Run in progress survives a disable

| Case    | Type  | Env   | Given | Steps | Expected |
| ------- | ----- | ----- | ----- | ----- | -------- |
| TC-16.1 | state | local | A run on the Claude agent is running on the fake pod. | 1. As platform admin disable the Claude plugin. 2. Watch the run page until the run ends. | The run is not interrupted and ends in its normal final state, not Failed with the disabled-plugin reason. |

#### BR-17: Resume after a disable

| Case    | Type  | Env   | Given | Steps | Expected |
| ------- | ----- | ----- | ----- | ----- | -------- |
| TC-17.1 | state | local | A run on the Claude agent is paused. | 1. As platform admin disable the Claude plugin. 2. As the project member resume the run. | The resume works and the run continues. |
| TC-17.2 | state | local | A run on the Claude agent is stopped; the plugin is then disabled at the org. | 1. Reopen the run. | The reopen works. |

#### BR-18: History stays readable, rows show Unavailable

| Case    | Type     | Env   | Given | Steps | Expected |
| ------- | -------- | ----- | ----- | ----- | -------- |
| TC-18.1 | display  | mock  | The scenario has an agent whose plugin is disabled. | 1. As project admin open the project Agents. | The agent row shows the status "Unavailable". Its only action is a "View" button: no Edit and no menu. The agent configuration is readable. |
| TC-18.2 | display  | mock  | The scenario has a connection whose plugin is disabled. | 1. As project admin open the project Connections. | The connection row shows "Unavailable" and the line "<name> is turned off. Existing settings are kept." |
| TC-18.3 | positive | local | A finished run with a transcript on the Claude agent; the plugin is then disabled. | 1. Open the run page. 2. Open the transcript and the usage view. | The run, its transcript and usage open and show their content. The agent row in Agents shows "Unavailable". |

#### BR-19: Pickers list only plugins enabled at both levels

| Case    | Type                | Env   | Given | Steps | Expected |
| ------- | ------------------- | ----- | ----- | ----- | -------- |
| TC-19.1 | conditional-display | mock  | Scenario: agent plugins A (enabled), B (disabled); connector plugins C (enabled), D (disabled). | 1. As project admin open the add-agent choices. 2. Open the add-connection choices. | Agent choices list A only. Connection choices list C only. |
| TC-19.2 | conditional-display | mock  | Scenario: no agent plugin is enabled. | 1. As project admin open the add-agent choices. | The message "No agents are enabled for this organization. Ask an organization admin." is shown. |
| TC-19.3 | conditional-display | mock  | Scenario: no connector plugin is enabled. | 1. As project admin open the add-connection choices. | The connector picker's existing empty state is shown. |
| TC-19.4 | conditional-display | local | Platform enables Codex; org disables it. | 1. As project admin open the add-agent choices. | Codex is not offered (needs both levels). |
| TC-19.5 | conditional-display | local | Org enables Codex; platform disables it. | 1. As project admin open the add-agent choices. | Codex is not offered. |
| TC-19.6 | conditional-display | local | Codex enabled at both levels. | 1. As project admin open the add-agent choices. | Codex is offered. |

#### BR-20: Create, edit or reconnect on a disabled plugin

| Case    | Type       | Env   | Given | Steps | Expected |
| ------- | ---------- | ----- | ----- | ----- | -------- |
| TC-20.1 | negative   | local | Codex is disabled at the org. Signed in as project admin. | 1. Send `POST /api/projects/<id>/agents` (the agent create route) for a Codex agent. 2. Open the project Agents. | The response is 409 with the code `plugin_unavailable`. No new agent appears. |
| TC-20.2 | negative   | local | An existing agent on Codex; Codex is then disabled at the platform. | 1. Send a request to update that agent (change its name). 2. Open the agent row. | The response is 409 `plugin_unavailable`. The name is unchanged and the row is still viewable. |
| TC-20.3 | negative   | local | An existing connection on a connector plugin; the plugin is then disabled at the org. | 1. Send a request to reconnect (or edit) that connection. 2. Open the project Connections. | The response is 409 `plugin_unavailable`. Nothing is saved; the row shows "Unavailable" and stays viewable. |

#### BR-21: Re-enable restores existing items

| Case    | Type  | Env   | Given | Steps | Expected |
| ------- | ----- | ----- | ----- | ----- | -------- |
| TC-21.1 | state | local | An agent on Claude with a saved credential; Claude disabled at the platform, the agent shows "Unavailable". | 1. As platform admin enable Claude. 2. As project admin open the agent. 3. Start a run on it. | The agent no longer shows "Unavailable". The saved configuration is intact without re-entering the credential. The run starts. |
| TC-21.2 | state | local | A connection on the GitHub plugin; GitHub disabled at the org then enabled again. | 1. Open the project Connections. | The connection is usable again with its saved settings; no secret is asked for. |

#### BR-22: Audit entries

| Case    | Type  | Env   | Given | Steps | Expected |
| ------- | ----- | ----- | ----- | ----- | -------- |
| TC-22.1 | audit | local | Signed in as platform admin. | 1. Disable Codex and then enable it on the platform Plugins page. 2. Open the Platform audit page. | Two entries show the actor, the plugin (Codex) and the new state (Disabled, then Enabled). No secret value appears. |
| TC-22.2 | audit | local | Signed in as org admin. | 1. Disable Codex and then enable it on the org Plugins page. 2. Open the Org audit page. | Two entries show the actor, the plugin and the new state, and no secret value. The org toggle is not on the Platform audit page. |

#### BR-23: Sign-in unchanged

Rerun by name, no new spec (spec ## Testing).

| Case    | Type       | Env            | Given | Steps | Expected |
| ------- | ---------- | -------------- | ----- | ----- | -------- |
| TC-23.1 | compat     | local          | Stack with the dev OIDC issuer and the seeded dev admin. | 1. Run the existing specs `sign-in-oidc`, `login-first-run` and `onboarding-signin`. | All pass with their assertions unchanged: same login page, buttons, redirect. |
| TC-23.2 | compat     | mock           | Mock scenarios for sign-in methods. | 1. Run the existing mock spec `sign-in-methods`. | It passes unchanged. |
| TC-23.3 | compat     | local          | A login whose provider returns an unverified email. | 1. Sign in with it. | The sign-in page shows the same error as before the refactor (the renamed code `LOGIN_EMAIL_NOT_VERIFIED` is mapped to the same message). |

#### BR-24: Login methods unchanged

| Case    | Type   | Env          | Given | Steps | Expected |
| ------- | ------ | ------------ | ----- | ----- | -------- |
| TC-24.1 | compat | local, mock  | Existing platform login methods with saved secrets (including GitHub and GitLab). | 1. Run the existing specs `platform-login-methods` (local and mock) by name. | Pass unchanged: page, plugin choices, fields, guidance and callback URLs are as before. |
| TC-24.2 | compat | local        | A saved GitHub login method created before the refactor. | 1. Sign in with it. | Sign-in works with the saved secret, with no re-entry. |

#### BR-25: Loading, error and failed toggle

| Case    | Type     | Env  | Given | Steps | Expected |
| ------- | -------- | ---- | ----- | ----- | -------- |
| TC-25.1 | feedback-state | mock | Platform admin; the list response is delayed. | 1. Open Platform Admin, then Plugins. | Skeleton rows show a loading state until the list arrives. |
| TC-25.2 | feedback-state | mock | Platform admin; the list request fails with a server error once. | 1. Open the Plugins page. 2. Press Retry. | An error with a "Retry" control shows. After Retry the list loads. |
| TC-25.3 | feedback-state | mock | Org admin; the list request fails with a server error. | 1. Open the org Plugins page. | An error with a "Retry" control shows. |
| TC-25.4 | negative | mock | Platform admin; the PATCH for Codex fails. Codex is Enabled. | 1. Flip "Enable Codex", press "Disable" in the dialog. | A banner shows "Could not disable Codex" with "Request ID: <id>" above the tables. The Codex row still shows Enabled. |
| TC-25.5 | negative | mock | Org admin; the PATCH of a Disabled plugin fails. | 1. Flip its switch. | A banner shows "Could not enable <name>" with a request id. The row still shows Disabled. |
| TC-25.6 | state    | mock | Platform admin; the PATCH is delayed. | 1. Flip an enable switch. | The row shows a busy state ("Working…") with its switch disabled, then the new state. |

#### BR-26: Org isolation

| Case    | Type      | Env   | Given | Steps | Expected |
| ------- | --------- | ----- | ----- | ----- | -------- |
| TC-26.1 | isolation | local | Org A disabled Codex; org B has no setting. Signed in as org A's admin. | 1. Open the org Plugins page. | It shows only org A's state: Codex Disabled. Nothing reveals org B's settings. |
| TC-26.2 | isolation | local | Signed in as org A's admin; org B exists. | 1. Send `GET /api/orgs/<orgB id>/plugins`. 2. Send `PATCH /api/orgs/<orgB id>/plugins/codex` with `{ "enabled": false }`. 3. As org B's admin open the org Plugins page. | Both calls answer 404 (not 403). Org B's Codex row is unchanged. |

### Open questions

- Q1 (BR-15, TC-15.1): The reason text on the failed run is only given as naming the plugin as disabled (Agent calls: generic "plugin disabled"); no source gives the exact wording. Until answered, the case asserts that the reason names the plugin and says it is disabled.
- Q2 (BR-22, TC-22.1, TC-22.2): No source states how an audit entry is worded or laid out on the Platform and Org audit pages. Until answered, the cases assert the entry shows actor, plugin and new state, and no secret.
- Q3 (BR-19, TC-19.3): The connector picker's empty message is "its existing empty state" and no source in the spec states its wording. Until answered, the case asserts that existing empty state is shown.
- Q4 (BR-20, TC-20.1 to TC-20.3): The spec gives no UI path for refused create, edit or reconnect, only the 409 `plugin_unavailable` API answer. Until answered, the cases are API calls plus the row still showing and nothing saved. The exact routes for agent update and connection reconnect are not named in the spec.
- Q5 (BR-3, BR-15, BR-18): Display names of the plugins (for example "Claude", "Codex") are not stated in the spec; the cases write them as the plugin's name and assume the manifest display name.
- Q6 (BR-23, TC-23.3): The spec says the sign-in error messages are unchanged but does not state their text or how the local stack makes a login return an unverified email. Until answered, the case asserts the same error as before the refactor.
- Q7 (BR-15, TC-15.1): The spec does not say which start paths (ticket, comment) are exercised on the local stack; only manual start is a case. Until answered, ticket and comment starts rely on the worker test.
