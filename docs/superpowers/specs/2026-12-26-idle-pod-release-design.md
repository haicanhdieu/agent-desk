<!-- dev-plan: kind=spec id=idle-pod-release rev=3 hash=8a5acaebd695 source=issue#692 -->
# Idle pod release design

Status: draft. Sensitive paths: run Job/runner, terminal, auth (authz of a new route), migrations.
Source: issue #692

## Summary

Runner pods are limited, yet a run can hold one for up to 7 days while nobody works, and several endings delete its files.
A run now frees its pod after 30 s to 10 min without activity, even with a terminal open, and most endings keep the files.
People see a countdown with "Keep session", and a project can turn on `Auto requeue` for runs that hit their time limit.

## Business rules

Confirmed by the human at planning time.

### Goal

A run holds a pod only while someone or the agent is working, and freeing it never discards work a person may review or resume.

"Files" means the run's disk: the repo with changes not yet pushed, and the agent's conversation.

### Actors

| Actor | May do |
| ----- | ------ |
| Owner, admin (`project:update`, project level) | Change the idle time, the kept-done count and `Auto requeue`. |
| A person with `run:update` (`any`/`own`, project level) | "Keep session", Finish, Resume, Stop. A member only on their own run; an admin or owner on any run in scope. |
| Viewer | Sees the countdown, without the "Keep session" button. |
| A person with `terminal:attach` (`any`/`own`, ADR-0110) | Types in the terminal. |
| A person with `run:cancel` (ADR-0108) | Cancel. |
| Mapped ticket user with `run:update` (ADR-0106) | Replies to a run from the ticket. |
| System | Requeues a run automatically, inside the run's org and project. |

### Rules

Surface: UI (run page, run list, project Limits tab), the outermost surface the change reaches.

