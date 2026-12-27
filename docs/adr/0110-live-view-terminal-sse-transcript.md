# 0110. Live view: terminal, SSE and transcript

- Status: Accepted
- Last verified: 2026-12-27 against 22a7e67a plus the Markdown in typed messages change; only the Transcript section re-checked (earlier: 2026-12-26 against cfbd2656 for the typing signal, idle time and status frame rules; 2026-12-19 against 9f71664b); the terminal of a locked pod, the blocked site count and its route on 2026-12-27 against the #697 branch
- Replaces: ADR-0014, ADR-0015, ADR-0027 (old numbers, for search)

## Scope

How people watch and drive a run: the browser terminal relayed to the pod, the Server-Sent Events streams that push status and events, and the saved transcript. Run statuses and the line protocol are in [0108](0108-run-lifecycle.md); the pod and redaction in [0107](0107-run-sandbox-and-secrets.md); the guard order and `own` rules in [0104](0104-access-control-rbac.md); the per-request org check in [0103](0103-identity-sign-in-and-orgs.md).

## Access

All project level; `packages/contracts/src/route-access.ts`. Tenant data touched: the run row, `run_events`, `run_transcript_entries`, `run_activity`, `run_activity_state`, setup-test rows and the pod's tmux session.

| Route                                                                                     | Permission                                                   |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `GET /api/runs/:runId/terminal`, `GET /api/setup-tests/:setupTestId/terminal` (WebSocket) | `terminal:attach` (`own`: the run owner or the test starter) |
| `GET /api/runs/:runId/events`, `GET /api/projects/:projectId/events` (SSE)                | `run:read`                                                   |
| `GET /api/setup-tests/:setupTestId/events` (SSE)                                          | `setup:read`                                                 |
| `GET /api/runs/:runId/transcript`, `GET /api/runs/:runId/activity`                        | `run:read`                                                   |
| `GET /api/runs/:runId/blocked-sites`                                                      | `run:read`                                                   |

## Decision

### Terminal

- The browser uses xterm.js with the fit and WebGL addons, loaded lazily on run detail, over a same-origin WebSocket. It never holds Kubernetes credentials. `apps/web/src/components/LiveTerminal.tsx`, `apps/web/src/features/runs/useTerminal.ts`
- The socket is always upgraded first; refusals are close codes. The checks MUST run in this order, before any exec: an `Origin` that is missing or other than `PUBLIC_ORIGIN` (4403); session (4401); the connect org must equal the session's active org (4412); no active org (4403); `checkTenantAccess` with the route's `routeAccess` entry, then the run lookup under `withOrg` (4403 for every refusal, never 404, so existence never leaks); session ending or run paused (4410); run not `running`, `idle` or `done` (4409); cap of 4 sockets per run reached (1013); pod not Running (4409). `apps/api/src/terminal/terminal.gateway.ts`, `apps/api/src/terminal/terminal-targets.ts`
- The session is re-checked every 60 s (`TERMINAL_REAUTH_MS`) against the org pinned at connect; a refusal closes 4401 or 4403, and an outage never closes the socket. `apps/api/src/terminal/terminal.gateway.ts`
- Each socket gets a server-made UUID. The api execs `agentdesk-attach <connId>` over `v5.channel.k8s.io` with a tty and relays bytes both ways; resize is the text frame `{"type":"resize","cols","rows"}`, written to channel 4. On close it execs `agentdesk-detach <connId>`. Exit 3 from attach closes 4410. `apps/api/src/terminal/terminal.gateway.ts`, `packages/core/src/kube/gateway.ts`, `packages/core/src/kube/real-gateway.ts`
- In a locked pod ([0107](0107-run-sandbox-and-secrets.md)) the tmux session lives in the room, so `agentdesk-attach`, `agentdesk-detach` and `agentdesk-end` enter it with `nsenter`; a room that cannot be entered ends the attach, and there is no attach outside it. `images/runner/bin/agentdesk-attach`, `images/runner/bin/agentdesk-detach`, `images/runner/bin/agentdesk-end`
- The cap of 4 sockets per run is counted in Postgres (`terminal_leases`, one row per open socket under `withOrg`, deleted on close, expiring after 90 s unless the 30 s heartbeat renews it), so it holds across api processes and a crashed process frees its slots by expiry. A failed count refuses the socket. `apps/api/src/terminal/terminal-slots.ts`, `apps/api/src/terminal/terminal.gateway.ts`, `packages/db/migrations/0071_terminal_leases.sql`
- Limits: ping every 30 s, 64 KiB per frame, 10 s to authorize, 4 KiB of input before authorization, and a 4 MiB unsent-output cap (1013). `apps/api/src/terminal/terminal.gateway.ts`
- Signals to the run workflow: `terminalAttached` and `terminalDetached` with the connection id, `terminalLease` with all live ids every 120 s, and `personInput` with the keystroke's time, only for input that still has bytes after terminal replies and escape sequences are stripped. `personInput` is sent at most once per 10 s per run terminal per process: at once when the window is free, else once at its end with the last keystroke's time, even if the socket has closed by then. Typing moves the run's idle deadline; an open terminal does not hold the idle timer, except for runs from before `idle-release` ([0108](0108-run-lifecycle.md)). `apps/api/src/terminal/terminal.gateway.ts`, `apps/api/src/terminal/typing.ts`
- Run controls (Finish, Stop, Resume, Cancel, Close session) MUST stay REST routes, never socket frames. Terminal bytes MUST NOT be logged. `apps/api/src/terminal/terminal.gateway.ts`
- The browser never retries after 4403, 4409 or 4410; 4401 goes to sign-in; 4412 resyncs the org and reconnects. It does not close the socket of a hidden or unused page. `apps/web/src/features/runs/useTerminal.ts`

