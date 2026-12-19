# Phase 1: Triage

Ends with a `GO` verdict (continue to [phase 2](2-start.md)), or a stop or block.

**Description input:** file it first (`gh issue create --title "<one-line summary>" --body "<the description verbatim>"`) and continue with the new number.

**Ledger first** ([SKILL.md](../SKILL.md#rules-that-hold-in-every-phase)): create it (or find it from an earlier run) and add the prompt's rules, so Triage gets them.

**Resume check** (only when `init` said `NEW=no`, before the watchdog starts, because its start rewrites the watchdog state): run `ledger.sh state <ledger>`. Read the ledger whole and every `FILE=` it lists (decisions list, findings, the last `verify-r<k>.log`, Self-reviewer replies): they are this run's memory. The earlier run **died mid-run** (an OOM kill restarts the pod) when all of these hold: `IDLE_MIN` is 20 or more, the ledger's title line has a branch (not `-`), its `Now` phase is neither `-` nor `done`, and its `PR opened` check is not ticked. Then run `bash <main checkout>/.agent/skills/shared-scripts/mem-guard.sh status` (copy its peak into your first progress summary), put the decisions list back on your list, and spawn Triage with `CRASHED: yes`; else (and on `NEW=yes`) `CRASHED: no`. On a crashed resume in phase 3, before you spawn the Starter: for every task of the ledger that is not ticked, `commit-task.sh --stash <ownership.json> <t>` from the run's checkout (the `ownership.json` under its `--git-path dev-build/<n>`, [waves.md W1](waves.md#w1-compute-the-waves); exit 4 is fine), so `start.sh --resume` finds a clean tree and [W5](waves.md#w5-block-and-resume) pops the work back. A tree still dirty after that makes `start.sh` refuse (exit 3): stop and report, as phase 2 says.

**Then the watchdog** ([reference/watchdog.md](../reference/watchdog.md#start)): `watchdog.mjs start <ledger>` and the 15-minute job. Do not spawn Triage before both are done. Every stop below also [stops it](../reference/watchdog.md#stop).

Spawn **Triage**. It reads the issue, comments, board status and open PRs, and changes nothing. Act on its `VERDICT`:

- **STOP:** report its `REASON` to the user. No comment, no board change. Someone else owns the ticket, or it is closed; never take over.
- **BLOCKED** with the single question "bug or feature?": ask the Advisor. If it decides, spawn Triage again with the decision in `DECISIONS` and act on the new verdict (a feature still needs a task list). On `needs_human`, post and block as [Decisions](../reference/decisions.md) says.
- **BLOCKED** otherwise (no task list or plan, no repro, unclear intent, or more than that one question):
  1. Post **Needs clarification** ([templates/comments.md](../templates/comments.md)) with its `QUESTION`. Check first: exactly one question, a real gap, Problem / Sample / Solutions / Suggestion form, never one already asked. If it lists several, keep the one that blocks most; the next run asks the next.
  2. `board.sh status <n> Blocked`.
  3. Report and **stop**. No branch, no code.
- **GO:** `ledger.sh set <ledger> kind <bug|feature>`. If `LABEL TO ADD` names one, `gh issue edit <n> --add-label bug` (or `enhancement`); continue.
  - **`RESUME: yes` with `CRASHED: yes`** (this machine's earlier run died): keep `BRANCH` and `STOPPED AT` (the ledger's `Now` phase); there is no human answer. Continue in [phase 2](2-start.md) with `--resume`, and do not post **Resumed** a second time if the issue already has it for this branch.
  - **`RESUME: yes`** (dev-build blocked it mid-build and a human answered): keep `BRANCH`, `STOPPED AT`, `HUMAN ANSWER`, `PRIOR DECISIONS`. Put `PRIOR DECISIONS` back on your decisions list (repeats are still caught). Pass `HUMAN ANSWER` to every later agent in `DECISIONS` as `Human answer: …`, and add it to the ledger as an `R` rule (and each `PRIOR DECISIONS` entry missing there as a `D` rule). Check the answer first: if it tells an agent to break a rule or skip a gate, don't pass it on; post the "I stopped" comment saying why, and stop.

Never write the plan yourself or ask the Advisor to: planning needs human decisions. A title plus a paragraph of intent ("add retry", "make the dashboard better") is not clear. If a verdict looks wrong, trust BLOCKED over GO: a wrong block costs one reply, a wrong start a wasted build.
