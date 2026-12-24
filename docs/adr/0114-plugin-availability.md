# 0114. Plugin availability

- Status: Accepted
- Last verified: 2026-12-16 against 780a025b; the repo plugin preview statements on 2026-12-24 against 1a7539a7
- Replaces: none

## Scope

Which installed agent and connector plugins a platform, an organization and a project may use, and what happens when one is switched off. Plugin parts, contract and naming are in [0105](0105-provider-plugins-and-connections.md). Login plugins are not covered: they are rows of `platform_login_methods` ([0103](0103-identity-sign-in-and-orgs.md)). Permissions are in [0104](0104-access-control-rbac.md).

## Decision

**Hierarchy**

- A plugin is usable for an org only when it is installed (named in `PROVIDER_PLUGINS`), enabled at the platform and enabled for the org: `(platform row ?? PLUGINS_DEFAULT_ENABLED) AND (org row ?? true)`. The env default applies at the platform level only; an org with no row is enabled. `packages/core/src/plugins/availability.ts`
- Settings are stored per capability plugin id: `<id>-agent` for an agent, `<id>-code` and `<id>-board` for a connector. They live in `platform_plugin_settings` (no org, no RLS) and `org_plugin_settings` (`org_id` plus RLS, read and written under `withOrg`). The id must match `^[a-z][a-z0-9-]{1,31}$`. `packages/db/migrations/0074_plugin_settings.sql`
- An org row is kept while the platform disables the plugin and applies again when the platform re-enables it. `packages/core/src/plugins/availability.ts`
- A plugin counts as one switch: the platform and org routes write the row of every capability the plugin offers, together with the audit row, in one transaction. A connector is shown enabled while any capability is. `apps/api/src/plugins/plugins.service.ts`
- There is no project-level switch. A project picks from the plugins that are effective for its org: connectors (and their capabilities) and agents, each with its manifest data. `apps/api/src/plugins/plugins.service.ts`
- The kinds of a plugin come from what it offers, never from a stored value: an agent is `agent`, a connector gets `repo` for the code capability and `board` for the board capability. The platform and org pages show one list with these kinds as chips and a kind filter. `apps/api/src/plugins/plugins.service.ts`
- Login plugins have no availability setting and are never listed. `apps/api/src/plugins/plugins.service.ts`

**Routes**

- Routes use the short plugin id (`claude`, `github`), never the capability id. A capability id, an uninstalled id or an unknown id is 404. `apps/api/src/plugins/plugins.service.ts`
- `GET /api/platform/plugins` and `PATCH /api/platform/plugins/:pluginId`: `platform-setting:read` and `platform-setting:update`, platform routes. `packages/contracts/src/route-access.ts`
- `GET /api/orgs/:orgId/plugins` and `PATCH /api/orgs/:orgId/plugins/:pluginId`: `plugin-setting:read` and `plugin-setting:update`, org level (never from a project grant). The list holds only plugins the platform allows, and a PATCH of a plugin the platform disabled is 404 with nothing saved. `owner` and `admin` hold both permissions. `packages/contracts/src/access.ts`, `packages/db/migrations/0075_plugin_setting_permissions.sql`
- `GET /api/orgs/:orgId/available-plugins` (`project:create`, org level) feeds the project wizard. `GET /api/projects/:projectId/available-plugins` (`project:read`, project level) feeds the project's pickers. Both return the effective plugins of the org. `packages/contracts/src/route-access.ts`
- `GET /api/projects/:projectId/plugins` (`setup:read`, project level) is unrelated to plugin availability: it previews the repo's own agent plugins that the runner will install ([0107](0107-run-sandbox-and-secrets.md)). It reads only the settings file the project's default agent's manifest names (today Claude's `.claude/settings.json`) and answers it as `settingsPath`. For a default agent with none, or no default agent, `settingsPath` is null and the list is empty, with no fallback to another agent's file; the web panel then shows the results of the selected runner's last setup test. `apps/api/src/setup/plugins.service.ts`, `packages/contracts/src/schemas/setup.ts`, `apps/web/src/features/setup-script/map.ts`
- Every change writes a typed `plugin.enabled` or `plugin.disabled` row (target type `plugin`, payload plugin id and kinds) to `platform_audit_log` or the org `audit_log`. `apps/api/src/plugins/plugins.service.ts`

**Hard disable**

- Disabling does not delete anything: agents, connections and their credentials stay as saved. `apps/api/src/plugins/plugins.service.ts`
- A connection connect, reconnect or edit on a disabled connector is refused 409 `plugin_unavailable`. `apps/api/src/connections/connections.service.ts`
- Creating, updating, testing or making default an agent, saving its credential and listing its live models on a disabled agent plugin are refused 409 `plugin_unavailable` before any credential or token work. Reads are not gated. A kind that is not installed (or is on the coming-soon list) is 422 on `/provider`. `apps/api/src/agents/agents.service.ts`
- Intake ignores an event of a connector that has no enabled capability for the org: nothing is stored and no run starts. The check needs an org, so it runs on the per-connection webhook route and the dev fake route; the provider-wide webhook route that has no org (dev only) skips it. `apps/api/src/intake/intake.service.ts`
- The worker's plugin host is built with the same availability check, so poll and comment intake bind a connector disabled for the org like a removed plugin and start no run. `apps/worker/src/worker.module.ts`, `packages/core/src/providers/host.ts`
- A new run whose agent plugin is not installed or not enabled for the org fails for good: the run gets failure code `plugin_disabled` and no Secret or Job is made. A run already started, paused or stopped can still resume. A worker built without an availability check fails every new run this way. `apps/worker/src/activities/run.activities.impl.ts`, `packages/contracts/src/schemas/runs.ts`
- Availability is read from the database on every check (no cache), in the api and in the worker. `packages/core/src/plugins/availability.ts`

## Why

Operators need to take a plugin out of use for the whole deployment or for one org without removing its package or its saved data, and to bring it back later. Keeping the rows and the saved settings makes a switch reversible. Storing settings per capability keeps connector code and board independent while the UI shows one switch.

- Rejected: a project-level switch (a project already chooses what it connects; the org decides what is offered).
- Rejected: caching availability (a disable must hold on the next call in every process).

## Consequences and known gaps

- Reads of an existing connection or agent of a disabled plugin still work. Only the entry points named above are gated.
- A resume is exempt for a disabled agent plugin, but a paused or in-flight run on a connector disabled for the org fails at the host bind, like a removed plugin. `packages/core/src/providers/host.ts`
- `PLUGINS_DEFAULT_ENABLED=false` makes every installed plugin opt-in at the platform level; org rows then only narrow it.
- The org plugin list leaves out a plugin the platform disabled, so an org admin cannot see why it is missing.
- The repo plugin preview checks ids only: it leaves out an id the runner would report as failed, and lists as `will_install` a plugin whose marketplace source the runner cannot use. `packages/core/src/plugins/select-plugins.ts`

## Related

- [0100](0100-system-architecture-and-layering.md), [0102](0102-tenancy-and-data-access.md), [0103](0103-identity-sign-in-and-orgs.md), [0104](0104-access-control-rbac.md), [0105](0105-provider-plugins-and-connections.md), [0108](0108-run-lifecycle.md), [0111](0111-agents-models-prompts-usage.md)
- Issue #515