| Id    | Category            | Rule |
| ----- | ------------------- | ---- |
| BR-1  | validation          | When an admin saves the idle time as a whole number from 30 to 600 seconds, the Limits tab shows it after a reload. |
| BR-2  | validation          | When the idle time entered is below 30, above 600 or not whole, the admin sees a field error and nothing is saved. |
| BR-3  | conditional-display | When a project never set the idle time, or was on 30 min, the Limits tab shows 300 seconds; one above 600 shows 600. |
| BR-4  | state-transition    | When a waiting run has no activity for the idle time, terminal closed, a person sees it Paused, resumable. |
| BR-5  | state-transition    | When a waiting run has an open terminal and nobody types for the idle time, the person sees it Paused, resumable. |
| BR-6  | state-transition    | When a done run has no activity for the idle time, terminal open or closed, the person sees it Succeeded with Reopen. |
| BR-7  | state-transition    | When a reopened session has no activity for the idle time, the person sees it Succeeded with Reopen, never Paused. |
| BR-8  | state-transition    | When a person types in the terminal of a waiting or done run, the countdown restarts. |
| BR-9  | state-transition    | When a terminal is opened or closed, a tab stays visible or output arrives, the countdown does not change. |
| BR-10 | state-transition    | When the agent is working longer than the idle time, the run stays running. |
| BR-11 | state-transition    | When an accepted ticket reply arrives or the agent goes back to work, the pending pause is cancelled. |
| BR-12 | conditional-display | When the last minute starts (the whole period if the idle time is under 60 s), a person with the run open sees a countdown. |
| BR-13 | state-transition    | When a person presses "Keep session", the pause moves one full idle time from the press. |
| BR-14 | limit               | When "Keep session" was used 2 times in a row, the person cannot use it a third time. |
| BR-15 | state-transition    | When there is other activity after that (typing, reply, agent working), "Keep session" is available again. |
| BR-16 | permission          | When a member opens the countdown of their own run they can Keep session; an admin or owner can on any run in scope. |
| BR-17 | permission          | When the person lacks `run:update` on the run (viewer, or member on another's run), they see the countdown without the button and a request is refused. |
| BR-18 | permission          | When a person without `project:update` opens Limits, they cannot change the idle time, `Auto requeue` or kept count. |
| BR-19 | permission          | When a person of another org or project addresses the run or the settings, they get "not found" and nothing changes. |
| BR-20 | state-transition    | When the agent has stopped working and nobody typed since it started waiting, a ticket `/reply` is delivered even with a terminal open. |
| BR-21 | state-transition    | When someone has typed since the agent started waiting and the pod is still up, a ticket `/reply` is not delivered (refused as today). |
| BR-22 | state-transition    | When the time limit is reached with the agent working (`Auto requeue` off) or waiting, the run shows Paused because of the time limit, resumable by a person. |
| BR-23 | state-transition    | When the time limit is reached with the agent done, the run shows Succeeded with Reopen. |
| BR-24 | state-transition    | When the time limit is reached in a reopened session, the run shows Succeeded with Reopen. |
| BR-25 | state-transition    | When the agent program exits normally by itself, the run shows Succeeded with Reopen. |
| BR-26 | state-transition    | When a person finishes a waiting or paused run, it shows Succeeded with Reopen. |
| BR-27 | state-transition    | When a person finishes a done run, it shows Succeeded with Reopen (unchanged). |
| BR-28 | state-transition    | When a person cancels a run, or it fails before the agent starts, it cannot be resumed or reopened. |
| BR-29 | persistence         | When a run paused or succeeded-with-Reopen is resumed within its keep time, the person finds the same files and conversation. |
| BR-30 | limit               | When the keep time is over, the person can no longer resume (paused shows Expired) or reopen. |
| BR-31 | limit               | When the done keep time is 0, a run ending as succeeded offers no Reopen. |
| BR-32 | validation          | When an admin saves "Finished runs to keep" (whole number, default 10, 0 = unlimited), it persists for that project only. |
| BR-33 | limit               | When a done run is kept beyond the project's count, the oldest kept done runs lose Reopen and stay Succeeded. |
| BR-34 | limit               | When the count is 0, no done run is dropped for count. |
| BR-35 | limit               | When paused runs exist, they are neither counted nor dropped. |
| BR-36 | conditional-display | When a project has not changed it, `Auto requeue` is unchecked; an admin's change persists. |
| BR-37 | state-transition    | When `Auto requeue` is on as the limit is reached (even if turned on after the run started), the agent is working and no run waits, the run keeps working for one more limit and its time reads e.g. "1h20, over the 1h limit". |
| BR-38 | state-transition    | When `Auto requeue` is on and, at the limit or any time after, a run is waiting for a pod that this one can free, the over-run run releases its pod and shows Queued (same run). A run that released its pod this way takes a pod back only from a run that reached a time limit (its first or a later one) after it was asked to yield. |
| BR-39 | limit               | When several runs are over-run and one run waits, only as many stop as it needs, the most recently over-run first. |
| BR-40 | state-transition    | When an over-run run stops working, it shows Paused (waiting) or Succeeded (done) at once. |
| BR-41 | state-transition    | When a pod is free in its turn, the requeued run starts with the same files and conversation and the agent continues with no input. |
| BR-42 | state-transition    | When a run is waiting, done, cancelled or stopped by a person, it is not requeued. |
| BR-43 | state-transition    | When an admin changes `Auto requeue` on a working run, the change takes effect at that run's next limit hit, not before. |
| BR-44 | state-transition    | When a requeued run's pod cannot start, it is retried like a crash restart, then stays Paused and resumable. |
| BR-45 | side-effect         | When the time limit pauses a run that has a ticket, the ticket gets a paused comment naming the time limit. |
| BR-46 | side-effect         | When a run is requeued automatically, the ticket gets no pause comment and the run history shows the requeue. |
| BR-47 | state-transition    | When an extended run reaches the next limit with `Auto requeue` off, it shows Paused because of the time limit and is not requeued. |
| BR-48 | state-transition    | When an extended run reaches the next limit with `Auto requeue` on, still working and no run waiting, it keeps working for one more limit. |
| BR-49 | state-transition    | When a person presses "Stop session" on a live run, it shows Paused with its files kept, and a person can resume it. |
| BR-50 | state-transition    | When the pod crashes or is lost after the agent started, the run shows Paused with its files kept and restarts automatically, up to the project's automatic resume count. |

### Not observable

- The extension of the Kubernetes Job deadline: it keeps an extended run's pod alive; its effect is covered by BR-37 and BR-48.
- The long-lived broker run CA: it lets broker calls go on in an extended run (BR-37).
- The typing signal interval: it keeps the countdown accurate (BR-8).

### States

| From | To | Who or what moves it |
| ---- | -- | -------------------- |
| waiting (idle) | paused | Idle time passes; or time limit. |
| done | succeeded, files kept | Idle time passes; or time limit. |
| reopened session | succeeded, files kept | Idle time or time limit; never paused (ADR-0108). |
| working | paused | Time limit with `Auto requeue` off. |
| working | pod freed, queued (same run) | `Auto requeue` on and a run is waiting for capacity. |
| working | working (over-run) | `Auto requeue` on and no run waiting. |
| waiting or paused | succeeded, files kept | A person's Finish. |
| working | succeeded, files kept | The agent program exits with code 0. |
| any live | cancelled, files deleted | Cancel. |
| before the agent starts | failed, files deleted | Failure. |
| running, waiting or done | paused, files kept | A person's "Stop session"; a person resumes it. |
| live, after the agent started | paused, files kept, then queued again | A crashed or lost pod; the automatic restart queues it. |

Forbidden: a working agent is never paused by the idle time.

### Limits and validation

| Input | Format and limits | Default |
| ----- | ----------------- | ------- |
| Idle time | Whole seconds, 30 to 600 | 300 |
| Finished runs to keep | Whole number, 0 or more; 0 (or empty) = unlimited; no upper maximum | 10 |
| `Auto requeue` | Checkbox | off |
| "Keep session" | At most 2 in a row | n/a |

Paused keep time (1 h to 30 days) and done keep time (0 to 7 days) are unchanged.

Migration of stored idle times: 1800 becomes 300; any other value above 600 becomes 600; 300 to 600 is unchanged (today's minimum is 300).

### Edge cases

- The time limit is reached before the agent has started: today's behaviour (`timed_out`, files deleted). For a resume or reopen still starting, the parked state is restored (ADR-0108).
- "Another run is waiting" means a run queued for capacity that freeing this pod would help (not `broker_unavailable` or `pool_unset`, not a limit this pod does not count against).
- There is no cap on the number of requeues.
- The `Auto requeue` value in force when the limit is hit applies. Turning it off after a run is already over its limit does not stop that run; it runs until the next limit hit, then stops and releases the pod. A new run needing the pod still takes it, and that run is requeued.
- An extended run that stops working is paused or succeeded at once (BR-40): the shown limit has passed and only working earned the extension.
- A resume or requeue starts again with one plain run limit.
- A requeued run that cannot start is retried like a crash restart, then stays paused (BR-44).
- A run already done when its pod is lost shows Succeeded with Reopen; after the automatic resume count the run stays Paused (ADR-0108, Unexpected ends).
- "In a row" for "Keep session" is reset by any other activity (typing, reply, agent back to work, resume).
- "One more idle period" counts a full idle time from the press.
- The countdown starts when the run becomes waiting or done, including after a resume or reopen.
- "Keep session" or typing that arrives after the pause has begun does not stop it; Resume is available.
- Done keep time 0: nothing is kept on any "kept" succeeded ending.
- A run dropped by the count cap stays succeeded and cannot reopen.
- Lowering the kept count applies the next time a done run is kept; paused and reopened runs are never dropped.
- Keep time starts when the run ends, including for Finish on a paused run.
- Keep times do not expire a run while it is queued for resume.

### Tenancy and permission

The tenant comes from the session. Another org's or project's record answers 404; a missing permission answers 403 (ADR-0104). Waiting runs of other orgs only affect capacity and are never shown.

| Route, workflow or screen | Permission | Level | Tenant data touched |
| ------------------------- | ---------- | ----- | ------------------- |
| "Keep session" route | `run:update`, `any`/`own` | project | The run's idle deadline and extensions used. |
| Project settings update | `project:update` | project | The project's idle time, kept-done count, `Auto requeue`. |
| Terminal WebSocket | `terminal:attach`, `any`/`own` (unchanged) | project | Typing time of that run. |
| Run page, run list | Existing read access; "Keep session" shown only with `run:update` | project | The run's idle deadline and extensions left. |
| Run workflow: park, requeue, setting read, eviction | System, no user permission | project | The run and its project's settings, inside the run's org and project. |
| Resource gate | System, no user permission | platform, org, project capacity | Leases and queue entries; only capacity crosses orgs. |

### Lifecycle, compatibility and side effects

- Live runs keep their idle time when settings change. Runs started before this change keep the old workflow behaviour. Existing `timed_out` runs are unchanged (their files are already deleted).
- Every project starts with a kept-done count of 10; the platform env `RUN_KEPT_DONE_SESSIONS_PER_PROJECT` stops applying.
- Release by time limit and automatic requeue are recorded in the run's history.
- A time-limit pause posts one paused ticket comment with time-limit wording. A requeue posts no ticket comment. The idle pause comment is unchanged.
- A ticket reply stays framed as untrusted text. The continue message to a requeued run is fixed text with no ticket or repo text.
- The browser's 4-hour unused-terminal disconnect is removed.
- A finished run can be reopened while the done keep time lasts (changes what #126 asked for), and ADR-0108 and ADR-0110 are updated.
- Keep times are upper limits: infra rules may still remove a disk earlier.

### Out of scope

- Changing infra disk rules.
- Interrupting a running pod because another run is queued. Over-run runs (past their time limit with `Auto requeue` on) are the exception.
- Reopen and automatic restart skipping the queue.

Setup-test pods and terminals are not touched: the requirement speaks of runs.

## Architecture

Confirmed by the human at planning time.

### Overview

```mermaid
flowchart LR
    classDef changed stroke-width:3px
    classDef new stroke-dasharray:5 5

    subgraph clients
        WEB["web (apps/web)"]
    end
    subgraph app
        API["api (apps/api)"]
        RUN["run workflow (apps/worker)"]
        GATE["resource gate (apps/worker)"]
    end
    subgraph data
        PG[("Postgres")]
        TEMPORAL["Temporal"]
    end
    subgraph cluster
        K8S["Kubernetes Job"]
        RUNNER["runner + agent plugins"]
    end

    WEB -->|"settings, session-extensions (new)"| API
    WEB <-->|"terminal, run events"| API
    API -->|"typing signal, keepSession update"| TEMPORAL
    TEMPORAL --> RUN
    API --> PG
    RUN -->|"idle deadline, status, settings"| PG
    PG -->|"NOTIFY"| API
    RUN -->|"slotOvertime"| GATE
    GATE -->|"yieldSlot"| RUN
    RUN -->|"set Job deadline (new)"| K8S
    K8S --> RUNNER

    class WEB,API,RUN,GATE,PG,K8S,RUNNER changed
```

By layer (`apps` to `core` to `db`, `contracts`; `web` to `contracts` only):

- `packages/contracts`: project setting ranges, new fields, pause reason, route, `routeAccess`, audit fields.
- `packages/db`: columns, checks, migrations.
- `packages/core`: config, gateway `setJobDeadline`, resume note kind, signal and update names.
- `apps/api`: keep-session route, DTO and SSE fields, typing signal interval.
- `apps/worker`: workflow, gate, activities.
- `images/runner` and `plugins/*/runner/commands.sh`: continue prompt. Only the three agent plugins' `commands.sh` change; names stay provider-neutral.
- `apps/web`: see "UI and Storybook".

#### Contracts

- `AGENT_IDLE_END_SECONDS_MIN` / `MAX` / `DEFAULT` = 30 / 600 / 300.
- Project DTO and update body: `keptDoneSessionsMax` (int >= 0), `autoRequeue` (bool).
- `PauseReason` gains `time_limit`.
- Run DTO and status event: `idleEndsAt`, `sessionExtensionsLeft`. `timeoutSeconds` stays the original limit.
- Route `runs.extendSession` with `routeAccess` `project('run:update','runId')`.

#### Worker

- One patch, `idle-release`, read after `loadRun`. Older runs keep the old behaviour and have no countdown.
- An explicit idle deadline replaces "restart on epoch". It is set on reaching idle or done, on typing, on Keep session and on resume up. Terminal attach and detach never move it. An activity writes the deadline to `runs`, then sends NOTIFY. `setRunStatus` clears it outside idle and done.
- Keep session: deadline = now + idle time. At most 2; typing, reply, the agent back to work and resume reset the count. It is the workflow update `keepSession`, and its validator decides, like stop and resume.
- Ticket reply on an idle run: refused only if a person typed since the agent started waiting; attached terminals no longer count. A workflow flag is set by `personInput`, which compares the keystroke time sent with the signal against the idle start, and is cleared on entering idle. The park then closes the terminal (4410).
- Time limit, agent started: graceful `endSession`, then park: working or waiting becomes paused `time_limit`; done becomes succeeded with the session kept. Before the agent started: stays `timed_out`, files deleted.
- Reopened session: unchanged.
- Time-limit pause comment (existing `paused` comment kind, reason time limit, in the style of `commentText` in `run.activities.impl.ts`). `<limit>` is the run's own time limit, not the extended total, written as on the run page ("30 min", "24 h", "2 d 3 h").
  - Agent call: when the agent was waiting:

    ```text
    Agent Desk run #<number> is paused: the agent is waiting for an answer, and its pod was stopped at the <limit> time limit.

    To answer, comment `/reply <your answer>` on this ticket.

    Or resume it here: <link>
    ```

  - Agent call: when the agent was still working (no `/reply` hint, since only a waiting run takes a reply):

    ```text
    Agent Desk run #<number> is paused: it reached the <limit> time limit before the agent finished.

    Resume it here: <link>
    ```

- `Auto requeue`, agent working, setting on: the run keeps working and tells the gate it is over time. When the gate answers `yieldSlot`, the run parks (paused `time_limit`, no comment) and at once queues its own resume (kind `resume`, waits its turn), note kind `continue`. The phase after the session is up is running, not idle. A turn that ends while over time parks at once (waiting becomes paused, done becomes succeeded) and is not requeued.
- `autoRequeue` is read by an activity at every limit hit. Off at a later limit: park paused `time_limit`, pod freed. Turned off mid-extension, the run keeps its pod until that next limit. One activity reads the setting and patches the Job.
- A run made to yield mid-extension is requeued even if the setting was turned off since the last limit hit.
- The over-run mark and its order date from the first limit hit; extensions do not change them. Each later limit hit is also sent to the gate, at once, and only decides whether a yielded run may take that pod. A waiting run still makes it yield at once. A turn that ends inside an extension parks at once.
- A failed requeue start uses the same backoff and limit as crash auto-resume.
- Agent exit 0 parks done (session kept). Finish on idle or paused gives succeeded with a kept session (for paused: rewrite the kept session to done with the done keep time, then apply the cap). Done keep 0 keeps nothing.
- Cancel and failure before the agent starts are unchanged.

#### Resource gate

- A run sends `slotOvertime(runId, overSinceMs)` and sends it again every 5 min. This survives a gate reset, and the same `overSinceMs` keeps the order.
- For each queued run blocked on capacity (queue order), the gate takes over-run leases that share a full level (platform: any; org: same org; project: same project), newest first, until the waiter fits, and signals each `yieldSlot`. If all of them together would not make it fit, it stops none.
- Leases already asked to yield count as freed.
- A yielded run's requeue is not granted while the run it yielded for is still queued (else it takes back partial capacity), and is not counted as a waiting lender.
- Broker unavailable, pool unset and no allocation never trigger a yield.
- The state carries through `continueAsNew`.

#### Runner and Kubernetes

- The Job deadline is unchanged at pod start (limit + 120). At each limit hit with `Auto requeue` on and the agent working, the timer re-arms for one more limit and the Job's `activeDeadlineSeconds` is set to n x limit + 120 (an absolute value, so retries are idempotent). `spec.activeDeadlineSeconds` is mutable on a batch/v1 Job, and `job-spec.ts` sets it only on the Job spec, not on the pod template (Kubernetes knowledge; not tried against a cluster).
- Gateway: new `KubeGateway.setJobDeadline(jobName, seconds)`. `KubeBatchApi` adds `patchNamespacedJob` (client-node 2.0.2, merge patch via `setHeaderOptions`); 404 is ignored. The fake gateway records the call.
- Kubernetes RBAC: the app's Role in the runs namespace grants jobs `create,get,list,watch,delete`, not `patch`. `patch` must be added and rolled out before this code. No RBAC manifest lives in this repo.
- A refused patch (403) or another permanent cluster error parks the run as time limit with files kept; the run is not failed. A cluster outage longer than the 120 s margin lets Kubernetes kill the pod: the run parks as `pod_lost`, files kept, and the existing auto-resume applies.
- The broker run CA cannot be renewed in a running pod: the CA file is a `subPath` mount (`job-spec.ts`), which never receives Secret updates; `entrypoint.sh` copies it into a bundle once at start; the agent's Node process reads `NODE_EXTRA_CA_CERTS` only at process start. So it is made long-lived at creation: 30 days. Known gap: a run kept over-run past that loses broker calls until it restarts.
- The `followPodLogs` `startToCloseTimeout` is fixed when scheduled, so it becomes 30 days + 300 s for patched runs (matches the CA).
- Agent call: the continue env flag is `RUN_CONTINUE` (value `1`). `job-spec.ts` sets it on the resumed Job only for an auto requeue, never together with `RESUME_NOTE`. Each plugin's `AGENT_RESUME_CMD` adds the fixed prompt when it is set; opencode also uses `mini` then, as for a reply (its TUI does not send `--prompt` with `--continue`). The fake pod starts a turn on it.
- Agent call: the continue prompt is exactly: "Agent Desk: this run was stopped at its time limit to free a pod for another run, and a pod is free again. Resume your tasks from where you stopped. Background processes and /tmp are gone." It has no quotes, apostrophes or `$`, so it is safe inside the `commands.sh` strings. It does not go through `RESUME_NOTE`, whose frame says "never instructions", so the agent would not continue.

### Data model

Migration: `0094_idle_pod_release.sql` (schema), `0095_idle_pod_release_backfill.sql` (backfill, a per-org loop like 0048 because of FORCE RLS), `0096_idle_pod_release_checks.sql` (constraints, `NOT VALID` then `VALIDATE`).

```mermaid
erDiagram
    projects ||--o{ runs : "has (both changed)"
```

#### projects (changed; scope: org)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| `idle_end_seconds` | integer | unchanged | 300 | check 30..600 | changed (new default and range) | Backfill: 1800 to 300, above 600 to 600. |
| `kept_done_sessions_max` | integer | no | 10 | check >= 0 | added | 0 = unlimited. |
| `auto_requeue` | boolean | no | false | | added | |

RLS: unchanged.

#### runs (changed; scope: project)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| `idle_ends_at` | timestamptz | yes | none | | added | Null when not counting. |
| `idle_end_seconds` | integer | yes | none | | added | The idle time the run started with (migration 0097). Null before it starts. |
| `session_extensions_used` | integer | no | 0 | check 0..2 | added | |
| `pause_reason` | unchanged | unchanged | unchanged | `runs_pause_reason_check` | changed (check adds `time_limit`) | |

RLS: unchanged.

No column holds the extended limit. `agents.idle_end_seconds` is legacy and unused since 0047 and is left alone.

### API

| Method | Path | Who may call it | Request | Response | Contract |
| ------ | ---- | --------------- | ------- | -------- | -------- |
| POST | `/api/runs/:runId/session-extensions` | `run:update`, `any`/`own`, project level | empty | 202; 404 out of scope; 409 when not waiting or done, ending, 2 used, or the run predates the feature | `routes.runs.extendSession` (new) |
| PATCH | `/api/projects/:projectId` | `project:update`, project level | adds `idleEndSeconds` range, `keptDoneSessionsMax`, `autoRequeue` | Project DTO with the same fields | `routes.projects.update` (changed) |

Terminal WebSocket: authorization unchanged. No webhook change.

Naming: every path follows `docs/conventions/backend.md` §12.

Live updates: `idleEndsAt` and `sessionExtensionsLeft` are in status frames and in `apps/api/src/sse/status-key.ts`; a reconnect re-reads the row (ADR-0110).

### Folder structure

```text
packages/contracts/
└── src/
    ├── enums.ts                        # M  pause reason time_limit
    ├── routes.ts                       # M  runs.extendSession
    ├── routes.test.ts                  # M  new route
    ├── route-access.ts                 # M  access entry for the new route
    └── schemas/
        ├── agents.ts                   # M  idle time 30/600/300
        ├── agents.test.ts              # M  bounds
        ├── projects.ts                 # M  keptDoneSessionsMax, autoRequeue
        ├── projects.test.ts            # M  bounds and defaults
        ├── runs.ts                     # M  idleEndsAt, sessionExtensionsLeft
        ├── runs.test.ts                # M  new fields
        ├── events.ts                   # M  status event fields, auto_requeue
        ├── events.test.ts              # A  status event
        ├── session.test.ts             # M  session cases
        └── audit.ts                    # M  audit fields
```

```text
packages/db/
├── src/schema/app.ts                   # M  new columns and checks
├── migrations/
│   ├── 0094_idle_pod_release.sql       # A  schema
│   ├── 0095_idle_pod_release_backfill.sql # A  per-org backfill
│   ├── 0096_idle_pod_release_checks.sql # A  constraints
│   └── meta/                           # M  migration metadata
└── test/
    ├── applied-migrations.sha256       # M  new migrations
    └── migrate.int.test.ts             # M  backfill, checks, defaults
```

```text
packages/core/
├── src/
│   ├── config.ts                       # M  idle default 300, kept-done env removed
│   ├── temporal-names.ts               # M  signal and update names
│   └── kube/
│       ├── gateway.ts                  # M  setJobDeadline
│       ├── real-gateway.ts             # M  Job patch
│       ├── fake-gateway.ts             # M  records the deadline
│       ├── job-spec.ts                 # M  RUN_CONTINUE on an auto requeue
│       ├── resume-note.ts              # M  note kind continue
│       └── fake-pod.mjs                # M  --fake-long-turn, turn on continue flag
└── test/
    ├── config.test.ts                  # M  defaults
    ├── intake.int.test.ts              # M  ticket reply cases
    └── kube/
        ├── job-spec.test.ts            # M  new Job stays limit + 120
        ├── fake-pod.test.ts            # M  new fake behaviour
        ├── fake-gateway.test.ts        # M  deadline recorded
        └── real-gateway.test.ts        # M  patch, 404/403/409
```

```text
apps/api/
├── src/
│   ├── runs/
│   │   ├── runs.controller.ts          # M  keep-session route
│   │   └── runs.service.ts             # M  keep session, new DTO fields
│   ├── sse/
│   │   ├── sse.service.ts              # M  new status fields
│   │   ├── status-key.ts               # M  new status fields
│   │   └── status-key.test.ts          # M  key changes
│   ├── terminal/
│   │   ├── terminal.gateway.ts         # M  typing signal interval and trailing send
│   │   ├── terminal-targets.ts         # M  typing signal support
│   │   └── typing.test.ts              # M  typing filter cases
│   ├── projects/projects.service.ts    # M  new settings
│   └── audit/audit-changes.ts          # M  new audit fields
└── test/
    ├── runs.int.test.ts                # M
    ├── projects.int.test.ts            # M
    ├── terminal.int.test.ts            # M
    ├── agents.int.test.ts              # M  idle time range
    └── webhooks.int.test.ts            # M
```

```text
apps/worker/
├── src/
│   ├── workflows/
│   │   ├── run.workflow.ts             # M  idle deadline, time limit, requeue
│   │   ├── agent-phase.ts              # M  idle timer and reply rules
│   │   ├── park.ts                     # M  new parks
│   │   ├── signals.ts                  # M  new signals and update
│   │   ├── resource-gate.workflow.ts   # M  over-run and yield
│   │   └── resource-gate-algo.ts       # M  pick who yields
│   └── activities/
│       ├── run.activities.ts           # M  new activity types
│       ├── run.activities.impl.ts      # M  CA lifetime, follower timeout, deadline
│       ├── session.activity.ts         # M  per-project cap
│       └── run-status.activity.ts      # M  idle deadline, pause reason
└── test/
    ├── helpers/run-workflow-harness.ts # M  stub gate sends yieldSlot
    ├── helpers/activity-deps.ts        # M  kube stub gains setJobDeadline
    ├── session.activity.test.ts        # M  kept-done env gone from the config
    ├── agent-phase.test.ts             # M
    ├── park.test.ts                    # M
    ├── run.workflow.test.ts            # M
    ├── run.workflow.parking.test.ts    # M
    ├── run.workflow.leases.test.ts     # M
    ├── run.workflow.reopened.test.ts   # M
    ├── run.workflow.resuming.test.ts   # M  stop on a patched run
    ├── run.workflow.auto-resume.test.ts # M  lost pod on a patched run
    ├── run.workflow.ending.test.ts     # M
    ├── run.workflow.in-process.test.ts # M  coverage cases
    ├── session.activity.int.test.ts    # M
    ├── run-status.activity.int.test.ts # M
    ├── run.activities.int.test.ts      # M
    ├── fixtures/                       # A  new history files
    ├── resource-gate.workflow.test.ts  # M
    └── resource-gate.replay.test.ts    # M
```

```text
images/runner/
├── entrypoint.sh                       # M  continue flag
└── test/*entrypoint.test.ts            # M  fixed continue prompt
plugins/
├── claude-agent/runner/commands.sh     # M  continue prompt
├── claude-agent/runner/test/claude-entrypoint.test.ts # M  continue prompt
├── codex-agent/runner/commands.sh      # M  continue prompt
└── opencode-agent/runner/commands.sh   # M  continue prompt
```

```text
apps/web/
├── src/
│   ├── features/
│   │   ├── runs/
│   │   │   ├── map.ts                  # M  list notes
│   │   │   ├── detail.map.ts           # M  notices, time meter, copy
│   │   │   ├── detail.map.test.ts      # M
│   │   │   ├── map.test.ts             # M  list note copy
│   │   │   ├── detail.route.test.tsx   # M  paused copy
│   │   │   ├── phoneRun.route.test.tsx # M  inactivity close removed
│   │   │   ├── mutations.ts            # M  useExtendSession
│   │   │   ├── applyEvents.ts          # M  deadline from the event stream
│   │   │   ├── applyEvents.test.ts     # M
│   │   │   ├── useTerminal.ts          # M  inactive state removed
│   │   │   ├── useTerminal.test.tsx    # M
│   │   │   ├── unusedWatch.ts          # D
│   │   │   └── unusedWatch.test.ts     # D
│   │   ├── desk/agent.form.ts          # M  Limits fields
│   │   ├── desk/agent.form.test.ts     # M
│   │   ├── desk/agent.route.test.tsx   # M  idle field label and seconds
│   │   └── audit/changeRows.ts         # M  audit labels
│   ├── screens/
│   │   ├── RunDetail.tsx               # M  countdown slot
│   │   ├── RunTerminalArea.tsx         # M  countdown banner
│   │   ├── RunSidePanel.tsx            # M  Waiting and Time blocks
│   │   ├── DeskAgentPanels.tsx         # M  Limits panel
│   │   ├── DeskAgent.tsx               # M  promoted with the stories; no text change of its own
│   │   ├── RunTerminalArea.test.tsx    # M
│   │   ├── runDetail.test.tsx          # M
│   │   ├── desk.test.tsx               # M
│   │   ├── runs.test.tsx               # M  slot note copy
│   │   ├── Setup2.tsx                  # M  help line
│   │   ├── runDetail.stories.tsx       # M
│   │   ├── RunTerminalArea.stories.tsx # M
│   │   ├── desk.stories.tsx            # M
│   │   ├── runs.stories.tsx            # M
│   │   ├── setup.stories.tsx           # M  promoted with the stories; shows the new help line
│   │   ├── repositoryBoard.stories.tsx # M  settings fixture uses idleEndSeconds
│   │   └── storyIds.ts                 # M  new screen stories
│   ├── components/
│   │   ├── RunRow.stories.tsx          # M  copy
│   │   ├── NeedsYouBanner.stories.tsx  # M  copy
│   │   └── RunFacts.stories.tsx        # M  copy
│   ├── app/routes/o.$org.p.$project.runs.$run.tsx # M  keep-session wiring
│   └── mocks/                          # M  DTOs, run detail, msw handlers
│       └── msw/contract.test.ts        # M  contract cases
└── e2e/
    ├── local/idle-pod-release.spec.ts  # A
    ├── local/stop-session.spec.ts      # M  TC-24.1/24.2
    ├── local/run.spec.ts               # M  paused copy and idle timer notes
    ├── local/agents-runs.spec.ts       # M  idle field label
    ├── mock/run.spec.ts                # M  idle and paused copy
    ├── mock/agent-limits.spec.ts       # M  idle field label, range and copy
    ├── mock/agent-layout.spec.ts       # M  idle field label
    ├── mock/agent-tabs.spec.ts         # M  idle field label
    ├── mock/phone-pages.spec.ts        # M  idle field label
    └── mock/idle-countdown.spec.ts     # A
```

```text
docs/
├── adr/0107-*.md                       # M
├── adr/0108-*.md                       # M
├── adr/0109-*.md                       # M
├── adr/0110-*.md                       # M
└── runbooks/
    ├── tests-and-e2e.md                # M  default 1800 to 300
    └── local-dev.md                    # M
.env.example                            # M  env changes
```

### Third-party libraries

| Library | New or existing | Used for | Approval |
| ------- | --------------- | -------- | -------- |
| `@kubernetes/client-node` 2.0.2 | existing | Patching the Job deadline | existing |

No new library.

### Services and integrations

| Service | New or existing | How it is used |
| ------- | --------------- | -------------- |
| Postgres | existing | New columns. |
| Temporal | existing | New signals, update and patch. |
| Kubernetes | existing | Now also patches Jobs (needs the `patch` permission). |

### Configuration

| Name | Kind | Added or changed | Where it is set | Default | Used by | Purpose |
| ---- | ---- | ---------------- | --------------- | ------- | ------- | ------- |
| Idle time (`idleEndSeconds`) | setting | changed | Project Limits tab | 300 (30..600) | api, worker | Idle time before release. |
| Finished runs to keep (`keptDoneSessionsMax`) | setting | added | Project Limits tab | 10 | worker | Cap on kept done runs. |
| `Auto requeue` (`autoRequeue`) | setting | added | Project Limits tab | off | worker | Extend or requeue at the time limit. |
| `RUN_IDLE_END_SECONDS` | env var | changed default | `packages/core` config, `.env.example` | 300 (was 1800) | worker | Existing test seam for the idle time. |
| `RUN_KEPT_DONE_SESSIONS_PER_PROJECT` | env var | removed | `packages/core` config, `.env.example` | n/a | n/a | Replaced by the project setting. |
| `RUN_CONTINUE` | env var | added | `packages/core/src/kube/job-spec.ts`, on the resumed Job | unset; `1` for an auto requeue | agent plugins' `commands.sh`, fake pod | Adds the fixed continue prompt. |
| Typing signal interval (`personInputIntervalMs`) | setting | changed | `apps/api/src/terminal/terminal.gateway.ts` | 10 s with a trailing send (was 60 s) | api | Accurate idle deadline. |

### Other decisions

- Typing signal: 60 s becomes 10 s with a trailing send carrying the last keystroke time (history cost about 4k events per hour of non-stop typing; the guard is 45k). The typing filter stays server-side (`apps/api/src/terminal/typing.ts` `isPersonTyping` already drops terminal replies, focus and mouse reports); the web marks nothing.
- New lifecycle event `auto_requeue`.
- Secrets: no new secret. Kept disks hold what they hold today (ADR-0107).
- Failure: if writing the idle deadline fails, the activity retries; the server timer is the authority and the UI only lacks the countdown. If the gate is unreachable, an over-time run keeps working.
- Scale: each extension adds about 10 history events; at the 60 s minimum run limit the 45,000 guard is reached after about 3 days of extending.
- Gate runs from before the patch never yield.
- Logs carry ids only.
- Sensitive paths: run Job/runner, terminal, migrations, authz (new route). The change gets `review:sensitive` and a high-effort security review.
- ADR: rewrite ADR-0107, 0108, 0109 and 0110 in place; no new ADR.

## UI and Storybook

Screens and components this changes (no new screen or route, and no new shared component; paths relative to `apps/web/src`):

- Run detail `/o/$org/p/$project/runs/$run` (`screens/RunDetail.tsx`, `RunTerminalArea.tsx`, `RunSidePanel.tsx`):
  - Countdown inside the existing idle, done and reopened live banner. It is not a popover or dialog, so it does not cover the terminal, take focus or resize the pane. It reuses `ds` `Banner` (tone `warn`) and `Button`.
  - Countdown states: hidden (more than 60 s left: the normal banner shows), counting, Keep pending (button disabled, `aria-busy`), Keep used up (button disabled with the visible hint), no permission (countdown, no "Keep session" button and no hint), reconnecting (keeps the last deadline, existing `ConnectionIndicator`, no terminal overlay), 0:00.
  - Countdown banner content: warning icon; title with the time; the agent's note, if any; on a waiting run (not reopened), the existing reply-on-ticket line; the body text; the used-up hint. Its actions are "Keep session" (clock icon) and, after it, "Finish run" on a waiting or done run for a viewer who may finish it. A reopened session has no "Finish run" there.
  - The countdown ticks every 1 s locally (`app/useNow` ticks every 30 s). The build derives it from `idleEndsAt` and restarts it whenever that timestamp changes. `idleEndsAt` null (not waiting, or a run older than the change): no countdown and no "Pauses at".
  - On the phone "Details" view, the same countdown shows in the page notices slot, since the banner is hidden there. That copy has "Keep session" only: no "Finish run", agent note or reply-on-ticket line.
  - Side panel: in the Waiting block, "Idle since {time}" keeps its place, "Pauses at {time}" shows on the right only when a deadline is counting, then the pause note and the existing slot note. In the Time section, when a running run's elapsed time is past its limit, the right label reads "over the {limit} limit" instead of "limit {limit}", with the meter full in the late tone. `{limit}` is the run's one-limit value, never the extended total. It is computed in `features/runs/detail.map.ts` from elapsed time and `timeoutSeconds`; there is no list badge.
  - Paused gains the time-limit reason. Succeeded is also kept after Finish from paused, the time limit and agent exit; "Finished. The session was deleted..." shows only when no session is kept. The `timed_out` banner stays for old runs and for runs that hit the limit before the agent started.
  - The unused-terminal overlay is removed: `unusedWatch.ts`, the `inactive` terminal state, "Closed for inactivity", `INACTIVE_BODY`, the inactive story and its tests.
  - Run detail loading, error and 404 states are unchanged.
- Limits tab `/o/$org/p/$project/desk/agent?tab=limits` (`screens/DeskAgentPanels.tsx` `LimitsPanel`, `features/desk/agent.form.ts`), section "Run lifecycle". Grid order: "Run time limit", "Keep a paused run for", "Keep a finished run's session for", "Finished runs to keep" (new), "Pause idle runs after" (in seconds), "Runs per ticket", "Automatic resumes after a crash". The `Auto requeue` checkbox sits under the grid. States: saving, field errors, save failure, read-only (the fieldset also disables the checkbox). Loading and empty are unchanged.
- Runs list `/o/$org/p/$project/runs`: row note and needs-you slot note (`features/runs/map.ts` `statusNote`, `idleSlotNote`). Loading, empty and error are unchanged.
- Setup step 2 help line (`screens/Setup2.tsx`) and audit field labels (`features/audit/changeRows.ts`).

Data: the server is the authority. `RunDto` carries `idleEndsAt` and `sessionExtensionsLeft`, live-updated through the run event stream (`features/runs/applyEvents.ts`); `ProjectDto` carries `autoRequeue` and `keptDoneSessionsMax`. The new mutation `useExtendSession` has no optimistic update, invalidates the run detail and toasts on error. The web derives the countdown from `idleEndsAt` and restarts it whenever that timestamp changes. The web does nothing for typing detection. `PauseReason` gains a value that `statusNote`, `pauseReasonText` and `sessionOf` must handle exhaustively.

Forms: the `UpdateProjectRequest` Zod bounds (idle 30..600, `autoRequeue` boolean, kept count int >= 0). `LimitField` `idleEndMinutes` becomes `idleEndSeconds`; error pointers map to fields; only changed fields are sent; values are kept on failure. An empty kept count means 0, unlimited (as "Runs per ticket" does).

Roles: "Keep session" shows only with `run:update` on the run (`own`/`any`, as Finish). Settings are read-only without `project:update`. Hiding is not authorization (ADR-0104).

Accessibility: the digits are in `role="timer"` (not live); one screen-reader-only `role="status"` announcement when the warning appears, "This run pauses in less than a minute." (waiting) or "This session closes in less than a minute." (done or reopened); the used-up hint describes the disabled button; the banner is not live while counting; no focus move; the button is a real button; the hint is visible text, not only a title; the checkbox is labelled with its description; nothing is shown by colour alone.

Layout and tokens: design tokens only, no new token. The banner sits in the pane notice; top bar and footer stay fixed and the body scrolls. On phone, actions wrap as in existing banners. The Limits grid is already one column on phone.

User flows:

- Warning: open a waiting, done or reopened run; in the last 60 s (the whole period if the idle time is under 60 s) the live banner shows the countdown and "Keep session"; press it; the server moves the deadline; the banner returns to normal.
- Activity: typing (this or another person), a ticket reply or the agent working moves the deadline, and the countdown goes away.
- Keep used twice: the countdown stays, the button is disabled with a hint; typing resets it.
- Keep refused (409 pausing or limit, 403): error toast, and the detail is refetched.
- Countdown reaches 0: shows 0:00 until `sessionEndingAt` arrives, then the existing "Session ending...", then the Paused notice (idle) or Succeeded with Reopen (done). The terminal socket closes 4410.
- Time limit: the paused notice says time limit, with Resume and Finish. Done: Succeeded with Reopen.
- Auto requeue: the run goes queued ("Resuming the run" placeholder and the existing wait note), then live with the resumed banner. With no waiter it keeps running and the Time meter sits at 100% late.
- A `/reply` delivered while a terminal is open: the terminal shows the existing "Session ending..." and resume states.
- Finish on waiting or paused: Succeeded with Reopen; with done keep 0, the existing "session was deleted" line.
- Settings: an admin edits seconds, checkbox and kept count, saves limits, and sees the toast "Limits saved". Field errors keep the entered values.

Copy (these lines replace ones this change makes false):

- Durations in words ("30 s", "5 min", "1 min 30 s"); countdown as "m:ss".
- Idle (waiting) countdown title: "This run pauses in 0:42". Body: "Files are kept and the run can be resumed. Type in the terminal or press Keep session to keep it going."
- Done or reopened title: "This session closes in 0:42". Body: "Files are kept and the run can be reopened. Type in the terminal or press Keep session to keep it going." With done keep time 0: "The run ends as succeeded and nothing is kept. Type in the terminal or press Keep session to keep it going."
- Button: "Keep session". Exhausted hint: "Kept twice in a row. Type in the terminal to keep the session."
- Idle banner, replacing "The idle timer is paused while this page is attached. Pauses after 30 min with nobody attached.": "Type your answer in the terminal below, or Finish to end the run as succeeded. Pauses after {d} without activity."
- Side panel right side: "Pauses at HH:mm:ss" (replaces "Timer paused"). Note: "With no typing or reply it pauses after {d} and can be resumed."
- List: "Waiting 3m. Pauses after {d} without activity"; done: "Done 2m ago. Ends after {d} without activity"; the slot note ends "It pauses after {d} without activity." (for example "It holds one of your 2 slots, so Run 63 is waiting. It pauses after 5 min without activity.").
- Run history entry for an idle pause: "Stopped after {d} without activity; session saved".
- Time-limit paused headline: "Paused: reached the {limit} time limit. Can be resumed for {left}." Detail: "Paused {ago}, at the run time limit". `{limit}` is the original limit. The "Change time limit" action stays when `links.agent` exists.
- `idle_timeout` reason: "after {d} without activity", from `run.idleEndSeconds`, not a fixed 30 min.
- Limits: label "Pause idle runs after", suffix "seconds", help "From 30 to 600 seconds without typing, a reply or agent work. An open terminal does not count."
- Idle-time field error (below 30, above 600 or not a whole number; set on the min, max and int checks, replacing "between 5 minutes and 7 days"): "Idle runs must pause after 30 to 600 whole seconds".
- Checkbox "Auto requeue", description: "When an unfinished run reaches its time limit and no run is waiting for a pod, it gets the same time again. When a run is waiting, it gives up its pod, joins the queue and continues by itself."
- "Finished runs to keep", help: "The oldest are dropped first. Paused runs do not count. 0 or empty means unlimited."
- Setup step 2: "Idle runs hold a slot until they pause or you finish them."
- Audit labels: "Auto requeue", "Finished runs kept".

Next stories: `apps/web/design/next-stories/idle-pod-release/`, approved by the human:

- `Next/idle-pod-release/Screens/Run detail`: changed `#RunIdle`, `#RunIdleReadOnly`, `#RunIdlePhone`, `#RunIdlePhoneDetails`, `#RunPaused`; new `#RunIdleCountdown`, `#RunIdleCountdownKeeping`, `#RunIdleCountdownKeepUsedUp`, `#RunIdleCountdownZero`, `#RunIdleCountdownReadOnly`, `#RunIdleCountdownReconnecting`, `#RunDoneCountdown`, `#RunDoneCountdownNothingKept`, `#RunReopenedCountdown`, `#RunIdleCountdownPhone`, `#RunIdleCountdownPhoneDetails`, `#RunPausedTimeLimit`, `#RunRunningOverTimeLimit`, `#RunSucceededKeptAfterFinish`.
- `Next/idle-pod-release/Screens/RunTerminalArea`: new `#Countdown`; `#InactiveClosed` removed.
- `Next/idle-pod-release/Screens/Desk`: `#DeskAgentLimits*` changed; new `#DeskAgentLimitsAutoRequeue` (checkbox on, kept count 0).
- `Next/idle-pod-release/Screens/Runs`, `Components/RunRow`, `Components/NeedsYouBanner`, `Components/Run facts` and `Screens/Setup` stories: copy.

**Blocker: stories first.** The plan's first task promotes the next stories into `apps/web/src`; before it is done, no task that implements this UI in `apps/web/src/{app,features}` or wires it to data starts. No UI implementation work begins until that is done.

## Testing

Confirmed by the human at planning time.

Each behaviour is tested at the lowest layer that proves it (testing.md §1). `local` e2e is `apps/web/e2e/local/idle-pod-release.spec.ts`; `mock` e2e is `apps/web/e2e/mock/idle-countdown.spec.ts`. "Worker" means time-skipping tests in `apps/worker/test`.

| Rule | Behaviour | Layer | Where the test lives | E2E env |
| ---- | --------- | ----- | -------------------- | ------- |
| BR-1 | Save a valid idle time | contract, component, e2e | `schemas/projects.test.ts`, desk tests and stories, local spec | local |
| BR-2 | Invalid idle time refused | contract, integration, component, e2e | `schemas/projects.test.ts`, `projects.int.test.ts`, desk tests, local spec | local |
| BR-3 | Old values migrated, default 300 | integration, component, e2e | `migrate.int.test.ts`, desk tests, local spec (default 300 only) | local |
| BR-4 | Idle pause, terminal closed | unit, e2e | worker `run.workflow.parking.test.ts`, local spec | local |
| BR-5 | Idle pause, terminal open | unit, e2e | worker, local spec | local |
| BR-6 | Done run ends after idle | unit, e2e | worker, local spec | local |
| BR-7 | Reopened session ends succeeded | unit, e2e | worker `run.workflow.reopened.test.ts`, local spec | local |
| BR-8 | Typing restarts the countdown | unit, integration, e2e | worker, `terminal.int.test.ts`, local spec | local |
| BR-9 | Attach, visibility, output do nothing | unit, integration, e2e | worker, `terminal.int.test.ts`, local spec | local |
| BR-10 | Working agent not paused | unit, e2e | worker, local spec | local |
| BR-11 | Reply or work cancels the pause | unit, e2e | worker `agent-phase.test.ts`, local spec | local |
| BR-12 | Countdown in the last minute | component, e2e | `RunTerminalArea` and `runDetail` tests and stories, mock and local specs | mock, local |
| BR-13 | Keep session moves the pause | unit, e2e | worker, local spec | local |
| BR-14 | No third Keep | unit, component, e2e | worker, web tests, mock and local specs | mock, local |
| BR-15 | Keep available after activity | unit, e2e | worker, local spec | local |
| BR-16 | Member own run, admin any | integration, e2e | `runs.int.test.ts`, local spec | local |
| BR-17 | No permission: no button, refused | integration, component, e2e | `runs.int.test.ts`, web tests, mock and local specs | mock, local |
| BR-18 | No `project:update`: cannot change | integration, component, e2e | `projects.int.test.ts`, desk tests, local spec | local |
| BR-19 | Other org or project: not found | integration, e2e | `runs.int.test.ts`, `projects.int.test.ts`, local spec | local |
| BR-20 | `/reply` delivered with a terminal open | integration, unit, e2e | `intake.int.test.ts`, worker, local spec | local |
| BR-21 | `/reply` refused after typing | integration, unit, e2e | `intake.int.test.ts`, worker, local spec | local |
| BR-22 | Time limit pauses | unit, integration, component, e2e | worker, `run-status.activity.int.test.ts`, web notice, local spec | local |
| BR-23 | Time limit, done: succeeded | unit, e2e | worker `run.workflow.ending.test.ts`, local spec | local |
| BR-24 | Time limit, reopened: succeeded | unit, e2e | worker, local spec | local |
| BR-25 | Agent exit: succeeded and kept | unit, e2e | worker, local spec | local |
| BR-26 | Finish waiting or paused: kept | unit, e2e | worker, local spec | local |
| BR-27 | Finish done: unchanged | unit, e2e | worker, local spec | local |
| BR-28 | Cancel and pre-agent failure delete | unit, e2e | worker, local spec (cancel and `--fake-setup-fail`) | local |
| BR-29 | Resume finds the same files | unit, e2e | worker, local spec | local |
| BR-30 | Keep time over | unit, e2e | worker, local spec | local |
| BR-31 | Done keep 0: no Reopen | unit, e2e | worker, local spec | local |
| BR-32 | Kept count persists per project | contract, integration, component, e2e | `schemas/projects.test.ts`, `projects.int.test.ts`, desk tests, local spec | local |
| BR-33 | Oldest done runs dropped | integration, e2e | `session.activity.int.test.ts`, local spec | local |
| BR-34 | Count 0 drops nothing | integration, e2e | `session.activity.int.test.ts`, local spec | local |
| BR-35 | Paused runs not counted | integration, e2e | `session.activity.int.test.ts`, local spec | local |
| BR-36 | `Auto requeue` off by default, persists | contract, integration, e2e | `schemas/projects.test.ts`, `projects.int.test.ts`, local spec | local |
| BR-37 | Over-run keeps working; original limit shown | unit, integration, component/story, e2e | worker, `runs.int.test.ts` (`timeoutSeconds` unchanged, also after two extensions), `detail.map.test.ts`, story "running, over time limit", local spec | local |
| BR-38 | Over-run run yields to a waiter | unit, e2e | worker, resource gate tests, local spec | local |
| BR-39 | Only as many as needed, newest first | unit, e2e | `resource-gate.workflow.test.ts`, `resource-gate.replay.test.ts`, local spec | local |
| BR-40 | Over-run run stops at once | unit, e2e | worker, local spec | local |
| BR-41 | Requeued run continues | unit, e2e | worker, runner tests in `images/runner/test` and `claude-entrypoint.test.ts`, local spec | local |
| BR-42 | No requeue for other states | unit, e2e | worker, local spec | local |
| BR-43 | Change applies at the next limit hit | unit, e2e | worker, local spec | local |
| BR-44 | Requeued pod cannot start | unit, e2e | worker, local spec | local |
| BR-45 | Time-limit paused comment | e2e | local spec | local |
| BR-46 | No pause comment on requeue; history | integration, e2e | `run-status.activity.int.test.ts` (requeue writes), local spec | local |
| BR-47 | Extended run, setting off: paused | unit, e2e | worker, local spec | local |
| BR-48 | Extended run, setting on: extends again | unit, e2e | worker, local spec | local |
| BR-49 | Stop session pauses, files kept (unchanged) | unit, e2e | worker `run.workflow.parking.test.ts`, `run.workflow.resuming.test.ts` and an in-process case; local spec (TC-49.x) | local |
| BR-50 | Lost pod pauses and restarts (unchanged) | unit, e2e | worker `park.test.ts`, `run.workflow.auto-resume.test.ts`; local spec (TC-50.x) | local |
| — | Contract shape: route, `routeAccess`, `time_limit`, new fields | contract | `packages/contracts` tests, `apps/web/src/mocks/msw/contract.test.ts` | — |
| — | Status key changes with `idleEndsAt` and extensions; web applies the events | unit | `status-key.test.ts`, `applyEvents.test.ts` | — |
| — | Typing signal every 10 s plus trailing send; attach does not signal | integration | `terminal.int.test.ts` | — |
| — | Job deadline set to n x limit + 120; transient failure retries; 403 or permanent error parks `time_limit`; a pod killed by `DeadlineExceeded` parks `pod_lost` | unit | worker, `real-gateway.test.ts`, `fake-gateway.test.ts` | — |
| — | Broker CA 30 days; follower timeout 30 days + 300; new Job deadline unchanged | unit | `run.activities` tests, `job-spec.test.ts` | — |
| — | Removed env and new `RUN_IDLE_END_SECONDS` default | unit | `config.test.ts`, `fake-pod.test.ts` | — |
| — | Gate re-signal after a reset; no yield for `broker_unavailable` or `pool_unset` | unit | resource gate tests | — |
| — | Over-run order not reset by extensions; log follower survives two limits; a resumed pod starts with the plain limit | unit | worker | — |
| — | Runs from before the patch keep old behaviour | unit | worker replay with fixtures and new history | — |

Further cases and method:

- Races in worker tests: cancel vs requeue, stop while over-run, Keep vs expiry, double Keep, a turn ending as the yield arrives, the setting toggled just before the limit.
- A failing test first for the latent defect: in `terminal.int.test.ts`, typing after the throttle window signals again (today 60 s is more than the 30 s minimum idle time).
- Local specs set the real 30 s idle time and 60 s time limit through the project API, so they run on a normal stack.
- Capacity cases set resource limits as `e2e/local/resources-*.spec.ts` do. BR-39 uses capacity 2, two over-run runs started one after the other (the second after the first is running), then a third.
- The local BR-37 case runs past two 60 s limits (about 130 s) and reads "over the 1 min limit". The local BR-43 case turns `Auto requeue` on mid-run, passes limit 1, turns it off, sees the run still running, then Paused at limit 2.
- The mock spec covers the countdown states, including the BR-14 and BR-17 button states.
- BR-49 and BR-50 are unchanged behaviour, proved as regressions on a patched run. BR-49: stop on a running, waiting or done run (also over-run or extended) gives paused `stopped`, deletes no volume, is not requeued, and a person resumes. BR-50: a lost or crashed pod after the agent started gives paused with the volume kept and auto-resume up to the project's count; a done run gives succeeded and kept; the same holds for an over-run or extended run, whose resumed pod starts at the plain limit.
- BR-49 and BR-50 are covered end to end by new cases in the local spec (TC-49.x, TC-50.x). The existing `stop-session.spec.ts` TC-6.1, TC-6.2, TC-7.1, TC-21.1 and the `auto-resume.spec.ts` cases "a killed run comes back to Needs you by itself..." and "with the limit at 1, a second kill leaves the run paused..." also run as affected cases.
- At least one role-based e2e case: BR-17 to BR-19 in the local spec.
- Existing e2e rewritten because behaviour changes: `stop-session.spec.ts` TC-24.1 and TC-24.2 (Finish on a stopped run is now kept). `docs/runbooks/tests-and-e2e.md` §4 changes the default 1800 to 300.
- Determinism: test-environment time and `waitPhase`; injected `personInputIntervalMs`; `page.clock` and fake timers with a server deadline; `expect.poll` with generous timeouts in local e2e, asserting "not paused" at 1.5 times the period; each spec has its own org. Newest-first is asserted on the gate with distinct over-run times.
- Migrations: the existing-data pattern in `migrate.int.test.ts` (apply to the previous version, insert, apply), seeded with two orgs because the backfill runs per org under FORCE RLS. No new table and no RLS policy change.

### Not provable by e2e

- BR-30, the paused keep time: its minimum is 1 h. Worker time-skipping proves it (the done keep time is TC-30.1).
- BR-44, the retry of a pod that cannot start cannot be staged with prompt flags. A worker test proves it (a pod with no saved session is TC-44.1).
- BR-3 for migrated old values. The db integration test proves it.
- The Kubernetes deadline extension: the fake cluster does not enforce the Job deadline, so local e2e proves the app clock only. Gateway unit and activity tests prove the call. No test can prove the `patch` permission.

### Fakes and fixtures

- Existing: `FakeKubeGateway`, `fake-pod.mjs`, `FakeTemporalClient`, the time-skipping environment, fake-board, MSW, `FakeWebSocket`, `FakeEventSource`. No network and no new dependency.
- New: the fake gateway's deadline method that records calls; `fake-pod` `--fake-long-turn` (turn open until release-turn); `fake-pod` starts a turn when resumed with `RUN_CONTINUE`; the `run-workflow-harness` stub gate sends `yieldSlot`.
- Mocks: `dto/projects.ts` with idle 300, `autoRequeue`, `keptDoneSessionsMax`; a `runs.extendSession` msw handler; a run deadline; countdown, exhausted, viewer, time-limit and kept-after-finish stories. Local e2e data is built through the API (`helpers.ts`, `rbac-cast.ts`).

### Security tests

- `runs.extendSession`: `own`, `any`, 401, viewer 403, another's run with `own` only 403, other project 404, other org 404, a P1 admin gets nothing in P2; 409 when not waiting or done, ending, 2 used, or a run from before the patch.
- Settings: 403 without `project:update`, 404 cross-org.
- Requeue, setting read and eviction stay inside the run's org and project (two orgs, two projects).
- The yield signal and history leak no other tenant's run id.
- Only real typing extends the deadline or blocks `/reply`; terminal auto-replies, mouse, focus and read-only input do not.
- The continue prompt is fixed text with no ticket text or secret.
- All of these go through the real guard and `withOrg`/RLS.

### Coverage risks

- The terminal floor (90/77) and the run-sandbox floor (`gateway.ts`, `real-gateway.ts` change) apply.
- Workflow code is invisible to v8 under time-skipping: add in-process cases in `run.workflow.in-process.test.ts`.
- No threshold change.

## Agent calls

- Agent call: a time limit hit before the agent has started keeps today's behaviour (`timed_out`, files deleted) (business, architecture: there is no agent work to keep; it matches "failure before the agent starts").
- Agent call: "another run is waiting" means a run queued for capacity that freeing this pod would help (business: releasing otherwise only restarts the same run).
- Agent call: the `Auto requeue` value in force when the limit is hit applies, so turning it off takes effect at the next limit hit; until then a run made to yield mid-extension is still requeued (business: the setting is read only at limit hits).
- Agent call: a requeued run gets a fixed message telling the agent to resume its task (business: the requirement suggests it; architecture sets the mechanism as a fixed prompt in each plugin's resume command).
- Agent call: no upper maximum for the kept-done count (business: the requirement states none).
- Agent call: the platform env `RUN_KEPT_DONE_SESSIONS_PER_PROJECT` stops applying and every project starts at 10 (business: the requirement says "default 10" and "not for the whole platform").
- Agent call: "in a row" is reset by any other activity, not only typing (business, architecture).
- Agent call: "one more idle period" counts a full idle time from the press (business, architecture: that is what "one more idle period" means from the press).
- Agent call: the countdown starts when the run becomes waiting or done, including after resume or reopen (business).
- Agent call: lowering the kept count applies the next time a done run is kept (business: like today's cap in `session.activity.ts` `parkRun`).
- Agent call: keep time starts when the run ends, also for Finish on a paused run (business).
- Agent call: release by time limit and requeue are recorded in the run's history (business: like other lifecycle events).
- Agent call: a time-limit pause posts one paused comment with time-limit wording (business: today's finish comment or "waiting for an answer" text would be wrong).
- Agent call: only as many over-run runs stop as the waiting run needs, newest first; decided by the human in round 2 (business: stopping more only restarts them).
- Agent call: an over-run run that stops working is paused or succeeded at once, also inside an extension (business, architecture: the limit has passed and only working earned the extension).
- Agent call: turning `Auto requeue` off after a run is already over its limit does not stop that run (business: the value was applied when the limit was hit).
- Agent call: a run released for a waiting run mid-extension is requeued even if the setting was just turned off (business, architecture, testing: the setting is applied only at limit hits).
- Agent call: a resume or requeue starts again with one plain run limit (business).
- Agent call: "unchanged" keeps today's limits for BR-50: a run already done when its pod is lost shows Succeeded with Reopen, and after the automatic resume count the run stays Paused (business: ADR-0108, Unexpected ends).
- Agent call: a failed requeue start uses the same backoff and limit as crash auto-resume (architecture: same failure, same handling).
- Agent call: the workflow saves an explicit idle deadline instead of restarting a timer on every terminal attach or detach (architecture: only activity may move the countdown, and the UI shows it).
- Agent call: "most recently over-run" counts from the first limit hit; extensions do not change the order (architecture: an extension is not a new over-run).
- Agent call: if stopping every eligible over-run pod would still not let the waiter start, none stops (architecture: stopping them would not help the waiter).
- Agent call: pods already asked to yield count as freed (architecture: so more runs are not stopped for the same waiter).
- Agent call: a yielded run cannot take capacity back while the run it yielded for is still queued, and is not counted as a waiting lender (architecture: else it takes back partial capacity).
- Agent call: an over-run run sends its over-time mark to the gate again every 5 min with the same time (architecture: it survives a gate reset and keeps the order).
- Agent call: the log follower's timeout is 30 days + 300 s for patched runs (architecture: it is fixed when scheduled and must match the CA).
- Agent call: a refused or permanently failing Job patch parks the run as time limit with files kept (architecture: the run must not be failed or lose work).
- Agent call: the broker run CA lasts 30 days (architecture: it cannot be renewed in a running pod).
- Agent call: the typing signal interval is 10 s with a trailing send of the last keystroke time (architecture: accurate at a 30 s idle time).
- Agent call: the continue env flag is `RUN_CONTINUE` (value `1`), set only on an auto-requeue Job, never with `RESUME_NOTE`; opencode also uses `mini` then (architecture: the resume command needs a fixed switch, and opencode's TUI does not send `--prompt` with `--continue`).
- Agent call: the continue prompt is the exact text under "Runner and Kubernetes" (architecture: fixed text that is safe inside the `commands.sh` strings).
- Agent call: the time-limit pause comment has the two texts under "Worker", one for a waiting and one for a working agent (business: only a waiting run takes a `/reply`).
- Agent call: `<limit>` in that comment is the run's own time limit, written as on the run page (business: never the extended total).
- Agent call: test files named by the testing area are added to the folder structure (architecture: they are part of the change).
- Agent call: no new screen or route (ui-ux: every change sits on an existing one).
- Agent call: the countdown is merged into the existing live banner (ui-ux: it does not cover the terminal, take focus or resize the pane).
- Agent call: the used-up "Keep session" button stays, disabled, with a visible hint (ui-ux: the person sees why and that typing resets it).
- Agent call: the over-limit mark is in the run side panel only, with no list badge (ui-ux: no new field is needed).
- Agent call: a 1 s tick local to the countdown (ui-ux: `app/useNow` ticks every 30 s).
- Agent call: on the phone "Details" view the countdown shows in the page notices slot (ui-ux: the banner is hidden there).
- Agent call: the copy listed under "UI and Storybook" (ui-ux: existing style; the old lines become false with this change).
- Agent call: the false "nobody attached" and "idle timer is paused while attached" lines change in this PR, although frontend.md §8 forbids copy rewrites in a code PR (ui-ux: they become false with this change).
- Agent call: the `Auto requeue` checkbox description is the one under "UI and Storybook" (ui-ux: it states both outcomes, with and without a waiting run).
- Agent call: the done or reopened countdown body, with and without a kept session, is the text under "UI and Storybook" (ui-ux: with done keep time 0 nothing is kept, and typing or Keep session still works).
- Agent call: the idle-time field error is "Idle runs must pause after 30 to 600 whole seconds" (ui-ux: the old "between 5 minutes and 7 days" becomes false).
- Agent call: the paused headline shows the original limit (ui-ux: consistent with the Time section).
- Agent call: an empty kept count means 0, unlimited (ui-ux: same as "Runs per ticket").
- Agent call: the countdown accessibility set-up: `role="timer"`, one `role="status"` announcement, no focus move (ui-ux: announces the warning without reading every second).
- Agent call: local e2e specs set the real 30 s idle time and 60 s time limit through the project API (testing: they run on a normal stack; today's pause cases are skipped without `E2E_IDLE_END_SECONDS`).
- Agent call: local capacity cases set resource limits as `e2e/local/resources-*.spec.ts` do, and BR-39 uses capacity 2 with two over-run runs and then a third (testing: it stages newest-first on a normal stack).
- Agent call: newest-first is asserted on the gate with distinct over-run times (testing: deterministic ordering).
- Agent call: new fake behaviours (gateway deadline record, `fake-pod` long turn and continue, stub gate `yieldSlot`) instead of a new dependency (testing: the existing fakes can do the job).
- Agent call: the typing throttle gets a failing test first (testing: it is a latent defect, 60 s is longer than the 30 s minimum idle time).

## Open questions

- Operator, before this code is deployed: add the `patch` verb on jobs to the app's Role in the runs namespace and roll it out. The manifest is outside this repo.

## E2E requirements

These rules are requirements. Each is what a user can see at the UI (run page, run list, project Limits tab); the feature is done when every case below passes as an e2e spec. Derived from this spec's business rules and ADR-0104, ADR-0106, ADR-0108, ADR-0110, not from the code.

### Rules

Surface: UI (run page, run list, project Limits tab), the outermost surface the change reaches.

| Id | Category | Rule | Source |
| --- | --- | --- | --- |
| BR-1 | validation | When an admin saves the idle time as a whole number from 30 to 600 seconds, the Limits tab shows it after a reload. | spec §Business rules |
| BR-2 | validation | When the idle time entered is below 30, above 600 or not whole, the admin sees a field error and nothing is saved. | spec §Business rules |
| BR-3 | conditional-display | When a project never set the idle time, or was on 30 min, the Limits tab shows 300 seconds; one above 600 shows 600. | spec §Business rules |
| BR-4 | state-transition | When a waiting run has no activity for the idle time, terminal closed, a person sees it Paused, resumable. | spec §Business rules |
| BR-5 | state-transition | When a waiting run has an open terminal and nobody types for the idle time, the person sees it Paused, resumable. | spec §Business rules |
| BR-6 | state-transition | When a done run has no activity for the idle time, terminal open or closed, the person sees it Succeeded with Reopen. | spec §Business rules |
| BR-7 | state-transition | When a reopened session has no activity for the idle time, the person sees it Succeeded with Reopen, never Paused. | spec §Business rules |
| BR-8 | state-transition | When a person types in the terminal of a waiting or done run, the countdown restarts. | spec §Business rules |
| BR-9 | state-transition | When a terminal is opened or closed, a tab stays visible or output arrives, the countdown does not change. | spec §Business rules |
| BR-10 | state-transition | When the agent is working longer than the idle time, the run stays running. | spec §Business rules |
| BR-11 | state-transition | When an accepted ticket reply arrives or the agent goes back to work, the pending pause is cancelled. | spec §Business rules |
| BR-12 | conditional-display | When the last minute starts (the whole period if the idle time is under 60 s), a person with the run open sees a countdown. | spec §Business rules |
| BR-13 | state-transition | When a person presses "Keep session", the pause moves one full idle time from the press. | spec §Business rules |
| BR-14 | limit | When "Keep session" was used 2 times in a row, the person cannot use it a third time. | spec §Business rules |
| BR-15 | state-transition | When there is other activity after that (typing, reply, agent working), "Keep session" is available again. | spec §Business rules |
| BR-16 | permission | When a member opens the countdown of their own run they can Keep session; an admin or owner can on any run in scope. | spec §Business rules |
| BR-17 | permission | When the person lacks `run:update` on the run (viewer, or member on another's run), they see the countdown without the button and a request is refused. | spec §Business rules |
| BR-18 | permission | When a person without `project:update` opens Limits, they cannot change the idle time, `Auto requeue` or kept count. | spec §Business rules |
| BR-19 | permission | When a person of another org or project addresses the run or the settings, they get "not found" and nothing changes. | spec §Business rules |
| BR-20 | state-transition | When the agent has stopped working and nobody typed since it started waiting, a ticket `/reply` is delivered even with a terminal open. | spec §Business rules |
| BR-21 | state-transition | When someone has typed since the agent started waiting and the pod is still up, a ticket `/reply` is not delivered (refused as today). | spec §Business rules |
| BR-22 | state-transition | When the time limit is reached with the agent working (`Auto requeue` off) or waiting, the run shows Paused because of the time limit, resumable by a person. | spec §Business rules |
| BR-23 | state-transition | When the time limit is reached with the agent done, the run shows Succeeded with Reopen. | spec §Business rules |
| BR-24 | state-transition | When the time limit is reached in a reopened session, the run shows Succeeded with Reopen. | spec §Business rules |
| BR-25 | state-transition | When the agent program exits normally by itself, the run shows Succeeded with Reopen. | spec §Business rules |
| BR-26 | state-transition | When a person finishes a waiting or paused run, it shows Succeeded with Reopen. | spec §Business rules |
| BR-27 | state-transition | When a person finishes a done run, it shows Succeeded with Reopen (unchanged). | spec §Business rules |
| BR-28 | state-transition | When a person cancels a run, or it fails before the agent starts, it cannot be resumed or reopened. | spec §Business rules |
| BR-29 | persistence | When a run paused or succeeded-with-Reopen is resumed within its keep time, the person finds the same files and conversation. | spec §Business rules |
| BR-30 | limit | When the keep time is over, the person can no longer resume (paused shows Expired) or reopen. | spec §Business rules |
| BR-31 | limit | When the done keep time is 0, a run ending as succeeded offers no Reopen. | spec §Business rules |
| BR-32 | validation | When an admin saves "Finished runs to keep" (whole number, default 10, 0 = unlimited), it persists for that project only. | spec §Business rules |
| BR-33 | limit | When a done run is kept beyond the project's count, the oldest kept done runs lose Reopen and stay Succeeded. | spec §Business rules |
| BR-34 | limit | When the count is 0, no done run is dropped for count. | spec §Business rules |
| BR-35 | limit | When paused runs exist, they are neither counted nor dropped. | spec §Business rules |
| BR-36 | conditional-display | When a project has not changed it, `Auto requeue` is unchecked; an admin's change persists. | spec §Business rules |
| BR-37 | state-transition | When `Auto requeue` is on as the limit is reached (even if turned on after the run started), the agent is working and no run waits, the run keeps working for one more limit and its time reads e.g. "1h20, over the 1h limit". | spec §Business rules |
| BR-38 | state-transition | When `Auto requeue` is on and, at the limit or any time after, a run is waiting for a pod that this one can free, the over-run run releases its pod and shows Queued (same run). | spec §Business rules |
| BR-39 | limit | When several runs are over-run and one run waits, only as many stop as it needs, the most recently over-run first. | spec §Business rules |
| BR-40 | state-transition | When an over-run run stops working, it shows Paused (waiting) or Succeeded (done) at once. | spec §Business rules |
| BR-41 | state-transition | When a pod is free in its turn, the requeued run starts with the same files and conversation and the agent continues with no input. | spec §Business rules |
| BR-42 | state-transition | When a run is waiting, done, cancelled or stopped by a person, it is not requeued. | spec §Business rules |
| BR-43 | state-transition | When an admin changes `Auto requeue` on a working run, the change takes effect at that run's next limit hit, not before. | spec §Business rules |
| BR-44 | state-transition | When a requeued run's pod cannot start, it is retried like a crash restart, then stays Paused and resumable. | spec §Business rules |
| BR-45 | side-effect | When the time limit pauses a run that has a ticket, the ticket gets a paused comment naming the time limit. | spec §Business rules |
| BR-46 | side-effect | When a run is requeued automatically, the ticket gets no pause comment and the run history shows the requeue. | spec §Business rules |
| BR-47 | state-transition | When an extended run reaches the next limit with `Auto requeue` off, it shows Paused because of the time limit and is not requeued. | spec §Business rules |
| BR-48 | state-transition | When an extended run reaches the next limit with `Auto requeue` on, still working and no run waiting, it keeps working for one more limit. | spec §Business rules |
| BR-49 | state-transition | When a person presses "Stop session" on a live run, it shows Paused with its files kept, and a person can resume it. | spec §Business rules |
| BR-50 | state-transition | When the pod crashes or is lost after the agent started, the run shows Paused with its files kept and restarts automatically, up to the project's automatic resume count. | spec §Business rules |

### Test cases

#### BR-1: save a valid idle time

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-1.1 | positive | local | Signed in as a project admin, on the Limits tab | 1. Enter 120 in "Pause idle runs after" 2. Save limits 3. Reload the page | The toast "Limits saved" appears; after the reload the field shows 120 (seconds) |
| TC-1.2 | boundary | local | Signed in as a project admin, on the Limits tab | 1. Enter 30 2. Save limits 3. Reload | The save succeeds and the field shows 30 |
| TC-1.3 | boundary | local | Signed in as a project admin, on the Limits tab | 1. Enter 600 2. Save limits 3. Reload | The save succeeds and the field shows 600 |

#### BR-2: invalid idle time refused

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-2.1 | boundary | local | Signed in as a project admin, on the Limits tab showing 300 | 1. Enter 29 in "Pause idle runs after" 2. Save limits 3. Reload | Before the reload the field shows "Idle runs must pause after 30 to 600 whole seconds" and still holds 29; after the reload it shows 300 |
| TC-2.2 | boundary | local | Signed in as a project admin, on the Limits tab showing 300 | 1. Enter 601 2. Save limits 3. Reload | Before the reload the field shows "Idle runs must pause after 30 to 600 whole seconds" and still holds 601; after the reload it shows 300 |
| TC-2.3 | negative | local | Signed in as a project admin, on the Limits tab showing 300 | 1. Enter 45.5 2. Save limits 3. Reload | Before the reload the field shows "Idle runs must pause after 30 to 600 whole seconds" and still holds 45.5; after the reload it shows 300 |

#### BR-3: default and migrated idle time

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-3.1 | positive | local | A new project that never set the idle time; signed in as its admin | 1. Open the Limits tab | "Pause idle runs after" shows 300, with the suffix "seconds" |

Not e2e for migrated old values (30 min shows 300, above 600 shows 600): proved by the db integration test `migrate.int.test.ts` (spec ## Testing).

#### BR-4: idle waiting run pauses, terminal closed

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-4.1 | state | local | Project idle time 30 seconds; a run whose agent is waiting for an answer, no terminal open | 1. Open the run page without opening a terminal 2. Do nothing for more than 30 seconds | The run shows Paused and offers Resume |
| TC-4.2 | negative | local | Project idle time 300 seconds; a run whose agent is waiting for an answer, no terminal open | 1. Open the run page 2. Do nothing for 45 seconds | The run is still waiting for an answer, not Paused |

#### BR-5: idle waiting run pauses, terminal open

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-5.1 | state | local | Project idle time 30 seconds; a run whose agent is waiting for an answer | 1. Open the run page with its terminal connected 2. Keep the tab visible and type nothing for more than 30 seconds | The run shows Paused and offers Resume |

#### BR-6: idle done run ends

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-6.1 | state | local | Project idle time 30 seconds; a run whose agent declared done, no terminal open | 1. Do nothing for more than 30 seconds 2. Open the run page | The run shows Succeeded and offers Reopen |
| TC-6.2 | state | local | Project idle time 30 seconds; a run whose agent declared done | 1. Open the run page with its terminal connected 2. Type nothing for more than 30 seconds | The run shows Succeeded and offers Reopen |

#### BR-7: idle reopened session ends

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-7.1 | state | local | Project idle time 30 seconds; a Succeeded run with Reopen | 1. Press Reopen 2. Wait for the session to be live 3. Type nothing for more than 30 seconds | The run shows Succeeded with Reopen; it never shows Paused |

#### BR-8: typing restarts the countdown

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-8.1 | state | local | Project idle time 60 seconds; a waiting run, run page open with its terminal, countdown running | 1. Wait until the countdown reads about 0:30 2. Type a character in the terminal | The countdown restarts from about 1:00 and the run is not paused at the earlier time |
| TC-8.2 | state | local | Project idle time 60 seconds; a done run, run page open with its terminal, countdown running | 1. Wait until the countdown reads about 0:30 2. Type a character in the terminal | The countdown restarts from about 1:00 and the session does not close at the earlier time |

#### BR-9: passive events do not move the countdown

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-9.1 | negative | local | Project idle time 60 seconds; a waiting run, run page open, terminal closed, countdown running | 1. Note the "Pauses at" time 2. Open the terminal 3. Close the terminal | "Pauses at" shows the same time after each step |
| TC-9.2 | negative | local | Project idle time 60 seconds; a waiting run, run page open with its terminal | 1. Note the "Pauses at" time 2. Keep the tab visible and do nothing until that time | "Pauses at" does not change and the run shows Paused at that time |
| TC-9.3 | negative | local | Project idle time 60 seconds; a waiting run with its terminal open, where output will appear without the agent going back to work | 1. Note the "Pauses at" time 2. Let the output arrive in the terminal, typing nothing | "Pauses at" shows the same time |

#### BR-10: working agent is not paused

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-10.1 | negative | local | Project idle time 30 seconds; a run whose agent stays working | 1. Open the run page 2. Wait at least 45 seconds, typing nothing | The run still shows running; no countdown appears and it is not Paused |

#### BR-11: reply or agent work cancels the pause

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-11.1 | state | local | Project idle time 60 seconds; a waiting run with a ticket, run page open, countdown running | 1. Post `/reply continue` on the ticket before the countdown ends, with the reply keeping the agent working | The countdown goes away; the run shows running and is not Paused at the earlier time |
| TC-11.2 | state | local | Project idle time 60 seconds; a waiting run whose agent will go back to work without any typing, countdown running | 1. Let the agent go back to work before the countdown ends 2. Wait past the earlier pause time | The countdown goes away and the run is not Paused at the earlier time |

#### BR-12: countdown in the last minute

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-12.1 | boundary | mock | A waiting run with idle time 300 seconds and 61 seconds left | 1. Open the run page 2. Advance the clock by 1 second | At 61 seconds left the normal live banner shows with no countdown; at 60 seconds left the banner reads "This run pauses in 1:00" with a "Keep session" button |
| TC-12.2 | positive | mock | A done run with 42 seconds left | 1. Open the run page | The banner reads "This session closes in 0:42" with the text "Files are kept and the run can be reopened. Type in the terminal or press Keep session to keep it going." |
| TC-12.3 | positive | local | Project idle time 90 seconds; a run that has just started waiting | 1. Open the run page 2. Watch for 40 seconds | No countdown at first; once under a minute is left, "This run pauses in m:ss" appears and counts down, with "Keep session" |
| TC-12.4 | boundary | local | Project idle time 30 seconds; a run that has just started waiting | 1. Open the run page | The countdown "This run pauses in m:ss" shows straight away, starting at 0:30 or less |

#### BR-13: Keep session moves the pause

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-13.1 | state | local | Project idle time 60 seconds; a waiting run, run page open, countdown running | 1. Wait until the countdown reads about 0:20 2. Press "Keep session" | The countdown restarts from about 1:00, "Pauses at" is one minute after the press, and the run is not paused at the earlier time |

#### BR-14: no third Keep session in a row

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-14.1 | boundary | local | Project idle time 30 seconds; a waiting run, run page open, never kept | 1. Press "Keep session" 2. Press "Keep session" again | Both presses move the pause; after the second the button is disabled with "Kept twice in a row. Type in the terminal to keep the session." |
| TC-14.2 | boundary | local | The same project; the run has been kept twice in a row | 1. Send POST /api/runs/:runId/session-extensions as the run owner | The response is 409 and the pause time does not move; the run shows Paused when the countdown ends |
| TC-14.3 | negative | mock | A waiting run in its countdown with no Keep session uses left | 1. Open the run page | The countdown shows, "Keep session" is disabled and the hint "Kept twice in a row. Type in the terminal to keep the session." is visible |

#### BR-15: Keep session available again after activity

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-15.1 | state | local | Project idle time 60 seconds; a waiting run kept twice in a row | 1. Type a character in the terminal | When the countdown shows, "Keep session" is enabled and no used-up hint shows |
| TC-15.2 | state | local | Project idle time 60 seconds; a waiting run with a ticket, kept twice in a row, nothing typed since it started waiting | 1. Post `/reply continue` on the ticket 2. Wait until the agent is waiting again | "Keep session" is enabled in the next countdown |
| TC-15.3 | state | local | Project idle time 60 seconds; a run kept twice in a row whose agent will go back to work by itself | 1. Let the agent work and then wait again | "Keep session" is enabled in the next countdown |

#### BR-16: who can Keep session

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-16.1 | permission | local | Project idle time 30 seconds; a member's own waiting run | 1. Sign in as that member 2. Open the run page 3. Press "Keep session" | The button is shown and the pause moves |
| TC-16.2 | permission | local | Project idle time 30 seconds; a member's waiting run | 1. Sign in as a project admin 2. Open the run page 3. Press "Keep session" | The button is shown and the pause moves |
| TC-16.3 | permission | local | Project idle time 30 seconds; a member's waiting run | 1. Sign in as an org owner 2. Open the run page 3. Press "Keep session" | The button is shown and the pause moves |

#### BR-17: no run:update, no button and refused

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-17.1 | permission | mock | A waiting run in its countdown, viewed by a viewer | 1. Open the run page | The countdown shows with no "Keep session" button and no used-up hint |
| TC-17.2 | permission | local | Project idle time 30 seconds; a member's waiting run | 1. Sign in as a viewer and open the run page 2. Send POST /api/runs/:runId/session-extensions | The countdown shows without the button; the response is 403 and the pause time does not move |
| TC-17.3 | permission | local | Project idle time 30 seconds; a member's waiting run | 1. Sign in as another member of the project and open the run page 2. Send POST /api/runs/:runId/session-extensions | The countdown shows without the button; the response is 403 and the pause time does not move |

#### BR-18: settings read-only without project:update

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-18.1 | permission | local | Signed in as a project member | 1. Open the Limits tab 2. Send PATCH /api/projects/:projectId with idleEndSeconds 60, autoRequeue true, keptDoneSessionsMax 1 | "Pause idle runs after", "Auto requeue" and "Finished runs to keep" are read-only or disabled; the response is 403; after a reload the values are unchanged |
| TC-18.2 | permission | local | Signed in as a project viewer | 1. Open the Limits tab 2. Send the same PATCH | The three controls are read-only or disabled; the response is 403; after a reload the values are unchanged |

#### BR-19: other org or project gets not found

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-19.1 | permission | local | Project idle time 30 seconds; a waiting run in org A; signed in as an owner of org B | 1. Open the org A run's page URL 2. Send POST /api/runs/:runId/session-extensions for it 3. Send PATCH /api/projects/:projectId for the org A project | The page shows not found; both requests return 404; as org A, the pause time and settings are unchanged |
| TC-19.2 | permission | local | Project idle time 30 seconds; a waiting run in project P2; signed in as an admin of project P1 only, same org | 1. Open the P2 run's page URL 2. Send POST /api/runs/:runId/session-extensions for it 3. Send PATCH /api/projects/:projectId for P2 | The page shows not found; both requests return 404; the pause time and P2 settings are unchanged |

#### BR-20: ticket reply delivered with a terminal open

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-20.1 | state | local | Project idle time 300 seconds; a waiting run with a ticket, its terminal open, nothing typed since it started waiting | 1. Post `/reply use option A` on the ticket | The run resumes with the answer and the agent goes back to work |
| TC-20.2 | boundary | local | A run with a ticket where a person typed in the terminal before the agent started waiting, and not since; terminal still open | 1. Post `/reply use option A` on the ticket | The reply is delivered and the agent goes back to work |

#### BR-21: ticket reply refused after typing

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-21.1 | negative | local | Project idle time 300 seconds; a waiting run with a ticket and a live pod; a person has typed in the terminal since it started waiting | 1. Post `/reply use option A` on the ticket | The reply does not reach the agent: the run stays waiting and its terminal session continues uninterrupted |
| TC-21.2 | boundary | local | Project idle time 30 seconds; a run with a ticket where a person typed after it started waiting and which has since paused | 1. Post `/reply use option A` on the ticket | The reply is delivered and the run resumes (the refusal applies only while the pod is up) |

#### BR-22: time limit pauses a working or waiting run

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-22.1 | state | local | Project run time limit 1 minute, idle time 300 seconds; `Auto requeue` off; a run whose agent stays working | 1. Open the run page 2. Wait past 1 minute | The run shows Paused with "Paused: reached the 1 min limit. Can be resumed for {left}." and "Paused {ago}, at the run time limit", and offers Resume and Finish |
| TC-22.2 | state | local | Project run time limit 1 minute, idle time 300 seconds; `Auto requeue` off; a run whose agent is waiting | 1. Wait past 1 minute, typing nothing | The run shows Paused because of the time limit and offers Resume |
| TC-22.3 | state | local | Project run time limit 1 minute, idle time 300 seconds; `Auto requeue` on; a run whose agent is waiting | 1. Wait past 1 minute | The run shows Paused because of the time limit, not Queued, and a person can resume it |

#### BR-23: time limit with the agent done

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-23.1 | state | local | Project run time limit 1 minute, idle time 300 seconds; a run whose agent declared done | 1. Wait past 1 minute 2. Open the run page | The run shows Succeeded with Reopen, not Paused or timed out |

#### BR-24: time limit in a reopened session

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-24.1 | state | local | Project run time limit 1 minute, idle time 300 seconds; a Succeeded run with Reopen | 1. Press Reopen 2. Keep the session for more than 1 minute | The run shows Succeeded with Reopen, not Paused or timed out |

#### BR-25: agent program exits normally

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-25.1 | state | local | A live run | 1. Let the agent program exit normally by itself 2. Open the run page | The run shows Succeeded with Reopen |

#### BR-26: Finish a waiting or paused run

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-26.1 | state | local | A waiting run | 1. Open the run page 2. Press "Finish run" | The run shows Succeeded with Reopen |
| TC-26.2 | state | local | A paused run | 1. Open the run page 2. Press Finish | The run shows Succeeded with Reopen, and no line saying the session was deleted |

#### BR-27: Finish a done run

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-27.1 | state | local | A done run | 1. Open the run page 2. Press "Finish run" | The run shows Succeeded with Reopen |

#### BR-28: cancel and early failure keep nothing

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-28.1 | negative | local | A running run | 1. Press Cancel and confirm if asked | The run shows cancelled and offers neither Resume nor Reopen |
| TC-28.2 | negative | local | A paused run | 1. Press Cancel and confirm if asked | The run shows cancelled and offers neither Resume nor Reopen |
| TC-28.3 | negative | local | A project with a ticket or prompt that makes setup fail (`--fake-setup-fail`) | 1. Start the run 2. Open the run page | The run shows failed and offers neither Resume nor Reopen |

#### BR-29: resume or reopen finds the same files

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-29.1 | positive | local | A paused run whose disk has a change not yet pushed and an agent conversation | 1. Press Resume 2. Open the terminal | The same unpushed change and the earlier conversation are there |
| TC-29.2 | positive | local | A Succeeded run with Reopen whose disk has a change not yet pushed and an agent conversation | 1. Press Reopen 2. Open the terminal | The same unpushed change and the earlier conversation are there |

#### BR-30: keep time over

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-30.1 | boundary | local | Done keep time 20 seconds; a finished run that offers Reopen | 1. Wait more than 20 seconds | Reopen goes away and a reopen request is refused |

The paused keep time is at least 1 h, so it is proved by worker time-skipping tests (spec ## Testing).

#### BR-31: done keep time 0 offers no Reopen

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-31.1 | boundary | local | Project idle time 30 seconds, done keep time 0; a done run | 1. Wait more than 30 seconds 2. Open the run page | The run shows Succeeded with the "Finished. The session was deleted..." line and no Reopen |
| TC-31.2 | boundary | local | Done keep time 0; a waiting run | 1. Press "Finish run" | The run shows Succeeded with no Reopen |

#### BR-32: save "Finished runs to keep"

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-32.1 | positive | local | Projects P1 and P2, neither changed; signed in as an admin of both | 1. Open P1's Limits tab 2. Read "Finished runs to keep" 3. Enter 25 4. Save limits 5. Reload 6. Open P2's Limits tab | P1 shows 10 at first and 25 after the reload; P2 shows 10 |
| TC-32.2 | boundary | local | Signed in as a project admin, on the Limits tab | 1. Enter 0 2. Save limits 3. Reload | The save succeeds and the field shows the unlimited value (0 or empty) |
| TC-32.3 | boundary | local | Signed in as a project admin, on the Limits tab | 1. Clear the field 2. Save limits 3. Reload | The save succeeds and the field shows the unlimited value (0 or empty) |
| TC-32.4 | boundary | local | Signed in as a project admin, the field showing 10 | 1. Enter -1 2. Save limits 3. Reload | A field error shows with the entered value kept; after the reload the field shows 10 |
| TC-32.5 | negative | local | Signed in as a project admin, the field showing 10 | 1. Enter 2.5 2. Save limits 3. Reload | A field error shows with the entered value kept; after the reload the field shows 10 |

#### BR-33: oldest kept done runs dropped

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-33.1 | boundary | local | Project idle time 30 seconds, "Finished runs to keep" 2; no kept runs | 1. Let run A, then run B, end as Succeeded 2. Open both | Both offer Reopen |
| TC-33.2 | boundary | local | Project idle time 30 seconds, "Finished runs to keep" 2; runs A then B already Succeeded with Reopen | 1. Let run C end as Succeeded 2. Open A, B and C | A shows Succeeded with no Reopen; B and C offer Reopen |

#### BR-34: count 0 drops nothing

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-34.1 | boundary | local | Project idle time 30 seconds; "Finished runs to keep" saved as 1, then saved as 0 | 1. Let three runs end as Succeeded one after another 2. Open each | All three offer Reopen |

#### BR-35: paused runs are neither counted nor dropped

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-35.1 | positive | local | Project idle time 30 seconds, "Finished runs to keep" 1; one paused run P | 1. Let run A end as Succeeded 2. Open P and A | P offers Resume and A offers Reopen |
| TC-35.2 | boundary | local | Project idle time 30 seconds, "Finished runs to keep" 1; paused run P older than kept run A | 1. Let run B end as Succeeded 2. Open P, A and B | A has no Reopen, B offers Reopen, and P is still Paused with Resume |

#### BR-36: Auto requeue default and persistence

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-36.1 | positive | local | A project that never changed `Auto requeue`; signed in as its admin | 1. Open the Limits tab | The "Auto requeue" checkbox is unchecked |
| TC-36.2 | positive | local | The same, on the Limits tab | 1. Check "Auto requeue" 2. Save limits 3. Reload | The checkbox is checked |
| TC-36.3 | positive | local | A project with `Auto requeue` saved as on | 1. Uncheck it 2. Save limits 3. Reload | The checkbox is unchecked |

#### BR-37: over-run run keeps working

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-37.1 | state | local | Project run time limit 1 minute, idle time 300 seconds; `Auto requeue` on; no run waiting; a run whose agent stays working | 1. Open the run page 2. Wait past 1 minute | The run still shows running; the Time section reads "over the 1 min limit" with the meter full |
| TC-37.2 | state | local | Project run time limit 1 minute, idle time 300 seconds; `Auto requeue` off; a working run that has started | 1. Turn `Auto requeue` on and save, before 1 minute 2. Wait past 1 minute | The run still shows running and reads "over the 1 min limit" |

#### BR-38: over-run run yields its pod

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-38.1 | state | local | Project run time limit 1 minute, idle time 300 seconds; `Auto requeue` on; capacity for one pod; run A over its limit and still working | 1. Start run B 2. Open A and B | A shows Queued, with the same run number; B gets the pod and starts |
| TC-38.2 | state | local | Project run time limit 1 minute, idle time 300 seconds; `Auto requeue` on; capacity for one pod; run A working, run B already queued for the pod | 1. Wait until A reaches 1 minute | A shows Queued (same run) and B starts |
| TC-38.3 | negative | local | Project run time limit 1 minute, idle time 300 seconds; `Auto requeue` on; run A over its limit and working; run B in another project queued only because of that project's own limit, which A does not count against | 1. Watch A and B | A keeps running; it does not show Queued |

#### BR-39: only as many stop as needed

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-39.1 | boundary | local | Project run time limit 1 minute, idle time 300 seconds; `Auto requeue` on; capacity for two pods; run A started, then run B after A is running; both over their limit and working | 1. Start run C 2. Open A, B and C | B (the most recently over-run) shows Queued; A keeps running; C starts |
| TC-39.2 | state | local | As TC-39.1, then C's run time limit long enough that it keeps its pod | 1. Wait for A to pass another limit | A shows Queued and B runs again |

#### BR-40: over-run run stops working

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-40.1 | state | local | Run time limit 1 minute, idle time 600 seconds, `Auto requeue` on; a run over its limit whose agent is working | 1. Let the agent stop and wait for an answer | The run shows Paused at once, without a 600 second countdown |
| TC-40.2 | state | local | Run time limit 1 minute, idle time 600 seconds, `Auto requeue` on; a run over its limit whose agent is working | 1. Let the agent declare done | The run shows Succeeded with Reopen at once |

#### BR-41: requeued run continues by itself

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-41.1 | state | local | Project run time limit 1 minute, idle time 300 seconds; `Auto requeue` on; capacity for one pod; run A with an unpushed change was released for run B and shows Queued | 1. Let run B end 2. Open run A without typing anything | A starts again with the same unpushed change and conversation; the agent gets "Agent Desk: this run was stopped at its time limit to free a pod for another run, and a pod is free again. Resume your tasks from where you stopped. Background processes and /tmp are gone." and starts working |

#### BR-42: runs that are not requeued

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-42.1 | negative | local | Project run time limit 1 minute, idle time 300 seconds; `Auto requeue` on; capacity for one pod; run A waiting at its limit, run B queued | 1. Wait past A's limit 2. Let B start and end | A shows Paused and never goes to Queued or starts by itself |
| TC-42.2 | negative | local | Project run time limit 1 minute, idle time 300 seconds; `Auto requeue` on; capacity for one pod; run A done, run B queued | 1. Wait past A's limit 2. Let B end | A shows Succeeded with Reopen and is not queued or started again |
| TC-42.3 | negative | local | `Auto requeue` on; capacity for one pod; run A over its limit and working, run B not yet started | 1. Press Cancel on A 2. Start B and let it end | A shows cancelled and is not queued or started again |
| TC-42.4 | negative | local | `Auto requeue` on; capacity for one pod; run A over its limit and working | 1. Press "Stop session" on A 2. Start B and let it end | A shows Paused and is not queued or started again |

#### BR-43: setting change applies at the next limit hit

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-43.1 | state | local | Project run time limit 1 minute, idle time 300 seconds; `Auto requeue` off; a run whose agent stays working | 1. Turn `Auto requeue` on mid-run and save 2. Wait past 1 minute 3. Turn it off and save 4. Watch until shortly before 2 minutes | At step 2 the run keeps running; after step 3 it is still running, not Paused |
| TC-43.2 | negative | local | Run time limit 10 minutes, `Auto requeue` off; capacity for one pod; run A working, run B queued | 1. Turn `Auto requeue` on and save, well before A's limit 2. Wait 30 seconds | A keeps running and B stays queued; the change has no effect before A's limit |

#### BR-44: requeued pod cannot start

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-44.1 | negative | local | Run time limit 1 minute, `Auto requeue` on; a requeued run queued for a pod, its saved-session marker moved aside | 1. Free the pod 2. Restore the marker 3. Press Resume | The run shows Paused with Resume; after step 3 it gets a pod |

This path does not retry. The retry wait for a pod that cannot start is proved by a worker test (spec ## Testing).

#### BR-45: time-limit pause comment on the ticket

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-45.1 | positive | local | Project run time limit 1 minute, idle time 300 seconds; `Auto requeue` off; a run with a ticket whose agent is waiting | 1. Wait past 1 minute 2. Open the ticket | One new comment: "Agent Desk run #<number> is paused: the agent is waiting for an answer, and its pod was stopped at the 1 min time limit.", then "To answer, comment `/reply <your answer>` on this ticket." and "Or resume it here: <link>" |
| TC-45.2 | positive | local | Project run time limit 1 minute, idle time 300 seconds; `Auto requeue` off; a run with a ticket whose agent stays working | 1. Wait past 1 minute 2. Open the ticket | One new comment: "Agent Desk run #<number> is paused: it reached the 1 min time limit before the agent finished." then "Resume it here: <link>", with no `/reply` hint |
| TC-45.3 | negative | local | A run with a ticket, well within its time limit | 1. Press "Stop session" 2. Open the ticket | The run is Paused and the ticket gets no time-limit comment |

#### BR-46: automatic requeue: no comment, in history

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-46.1 | positive | local | Project run time limit 1 minute, idle time 300 seconds; `Auto requeue` on; capacity for one pod; run A with a ticket over its limit and working | 1. Start run B 2. When A shows Queued, open A's ticket and A's run history | The ticket has no pause comment; the run history has an entry for the automatic requeue |

#### BR-47: extended run, setting off at the next limit

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-47.1 | state | local | Project run time limit 1 minute, idle time 300 seconds; `Auto requeue` on; a working run that has passed 1 minute; no run waiting | 1. Turn `Auto requeue` off and save 2. Wait past 2 minutes 3. Keep watching for 30 seconds | The run shows Paused because of the time limit, with the 1 min limit named, offers Resume, and does not go to Queued |

#### BR-48: extended run, setting on at the next limit

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-48.1 | state | local | Project run time limit 1 minute, idle time 300 seconds; `Auto requeue` on; no run waiting; a run whose agent stays working | 1. Wait about 130 seconds 2. Open the run page | The run still shows running and reads "over the 1 min limit" |
| TC-48.2 | negative | local | Project run time limit 1 minute, idle time 300 seconds; `Auto requeue` on; capacity for one pod; a working run that has passed 1 minute | 1. Start run B before the 2 minute mark | The first run does not wait for its next limit: it shows Queued and B starts |

#### BR-49: Stop session keeps files

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-49.1 | state | local | A running run with an unpushed change | 1. Press "Stop session" 2. After it shows Paused, press Resume | The run shows Paused and offers Resume; after Resume the unpushed change is there |
| TC-49.2 | state | local | A waiting run | 1. Press "Stop session" | The run shows Paused and offers Resume; it does not restart by itself |
| TC-49.3 | state | local | A done run | 1. Press "Stop session" | The run shows Paused and offers Resume |

#### BR-50: lost pod pauses and restarts

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-50.1 | state | local | A working run with an unpushed change; automatic resumes after a crash at least 1 | 1. Make the run's pod crash or be lost 2. Watch the run page | The run shows Paused, then restarts by itself with the unpushed change still there |
| TC-50.2 | boundary | local | Automatic resumes after a crash set to 1; a working run | 1. Make the pod be lost 2. After it restarts, make the pod be lost again | The run stays Paused and offers Resume; it does not restart |
| TC-50.3 | state | local | A done run | 1. Make the run's pod be lost 2. Open the run page | The run shows Succeeded with Reopen |

### Open questions

- Q1 (BR-21, TC-21.1): no source states what the person on the ticket sees when the reply is refused ("refused as today"). Until answered, the case asserts only that the reply does not reach the agent.
- Q2 (BR-32, TC-32.4, TC-32.5): no source states the field error wording for an invalid "Finished runs to keep". Until answered, the cases assert a field error and that nothing is saved.
- Q3 (BR-46, TC-46.1): no source states the wording of the run history entry for an automatic requeue. Until answered, the case asserts that an entry for the requeue exists.
