# 0105. Provider plugins and connections

- Status: Accepted
- Last verified: 2026-12-16 against 687979dc5a5c1ebd50f499e5ef4eadc63501b60c
- Replaces: ADR-0005 (adapter seams), ADR-0039 (connections part), ADR-0045, ADR-0047 (connections side), ADR-0051, ADR-0052, ADR-0054 (credentials)

## Scope

How a plugin is built and named: provider (connector) plugins (GitHub, GitLab, Jira, Trello, the fake), agent plugins (Claude Code, Codex, OpenCode) and login plugins. This ADR also covers how a project connects to a provider, where its credentials live, and how a provider user maps to an Agent Desk user. Webhook routes, trigger modes and who may start a run are in [0106](0106-ticket-intake-and-triggers.md). Which login methods exist, how they are stored and how a platform admin manages them are in [0103](0103-identity-sign-in-and-orgs.md); this ADR holds the login plugin contract. Permission rules are in [0104](0104-access-control-rbac.md). The general naming and layering rules are in [0100](0100-system-architecture-and-layering.md).

## Decision

**Plugin parts and boundaries**

- Each plugin is its own workspace package under `plugins/`, named for what it is: a connector `plugins/<provider>-scm` or `plugins/<provider>-tracker` (`@agentdesk/plugin-<provider>-scm`), an agent `plugins/<id>-agent` (`@agentdesk/plugin-<id>-agent`) or a login `plugins/<id>-login` (`@agentdesk/plugin-<id>-login`). It MUST import only `@agentdesk/plugin-sdk`, `zod` and Node built-ins, never `contracts`, `core`, `db` or an app. Lint and a script enforce this. `eslint.config.mjs`, `scripts/check-plugin-boundaries.ts`
- Plugins run in the api and worker processes. GitLab running `git` as a child process in the api is an existing exception, not a pattern to copy. `plugins/gitlab-scm/src/git.ts`
- A provider runtime has these parts: `connect` (required), `webhook`, `webhookAdmin`, `board`, `code` and `directory`. The manifest `offers` says which of `code`, `board` and `directory` it serves. `packages/plugin-sdk/src/plugins.ts`, `packages/plugin-sdk/src/manifest.ts`
- `PluginDeps.fetch` is a guarded fetch: it refuses localhost, IP literals that are not public, a name that resolves to a non-public address when it connects, and a redirect to either (each hop is checked, at most 5). `packages/core/src/providers/registry.ts`
- A plugin receives only `PluginDeps` (`config`, `fetch`, `now`, `publicOrigin`, `log`) and one `ConnectionContext` per call (connection id, external id, config, credential). It never sees the database, the SecretStore or another connection. `packages/core/src/providers/registry.ts`, `packages/core/src/providers/host.ts`
- Every SDK input and output MUST be plain data described by Zod (no `Buffer`, class or function). Webhook bodies cross as strings. `packages/plugin-sdk/src/values.ts`
- A plugin MUST throw only `PluginError`. Its message is always the code (`reauth`, `unavailable`, `rate_limited`, `not_found`, `conflict`, `bad_signature`), never provider text. `packages/plugin-sdk/src/errors.ts`
- `packages/core/src/providers/builtin.ts` is the only place that imports plugin packages. Apps do not, except the api dev module, which uses `@agentdesk/plugin-fake-scm` and `@agentdesk/plugin-fake-scm/dev`. `packages/core/src/providers/builtin.ts`, `apps/api/src/dev/fake.controller.ts`
- Each manifest's `secretShapes` feed run-output redaction. `packages/core/src/providers/registry.ts`
- Generic code MUST hold no provider names. Provider texts, links, setup fields and webhook steps are manifest data that the web renders as-is. `packages/plugin-sdk/src/manifest.ts`

**Registry and versioning**

