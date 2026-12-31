# 0100. System architecture and layering

- Status: Accepted
- Last verified: the `PROVIDER_PLUGINS` default on 2026-12-31 against 6b4288d5; the plugin package list and the `db` dependency on 2026-12-29 against d7c8a500; the rest 2026-12-16 against ecca6daf
- Replaces: ADR-0001, ADR-0002, ADR-0004, ADR-0005 (naming rule), ADR-0028 (list API), ADR-0045 (package boundaries)

## Scope

The workspace, the dependency direction between packages, how the backend runs, the API contract, provider-neutral naming and list pagination. The web app is in [0101](0101-web-app.md), tenant data access in [0102](0102-tenancy-and-data-access.md), route authorization in [0104](0104-access-control-rbac.md), provider plugins in [0105](0105-provider-plugins-and-connections.md), images and CI in [0113](0113-build-ci-and-deployment.md).

## Decision

### Workspace

- One pnpm workspace with Turborepo. The globs are `apps/*`, `packages/*`, `plugins/*` and `images/*`. `pnpm-workspace.yaml`, `turbo.json`
- `apps/api` (HTTP, auth, webhook intake, SSE, terminal relay), `apps/worker` (Temporal workflows and activities), `apps/web` (SPA), `packages/contracts` (API schemas and routes), `packages/core` (domain logic, gateways, plugin registry), `packages/db` (schema, migrations, `withOrg`), `packages/plugin-sdk`, one package per plugin under `plugins/`, named by kind ([0105](0105-provider-plugins-and-connections.md)): `*-scm` (`fake`, `github`, `gitlab`), `*-tracker` (`jira`, `trello`), `*-agent` (`claude`, `codex`, `opencode`) and `*-login` (`github`, `gitlab`, `google`, `keycloak`, `oidc`), and `images/runner` (the run pod image). `apps`, `packages`, `plugins`, `images`

### Dependency direction

- Workspace dependencies MUST follow this graph. `apps/api/package.json`, `apps/worker/package.json`, `apps/web/package.json`, `packages/core/package.json`

| Package                                   | May depend on                                                     |
| ----------------------------------------- | ----------------------------------------------------------------- |
| `apps/web`                                | `contracts`                                                       |
| `apps/api`                                | `core`, `db`, `contracts`, `plugin-fake-scm` (dev and test tools) |
| `apps/worker`                             | `core`, `db`, `contracts`                                         |
| `packages/core`                           | `db`, `contracts`, `plugin-sdk`, the plugin packages              |
| `plugins/*`                               | `plugin-sdk`                                                      |
| `db`, `contracts`, `plugin-sdk`, `runner` | no workspace package                                              |

- No app imports another app. `apps`
- In `core`, only `providers/builtin.ts` imports the plugin packages. `packages/core/src/providers/builtin.ts`
- A plugin imports only `@agentdesk/plugin-sdk` among workspace packages, and no relative import leaves its package. The SDK imports no workspace package. ESLint and the root `lint` script enforce this. `eslint.config.mjs`, `scripts/check-plugin-boundaries.ts`

### Runtime

- The api is NestJS on the Fastify adapter. The worker is a Nest application context that runs a Temporal worker. `apps/api/src/bootstrap.ts`, `apps/worker/src/main.ts`
- Both run TypeScript source through `tsx`, in development and in their images. There is no compiled output. `apps/api/Dockerfile`, `apps/worker/Dockerfile`
- Nest injection MUST name its token with `@Inject(...)`: `tsx` emits no decorator type metadata. `apps/api/src/projects/projects.controller.ts`
- `GET /healthz` is liveness and needs no database; `GET /readyz` checks Postgres and Temporal. Until the api's boot steps finish, every route but `/healthz` answers 503. `apps/api/src/health/health.controller.ts`, `apps/api/src/bootstrap.ts`

### Contracts