### Live updates

- Two run streams: `GET /api/runs/:runId/events` (an `event: status` frame, which carries among others `sessionEndingAt`, `pauseReason`, `reopenedAt`, `idleEndsAt` and `sessionExtensionsLeft`, an `event: activity` snapshot, then the `run_events` backlog and live `event: event` frames) and `GET /api/projects/:projectId/events` (`event: run` with `{ runId, number, status, seq, agentNote, activity, activityRev }`). `apps/api/src/sse/sse.controller.ts`, `packages/contracts/src/schemas/events.ts`
- The status frame carries `blockedSiteCount`; storing new blocked sites notifies `run_status` in the same transaction and writes no run event. `GET /api/runs/:runId/blocked-sites` pages the sites, first blocked first. `apps/api/src/sse/status-key.ts`, `apps/worker/src/activities/blocked-sites.ts`, `apps/api/src/runs/runs.service.ts`
- Event frames carry `id` = the event's `seq`; status and activity frames carry none, so they never move `Last-Event-ID`. The `after` query parameter wins over `Last-Event-ID`. A comment heartbeat goes out every 15 s. `apps/api/src/sse/sse.controller.ts`, `apps/api/src/sse/sse.service.ts`, `packages/core/src/config.ts`
- Writers MUST call `pg_notify('run_status', {orgId, runId, seq})` inside the transaction that changed the run; Postgres delivers it on commit. Today that is `setRunStatus`, `endSession` (session ending started), `endKeptSession`, `setIdleDeadline` and the activity sink, when a line changed an item, a capability or `capReached`. `packages/db/src/notify.ts`, `apps/worker/src/activities/run-status.activity.ts`, `apps/worker/src/activities/activity-store.ts`, `apps/worker/src/activities/session.activity.ts`, `apps/worker/src/activities/run.activities.impl.ts`
- The first `event: activity` frame on a stream is `{ mode: "snapshot", activity }`; later frames are `{ mode: "patch", rev, items, currentTask, capReached, capabilities }` with the current capabilities (a stream opened before the first report starts from `unknown`, which hides the items) and the items whose `rev` is newer than the last one sent, and nothing is sent when the `rev` was already sent. `GET /api/runs/:runId/activity` returns the same `AgentActivity` (`currentTask`, `tasks`, `subagents`, `background`, `capabilities`, `capReached`, `rev`); a capability with no stored state reads `unknown`. The project stream sends a `run` frame again when the agent note, the activity summary or `activityRev` changes. `apps/api/src/sse/sse.service.ts`, `packages/contracts/src/schemas/activity.ts`
- Each api replica holds one `LISTEN run_status` connection. The payload is only a hint: subscribers are keyed by (org, id) and re-read under `withOrg`, and nothing from the payload reaches a client. A 30 s tick (`SSE_SAFETY_TICK_MS`) and every reconnect resync all streams. The same tick re-runs the route's access check for every open run and project stream, for the caller and target it was opened with; a stream that no longer passes is closed, and a check that errors closes it too (fail closed). `apps/api/src/sse/sse.service.ts` `apps/api/src/sse/run-status-listener.ts`
- Setup-test streams poll the database every 1 s instead. `apps/api/src/setup/setup-test-stream.ts`
- The web uses native `EventSource` and patches TanStack Query caches. `apps/web/src/features/runs/useRunEvents.ts`

### Transcript