- `PROVIDER_PLUGINS` lists the installed plugin ids in one namespace: connector capabilities (`<provider>-code`, `<provider>-board`) and agents (`claude-agent`, `codex-agent`, `opencode-agent`). The default is `github-code,github-board,claude-agent,codex-agent,opencode-agent`. An unknown id, or an id offered by more than one package, stops boot. A provider whose capabilities are all unlisted is left out, and so is an agent not listed. `packages/core/src/config.ts`, `packages/core/src/providers/registry.ts`, `packages/core/src/agents/registry.ts`, `packages/core/src/plugins/ids.ts`
- `CONTRACT_VERSION` is semver, currently 2.6.0 (2.5.0 added the login plugin contract, 2.6.0 the agent plugin contract). The registries leave out, with a warning log, a connector or agent plugin whose manifest major differs. Within a major, changes MUST be additive only (new optional methods or fields). Removing, renaming or making something required is a major bump. Each manifest declares the `contractVersion` it was built for. `packages/plugin-sdk/src/version.ts`
- Deprecated `registerWebhook` and `registerWebhookTarget` stay in the type so older plugins still load. The host never calls them. `packages/plugin-sdk/src/plugins.ts`
- Each plugin MUST run the SDK test kit against recorded fixtures (the fake runs it against its own local store). An SDK change MUST update the test kit and the fake plugin. `packages/plugin-sdk/src/testkit`, `plugins/fake-scm/test/contract.test.ts`

**Connections and ownership**

- A connection belongs to one project in one org (`connections.owner_project_id`). It is unique on (org, owner project, provider, external id). A project sees and uses only the connections it owns. The same provider account in another project is a separate connection. `packages/db/src/schema/app.ts`, `packages/db/migrations/0065_connection_owner_project.sql`
- `connection:create`, `connection:read` and `connection-user-mapping:{read,create,delete}` are project-level permissions. Every connection route lives under `/api/projects/:projectId/...` and has a `routeAccess` entry. `packages/contracts/src/access.ts`, `packages/contracts/src/route-access.ts`
- The redirect install callback `GET /api/connections/:provider/callback` has user scope in the guard. The service itself re-checks membership, suspension and project-level `connection:create` against the org and project in the signed state. `apps/api/src/access/route-entry.ts`, `apps/api/src/connections/connections.service.ts`
- GitHub Apps are per project. The project admin enters the App id, slug and `.pem` key as plugin-declared setup fields. There are no deployment GitHub App keys and no deployment GitHub sign-in keys: GitHub sign-in is a login method ([0103](0103-identity-sign-in-and-orgs.md)). `plugins/github-scm/src/manifest.ts`, `plugins/github-scm/src/config.ts`
- Setup values typed before a redirect are kept only in the SecretStore as `org-{orgId}-connect-setup-{projectId}-{provider}`, and are deleted on completion. `packages/core/src/providers/credential.ts`
- A reconnect keeps the row and is checked against the connection's existing account. With the project's own App, a reconnect through another installation reuses the row only when its immutable provider account id (`config.accountId`, set by the GitHub plugin) equals the stored one; the account name never decides, and a missing id on either side refuses. `apps/api/src/connections/connections.service.ts`, `plugins/github-scm/src/connect.ts` `apps/api/src/connections/connections.service.ts`
- If a side of the project uses the connection, disconnect is refused while any run of the project is in progress. Otherwise it clears those sides, removes managed webhooks (best effort), deletes the row and deletes both Secrets. `apps/api/src/connections/connections.service.ts`

**Credentials**

