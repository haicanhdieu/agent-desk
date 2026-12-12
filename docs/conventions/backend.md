# Backend guidelines

How we build the control plane: the NestJS-on-Fastify api for synchronous work and the Temporal worker for durable work.
The goal is that every request and every run is tenant-scoped, idempotent, traceable by id, and fails with a predictable error shape.

**Applies to:** `apps/api`, `apps/worker`, and the server-side parts of `packages/core` (adapters, router, intake, KubeGateway, SecretStore).
Siblings: [architecture.md](architecture.md) · [typescript.md](typescript.md) · [database.md](database.md) · [security.md](security.md) · [testing.md](testing.md) · [frontend.md](frontend.md) · [code-review-checklist.md](code-review-checklist.md)

Source of truth: the topic ADRs ([ADR-0100](../adr/0100-system-architecture-and-layering.md), [ADR-0104](../adr/0104-access-control-rbac.md), [ADR-0106](../adr/0106-ticket-intake-and-triggers.md), [ADR-0108](../adr/0108-run-lifecycle.md)). When this doc and an ADR disagree, the ADR wins and this doc gets fixed.

## 1. Where code goes

| Concern                                               | Lives in              | Notes                                                         |
| ----------------------------------------------------- | --------------------- | ------------------------------------------------------------- |
| HTTP, auth guards, SSE, terminal WS                   | `apps/api`            | Stateless; scales horizontally                                |
| Durable work: runs, gate, polling, sweep, reconcile   | `apps/worker`         | Temporal workflows + activities in a Nest application context |
| Pure logic: command parser, router, prompt, redaction | `packages/core`       | No Nest, no I/O in the router                                 |
| Provider specifics                                    | `plugins/<provider>/` | The only place provider code may live                         |
| Tables, `withOrg`, migrations                         | `packages/db`         | See [database.md](database.md)                                |
| Request/response schemas, enums, route table          | `packages/contracts`  | Shared with `apps/web`                                        |

- **MUST** put logic shared by api and worker (e.g. `processTicketEvent`, `startRunWorkflow`) in `packages/core`, not in one app imported by the other. _Why: apps are deployables, not libraries._
- **MUST NOT** call a provider SDK (`@octokit/*`) or `@kubernetes/client-node` outside its adapter/gateway. _Why: seams keep the `fake` provider and `KUBE_MODE=fake` working._

## 2. Nest module layout

One feature module per resource (`ProjectsModule`, `RulesModule`, `RunsModule`, `IntakeModule`…), shaped controller → service → data/adapter.

```
apps/api/src/rules/
  rules.module.ts
  rules.controller.ts    # HTTP only: route, DTO, status code
  rules.service.ts       # business rules, transactions, calls adapters
  rules.repository.ts    # Drizzle queries taking a Tx (optional for small modules)
```