- API changes start in `packages/contracts`: Zod schemas, enums, the route table, the `routeAccess` table and the typed client. Apps MUST NOT redeclare these types. `packages/contracts/src/routes.ts`, `packages/contracts/src/route-access.ts`, `packages/contracts/src/client/api.ts`
- A controller for a contract route takes its path with `routePath(routes.…)` and validates params, query and body with `ZodPipe` over the route's schema. `apps/api/src/common/route-path.ts`, `apps/api/src/common/zod-validation.ts`
- Errors are `application/problem+json` with `type`, `title`, `status`, `requestId`, and optionally `detail` and `errors[]` of `{ pointer, detail }`. A 500 carries no detail; unexpected error text and provider messages never reach the client. `apps/api/src/common/problem.filter.ts`
- Every response carries `x-request-id`. A caller's value is kept only when short and log-safe. `apps/api/src/bootstrap.ts`
- Swagger UI is served at `/api/docs` (JSON at `/api/docs/json`), with no session required, only when `NODE_ENV` is not `production`; in production both answer 404. `apps/api/src/bootstrap.ts`
- The client parses responses with the route schema outside production mode only. It sends the pinned org header and reports 401 and org mismatch to hooks. `packages/contracts/src/client/api.ts`

### Provider-neutral naming

- Tables, columns, types, modules and routes MUST use generic concepts (connection, code, board, ticket source). Provider code goes in the provider's packages under `plugins/`. `packages/db/src/schema/app.ts`, `plugins`
- The names that exist on purpose, and MUST NOT be read as a licence for more:
  - deployment config that selects plugins (`PROVIDER_PLUGINS`, default `github-code,github-board,claude-agent,codex-agent,opencode-agent,gemini-cli-agent,github-copilot-cli-agent`). `packages/core/src/config.ts`
  - reserved env names a project cannot set, such as `GH_TOKEN`, `GITHUB_TOKEN`, `ANTHROPIC_*` and `CLAUDE_*`. `packages/contracts/src/schemas/env.ts`

### Plugin SDK versioning

- The versioning rules are in [0105](0105-provider-plugins-and-connections.md).

### Lists

- Growing data lists use offset pages: `page` (default 1), `pageSize` 1-100 (default 20), answered as `{ items, page, pageSize, total }`. A page past the end is 200 with no items and the real `total`. `packages/contracts/src/schemas/page.ts`
- A paged query MUST have a fixed `ORDER BY` ending in a unique column, and take `total` from a `count(*)` with the same `WHERE` in the same transaction (`withOrg` for tenant data). A list already in memory uses `slicePage`. `apps/api/src/runs/runs.service.ts`, `packages/contracts/src/schemas/page.ts`
- Streams and transcripts use cursors instead (`after`, `before`). `packages/contracts/src/routes.ts`, `packages/contracts/src/schemas/transcript.ts`

## Why

- One language and one schema source mean a contract change updates the server, the client, forms and mocks together. Code generation and tRPC were not chosen.
- NestJS gives dependency injection and guards for tenancy and RBAC, and lets api and worker share providers.
- Plugin packages with no Agent Desk imports can later move out of the repo or run as a service.
- Offset pages give numbered pages and a total; keyset cursors cannot.

## Consequences and known gaps

- Only the plugin boundary is enforced by tooling. The rest of the dependency graph rests on package manifests and review.
- The api does not validate its responses, and the production client does not parse them.
- Controllers give Swagger no DTO classes, so the API document is not expected to describe request or response schemas (not checked by running it).
- `packages/core/src/redact.ts` hard-codes GitHub and Anthropic token prefixes beside the shapes plugins declare.
- The web app still names providers in several places (see [0101](0101-web-app.md)).
- The api ships the fake plugin as a production dependency.
- Offset pages can repeat or skip a row when rows are inserted while someone pages, and deep pages cost more.
- Some bounded lists (providers, connections, repositories, boards, roles) return plain arrays.

## Related

[0101](0101-web-app.md), [0102](0102-tenancy-and-data-access.md), [0104](0104-access-control-rbac.md), [0105](0105-provider-plugins-and-connections.md), [0113](0113-build-ci-and-deployment.md). Issues #146, #399.
