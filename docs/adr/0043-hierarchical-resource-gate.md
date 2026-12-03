# 0043. One platform-wide gate admits runs against hierarchical CPU and RAM limits

- Status: Accepted
- Date: 2026-12-01
- Amended: 2026-12-03 (#374): a gate that starts fresh rebuilds its leases and limits
- Source: [Hierarchical resource allocation design](../superpowers/specs/2026-12-01-hierarchical-resource-allocation-design.md) (Architecture: Overview, Other decisions); [plan](../superpowers/plans/2026-12-01-hierarchical-resource-allocation.md); issue #367

## Context

[0009](0009-temporal-for-durable-work.md) gave each project its own `ProjectGateWorkflow` that capped the number of concurrent runs. Project admins could set that number higher than the infrastructure carries, so more pods could start than fit. CPU and RAM are the real quantities, and they are limited at three levels (platform, org, project), with guarantees that can be borrowed. This supersedes the per-project gate decision in 0009 and the `/resume` wording in [0022](0022-pause-and-resume-runs-on-a-per-run-volume.md) that re-queues through the project gate.

## Decision

- **One singleton gate.** A single `ResourceGateWorkflow` (workflow id `resource-gate`) replaces the per-project gates. Admission must see every sibling and parent atomically; a per-project gate plus separate org and platform gates would deadlock or double count.
- **State.** A tree of nodes {guaranteed, maximum, reserved} per dimension, a queue of entries {runId, orgId, projectId, vector}, and active leases. Ids and numbers only.
- **Signals.** `requestSlot`, `releaseSlot`, `setAllocation` and `restoreLeases` are idempotent and only mutate state; the main loop admits. Grants signal `granted` to `run-{id}` as before. A read-only query `gateTotals` serves the pool figures.
- **Order.** Runs inside their tenant's guarantee first, then oldest first. Unused capacity can be borrowed. The gate never preempts: lowering a limit affects future admissions only.
- **Limits reach the gate** in the `requestSlot` payload and through `setAllocation` signals from the api, so the workflow reads no other tenant's rows. Each set of limits carries a version (the saved rows' newest `updated_at`, epoch ms, from the database clock). A seed in `requestSlot` fills a gap or replaces older limits, and a `setAllocation` older than the limits the gate holds is dropped, so a stale seed never overwrites newer limits and a lost signal heals on the next request.
- **Leases are rebuilt when the gate starts fresh.** A reset or terminated gate loses its leases. A gate that is not a continue-as-new runs one activity, `restoreGateState`, before its main loop, under `patched('gate-rebuilds-leases')`. The activity reads the runs in `starting`, `running`, `idle` and `done` that have a full reservation (`reserved_cpu_millicores` and `reserved_memory_mib`), and the saved org and project limits of the orgs and projects those runs belong to. Every read goes through `withOrg`, one org at a time. It then signals the gate: limits through the existing `setAllocation` (so the version rule above drops stale ones; a tenant with no saved rows gets none, and the next seed fills it), then one `restoreLeases`. A gate that continues as new carries `rebuilt: true` and does not repeat this. Nothing held means nothing is sent.
- **`restoreLeases`** carries leases `{runId, orgId, projectId, vector}`. It sends `granted` only to a restored run that was queued in the new gate (it asked after the reset, for example a reopened or resumed run, and never asks again); other restored holders were granted before the reset. A lease for a run the gate already holds is skipped (no double count), and a run that was queued or marked failed in the new gate becomes a lease and leaves the queue. A restored lease may exceed a limit: the gate never preempts, so it only affects future admissions.
- **The workflow still reads no tenant rows.** Only the activity reads the database, and only ids and numbers reach the gate. The activity has no catch: it retries until it succeeds, and the gate admits nothing and reads as not settled until it has.
- **Reservation** equals the pod limits equals the project's runner size, from one function shared by `job-spec` and the gate request. It is written only by `setRunStatus` to `runs.reserved_*`.
- **Rollout.** The gate is introduced under `patched('resource-gate')`. Runs that started before the patch keep releasing to `gate-{projectId}`; they carry no reservation and may overshoot briefly. The per-project `setLimit` signal and `project-schedules.setLimit` are removed. `projects.max_concurrent_runs` stays as an unused column; the derived "runs at once" replaces it.
- **Failure.** If the gate is unreachable, `requestSlot` retries and runs stay queued; nothing is admitted without it. If the database is down when a fresh gate starts, the rebuild activity retries and the gate admits nothing until it succeeds. An unset pool is treated as 0 and runs wait with the reason `pool_unset`.

## Consequences

The singleton serializes signals, which is a throughput hotspot, acceptable at PoC scale. Capacity is whatever the operator sets in env; nothing compares it with the real node size. During the deploy window the pool and org figures understate usage because pre-patch runs are not counted. A reset gate regains the leases of runs in `starting`, `running`, `idle` and `done` that hold a reservation; runs that were only queued are not restored and request a slot again as before. Sharding the gate is a later decision if throughput needs it.
