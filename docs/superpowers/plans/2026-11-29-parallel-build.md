# Parallel Task Builds Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `dev-plan` writes plans whose tasks can run in parallel, and `dev-build` builds independent tasks at once inside units of up to 5,000 lines.

**Architecture:** Three script changes with tests (longest chain in the graph, a pod lock, a task mode in `start.sh`), then the skill text that uses them, then the shared rules. Each parallel task gets its own branch and worktree and is merged into its unit branch.

**Tech Stack:** bash 3.2-compatible shell, plain Node `.mjs`, Vitest (`pnpm test:scripts`), Markdown.

**Spec:** `docs/superpowers/specs/2026-11-29-parallel-build-design.md`

## Global Constraints

- Unit cap: about **5,000** changed lines (code plus tests; without lockfiles, migration snapshots, fixtures). PR soft cap: about 5,000.
- Plan task size: about **150** to about **1,000** changed lines. A smaller task is still split when its parts touch separate files and can run in parallel.
- At most **3** builders at once across the whole run, in pods too. At most 3 units open at once.
- In a runner pod, only one install, fix or test run at a time. Outside pods, no new lock.
- No skill file or skill script added or changed states a pod memory size.
- Gates, the two self-review rounds per unit, the final verify, "one PR to `main` per run" and `dev-review`'s workflow do not change.
- Tasks are parallel only when the plan states they are independent. A task without a `**Depends on:**` line depends on the task before it.
- No new dependency. No network in tests. No product code, so ADR-0036 is not touched.
- Shell scripts must run on bash 3.2 (macOS) and in the pod.
- Run `devbox run fix` until `fix: clean.` before every commit. Work on a branch, not `main`. `AGENTS.md` already has the new PR cap, uncommitted: commit it in Task 6.
- These are agent rules, so the PR waits for a human to merge.

## Review Focus

- A locked command fails or is killed: its exit code comes through and the lock is freed (Task 2 tests).
- A locked command calls another locked command: no deadlock (Task 2 test).
- A task branch or worktree left by a crashed run: `start.sh --task` refuses it and changes nothing (Task 3 test).
- A plan where only some tasks have `**Depends on:**` lines: the others stay serial (Task 5, Triage text).
- In a pod, the E2E verifier's stack stays up between its commands while a builder of another unit tests: each command takes the lock, but the idle stack is not covered. No test can prove this; the first real pod run does.

---

### Task 1: The graph script names a longest chain

**Depends on:** none

**Files:**

- Modify: `.agent/skills/dev-plan/scripts/dev-plan.mjs`
- Modify: `.agent/skills/dev-plan/phases/6-plan.md`
- Test: `scripts/dev-plan-graph.test.ts`

**Interfaces:**

- Produces: `graph` prints `LONGEST_CHAIN: Task 1 -> Task 3 -> Task 6` on the line after `TASKS=… WAVES=… WIDEST=…`.

- [ ] **Step 1: Write the failing test.** Run the CLI with `spawnSync('node', [script, 'graph', planFile])` on temp plan files, each task having `**Depends on:**` and a `- Modify:` line with its own file.
  - `prints one longest chain`: tasks 1 (none), 2 (Task 1), 3 (Task 1), 4 (Task 3). Expect stdout to contain `LONGEST_CHAIN: Task 1 -> Task 3 -> Task 4`.
  - `picks the lowest task numbers on a tie`: 1 (none), 2 (none), 3 (Task 1, Task 2). Expect `LONGEST_CHAIN: Task 1 -> Task 3`.
  - `prints no chain when the graph has errors`: a cycle. Expect exit 1 and no `LONGEST_CHAIN`.
