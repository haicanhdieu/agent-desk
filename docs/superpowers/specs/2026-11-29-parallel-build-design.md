# Parallel task builds in dev-plan and dev-build

Status: approved by the human on 2026-11-29.

## Intent

Make development faster by building independent tasks at the same time. `dev-plan` writes plans whose tasks can run in parallel, and `dev-build` runs them that way, inside larger units.

## Goals

- A unit holds at most 5,000 changed lines (counted as today: code plus tests, without lockfiles, migration snapshots and fixtures).
- A task in a plan may be up to about 1,000 changed lines.
- Independent tasks of one unit are built at the same time, each in its own worktree.
- `dev-plan` splits features interfaces first, so packages do not wait for each other's full implementation.

## Non-goals

- No change to the gates, the two self-review rounds per unit, the final verify, or "one PR to `main` per run".
- No change to `dev-review`'s workflow.
- No product code, route, query or screen changes, so ADR-0036 access rules are not touched.

## Anti-goals

- Speed gained by weakening a gate, a test-first rule or an access test.
- Running tasks in parallel when the plan does not state that they are independent.

## Approaches

How `dev-plan` splits a feature:

1. **Interfaces first (chosen):** shared interfaces, then packages in parallel, then connect. Most parallel work; a wrong interface affects every task that uses it.
2. Feature slices from database to screen: slices that share files must wait.
3. Today's split plus a longest-chain report: smallest change, less speed gain.

How units run tasks:

1. **Parallel tasks inside a unit (chosen, proposed by the human):** fewer gate runs, reviews and merges. Each review covers up to 5,000 lines and may miss more.
2. One unit per independent branch of the task graph: smaller reviews, but gates, reviews and merges repeat per unit.

Where parallel builders work:

1. **A worktree per task (chosen):** unfinished code stays apart and test-first still works; adds setup and merge steps.
2. One shared worktree, builders take turns committing: tests can still interfere.
3. One shared worktree, test at the end: drops test-first.

## dev-plan

### Planner rules (`prompts/planner.md`)

The split has three stages. They are a shape for the dependency graph, not a new plan section.

1. **Foundation:** the earliest tasks create what several tasks share: contracts, migrations, types and **service interfaces** with exact signatures in "Produces". When a later task must call code another task has not built yet, the foundation adds a placeholder that fails with a clear "not implemented" error.
2. **Parallel:** core, db, api, worker and web tasks code against those interfaces and use test fakes. A task that needs only an interface depends on the foundation task, not on the task that implements it.
3. **Connect and prove:** wiring, integration tests and e2e tasks depend on the implementations they connect or prove.

Changes to existing rules:

- Rule B: a dependency is real when the task needs something another task creates. If it needs only the interface, it depends on the task that creates the interface.
- Rule C: gains the three stages. File ownership stays: two tasks that can run together never touch the same file.
- Rule D: the task maximum rises from about 400 to about **1,000** changed lines. **Agent call:** keep the lower bound of about 150, and still split a smaller task when its parts touch separate files and can run in parallel. Reason: a higher maximum must not merge work that could run at once.
- Rule F (Storybook tasks first) is unchanged.
- New: no placeholder may be left after the last task. Each placeholder names, in the plan, the task that replaces it, and a connect task proves the real path without the fake.

### Graph script (`scripts/dev-plan.mjs graph`)

It already prints `WAVES` and `WIDEST`. Add one line naming the tasks of one longest chain, for example `LONGEST_CHAIN: Task 1 -> Task 3 -> Task 6`. The Planner and Gate D use it to spot waits that are not needed. It is a report, not a new error or warning.

## dev-build

### Task dependencies

- A plan task with a `**Depends on:**` line has stated dependencies, including `none`.
- A task without one depends on what the plan's wording says; where it says nothing, on every task before it, so it never runs beside a task the plan did not call independent. Tasks from an issue body stay serial.

### Grouping into units (`prompts/triage.md` D)

- Order tasks by wave, then by task number.
- Fill a unit in that order while its estimate stays at 5,000 or fewer, then start the next. Never split a task; a task over 5,000 is its own unit and `REASON` says so.
- A unit depends on every unit that holds a dependency of one of its tasks.
- One unit left means `single`. Most features will now be one unit.
- Triage's output also gives each task's direct dependencies, so the orchestrator can schedule inside a unit. On a resume they are read again from the plan.

### Building a unit (`phases/3-build.md`, `scripts/start.sh`)

- **Skill text stays generic:** no skill file or skill script added or changed by this work states a pod memory size. Reason (human): the cap can change over time. The pod rule below applies to every runner pod, whatever its size. Existing mentions go too:
  - `dev-build/scripts/verify.sh`: remove the "a run pod has 2 GiB" wording from its two comments; the behaviour is unchanged.
  - `dev-build/prompts/e2e-verifier.md` step 3b: replace "set it yourself when `mem_limit_mib` is 4096 or less" with "set it yourself in any runner pod". **Agent call:** this removes the fixed number. A machine that is not a pod no longer gets this setting from a memory size.
