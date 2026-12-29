# Architecture rules

How the Agent Desk monorepo is layered, which package may depend on which, and where new code goes.
These rules keep the control plane tenant-safe and provider-neutral as it grows from the PoC toward multi-tenant/enterprise.

**Applies to:** `apps/api`, `apps/worker`, `apps/web`, `packages/contracts`, `packages/core`, `packages/db`, and anyone adding a module, table, route, provider or workflow.

Decisions behind these rules: [ADR-0100](../adr/0100-system-architecture-and-layering.md), [ADR-0101](../adr/0101-web-app.md), [ADR-0102](../adr/0102-tenancy-and-data-access.md), [ADR-0105](../adr/0105-provider-plugins-and-connections.md). Where this doc and an ADR disagree, raise it; do not silently pick one. Related: [security.md](security.md), [typescript.md](typescript.md), [backend.md](backend.md), [database.md](database.md), [frontend.md](frontend.md), [testing.md](testing.md).

## 1. Packages and dependency direction

| Package               | Owns                                                                                                                                                        | May import                                                                       |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `packages/contracts`  | Zod request/response schemas, shared enums, route table, typed fetch client (`./client`)                                                                    | `zod` only                                                                       |
| `packages/db`         | Drizzle schema, RLS policies, migrations, `withOrg`, the `SECURITY DEFINER` lookups                                                                         | no workspace package                                                             |
| `packages/plugin-sdk` | Provider plugin SDK: types, plain-data Zod schemas, `PluginError`, contract version, test kit (`./testkit`)                                                 | `zod` only                                                                       |
| `plugins/<provider>`  | One provider package per provider (`@agentdesk/plugin-<provider>`): its code, board and identity plugins, config schema, fixtures                           | `plugin-sdk`, `zod` only                                                         |
| `packages/core`       | Framework-free domain: router, intake pipeline, plugin host + registry (`PROVIDER_PLUGINS`), `KubeGateway`, `SecretStore`, `redact`, `Clock`, config schema | `contracts`, `db`, `plugin-sdk`, `plugins/*` (only `providers/builtin.ts`)       |
| `apps/api`            | NestJS/Fastify: auth, REST, webhook intake, SSE, terminal relay, signals to workflows                                                                       | `contracts`, `db`, `core`, and `@agentdesk/plugin-fake-scm` (dev and test tools) |
| `apps/worker`         | Temporal workflows + activities in a Nest application context                                                                                               | `contracts`, `db`, `core`                                                        |
| `apps/web`            | Vite SPA, TanStack Router, Storybook                                                                                                                        | `contracts` only (see [frontend.md](frontend.md))                                |

```
   apps/web ─────────────► packages/contracts ──► zod
   apps/api, apps/worker ──► packages/core, packages/db, packages/contracts
   packages/core ──► packages/db, packages/contracts, packages/plugin-sdk, plugins/*
   plugins/* ──► packages/plugin-sdk ──► zod
   packages/db ──► no workspace package
```

Rules:

- **MUST** keep arrows pointing one way: `apps/api`, `apps/worker` → `core` → `db` and `contracts`, and `core → plugins/* → plugin-sdk → zod` (plus `core → plugin-sdk`). `db`, `contracts` and `plugin-sdk` import no workspace package. Plugins and the SDK never import `contracts`, `core`, `db` or an app ([ADR-0100](../adr/0100-system-architecture-and-layering.md), [ADR-0105](../adr/0105-provider-plugins-and-connections.md)). _Why:_ a cycle makes `core` untestable without Nest/Temporal and breaks Turbo's build graph.
- **MUST NOT** import one app from another. Signal and workflow names that the api and worker share live in `packages/core/src/temporal-names.ts`. _Why:_ apps deploy as separate images; importing an app drags its runtime into the other.
- **MUST NOT** import NestJS, Temporal worker APIs, Fastify or React in `packages/core`, `packages/db` or `packages/contracts`. _Why:_ core logic must run in Vitest with fakes and stay reusable by both apps.
- **MUST NOT** import `db` or `core` from `apps/web`. _Why:_ the browser bundle must never contain SQL, secrets handling or server config.
- **MUST** import packages by name (`@agentdesk/core`), never by relative path across package roots (`../../packages/core/src`). _Why:_ pnpm strict deps and the `exports` map are the boundary.
- **SHOULD** expose only what callers need through each package's `exports` map; add a subpath export (like `contracts/client`) instead of deep imports.

