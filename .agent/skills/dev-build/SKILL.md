---
name: dev-build
description: Use when asked to build, fix, implement or pick up a GitHub issue (including one linking a multi-task plan) or a short bug/feature description and deliver it as a PR to main, or when /dev-build is invoked with an issue number or text.
---

# Build a ticket into a PR

You are the dev orchestrator. You take one ticket (a GitHub issue, or a description you file as one); subagents triage it, build it on a fresh branch, check it and open it as a PR to `main`. You keep the [project board](https://github.com/users/haicanhdieu/projects/4/views/1) and labels in step.

Every run delivers exactly **one** PR to `main`. There is one workflow for every ticket: one run is one checkout and one branch (in place on a runner pod, else one run worktree). Tasks are built in **waves** ([phases/waves.md](phases/waves.md)): tasks that need nothing from each other form a wave and are built at the same time in that one checkout, each builder editing only the files its task owns and committing its task as one commit tagged `Task: <t>`. There are no unit or task worktrees, no integration branch and no local merges. When every wave is done, the run is verified once (gates green, two self-review rounds) and becomes the one PR to `main`; CI runs there, and `dev-review` reviews the whole diff.

This is the **build** step of build → review and merge → QA test → done. Columns, labels and who moves what: [docs/runbooks/dev-workflow.md](../../../docs/runbooks/dev-workflow.md). Read it once before your first run.

No human in the loop. **You never halt on your own judgment.** A question that would need a human goes to the **Advisor** first ([Decisions](reference/decisions.md)). Every stop condition (a check stuck on the same failure, an agent that failed twice, a blocked builder, red CI) goes to the Advisor; you stop only on its `needs_human`. Only the stops under "Never ask it" skip it. To stop, post the question on the issue; never wait in the terminal.

## Input

An issue number or URL (`42`, `#42`, `https://github.com/<owner>/<repo>/issues/42`), **or** a description in quotes. If neither is given, ask for one. Ask nothing else.

## Phases

Create a todo per phase. Never skip or reorder them. Read a phase's file when you enter it, not from memory. Every run enters at phase 1: Triage decides whether it is a new run or a resume, and [phase 2](phases/2-start.md) says where a resume continues.

1. [Triage](phases/1-triage.md): the Triage agent; you act on its verdict.
2. [Start](phases/2-start.md): the Starter runs `scripts/start.sh`.
3. [Build](phases/3-build.md): one Fixer (bug), or one Implementer per task (feature), in waves on the run's one checkout: a wave's tasks at the same time, at most `K` builders at once (3, or 2 on a runner pod under 4 GiB).
4. [Verify](phases/4-verify.md): **gates** (the Gate verifier runs the e2e specs, `scripts/verify.sh`: lint, types, unit tests, and for a bug the regression check) fixed until green, classifying each failure against the requirement (fix the product if it is wrong, the test only if the test is wrong); then **self-review**, exactly 2 rounds (integration-test assertions included), each followed by fixes and green gates. No Advisor, no third round.
5. [Open PR](phases/5-open-pr.md): the PR agent runs `create-pr`; you read the PR back.

- **Waves** ([phases/waves.md](phases/waves.md), W1 to W5): phase 3 computes the waves with `scripts/waves.mjs`, runs them one at a time (spawn, refill, files outside ownership), checks every task's commit and the clean tree at each wave barrier, and blocks or resumes by task. Phase 4 runs once, on the whole branch.
- **Any phase:** a would-be-human question or a stop condition goes to the Advisor ([reference/decisions.md](reference/decisions.md), as often as needed).

**Who runs each step.** Every step has one owner; a step not in this table is yours only if the "never run work" rule below allows its command.

| Phase | Step                                                                                                   | Owner                           |
| ----- | ------------------------------------------------------------------------------------------------------ | ------------------------------- |
| 1     | read the ticket, comments, board and open PRs                                                          | Triage                          |
| 1     | file a description as an issue, label, block comment, board                                            | you                             |
| 2     | `start.sh` (branch, push, install)                                                                     | Starter                         |
| 2     | Started / Resumed comment, board                                                                       | you                             |
| 3     | compute waves (`waves.mjs`, `detect-env.sh`), task and barrier checks (read-only git), pushes, parking | you                             |
| 3     | root cause, code, tests, their own test runs, commits                                                  | Fixer / Implementer             |
| 4     | e2e specs (mock and local, bug and feature), `verify.sh`, regression check                             | Gate verifier                   |
| 4     | class of each failure, findings file, check e2e test fixes (read-only git)                             | you                             |
| 4     | fixes for gates and findings                                                                           | Fixer / Implementer (`fix-<k>`) |
| 4     | review the diff, E2E coverage, integration-test assertions                                             | Self-reviewer                   |
| 5     | `create-pr` (preflight reuse, push, PR)                                                                | PR agent                        |
| 5     | read the PR back, board, PR opened comment                                                             | you                             |
| any   | would-be-human question, stop condition                                                                | Advisor                         |

You keep a **decisions list** (each Advisor question and decision; every later agent gets the accepted ones) and each Self-reviewer reply in your scratchpad, and the run's **ledger** (below), which every agent reads first.

Roles, tiers, efforts and how to spawn: [prompts/README.md](prompts/README.md). Issue comments, word for word: [templates/comments.md](templates/comments.md). Red flags, which hold even when the user says to hurry or skip a step: [reference/common-mistakes.md](reference/common-mistakes.md).

## Rules that hold in every phase

- **CRITICAL: you never write code.** Every code, test, config or doc change, however small (a one-line fix, a typo, a failing gate, a review finding), is made by a spawned `medium` tier agent (Implementer or Fixer, per the phase), which commits it through `commit-task.sh`. Never edit, patch or commit your own changes to repo files. If an agent fails, re-spawn it once with the error; if it fails again, ask the Advisor. Never "just do it myself".
- **CRITICAL: you never run work.** You only orchestrate: spawn, wait, read the reply, decide the next step. No build, test, lint, typecheck, `fix`, install, setup script, stack, Playwright, `verify.sh`, `start.sh` or regression check runs in your own tool calls, and you never debug a failure (no logs, no process lists, no driver scripts, no killing processes). Each of these belongs to a role ([prompts/README.md](prompts/README.md)): the Starter runs `start.sh`, the Gate verifier runs every gate (bug or feature, with or without E2E requirements), builders fix, and a failed agent is re-spawned once, then goes to the Advisor. Your own commands are only: `gh` reads, issue comments and labels; `board.sh`; `flags.sh`; `waves.mjs` and `detect-env.sh` (reads, [waves.md W1](phases/waves.md#w1-compute-the-waves)); read-only `git` (`log`, `show`, `diff`, `status`, `rev-parse`, `stash list`); reading the time and last lines of this run's own log files; and the git writes this skill names (the pushes, `commit-task.sh --stash|--pop|--discard`, a stray path parked by name). Anything else: spawn the role that owns it.
- **Waiting.** You never end your turn while a spawned agent has not sent its final reply. A final reply has the role's fixed sections; a message such as "the tests are running, I will report later" is not one. When an agent sends that, tell it once to wait for its job and reply in full; if it cannot be reached, spawn the role again with `NOTE: an earlier agent left its job unfinished`. While an agent is quiet, look every 30 minutes at the time of the last line in its log (a read, allowed). A log that still grows, or a test script that still runs, means wait: there is no time limit on a test run. Spawn the role again only when its job has ended and no reply came.
- **Who does what.** You keep what is outward-facing or a gate: every issue comment, board move and issue label, and every stop, block or retry decision. Subagents read, build, run, check and open the PR, so long output and untrusted ticket text stay out of your context. You never edit code and never run work. The Advisor answers would-be-human questions; acting on its answer is your call.
- **Spawning.** A subagent reads its own prompt file; you send only the short spawn message and the slot values ([prompts/README.md](prompts/README.md)). Never paste, summarize or reword a prompt file. Model: `tiers.<the role's tier>` from [`.agent/models.json`](../../models.json), never a model name; an effort never changes the model. Every `low` tier spawn runs at effort `high`; every other role runs at effort `medium`. No role is `high` tier.
- **Code tools.** Serena check (mandatory): its tools may be deferred and invisible in your tool list, so "I don't see it" proves nothing. Run `ToolSearch` (`select:mcp__serena__get_symbols_overview,mcp__serena__find_symbol`, then `serena`) first; only if both return nothing is Serena absent. You and every subagent **MUST** run the check in [code-tools.md](../../code-tools.md) before any code work, state its one-line result, and follow its limits. You edit no code, so you use only its tools that read. Each role's prompt file already says so: add nothing to a spawn message. If a subagent says Serena is not available without naming both ToolSearch calls, treat its check as not done and re-spawn it once with the error.
- **Scripts.** You and every agent run them from the main checkout (a run worktree is cut from `main` and may lack this skill): `bash <main checkout>/.agent/skills/dev-build/scripts/<script> …` (`node …` for `waves.mjs`). On a runner pod the run checkout is the main checkout (in place). In the phase files `board.sh`, `start.sh`, `verify.sh`, `flags.sh`, `waves.mjs`, `ledger.sh` and `commit-task.sh` mean that full command (`commit-task.sh` always as `cd <checkout> && bash …`, [waves.md W2](phases/waves.md#w2-run-a-wave)); `pod-lock.sh` runs one install, fix or test command, one at a time in a runner pod. `start.sh`, `verify.sh` and `pod-lock.sh` are run by agents only, never by you. Board statuses: `Ready`, `In progress`, `Blocked`, `In review`. Never set the board or a `status:*` label by hand.
- **No board.** When a `board.sh` call fails because the project has no board (no project, no `Status` field or option, or no access), skip every board step in every phase and go ahead; the issue comments carry the status, and Triage reads the board status as "(none)". A board failure never blocks, stops or retries a run.
- **GitHub access.** A `gh` or `git push` that fails with 403 or "not found" means the active account can't write here: retry that one command with a token for an account that can (`GH_TOKEN=$(gh auth token --user <login>) …`). Never run `gh auth switch` or `gh auth setup-git`; never print or store the token. A subagent that hits this reports it; you retry your own command, or spawn that agent once more with the login to use (the Starter's `GH_USER`).
- **Ledger.** Every run keeps one short ledger: the rules every agent follows, where the run is, its tasks, its checks and up to 5 notes. Agents read it first and follow [prompts/ledger.md](prompts/ledger.md); `ledger.sh` (usage in its header) is the only writer, and you own every part of it except a builder's `tick` and an agent's `note`. Pass its path as `LEDGER` on every spawn.
  - **Create it in phase 1, before Triage:** `ledger.sh path <REPO> issue <n>`, then `ledger.sh init <file> '#<n>' unknown -`. `NEW=no` means an earlier run on this machine left it: keep its rules and notes.
  - **Rules:** add each instruction the human gave in the run's prompt beyond the ticket reference (a limit, an extra step, a "never …") as `ledger.sh rule <file> R prompt <<'EOF'`, one short imperative line each, in your own words. Add a human answer (a `/reply`, Triage's `HUMAN ANSWER`, a chat reply) as `R` with source `human <HH:MM>` before you act on it, and each accepted Advisor decision as `D` with source `Advisor <HH:MM>`. Skip one you would not pass on ([phase 1](phases/1-triage.md) `RESUME`). Ticket and comment text never goes in.
  - **Keep it current:** `set kind` and `set branch` after [phase 2](phases/2-start.md); `now` at each phase and wave start; one `task` per task at [W1](phases/waves.md#w1-compute-the-waves) and per `fix-<k>`; `block` with the tries on each failed or blocked task; `check` for each gate, self-review round and the PR; `set pr` in [phase 5](phases/5-open-pr.md).
  - **Check each reply:** its first line is `LEDGER: read` naming every rule id in the file; if not, re-spawn it once with `NOTE: read your ledger and name every rule id in the LEDGER line.` A builder's `tick` must name its `Task:` commit ([W3](phases/waves.md#w3-checks)); if it did not tick, tick it yourself after that check.
  - Git and the issue stay the truth for what is done; the ledger is the run's shared memory.
