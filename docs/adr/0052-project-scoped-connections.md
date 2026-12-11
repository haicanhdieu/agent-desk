# 0052. Project-scoped connections and per-project GitHub Apps

- Status: Accepted
- Date: 2026-12-09
- Amended by [0053](0053-manual-webhook-configuration.md) (the GitHub App connect form no longer takes a webhook secret)
- Source: [Project-scoped GitHub App design](../superpowers/specs/2026-12-09-project-scoped-github-app-design.md); [plan](../superpowers/plans/2026-12-09-project-scoped-github-app.md); issue #458
- Amends: [0036](0036-rbac-permissions-roles-scope.md) (the five connection permissions become project level), [0039](0039-per-org-connections-and-webhook-fan-out.md) (a connection belongs to one project, not to the org), [0045](0045-provider-plugin-sdk-and-independent-plugin-packages.md) (plugin SDK 2.1.0 seams)

## Context

GitHub App identity and credentials came from deployment config (`GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`), so every project connected through the same App and no project could bring its own. Connections were managed by the org admin, while each project (team) owns its repository and its git setup.

## Decision

- **A connection belongs to one project.** Each project connects its own plugins on a project-level Connections page. A project sees and uses only the connections it owns. There is no platform App and no fallback.
- **Per-project GitHub App.** The project admin enters the App ID, slug and `.pem` key, and optionally a client id, client secret and webhook secret, then installs the App through the project's slug. All of that project's GitHub calls use that App. The setup values are plugin-declared setup fields (SDK 2.1.0: `pattern`, `optional`, `messages`, a secret-file field kind and a setup-field error through `PluginError('conflict', { reason: 'setup_field_invalid', field })`), so generic code holds no provider names (rule 3). The key is held in a pending-setup Secret `org-<org>-connect-setup-<project>-<provider>` (one slot, overwritten per start, deleted on complete) and then in the connection's own Secret; never in Postgres, logs or audit entries.
- **Permissions move to project level.** `connection:create`, `connection:read` and the `connection-user-mapping:*` permissions are project level instead of org level. No role or permission row changes and there is no role migration: member and viewer hold none of them and so cannot open the Connections or Repository and board pages. An org-scope grant still covers every project; a project grant never yields an org-level permission. `GET /projects/:projectId` and the health document stay `project:read`, and Check now stays `run:create`.
- **Routes.** Connection routes live under `/projects/:projectId/connections`, each with a `routeAccess` entry. The org connection routes are retired. The install callback keeps its path and re-checks membership, suspension and project-level `connection:create` from the signed state.
- **Repository and board per project.** A project sets, switches or clears its repository and board sides from its own connections; a project can exist with no repository. Migrations 0065 and 0066 add the owner column and the project-owner guard; 0067 makes the owner required in a later release: a BEFORE INSERT trigger blocks new owner-null rows; 0067 sets NOT NULL and drops it. A bootstrap step copies each existing org connection to one connection per project that used it, with its Secret. Migration 0068 adds `runs.code_connection_id` and `runs.repo_path` (nullable, no foreign key, backfilled for started runs): the worker stamps them once at a run's first start, and resume is refused when the stamp differs from the project's current code side (BR-10). The copy step repoints the stamp with the project.
- **Deployment keys removed.** `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_PRIVATE_KEY` and `GITHUB_WEBHOOK_SECRET` are gone. `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` stay for GitHub sign-in only ([0047](0047-sign-in-separate-from-linked-accounts-and-connections.md)). The global GitHub webhook route has no secret; each connection verifies with its own secret.
- **Reconnect and the account.** Reconnect keeps the connection and must be for the same account. Where the method brings the project's own App (it declares setup fields), another App gives that account a new external id, so a matching account name also counts and the id is updated. A plugin that declares setup fields must therefore return an account name that is unique at the provider. Accepted call: a login is not an immutable identity, so if the owner renames or deletes the account, a new owner of that login who brings their own App could be matched by a reconnect and inherit the row's repository and board settings; this needs `connection:create` in the project, and the same person could connect that account as a new connection anyway.

## Consequences

- Old connections that used the deployment App lose their key and read as needing reconnect (PAT connections are unaffected). The project admin reconnects with the project's own App.
- Provider webhooks registered by the old code are not removed: delete them by hand at the provider. Comments on a webhook side between the upgrade and the re-registration are missed; polling sides are unaffected.
- A board switch makes older runs read as the new provider (runs derive the provider by join). Accepted.
- Rollback is forward-only: restore from backup, because the old code cannot read null connection ids.
- Sensitive paths: secrets and tokens, webhooks, auth, RLS and `withOrg`, migrations and the run Job token mint. Each change gets `review:sensitive` and a high-effort security review.