Enforcement: tooling checks only the plugin boundary (`eslint.config.mjs`, `scripts/check-plugin-boundaries.ts`). An import-boundary lint for the rest of the graph is **(planned)**.

## 2. Contracts first

Every JSON API change starts in `packages/contracts`, then the server, then the client.

- **MUST** add or change the Zod schema in `packages/contracts/src/schemas/*` and the entry in `routes.ts` before implementing the handler. _Why:_ Nest (`ZodPipe`), OpenAPI at `/api/docs`, MSW handlers and the web client all derive from it.
- **MUST** validate every request body, params and query with the route's schema at the edge; handlers receive parsed types only. _Why:_ unvalidated input is the first step of most injection and tenancy bugs.
- **MUST** return errors as RFC 9457 `application/problem+json` (`ProblemSchema`), with `errors[]` of `{ pointer, detail }` for validation failures.
- **MUST NOT** hand-write a request or response type in `apps/*` that duplicates a contract; use `z.infer` exports. _Why:_ drift between api and web is silent until runtime.
- **MUST** keep contract changes additive (new optional fields, new schemas, new routes) while backend and frontend branches run in parallel; renames and removals wait for the merge.
- Non-JSON transports are not in `routes.ts` but are still contracts: SSE payloads live in `schemas/events.ts`; the terminal WebSocket frames and close codes are recorded in [ADR-0110](../adr/0110-live-view-terminal-sse-transcript.md). Change `events.ts` and the ADR together.
- Contract test: every route's response parses with its schema. `routes.test.ts` checks route shape today; full response-parse tests are **(planned)** with the api.

```ts
// Good: handler typed from the contract
import { routes, type CreateRuleRequest } from '@agentdesk/contracts';
// Bad: a local copy that will drift
interface CreateRuleBody {
  command: string;
  labels: string[];
}
```

## 3. Provider seams (plugins)

Provider-agnostic naming is a project-wide rule. GitHub is the first provider, not the model.

- **MUST NOT** use provider names in tables, columns, routes, modules, files, types or enums outside adapters: no `github_*`, `GithubProject`, `installation_id` columns. Use `connection`, `code host`, `board`, `ticket`, `ticketRef`, `repoPath`, `externalId`. _Why:_ GitLab, Bitbucket and Jira are on the roadmap; a provider name in the schema is a migration later.
- **MUST** put all provider specifics (signature headers, delivery ids, installation tokens, `refs/pull/N/head`, ETag polling, token formats) in `plugins/<provider>/`, behind the SDK parts (`ConnectPart`, `WebhookPart`, `BoardPart`, `CodePart`, `DirectoryPart`). _Why:_ the router, intake and workflows must behave identically for every provider.
- **MUST** resolve plugins through the core plugin host and registry keyed by `provider` and capability, never by importing a plugin package from api/worker code (only `core/src/providers/builtin.ts` imports them, plus the api dev module for `@agentdesk/plugin-fake-scm/dev`).
- **MUST** implement the `fake` plugin alongside any seam change, so tests and the local stack (`devbox run dev`) exercise it. _Why:_ the fake is the test seam and the local-dev path.
- **MUST NOT** name a provider anywhere in `apps/web` (components, stories, tests, copy). Provider sentences, links and the allowed origin are plugin manifest data that reaches the web in `ProviderDto` and `WebhookConfigurationDto`; the web branches on that data, never on a provider id or name ([ADR-0101](../adr/0101-web-app.md)). _Why:_ one dialog must serve every provider, and a provider name in the web is a code change per provider.
- **SHOULD** store provider-specific per-connection data in `connections.config` (jsonb) or `external_id`, not new columns.
- Provider-prefixed **config keys** for that provider's own credentials (such as `GITLAB_BASE_URL`) are allowed, but only that provider's plugin reads them. Per-connection credentials, App keys included, live in the `SecretStore`, not in config.