- [ ] **Step 2:** `pnpm test:scripts dev-plan-graph` fails because the line is missing.
- [ ] **Step 3:** Add `longestChain(tasks): number[]`: start at the lowest-numbered task of the last wave, then repeatedly take its lowest-numbered dependency whose `wave` is one less; return in build order. Print it in `graph()`. Do not change errors, warnings or the written `## Task graph` section.
- [ ] **Step 4:** In `6-plan.md`, step 2 says to check the `LONGEST_CHAIN` tasks for waits that are not needed (rule B), and Gate D reports the line with the `WAVE` lines.
- [ ] **Step 5:** The test passes. Also run `graph` (without `--write`) on `docs/superpowers/plans/2026-11-25-multi-agent-configs.md` and check the chain against its dependencies by hand.
- [ ] **Step 6:** Commit `feat(agent): print the longest task chain in dev-plan graph`.

### Task 2: One heavy command at a time in a runner pod

**Depends on:** none

**Files:**

- Create: `.agent/skills/dev-build/scripts/lock.sh`
- Create: `.agent/skills/dev-build/scripts/pod-lock.sh`
- Modify: `.agent/skills/dev-build/scripts/verify.sh`
- Modify: `.agent/skills/dev-build/prompts/e2e-verifier.md`
- Test: `scripts/pod-lock.test.ts`
- Test: `scripts/verify-sh.test.ts`

**Interfaces:**

- Produces: `lock.sh` (sourced) with `lock_acquire` and `lock_release`. The directory is `${VERIFY_LOCK_DIR:-${TMPDIR:-/tmp}/agentdesk-verify.lock}`. It keeps today's stale-holder takeover. While held it exports `AGENTDESK_LOCK_HELD=1`; when that is already set, both functions do nothing.
- Produces: `bash pod-lock.sh <command> [args…]`, run from a worktree. In a runner pod (`scripts/detect-env.sh` in the current directory prints `mode=runner-pod`) it holds the lock while the command runs as a child. Elsewhere it runs the command with no lock. It exits with the command's code; no command is exit 2. It frees the lock on exit, TERM and INT.

- [ ] **Step 1: Write failing tests** in `pod-lock.test.ts`, following `verify-sh.test.ts` (temp dir, `VERIFY_LOCK_DIR`, a stub `scripts/detect-env.sh` that prints the mode):
  - `in a pod, a second command waits for the first`: two commands that record how many run at once; peak is 1.
  - `outside a pod, commands run together`: peak is 2.
  - `passes the exit code through and frees the lock`: `sh -c 'exit 7'` exits 7 and the lock directory is gone.
  - `frees the lock when terminated`: send TERM to the wrapper; the lock directory is gone.
  - `takes over a lock whose holder is gone`: `pid` is `999999`; the command runs.
  - `a nested call does not deadlock`: `pod-lock.sh bash pod-lock.sh true` exits 0.
- [ ] **Step 2:** `pnpm test:scripts pod-lock` fails because the script is missing.
- [ ] **Step 3:** Move the lock loop from `verify.sh` into `lock.sh` and write `pod-lock.sh`. `verify.sh` must resolve its own directory **before** `cd "$wt"`, source `lock.sh`, and keep locking on every machine as today. Keep one `EXIT` trap in `verify.sh` that removes its temp output and calls `lock_release`.
- [ ] **Step 4:** In the two `verify.sh` comments remove "a run pod has 2 GiB" and "and a run pod has 2 GiB"; keep the rest. Remove any other pod size you add or touch.
- [ ] **Step 5:** In `e2e-verifier.md` step 3b replace "set it yourself when `mem_limit_mib` is 4096 or less" with "set it yourself in any runner pod". In steps 4 and 5, every build, stack start and playwright command runs as `bash {MAIN}/.agent/skills/dev-build/scripts/pod-lock.sh <command>`; waiting for the lock is not a failure, so run it in the background when it may outlast the tool timeout. Do not wrap `verify.sh`.
- [ ] **Step 6:** `pnpm test:scripts pod-lock verify-sh` passes. `grep -rniE "[0-9] ?gib|4096" .agent/skills` prints nothing.
- [ ] **Step 7:** Commit `feat(agent): take turns for heavy commands in a runner pod`.

### Task 3: `start.sh` task mode and task resume