- **Runner pods** (detected the way `verify.sh` already does it): builders still write code in parallel, but **only one install or test run happens at a time** across the whole run. The E2E verifier keeps the lock while its stack is up. Builders' installs and targeted tests, `start.sh`'s install, `verify.sh` and the E2E verifier's run all take turns through one machine-wide lock. A builder that waits for the lock does not count as failed, and a lock left by a dead process is freed. Outside pods there is no new lock.
- **Agent call:** in a pod, `devbox run fix` or its pod equivalent takes the same lock. Reason: linting is also memory-heavy.
- A task is ready when every task it depends on is merged into the unit branch. A dependency in another unit means waiting for that whole unit to merge into the integration branch, as today.
- At most **3 builders at once across the whole run**. At most 3 units are open at once, as today.
- Each task gets branch `<unit branch>--t<n>` and its own worktree, cut from the current local head of the unit branch (`start.sh <n> --task <t> --base <unit branch>`, with dependencies installed). A unit with one task, and a bug, build directly in the unit worktree as today.
- The builder works as today: test-first, targeted tests, its own commits, its plan checkboxes.
- The orchestrator runs today's reply and git-evidence checks on the task branch (base: where the branch was cut) **before** merging it.
- Merge one task at a time into the unit worktree with `git merge --no-ff`, the message ending in the trailer `Task: <n>`. Then remove the task worktree and branch.
- A merge conflict is aborted and given to a `low` tier Implementer in the task worktree, which merges the unit branch into the task branch (existing conflict rule).
- No gates between task merges. The unit's gates and two self-review rounds start after every task is merged. Fixes from gates and reviews are made by one builder at a time in the unit worktree.

### Blocking and resume

- On a block, wait for running builders, then push the unit branch and every unmerged task branch that has commits.
- Resume: a task with a `Task: <n>` merge commit on the unit branch is done; a pushed task branch is resumed; any other task is not started.
- `Stopped at:` names the unfinished tasks: `U<id>, build, tasks <list>`.
- Triage and `start.sh --resume` treat `--t<n>` branches as dev-build's own, for single and multi-unit runs.

### Size wording

Replace the 800-line unit cap with 5,000 in `phases/units.md`, `prompts/triage.md`, `prompts/self-reviewer.md`, `prompts/pr-agent.md` and `reference/decisions.md`.

## Shared rules and docs

- The PR soft cap rises from about 800 to about 5,000 changed lines. `AGENTS.md` is already updated, at the human's request. **Agent call:** it applies to every PR, not only those from `dev-build`. Reason: the human asked to update the cap in `AGENTS.md` without limiting it. A multi-unit PR may still be larger, because the cap applies per unit. Update `docs/conventions/git-workflow.md`, `docs/conventions/code-review-checklist.md`, `.github/pull_request_template.md` and `.agent/skills/create-pr/SKILL.md`.
- Update `docs/runbooks/dev-workflow.md`, `dev-build/SKILL.md`, `phases/2-start.md`, `phases/4-verify.md` where they assume one builder or in-order tasks, `prompts/README.md`, `prompts/implementer.md` (parallel tasks may be absent from its branch), `templates/comments.md` and `reference/common-mistakes.md`.
- These are agent rules and CI-adjacent files, so the PR waits for a human to merge.

## Calls made for the human

- **Agent call:** 3 builders at once across the run, in pods too. Reason: it matches today's unit limit; in pods the human chose parallel code writing with one install or test run at a time.
- **Agent call:** fill units in wave order. Reason: parallel work now happens inside a unit, so fuller units mean fewer gate runs and reviews.
- **Agent call:** no gates between task merges. Reason: gates stay per unit, as agreed; the cost is that a dependent task may build on a fault found only later.
- **Agent call:** merge tasks with `--no-ff` and a trailer. Reason: resume needs to know which tasks are merged.

## Testing

- `dev-plan.mjs graph` on an existing plan prints a correct longest chain, and its errors and warnings are unchanged.
- `start.sh` in a throwaway local repository with a local remote: task mode creates the branch and worktree, refuses an existing one, and resume accepts `--t<n>` branches. No network.
- The pod lock, with pod detection forced in a test: a second install or test command waits until the first ends, and a stale lock is freed.
- `devbox run check` and `devbox run fix` are clean.
- The skill text has no leftover 800-line unit rule or "in order" build rule.
- Not provable here: a full parallel run. The first real multi-task ticket proves it.

## Left to the builder

Exact wording, script output details beyond those named here, and the order of the edits.

## Needs approval

None. No new dependency.
