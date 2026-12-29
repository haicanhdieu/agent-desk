# Area: Architecture design

Where the change lives in the code and how its parts talk. You own the spec's `## Architecture` section.

Read first: `docs/conventions/architecture.md`, `backend.md`, `database.md`, `security.md`, `typescript.md`, and the ADRs in `docs/adr/`.

## Deep-dive items

Work through every item. An item the change does not touch gets one line in your findings saying so ("No schema change."); never drop it.

1. **Layer placement.** Which package owns each piece: `packages/contracts`, `packages/db`, `packages/core`, `apps/api`, `apps/worker`, `apps/web`, runner. Imports go `apps → core → db → contracts`, `web → contracts` only, no app imports another app (rule 2).
2. **Contracts.** New or changed Zod schemas and route table entries in `packages/contracts`, the single source of API types (rule 1).
3. **Data model.** Each new or changed table, column, type, index, constraint and RLS policy; its org/project scope through `withOrg` (rule 4); the new migration (never edit an applied one, rule 8); backfill of existing rows.
4. **API.** Each new or changed endpoint: method, path, who may call it (authz, rule 7), request, response, errors, pagination. WebSocket and terminal attach (authz on attach). Webhooks: signature verified in constant time before any side effect.
   - **Naming is not a choice.** Every path follows `backend.md` §12 (API naming) and §11 (API shape); record each as `Follows:`, never as an `Agent call:` or a question. Plural nouns for collections, singular only for a one-per-parent document; no verbs or CRUD words (`/createRule`, `/rules/delete`, `/getRuns`); lowercase-hyphen (`/api-tokens`); path params named for the resource (`:runId`, never `:id`); no org id in the path or body; filters, sort and paging (`page`, `pageSize`) in the query, never a new endpoint; a non-CRUD action is a `POST` to a noun sub-resource (`POST /runs/:runId/cancellation`), never a colon method or a verb path; nesting at most two ids deep; project data under `/projects/:projectId/…`. The HTTP method matches the §12 table (create 201/202, delete 204, `PUT` replace, `PATCH` partial).
   - Match the existing route table in `packages/contracts` (`routes.*`): reuse its resource names and nesting for the same concept; never give one resource a second path.
   - Before you reply `STATUS: design`, check every path in your `API:` field against the §12 checklist line and the good/bad examples there. A path that breaks a rule is fixed, not reported; an existing path that already breaks it is left as is (stay in scope) and noted under `OTHER`.
5. **Worker.** Temporal workflows and activities: determinism, retries, timeouts, signals and queries, idempotency, what happens when a step fails half way.
6. **Runner and Kubernetes.** Job spec changes through KubeGateway; no ticket, comment or repo text interpolated into a shell, a k8s spec or SQL (rule 6).
7. **Provider adapters.** Provider-specific code only inside adapters in `packages/core`; tables, types, modules and routes stay provider-agnostic (rule 3).
8. **Secrets.** Referenced by name through SecretStore; never in Postgres, logs, events, errors or commits; run output redacted (rule 5).
9. **Events and live updates.** Streams to the web app, their payloads and ordering, what a client that reconnects gets.
10. **Libraries.** Each third-party library used, existing first. A new one goes under `## Needs approval` and is a question unless the repo has nothing that can do the job.
11. **Services and integrations.** Each external service or internal system touched (provider API, Temporal, Kubernetes, SecretStore, Postgres): new or existing, how.
12. **Config and environment.** New env vars, settings, feature flags (only a mechanism the repo already has), secrets by name.
13. **Failure, observability and scale.** Failure modes and what the user sees; logs and metrics (no secrets); behaviour with many orgs, projects and runs.
14. **Sensitive paths and ADR.** Each sensitive path touched (run Job/runner, webhooks, secrets/tokens, auth, terminal, RLS/`withOrg`, migrations). Whether an architectural choice here needs an ADR (AGENTS.md › Workflow).
15. **Folder structure.** Every file and folder the change adds, changes, moves or removes, by package, at its real path. New files go where the area's convention doc and its nearest siblings put them (`backend.md` §1–2 for Nest modules, `frontend.md` for `apps/web`, `database.md` for migrations, `architecture.md` for adapters); check the tree on disk, never guess a path. Include tests, stories, fixtures, the migration and every doc the change makes stale (AGENTS.md › Briefs); with none, say so in `OTHER:` as `No doc change: <reason>`.

## Design fields (in your `STATUS: design` reply)

```text
ARCHITECTURE: <the parts and the flow between them, by layer; at most 8 lines>
DB SCHEMA: <one line per new or changed table, column, index or RLS policy, and the migration; or "none">
API: <one line per new or changed endpoint (METHOD /path, who may call it, request → response), WebSocket or webhook; every path checked against backend.md §12; or "none">
FILES: <one line per added, changed, moved or removed file or folder: "<A | M | R | D> <repo path> — <what it holds>"; or "none">
LIBRARIES: <one line per third-party library: name, new or existing, what for; or "none">
SERVICES: <one line per service or system: new or existing, how; or "none">
OTHER: <events, workflows, config and env, secrets by name, sensitive paths, ADR needed, "No doc change: <reason>" when `FILES:` has no doc; or "none">
```
