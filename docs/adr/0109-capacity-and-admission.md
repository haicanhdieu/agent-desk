# 0109. Capacity and admission

- Status: Accepted
- Last verified: 2026-12-20 against the head of PR #596
- Replaces: ADR-0043, ADR-0044 (admission side), ADR-0016 (concurrency part) (old numbers, for search)

## Scope

How many runs may hold a pod at once: the platform pool, org and project CPU and RAM limits, the singleton resource gate, reservations and wait reasons. The `platform_org_allocations` table and its grants are in [0102](0102-tenancy-and-data-access.md); the pod spec in [0107](0107-run-sandbox-and-secrets.md); when a run asks for and releases a slot in [0108](0108-run-lifecycle.md); the permission model in [0104](0104-access-control-rbac.md).

## Access

`packages/contracts/src/route-access.ts`. Tenant data touched: `platform_org_allocations` (no RLS, read per org by the session org), `resource_allocations` (RLS by `org_id`, one row per project and dimension), `runners` (the size), `projects.runner_*` (a mirror of the default runner's size), `runs.reserved_*`, `runs.runner_id`.

| Route                                                                                     | Permission                            | Level    |
| ----------------------------------------------------------------------------------------- | ------------------------------------- | -------- |
| Platform pool and org allocations, read and save                                          | `platform-resource:read`, `:update`   | platform |
| Org resources and project allocations, read and save                                      | `resource-allocation:read`, `:update` | org      |
| Project resources (read)                                                                  | `project:update`                      | project  |
| Runner size (`runners.size`; the project update's `runnerSize` sets the default runner's) | `project:update`                      | project  |

## Decision

### Limits

- Capacity is two dimensions, CPU millicores and memory MiB, limited at three levels: the platform pool, each org, each project. Every org and project limit has a `guaranteed` and a `maximum`. `packages/contracts/src/schemas/resources.ts`
- The pool comes only from env `RESOURCE_POOL_CPU_MILLICORES` and `RESOURCE_POOL_MEMORY_MIB`. If either is unset the pool is unset and no new or person-resumed run starts. Nothing compares the pool with the real cluster size. `packages/core/src/config.ts`
- Platform admins set each org's limits in one bulk save; org owners and admins set each project's limits. A missing org row reads as 0/0. A project with no row has guarantee 0 and inherits the org's maximum. `apps/api/src/resources/platform-resources.service.ts`, `apps/api/src/resources/org-resources.service.ts`, `apps/worker/src/workflows/resource-gate-algo.ts`
- A save is validated against its parent and refused as a whole on any error: `stale_version`, `maximum_below_guaranteed`, `over_parent_maximum`, `over_parent_guarantee` (sum of guarantees), `not_reducing` (already over budget and raising a guarantee), `pool_unset` (a guarantee with no pool), `runner_over_maximum`. `packages/core/src/resources/validation.ts`
- A save signals `setAllocation` to the gate, carrying a version (the rows' newest `updated_at`, epoch ms). A failed signal is not an error: the next request's seed heals it. `apps/api/src/resources/gate-allocation.client.ts`

### Reservation

- A run reserves the size of its own runner (`runs.runner_id`; a run with none recorded takes the project's current default runner once and keeps it), or the `RUN_POD_CPU_LIMIT` / `RUN_POD_MEMORY_LIMIT` defaults when that runner has no size. A project with no runner row, or a run whose runner was deleted, reads the `projects.runner_*` mirror. The project DTO carries the default as `defaultRunnerSize` (the Limits and setup screens show it while `runnerSize` is null), and its `runnerSize` comes from the project's default runner. The Runs page header shows no runs-at-once count: it shows the project's used CPU and RAM (the reservations its live runs hold, from `runs.reserved_*`, else their runner size) against the lower of the project and org maximums (the pool's numbers are for platform admins and never reach the header; the pool's room still bounds the counts below), and for each enabled spawner the runs that still fit, at its runner's size (its own runner, else the default runner, else the `RUN_POD_*` size) and bounded as the gate bounds them (room left at the project, the org counting all its projects, and the pool; the org and pool figures come from the gate totals, which also count setup-test leases, or from the run rows when the gate is unreachable; 0 when the pool is unset), read from `stats.capacity` (`runCapacity`, `RunsService.capacityOf`). A run's idle slot note uses `RunDto.runnerMaxConcurrentRuns`, the count at the size of the run's own runner (the default runner's once it is deleted), and the project count for a run from before runners. `apps/api/src/runs/runs.service.ts`, `apps/web/src/features/runs/detail.map.ts`, `apps/web/src/screens/RunsPage.tsx`, `packages/core/src/resources/accounting.ts`. `packages/core/src/runners/resolve.ts`, `apps/worker/src/activities/run.activities.impl.ts`, `apps/api/src/projects/projects.service.ts`. The pod's CPU and memory limits MUST equal this reservation; requests are the env requests capped at it. One function serves both, `runPodReservation`. `packages/core/src/kube/job-spec.ts`, `packages/core/src/resources/reservation.ts`
- A run records the size it was given: `runs.runner_size`, shown on the run detail. Intake writes it when the run is queued, as the runner's size or, when the runner has none, the `RUN_POD_*` size (`effectiveRunnerSize`); a run with no runner is queued with null. `setRunStatus` overwrites it with the vector the run reserves whenever it writes `reserved` with a holding status, so a run that started shows the size its pod got, even when the runner was resized while it was queued or has no row. A run that never starts keeps the queue-time value. It stays after the runner is resized or deleted; null means a run from before the column. `packages/db/src/schema/app.ts`, `packages/core/src/intake/process-ticket-event.ts`, `packages/core/src/intake/process-spawner-firing.ts`, `apps/worker/src/activities/run-status.activity.ts`
- A setup test reserves the size of the runner it tests; a runner with no size (or one deleted before admission) gives the `RUN_POD_CPU_LIMIT` CPU and 2Gi of memory (a test implements nothing, so it does not reserve the run pod memory limit, which an operator may raise). The first admission records that size on the test (`setup_tests.reserved_cpu_millicores`, `reserved_memory_mib`), and every later ask, the pod limits and a restored lease use the recorded size, so a runner resized while the test waits cannot make the pod larger than its lease. Pod limits equal this reservation (`setupTestReservation`). A test with no recorded size (started before the columns existed) falls back to its runner's current size. `packages/core/src/kube/job-spec.ts`, `apps/worker/src/activities/setup-test-slot.activity.ts`, `apps/worker/src/activities/setup-test.activities.impl.ts`
- `setRunStatus` writes `runs.reserved_cpu_millicores` and `reserved_memory_mib` with a holding status (`starting`, `running`, `idle`, `done`) and clears them at `paused` and every final status. Nothing else writes them. `apps/worker/src/activities/run-status.activity.ts`

### The gate

- One singleton `ResourceGateWorkflow` (id `resource-gate`) admits every run and every setup test, so siblings and parents are seen atomically. Its state is ids and numbers only: a queue, leases and the limits it was told. It continues as new after 1000 handled signals or when Temporal suggests it. `apps/worker/src/workflows/resource-gate.workflow.ts`
- The workflow MUST NOT read tenant rows. Limits reach it in the `requestSlot` seed and in `setAllocation`; a seed fills a gap or replaces older limits, and an older `setAllocation` is dropped. `apps/worker/src/workflows/resource-gate.workflow.ts`, `apps/worker/src/workflows/resource-gate-algo.ts`
- Signals `requestSlot`, `releaseSlot`, `setAllocation` and `restoreLeases` only change state; the main loop admits. A grant signals `granted` to `run-{runId}`; a grant that cannot be delivered drops the lease. The read-only query `gateTotals` gives the reserved totals to the api. `apps/worker/src/workflows/resource-gate.workflow.ts`, `apps/api/src/resources/gate-totals.client.ts`
- A setup test asks as a `new` request keyed by its setup test id (carrying its own `workflowId`, so the grant signal goes to `setup-test-{id}`), against its own project, org and the platform pool, and waits for `granted` before its Job is created; while it waits it asks again every 5 minutes (`SLOT_REASK_INTERVAL`), so a gate reset does not strand it. It gives the slot back in finalize. The test fails at once if it is larger than any maximum. `apps/worker/src/activities/setup-test-slot.activity.ts`, `apps/worker/src/workflows/setup-test.workflow.ts`
- Order: runs inside their project's and org's guarantee first, then oldest first. Unused capacity can be borrowed, but a borrowing grant waits while another tenant has a run queued inside its guarantee. A run that does not fit never blocks a later one that does. The gate never preempts: a lowered limit affects only future admissions. `apps/worker/src/workflows/resource-gate-algo.ts`
- Verdicts for a `new` or person `resume` request: wait `pool_unset`, `no_allocation_org`, `no_allocation_project`, or the largest full level (`platform_full`, `org_full`, `project_full`); fail at once `run_exceeds_allocation` when the run is larger than any maximum; else grant. A queued run's wait reason is updated when it changes. `apps/worker/src/workflows/resource-gate-algo.ts`, `apps/worker/src/workflows/run.workflow.ts`
- An automatic crash `restart` and a `reopen` of a kept succeeded session hold a lease that counts against later admissions. `apps/worker/src/workflows/resource-gate-algo.ts`, `apps/worker/src/workflows/run.workflow.ts`
- While runs wait on an unset pool the gate re-reads the pool every 30 s. `apps/worker/src/workflows/resource-gate.workflow.ts`
- A gate that starts fresh (not continued as new) first runs `restoreGateState`: it reads, one org at a time under `withOrg`, the runs in a holding status with a full reservation, the setup tests with status `running` and no `ended_at` (at the size recorded when the test was admitted, else its runner's size, else the setup test default), and their org and project limits, then signals `setAllocation` and one `restoreLeases`. It admits nothing until that activity succeeds; it retries without a cap. A restored lease for a run that queued after the reset is granted. `apps/worker/src/activities/gate-restore.activity.ts`, `apps/worker/src/workflows/resource-gate.workflow.ts`
- Runs that started before the `resource-gate` patch keep asking their old `gate-{projectId}` and carry no reservation. `apps/worker/src/workflows/run.workflow.ts`

## Why

CPU and RAM are what the cluster runs out of, and a per-project run count let admins start more pods than fit. Admission across three levels must be atomic, which one serialized gate gives without locks. Rejected: per-project gates plus separate org and platform gates (deadlock or double counting); a `SECURITY DEFINER` function for the cross-org sum (a costlier security path).

## Consequences and known gaps

- If the gate cannot be reached, `requestSlot` gives up after 5 attempts and the run fails; a resume attempt is given up and the run stays parked.
- An automatic crash restart and a reopen are admitted without waiting for capacity (rule above); this is under human review.
- The singleton serializes every admission, a throughput hotspot at larger scale.
- Runs that were only queued when a gate was reset or terminated are not restored, and nothing in the code makes their run workflow ask again; such a run waits until it is cancelled.
- The daily reconcile releases gate leases whose run workflow (or setup test workflow) is closed, so a lease leaked by a terminated run holds capacity for up to a day.
- A setup test waits for its slot with no time limit, re-asking every 5 minutes, so its workflow history grows by about 2,500 events a day; there is no history guard like a run's 45,000-event one. A setup test that was granted but is still `queued` in the database (between the grant and the end of `createSetupTestJob`) is not restored after a gate reset, so its pod runs uncounted.
- The Setup script tab's "This test" panel (`apps/web/src/screens/RunnerSetupScript.tsx`, fed by `apps/web/src/app/routes/o.$org.p.$project.desk.runners.tsx`) shows the runner's current size (`runner.size`, or "Platform default" when the runner has none), not the size recorded when the test was admitted. The setup test DTO carries no recorded size, so a runner resized after admission can differ from the test pod.
- `projects.max_concurrent_runs` stays as a column read only for pre-patch runs.
- `platform_org_allocations` sits outside RLS; every org-side read MUST filter by the session org.

## Related

[0102](0102-tenancy-and-data-access.md), [0104](0104-access-control-rbac.md), [0107](0107-run-sandbox-and-secrets.md), [0108](0108-run-lifecycle.md), [0113](0113-build-ci-and-deployment.md). Issues #367, #374.
