# 0108. Run lifecycle

- Status: Accepted
- Last verified: 2026-12-25 against f54e3d07 plus the Codex side-thread hook fix (#684); the status command instruction on 2026-12-26 against ca51aeda with the #694 change; only those rules re-checked; where a posted line's claims are stored on 2026-12-26 with the #703 change; the before-tool refusal on 2026-12-26 with the #703 change
- Replaces: ADR-0009, ADR-0020, ADR-0021 (time limit part), ADR-0022, ADR-0023, ADR-0024, ADR-0025, ADR-0029, ADR-0030, ADR-0032 (old numbers, for search)

## Scope

How a run moves from `queued` to a final status: Temporal workflows, statuses, the runner's line protocol, the idle end, park and resume, Finish, Stop, Cancel, Close session, crashes, outages, expiry and setup tests. The pod and its secrets are in [0107](0107-run-sandbox-and-secrets.md); admission in [0109](0109-capacity-and-admission.md); the terminal, SSE and transcript in [0110](0110-live-view-terminal-sse-transcript.md); intake and `/reply` in [0106](0106-ticket-intake-and-triggers.md); run settings per project in [0111](0111-agents-models-prompts-usage.md).

## Access

Project level, `run:update` and `run:cancel` are `own`-able (the run owner); `packages/contracts/src/route-access.ts`, `packages/contracts/src/access.ts`. Tenant data touched: the run row, its events and the project's run settings; workflows carry `orgId` and read under `withOrg`.

| Route                                       | Permission   |
| ------------------------------------------- | ------------ |
| List, get, log, transcript, activity        | `run:read`   |
| Finish, Resume, Stop session, Close session | `run:update` |
| Cancel                                      | `run:cancel` |

## Decision

### Temporal and statuses

- Temporal holds execution state; the `runs` table is the read model. One `RunWorkflow` per run (`run-{runId}`). `apps/worker/src/workflows/run.workflow.ts`, `packages/core/src/temporal-names.ts`
- A run status MUST be written only through `setRunStatus` / `setRunStatusTx` (from the run workflow, `parkRun`, `restoreParked`, `endKeptSession` and the reconcile), apart from the `queued` insert at intake. The API never writes a status; its actions are workflow signals or updates. `apps/worker/src/activities/run-status.activity.ts`, `apps/api/src/runs/runs.service.ts`
- Schedules (overlap SKIP): outbox sweep every 30 s (starts workflows for runs left `queued`, then settles waiting pending triggers, which needs the plugin host and pod config, [0106](0106-ticket-intake-and-triggers.md)), reconcile daily, price sync every 6 h, and one poll Schedule `poll-{projectId}` per project. `ProjectGateWorkflow` exists only so old histories replay. `apps/worker/src/schedules.ts`
- Statuses: live `queued`, `starting`, `running`, `idle` (needs you), `done` (agent declared done), and `paused`; final `succeeded`, `failed`, `cancelled`, `timed_out`, `expired`. `ending` is a workflow phase shown through `sessionEndingAt`, not a status. `packages/contracts/src/enums.ts`
- `paused` carries `pauseReason`: `idle_timeout`, `pod_lost`, `agent_crashed` or `stopped`. `packages/contracts/src/enums.ts`
- A workflow change MUST be guarded by `patched()`, and a patch MUST NOT be removed while histories that lack it can still replay. Patches in use: run `token-refresh`, `token-refresh-reauth`, `run-volume`, `ending-deadline`, `pod-lost-parks`, `attach-leases`, `follower-reconnect`, `pause-resume`, `stop-session`, `auto-resume`, `ticket-reply`, `queued-comment`, `resource-gate`, `wait-reason-follows-gate`, `finish-reparks`, `reopen-keeps-result`; gate `gate-reads-pool`, `gate-signals-reason`, `gate-reason-order`, `gate-rebuilds-leases`; `setup-test-no-ttl`, `setup-test-gates-capacity`; reconcile `reconcile-restarts-webhook-checks`, `webhook-check-stop`. `apps/worker/src/workflows/run.workflow.ts`, `apps/worker/src/workflows/resource-gate.workflow.ts`, `apps/worker/src/workflows/setup-test.workflow.ts`, `apps/worker/src/workflows/schedules.workflow.ts`

### Line protocol

- The runner prints `agentdesk: …` lines on the pod's stdout; the parser matches whole lines with anchored patterns, and anything else is plain text. `packages/core/src/kube/log-parser.ts`
- State lines: `state working`, `state waiting background`, `state needs_input|done <source> <base64 note or ->`, sources `declared`, `question`, `approval`, `undeclared`, `error`, `startup`. `working`/`waiting` → `running`, `needs_input` → `idle`, `done` → `done`. The note is redacted, then cut to 500 characters. `packages/contracts/src/schemas/agent-state.ts`
- Other lines: `session started`, `session ended reason=<stop_request|agent_exit|session_gone|signal> code=<n>`, final scrollback markers, checkout, plugin and setup markers, `pushed <base64 branch list>` (at most 20 plain names), `transcript` and `usage`. Plugin and setup output is prefixed so it cannot form a marker. `packages/core/src/kube/log-parser.ts`, `images/runner/entrypoint.sh`
- Per-CLI adapters (claude, codex, opencode), one runner folder per agent plugin, turn the CLI's hooks into state lines. The agent declares its outcome with `agentdesk-status done|needs_input "<summary>"`; a declaration wins over background work. A prompt need not name the command: the Claude and Codex stop hooks remind an agent that ends a turn without declaring, and OpenCode, which has no such hook, gets the instruction from a global instructions file its runner writes on every start. `plugins/claude-agent/runner/hook.mjs`, `plugins/codex-agent/runner/hook.mjs`, `plugins/opencode-agent/runner/hook.mjs`, `plugins/opencode-agent/runner/prepare.sh`, `images/runner/agentdesk-status.mjs`
- The same adapters may refuse a shell call before it runs: a comment command that hides its output, in a run whose comment ids the broker does not collect ([0107](0107-run-sandbox-and-secrets.md)). The agent gets the reason and goes on; the run's status does not change. `plugins/claude-agent/runner/hook.mjs`, `plugins/codex-agent/runner/hook.mjs`, `plugins/opencode-agent/runner/hook.mjs`
- The Codex adapter MUST ignore a hook whose `transcript_path` is null: Codex runs side requests (the thread title) as throwaway threads that fire the same hooks and share the state dir, so they would otherwise clear or use up the run's declaration and report `needs_input` mid-turn. `plugins/codex-agent/runner/hook.mjs`
- Activity line: `agentdesk: activity <base64 JSON>`, JSON `{ v: 1, caps?, ops[] }` (at most 20 ops, 8,000 base64 characters per line). An op is `{ kind, id, text?, status, source?, seq, startedAt?, endedAt? }`; kinds `task`, `subagent`, `background`, `focus`, `action`; statuses `running`, `completed`, `failed`, `cancelled`. `caps` says per kind (`tasks`, `subagents`, `background`) whether the agent `reported` it or it is `unsupported`. Anything after the `activity ` prefix that fails the schema is counted and dropped, never shown as text. A plugin's `activity.mjs` maps hook input to ops; the neutral `images/runner/agents/activity-line.mjs` assigns `seq`, keeps it on the run volume across a resume, cuts text to 200 characters and splits lines. `packages/contracts/src/schemas/activity.ts`, `packages/core/src/kube/log-parser.ts`, `images/runner/agents/activity-line.mjs`
- The worker stores each activity line in one `withOrg` transaction: text is redacted, stripped of control characters and cut to 200 characters; text the runner cut (it ends in `…`) also loses a trailing fragment that could start a secret; an op whose `seq` is not newer than the stored `src_seq` changes nothing, and a closed item is never reopened, except `focus` and `action`, which are one row per run with the id `current` (any other id is dropped) and which a later non-final op reopens after a pause; at most 100 items per kind, after which `capReached` is set. The command a tool ran is never sent. `apps/worker/src/activities/activity-store.ts`
- Closing rule: a status write to `paused` or to any final status cancels the run's items still `running`, in the same transaction, and bumps the activity `rev`. `apps/worker/src/activities/run-status.activity.ts`
- Posted line: `agentdesk: posted <base64 JSON>`: an array of comment ids (at most 20), or `{ ids, commands }` (2 to 20 ids, 1 to 16 command digests of 64 lower-case hex characters, nothing else); ids and digests only. The worker stores each id as a `hook` claim of the followed run (how it merges with a broker report: [0106](0106-ticket-intake-and-triggers.md)), with the digests in `run_comment_claims.command_digests` (null for the array form): org, project and run come from that run's row, never from the line. A bad line stores nothing. It then settles the held bot commands naming those comments; a failure there is logged and the sweep settles them later. `packages/core/src/kube/log-parser.ts`, `apps/worker/src/activities/comment-claims.ts`
- If no hook has fired 300 s after start, the entrypoint prints `state needs_input startup -` once. `images/runner/entrypoint.sh`

### Running, idle end and park

- Start: request a slot, write `starting` with the reservation, create the Secret, volume and Job (the pod must start its `setup` or `agent` container within 2 min of its creation; after a `setup` log ends, the agent container has 2 min counted from then), post the start comment, follow the logs. The hard timer is the project's limit (60 s to 7 days, default 24 h); each pod gets the whole limit, so a resumed pod is not shortened by earlier pods or by time spent paused. The status writer records the time a pod is up (`runs.pod_started_at`, `pod_seconds`, `last_pod_seconds`; a resume or reopen that fails while its pod is still `starting` restores the parked status (`paused` or `succeeded`) and counts for neither), and the UI shows Last run (the latest pod) and Run (all pods added up); the run list shows only Run for a run in a final status. `apps/worker/src/workflows/run.workflow.ts`, `apps/worker/src/workflows/park.ts`, `apps/worker/src/activities/run-status.activity.ts`, `apps/web/src/components/RunRow.tsx`, `apps/worker/src/activities/follow-core.ts`
- The idle end runs only at `idle` or `done` with no terminal attached (attach state is a set of leases, TTL 300 s, renewed every 120 s). Its length is the project's `idleEndSeconds` (default 1800, 300 s to 7 days); `RUN_IDLE_END_SECONDS` overrides it only when set away from its default; it is a test seam that no deployment should set. `apps/worker/src/workflows/agent-phase.ts`, `apps/worker/src/activities/run.activities.impl.ts`
- Ending a session execs `agentdesk-end`; after 90 s (`RUN_ENDING_DEADLINE_SECONDS`) the Job is deleted anyway. `packages/core/src/temporal-names.ts`, `apps/worker/src/workflows/run.workflow.ts`
- Park deletes the Job and Secret, frees the slot and keeps the volume. An `idle` run becomes `paused` (kept `pausedKeepSeconds`, default 7 days, 1 h to 30 days); a `done` run becomes `succeeded` with a kept session (`doneKeepSeconds`, default 1 day, 0 to 7 days; 0 keeps nothing). `apps/worker/src/activities/session.activity.ts`
- At most `RUN_KEPT_DONE_SESSIONS_PER_PROJECT` (default 10) succeeded runs per project keep a session; older ones are told to drop it. `apps/worker/src/activities/session.activity.ts`
- When a kept session expires the volume is deleted; a paused run becomes `expired`, a succeeded one stays `succeeded`. `apps/worker/src/workflows/run.workflow.ts`

### Unexpected ends and outages

- A pod that ends after the agent started is never failed: a lost pod, a non-zero exit without an end line, or an end through `signal`/`session_gone` parks as `pod_lost`; an agent exit with a non-zero code parks as `agent_crashed`; exit 0 succeeds. The park kind follows the phase, so a pod lost while `done` parks as kept `succeeded`. `apps/worker/src/workflows/park.ts`
- A pod that dies before the agent started fails the run (setup failure, or "run exited with code N before the agent started"). `apps/worker/src/workflows/run.workflow.ts`
- Auto-resume: a `pod_lost` or `agent_crashed` park of a needs-input run resumes itself, up to `autoResumeMax` in a row (default 5, 0 to 10, 0 is off). Typing in the terminal or a person's Resume resets the count. A try whose pod cannot start waits 60, 120, 240, 480, then 600 s. At the limit the run stays paused with a `gave_up` event. `apps/worker/src/workflows/park.ts`
- The token-refresh loop ends the run as a cancel when the refresh finds the org suspended (`OrgSuspended`, non-retryable); the check runs on the refresh cadence (up to about 45 minutes after the suspension), and a reopened `succeeded` session ignores the cancel like any other (its result is fixed), so that pod keeps running, the loop ends and the worker logs that the cancel was ignored. A resume of a suspended org's run is still allowed, which is under human review ([0103](0103-identity-sign-in-and-orgs.md)). `apps/worker/src/workflows/run.workflow.ts`, `apps/worker/src/activities/run.activities.impl.ts`
- The resumed session gets a fixed `RESUME_NOTE` built from checked values (exit code, a one-word pod reason, the memory limit, the try count). `packages/core/src/kube/resume-note.ts`
- The log follower and cluster calls (Job delete, session end) retry lost connections without a cap and record `contact_lost` / `contact_restored`. After 30 min (`RUN_RECONNECT_WINDOW_SECONDS`) a started run parks as `pod_lost`; a run whose agent had not started fails. Only network errors, HTTP 5xx and 429 count as a lost connection; any other 4xx is a real answer and is not retried (`packages/core/src/kube/transient.ts`). Other activities, including Job creation and `requestSlot`, have 5 attempts. `apps/worker/src/workflows/retry.ts`, `apps/worker/src/activities/run.activities.impl.ts`

### Person actions

- Finish (a workflow update) is accepted at `idle`, `done` or paused on a question. On a fresh `done` run it parks as `succeeded` and keeps the disk; otherwise it ends the run as `succeeded` and deletes the volume. `apps/worker/src/workflows/agent-phase.ts`, `apps/worker/src/workflows/run.workflow.ts`
- Stop session parks a live, started session as `paused` with `pauseReason=stopped`, with no ticket comment. `apps/worker/src/workflows/agent-phase.ts`
- Resume and reopen are workflow updates accepted at once; the attempt re-queues through the gate and starts a pod on the same volume with `RUN_MODE=resume`. The kept session is given up only once the new session reports it started; a failed attempt restores the parked state. `apps/worker/src/workflows/run.workflow.ts`
- The first start stamps `runs.code_connection_id` and `repo_path`. A resume is refused when the project's code side differs: 409 in the API, non-retryable in the worker. `apps/worker/src/activities/run.activities.impl.ts`, `apps/api/src/runs/runs.service.ts`
- Reopening a kept `succeeded` session sets `runs.reopened_at`. The result is fixed: Close session (`POST /api/runs/:runId/close-session`), the idle end, a crash and the time limit all re-park it as `succeeded` with a fresh keep time and no comment. Cancel, Stop, Finish and Resume answer 409, and the status writer refuses any other final status. `apps/api/src/runs/runs.service.ts`, `apps/worker/src/activities/run-status.activity.ts`
- Cancel: a parked `done` run ignores it; during a person's resume before the session is up it only gives up the resume; otherwise, including during an automatic resume, the run ends `cancelled`. A `queued` run without a workflow is started with the cancel signal. `apps/worker/src/workflows/park.ts`, `apps/api/src/runs/runs.service.ts`
- The hard timer ends a run as `timed_out`, except a run at `done`, which ends `succeeded`. `apps/worker/src/workflows/agent-phase.ts`
- A ticket answer to a waiting run (`replyRun`) parks an idle pod, then resumes it with the answer as `RESUME_NOTE`; the runner hands it to the agent as a file on the run volume, framed as untrusted text ([0107](0107-run-sandbox-and-secrets.md)). `apps/worker/src/workflows/run.workflow.ts`, `packages/core/src/kube/resume-note.ts`
- Ticket comments: `queued`, `start`, `question`, `paused`, `finish`, `reply_failed`; Stop, automatic tries and re-parks post none. `apps/worker/src/activities/run.activities.ts`

### Cleanup and setup tests

- `finalize` (non-cancellable) deletes the Job and volume, writes the final status, posts the finish comment and releases the slot once. At 45,000 history events a run fails with a plain reason so cleanup still runs. `apps/worker/src/workflows/run.workflow.ts`, `apps/worker/src/workflows/token-refresh.ts`
- The daily reconcile removes leaked Jobs, Secrets and volumes (a setup test's Job and Secret older than its timeout plus 10 minutes are kept while its workflow is open, since it may have waited for a slot), releases stale slots, and writes `expired` for paused runs whose workflow is closed. `apps/worker/src/activities/reconcile.activity.ts`
- `SetupTestWorkflow` first waits for a slot in the capacity gate ([0109](0109-capacity-and-admission.md)), then creates the pod, and follows a test pod until its result is stored, then always deletes the Job and Secret, clears the script, sets `ended_at` and releases the slot. There is no keep-alive shell. `apps/worker/src/workflows/setup-test.workflow.ts`

## Why

Temporal gives durable timers, signals and replay after crashes, which the many waits here need. Parking instead of failing keeps a person's work, and a fixed result for reopened runs keeps "succeeded" meaning succeeded. Rejected: Postgres `SKIP LOCKED` loops (no durable timers); Kubernetes `backoffLimit` for crash restarts (fights the entrypoint owning the end).

## Consequences and known gaps

- A run whose `requestSlot` or Job creation fails 5 times fails, even if the gate or cluster comes back later.
- Losing the cluster before the agent started fails the run instead of waiting.
- `RunWorkflow` has no `continueAsNew`; a run with heavy signal traffic over days ends at the 45,000-event guard. Lease signals add history all day while a tab is open.
- Open question menus are not restored on resume, and a resumed pod uses the current runner image, which may not read an older session.
- A kept session holds disk for its whole keep time; a `local-path` volume ties the run to one node.
- The runner still opens an idle shell in setup-test mode, and `GET /api/setup-tests/:id/terminal` still exists although the pod is deleted when the result lands.
- Entries a pod prints after its last hook and before a hard kill reach Postgres only if the run is resumed.

## Related

[0106](0106-ticket-intake-and-triggers.md), [0107](0107-run-sandbox-and-secrets.md), [0109](0109-capacity-and-admission.md), [0110](0110-live-view-terminal-sse-transcript.md), [0111](0111-agents-models-prompts-usage.md). Issues #50, #89, #99, #105, #194, #203.
