<!-- dev-plan: kind=spec id=hierarchical-resource-allocation rev=2 hash=99ca3f9fc332 source=issue#367 -->
# Hierarchical resource allocation design

Status: draft. Sensitive paths: run Job/runner (admission and the Job spec), RLS/`withOrg` (new RLS table, new platform table), migrations, auth (new permissions and role rows).
Source: issue #367

## Summary

Project admins can today set run concurrency higher than the infrastructure can carry, so Agent Desk may start more Pods than fit. This change makes CPU and RAM the managed quantities. The operator sets the platform total in env, a platform admin sets each org's guaranteed and maximum CPU and RAM, an org admin sets each project's, and a project admin sets the runner size (one run's CPU and RAM). A run starts only when its reservation fits every level; otherwise it waits with a visible reason. Unused capacity can be borrowed, running runs are never stopped, and the "max concurrent runs" input becomes a calculated read-only number.

## Business rules

Confirmed by the human at planning time.

### Goal

Agent Desk never starts more runs than the CPU and RAM that exist or are allocated. Unused capacity is lent to siblings. Admins manage capacity in CPU and RAM instead of a pod count.

### Actors

| Actor                  | May do                                                                                                                                                                  |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Operator               | Sets the platform CPU and RAM total in env config.                                                                                                                      |
| Platform admin         | Sets guaranteed and maximum CPU and RAM for all orgs in one table (review, one save).                                                                                   |
| Org owner and org admin | Read the org's limits and set project limits in their org.                                                                                                             |
| Project admin          | Sets the runner size for their project; reads its usage and calculated concurrency (and that project's limits).                                                         |
| Project member, viewer | No access to the project Limits page or its usage. They see why a run waits. They change nothing.                                                                                            |
| Outside parties        | None.                                                                                                                                                                   |

### Rules

Surface: UI (screens, fields and run reasons change: /platform/capacity, the org Resources tab, the project Limits tab, queued runs; the API serves them and enforces the same rules).

| Id    | Category      | Rule                                                                                                                                                                                                                                                                                                                  |
| ----- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| BR-1  | permission    | When a platform admin saves guaranteed and maximum CPU and RAM for orgs on /platform/capacity, each org's Resources tab shows the saved values after a reload.                                                                                                                                                       |
| BR-2  | permission    | When an org owner or admin saves guaranteed and maximum CPU and RAM for a project in their org, the project's Limits tab shows them after a reload.                                                                                                                                                                 |
| BR-3  | permission    | When a project admin saves the runner size (CPU and RAM per run) for their project, the project's Limits tab shows it after a reload.                                                                                                                                                                               |
| BR-4  | permission    | When an org admin tries to change their own org's limits, or a project admin tries to change the project's limits, they see no edit control, and the API answers 403.                                                                                                                                                |
| BR-5  | permission    | When a member or viewer opens the project Limits tab, they get no access to it (the "You don't have access" state) and no usage shows. They see no org Resources tab, and a direct call for the org's limits gets 403.                                                                                                                              |
| BR-6  | validation    | When a project's Maximum is saved above its org's Maximum, or an org's above the platform total, the admin sees an inline error and nothing is saved.                                                                                                                                                                |
| BR-7  | validation    | When saved guarantees would add up to more than the parent's guarantee (projects within an org, or all orgs within the platform total, counting every org and not only the edited rows), or a guarantee is above its own Maximum, the admin sees an inline error and nothing is saved.                              |
| BR-8  | validation    | When a project admin saves a runner size above the project's Maximum, they see an inline error and nothing is saved. There is no separate operator cap, because the project Maximum is already bounded by the org and platform totals. |
| BR-9  | display       | When a project has a Maximum and a runner size, the project Limits tab shows "Runs at once" as a calculated read-only number (the lower of floor(Maximum / runner size) for CPU and for RAM), and it changes when either input is saved. The number cannot be typed.                                              |
| BR-10 | state         | When a run starts and its reservation fits its project, org and the platform total, the run goes from queued to starting without waiting.                                                                                                                                                                            |
| BR-11 | state         | When no capacity is available at any level, the new run stays `queued`, and the run list and run detail show "Waiting for capacity" naming the level that is full, for example "Waiting for capacity: organization is full" (project, organization or platform). |
| BR-12 | state         | When a running run ends (done, failed, cancelled, timed out, paused or expired), its reservation is released and the oldest eligible queued run starts.                                                                                                                                                              |
| BR-13 | ordering      | When several runs wait, runs whose tenant is still inside its guarantee start first, then the rest, oldest first.                                                                                                                                                                                                    |
| BR-14 | borrowing     | When a project or org has used its guarantee and a sibling is idle, a new run borrows the idle capacity up to its Maximum, and the usage shows the borrowed amount.                                                                                                                                                  |
| BR-15 | borrowing     | When a lender needs its guarantee back, no new borrowed run starts, and borrowed runs already running finish untouched.                                                                                                                                                                                              |
| BR-16 | edge          | When an admin lowers a limit below what is reserved, running runs keep running, new runs wait, and the admin sees "Applies to new runs. Running runs keep their reservation."                                                                                                                                        |
| BR-17 | edge          | When a run's size is larger than its project's Maximum above 0 (or the org's or platform's), the run fails at once with a clear error code, and the run detail shows it. |
| BR-18 | edge          | When a paused run is resumed, it waits in the queue if there is no capacity. A run restarted automatically after a pod crash, or a live run reopened, never waits.                                                                                                                                                   |
| BR-19 | tenancy       | When a user of another org opens Resources or calls the API for an org or project that is not theirs, they get 403 or 404 as for any other record and never see its limits or usage.                                                                                                                                 |
| BR-20 | tenancy       | When a project admin of project P1 opens the limits of project P2 (which they have no grant on), they get 404 and see nothing.                                                                                                                                                                                       |
| BR-21 | compatibility | When this feature is deployed, every org that already exists starts at guaranteed 0 and maximum 0. Its queued runs, new runs and resumes show "blocked" with the reason, and runs already running keep going, until a platform admin sets its limits.                                                                |
| BR-22 | audit         | When an admin changes any limit or runner size, an audit entry shows who changed what at which level.                                                                                                                                                                                                                |
| BR-23 | workflow      | When a platform admin edits several org rows on /platform/capacity and chooses Review, they see before and after for the changed rows only. Confirming saves all the changes together and cancelling saves nothing. When only one org row was edited, the review shows only that row, and the sum check still counts all orgs. |
| BR-24 | state         | When a new org is created, its guaranteed and maximum CPU and RAM are 0, so its runs show "blocked" with the reason until a platform admin sets its limits.                                                                                                                                                          |
| BR-25 | edge          | When the operator lowers the platform total below the sum of org guarantees, the platform keeps running, /platform/capacity shows a red over-allocated warning, and a save is accepted if it does not raise any guarantee, even if the total stays over. Running runs are never stopped. |
| BR-26 | validation    | When the platform total is not set, a platform admin who saves a guarantee above 0 sees an inline error ("Set the platform capacity first") and nothing is saved.                                                                                                                                                    |
| BR-27 | display       | When an org has limits but a project in it has none set, the project's Limits tab shows guaranteed 0 and a Maximum equal to the org's Maximum, so its runs can start within the org's capacity.                                                                                                                      |
| BR-28 | state         | When the platform total is not set, every run of every org shows "Blocked: platform capacity is not set" and none starts, until the total is set.                                                                                                                                                                    |
| BR-29 | display       | When an org owner or admin opens the org's Resources tab, the API returns for CPU and RAM the org's Guaranteed, Running now, Borrowed (running now above guaranteed), Available and Maximum; the chart shows Running now, Borrowed and Available as text, and Guaranteed and Maximum on the bar. Members and viewers get 403, and the numbers never include another org's data. |
| BR-30 | display       | When a platform admin opens /platform/capacity, the API returns for CPU and RAM the platform pool's Guaranteed (given out), Running now, Borrowed, Available and Maximum (the total); the chart shows Running now, Borrowed and Available as text, and Guaranteed and Maximum on the bar. Nobody else can see it. |
| BR-31 | edge          | When an admin lowers a project's Maximum below a runner size already set, the save is allowed, and later runs that no longer fit fail at once with the error code (BR-17). Running runs are untouched. |

### Not observable

- The single platform-wide gate that replaces the per-project gates (architecture's call). BR-10 to BR-13 cover its effect.
- Reservation is computed from limits, not live usage. BR-9 and BR-14 cover what is shown.
- The operator's env value has no screen of its own. BR-6, BR-25, BR-26 and BR-28 show its effect.
- Which role table row holds each new permission is a definition. BR-1 to BR-5 cover what each role can do and see.
- The Temporal query `gateTotals` that feeds the pool figures (architecture). BR-30 covers what is shown.

### States

- queued -> starting only when the reservation fits every level (BR-10).
- queued -> queued with "Waiting for capacity" (BR-11).
- queued with a blocked reason when the org's limits are 0 and 0 or when the platform total is unset (BR-21, BR-24 and BR-28). No new run status.
- queued -> failed at once, with a clear error code, when the run is bigger than its project's (or org's or platform's) Maximum above 0 (BR-17), including after a Maximum is lowered below a set runner size (BR-31). A limit of 0 set by an admin is not a failure: those runs are blocked with a reason (BR-21, BR-24, BR-28), because 0 is to be raised later (Agent call).
- starting, running, idle, done: reservation held; end or pause: released (BR-12).
- paused -> queued -> starting on resume (BR-18).
- Forbidden: stopping a running run because of a lowered limit, an over-allocated platform, a lender's need, an unset total or the deploy.

### Limits and validation

- Guaranteed <= Maximum <= parent's Maximum.
- Sum of children's Guaranteed <= parent's Guaranteed. For orgs the parent is the platform total (all orgs counted).
- Runner size <= project Maximum, minimum 1 millicore and 1 MiB. The operator sets no pod size and there is no pod-size cap; env `RUN_POD_*` is only the default for projects that set no runner size. Lowering a Maximum below a set runner size is allowed.
- Limits are whole numbers, minimum 0. CPU shows as cores and RAM as GB.
- The platform total comes from env. Unset blocks all runs (BR-28) and no guarantee above 0 can be saved (BR-26).
- Borrowable is derived (Maximum minus Guaranteed). Guarantees may not be over-committed.

### Edge cases

- Concurrent admissions: one gate decides in order, so no double reservation.
- A retried admission request for the same run is idempotent.
- A run cancelled while queued leaves the queue and holds nothing.
- Capacity freed while several are waiting: BR-13 applies.
- A limit lowered below reserved: Available is 0, no new admissions, running runs untouched (BR-16).
- Two platform admins edit at once: the stale save gets an error and a reload prompt.
- A run workflow gone while granted: the lease is freed.
- A run bigger than its project's Maximum fails at once with a clear error code (BR-17); a Maximum lowered below a set runner size is saved, and the runs that no longer fit fail at admission with that code.
- At deploy, runs already running or paused are untouched, and queued runs and resumes are blocked until limits are set (BR-21).
- The platform total unset: running runs finish, and queued runs and resumes wait with the blocked reason (BR-28).
- A deleted project holds nothing new; its running reservations release as the runs end.
- The platform total lowered below reserved runs: runs finish, new runs wait (BR-25).

### Tenancy and permission

- Platform total: env only. Org limits: platform admin changes; org owner and admin read their own org's. Members and viewers never see org limits. Org accounting (BR-29) is visible to that org's owner and admin only; pool accounting (BR-30) to the platform admin only; project accounting is unchanged.
- Project limits: org owner and admin change them. A project admin reads their own project's usage and limits. Members and viewers have no access to the project's Limits page or usage.
- Runner size: project admin changes it.
- Another org's or project's limits, usage, queue or existence are never shown (AGENTS.md rules 4 and 7).
- The all-orgs table is platform admin only. Lender and borrower identity is never shown across orgs.
- Org-level permissions never come from a project grant (ADR-0036).
- Permissions are held by roles defined in the role table (`access.ts` plus a migration, ADR-0036). Org limits are readable by owner and admin only; `resource-allocation:update` is held by owner and admin only; project usage read goes to any role with project access; the runner size edit is a project-level permission held by the project admin role; platform org limits are platform admin only.

### Lifecycle, compatibility and side effects

- Allocations and runner sizes are created and changed by admins and kept. Clearing a value falls back to the parent. Every org starts at 0 and 0 (BR-21, BR-24).
- Every change is audited (BR-22), one entry per changed row.
- Reservations live while a run holds a pod and end with it.
- Existing projects have `max_concurrent_runs` (default 2). It stops being an input and the calculated value replaces it; the stored number is no longer enforced.
- Existing roles get the new permissions only through the role table and a new migration.
- Existing runs finish normally. In-flight runs at deploy may overshoot briefly (see Architecture, Other decisions).
- Queued runs show "Waiting for capacity" or a blocked reason in the run list and detail. The over-allocated warning shows on /platform/capacity (BR-25).
- No ticket comment and no notification. The status stream carries the queued state as today.
- Rollout notes: no run starts until the operator sets the platform total (both env keys) and a platform admin sets org limits. Every existing org sits at 0 and 0 and every run is blocked while the platform total is unset (BR-21, BR-28). Order: set both pool env keys, run the migrations before the new api and worker start, then the platform admin sets org limits. The operator's env numbers are the source of truth for capacity: no check compares them with the real node size, and the operator must set the platform total to what the node holds.

### Out of scope

Preemption (running runs are never terminated in the first version). Disk and workspace storage dimensions (human answer). An editable platform total screen (human answer).

## Architecture

Confirmed by the human at planning time.

### Overview

```mermaid
flowchart LR
    subgraph web_layer["apps/web"]
        WEB["Capacity page, org Resources tab, project Limits tab, runs (apps/web)"]:::changed
    end
    subgraph api_layer["apps/api"]
        API["ResourcesModule + project routes (apps/api)"]:::new
    end
    subgraph core_layer["packages/core"]
        CORE["resources/: admission, reservation, derived concurrency, bulk-save validation"]:::new
        JOB["job-spec (KubeGateway)"]:::changed
    end
    subgraph worker_layer["apps/worker"]
        GATE["ResourceGateWorkflow 'resource-gate' (apps/worker)"]:::new
        RUN["run workflow (apps/worker)"]:::changed
    end
    subgraph data["Data"]
        DB[("Postgres: platform_org_allocations, resource_allocations, runs.reserved_*, projects.runner_*")]:::new
        ENV["env: RESOURCE_POOL_* (config.ts)"]:::new
    end
    K8S["Kubernetes Job (runner)"]
    WEB -->|"contracts routes"| API
    API -->|"validate, withOrg reads/writes"| DB
    API -->|"setAllocation signal"| GATE
    API --> CORE
    API -->|"gateTotals query (pool figures)"| GATE
    ENV --> API
    ENV --> GATE
    RUN -->|"requestSlot / releaseSlot (runner size, limits)"| GATE
    GATE -->|"granted"| RUN
    RUN --> JOB
    JOB -->|"pod limits = runner size"| K8S
    RUN -->|"setRunStatus writes reserved_*"| DB
    classDef new fill:#d4f4dd,stroke:#2d7a3e
    classDef changed fill:#fff3cd,stroke:#a07800
```

- `packages/contracts`: `ResourceVector {cpuMillicores, memoryMiB}`, allocation and accounting DTOs, routes. `maxConcurrentRuns` is removed from the update and setup requests, and `ProjectDto` gets a derived nullable `maxConcurrentRuns` plus the runner size. The org-level permissions go in ORG_LEVEL in `access.ts`.
- `packages/core/src/resources/`: pure admission rule (no Temporal imports), reservation shared with `job-spec`, derived concurrency, and bulk-save validation. An unset pool is treated as capacity 0. Workflow code cannot import core, so the gate mirrors the pure function by a tiny copy or the algorithm lives in a plain file of `apps/worker/src/workflows/` (as `gate.workflow.ts` does for `CONTINUE_AS_NEW_AFTER`).
- `packages/db`: platform table `platform_org_allocations`, `resource_allocations` (RLS, project scope), `runs.reserved_*`, `projects.runner_*`, and the migrations for the schema, the 0/0 backfill and the role seed.
- `apps/worker`: one platform-wide `ResourceGateWorkflow` (id `resource-gate`) replaces the per-project gates, introduced under `patched('resource-gate')`. Pre-patch runs keep releasing to `gate-{projectId}`. Admission must see all siblings and parents atomically, so a per-project gate plus separate org and platform gates would deadlock or double count. State: a tree of nodes {guaranteed, max, reserved} per dimension, a queue of entries {runId, orgId, projectId, vector}, and active leases. Signals `requestSlot`, `releaseSlot`, `setAllocation` are idempotent; grants signal `granted` to `run-{id}` as today. Determinism: handlers only mutate; the main loop admits. Order under contention: runs inside their tenant's guarantee first, then oldest first (queue seq). Never preempts: lowering a quota affects future admissions only. Limits reach the gate in the `requestSlot` payload (the run workflow's config load already reads project data under `withOrg`) and via `setAllocation` signals from the api, so the workflow reads no other tenant's DB rows. Each set of limits carries a version (the saved rows' newest `updated_at`, epoch ms, from the database clock). A seed in `requestSlot` fills a gap or replaces older limits, and a `setAllocation` older than the limits the gate holds is dropped, so a stale seed never overwrites newer limits and a lost signal heals on the next request. `continueAsNew` carries queue and leases. A grant signal to a gone run frees the lease; `releaseSlot` in finalize is idempotent. The per-project gate's `setLimit` signal and `project-schedules.setLimit` are removed with it; no run-count cap is enforced anywhere.
- `apps/api`: `ResourcesModule`, with accounting as SQL sums of `runs.reserved_*` under `withOrg`.
- `apps/web`: reads contracts only. The review step is client-side from the GET data.
- Reservation: reservation = pod limits = the project's runner size, computed by one function used by both `job-spec` and the gate request so they cannot drift. `job-spec` takes the size as the pod cpu/memory limits (requests = min(env request, size)); the default for a null runner size is in Data model, projects. Runner size changes apply to future runs only. Numbers only reach the Job spec, no untrusted text. Reservation is released when the Job ends.
- Derived max concurrent runs: floor(min over CPU and memory of effective project maximum / runner size), where effective maximum = min(project, org, pool). Computed in `packages/core/src/resources/` and returned in `ProjectDto.maxConcurrentRuns` (same field, so web readers keep working; nullable, null = unlimited). The column `projects.max_concurrent_runs` stays unused (no destructive migration; dropping is a later migration).

### Data model

Migration: 0052 creates the tables and columns and backfills a 0/0 row per dimension for every existing org (a missing row is also read as 0/0, fail closed). A further new migration seeds `resource-allocation:read` and `resource-allocation:update` into the owner and admin role templates, with a backfill into existing orgs' roles (the 0035 and 0036 seed and backfill pattern). Applied migrations are never edited.

```mermaid
erDiagram
    ORGANIZATIONS ||--o{ PLATFORM_ORG_ALLOCATIONS : "limits per dimension (new, platform table)"
    ORGANIZATIONS ||--o{ PROJECTS : has
    PROJECTS ||--o{ RESOURCE_ALLOCATIONS : "limits per dimension (new)"
    PROJECTS ||--o{ RUNS : has
    PROJECTS {
        int runner_cpu_millicores "new, nullable"
        int runner_memory_mib "new, nullable"
    }
    RUNS {
        int reserved_cpu_millicores "new, nullable"
        int reserved_memory_mib "new, nullable"
    }
```


#### platform_org_allocations (new; scope: platform, no org_id)

| Field         | Type        | Null | Default | Key / index                         | Change | Notes                                                    |
| ------------- | ----------- | ---- | ------- | ----------------------------------- | ------ | -------------------------------------------------------- |
| target_org_id | uuid        | no   | —       | unique with dimension               | added  | The org the limits apply to.                             |
| dimension     | text        | no   | —       | unique with target_org_id           | added  | check in ('cpu','memory').                               |
| guaranteed    | bigint      | no   | —       | check >= 0                          | added  | Borrowable is derived (maximum - guaranteed), not stored. |
| maximum       | bigint      | no   | —       | check >= guaranteed                 | added  | NOT NULL.                                                |
| version       | integer     | no   | 0       |                                     | added  | Stale-save check for the bulk save.                      |
| updated_at    | timestamptz | no   | now()   |                                     | added  |                                                          |
| updated_by    | text        | yes  | —       |                                     | added  | User ids are text (as `actor_user_id`).                  |

RLS: none (a platform table, no `org_id`; SELECT/INSERT/UPDATE for `agentdesk_app`; same precedent as `platform_audit_log`, ADR-0037/0038). The org reads its own row only through api code that filters by the session `orgId`; the run workflow's config load reads the org row by `orgId`. Reason: the platform admin's one-table save must sum every org's guarantee atomically, and a sixth `SECURITY DEFINER` function is the costlier security path. Needs an ADR and a `database.md` §2 update, and a security review.

#### resource_allocations (new; scope: project)

| Field      | Type         | Null | Default | Key / index                                  | Change | Notes                                  |
| ---------- | ------------ | ---- | ------- | -------------------------------------------- | ------ | -------------------------------------- |
| org_id     | uuid         | no   | —       | unique with project_id, dimension            | added  | Tenant column.                         |
| project_id | uuid         | no   | —       | unique with org_id, dimension                | added  | Always set (project scope only).       |
| dimension  | text         | no   | —       | unique with org_id, project_id               | added  | check in ('cpu','memory').             |
| guaranteed | bigint       | no   | —       | check >= 0                                   | added  |                                        |
| maximum    | bigint       | no   | —       | check >= guaranteed                          | added  |                                        |
| updated_at | timestamptz  | no   | now()   |                                              | added  |                                        |
| updated_by | text         | yes  | —       |                                              | added  | User ids are text.                     |

RLS: enabled and forced by `org_id`, with a leak test. Project data is also filtered by `project_id` with a project access check. No row means no explicit limit at that level (inherits the parent's; BR-27).

#### runs (changed; scope: project)

| Field                    | Type     | Null | Default | Key / index | Change | Notes                                                        |
| ------------------------ | -------- | ---- | ------- | ----------- | ------ | ------------------------------------------------------------ |
| reserved_cpu_millicores  | integer  | yes  | —       |             | added  | Accounting read model; written only by `setRunStatus`.       |
| reserved_memory_mib      | integer  | yes  | —       |             | added  | Same. Pre-patch runs carry no reservation.                   |

RLS: unchanged.

#### projects (changed; scope: project)

| Field                  | Type     | Null | Default                  | Key / index | Change | Notes                                     |
| ---------------------- | -------- | ---- | ------------------------ | ----------- | ------ | ----------------------------------------- |
| runner_cpu_millicores  | integer  | yes  | null (env `RUN_POD_*`)   | check > 0   | added  | Runner size CPU, set by the project admin. Null means the `RUN_POD_*` default. |
| runner_memory_mib      | integer  | yes  | null (env `RUN_POD_*`)   | check > 0   | added  | Runner size memory. Same default.         |
| max_concurrent_runs    | —        | —    | —                        |             | changed (from an input, enforced by the gate, to unused) | Column kept, no longer read or enforced. |

RLS: unchanged.

### API

| Method | Path                                       | Who may call it                                                | Request                                                        | Response                                                                    | Contract                                       |
| ------ | ------------------------------------------ | -------------------------------------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------- | ---------------------------------------------- |
| GET    | /api/platform/resource-allocations         | `platform-resource:read` (platform admin list)                 | Offset pagination (ADR-0028)                                   | All orgs' allocations with `version`; per org row and dimension `reserved` (from the `gateTotals` query, per orgId; null if the gate cannot be read) and `borrowed` = max(0, reserved - org guarantee) | New in `packages/contracts`; tenant scope: platform-wide (all orgs), platform admin only; rows carry ids and numbers only |
| PUT    | /api/platform/resource-allocations         | `platform-resource:update` (platform admin list)               | Changed org rows only, each with its expected `version`        | Saved rows; per-row 409: stale version, maximum below guaranteed, over the pool, `pool_unset`, not reducing while over-allocated | New; atomic, one transaction, budget check sums all orgs; one `platform_audit_log` row per changed org (target_org_id), ids, levels and numbers only |
| GET    | /api/platform/resource-pool                | `platform-resource:read`                                       | —                                                              | Per dimension: maximum = env capacity (null when unset), guaranteed = sum of org guarantees, reserved, borrowed, available, plus `overAllocated`; reserved is null when the gate cannot be read (no 5xx) | New; read-only; reserved and borrowed come from the new read-only Temporal query `gateTotals` on `resource-gate` (BR-30) |
| GET    | /api/orgs/:orgId/resources                 | org-level `resource-allocation:read` (owner, admin)            | —                                                              | Per dimension (CPU, memory): guaranteed and maximum from the session org's `platform_org_allocations` row (missing row = 0/0), reserved, borrowed = max(0, reserved - guaranteed), available = max(0, maximum - reserved) | New (BR-29); reserved = SQL sum of `runs.reserved_*` over the org's runs holding a reservation (starting, running, idle, done) inside `withOrg` + `org_id` filter. Agent call: also `platformUnset: boolean` (true when `RESOURCE_POOL_*` is not fully set; the boolean only, never the pool numbers), so org users see the unset state without calling the platform route, which org roles cannot call |
| GET    | /api/orgs/:orgId/resource-allocations      | org-level `resource-allocation:read` (owner, admin)            | —                                                              | The org's project allocations; per project row and dimension `reserved` = SUM(`runs.reserved_*`) GROUP BY `project_id` and `borrowed` = max(0, reserved - project guaranteed) | New; tenant scope: the session org only (`withOrg` plus `org_id` filter), never another org's rows; rows carry ids and numbers only |
| PUT    | /api/orgs/:orgId/resource-allocations      | org-level `resource-allocation:update` (owner, admin)          | Project rows                                                   | Saved rows; 409 when a child maximum exceeds the org's, guaranteed exceeds maximum, or children's guarantees sum above the org's guarantee | New; writes one `audit_log` row per changed project (org_id, projectIds=[project], action like `resource_allocation.updated`), ids, levels and numbers only |
| GET    | /api/projects/:projectId/resources         | Project read (any role with project access)                    | —                                                              | Guaranteed, reserved, borrowed, available and maximum per dimension, for the caller's own project only | New; SQL sums of `runs.reserved_*` under `withOrg`. Agent call: also `platformUnset: boolean`, same meaning as on the org route |
| PATCH  | /api/projects/:projectId                   | `project:update` (project-level)                               | Gains the runner size                                          | `ProjectDto` with the runner size and derived `maxConcurrentRuns`; 409 if the size exceeds the project Maximum (checked at save only; the project's effective maximum already includes the org maximum and the pool). Lowering a maximum below a set runner size is allowed (the affected runs fail at admission) | Changed; a runner-size change writes an `audit_log` row (projectIds=[project]) with before and after numbers only; `maxConcurrentRuns` removed from `UpdateProjectRequest` and the setup request |

- Every route gets a `routeAccess` entry and runs through `checkTenantAccess`, in the ADR-0036 guard order (org membership, permission 403 before any id lookup, target/project scope 404, then `any`/`own`). The tenant comes from the session.
- The server revalidates every save; there is no preview route.
- Audit: org-limit saves write `platform_audit_log` (one row per changed org); project-limit saves write `audit_log` (one row per changed project); a runner-size change writes an `audit_log` row with before and after numbers. Rows hold ids, levels and numbers, no text. A rejected save writes none.
- Reduce-only test (server side): while over-allocated, a save passes if it does not raise any guarantee, even if the total stays over.
- No webhook or WebSocket change.

### Third-party libraries

| Library | New or existing | Used for | Approval |
| ------- | --------------- | -------- | -------- |
| Temporal | existing | the new singleton gate workflow | existing |
| Drizzle | existing | new tables and columns | existing |
| Zod | existing | contracts schemas | existing |

### Services and integrations

| Service     | New or existing | How it is used                                                                      |
| ----------- | --------------- | ----------------------------------------------------------------------------------- |
| Temporal    | existing        | New singleton `ResourceGateWorkflow`.                                               |
| Postgres    | existing        | New tables and columns (see Data model).                                            |
| Kubernetes  | existing        | `job-spec` takes the runner size as the pod limits, through the existing KubeGateway. |
| SecretStore | existing        | Untouched.                                                                          |

### Configuration

| Name                           | Kind    | Added or changed | Where it is set                                                                 | Default                                      | Used by                | Purpose                                                                 |
| ------------------------------ | ------- | ---------------- | ------------------------------------------------------------------------------- | -------------------------------------------- | ---------------------- | ----------------------------------------------------------------------- |
| `RESOURCE_POOL_CPU_MILLICORES` | env var | added            | `packages/core/src/config.ts`, `.env.example`, chart values, local devbox, e2e/fake stack | unset (optional in the schema)               | api, worker            | Platform CPU total. Unset means the pool is 0 and every run waits.      |
| `RESOURCE_POOL_MEMORY_MIB`     | env var | added            | same                                                                            | unset (optional in the schema)               | api, worker            | Platform memory total. Same behaviour.                                  |

If either key is unset the pool is treated as 0, every run waits with the reason `pool_unset` ("platform capacity not set"), guarantees above 0 are refused (409 `pool_unset`), startup does not fail, and the api logs one warning at start (no secrets). `.env.example`, local devbox, the e2e and fake stack, and chart values set explicit values so local runs and CI are not blocked.

### Other decisions

- Reservation and admission: accounting is a SQL sum of `runs.reserved_*`; only `setRunStatus` writes the reservation (architecture.md §6). Pre-patch runs are not counted by the new gate, which allows a bounded overshoot while they end.
- Waiting and failing: maximum 0 and an unset pool both wait with a reason code (`no_allocation`, `pool_unset`) and do not fail. A run bigger than an applicable maximum fails at once with a clear error code (BR-17), at admission.
- Over-allocation: the API starts, `overAllocated` is reported, only reducing saves pass, and running runs are never stopped.
- Accounting reads: the org figures are SQL sums under `withOrg`; the pool figures cannot be (RLS forbids a cross-tenant sum under `withOrg`, and a sixth `SECURITY DEFINER` function is the costlier path), so they come from the read-only Temporal query `gateTotals` on `resource-gate` (pool reserved and reserved per orgId, ids and numbers only); pool borrowed = sum over orgs of max(0, org reserved - org guarantee); pool available = max(0, capacity - reserved). Pre-patch runs have null `reserved_*` and are not in the gate, so both views understate usage during the deploy overshoot window. Project accounting is unchanged. No schema change for accounting.
- Gate availability and scale: the singleton gate is a throughput hotspot (signals are serialized), acceptable at PoC scale; state is ids and numbers only. If the gate is unreachable, the `requestSlot` activity retries and runs stay queued (never admitted without the gate). Logs carry ids and kinds only.
- Events: the existing run status NOTIFY/SSE carries the queued state; no new stream.
- Provider adapters and secrets: none; names are generic (resource, allocation, pool).
- Permissions: granted only by role templates in a migration, never in a handler; code checks permission names only. Platform permissions (`platform-resource:read|update`) come from the platform admin list (ADR-0037), not roles.
- Sensitive paths: run Job spec and admission, RLS, migrations and the new platform table, authz. Needs `review:sensitive` and a high-effort security review.
- ADR needed: for the hierarchical gate (supersedes the per-project gate decision) and for the platform table without `org_id` (amends the ADR-0037 list and `database.md` §2).
- Deploy: migrations run before the new api and worker start (`pnpm db:migrate`); the 0/0 rows exist before the first `requestSlot` with the new patch; pre-patch runs keep using `gate-{projectId}`.

## UI and Storybook

Screens and components this changes:

- New: /platform/capacity. A ResourceSummary card at the top shows the platform pool's Guaranteed (sum of org guarantees), Running now, Borrowed, Available and Maximum (the env total) for CPU and Memory. Below it, all orgs in one editable table with "Review changes", a single "Save all" and a budget footer. The platform total from env is read-only and shows "Not set" when unset. Orgs at 0 and 0 show "No limits set yet". Entry is the Capacity item of the platform side menu, between Platform admins and Audit log. Staged edits are local; Save is disabled with no changes.
- New: org settings page "Resources" at /o/$org/settings/resources, the last item of the org settings side menu. A ResourceSummary card at the top shows the org's Guaranteed, Running now, Borrowed, Available and Maximum for CPU and Memory (BR-29). Shown only to people holding the org-limits read permission (owner and admin hold it; gated with `can()` in `apps/web/src/features/chrome/appBar.ts`, never by role name). It shows the org's allocation read-only and a project allocation table that people holding the update permission edit, with no review step (same staged-table pattern). It shows a warn banner when the platform total is unset and an info banner when the org has 0 and 0; project rows are disabled with a hint in either case.
- Changed: project Desk Agent Limits tab. Editable runner size fields (CPU cores, Memory GB), editable only with the project-level update permission. The project's guaranteed and maximum are read-only. "Runs at once" is read-only and updates live from the typed runner size, and shows 0 with a hint when no limits are set. It shows the platform-unset banner when the total is unset. Members and viewers have no access to this page.
- Changed: Setup2. The max-concurrent input becomes runner size fields (defaults prefilled) plus a read-only "Runs at once".
- Changed: Runs page "Slots n of m" uses the derived total.
- Changed: runs list and run detail show the queued reason, including the blocked reasons.
- Changed (label only): the existing audit pages OrgAudit (/o/$org/settings/audit), PlatformAudit (/platform/audit) and DeskAudit keep their layout and states. The new allocation events get a label such as "Resource limits updated" in the audit action label maps, the filter options, and the fixtures and stories.
- Navigation (approved prototype): the side menu is the only navigation; the top-bar tab strip is removed. In the project menu, "Agent & settings" is split into Configure (Routing rules, Skills, Workspace setup, Agents, Repository connection, Limits), Access (Members, Audit log) and a Danger zone group (Delete project, shown to org owner and admin only). The Limits page is under Configure. Capacity sits in the platform menu and Resources in the org settings menu.
- Menu files: `apps/web/src/features/chrome/nav.ts` builds the side menus (`orgMenu`, `projectMenuModel`, `platformMenu`, `platformOrgMenu`), so the Capacity item goes in `platformMenu` and the Configure, Access and Danger zone groups in `projectMenuModel`. `apps/web/src/features/chrome/appBar.ts` holds the org settings page order (`ORG_SETTINGS_ORDER`) and the permission gate (`orgSettingsTabs`, `allowed` via `can()`) that `nav.ts` reads, so the Resources item is added there, gated by the org-limits read permission. There is no top bar tab strip in the code to change (it is removed). Agent call: use `nav.ts` for menu structure and `appBar.ts` for the Resources permission gate, because that is where each already lives and `nav.ts` imports `appBar.ts`.
- Chart text (the human decided, following the prototype): on each chart view Running now, Borrowed and Available show as text beside the bar. Guaranteed and Maximum appear only on the bar (the tick for Guaranteed and the bar end for Maximum). All five values stay in the data and the API. The summary card, the row meters and the meter text equivalent follow this.
- Chart style (approved prototype), used by ResourceMeter and ResourceSummary: one bar per resource with within guarantee (solid), borrowed (striped) and available (outlined), a tick for Guaranteed, labels beside the bar, and one legend per view.
- New components (`components/`, each with a story): ResourceMeter (built on Meter styles, no new ds primitive and no new tokens; bar scale 0..Maximum, guaranteed marker, Running now fill split into "within guarantee" and "borrowed" segments, available = remaining to Maximum; role="meter" with aria-valuenow/max and a text equivalent, labels on segments), ResourceSummary (the card above),  AllocationTable (staged and changed row marking, budget footer), AllocationForm, RunnerSizeFields, ReviewChangesDialog, CapacityNote. Reused: Meter, SettingsSection, PageHeader, DataTable, Dialog, Field, TextInput, Banner, EmptyState, Skeleton, Toast, CommitBar. Changed with updated stories: LimitsPanel, Setup2, RunsPage.
- States, capacity page: default, loading (Skeleton), empty, error (Banner and Retry), staged changes, reviewing, saving, saved toast, save failed (nothing applied, entries kept), field errors, read-only, forbidden, stale-edit banner, over-allocated (red Banner), platform total unset (warn Banner), org with no limits set (new or existing).
- States, summary card (Resources tab and capacity page): loading (Skeleton card and rows), empty (no limits set: zeros and "No limits set yet"; platform total unset: "Not set"), error (Banner and Retry), over-allocated (Available 0, red meter segment), stale (refreshed by run status events through the existing run SSE invalidation of ['org', slug, 'resources']). Project rows (Resources tab) and org rows (capacity page) show a small ResourceMeter with Running now and Borrowed columns, fed by the two allocation list routes.
- States, Resources tab: default, loading, empty, error, field errors, saving, read-only, forbidden, at capacity (warn), over-reserved after lowering, no limits set, platform total unset.
- States, Limits tab: runner size default, field errors, saving, read-only, no limits set (runs at once 0), platform total unset, loading and error for the usage read. Setup2: default and field errors for the runner size. Runs and run detail: queued with reason, queue position, and the three blocked reasons.

User flows:

1. Platform admin edits rows (staged locally), clicks "Review changes" (lists only changed rows with before and after, plus the budget check across all orgs), then "Save all" applies everything at once; "Cancel" returns to editing with the entries kept. A single-org change shows only that row in the review.
2. If the platform is over-allocated, the review blocks any change that raises a guarantee (field error, Save blocked). If the platform total is unset, a guarantee above 0 is refused inline; guarantee 0 and maximum 0 still save.
3. Org admin sets project rows within the org's maximum and saves. Until the org has limits (or the platform total is set), project editing is disabled with a hint.
4. Project admin edits the runner size and saves. If it is above the project maximum, the field shows an inline error and the entry is kept.
5. A member or viewer sees "Waiting for capacity" with a queue position. The waiting reason names the full level, for example "Waiting for capacity: organization is full". A blocked run shows one reason, checked in this order: platform, org, project. A run that failed for being bigger than a maximum shows its error code.
6. A person without the org-limits read permission does not see the Resources tab; a direct visit shows the "You don't have access" state.

Copy: chart text shows Running now, Borrowed and Available; Guaranteed and Maximum are on the bar only (tick and bar end); summary values "<n> of <max> CPU" and "<n> GB"; meter text equivalent "Memory: 6 of 8 GB running now, 2 GB borrowed, 2 GB available"; info line "Based on reserved size, not live usage."; failed run "Failed: run size is larger than this project's maximum"; runner size error "Runner size is larger than this project's maximum"; Limits tab warn note "Runner size is above the project maximum. New runs will fail until you lower it."; Guaranteed; Maximum; Borrowable (derived, read-only); Running now; Borrowed; Available; CPU (cores); Memory (GB); "Runner size"; "Runs at once"; "Waiting for capacity" (with the full level, for example "Waiting for capacity: organization is full"); "Review changes"; "Save all"; "Budget: <used> of <total> guaranteed"; "No limits set yet. Runs in this organization wait until a platform admin sets its limits."; "Blocked: platform capacity is not set"; "Blocked: no capacity allocated to this organization"; "Blocked: no capacity allocated to this project" (only when the project's inherited maximum is 0); platform page banner "Platform capacity is not set. Set it in the environment before giving any organization a guarantee."; org and project banner "Platform capacity is not set. Runs wait until the operator sets it."; over-allocated banner "Platform capacity is below what organizations are guaranteed. Running runs keep going. You can save only changes that do not raise any guarantee."; runner size help "CPU and memory reserved for each run. Runs at once is worked out from your project's maximum."; note "Applies to new runs. Running runs keep their reservation."; page names "Resources" and "Capacity".

Prototype: approved by the human at P2. Try it: `file:///Users/minhtrucnguyen/working/ntm/agent-desk-wt/plan-hierarchical-resource-allocation/design/prototype/interactive/index.html` (Capacity at `#/side/platform/capacity` as Platform admin; Resources at `#/side/o/harbor-labs/settings/resources` as Org owner; Limits at `#/side/o/harbor-labs/p/invoicer-api/desk/agent?tab=limits`). Boards: `design/prototype/project/` (OrgResources*, PlatformCapacity*, DeskAgentLimits* including the Runner boards, Setup2AgentCodexRunner*, RunBlockedNoLimits, RunBlockedNoProjectLimits, RunBlockedPlatformUnset, RunsBlockedNoLimits, RunsBlockedPlatformUnset, RunFailedTooBig). No audit label board was drawn.

Agent call: units are cores and GB (ui-ux: existing sentence-case style and the business limits shown as cores and GB).
Agent call: ResourceMeter reuses Meter styles with no new ds primitive and no new tokens (ui-ux: keeps the design system unchanged).
Agent call: no optimistic update; mutations invalidate the resources, project and runs query keys (ui-ux: limits change gate decisions, so the server result is the truth).
Agent call: the org Resources tab has no review step (ui-ux: the human asked for review on the platform page only).

**Blocker: Storybook first.** Before any task that implements this UI in `apps/web/src/{app,features}` or wires it to data starts, the related Storybook stories are added or updated and reviewed: every changed or new `ds/`, `components/` and `screens/` piece has a story for each state above (default, loading, empty, error, and the others the spec names), fed from `@/mocks` fixtures. Stories named by the ui-ux area: `screens/resources.stories.tsx` with OrgResources and PlatformCapacity, each with Loading, Empty, Error, ReadOnly, FieldErrors, Saving, Forbidden and NoLimits; PlatformCapacity also with Review, OverAllocated and Unset; OrgResources also with PlatformUnset; DeskAgentLimitsPlatformUnset; Runs stories RunBlockedNoLimits and RunBlockedPlatformUnset. No UI implementation work begins until that is done.

## Testing

Confirmed by the human at planning time.

Mapping note: the testing area maps its behaviours to BR ids as follows: admission R2/R8 to BR-10, 11, 13; invariants R3 to BR-6, 7, 8; hierarchy and borrowing R4 to BR-14, 15; non-preemption R5 to BR-12, 15, 16; accounting R6 to BR-9, 14, 16; env total and unset to BR-26, 28; derived concurrency to BR-9; ordering to BR-13; setter chain and runner size to BR-1, 2, 3, 4, 8; roles to BR-4, 5; isolation to BR-19, 20; bulk review to BR-1, 7, 23; new org to BR-24; existing orgs to BR-21; lowered total to BR-25; too-big run to BR-17 (the gate and worker tests assert a failure code, not a queue).

| Rule  | Behaviour                                                                                                                              | Layer                        | Where the test lives                                                   | E2E env |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- | ---------------------------------------------------------------------- | ------- |
| BR-1  | Platform bulk save persists and each org reads the saved values; bulk request contract (many rows, one save; single-org change sends one row) | contract, integration        | `packages/contracts/src/*.test.ts`, `apps/api/test/**`                  | —       |
| BR-1  | Edit rows on /platform/capacity, save, values show after reload                                                                         | e2e                          | `apps/web/e2e/mock/`                                                   | mock    |
| BR-1  | Same bulk save against the real API                                                                                                    | e2e                          | `apps/web/e2e/local/`                                                  | local   |
| BR-2  | Org owner and admin save project limits within the org's maximum; org limits routes allowed per role                                    | integration                  | `apps/api/test/**`                                                     | —       |
| BR-2  | Org admin sets project limits through the Resources tab (states incl. staged table, saving, saved)                                       | e2e                          | `apps/web/e2e/mock/`, and the unset-total local spec (below)            | mock    |
| BR-3  | Runner size saved; derived concurrency changes and a new run's pod gets that size                                                        | e2e                          | `apps/web/e2e/local/`                                                  | local   |
| BR-3  | Runner size field in Desk Agent Limits is editable for the project admin                                                                 | e2e                          | `apps/web/e2e/mock/`                                                   | mock    |
| BR-4  | Level-skipping denials: project admin cannot edit project limits, org admin cannot edit org limits, platform admin edits org rows only   | integration                  | `apps/api/test/**` (real guard)                                        | —       |
| BR-4  | Role-based denial of those edits                                                                                                        | e2e                          | `apps/web/e2e/local/` (following `rbac-*.spec.ts`)                      | local   |
| BR-4  | Edit control absent for lower roles                                                                                                     | e2e                          | `apps/web/e2e/mock/`                                                   | mock    |
| BR-5  | Role matrix: `resource-allocation:read` and `:update` belong to owner and admin only; a project-level grant never yields them            | contract (unit)              | `packages/contracts/src/*.test.ts`                                     | —       |
| BR-5  | Migration role rows match `access.ts` (existing role/permission sync check)                                                              | integration                  | `packages/db/test/**`                                                  | —       |
| BR-5  | Member, viewer and project-scoped admin get 403 on org limits routes before any id lookup; member and viewer get 403 on own project usage           | integration                  | `apps/api/test/**`                                                     | —       |
| BR-5  | Member or viewer cannot see or edit the org Resources tab and gets 403 on a direct call                                                  | e2e                          | `apps/web/e2e/local/` (cast from `rbac-cast.ts`)                       | local   |
| BR-5  | Resources tab hidden for member and viewer; Limits page shows no access                                                                         | e2e                          | `apps/web/e2e/mock/`                                                   | mock    |
| BR-6  | Child maximum within parent maximum (project in org, org in pool): table-driven rule tests, 409 on the route                              | unit, contract, integration  | `packages/core/test/**`, `packages/contracts/src/*.test.ts`, `apps/api/test/**` | —       |
| BR-6  | Inline field errors on Resources and Capacity screens                                                                                    | e2e                          | `apps/web/e2e/mock/`                                                   | mock    |
| BR-7  | Guarantee sums and guaranteed <= maximum; budget check counts all orgs; one invalid row rejects the whole save and nothing is written; stale-version save rejected (two sequential saves) | unit, integration | `packages/core/test/**`, `apps/api/test/**`                          | —       |
| BR-7  | Review step and budget check on the capacity page; mixed-validity bulk save rejected against the real API                                 | e2e                          | `apps/web/e2e/mock/`, `apps/web/e2e/local/`                            | mock    |
| BR-8  | Runner-size validation: above the project maximum, zero, the default when unset; rejected with an error, not clamped; lowering a maximum below a set runner size is saved | unit, contract, integration | `packages/core/test/**`, `packages/contracts/src/*.test.ts`, `apps/api/test/**` | —   |
| BR-8  | Runner size error shown inline on the Limits tab                                                                                         | e2e                          | `apps/web/e2e/mock/`                                                   | mock    |
| BR-9  | Derived concurrency: min over CPU and RAM of floor(Maximum / runner size), edge values (0, less than one run, CPU-bound vs RAM-bound); contract: the update schema no longer accepts `maxConcurrentRuns` and the DTO returns it derived | unit, contract | `packages/core/test/**`, `packages/contracts/src/*.test.ts` | —    |
| BR-9  | Field is read-only in Desk Agent Limits and Setup                                                                                        | e2e                          | `apps/web/e2e/mock/`                                                   | mock    |
| BR-9  | A project whose allocation fits 2 runs shows 2 and its third run queues                                                                  | e2e                          | `apps/web/e2e/local/`                                                  | local   |
| BR-10 | Admission rule (own maximum, every parent maximum, guaranteed vs borrowable), table-driven, injected `Clock`; worker grants when it fits  | unit, integration (worker)   | `packages/core/test/**`, `apps/worker/test/**` (time-skipping)         | —       |
| BR-10 | A run on a project whose limits fit starts without waiting                                                                                | e2e                          | `apps/web/e2e/local/`                                                  | local   |
| BR-11 | Run waits and stays queued when no capacity (failing-first test for the stated bug: capacity for 2 pods and concurrency 3, the third run must queue) | integration (worker)        | `apps/worker/test/**`                                                  | —       |
| BR-11 | Third run on 2-run capacity waits, then starts when one ends                                                                              | e2e                          | `apps/web/e2e/local/`                                                  | local   |
| BR-11 | "Waiting for capacity: <level> is full" on list and detail                                                                                       | e2e                          | `apps/web/e2e/mock/`                                                   | mock    |
| BR-12 | Release on end (done, failed, cancelled) frees the reservation and re-evaluates the queue; idempotent release; restart does not double-reserve; cancel while queued holds nothing | integration (worker)  | `apps/worker/test/**`                                                  | —       |
| BR-13 | Order table: a run inside its guarantee beats an older borrowed run; ties go oldest by queue seq, across many tenants and permutations     | unit                         | `packages/core/test/**`                                                | —       |
| BR-13 | Grant order after a release                                                                                                               | integration (worker)         | `apps/worker/test/**` (time-skipping)                                  | —       |
| BR-13 | Contention: the lender's new in-guarantee run is granted before an older borrowed run                                                     | e2e                          | `apps/web/e2e/local/` (two orgs seeded)                                | local   |
| BR-14 | Accounting (guaranteed, reserved, borrowed, available, maximum) from reservations, not runtime usage; CPU and RAM only                    | unit                         | `packages/core/test/**`                                                | —       |
| BR-14 | B borrows A's idle capacity                                                                                                               | e2e                          | `apps/web/e2e/local/`                                                  | local   |
| BR-29 | Sums of guaranteed, reserved, borrowed (reserved above guaranteed, never negative), available (maximum minus reserved, 0 when over) and maximum for a project, an org (sum over its projects' reservations) and the platform pool (sum over orgs); edge values: nothing reserved, over-reserved after a lowered limit, unset pool | unit | `packages/core/test/**` | —       |
| BR-29 | Org accounting route: owner and admin allowed; member and viewer 403 before any id lookup; another org 404; project-scoped admin of P1 gets nothing of P2 or the org's totals; no lender identity in org aggregates; response passes `expectContract` | integration | `apps/api/test/**` (real guard, `withOrg`, as `agentdesk_app`) | —       |
| BR-29 | Resources tab shows the five figures for CPU and RAM; loading, empty and error states | e2e | `apps/web/e2e/mock/` | mock    |
| BR-29 | One reserved run raises the org's reserved and lowers its available, and they return when the run ends | e2e | `apps/web/e2e/local/` | local   |
| BR-30 | Pool figures route allowed to the platform admin only (org users 403); `gateTotals` read-only query returns reserved and per-org reserved; null reserved when the gate cannot be read; response passes `expectContract` | integration, integration (worker) | `apps/api/test/**`, `apps/worker/test/**` | —       |
| BR-30 | /platform/capacity shows the pool figures; loading, empty (unset total shows "Not set") and error states | e2e | `apps/web/e2e/mock/` | mock    |
| BR-30 | One reserved run raises the pool's reserved and lowers its available, and they return when the run ends | e2e | `apps/web/e2e/local/` | local   |
| BR-29 | Per-project `borrowed` = max(0, reserved - project guaranteed) on each project row; edges: reserved below the guarantee gives 0, zero guarantee, over-reserved | unit | `packages/core/test/**` | —       |
| BR-29 | `GET /api/orgs/:orgId/resource-allocations`: owner and admin allowed; member and viewer 403 before any id lookup; another org 404; a project admin of P1 sees no row for P2; per-row `reserved` and `borrowed` present; response passes `expectContract` | integration | `apps/api/test/**` (real guard, `withOrg`) | —       |
| BR-29 | Row meters (Running now and Borrowed) on the org Resources table | e2e | `apps/web/e2e/mock/` | mock    |
| BR-30 | Per-org `borrowed` on the pool = max(0, reserved - org guarantee) on each org row; edges: reserved below the guarantee gives 0, zero guarantee, over-reserved | unit | `packages/core/test/**` | —       |
| BR-30 | `GET /api/platform/resource-allocations`: platform admin only (org users 403); per-org `reserved` is null with status 200, not 5xx, when the gate is unreadable (fake unreadable gate) | integration | `apps/api/test/**` | —       |
| BR-30 | Row meters on the /platform/capacity table, including the display when `reserved` is null | e2e | `apps/web/e2e/mock/` | mock    |
| BR-31 | Lowering a Maximum below a set runner size is saved (api); the affected run fails at admission with the error code (core unit and worker); running runs untouched | unit, integration, integration (worker) | `packages/core/test/**`, `apps/api/test/**`, `apps/worker/test/**` | —       |
| BR-15 | Lender contention stops new borrowed admissions and never stops a running job                                                             | integration (worker)         | `apps/worker/test/**`                                                  | —       |
| BR-15 | Existing borrowed runs continue after the lender's run is granted                                                                         | e2e                          | `apps/web/e2e/local/`                                                  | local   |
| BR-16 | Lowered quota applies to future admissions only; running runs untouched                                                                   | integration (worker)         | `apps/worker/test/**`                                                  | —       |
| BR-16 | Lowered quota keeps running runs, only new admissions wait                                                                                | e2e                          | `apps/web/e2e/local/`                                                  | local   |
| BR-17 | A run bigger than an applicable maximum fails at once with the error code (also after a maximum is lowered below a set runner size), and does not queue                                 | unit, integration (worker)   | `packages/core/test/**`, `apps/worker/test/**`                         | —       |
| BR-18 | A paused run resumed with no capacity waits in the queue; a pod-crash auto-restart and a live-run reopen never wait (exempt kinds in admission) | unit, integration (worker) | `packages/core/test/**`, `apps/worker/test/**` (time-skipping + replay) | —       |
| BR-18 | Resume a paused run while capacity is full: queued, then starts; crash a run (fake-fail path) while full: restarts at once | e2e | `apps/web/e2e/local/` | local   |
| BR-19 | Per new route: allowed, 403 before any id lookup, 404 out of scope, cross-org (org A vs org B) through the real guard and `withOrg`; reason and aggregate views carry no other tenant's usage, lender identity or existence | integration | `apps/api/test/**` | —       |
| BR-19 | RLS leak test for `resource_allocations` (and the backfilled rows) as `agentdesk_app`                                                    | integration                  | `packages/db/test/rls.int.test.ts` and `packages/db/test/**`           | —       |
| BR-19 | Role-based denial of another org's or project's allocation                                                                                | e2e                          | `apps/web/e2e/local/` (following `rbac-*.spec.ts`)                     | local   |
| BR-20 | A project admin on P1 gets 404 and nothing for P2; org-level permissions never come from a project grant                                  | integration                  | `apps/api/test/**`                                                     | —       |
| BR-21 | Migration 0052 over seeded pre-migration orgs, projects and in-flight runs: every existing org gets a 0/0 row per dimension, RLS holds, re-apply changes nothing, existing runs and rows untouched | integration | `packages/db/test/**` (real Postgres)                               | —       |
| BR-21 | An existing org's new run is blocked with "no capacity allocated"; runs already running keep going (replay test with the `patched('resource-gate')` marker) | unit, integration (worker) | `packages/core/test/**`, `apps/worker/test/**`                    | —       |
| BR-21 | A pre-existing 0/0 org's run is blocked with the reason, the platform admin sets limits through the bulk save, the run starts             | e2e                          | `apps/web/e2e/local/` (seeded pre-existing 0/0 org)                    | local   |
| BR-22 | One audit row per changed limit or runner-size row (who, what, level), one per row of a bulk save, none on a rejected save | integration | `apps/api/test/**` | —       |
| BR-22 | Change a limit, the entry shows on the existing audit pages (OrgAudit for project limits and runner size, PlatformAudit for org limits) with the "Resource limits updated" label | e2e | `apps/web/e2e/local/` | local   |
| BR-22 | The existing audit pages render the new allocation events with their label and the filter option, from `@/mocks` fixtures | e2e | `apps/web/e2e/mock/` | mock    |
| BR-23 | All-or-nothing bulk save, budget check counts all orgs, mixed-validity request writes no partial rows                                      | integration                  | `apps/api/test/**`                                                     | —       |
| BR-23 | Review step shows only changed rows (before and after) and Save is disabled until reviewed                                                 | component (route test)       | `apps/web/src/**`                                                      | —       |
| BR-23 | Edit one row: review shows that row only, save; edit two rows: review shows both                                                          | e2e                          | `apps/web/e2e/mock/`                                                   | mock    |
| BR-23 | Same against the real API, including a rejected mixed-validity save                                                                       | e2e                          | `apps/web/e2e/local/`                                                  | local   |
| BR-24 | A new org reads as 0/0 (absence read as 0/0); its runs queue blocked with "no capacity allocated"                                         | integration                  | `packages/db/test/**`, `apps/api/test/**`                              | —       |
| BR-24 | A new org's run is blocked, then starts after the platform admin sets limits                                                              | e2e                          | `apps/web/e2e/local/`                                                  | local   |
| BR-25 | Over-allocated detection and reduce-only rule: a save that brings the sum within the total is accepted, one that lowers a row but stays over is accepted, one that raises any guarantee while over is rejected | unit, integration | `packages/core/test/**`, `apps/api/test/**`                        | —       |
| BR-25 | Startup does not fail with the env total below the guarantees; running runs untouched and new admissions follow existing limits           | unit, integration (worker)   | `packages/core/test/config.test.ts`, `apps/worker/test/**`             | —       |
| BR-25 | Red over-allocated warning on /platform/capacity                                                                                          | e2e                          | `apps/web/e2e/mock/`                                                   | mock    |
| BR-25 | Operator lowers the env total: warning shows, a save that raises a guarantee is rejected, one that does not saves, a running run continues                           | e2e                          | `apps/web/e2e/local/` (own stack or the over-allocated seed)           | local   |
| BR-26 | With the total unset, a guarantee above 0 is rejected (409 `pool_unset`) while guarantee 0 and maximum 0 still save                        | unit, integration            | `packages/core/test/**`, `apps/api/test/**`                            | —       |
| BR-26 | Capacity page with the total unset shows the "set the total first" state and disables guarantee inputs                                    | e2e                          | `apps/web/e2e/mock/`                                                   | mock    |
| BR-26 | A guarantee above 0 is rejected against the real API                                                                                      | e2e                          | `apps/web/e2e/local/` (own stack or the unset seed)                    | local   |
| BR-27 | A project with no allocation row reads as guaranteed 0 and maximum = the org's maximum (inheritance rule; DTO) | unit, integration | `packages/core/test/**`, `apps/api/test/**` | —       |
| BR-27 | Limits tab shows guaranteed 0 and the org's maximum for such a project | e2e | `apps/web/e2e/mock/` | mock    |
| BR-27 | Its run starts within the org's capacity | e2e | `apps/web/e2e/local/` | local   |
| BR-28 | Total unset: admission denied for any org and project even with limits set, reason "platform capacity not set"; total set but org 0/0: denied "no capacity allocated"; both set: admitted | unit | `packages/core/test/**`                                          | —       |
| BR-28 | A run requested with the total unset stays queued with the reason, and is granted after the gate receives the total and the limits; replay test covers the new branch | integration (worker) | `apps/worker/test/**` (time-skipping + replay)                | —       |
| BR-28 | An unset env total parses to "unset" (neither 0 nor unlimited) and startup does not fail                                                  | unit                         | `packages/core/test/config.test.ts`                                    | —       |
| BR-28 | Blocked reason text on a run                                                                                                              | e2e                          | `apps/web/e2e/mock/`                                                   | mock    |
| BR-28 | A run in any org is blocked; after the operator sets the total, the platform admin sets org limits and the org admin sets project limits, the run starts | e2e                       | `apps/web/e2e/local/` (own stack or the unset seed)                    | local   |
| —     | Job spec uses the project's runner size and the reservation equals it through one shared function; the gate request carries the runner size | unit, integration (worker)   | `packages/core/test/kube/job-spec.test.ts`, `apps/worker/test/**`      | —       |
| —     | Disk and workspace storage are not part of the vector or admission                                                                        | unit                         | `packages/core/test/**`                                                | —       |
| —     | Continue-as-new carries the queue and leases; replay with the `patched('resource-gate')` marker for mid-deploy overshoot                  | integration (worker)         | `apps/worker/test/**`                                                  | —       |

### Not provable by e2e

- Reservation versus runtime usage: the fake pod does not consume real RAM; proved by core unit tests (BR-14 row).
- Tie-break order across many tenants and permutations: core unit tests.
- Continue-as-new carrying queue and leases: worker time-skipping test (existing pattern).
- Mid-deploy overshoot while pre-patch runs end, and an actual deploy with the old workflow mid-flight: not reproducible in e2e; proved by the replay test with the `patched` marker and the migration integration test.
- Concurrent bulk saves racing: a true parallel race is non-deterministic; proved by two sequential saves on a stale version in API integration.
- Pod size actually enforced: the fake pod enforces no real limits; the runner size on the pod is proved by the job-spec unit test and the local spec's pod-spec marker only.
- Run bigger than an applicable maximum failing at once (BR-17): the testing area lists no e2e; proved by core unit and worker tests.

### Fakes and fixtures

- `FakeKubeGateway`: existing, extended with a fake cluster capacity from env (no new dependency).
- `FakeTemporalClient` and the time-skipping env: existing.
- `@/mocks` DTO fixtures for allocation and accounting views, parsed with contracts schemas, plus MSW scenarios for loading, empty, error, read-only and forbidden: new.
- Local seed of two orgs with two projects each, fake-pod controls to hold a run until released, a seeded project with a known runner size and Maximum, a seeded new org with no allocation rows, a seeded pre-existing 0/0 org, the member and viewer cast from `rbac-cast.ts` (existing): new except the cast.
- A fake env total that can be set below the seeded guarantees (existing config override) and an unset-total seed: new seed values, no new dependency.
- A shared seed helper that gives test orgs ample limits and a platform total, so non-capacity tests and fixtures that assumed unrestricted orgs keep working: new, used by tests only, never a production default.

### Security tests

- For each new route: allowed, 403 (permission before any id lookup), 404 out of scope, cross-org (org A vs org B), and project scope (admin on P1 gets nothing from P2), through the real guard and `withOrg`. `own` cases apply only where a route is `own`-scoped.
- RLS leak test for `resource_allocations` and for the backfilled rows, run as `agentdesk_app`.
- A project admin cannot raise their own limit; org-level permissions never come from a project grant.
- Role matrix tests (see BR-5 rows).
- A bulk save by a non-platform-admin is a whole 403 and writes nothing; a mixed-validity bulk request writes no partial rows; another org's row in a bulk request by an org admin is not accepted.
- A project admin cannot set a runner size above the project Maximum (400/409, not clamped silently).
- Queued-reason and aggregate views never reveal another org's usage, lender identity or existence; the blocked reason text carries no other tenant's data.
- At least one role-based e2e case (see BR-4 and BR-5 rows). No access test is weakened, skipped or deleted.
- Determinism: no real sleeps or `Date.now()` in logic; ordering by queue seq, never wall time; seeded ids; local e2e waits on fake-pod markers with `waitFor`.

### Coverage risks

- New admission, accounting and derivation code is pure, so table-driven tests reach the 80% changed-line target.
- Workflow code is hidden from v8 coverage; `fake-workflow-runtime` is a supplement only, and the time-skipping and replay tests stay the real check.
- New routes and tables fall in the tenancy and run-sandbox sensitive groups (90% lines, 85% branches), covered by the access matrix above. The backfill is SQL, covered by the migration integration test.
- No threshold, baseline or exclude change is planned.

## Agent calls

- Agent call: no new run status; a waiting or blocked reason is shown instead (business: avoids changing the status model).
- Agent call: Borrowable is derived (Maximum minus Guaranteed), and guarantees may not be over-committed (business: so the two cannot disagree and protection is real).
- Agent call: the reservation is the runner size, held while the pod is held; concurrency is the lower of the CPU and RAM quotients (business: one function for the Job and the gate).
- Agent call: runner size is bounded by the project Maximum and defaults to today's pod size from env; there is no operator pod-size cap (business; the human clarified the operator sets no pod size).
- Agent call: a run in an org at 0 and 0 is shown as blocked and waits with a reason (business). A run bigger than a Maximum fails at once with an error code (the human's answer).
- Agent call: a project with no allocation in an org with limits inherits the org's Maximum with guaranteed 0, BR-27 (business: an org admin need not set every project first).
- Agent call: over-allocated saves are accepted if they raise no guarantee; a stale multi-row save is refused with a reload prompt; one audit entry per changed row (business).
- Agent call: `resource-allocation:update` and reading org limits are held by owner and admin only; project usage read goes to any role with project access; runner size edit is a project-level permission for the project admin role (business: follows the human's role answer; the architecture area uses `project:update`).
- Agent call: no ticket comment, audit only; `max_concurrent_runs` stops being enforced; a cleared limit falls back to the parent (business).
- Agent call: rollout notes must say that no run starts until the platform total and org limits are set (business).
- Agent call: org limits live in the platform table `platform_org_allocations` (architecture: the one-table atomic save must sum all orgs, and a sixth `SECURITY DEFINER` function is the costlier security path).
- Agent call: a missing row is read as 0/0 (fail closed), so there is no org-create hook; the backfill still writes explicit rows (architecture).
- Agent call: the pool keys stay optional in the schema because an unset key is a state the product reports; dev, CI and chart values set them explicitly and the api logs a warning when unset (architecture).
- Agent call: maximum 0 and an unset pool both wait with a reason code and do not fail (architecture).
- Agent call: all three change kinds are audited: org-limit saves in `platform_audit_log`, project-limit saves in `audit_log`, runner-size changes in `audit_log` with before and after numbers (architecture: one row per changed row, ids and numbers only).
- Agent call: the server revalidates every save, with no preview route (architecture).
- Agent call: the reduce-only test is that a save raises no guarantee, even if the total stays over (architecture, as the human answered).
- Agent call: one singleton gate for all tenants (architecture: admission must see all siblings and parents atomically).
- Agent call: the runner size lives on `projects` and is edited with `project:update` (architecture).
- Agent call: accounting is a SQL sum of `runs.reserved_*` (architecture).
- Agent call: org `available` ignores other orgs' use (not visible to a tenant); the pool can still make a run wait, shown by the wait reason (architecture).
- Agent call: pool reserved and borrowed come from a new read-only Temporal query `gateTotals` on `resource-gate`, not SQL, because RLS forbids a cross-tenant sum under `withOrg` and a sixth `SECURITY DEFINER` function is the costlier path; if the gate cannot be read the route returns capacity and guarantees with reserved null (architecture).
- Agent call: a run that would borrow (it is outside its own guarantee) while a lender's run is waiting for its guarantee back waits with `org_full` when its org is still within the org guarantee, otherwise `platform_full`. It is the BR-11 reason text and names no other tenant (business: no new wording, nothing leaks).
- Agent call: the org allocation list (`orgResourceAllocationsList`) returns every project of the org as one array, not `pageOf`: the Resources tab needs the full set for the org budget and saves all rows in one request, and the set is bounded by the org's project count. It is a settings table, not a data list (backend.md section 11).
- Agent call: no new routes for row figures; the two existing allocation list responses gain per-row `reserved` and `borrowed` per dimension, with the same permissions and scope. Project rows: SUM(`runs.reserved_*`) GROUP BY `project_id` under `withOrg` with the `org_id` filter, borrowed = max(0, reserved - project guaranteed). Org rows: reserved from `gateTotals` per orgId, borrowed = max(0, reserved - org guarantee), reserved null if the gate cannot be read (architecture).
- Agent call: the runner-size save check is the BR-8 wording: refuse when the runner exceeds the project Maximum (the effective maximum already includes the org maximum and the pool); the separate "min(project maximum, pool)" guard is dropped as redundant (architecture).
- Agent call: pre-patch runs with null reservations understate usage in both accounting views during the deploy window (architecture, already accepted overshoot).
- Agent call: a limit of 0 set by an admin keeps the "blocked with a reason" behaviour (BR-21, BR-24, BR-28) and is not a failure, because it is to be raised later; a run bigger than a Maximum above 0 fails (business).
- Agent call: a small ResourceMeter per project and org row, and a ResourceSummary card, show accounting on screen (ui-ux: the requirement tracks the values for each tenant).
- Agent call: pre-patch runs are not counted by the new gate, which allows bounded overshoot during deploy (architecture).
- Agent call: "Runs at once" is the minimum over CPU and RAM of floor(project Maximum / runner size), recalculated live in the form (ui-ux).
- Agent call: ResourceMeter is built on Meter styles, with no new ds primitive and no new tokens (ui-ux).
- Agent call: units are cores and GB; Borrowable is shown derived and read-only (ui-ux).
- Agent call: lowering below reserved is allowed with a note (ui-ux).
- Agent call: no optimistic update; mutations invalidate the resources, project and runs keys (ui-ux).
- Agent call: the org Resources tab has no review step because the human asked for review on the platform page only (ui-ux).
- Agent call: project rows are disabled with a hint while the org has no limits or the platform total is unset (ui-ux).
- Agent call: blocked reasons are kept distinct from "Waiting for capacity" and are checked in the order platform, org, project (ui-ux).
- Agent call: non-platform banners say "Runs wait until the operator sets it" because members cannot set env (ui-ux).
- Agent call: ReviewChangesDialog traps focus and returns it to the "Review changes" button on close (ui-ux).
- Agent call: a failing test first for the stated bug (capacity for 2 pods and concurrency 3, the third run must queue); it fails today because the gate grants up to `limit` (testing).
- Agent call: `FakeKubeGateway` gets a fake capacity instead of a new dependency (testing).
- Agent call: a runner size above the project Maximum is rejected with a validation error instead of clamping, so tests can pin the rule (testing).
- Agent call: a local e2e that changes the env total runs in its own stack, or relies on the already over-allocated or unset seed, because the env total needs a stack restart (testing).
- Agent call: the shared seed helper gives test orgs ample limits and a platform total; test-only, never a production default (testing).

## Open questions

- None.

## E2E requirements

These rules are requirements. Each is what a user can see at the UI (screens, fields and run reasons change: /platform/capacity, the org Resources tab, the project Limits tab, queued runs; the API serves them and enforces the same rules); the feature is done when every case below passes as an e2e spec. Derived from this spec's business rules, not from the code.

### Rules

| Id    | Category      | Rule                                                                                                                                                                                                                                                                                                                  | Source                                  |
| ----- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| BR-1  | permission    | When a platform admin saves guaranteed and maximum CPU and RAM for orgs on /platform/capacity, each org's Resources tab shows the saved values after a reload.                                                                                                                                                       | spec ## Business rules > Rules          |
| BR-2  | permission    | When an org owner or admin saves guaranteed and maximum CPU and RAM for a project in their org, the project's Limits tab shows them after a reload.                                                                                                                                                                 | spec ## Business rules > Rules          |
| BR-3  | permission    | When a project admin saves the runner size (CPU and RAM per run) for their project, the project's Limits tab shows it after a reload.                                                                                                                                                                               | spec ## Business rules > Rules          |
| BR-4  | permission    | When an org admin tries to change their own org's limits, or a project admin tries to change the project's limits, they see no edit control, and the API answers 403.                                                                                                                                                | spec ## Business rules > Rules          |
| BR-5  | permission    | When a member or viewer opens the project Limits tab, they get no access to it (the "You don't have access" state) and no usage shows. They see no org Resources tab, and a direct call for the org's limits gets 403.                                                                                                                              | spec ## Business rules > Rules          |
| BR-6  | validation    | When a project's Maximum is saved above its org's Maximum, or an org's above the platform total, the admin sees an inline error and nothing is saved.                                                                                                                                                                | spec ## Business rules > Rules          |
| BR-7  | validation    | When saved guarantees would add up to more than the parent's guarantee (projects within an org, or all orgs within the platform total, counting every org and not only the edited rows), or a guarantee is above its own Maximum, the admin sees an inline error and nothing is saved.                              | spec ## Business rules > Rules          |
| BR-8  | validation    | When a project admin saves a runner size above the project's Maximum, they see an inline error and nothing is saved. There is no separate operator cap, because the project Maximum is already bounded by the org and platform totals.                                                                              | spec ## Business rules > Rules          |
| BR-9  | display       | When a project has a Maximum and a runner size, the project Limits tab shows "Runs at once" as a calculated read-only number (the lower of floor(Maximum / runner size) for CPU and for RAM), and it changes when either input is saved. The number cannot be typed.                                              | spec ## Business rules > Rules          |
| BR-10 | state         | When a run starts and its reservation fits its project, org and the platform total, the run goes from queued to starting without waiting.                                                                                                                                                                            | spec ## Business rules > Rules          |
| BR-11 | state         | When no capacity is available at any level, the new run stays `queued`, and the run list and run detail show "Waiting for capacity" naming the level that is full, for example "Waiting for capacity: organization is full" (project, organization or platform).                                                     | spec ## Business rules > Rules          |
| BR-12 | state         | When a running run ends (done, failed, cancelled, timed out, paused or expired), its reservation is released and the oldest eligible queued run starts.                                                                                                                                                              | spec ## Business rules > Rules          |
| BR-13 | ordering      | When several runs wait, runs whose tenant is still inside its guarantee start first, then the rest, oldest first.                                                                                                                                                                                                    | spec ## Business rules > Rules          |
| BR-14 | borrowing     | When a project or org has used its guarantee and a sibling is idle, a new run borrows the idle capacity up to its Maximum, and the usage shows the borrowed amount.                                                                                                                                                  | spec ## Business rules > Rules          |
| BR-15 | borrowing     | When a lender needs its guarantee back, no new borrowed run starts, and borrowed runs already running finish untouched.                                                                                                                                                                                              | spec ## Business rules > Rules          |
| BR-16 | edge          | When an admin lowers a limit below what is reserved, running runs keep running, new runs wait, and the admin sees "Applies to new runs. Running runs keep their reservation."                                                                                                                                        | spec ## Business rules > Rules          |
| BR-17 | edge          | When a run's size is larger than its project's Maximum above 0 (or the org's or platform's), the run fails at once with a clear error code, and the run detail shows it.                                                                                                                                             | spec ## Business rules > Rules          |
| BR-18 | edge          | When a paused run is resumed, it waits in the queue if there is no capacity. A run restarted automatically after a pod crash, or a live run reopened, never waits.                                                                                                                                                   | spec ## Business rules > Rules          |
| BR-19 | tenancy       | When a user of another org opens Resources or calls the API for an org or project that is not theirs, they get 403 or 404 as for any other record and never see its limits or usage.                                                                                                                                 | spec ## Business rules > Rules          |
| BR-20 | tenancy       | When a project admin of project P1 opens the limits of project P2 (which they have no grant on), they get 404 and see nothing.                                                                                                                                                                                       | spec ## Business rules > Rules          |
| BR-21 | compatibility | When this feature is deployed, every org that already exists starts at guaranteed 0 and maximum 0. Its queued runs, new runs and resumes show "blocked" with the reason, and runs already running keep going, until a platform admin sets its limits.                                                                | spec ## Business rules > Rules          |
| BR-22 | audit         | When an admin changes any limit or runner size, an audit entry shows who changed what at which level.                                                                                                                                                                                                                | spec ## Business rules > Rules          |
| BR-23 | workflow      | When a platform admin edits several org rows on /platform/capacity and chooses Review, they see before and after for the changed rows only. Confirming saves all the changes together and cancelling saves nothing. When only one org row was edited, the review shows only that row, and the sum check still counts all orgs. | spec ## Business rules > Rules          |
| BR-24 | state         | When a new org is created, its guaranteed and maximum CPU and RAM are 0, so its runs show "blocked" with the reason until a platform admin sets its limits.                                                                                                                                                          | spec ## Business rules > Rules          |
| BR-25 | edge          | When the operator lowers the platform total below the sum of org guarantees, the platform keeps running, /platform/capacity shows a red over-allocated warning, and a save is accepted if it does not raise any guarantee, even if the total stays over. Running runs are never stopped.                              | spec ## Business rules > Rules          |
| BR-26 | validation    | When the platform total is not set, a platform admin who saves a guarantee above 0 sees an inline error ("Set the platform capacity first") and nothing is saved.                                                                                                                                                    | spec ## Business rules > Rules          |
| BR-27 | display       | When an org has limits but a project in it has none set, the project's Limits tab shows guaranteed 0 and a Maximum equal to the org's Maximum, so its runs can start within the org's capacity.                                                                                                                      | spec ## Business rules > Rules          |
| BR-28 | state         | When the platform total is not set, every run of every org shows "Blocked: platform capacity is not set" and none starts, until the total is set.                                                                                                                                                                    | spec ## Business rules > Rules          |
| BR-29 | display       | When an org owner or admin opens the org's Resources tab, the API returns for CPU and RAM the org's Guaranteed, Running now, Borrowed (running now above guaranteed), Available and Maximum; the chart shows Running now, Borrowed and Available as text, and Guaranteed and Maximum on the bar. Members and viewers get 403, and the numbers never include another org's data. | spec ## Business rules > Rules          |
| BR-30 | display       | When a platform admin opens /platform/capacity, the API returns for CPU and RAM the platform pool's Guaranteed (given out), Running now, Borrowed, Available and Maximum (the total); the chart shows Running now, Borrowed and Available as text, and Guaranteed and Maximum on the bar. Nobody else can see it. | spec ## Business rules > Rules          |
| BR-31 | edge          | When an admin lowers a project's Maximum below a runner size already set, the save is allowed, and later runs that no longer fit fail at once with the error code (BR-17). Running runs are untouched.                                                                                                              | spec ## Business rules > Rules          |

### Test cases

Conventions: "Platform admin", "Org owner", "Org admin", "Project admin", "Member" and "Viewer" are the signed-in role. CPU is entered in cores and RAM in GB (spec ## UI and Storybook, Copy). Local cases use the seed in spec ## Testing > Fakes and fixtures (two orgs with two projects each, fake-pod controls that hold a run until released). Mock cases use `@/mocks` fixtures and MSW scenarios. Agent call: wording where the spec gives none follows its existing examples: Maximum error "Maximum is larger than this organization's maximum" (project in org) or "Maximum is larger than the platform capacity" (org in platform); guarantee-sum error "Guarantees add up to more than this organization's guarantee" (or "the platform capacity"); "Guaranteed is larger than Maximum"; queue position "Queue position: <n>"; the Runs-at-once hint "No limits set yet."; audit entries show who, what and level (BR-22 wording). Cross-org access answers 404 (AGENTS.md: never 403 for another org's record).

#### BR-1: Platform bulk save shows on each org's Resources tab

| Case   | Type       | Env   | Given | Steps | Expected |
| ------ | ---------- | ----- | ----- | ----- | -------- |
| TC-1.1 | positive   | mock  | Signed in as Platform admin. Platform total is set (CPU 16 cores, RAM 64 GB). Org A and Org B each at 0 and 0. | 1. Open /platform/capacity. 2. Set Org A Guaranteed CPU 4, RAM 16 and Maximum CPU 8, RAM 32. 3. Set Org B Guaranteed CPU 2, RAM 8 and Maximum CPU 6, RAM 24. 4. Choose "Review changes". 5. Choose "Save all". 6. Reload the page. | A saved toast shows after step 5. After the reload the table shows Org A and Org B with the values entered. |
| TC-1.2 | positive   | local | Platform total set. Org A and Org B seeded at 0 and 0. Signed in as Platform admin. | 1. Open /platform/capacity. 2. Set Org A Guaranteed CPU 4, RAM 16, Maximum CPU 8, RAM 32. 3. Choose "Review changes", then "Save all". 4. Sign in as Org owner of Org A. 5. Open /o/$org/settings/resources and reload. | The Resources tab of Org A shows Guaranteed CPU 4 and RAM 16 GB, and Maximum CPU 8 and RAM 32 GB. |
| TC-1.3 | permission | local | Signed in as Org admin of Org A (not a platform admin). | 1. Open /platform/capacity. | The user does not reach the capacity table; the "You don't have access" state or a not-found page shows, and no org limits appear. |

#### BR-2: Org admin saves project limits

| Case   | Type       | Env   | Given | Steps | Expected |
| ------ | ---------- | ----- | ----- | ----- | -------- |
| TC-2.1 | positive   | mock  | Signed in as Org admin. Org has Guaranteed CPU 8, RAM 32 GB and Maximum CPU 16, RAM 64 GB. Project P1 has no limits. | 1. Open /o/$org/settings/resources. 2. In the project table set P1 Guaranteed CPU 2, RAM 8 and Maximum CPU 6, RAM 24. 3. Save (no review step). 4. Reload. 5. Open P1's Limits tab. | A saved toast shows after step 3. After the reload P1's row shows the values. The Limits tab of P1 shows Guaranteed 2 CPU and 8 GB, Maximum 6 CPU and 24 GB. |
| TC-2.2 | positive   | mock  | Same as TC-2.1, signed in as Org owner. | 1. Open /o/$org/settings/resources. 2. Set P1 Guaranteed CPU 1, RAM 4 and Maximum CPU 4, RAM 16. 3. Save. 4. Reload. | P1's row shows the saved values. |
| TC-2.3 | state      | mock  | Signed in as Org admin. Org has 0 and 0. | 1. Open /o/$org/settings/resources. | The info banner "No limits set yet. Runs in this organization wait until a platform admin sets its limits." shows, and the project rows are disabled with a hint. |

#### BR-3: Project admin saves the runner size

| Case   | Type       | Env   | Given | Steps | Expected |
| ------ | ---------- | ----- | ----- | ----- | -------- |
| TC-3.1 | positive   | mock  | Signed in as Project admin of P1. P1 Maximum is CPU 8 cores, RAM 32 GB. | 1. Open P1's Limits tab. 2. Set Runner size CPU (cores) 2 and Memory (GB) 4. 3. Save. 4. Reload. | The runner size fields are editable. After the reload they show CPU 2 and Memory 4 GB. |
| TC-3.2 | positive   | local | P1 seeded with Maximum CPU 4 cores, RAM 8 GB and a known runner size of CPU 1, RAM 2 GB. Signed in as Project admin of P1. | 1. Open P1's Limits tab and note "Runs at once". 2. Set Runner size CPU 2 and Memory 4 GB. 3. Save and reload. 4. Start a new run in P1. | The Limits tab shows the new runner size after the reload and "Runs at once" is the lower of floor(4 / 2) and floor(8 / 4), which is 2. The new run's pod is created with CPU 2 and 4 GB (pod-spec marker of the fake pod). |
| TC-3.3 | state      | local | Same as TC-3.2. A run started before the change is running. | 1. Save a new runner size as in TC-3.2. 2. Open the earlier run. | The earlier run keeps its old size and keeps running (runner size applies to future runs only). |

#### BR-4: Level-skipping edits are refused

| Case   | Type       | Env   | Given | Steps | Expected |
| ------ | ---------- | ----- | ----- | ----- | -------- |
| TC-4.1 | permission | mock  | Signed in as Org admin. | 1. Open /o/$org/settings/resources. | The org's own Guaranteed and Maximum show read-only with no edit control. Only the project table is editable. |
| TC-4.2 | permission | mock  | Signed in as Project admin of P1. | 1. Open P1's Limits tab. | P1's Guaranteed and Maximum show read-only with no edit control; the runner size fields are editable. |
| TC-4.3 | permission | local | Signed in as Org admin of Org A. | 1. Send `PUT /api/platform/resource-allocations` with one row for Org A and its current `version`. | The API answers 403 and Org A's limits are unchanged on its Resources tab. |
| TC-4.4 | permission | local | Signed in as Project admin of P1 (no org-level grant). | 1. Send `PUT /api/orgs/:orgId/resource-allocations` with a row for P1 raising its Maximum. | The API answers 403 and P1's Limits tab shows the old values. |
| TC-4.5 | permission | local | Signed in as Platform admin. | 1. Send `PUT /api/orgs/:orgId/resource-allocations` for a project of Org A. | The API answers 403 (a platform admin edits org rows only) and the project's limits are unchanged. |

#### BR-5: Member and viewer have no access to Limits

| Case   | Type       | Env   | Given | Steps | Expected |
| ------ | ---------- | ----- | ----- | ----- | -------- |
| TC-5.1 | permission | mock  | Signed in as Member of P1. | 1. Open P1's Limits tab. 2. Open the org settings side menu. | The "You don't have access" state shows and no usage or field appears. The org settings menu has no Resources item. |
| TC-5.2 | permission | mock  | Signed in as Viewer of P1. | 1. Open P1's Limits tab. | Same as TC-5.1: no access, no usage. |
| TC-5.3 | permission | mock  | Signed in as Member. | 1. Visit /o/$org/settings/resources directly. | The "You don't have access" state shows and no limits appear. |
| TC-5.4 | permission | local | Signed in as Member (cast from `rbac-cast.ts`). | 1. Open P1's Limits tab. 2. Send `GET /api/orgs/:orgId/resources`. | The Limits tab shows "You don't have access" and no usage. The API answers 403, for `GET /api/orgs/:orgId/resources` and for the project's usage route. |
| TC-5.5 | permission | local | Signed in as Viewer. | 1. Visit /o/$org/settings/resources directly. 2. Send `GET /api/orgs/:orgId/resource-allocations`. | The page shows "You don't have access". The API answers 403. |

#### BR-6: Maximum above the parent's Maximum is refused

| Case   | Type       | Env  | Given | Steps | Expected |
| ------ | ---------- | ---- | ----- | ----- | -------- |
| TC-6.1 | negative   | mock | Org admin. Org Maximum CPU 8 cores. | 1. Open /o/$org/settings/resources. 2. Set P1 Maximum CPU 9. 3. Save. | The inline error "Maximum is larger than this organization's maximum" shows on the Maximum field and nothing is saved; after a reload P1 shows its previous values. |
| TC-6.2 | boundary   | mock | Same. | 1. Set P1 Maximum CPU 8 (equal to the org's). 2. Save. | The save succeeds and the saved toast shows. |
| TC-6.3 | negative   | mock | Org admin. Org Maximum RAM 32 GB. | 1. Set P1 Maximum Memory 33 GB. 2. Save. | An inline error shows on the Maximum field and nothing is saved. |
| TC-6.4 | negative   | mock | Platform admin. Platform total CPU 16 cores. | 1. Open /platform/capacity. 2. Set Org A Maximum CPU 17. 3. Choose "Review changes". | An inline error shows on the Maximum field and nothing is saved; "Save all" cannot apply it. |
| TC-6.5 | boundary   | mock | Same. | 1. Set Org A Maximum CPU 16. 2. Review and "Save all". | The save succeeds. |

#### BR-7: Guarantee sums and guarantee above Maximum are refused

| Case   | Type       | Env   | Given | Steps | Expected |
| ------ | ---------- | ----- | ----- | ----- | -------- |
| TC-7.1 | negative   | mock  | Org admin. Org Guaranteed CPU 8. P1 Guaranteed CPU 5 already saved; P2 at 0. | 1. Set P2 Guaranteed CPU 4. 2. Save. | The inline error "Guarantees add up to more than this organization's guarantee" shows (5 + 4 is above 8) and nothing is saved. |
| TC-7.2 | boundary   | mock  | Same. | 1. Set P2 Guaranteed CPU 3 (5 + 3 equals 8). 2. Save. | The save succeeds. |
| TC-7.3 | negative   | mock  | Org admin. | 1. Set P1 Guaranteed CPU 6 and Maximum CPU 4. 2. Save. | The inline error "Guaranteed is larger than Maximum" shows on Guaranteed and nothing is saved. |
| TC-7.4 | negative   | mock  | Platform admin. Platform total CPU 16. Org A guarantee 10 saved; Org B 0; Org C 4 saved and not edited. | 1. Edit only Org B Guaranteed CPU 3. 2. Choose "Review changes". | The budget check counts every org (10 + 3 + 4 is above 16), an inline error shows, and Save is blocked even though only one row was edited. The footer reads "Budget: <used> of <total> guaranteed". |
| TC-7.5 | negative   | local | Platform admin. Platform total CPU 16. Org A 10 guaranteed. | 1. Edit Org A Guaranteed CPU 12 (valid) and Org B Guaranteed CPU 8 (makes the sum 20). 2. Review and "Save all". 3. Reload. | The save is rejected as a whole; Org A still shows 10 guaranteed after the reload (no partial save). |
| TC-7.6 | negative   | local | Same, signed in as Platform admin. | 1. Load /platform/capacity in two tabs. 2. Save a change to Org A in the first tab. 3. In the second tab save a change to Org A without reloading. | The second save is refused with the stale-edit banner and a reload prompt; the first tab's values remain. |

#### BR-8: Runner size above the project Maximum is refused

| Case   | Type       | Env  | Given | Steps | Expected |
| ------ | ---------- | ---- | ----- | ----- | -------- |
| TC-8.1 | negative   | mock | Project admin. P1 Maximum CPU 4 cores, RAM 8 GB. | 1. Open P1's Limits tab. 2. Set Runner size CPU 5. 3. Save. | The field shows "Runner size is larger than this project's maximum", the entry is kept and nothing is saved. |
| TC-8.2 | negative   | mock | Same. | 1. Set Runner size Memory 9 GB. 2. Save. | The same inline error shows and nothing is saved. |
| TC-8.3 | boundary   | mock | Same. | 1. Set Runner size CPU 4 and Memory 8 GB (equal to the Maximum). 2. Save. | The save succeeds. |
| TC-8.4 | boundary   | mock | Same. | 1. Set Runner size CPU 0. 2. Save. | An inline error shows and nothing is saved (minimum is 1 millicore and 1 MiB). |

#### BR-9: "Runs at once" is calculated and read-only

| Case   | Type       | Env   | Given | Steps | Expected |
| ------ | ---------- | ----- | ----- | ----- | -------- |
| TC-9.1 | positive   | mock  | Project admin. P1 Maximum CPU 4 cores, RAM 8 GB, runner size CPU 1, RAM 2 GB. | 1. Open P1's Limits tab. 2. Try to type into "Runs at once". | "Runs at once" shows 4 and cannot be edited. |
| TC-9.2 | state      | mock  | Same. | 1. Change Runner size CPU to 2 (RAM stays 2 GB). | "Runs at once" updates to 2 (CPU-bound: floor(4 / 2) = 2, floor(8 / 2) = 4, the lower is 2). |
| TC-9.3 | boundary   | mock  | Same. | 1. Change Runner size Memory to 3 GB and CPU to 1. | "Runs at once" shows 2 (RAM-bound: floor(8 / 3) = 2). |
| TC-9.4 | boundary   | mock  | P1 has no limits set. | 1. Open P1's Limits tab. | "Runs at once" shows 0 with the hint "No limits set yet." |
| TC-9.5 | state      | mock  | Org admin opens Setup2 for a new Desk Agent. | 1. Open Setup2's agent step. | The max-concurrent input is gone; runner size fields (defaults prefilled) and a read-only "Runs at once" show. |
| TC-9.6 | positive   | local | P1 seeded so its Maximum fits exactly 2 runs of its runner size. Fake pods held until released. | 1. Open P1's Limits tab. 2. Start three runs in P1. 3. Open the run list. | "Runs at once" shows 2. Two runs start; the third stays queued with "Waiting for capacity". |

#### BR-10: A fitting run starts without waiting

| Case    | Type     | Env   | Given | Steps | Expected |
| ------- | -------- | ----- | ----- | ----- | -------- |
| TC-10.1 | positive | local | P1 seeded with limits for 2 runs, no run active. Platform total and org limits set. | 1. Start a run in P1. 2. Watch the run list. | The run goes from queued to starting without a "Waiting for capacity" reason. |
| TC-10.2 | boundary | local | P1 has 1 run active and room for exactly one more. | 1. Start a run in P1. | The run starts without waiting (it fits at every level exactly). |

#### BR-11: Waiting for capacity names the full level

| Case    | Type     | Env   | Given | Steps | Expected |
| ------- | -------- | ----- | ----- | ----- | -------- |
| TC-11.1 | negative | local | P1 capacity for 2 runs, fake pods held, two runs running. | 1. Start a third run in P1. 2. Open the run list and the run detail. | The third run stays queued and both views show "Waiting for capacity" naming the full level (project). |
| TC-11.2 | state    | local | Same as TC-11.1. | 1. Release one of the two running runs so it ends. | The third run starts. |
| TC-11.3 | state    | mock  | A queued run whose org is full. | 1. Open the run list. 2. Open the run detail. | Both show "Waiting for capacity: organization is full" and, on the detail, "Queue position: <n>". |
| TC-11.4 | state    | mock  | Queued runs whose full level is the project and the platform. | 1. Open the run list. | The reasons read "Waiting for capacity: project is full" and "Waiting for capacity: platform is full" respectively. |

#### BR-12: Not e2e

Not e2e: reservation release on every end kind and the queue re-evaluation are internal gate behaviour; proved by integration (worker) (spec ## Testing). The visible "third run starts when one ends" step is in TC-11.2.

#### BR-13: Waiting order

| Case    | Type  | Env   | Given | Steps | Expected |
| ------- | ----- | ----- | ----- | ----- | -------- |
| TC-13.1 | state | local | Two orgs seeded. Org B has used its guarantee and borrows to its Maximum (its older run queued, borrowed). Org A (lender) is inside its guarantee. Platform full. | 1. Start a new run in Org A. 2. Release one running run so capacity frees. | Org A's newer in-guarantee run starts before Org B's older run. |
| TC-13.2 | state | local | Two runs queued in the same project, both past its guarantee, platform full. | 1. Release one running run. | The older queued run starts first. |

#### BR-14: Borrowing idle capacity

| Case    | Type     | Env   | Given | Steps | Expected |
| ------- | -------- | ----- | ----- | ----- | -------- |
| TC-14.1 | positive | local | P1 and P2 in the same org. P1 guaranteed for 1 run, Maximum 3 runs; P2 guaranteed for 2 runs and idle. Fake pods held. | 1. Start two runs in P1. 2. Open P1's Limits tab and the org Resources tab as Org admin. | The second run starts (borrowing P2's idle capacity). The usage shows Borrowed above 0 for P1 and for the org's rows. |
| TC-14.2 | negative | local | Same, P1 already at its Maximum. | 1. Start another run in P1. | The run stays queued with "Waiting for capacity" naming the project as full. |
| TC-14.3 | boundary | local | Same, P2 not idle (its guarantee in use). | 1. Start two runs in P1. | The second run does not borrow; it waits and Borrowed stays 0. |

#### BR-15: Lender contention

| Case    | Type  | Env   | Given | Steps | Expected |
| ------- | ----- | ----- | ----- | ----- | -------- |
| TC-15.1 | state | local | P1 runs 2 runs (1 borrowed from P2). P2 has a queued run that needs its guarantee. Fake pods held. | 1. Start a further run in P1. 2. Open the run list. | No new borrowed run starts in P1 (the further run waits). The two running P1 runs continue running. |
| TC-15.2 | state | local | Same, then P2's run is granted when capacity frees. | 1. Release one P1 run. 2. Watch P2 and the remaining P1 borrowed run. | P2's run starts and the remaining borrowed P1 run is still running and untouched. |

#### BR-16: Lowering a limit below what is reserved

| Case    | Type     | Env   | Given | Steps | Expected |
| ------- | -------- | ----- | ----- | ----- | -------- |
| TC-16.1 | state    | local | P1 has 2 runs running (fake pods held). Org admin signed in. | 1. Lower P1's Maximum to 1 run's worth and save. 2. Start a new run in P1. 3. Open the run list. | The note "Applies to new runs. Running runs keep their reservation." shows. Both running runs keep running; the new run waits with "Waiting for capacity". |
| TC-16.2 | boundary | local | Same. | 1. Lower P1's Maximum to 0 and save. | Running runs keep running, Available shows 0, and new runs are blocked with the reason "Blocked: no capacity allocated to this project". |
| TC-16.3 | state    | local | Platform admin. Org A has runs running. | 1. Lower Org A's Maximum below what is reserved. 2. Review and "Save all". | The note shows, running runs continue, and a new Org A run waits. |

#### BR-17: Not e2e

Not e2e: the testing area lists no e2e; the fast failure with its error code is proved by core unit and worker integration tests (spec ## Testing and ## Not provable by e2e).

#### BR-18: Resume and crash restart

| Case    | Type     | Env   | Given | Steps | Expected |
| ------- | -------- | ----- | ----- | ----- | -------- |
| TC-18.1 | state    | local | A run is paused. P1's capacity is now full (other runs held). | 1. Resume the paused run. | The run shows queued with "Waiting for capacity". |
| TC-18.2 | state    | local | Same, then one running run ends. | 1. Release one running run. | The resumed run starts. |
| TC-18.3 | positive | local | P1's capacity is full. A running run crashes (fake-fail path). | 1. Make the run's pod crash. | The run restarts at once and never shows "Waiting for capacity". |
| TC-18.4 | positive | local | P1's capacity is full. A live run is open. | 1. Reopen the live run. | It reopens at once and never waits. |
| TC-18.5 | positive | local | Same as TC-18.1 but capacity free. | 1. Resume the paused run. | The run goes to starting without waiting. |

#### BR-19: Another org's limits and usage are not visible

| Case    | Type       | Env   | Given | Steps | Expected |
| ------- | ---------- | ----- | ----- | ----- | -------- |
| TC-19.1 | permission | local | Signed in as Org owner of Org A. Org B exists. | 1. Send `GET /api/orgs/<Org B id>/resources`. 2. Send `GET /api/orgs/<Org B id>/resource-allocations`. | Both answer 404 (never 403 for another org's record), with no limits, usage or existence data in the body. |
| TC-19.2 | permission | local | Signed in as Project admin of Org A's P1. Org B's project PB exists. | 1. Send `GET /api/projects/<PB id>/resources`. | The API answers 404 with no data. |
| TC-19.3 | permission | local | Signed in as Org owner of Org A. | 1. Open /o/<Org B slug>/settings/resources. | A not-found page shows, with no Org B figures. |
| TC-19.4 | permission | local | Org A's run waits because the platform is full of Org B's runs. Signed in as Member of Org A. | 1. Open the waiting run's detail. | The reason names the full level only; no other org's usage, lender or name shows. |

#### BR-20: Not e2e

Not e2e: the project-level 404 for P2 is proved by API integration with the real guard (spec ## Testing); the visible cross-project check is in TC-19.2.

#### BR-21: Existing orgs start at 0 and 0

| Case    | Type       | Env   | Given | Steps | Expected |
| ------- | ---------- | ----- | ----- | ----- | -------- |
| TC-21.1 | state      | local | Seeded pre-existing org at 0 and 0, with one run already running and one run queued. Platform total set. Platform admin signed in. | 1. Open the queued run's detail. 2. Open the running run. | The queued run shows "Blocked: no capacity allocated to this organization". The running run keeps running. |
| TC-21.2 | state      | local | Same. | 1. Start a new run. 2. Resume a paused run. | Both show the same blocked reason and do not start. |
| TC-21.3 | positive   | local | Same. | 1. Open /platform/capacity as Platform admin. 2. Set the org's limits to fit one run. 3. Review and "Save all". 4. Open the earlier queued run. | The org row showed "No limits set yet" before the save. After the save the queued run starts. |

#### BR-22: Audit entries

| Case    | Type     | Env   | Given | Steps | Expected |
| ------- | -------- | ----- | ----- | ----- | -------- |
| TC-22.1 | positive | local | Org admin signed in. | 1. Save P1's limits. 2. Open /o/$org/settings/audit. | An entry labeled "Resource limits updated" shows who made the change and P1 as the level. |
| TC-22.2 | positive | local | Project admin signed in. | 1. Save the runner size. 2. Open the org audit page as Org admin. | An entry shows the actor and the project, with before and after numbers. |
| TC-22.3 | positive | local | Platform admin signed in. | 1. Save limits for two orgs in one "Save all". 2. Open /platform/audit. | Two entries show, one per changed org, each with the actor and the org. |
| TC-22.4 | negative | local | Platform admin; a save that is rejected (over the platform total). | 1. Attempt the invalid save. 2. Open /platform/audit. | No new entry shows for the rejected save. |
| TC-22.5 | state    | mock  | Audit fixtures with the new allocation events. | 1. Open OrgAudit and PlatformAudit. 2. Open the action filter. | The events show with the "Resource limits updated" label and the filter lists that option. |

#### BR-23: Review before saving

| Case    | Type       | Env   | Given | Steps | Expected |
| ------- | ---------- | ----- | ----- | ----- | -------- |
| TC-23.1 | positive   | mock  | Platform admin. Orgs A, B and C with limits. | 1. Edit Org A and Org B only. 2. Choose "Review changes". | The review lists Org A and Org B with before and after, and not Org C. |
| TC-23.2 | positive   | mock  | Same. | 1. Edit Org A only. 2. Choose "Review changes". | The review shows only Org A. The budget footer counts every org. |
| TC-23.3 | positive   | mock  | Same as TC-23.1. | 1. Choose "Review changes". 2. Choose "Save all". | Both changes save together and show after a reload. |
| TC-23.4 | state      | mock  | Same. | 1. Edit Org A and Org B. 2. Choose "Review changes". 3. Cancel. | The review closes, the entries are kept in the table, and nothing is saved after a reload. |
| TC-23.5 | boundary   | mock  | No edits made. | 1. Open /platform/capacity. | Save is disabled. |
| TC-23.6 | negative   | local | Platform admin. | 1. Edit two orgs, one valid and one over the platform total. 2. Review and "Save all". 3. Reload. | The save is rejected and neither org has changed after the reload. |
| TC-23.7 | positive   | local | Platform admin. | 1. Edit two valid org rows. 2. Review and "Save all". 3. Reload. | Both rows show the saved values. |

#### BR-24: New org starts blocked

| Case    | Type     | Env   | Given | Steps | Expected |
| ------- | -------- | ----- | ----- | ----- | -------- |
| TC-24.1 | state    | local | A newly created org with no allocation rows and a project. Platform total set. | 1. Open /platform/capacity as Platform admin. 2. Open the new org's runs and start a run. | The org row shows 0 and 0 with "No limits set yet". The run shows "Blocked: no capacity allocated to this organization". |
| TC-24.2 | positive | local | Same. | 1. Set the new org's limits and a project's limits to fit a run. 2. Save. | The blocked run starts. |

#### BR-25: Platform total below the guarantees

| Case    | Type       | Env   | Given | Steps | Expected |
| ------- | ---------- | ----- | ----- | ----- | -------- |
| TC-25.1 | state      | mock  | Platform total CPU 8 and org guarantees sum to 12. Platform admin. | 1. Open /platform/capacity. | A red banner "Platform capacity is below what organizations are guaranteed. Running runs keep going. You can save only changes that do not raise any guarantee." shows. |
| TC-25.2 | negative   | mock  | Same. | 1. Raise Org A's guarantee. 2. Review changes. | A field error shows and Save is blocked. |
| TC-25.3 | boundary   | mock  | Same. | 1. Lower Org A's guarantee, keeping the total over. 2. Review and "Save all". | The save is accepted. |
| TC-25.4 | state      | local | Over-allocated seed, one run running. | 1. Open /platform/capacity. 2. Raise a guarantee and save. 3. Lower a guarantee and save. | The warning shows. The raise is rejected; the lowering saves. The running run keeps running. |

#### BR-26: Total unset blocks guarantees above 0

| Case    | Type       | Env   | Given | Steps | Expected |
| ------- | ---------- | ----- | ----- | ----- | -------- |
| TC-26.1 | negative   | mock  | Platform total unset. Platform admin. | 1. Open /platform/capacity. 2. Set Org A Guaranteed CPU 1. 3. Choose "Review changes". | The platform total shows "Not set" and the banner "Platform capacity is not set. Set it in the environment before giving any organization a guarantee." shows. An inline error "Set the platform capacity first" shows and nothing is saved. |
| TC-26.2 | boundary   | mock  | Same. | 1. Set Org A Guaranteed 0 and Maximum 0. 2. Review and "Save all". | The save succeeds. |
| TC-26.3 | negative   | local | Stack started without the total (unset seed). | 1. Try to save a guarantee above 0 for an org. | The save is rejected with "Set the platform capacity first" and the org's guarantee is unchanged after a reload. |

#### BR-27: Project without limits inherits the org's Maximum

| Case    | Type     | Env   | Given | Steps | Expected |
| ------- | -------- | ----- | ----- | ----- | -------- |
| TC-27.1 | display  | mock  | Org Maximum CPU 8, RAM 32 GB. Project P3 has no limits set. | 1. Open P3's Limits tab. | Guaranteed shows 0 and Maximum shows CPU 8 and RAM 32 GB. |
| TC-27.2 | positive | local | Same, with a runner size that fits. | 1. Start a run in P3. | The run starts within the org's capacity. |
| TC-27.3 | negative | mock  | Org has 0 and 0 and P3 has no limits. | 1. Open P3's Limits tab. | Maximum shows 0 and the runs show "Blocked: no capacity allocated to this project". |

#### BR-28: Total unset blocks every run

| Case    | Type     | Env   | Given | Steps | Expected |
| ------- | -------- | ----- | ----- | ----- | -------- |
| TC-28.1 | state    | mock  | Platform total unset; a queued run in an org with limits. | 1. Open the run list. 2. Open the run detail. 3. Open the project's Limits tab and the org Resources tab. | The run shows "Blocked: platform capacity is not set". The Limits tab and Resources tab show "Platform capacity is not set. Runs wait until the operator sets it." and the project rows are disabled. |
| TC-28.2 | state    | local | Stack with the total unset; Org A and Org B have limits. | 1. Start a run in each org. | Both show "Blocked: platform capacity is not set" and neither starts. |
| TC-28.3 | positive | local | Same; the operator sets the total, the platform admin sets org limits and the org admin sets project limits. | 1. Restart the stack with the total set (own stack). 2. Set the limits. 3. Open the blocked run. | The run starts. |
| TC-28.4 | state    | local | Total unset; a run already running. | 1. Open the running run. | It keeps running. |

#### BR-29: Org Resources figures

| Case    | Type       | Env   | Given | Steps | Expected |
| ------- | ---------- | ----- | ----- | ----- | -------- |
| TC-29.1 | display    | mock  | Org owner. Org Guaranteed CPU 8, Maximum 16; running 10, of which 2 borrowed; available 6. | 1. Open /o/$org/settings/resources. | CPU and Memory each show Running now, Borrowed and Available as text, and Guaranteed and Maximum on the bar (tick and bar end). The info line "Based on reserved size, not live usage." shows. |
| TC-29.2 | state      | mock  | Same, with loading, empty and error scenarios. | 1. Open the page in each scenario. | Loading shows a Skeleton, empty (no limits) shows zeros and "No limits set yet", error shows a Banner and Retry. |
| TC-29.3 | display    | mock  | Org with project rows. | 1. Open the project table. | Each project row shows a small meter with Running now and Borrowed. |
| TC-29.4 | state      | local | Org seeded with a known limit. Fake pods held. | 1. Note Running now and Available. 2. Start one run. 3. Release the run. | Running now rises by the run's size and Available falls by it; both return when the run ends. |
| TC-29.5 | permission | local | Member and Viewer. | 1. Send `GET /api/orgs/:orgId/resources`. | 403 for both, no figures. |
| TC-29.6 | tenancy    | local | Two orgs with runs. Org owner of Org A. | 1. Open Org A's Resources tab while Org B has a run. | Org A's figures exclude Org B's run. |

#### BR-30: Platform pool figures

| Case    | Type       | Env   | Given | Steps | Expected |
| ------- | ---------- | ----- | ----- | ----- | -------- |
| TC-30.1 | display    | mock  | Platform admin. Total CPU 16 and RAM 64 GB. | 1. Open /platform/capacity. | The summary card shows Guaranteed (given out), Running now, Borrowed, Available and Maximum for CPU and Memory as in the Chart text rule. |
| TC-30.2 | state      | mock  | Loading, unset total and error scenarios. | 1. Open the page in each. | Loading shows a Skeleton; unset total shows "Not set"; error shows a Banner and Retry. |
| TC-30.3 | state      | mock  | Reserved for an org cannot be read (null). | 1. Open the table. | The org's row meter shows an unavailable display and the page does not error. |
| TC-30.4 | state      | local | Seeded orgs with a known limit. | 1. Note the pool's Running now and Available. 2. Start a run. 3. Release it. | Running now rises and Available falls by the run's size; both return when it ends. |
| TC-30.5 | permission | local | Org owner of Org A. | 1. Visit /platform/capacity. 2. Send `GET /api/platform/resource-pool`. | No capacity page shows; the API answers 403 (an org user lacks the platform permission; no other org's record is involved). |

#### BR-31: Not e2e

Not e2e: lowering a Maximum below a set runner size and the run's fast failure are proved by core unit, API and worker integration tests (spec ## Testing).