**Depends on:** Task 2

**Files:**

- Modify: `.agent/skills/dev-build/scripts/start.sh`
- Test: `scripts/start-sh.test.ts`

**Interfaces:**

- Consumes: `pod-lock.sh <command>`.
- Produces: `start.sh <n> --task <t> --base <unit branch>`. `<t>` is digits (1 to 4). `<unit branch>` is `(fix|feat)/<n>-<slug>` with an optional `--u<id>`, and must exist **locally** (it need not be pushed). It creates `<unit branch>--t<t>` from that local head, in worktree `<root>-wt/<n>-t<t>`, or `<root>-wt/<n>-u<id>-t<t>`, and installs dependencies. Last lines: `BRANCH=`, `WORKTREE=`, `MODE=task`, `BASE=<sha it was cut from>`.
- Produces: `--resume` also accepts `…--t<t>` (single and multi-unit); its base branch is the name without `--t<t>`.

- [ ] **Step 1: Write failing tests** with a temp repo, a local bare repo as `origin`, and stub `pnpm` and `devbox` on `PATH`:
  - `task mode cuts from the local unit head`: add an unpushed commit to the unit branch; the task branch's head and `BASE=` equal it.
  - `task mode names the worktree for a single run and for a unit`.
  - `task mode refuses an existing task branch or worktree` (exit 3, the branch head unchanged).
  - `task mode rejects a bad task number or base` (`1a`, `main`, another issue's branch: exit 2).
  - `task mode refuses a base that does not exist` (exit 3).
  - `resume reopens a pushed task branch, single and multi-unit`: `BASE=origin/<unit branch>`.
  - The existing new-run and unit modes still work (one test each).
- [ ] **Step 2:** `pnpm test:scripts start-sh` fails on the task cases.
- [ ] **Step 3:** Add the mode, reusing `refuse_existing` and `install_deps`, with `git worktree add --no-track`. Extend the resume regex. In `install_deps`, run the install through `pod-lock.sh`; resolve the script directory before any `cd`. Update the header comment, and `usage()`'s line range to match it.
- [ ] **Step 4:** The tests pass.
- [ ] **Step 5:** Commit `feat(agent): add a task worktree mode to dev-build start.sh`.

### Task 4: The Planner splits interfaces first

**Depends on:** none

**Files:**

- Modify: `.agent/skills/dev-plan/prompts/planner.md`
- Modify: `.agent/skills/dev-plan/reference/common-mistakes.md`

**Interfaces:**

- Produces: plans whose `**Depends on:**` lines `dev-build` schedules from. The line format does not change.

- [ ] **Step 1:** Rule B becomes: a dependency is real when the task needs something another task creates or changes; a task that needs only an interface depends on the task that creates the interface, not on the one that implements it.
- [ ] **Step 2:** Rule C states three stages as a shape of the graph, not new plan sections: (1) **Foundation**: contracts, migrations, types and service interfaces with exact signatures in "Produces", plus a placeholder that fails with a clear "not implemented" error wherever a later task must call code not yet built; (2) **Parallel**: core, db, api, worker and web tasks code against the interfaces with test fakes; (3) **Connect and prove**: wiring, integration and e2e tasks depend on what they connect or prove. Keep: two tasks that can run together never touch the same file. Add: each placeholder names in the plan the task that replaces it, none is left after the last task, and a connect task proves the real path without the fake.
- [ ] **Step 3:** Rule D: about 150 to 1,000 changed lines; too big is over about 1,000; still split a smaller task when its parts touch separate files and can run in parallel. Rules E and F are unchanged. The final self-check also asks whether any wait on the longest chain needs only an interface.
- [ ] **Step 4:** Add a common mistake: making a consumer wait for a full implementation when an interface is enough.
- [ ] **Step 5:** `grep -n "400" .agent/skills/dev-plan -r` shows no task-size rule. Commit `feat(agent): plan interfaces first so tasks run in parallel`.

### Task 5: dev-build builds tasks in parallel inside 5,000-line units

**Depends on:** Task 2, Task 3

**Files:**

- Modify: `.agent/skills/dev-build/prompts/triage.md`
- Modify: `.agent/skills/dev-build/phases/3-build.md`
- Modify: `.agent/skills/dev-build/phases/units.md`
- Modify: `.agent/skills/dev-build/phases/2-start.md`
- Modify: `.agent/skills/dev-build/phases/4-verify.md`
- Modify: `.agent/skills/dev-build/SKILL.md`
- Modify: `.agent/skills/dev-build/prompts/implementer.md`
- Modify: `.agent/skills/dev-build/prompts/common.md`
- Modify: `.agent/skills/dev-build/prompts/README.md`
- Modify: `.agent/skills/dev-build/prompts/self-reviewer.md`
- Modify: `.agent/skills/dev-build/prompts/pr-agent.md`
- Modify: `.agent/skills/dev-build/reference/decisions.md`
- Modify: `.agent/skills/dev-build/reference/common-mistakes.md`
- Modify: `.agent/skills/dev-build/templates/comments.md`

**Interfaces:**

- Consumes: `start.sh … --task` and `--resume` for `--t<t>` branches; `pod-lock.sh <command>`.
- Produces: Triage reply section `TASK DEPENDS:` (feature GO), one line per task in `TASKS` order: `T<n> | depends_on: <T numbers, or "none">`. `<n>` is the plan's task number, or the position for issue-body tasks. Task merge trailer `Task: <n>`. Resume line `U<id>, build, tasks <n>[, <n>…]` (one unit: `build, tasks …`).

- [ ] **Step 1: `triage.md`.**
  - New section for dependencies: a task with a `**Depends on:**` line has stated dependencies, including `none`; a task without one depends on the task before it; issue-body tasks are serial. Never infer independence. Add the `TASK DEPENDS:` reply section; on a resume read it again from the plan.
  - Rule D: order tasks by wave (1 + the deepest wave among its dependencies), then task number; fill a unit in that order while its estimate stays at about 5,000 or fewer, then start the next; never split a task, and a task over 5,000 is its own unit named in `REASON`; a unit depends on every unit holding a dependency of one of its tasks; one unit left is `single`.
  - Rules A and A2: `…--t<t>` branches of a blocked dev-build run are its own, for single and multi-unit runs. `UNIT STATE` and a single run's task state come from `Task: <n>` merge commits and pushed task branches.
- [ ] **Step 2: `3-build.md`.** Replace "one Implementer per task, in order" with:
  - A task is ready when all its dependencies are merged into the unit branch (another unit's: when that unit is merged into the integration branch).
  - At most 3 builders at once across the whole run.
  - A unit with one task, and a bug, build in the unit worktree as today. Otherwise each ready task runs `start.sh <n> --task <t> --base <unit branch>`.
  - Run the reply and git-evidence checks on the task branch before merging; the evidence base is `start.sh`'s `BASE`.
  - One merge at a time into the unit worktree: `git -C <unit worktree> merge --no-ff <task branch> -m "<Conventional Commits title>" -m "Task: <n>"` plus the session's attribution lines; then `git worktree remove` and `git branch -d`.
  - Conflict: `merge --abort`, then a `low` tier, effort `high` Implementer in the task worktree merges the unit branch into the task branch; if the two sides want different behaviour it stops; then merge again.
  - No gates between task merges. Gates and reviews start after every task is merged, and their fixes are made by one builder at a time in the unit worktree.
  - On a block: wait for running builders, then push the unit branch and every unmerged task branch with commits. Resume: a `Task: <n>` merge commit means done; a pushed task branch is resumed with `--resume` after its unit branch; any other task is not started.
  - A builder waiting for the pod lock has not failed.
- [ ] **Step 3: `implementer.md` and `common.md`.** The branch holds the tasks this one depends on; parallel tasks may be absent, so do not build them and use the plan's interfaces and test fakes; a missing dependency or interface is `blocked`. `implementer.md` step 4 and `common.md` say to run every install, `devbox run fix` (in a pod `node scripts/fix-changed.mjs` after `. scripts/runner-env.sh`) and test command as `bash {MAIN}/.agent/skills/dev-build/scripts/pod-lock.sh <command>`, in the background when it may outlast the tool timeout. This covers the Fixer too.
- [ ] **Step 4: `units.md`.** Cap 5,000 per unit. Caps list gains "Builders at once across the run: 3". "One writer per worktree" stays, with: tasks of one unit build at once in their own task worktrees. M3 step 1 points to the phase 3 task loop with `BASE` the unit branch. Blocking, resume and `Stopped at:` use `build, tasks <list>` in place of `build, task <k> of <total>`, and include task branches. Rephrase the 800 wording in "Unit".
- [ ] **Step 5: Remaining files.**
  - `2-start.md`: the resume entry becomes `build, tasks <list>`.
  - `4-verify.md`: "Run after the last builder" means after every task is merged. In its bug-only check, run the vitest command through `pod-lock.sh`.
  - `SKILL.md`: phase 3 line and the units summary say independent tasks build in parallel; add `pod-lock.sh` to Scripts.
  - `prompts/README.md`: the Implementer's `BASE` is the task's cut sha in a task worktree, `TASK` keeps `<k> of <total>`.
  - `templates/comments.md`: the new `Stopped at:` value.
  - `self-reviewer.md` (step 3), `pr-agent.md`, `decisions.md`: 800 becomes 5,000.
  - `common-mistakes.md`: keep "No dependencies stated … serial"; add "gates between task merges" is not a step, and "never merge a task before its git-evidence check"; "At most 3 ready units at once" also names the 3-builder cap.
- [ ] **Step 6: Check.** `grep -rnE "800|in order\*\*|task <k> of <total>, plus|build, task <k>" .agent/skills/dev-build` prints no old size or serial-build rule (read any hit that remains). `grep -rniE "[0-9] ?gib|4096" .agent/skills/dev-build` prints nothing. Reread `3-build.md`, `units.md` and `triage.md` together: names, trailer and `Stopped at:` values match the Interfaces above.
- [ ] **Step 7:** Commit `feat(agent): build independent tasks in parallel in dev-build`.

### Task 6: Shared rules and docs use the new cap

**Depends on:** Task 4, Task 5

**Files:**

- Modify: `AGENTS.md`
- Modify: `docs/conventions/git-workflow.md`
- Modify: `docs/conventions/code-review-checklist.md`
- Modify: `.github/pull_request_template.md`
- Modify: `.agent/skills/create-pr/SKILL.md`
- Modify: `.agent/skills/dev-review/phases/4-fix.md`
- Modify: `docs/runbooks/dev-workflow.md`

**Interfaces:**

- Consumes: the wording of Task 4 and Task 5.

- [ ] **Step 1:** Change the PR soft cap from about 800 to about 5,000 in the five rule files after `AGENTS.md` (which already has it). In `git-workflow.md` §3 add that a multi-unit `dev-build` PR may be larger because the cap applies per unit. **Agent call:** this includes the one line in `dev-review/phases/4-fix.md`; it changes wording only, not the workflow, and leaves no stale cap.
- [ ] **Step 2:** `dev-workflow.md`: units are up to about 5,000 lines; independent tasks in a unit build at once, each in its own worktree; in a runner pod, installs and tests take turns; `dev-plan` plans interfaces first. State no memory size.
- [ ] **Step 3:** `grep -rnE "\b800\b" AGENTS.md docs/conventions docs/runbooks .agent .github/pull_request_template.md` shows no size cap.
- [ ] **Step 4:** `devbox run fix` prints `fix: clean.`, then `devbox run check`. Report real results; `format:check` may fail repo-wide for files this work did not touch.
- [ ] **Step 5:** Commit `docs(agent): raise the PR size cap and describe parallel builds`, including `AGENTS.md`, the spec and this plan.