- The saved transcript shows what the agent's own CLI shows in its full transcript view, in that CLI's look: the prompts, the agent's text, each tool call with its result under it, the CLI's own notices, and each subagent's conversation under the call that started it.
- The wire line is `agentdesk: transcript <base64 JSON>`, at most 12,000 base64 characters, and must pass `TranscriptWireEntry`: `id` `^[A-Za-z0-9._:-]{1,128}$`, optional `at`, `kind` `user|agent|tool|result|notice`, `text` at most 8,000 UTF-8 bytes, `tool` only for `kind: tool`, optional `truncated`. `call` (on `tool` and `result`) ties a result to its call. `parent` is set on every entry of a subagent's thread and names the call that started it. Only a `result` may carry `failed`, `format: diff`, `moreLines` (lines not sent) and `note` (the line the CLI prints after the output, at most 200 characters). Anything else stays a plain line. `packages/contracts/src/schemas/transcript.ts`, `packages/core/src/kube/log-parser.ts`
- One adapter per agent CLI, `plugins/<id>-agent/runner/transcript.mjs` (claude, codex, opencode), reads the CLI's own session logs, the subagents' included, and keeps its offsets on the run volume. Hooks call it, and the entrypoint flushes it after `session started` (5 s) and at session end (15 s). `plugins/claude-agent/runner/transcript.mjs`, `plugins/codex-agent/runner/transcript.mjs`, `plugins/opencode-agent/runner/transcript.mjs`, `images/runner/entrypoint.sh`
- An adapter MUST skip what the person never saw (hidden reasoning, meta entries). What the CLI adds to the conversation by itself MUST never be a `user` entry: a finished background task is a `notice`, the output of a slash command or of a command the person ran is a `result`.
- Tool output MUST be sent only as far as the CLI's full view shows it: a tool that reads a file is what was read (`Read 6 lines`), never the file; one that edits it is its diff; a result of such a tool in a shape the adapter does not know is a fixed text. A result is at most 4,000 bytes in whole lines, and the rest is counted in `moreLines`; only a first line longer than that is cut inside. `plugins/claude-agent/runner/transcript.mjs`
- The worker redacts each entry's `text`, `tool` and `note` with the run's secrets and buffers it and inserts the buffered entries under `withOrg` into `run_transcript_entries` in batches (up to 500 rows per transaction, flushed after 250 ms, before any other log line and when the pass ends, so a large backlog is not stored one transaction per entry), unique on `(run_id, source_id)` so a reconnect or resume never duplicates. The main thread and the subagents' threads together each stop at 20,000 entries per run: one notice is stored in the main thread and later entries are dropped. Entries never go to `run_events`, SSE or workflow history. `apps/worker/src/activities/transcript-store.ts`
- `GET /api/runs/:runId/transcript` returns the main thread, paged by `before` and `limit` (1 to 500, default 200). `parent=<call id>` returns the thread that call started, under the same access check; `subagentEntries` on a call says how long that thread is (results not counted, they show as part of their call), and the web loads it when it is opened. `packages/contracts/src/schemas/transcript.ts`, `apps/api/src/runs/runs.service.ts`, `apps/web/src/features/runs/SubagentTranscript.tsx`
- The look is manifest data (`transcript`: the marks, how a tool call reads, lines or panels; [0105](0105-provider-plugins-and-connections.md)), so the web names no agent. An agent without it gets a neutral look. What a person, the agent or a subagent wrote is rendered as Markdown (unlike the CLIs, which print a prompt as typed); typed shell commands (`! `), the first line of a typed slash command (`/name`), tool calls, tool output and notices stay plain text; the lines after a slash command are Markdown. `packages/plugin-sdk/src/agent.ts`, `apps/web/src/components/TranscriptThread.tsx`
- The transcript is read-only. The final tmux scrollback is still saved, redacted, next to it. `images/runner/entrypoint.sh`

## Why

The terminal shows the real CLI and tmux keeps the session across reconnects, while Kubernetes access stays in the control plane. NOTIFY fans out across api replicas with no broker, and re-reading under `withOrg` keeps it tenant-safe. Transcripts from the CLI's own log survive a hard pod kill and need no extra process. The transcript keeps tool output because the CLI shows it and a run is hard to follow without it; the byte cap and redaction bound what is stored. Rejected: storing whole tool outputs; polling for run status; a reader pod to show a stopped run's files; a tail process in the pod.

## Consequences and known gaps

- The setup-test terminal route still exists, though the test pod is deleted as soon as its result is stored.
- One dedicated Postgres connection per api replica; notifications sent while it is down are covered only by the resync.
- `text/event-stream` must not be buffered by any proxy in front of the api; this is not verified in the repo.
- A shared terminal input rate limit is not built: the input limits (the unauthorized and pending byte caps, the `personInput` interval) are still held per api process; only the socket cap is shared. The setup-test event stream polls every 1 s and has no access recheck.
- Entries written after the last hook and before a hard kill reach Postgres only on the next resume.
- Transcript adapters depend on each CLI's undocumented session log format and a pinned CLI version.
- Redaction knows the run's secrets and the known secret shapes only. Any other sensitive value a command prints is stored as printed and readable with `run:read`, as it already is in the final scrollback.
- Entries saved before tool results existed have no results and no subagent threads. For an agent whose manifest says so (`oldTaggedText`), the web tells the automatic notices and slash commands among their `user` entries by the shape of the text. `apps/web/src/features/runs/transcript.ts`
- Codex encrypts the task it gives a subagent in its log, so a Codex subagent's thread starts without it.
- Not in this repo and not verified: an ingress read timeout that keeps WebSockets open.

## Related

[0103](0103-identity-sign-in-and-orgs.md), [0104](0104-access-control-rbac.md), [0107](0107-run-sandbox-and-secrets.md), [0108](0108-run-lifecycle.md), [0113](0113-build-ci-and-deployment.md).