- A connection's credential MUST live only in the SecretStore as `org-{orgId}-connection-{id}`, and its webhook secret as `org-{orgId}-connection-{id}-webhook`. A plugin never sees the webhook secret through `ConnectionContext`. `packages/core/src/providers/credential.ts`
- GitLab connects with a pasted token by one of two form methods, `bot` (a service account, project or group access token) or `pat` (the person's personal access token); neither is OAuth, so there is no `GITLAB_CLIENT_*` setting. Connect calls `GET /user` and `GET /personal_access_tokens/self`, refuses a kind that does not fit the method, a missing `api` or `write_repository` scope and an inactive or expired token (a token with no expiry is accepted), and answers every refusal as `setup_field_invalid` on the `token` field. `plugins/gitlab-scm/src/connect.ts`, `plugins/gitlab-scm/src/manifest.ts`
- Jira connects with one form method, `token`: the site (`https://<name>.atlassian.net`, no path or port, pinned to Atlassian Cloud before any token is sent), the account email and an Atlassian API token. There is no OAuth (3LO) and no `JIRA_CLIENT_*` setting; connect creates no webhook and chooses no trigger mode. A classic token is tried against the site itself. A scoped token is refused there (401 or 403), so connect reads the unauthenticated `GET <site>/_edge/tenant_info` and retries through `https://api.atlassian.com/ex/jira/<cloudId>`; the working base is saved in the non-secret `config.apiBase`, and every later call uses it. Only `email` and `apiToken` are credential. The external id is `<site host>:<accountId>`, so a second site never takes over the first site's connection. `plugins/jira-tracker/src/connect.ts`, `plugins/jira-tracker/src/client.ts`
- Jira connect answers a refusal as `setup_field_invalid` on the field at fault: `site` (empty, not an Atlassian Cloud address, unknown site or unusable cloud id), `email` or `apiToken` (empty, or Jira answered 401, which does not say which of email and token is wrong). A 403 or a CAPTCHA lockout carries no field and `upstreamStatus` 403: the dialog shows the manifest's whole-form `refused` message, never "token refused". The API answers that fieldless refusal as the 409 reauthorization problem, which the dialog shows as the whole-form banner; it saves nothing and marks no connection `revoked`, on a reconnect too. The API does this for any plugin that throws `setup_field_invalid` without a declared field, and its problem text ("must be connected again") then does not fit a lockout; only Jira throws it today, and the dialog shows the manifest's text, not the API's. `apps/api/src/connections/connections.service.ts`. A site that does not answer is `unavailable`, not a refusal. Nothing is saved on any of these. `plugins/jira-tracker/src/connect.ts`, `plugins/jira-tracker/src/manifest.ts`
- Jira call failures map to one code each: 401 is `reauth` (the only one that moves a connection to `needs_reconnect`); 403 and a CAPTCHA lockout (`X-Seraph-LoginReason`, on a 401 or 403) are `unavailable`; 429, and 503 with `Retry-After`, are `rate_limited` with `retryAfter` set to the named wait (default 60 s, at most 3600 s) plus a random 0 to 10% of it, at most 10 s, so the wait is never shortened; 404 is `not_found`; 409 is `conflict`; anything else is `unavailable`. A connection hit by a 403, a lockout or a 503 shows unavailable while it lasts and recovers when Jira answers again. `plugins/jira-tracker/src/client.ts`
- A Jira reconnect (new email or token, or a scoped token in place of a classic one) keeps the webhook secret and the trigger mode: connect hands back no webhook secret and Jira is not a managed-webhook provider, so no provider call is made and the stored secret and ready flag are left alone. `apps/api/src/connections/connections.service.ts`
- A GitLab connection's identity is its external id: `project:<id>` for a project token (bot username `project_<id>_bot*`), `group:<id>` for a group token, the user id for a service account or personal token. Replacing the token with one of the same identity keeps the connection, its mappings and its webhook; another identity answers 409. A project or group connection also keeps the token user's id in the non-secret `config.userId` (replaced on reconnect): that id, not a username, decides which comments are the desk's own. `plugins/gitlab-scm/src/connect.ts`
- A manifest may declare `webhookSetup.issuedSecret` (label, help, optional pattern and invalid text) when the provider generates the webhook secret itself: the dialog then asks the person to paste it, and the API refuses a secret that does not match the pattern. `packages/plugin-sdk/src/manifest.ts`, `apps/api/src/connections/connections.service.ts`
- Trello holds its own API key, token and secret per connection. There are no deployment Trello variables. `completeConnect` returns the secret as `webhookSecret`. `plugins/trello-tracker/src/config.ts`, `plugins/trello-tracker/src/connect.ts`
- OAuth refresh runs in the host, one at a time per connection, under `pg_advisory_xact_lock(hashtext('connection-refresh:' || id))`. It refreshes within 60 s of expiry. `packages/core/src/providers/host.ts`
- A `reauth` from any plugin call, or from a refresh, sets the connection `status` to `revoked`. The API shows that as health `needs_reconnect`. `packages/core/src/providers/host.ts`, `packages/core/src/providers/to-dto.ts`

**Agent plugins**

- An agent plugin (`AgentPackage`) is separate from a provider runtime. It has a `manifest` (id, `contractVersion`, display name, logo, `capabilities`, optional `pricing.provider`, `secretShapes`) and `create(deps)` returning a runtime with `credentialEnv`, `launchEnv`, `listModels` and `checkConnection`. `defineAgentPackage` parses the manifest and refuses another contract major. The plugin id is `<id>-agent` (`agentPluginId`). `packages/plugin-sdk/src/agent.ts`
- Built in: `claude`, `codex` and `opencode` (`plugins/<id>-agent`). The agent registry holds those whose `<id>-agent` is in `PROVIDER_PLUGINS` and whose manifest major matches; core and the apps look an agent up by its manifest id with `AgentRegistry.get`, and there is no agent kind enum. `packages/core/src/providers/builtin.ts`, `packages/core/src/agents/registry.ts`
- Agent behaviour (models, credentials, launch env, effort) is in [0111](0111-agents-models-prompts-usage.md). Whether an installed agent or connector may be used by an org is in [0114](0114-plugin-availability.md).

**Login plugins**

- A login plugin (`LoginPackage`) is separate from a provider runtime. It has a `manifest` (id, `contractVersion`, display name, logo, `fields`, setup `guidance`), a `config` Zod schema for the non-secret field values, and `create({ fetch })` returning a runtime with `describe(config)` (endpoints as a discovery URL or authorization and token URLs, scopes, `pkce`) and `profile({ tokens, fetch, config })` (subject, email, `emailVerified`, name, handle). `defineLoginPackage` parses the manifest. `packages/plugin-sdk/src/login.ts`
- The manifest `fields` MUST include a text field `clientId` and a secret field `clientSecret`; the host passes both to the auth library. Every other secret field is stored with them. Guidance steps may use the token `{callbackUrl}`. `packages/plugin-sdk/src/login.ts`
- Built in: `github`, `gitlab`, `google`, `keycloak` and `oidc`, one package each (`plugins/<id>-login`); the GitHub and GitLab provider packages hold no login code. The oidc plugin refuses an http issuer, except the variant the host passes while dev login is on and production is off: then the registry gives the plugin the dev flag and swaps the plugin's `configFor(true)` schema in for `config`, so the saved-config check accepts an http issuer too. `packages/core/src/providers/builtin.ts`, `packages/core/src/login/registry.ts`, `plugins/oidc-login/src/login.ts`
- The host resolves a stored row to a method only when its plugin is known, its config passes the plugin's schema and `clientId` and the `clientSecret` secret are set. A plugin never sees the database or the SecretStore: it gets the config values and the tokens of one sign-in. `packages/core/src/login/resolve.ts`
- The `fetch` a login plugin gets is the guarded one (public addresses only) unless dev login is on and `NODE_ENV` is not production, when it is plain `fetch` so the local fake issuer can answer. `apps/api/src/auth/auth-facade.ts`
- Unlike provider plugins, a login plugin whose manifest major differs from `CONTRACT_VERSION`, or whose id is a duplicate, stops the api at boot (the registry throws). `packages/core/src/login/registry.ts`
- The SDK test kit has a login suite that every login plugin MUST run. `packages/plugin-sdk/src/testkit/login.ts`

**Provider users**

- A project admin maps a provider user id on one connection to an org member (`provider_user_mappings`). The provider user id is the identity, and the login is only a label. Mapping rows are never updated. Removing a member deletes their mappings. `apps/api/src/user-mappings/user-mappings.service.ts`, `apps/api/src/members/members.service.ts`
- The `directory` part (`listUsers`, `lookupUser`) feeds the mapping page. A mapping lookup is always filtered by connection id. `packages/core/src/access/provider-user-mapping.ts`
- There is no account linking. The linked-accounts routes and table are gone (migration 0064).
- The commit author follows the run owner only. It is the owner's oldest mapping on the run's code connection (through the plugin's `commitIdentity`), else the owner's Agent Desk name and email, else the bot. The trigger comment's author never decides it. `packages/core/src/run-author.ts`, `packages/core/src/access/provider-user-mapping.ts`

## Why

Separate packages with a plain-data SDK keep core, db, contracts and the apps free of provider names, and leave room to run a plugin out of process later. Per-project connections and Apps let each team bring its own provider identity. A mapping made by an admin is a narrower trust root than OAuth links that people make themselves.

- Rejected: provider code in `core/src/adapters` (couples core to each provider).
- Rejected: deployment-wide GitHub App or Trello keys (every project shares one identity).
- Rejected: Atlassian OAuth 2.0 (3LO) for Jira (needs an OAuth app per deployment and a refresh flow; the API token, scoped or not, covers read and comment).
- Rejected: a managed Jira webhook (the token way has no webhook-management grant; the admin-created webhook with a shared secret needs the Administer Jira permission, so the person who has it sets it up by hand).
- Rejected: people linking their own provider accounts (needs an OAuth app per provider; a login an attacker can try to claim).

## Consequences and known gaps

- Migration `0067_connection_owner_not_null.sql` is not yet in the drizzle journal, so `owner_project_id` is still nullable. A BEFORE INSERT trigger blocks new rows without an owner. Webhooks for a connection with no owner are ignored. Because Postgres treats NULLs as distinct, the unique key does not dedupe rows with a null owner.
- The manifest field `returnsInFragment` and the web page `/provider-return/:kind/:provider` still exist. The API routes they post to (`POST /api/connections/:provider/callback`, `/api/me/linked-accounts/...`) do not, and no built-in plugin sets the field. The landing flow is dead code. `apps/web/src/app/routes/provider-return.$kind.$provider.tsx`
- The owner's Agent Desk email appears in commits when the owner has no mapping on the code connection.
- Built-in connector manifests declare different minor versions (GitHub 2.1.0, Trello 2.3.0, Jira, GitLab and the fake 2.4.0); agent and login manifests use the current `CONTRACT_VERSION`. All are major 2, so all load.
- Plugins still run inside the api and worker processes; running them out of process is not built. Only `fetch` is guarded; a plugin can still use Node built-ins directly.
- The guard blocks a self-hosted GitLab on a private or loopback address; there is no allow-list. `packages/core/src/providers/registry.ts`
- A GitLab group access token (bot username `group_<id>_bot`) is refused for run pods, because it reaches every repo in the group. A personal or project token still reaches everything its user or project can see; a per-run, repo-scoped GitLab token is not built. `plugins/gitlab-scm/src/code.ts`
- Own-App connection rows made before `config.accountId` existed are refused on a new installation id until reconnected once on the same installation.
- A login plugin's `fetch` is guarded, so a Keycloak or OIDC issuer on a private address fails at the profile read (the oidc plugin fetches discovery and the userinfo endpoint through it); there is no allow-list. The auth library (better-auth) fetches the discovery document and the token endpoint itself, outside the guard; it only redirects the browser to the authorization endpoint. `apps/api/src/auth/auth-facade.ts`
- Breaking change: the agent kind (`claude`, `codex`, `opencode`) is now a plugin id string, and the adapters in `core` are gone. An operator whose `PROVIDER_PLUGINS` does not name `claude-agent`, `codex-agent` and `opencode-agent` loses those agents: the api refuses to create or change one (422 for an id that is not installed). Add the ids before upgrading ([0114](0114-plugin-availability.md)).
- A new agent or login plugin needs its package and a line in `builtin.ts`; an agent also needs a runner folder in `images/runner/agents`. There is no out-of-tree loading.
- Sensitive paths: plugin, connection, credential and webhook code get `review:sensitive` and a high-effort security review.

## Related

- [0100](0100-system-architecture-and-layering.md), [0103](0103-identity-sign-in-and-orgs.md), [0104](0104-access-control-rbac.md), [0114](0114-plugin-availability.md), [0106](0106-ticket-intake-and-triggers.md), [0107](0107-run-sandbox-and-secrets.md), [0112](0112-skills-store-and-writes.md)
- Issues #399, #400, #440, #458, #469