- **MUST** keep controllers thin: bind the route from `routes.*`, read `OrgContext`, call one service method, return its result. No Drizzle, no adapter calls. _Why: one place for rules, testable without HTTP._
- **MUST** open the transaction in the service via `OrgDb.run(tx => …)`; repositories take `tx: Tx` as a parameter and never open their own. _Why: the caller decides the transaction boundary (see [database.md](database.md) §Transactions)._
- **MUST** reach providers through the plugin host (`PLUGIN_HOST`: `host.bind(...)` for one connection's code or board part), keyed by the connection's `provider` column. _Why: provider-agnostic._
- **MUST** name the token of every injected provider with `@Inject(...)`, class providers included (`@Inject(DB)`, `@Inject(TEMPORAL_CLIENT)`). _Why: `tsx` emits no decorator metadata._
- **MUST NOT** use request-scoped providers except `OrgContext`. _Why: request scope bubbles up the DI tree and costs an instantiation per request._
- Shared modules: `DbModule`, `TemporalClientModule`, `KubeGatewayModule`, `PluginHostModule`, `SecretStoreModule`, `ConfigModule`. Add a new shared module only for a new external dependency.

## 3. DTOs from contracts

- **MUST** validate params, query and body with `ZodPipe` over the route's schema from `@agentdesk/contracts`. **MUST NOT** hand-write class-validator DTOs. _Why: one schema drives validation and the web client._
- **MUST** take the path from `routePath(routes.<group>.<name>)` and match its method; `apps/api/test/authz.int.test.ts` checks that every `/api` route has a `routeAccess` entry.
- **MUST** map DB rows to DTOs in one `toXDto(row)` function per resource and make the response pass its schema in tests (`expectContract(routeKey, res)`). _Why: snake_case rows and internal columns (e.g. `credential_secret_name`, `workflow_id`) never leak._
- Contract changes during parallel work are **additive only** (new optional fields, new schemas, new routes), while parallel branches are open.

```ts
// good
@Post(routePath(routes.rules.create))
create(@Body(new ZodPipe(CreateRuleRequest)) body: CreateRuleRequest): Promise<RuleDto> {
  return this.rules.create(body);
}
```

## 4. Errors and status codes

All errors are RFC 9457 `application/problem+json` matching `ProblemSchema` (`type, title, status, detail?, instance?, requestId?, errors?`). One global `ProblemFilter` produces them.

| Cause                                                                                                              | Status | Notes                                                                               |
| ------------------------------------------------------------------------------------------------------------------ | ------ | ----------------------------------------------------------------------------------- |
| Zod validation failure                                                                                             | 400    | `errors[]` of `{ pointer, detail }`, JSON Pointer into the body (`/timeoutSeconds`) |
| No session                                                                                                         | 401    | Also bad webhook signature (no row written)                                         |
| Lacks the permission for this action (problem detail "Not allowed for your role here", plus `requestId`; ADR-0104) | 403    |                                                                                     |
| Request names an org other than the session's active org (`org-mismatch`)                                          | 409    | Decided before membership and lookups                                               |
| No active org, not a member, or the org is suspended (`org-suspended`)                                             | 403    |                                                                                     |
| Not found **or in another org**                                                                                    | 404    | RLS makes other orgs' rows invisible; never 403 for them                            |
| Project out of the caller's scope (assignment does not cover it)                                                   | 404    | Same as missing; never reveal that it exists                                        |
| State conflict: duplicate command, stale skill `sha`, finish when not `idle`, cancel when final                    | 409    | Pointer when a field is at fault                                                    |
| Semantically invalid reference (unknown `skillName`)                                                               | 422    | Pointer to the field                                                                |
| Signal accepted (cancel, finish), webhook created a run                                                            | 202    |                                                                                     |
| Empty success (DELETE)                                                                                             | 204    | Contract `response: z.null()`                                                       |
| Dependency down (`/readyz`)                                                                                        | 503    |                                                                                     |
| Unhandled                                                                                                          | 500    | Generic `title`; details only in logs                                               |

- **MUST** throw typed domain errors (see [typescript.md](typescript.md) §7) from services; the filter maps them. **MUST NOT** throw Nest `HttpException` from services. _Why: services are reused by the worker and tests._
- **MUST** include `requestId` in every problem body and an `x-request-id` header on every response (echo the incoming one if present).
- **MUST NOT** put stack traces, SQL, provider error bodies, or secrets in `detail`. _Why: see [security.md](security.md)._

## 5. Idempotency

Every entry point may be delivered twice. Design for it.

- **Webhooks:** insert `inbound_events` first; unique `(org_id, provider, delivery_id)` violation → that org's event is a duplicate and stops; an event that matches several orgs' projects is handled once per project, each in its own `withOrg` ([ADR-0106](../adr/0106-ticket-intake-and-triggers.md)). Run insert relies on unique `(project_id, trigger_comment_id)`; violation → no-op (`duplicate_comment`). Webhook and poll share `processTicketEvent`, so the same comment from either path yields one run.
- **Workflow start:** workflow id is deterministic (`run-{runId}`, `resource-gate`); `WorkflowExecutionAlreadyStartedError` is success. A Temporal failure is logged and swallowed: the run stays `queued` with null `workflow_id` and the `outbox-sweep` Schedule starts it.
- **Activities MUST be idempotent**: Temporal retries them. Create-if-absent for Kubernetes (`run-{runId}` Job/Secret; 409/404 → success), `runs.outbox` keys for comments (`start`, `finish`) checked and set in the same transaction as the post is recorded, `run_events` keyed by `(run_id, seq)`.
- **MUST NOT** perform a side effect (comment, Job, Secret) without a stable key that a retry can detect. _Why: duplicate bot comments are the most visible bug we can ship._
- **SHOULD** make state-changing HTTP calls naturally idempotent (PUT for agent and credential; cancel on an already-cancelling run → 202).

## 6. Worker and Temporal conventions

- Task queue `agentdesk`. Ids: workflows `run-{runId}`, `resource-gate` (`gate-{projectId}` exists only for old histories); schedules `poll-{projectId}`, `outbox-sweep`, `reconcile-daily`, `price-sync`. **MUST NOT** invent new id formats without updating [ADR-0108](../adr/0108-run-lifecycle.md).
- **Workflows MUST be deterministic**: no I/O, no `Date`/`Math.random`/Node timers, no imports from `@agentdesk/db` or adapters. Use `sleep`, `condition`, `workflowInfo`, signals and queries only. _Why: replay after a crash must reproduce the same commands._
- **MUST** run a replay test (`Worker.runReplayHistory`) for every workflow change; use `patched()` for changes to a workflow that may have open executions. _Why: nondeterminism errors only appear on running workflows._
- Workflow inputs **MUST** be a single object carrying `orgId` (`{ orgId, runId }`); activities call `withOrg(orgId)`. _Why: tenancy follows the work into the worker._
- Activities get services from the Nest application context; keep them thin wrappers over `packages/core` functions.
- Default activity retry: exponential, initial 1 s, max 1 min, 5 attempts. Long-running activities (`followPodLogs`) **MUST** heartbeat (10 s, timeout 60 s) and resume from heartbeat details.
- Non-retryable failures **MUST** use `ApplicationFailure.nonRetryable(msg, Type)` with a stable `Type` (`PodPendingTimeout`).
- Cleanup (`ensureJobGone`, final `setRunStatus`, finish comment, `releaseSlot`) **MUST** run in a non-cancellable scope.
- **MUST** write run status only through `setRunStatus` / `setRunStatusTx` (see [database.md](database.md) §Run state).
- Signal, update and query names live in `packages/core/src/temporal-names.ts`, shared by api and worker.
- Long-lived workflows (`ResourceGateWorkflow`) **MUST** `continueAsNew` before history grows unbounded (1000 handled signals).

## 7. Background loops

- **MUST NOT** write `setInterval` loops or hand-rolled `SKIP LOCKED` queues for durable work; use a Temporal Schedule or workflow timer. _Why: Temporal solves restarts, back-off and multi-replica once ([ADR-0108](../adr/0108-run-lifecycle.md))._ (The Architecture PoC doc's queue table is superseded.)
- In-process loops are allowed only for per-connection liveness: SSE heartbeat (15 s), WS ping (30 s), the single `LISTEN run_status` client per api replica. They **MUST** stop on close/abort and on app shutdown (`enableShutdownHooks`).
- Polling back-off and pause state live in `poll_cursors`, not in memory.

## 8. Config

- **MUST** read env only through the Zod `ConfigSchema` (`packages/core/src/config.ts`, re-exported by `ConfigModule`). **MUST NOT** read `process.env` elsewhere _(lint, planned: `no-restricted-properties`)_. _Why: startup fails fast on a missing or invalid value._
- New variable → add to `ConfigSchema` with a type and default where safe, and to `.env.example` with a localhost value, in the same change.
- **MUST** fail validation for unsafe combinations, e.g. `NODE_ENV=production` with `AUTH_DEV_LOGIN=true` or a fake plugin in `PROVIDER_PLUGINS`.
- Provider-specific variables (`GITHUB_*`) are consumed only by that provider's adapter factory and are all-or-none. Generic code reads generic keys.
- Durations in config **MUST** carry the unit in the name (`POLL_MAX_BACKOFF_SECONDS`).

## 9. Logging and correlation

- **MUST** log with pino (JSON). **MUST NOT** use `console.*` in app code _(lint, planned)_.
- Every log line in a request **MUST** carry `requestId` and, once known, `orgId`; anything about a run carries `runId` (and `projectId`). These come from AsyncLocalStorage set in middleware/interceptors and in an activity interceptor; **MUST NOT** thread them manually through arguments for logging.
- **MUST** log structured fields, not interpolated strings. _Why: queryable._

```ts
// bad
logger.info(`run ${runId} failed with ${code}`);
// good
logger.info({ runId, exitCode: code, failureReason }, 'run finished');
```

- Levels: `error` = needs a human; `warn` = degraded but handled (retry, rate limit, ignored webhook with bad signature); `info` = lifecycle (request done, run status change, schedule paused); `debug` = everything else, off in prod.
- **MUST** redact secrets: pino `redact` paths for `authorization`, `cookie`, `*.token`, `*.value`, `*.secret`, `*.password`, plus `redact(text, secrets)` from `packages/core` on any free text that may contain a clone URL or credential (scrollback, provider errors). Credential values and workspace tokens **MUST NEVER** reach logs, `run_events`, `audit_log`, or API responses. See [security.md](security.md).
- **MUST NOT** log full webhook bodies or ticket text at `info`.

## 10. Observability

- Tracing: OpenTelemetry SDK in `apps/api/src/tracing.ts` and `apps/worker/src/tracing.ts`, Temporal OTel interceptors so a trace spans api → workflow → activity. Exporter is off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set.
- **SHOULD** add spans around provider calls and Kubernetes calls with `provider`, `runId`, and status attributes (no secrets, no ticket bodies).
- Health: `GET /healthz` = process alive, no dependencies; `GET /readyz` = Postgres and Temporal reachable, 503 problem otherwise.
- Metrics (planned): run counts by status, queue wait (`started_at - queued_at`), webhook outcomes, poll failures.

## 11. API shape rules

- JSON is camelCase; timestamps are ISO 8601 with offset; ids are UUID strings. Run URLs in the web app use per-project `number`.
- List endpoints for data lists **MUST** take `page` (integer ≥ 1, default 1, max 2147483647) and `pageSize` (integer 1–100, default 20) through `PageQuery`, and return `pageOf(Item)`: `{ items, page, pageSize, total }`. A page past the end is 200 with `items: []` and the real `total`. _Why: numbered pages and jump to page need a total ([ADR-0100](../adr/0100-system-architecture-and-layering.md))._
- SSE: `id:` is `seq`, honour `Last-Event-ID`, heartbeat every 15 s, re-read rows under `withOrg` on each notification and never trust the NOTIFY payload.
- Mutating `/api/*` calls are audited by `AuditInterceptor`; bodies pass through `redactBody` first.
- Dev-only routes (`/dev/*`, `/auth/dev-login`) are registered only when `NODE_ENV !== 'production'`.

## 12. API naming

Follows [RESTful API resource naming](https://restfulapi.net/resource-naming/). Paths live in `routes.*` in `packages/contracts`; name them there first. Examples use the real shape (`/api` prefix; the org comes from the session, so project and run paths carry no org id).

**Resources and verbs**

- **MUST** name resources with nouns, never verbs: `POST /projects/:projectId/rules`, not `POST /projects/:projectId/createRule`. _Why: the HTTP method is the verb._
- **MUST NOT** put CRUD words in a path (`/getRuns`, `/rules/delete`). Use the method:

| Method   | Collection `/projects/:projectId/rules`  | Item `/projects/:projectId/rules/:ruleId` |
| -------- | ---------------------------------------- | ----------------------------------------- |
| `GET`    | List (paged, see §11)                    | Read one                                  |
| `POST`   | Create (201, or 202 when work is queued) | Not allowed                               |
| `PUT`    | Not allowed                              | Replace (idempotent, see §5)              |
| `PATCH`  | Not allowed                              | Partial update                            |
| `DELETE` | Not allowed                              | Delete (204)                              |

- An action that is not CRUD (cancel, finish, retry) **SHOULD** be a noun sub-resource or a state sub-resource of the item, using `POST`: `POST /runs/:runId/cancellation` or `POST /runs/:runId/finish-request`. Pick one style per action and write it in the route table. Colon custom methods (`/runs/:runId:cancel`) **MUST NOT** be used. _Why: many clients and gateways treat them as non-REST, and they break path matching._

**Singular vs plural (archetypes)**

- **MUST** use a plural noun for a collection or a client-managed store: `/projects`, `/projects/:projectId/rules`, `/users/:userId/api-tokens`.
- **MUST** use a singular noun only for a single document that has exactly one instance under its parent: `/projects/:projectId/agent`, `/projects/:projectId/credential`. Do not mix a collection and a document under one name.
- An item is addressed by id under its collection (`/rules/:ruleId`); never give the same resource two different paths.

**Hierarchy**

- **MUST** use `/` only for hierarchy (parent then child): `/projects/:projectId/runs/:runId`. A child path means "this child belongs to that parent". Do not nest unrelated things.
- **SHOULD** keep nesting to two levels of ids (`/projects/:projectId/runs/:runId/events`). Deeper than that: promote the child to a top-level collection with a filter.
- **MUST** scope a child by its parent in the path when the parent is part of its identity (project data carries `:projectId`, see [security.md](security.md) and the access rules in `AGENTS.md`). The tenant (org) **MUST NOT** appear in the body; it comes from the session. It **MUST NOT** appear in a path either, except the existing families: org-admin routes `/api/orgs/:orgId/...` (the guard answers 404 unless it is the session's active org), `/api/platform/orgs/:orgId/...` and the signed webhook route.

**Spelling**

- **MUST** use lowercase letters, digits and hyphens: `/api-tokens`, not `/apiTokens`, `/api_tokens` or `/ApiTokens`. _Why: paths are case-sensitive, and underscores hide in underlines._
- **MUST** separate words with a hyphen (`/audit-log`, not `/auditlog`).
- **MUST NOT** end a path with `/`, and **MUST NOT** use file extensions (`/runs.json`). Pick the format with `Accept`/`Content-Type`.
- Path params are camelCase and carry the resource name (`:projectId`, `:runId`), never a bare `:id`. Query params and JSON fields are camelCase as in §11.

**Query parameters**

- **MUST** use query params for filtering, sorting and paging of a collection, never new endpoints: `GET /projects/:projectId/runs?status=failed&sort=-createdAt&page=2&pageSize=20`.
- **MUST** use `page` and `pageSize` for paging (§11). Filters are the field name (`status=failed`); `sort` takes a field name, with a leading `-` for descending. Declare each filter and sort field in the contract query schema; unknown params are rejected with 400.
- **MUST NOT** put ids that identify the resource in the query (`/rules?ruleId=…`); they go in the path.

**Exceptions**

- Operational endpoints keep their conventional names: `/healthz`, `/readyz`, `/api/docs`.
- Dev-only routes under `/dev/*` and `/auth/*` flows (`/auth/dev-login`) may use verbs. They **MUST NOT** appear in the product route table for other callers.
- Webhook intake paths name the provider-agnostic concept, not the provider (see [architecture.md](architecture.md) provider-agnostic rule).

```
// good
GET    /projects/:projectId/runs?status=failed&page=1
POST   /projects/:projectId/rules
PUT    /projects/:projectId/credential
POST   /runs/:runId/cancellation
DELETE /projects/:projectId/rules/:ruleId

// bad
GET    /projects/:projectId/getRuns
POST   /projects/:projectId/rules/create
GET    /Projects/:projectId/audit_log/
POST   /runs/:runId:cancel
GET    /runs.json?id=123
```

## Checklist

- [ ] Controller is thin; service owns the transaction; no Drizzle or SDK calls in controllers.
- [ ] Input is validated with `ZodPipe` over the `@agentdesk/contracts` schema; responses map through `toXDto` and pass `expectContract`.
- [ ] Errors are typed domain errors mapped to problem+json with the status table above; other-org → 404.
- [ ] Every new entry point or activity is idempotent with a stable key; duplicates are tested.
- [ ] Workflow code is deterministic, has a replay test, and carries `orgId` in its input.
- [ ] Run status changes only via `setRunStatus` / `setRunStatusTx`.
- [ ] No `process.env` outside `ConfigSchema`; new vars added to `.env.example`.
- [ ] Logs are structured, carry `requestId`/`orgId`/`runId`, and contain no secrets.
- [ ] No `setInterval` for durable work; in-process loops stop on abort.
- [ ] No provider names outside `plugins/<provider>/`.
- [ ] New paths follow §12: plural nouns, lowercase-hyphen, no verbs, no trailing slash, filters in the query.
