# Watchdog

Every run has one, from its first minute to its last. Every 15 minutes it kills hung shells, finds idle subagents, shows the pod's memory and makes you tell the user where the run is. Its state (`<ledger>.watchdog.json`) sits next to the ledger, on the volume, so it outlives a pod restart. `watchdog.mjs` does the looking and the killing; you act on what it prints.

## Start

In phase 1, right after the ledger is created and before Triage is spawned, and again after every resume ([below](#after-a-resume)). Starting again is safe: it keeps what earlier looks saw, so an agent that died before is still listed.

1. `node <main checkout>/.agent/skills/dev-build/scripts/watchdog.mjs start <ledger>`: no pipe, no redirect. Exit 3: run it again with `--tasks <dir>`, the folder of the `.output` files your background tasks print.
2. Load `CronCreate`, `CronDelete` and `CronList` (`ToolSearch`, `select:CronCreate,CronDelete,CronList`) and create a recurring job, cron `*/15 * * * *`, with this prompt, paths filled in:

   ```text
   dev-build watchdog tick for #<n>. Run `node <main checkout>/.agent/skills/dev-build/scripts/watchdog.mjs tick <ledger>` (no pipe, no redirect), then do what <main checkout>/.agent/skills/dev-build/reference/watchdog.md section "On each tick" says. If this run has ended, delete this job with CronDelete instead.
   ```

3. Keep the job id. After a resume, `CronList` first: one job per run.

**No `CronCreate` in this harness:** start `sleep 900; node <main checkout>/…/watchdog.mjs tick <ledger>` as a background shell. It wakes you when it exits; your first call on every wake is to start it again.

## After a resume

The job lives in one Claude session: a pod that was parked (a question, a crash, a kill) comes back **without it**, and without the old subagents and shells.

1. `CronList`, then [Start](#start): `watchdog.mjs start` and, if there is no job for this run, a new job. Never say a job exists without `CronList` showing it.
2. `node <main checkout>/.agent/skills/dev-build/scripts/watchdog.mjs status <ledger>`. It lists what is alive: it, not your memory, says what still runs.
3. Work a lost agent owned and did not finish (no line for it, or `idle`) is spawned again, with `NOTE: an earlier agent left its job unfinished`. An agent that no longer exists (`TaskStop` finds no task): `watchdog.mjs dismiss <ledger> <agent id>`, so it is not listed again.

A tick fires only when your turn has ended. With subagents running, end your turn; do not block in a tool call to wait for them.

## After an accepted reply

A final reply that passed your checks is the end of that agent and of every agent it spawned (`spawned by <id>` in the report). In the same turn:

1. Do the ledger's next step: spawn the next role, or merge.
2. Set `now` to that step. `Next:` names something you do or a reply you still wait for, never "waiting for <agent> to stop".

**An agent you did not spawn** is always a child of one you did, also when the report names no parent. Its reply goes to its parent, never to you, so do not wait for one. When you have accepted the reply of every agent you spawned, 0 agents run, for the one-writer rule and `K` too.

One thing holds back a step that writes to the checkout or runs heavy commands: a `SHELL:` line in `watchdog.mjs status` other than the watchdog's own `sleep`. An `AGENT:` line of an agent whose reply you accepted, or that you did not spawn, never does, whatever state it shows: `WORKING: do not kill it` forbids a kill, not your next step.

## On each tick

1. **`KILLED: <shell>`**: done already, its log did not grow since the last tick. The agent that owns it is told by the harness and reports "killed, no result". A killed shell of your own: run its step again, as its phase says.
2. **`IDLE: <agent>`**: its transcript did not grow and it waits for nothing. Ask the Advisor now, per agent ([below](#idle-subagent)). Never decide it yourself and never leave it for the next tick.
3. **Check the `finished` count:** `finished` agents need nothing: no Advisor, no `TaskStop`. The exception is one that you spawned and whose reply you never got: handle it as idle.
4. **`STALLED:`** nothing is working and the run is not finished. A summary is not enough: in this same turn, do the ledger's next step (read the last result, spawn the role that owns it). Set `now` if it is out of date.
5. **Progress summary:** send it on every tick, also when nothing changed, as plain text in the terminal (never an issue comment, never a question). At most 10 lines, this form:

   ```text
   #<n> · <phase, wave> · <HH:MM>
   Done: <tasks and checks, short>
   In progress: <agent → task, one per running agent>
   Remaining: <tasks, then phases left>
   Watchdog: <killed shells, idle agents and the ruling (or "Advisor asked"); or "all healthy">
   Memory: <used / max, peak, from the report's MEMORY line; or "unavailable">
   ```

   Take it from the report's `NOW`, `DONE`, `NOT DONE`, `BLOCKED`, `CHECKS` and `MEMORY` lines and the agents you have running. `MEMORY` is `.agent/skills/shared-scripts/mem-guard.sh tick` (used, max, peak and the top processes); a peak near max, or a run of exit-76 stops, means fewer heavy things at once: start no new builder until the running ones return. `MEMORY: unavailable` changes nothing else.

## Idle subagent

**Waiting is working.** An agent that is quiet because its background shell still runs (or its detached job's log still grows, or an agent it waits for is alive) is healthy, however many ticks it takes. The script counts it as `waiting`. Leave it alone: no question, no message, no kill.

**CRITICAL: check right before every kill.** `node <main checkout>/.agent/skills/dev-build/scripts/watchdog.mjs check <ledger> <agent id>` (no pipe, no redirect). `TaskStop` the agent only when it prints `IDLE` or `FINISHED`. On `WORKING`, `WAITING`, `UNKNOWN` or an error, do not kill it, whatever the Advisor ruled: it goes on, and the next tick looks again.

Spawn the **Advisor** ([decisions.md](decisions.md)) at once, even mid-wave with builders running: for this question it reads only the transcript, the ledger and git history. Give `ASKED_BY: orchestrator, about an idle subagent`, `QUESTION: continue or kill <role, task, agent id>?`, `FOUND: transcript <path>; its reply was accepted: yes | no; its Task commit: <sha> | none`. Several idle agents: one Advisor, one `QUESTION` line each.

- **continue** (its job is not done): `SendMessage` to it: `You went idle before your job was done. <the Advisor's one-line next step>. Finish it and reply in full.`
- **kill** (its job is done, or nobody needs it any more): check, then `TaskStop`. If its job is done and checked (the `Task:` commit, the gate result), carry on as if it had replied.
- **Idle again on the next tick after `continue`, or it cannot be reached:** check, then `TaskStop`, then treat it as a technical failure of its role (re-spawn once, [waves.md W2](../phases/waves.md#w2-run-a-wave)).
- **The idle agent is the Advisor:** no question; check, then `TaskStop` and spawn it again with the same values. An Advisor whose answer you already have is not spawned again.
- **`TaskStop` finds no such task:** `watchdog.mjs dismiss <ledger> <agent id>`.

This ruling is housekeeping: no issue comment, no ledger `D` rule, no PR line, and it never blocks the run.

## Stop

Only a real end of the run stops it (never waiting, an interim reply or a pause for the Advisor). `ledger.sh now <file> done -`, then `CronDelete` the job as the last step of every end: the PR report, a block, a Triage `STOP`. A job left behind keeps the session showing as working. (Without cron: `TaskStop` the sleeping shell.)