```ts
// Good
const board = host.board(project.boardConnection);
const parsed = await host.parseWebhook(provider, headers, rawBody);
// Bad
import { parseIssueComment } from '@agentdesk/plugin-github-scm/webhook';
```

Same rule for agents: Claude Code specifics belong behind the `AgentRunner` seam (Architecture doc §3) when a second agent arrives.

## 4. Tenancy scoping

The schema is tenant-ready now: every tenant table has `org_id`, Postgres RLS is forced, and the app role cannot bypass it.

- **MUST** read and write tenant tables only through `withOrg(db, orgId, fn)` from `@agentdesk/db`; the plain handle is for non-tenant tables and the definer functions only. _Why:_ it sets `app.org_id` for the transaction, which is what RLS checks.
- **MUST NOT** connect as `agentdesk_owner` or an admin user from request or activity code; only migrations do. _Why:_ the owner role is not subject to the app's RLS path.
- **MUST** use only the six cross-tenant entry points, `resolve_project(...)`, `queued_runs_without_workflow(...)`, `waiting_pending_triggers()` (org and trigger ids only), `pending_invitations_for_email(...)`, `invitation_org_for_email(...)` (the org id only, one invitation id per call, any status) and `platform_org_stats(...)` (ids, counts and timestamps only, at most 100 ids). Adding another `SECURITY DEFINER` function requires security review ([security.md](security.md)).
- **MUST** also filter by `project_id` (and check the caller's access to that project) for project-scoped resources. _Why:_ RLS isolates orgs, not projects; project-level checks are application logic (the API guard, [ADR-0104](../adr/0104-access-control-rbac.md)).
- **MUST** return 404 for a record in another org (it is invisible), never 403. _Why:_ 403 leaks existence.
- **MUST** carry `orgId` in every workflow input, activity input, Kubernetes label (`agentdesk/org-id`) and Secret name (`org-{orgId}-agent-{agentId}`). _Why:_ background work has no session to derive the tenant from.
- **MUST** treat `LISTEN/NOTIFY` payloads as hints: re-read under `withOrg` before sending anything to a client.
- **MUST** add `org_id`, RLS enable+force and the policy to every new table, plus a two-org leak test (see [database.md](database.md)).

## 5. Where new code goes

| You are adding…                                      | Put it in                                                                      | Notes                                                       |
| ---------------------------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| A REST endpoint                                      | schema + route in `contracts`, controller/service in an `apps/api` module      | Module per area: `ProjectsModule`, `RunsModule`, …          |
| Pure domain logic (parsing, routing, guards, prompt) | `packages/core/src/<area>/`                                                    | No Nest/Temporal imports; unit-tested                       |
| Provider-specific behavior                           | `plugins/<provider>/`                                                          | Plus the `fake` counterpart                                 |
| A table, column, policy or migration                 | `packages/db`                                                                  | [database.md](database.md)                                  |
| Durable or long-running work, timers, retries        | `apps/worker` workflow or activity                                             | Not a `setInterval` in api                                  |
| Request-time work (CRUD, intake, SSE, terminal)      | `apps/api`                                                                     | Stateless; scales horizontally                              |
| Kubernetes interaction                               | `KubeGateway` in `packages/core/src/kube/`                                     | Real + fake implementations                                 |
| Secret read/write                                    | `SecretStore` in `packages/core/src/secrets/`                                  | Never Postgres ([security.md](security.md))                 |
| A config value                                       | config schema in `packages/core/src/config.ts` + `.env.example` + chart values | §7                                                          |
| A presentational UI piece                            | `apps/web/src/ds` or `components` + story                                      | No router/Query/Form imports                                |
| Data wiring in the UI                                | `apps/web/src/features/<area>/`                                                | [frontend.md](frontend.md)                                  |
| Deployment shape                                     | `deploy/` (chart, platform, targets)                                           | Planned, [ADR-0113](../adr/0113-build-ci-and-deployment.md) |

## 6. Run lifecycle and state ownership

Statuses: live `queued`, `starting`, `running`, `idle`, `done` and `paused`; final `succeeded`, `failed`, `cancelled`, `timed_out` and `expired` ([ADR-0108](../adr/0108-run-lifecycle.md)). `runs` is the read model; Temporal holds execution state.

| State or field                                                        | Sole writer                                                                                            |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `runs` insert as `queued`                                             | `processTicketEvent` (core), called by webhook intake (api), `PollOnce` (worker), manual run (api, P1) |
| `runs.status` after insert, `started_at`, `finished_at`, `idle_since` | `setRunStatus` / `setRunStatusTx` (worker), with `pg_notify` in the same transaction                   |
| `runs.workflow_id`                                                    | `startRunWorkflow` (core)                                                                              |
| `runs.outbox`                                                         | `postComment` activity (idempotency of start/finish comments)                                          |
| `run_events`                                                          | `setRunStatus` / `setRunStatusTx` and `followPodLogs` activities                                       |
| `poll_cursors`                                                        | `PollOnce` only                                                                                        |
| `inbound_events`                                                      | intake pipeline only                                                                                   |
| Job and per-run Secret `run-{runId}`                                  | `createRunSecretAndJob`, `deleteJob`, `ensureJobGone`, reconcile                                       |

- **MUST NOT** update `runs.status` anywhere except `setRunStatus` / `setRunStatusTx` (`apps/worker/src/activities/run-status.activity.ts`). _Why:_ one writer keeps transitions ordered and NOTIFY consistent.
- **MUST** express user actions (cancel, finish, terminal attach/detach, resume) as signals to `RunWorkflow` from api, never as direct row updates or Job deletes.
- **MUST** ignore transitions out of a final status (`setRunStatus` is a no-op there).
- **MUST** make every activity idempotent (create → 409 is success, delete → 404 is success; comments deduped through `outbox`). _Why:_ Temporal retries and replays activities.
- **MUST NOT** use wall-clock time or randomness inside workflow code; use Temporal timers and pass `Clock` into activities.

## 7. Configuration

- **MUST** read environment variables only through the Zod config schema (`packages/core/src/config.ts`, re-exported to the Nest `ConfigModule` and the worker). _Why:_ startup fails fast on a missing or invalid value instead of failing mid-run.
- **MUST NOT** read `process.env` anywhere else, including tests (build config with `parseConfig({...})`).
- **MUST** add every new key to the schema, `.env.example` and the chart's `agentdesk-config` ConfigMap or Secret contract in the same change.
- **MUST** keep dev-only switches (`AUTH_DEV_LOGIN`, the `fake` ids in `PROVIDER_PLUGINS`, `/dev/*`) rejected by the schema when `NODE_ENV=production`.
- **MUST** pass secrets as config values sourced from Kubernetes Secrets, never commit real values; `.env` is gitignored and `.env.example` holds dev placeholders only.
- **SHOULD** give each key a safe default only when the default is safe in production; otherwise make it required.

## Checklist

```
- [ ] Imports follow apps → core → db/contracts (db imports no workspace package); no app-to-app import; no Nest/Temporal/React in packages
- [ ] API change: schema + routes.ts in contracts first; request validated; problem+json errors; additive only during parallel work
- [ ] No provider name in tables/columns/routes/modules/types; provider code only in plugins/<provider>/ with a fake counterpart
- [ ] DB access only via withOrg; project-scoped queries also filter project_id; cross-org → 404
- [ ] New table has org_id, RLS enable+force, policy, leak test
- [ ] orgId carried in workflow/activity inputs, Kube labels, Secret names
- [ ] Run status written only by setRunStatus; user actions are workflow signals; activities idempotent
- [ ] New config key in config schema + .env.example + chart; no direct process.env
- [ ] Code placed per the "Where new code goes" table
```
