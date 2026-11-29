# dev-build Waves on One Shared Checkout Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** dev-build builds a ticket's independent tasks in parallel, as waves, on one checkout and one branch (in place on a runner pod, one run worktree elsewhere), one commit per task, with Serena working and no per-task or per-unit worktrees.

**Architecture:** First the mechanical pieces with tests (a path-limited `fix-changed`, class tokens in the dev-plan overlap check, a named git lock, in-place `start.sh`, the Serena `find_symbol` guard hook), then the two scripts that depend on them (`waves.mjs`, `commit-task.sh`), then the skill text that uses them (phases, prompts), then the shared rules and runbooks, then a sweep and the pod simulation.

**Tech Stack:** bash 3.2-compatible shell, plain Node `.mjs`, Vitest (`pnpm test:scripts`), Markdown.

**Spec:** `docs/superpowers/specs/2026-11-29-dev-build-waves-design.md`

## Global Constraints

- One run = one checkout and one branch. No task worktree, unit worktree, integration branch or local merge remains in dev-build after this plan.
- Every task is one commit whose message ends with `Task: <t>`. Never amended.
- Builders edit only their owned files and commit only through `commit-task.sh`. The orchestrator still never writes code.
- `K` (builders at once): 3 when the memory limit is 4096 MiB or more, or off a pod; 2 below that. A skill file or script may state this rule; it states no other pod size.
- Install, fix and vitest in a pod take turns through `pod-lock.sh`. Typecheck, lint, whole-tree fix and e2e run in phase 4 only, with no builder running.
- Gates, exactly 2 self-review rounds, "one PR to `main` per run", the Advisor rules and `dev-review`'s workflow do not change.
- No new dependency (no package, image, CI action, CLI binary or workspace package). No network in tests. No product code, so ADR-0036 is not touched.
- Shell scripts run on bash 3.2 (macOS) and in the pod.
- Unverified in the spec (V2 three builders in memory, V4 Serena stale view, V7 subagent processes, V8 guard coverage): the text says so and the defaults are the safe ones (K=2 under 4 GiB, re-read non-owned files, no `rename_symbol` in a parallel wave).
- Run `devbox run fix` until `fix: clean.` before every commit. Work on a branch, not `main`.
- These are agent rules (`.agent/**`), so the PR waits for a human to merge.

## Review Focus

- `commit-task.sh` under concurrency: exactly the owned paths are committed, nothing else; a stray tool holding `index.lock` is retried, not bypassed (Task 5 tests).
- A path outside ownership is refused before anything is formatted or staged (Task 5 test).
- `fix-changed --paths` touches and re-stages no other file (Task 1 test).
- The named git lock never waits behind, or deadlocks with, the heavy-command lock (Task 3 test).
- `waves.mjs` never puts two tasks with a shared file or class token in one wave, and never starts a task before its dependency's wave (Task 4 tests).
- In-place `start.sh` never touches a dirty tree and refuses it for tickets that change dev-build itself (Task 6 tests).
- No leftover reference to units, task worktrees, `--integration`, `--unit` or `--task` in `.agent/skills/` (Task 11 sweep).
- The first real pod run proves what no unit test can: V1 to V8 in Task 11.

---

### Task 1: `fix-changed` can be limited to given paths

**Depends on:** none

**Files:**

- Modify: `scripts/fix-changed.mjs`
- Test: `scripts/fix-changed.test.ts`

**Interfaces:**

- Produces: `node scripts/fix-changed.mjs --paths <file…>` formats and lints exactly those files (those that exist), re-stages nothing, prints `fix: clean.` or exits 1 with the remaining errors. Without `--paths` nothing changes.

- [ ] **Step 1: Write the failing test.** In a temporary git repo (copy `scripts/fix-changed.mjs`, a minimal `package.json`, and a stub `pnpm` on `PATH` that records its arguments and exits 0): two changed files `a.ts` and `b.ts`.
  - `--paths a.ts` calls prettier and eslint with `a.ts` only, never `b.ts`.
  - `--paths` re-stages nothing: `git diff --cached --name-only` stays empty.
  - A path that does not exist is skipped; all missing prints `fix: no changed files.` and exits 0.
  - Without `--paths` both files are processed (existing behaviour).
- [ ] **Step 2:** `pnpm test:scripts fix-changed` fails: the flag is unknown.
- [ ] **Step 3:** Read `--paths` as every argument after it. When present, `files` is that list, and step 3 (re-stage) is skipped. Update the header usage comment. No other behaviour changes.
- [ ] **Step 4:** The test passes.
- [ ] **Step 5:** Commit `feat(agent): let fix-changed work on given paths only`.

### Task 2: dev-plan checks class tokens and exports the ownership helper

**Depends on:** none

**Files:**

- Modify: `.agent/skills/dev-plan/scripts/dev-plan.mjs`
- Modify: `.agent/skills/dev-plan/prompts/planner.md`
- Modify: `.agent/skills/dev-plan/phases/6-plan.md`
- Test: `scripts/dev-plan-graph.test.ts`

**Interfaces:**

- Produces: `export function ownedPaths(task): { files: string[], tokens: string[] }`, used by `analyzeGraph` and by `waves.mjs`. Tokens: `@deps`, `@migrations`, `@routeTree`, `@storybook-registry`, `@no-files` (table in the spec). Also adds the `__snapshots__/<name>.snap` path of every listed test file to `files`.
- `analyzeGraph` reports an error when two tasks that can run in parallel share a **token** that is exclusive (`@deps`, `@migrations`, `@no-files` is a warning only), as it does for a shared file.

- [ ] **Step 1: Write the failing tests** (same helper style as the file already has):
  - two parallel tasks both modifying a `package.json` (different packages) fail with a message naming `@deps`;
  - two parallel tasks both adding files under `packages/db/migrations/` fail with `@migrations`;
  - the same two tasks with one depending on the other pass;
  - a task listing `x.test.ts` owns `__snapshots__/x.test.ts.snap` (a second parallel task listing that snapshot fails);
  - `@routeTree` and `@storybook-registry` are reported as warnings between parallel tasks (they are packed apart by `waves.mjs`, not forbidden).
- [ ] **Step 2:** `pnpm test:scripts dev-plan-graph` fails.
- [ ] **Step 3:** Implement `ownedPaths` and wire it into the overlap loop. Keep existing messages and the `## Task graph` output unchanged.
- [ ] **Step 4:** `planner.md`: a task that touches a hot shared file (`packages/contracts/src/routes.ts`, a barrel `index.ts`, `apps/web/e2e/` helpers) lists it explicitly under `**Files:**`; a task with no files is never parallel. `6-plan.md`: Gate D also reports tokens.
- [ ] **Step 5:** Tests pass; run `graph` on `docs/superpowers/plans/2026-11-29-parallel-build.md` and this plan, expect no new errors.
- [ ] **Step 6:** Commit `feat(agent): check shared deps, migrations and snapshots in the plan graph`.

### Task 3: A named git lock next to the heavy-command lock

**Depends on:** none

**Files:**

- Modify: `.agent/skills/dev-build/scripts/lock.sh`
- Test: `scripts/pod-lock.test.ts`

**Interfaces:**

- Produces: `lock.sh` honours `LOCK_NAME` (default `verify`): lock dir `${TMPDIR:-/tmp}/agentdesk-<LOCK_NAME>.lock` (`VERIFY_LOCK_DIR` still wins for the default), held-flag variable `AGENTDESK_LOCK_HELD_<NAME>`. The default lock keeps today's names, so `verify.sh` and `pod-lock.sh` are unchanged.

- [ ] **Step 1: Write the failing tests** (extend the existing file):
  - a `git` lock and the default lock can be held at once by two processes;
  - two processes with `LOCK_NAME=git` take turns;
  - a dead holder's `git` lock is taken over;
  - a command holding the default lock and calling something that takes `git` neither waits nor deadlocks, and the reverse.
- [ ] **Step 2:** They fail.
- [ ] **Step 3:** Parameterize the three constants (`_lock_dir`, held flag, `_lock_mine`) by `LOCK_NAME`; keep bash 3.2 syntax (no `${var^^}`; use `tr`).
- [ ] **Step 4:** All tests, old and new, pass.
- [ ] **Step 5:** Commit `feat(agent): allow a second named lock in the dev-build scripts`.

### Task 4: `waves.mjs` computes waves and ownership

**Depends on:** Task 2

**Files:**

- Create: `.agent/skills/dev-build/scripts/waves.mjs`
- Test: `scripts/waves.test.ts`

**Interfaces:**

- Consumes: `parseTasks`, `analyzeGraph`, `ownedPaths` from `.agent/skills/dev-plan/scripts/dev-plan.mjs`.
- Produces: `node waves.mjs <plan> --max <K> [--out <dir>]` prints `WAVE <w>: Task <a> Task <b>` lines and `OWNERSHIP: <path>`, and writes `ownership.json` (`{ "<t>": ["path", …] }`, tokens included) to `--out` (default `$(git rev-parse --git-path dev-build)/waves`). Exit 1 with the graph errors on a plan defect. For an issue-body or bug run (no plan): `node waves.mjs --serial <count>` prints one wave per task.
- Packing rules (spec): level = dispatch order of dev-plan waves; a task joins the current wave only if its files and tokens are disjoint from the tasks already in it and neither is solo; solo (`@deps`, `@migrations`, `@no-files`) tasks of a level go first; `@routeTree` and `@storybook-registry` at most one per wave; tasks in task-number order. `--max` is printed back as `K=<k>` and does not change the waves (the orchestrator refills a wave up to `K`).

- [ ] **Step 1: Write the failing tests** (plans written to temp files):
  - independent tasks 1 to 3 land in one wave; a task depending on task 1 lands in wave 2;
  - two same-level tasks sharing a hot file are split into two waves (the dev-plan error is bypassed by calling the packer on a graph that passes, so use two `@routeTree` tasks);
  - a `@deps` task is alone in its wave and goes before its level's siblings;
  - a task with no files is alone;
  - `ownership.json` lists listed files plus the snapshot path;
  - a cycle or shared file exits 1 and prints the graph error;
  - `--serial 3` prints three single-task waves;
  - deterministic: running twice gives identical output.
- [ ] **Step 2:** `pnpm test:scripts waves` fails: the file is missing.
- [ ] **Step 3:** Implement. No dependency beyond Node built-ins.
- [ ] **Step 4:** The test passes. Run it on this plan and on `2026-11-29-parallel-build.md` by hand and read the waves.
- [ ] **Step 5:** Commit `feat(agent): compute dev-build waves and file ownership`.

### Task 5: `commit-task.sh` commits one task's owned paths

**Depends on:** Task 1, Task 3

**Files:**

- Create: `.agent/skills/dev-build/scripts/commit-task.sh`
- Test: `scripts/commit-task-sh.test.ts`

**Interfaces:**

- Consumes: `fix-changed.mjs --paths` (Task 1), the named git lock (Task 3), `ownership.json` (Task 4 format).
- Produces:
  - `bash commit-task.sh <ownership.json> <task> <msg-file> [<plan-file>]` commits. Output `COMMIT=<sha>` and `PATHS=<list>`. Exit 3 `OUTSIDE OWNERSHIP: <path>` when a changed path is outside ownership (only when an explicit path list is passed after `--`); exit 4 when there is nothing to commit; exit 1 on a technical failure.
  - `bash commit-task.sh --stash <ownership.json> <task>` parks that task's owned paths (`git stash push -u -m "dev-build task <t>" -- <paths>`) under the git lock, prints `STASH=<name>`.
  - `bash commit-task.sh --discard <ownership.json> <task>` restores and cleans those paths only.
  - `--pop <ownership.json> <task>` restores the named stash.
- Steps of a commit, in order: read owned paths, list changed ones (`git status --porcelain -z -- <owned>`), refuse outside paths, format them with `fix-changed --paths` through `pod-lock.sh` (it must print `fix: clean.`), take the git lock, tick the task's `- [ ]` boxes in the plan file, `git add -- <paths> <plan>`, `git commit --only -F <msg> -- <paths> <plan>`; on `index.lock` release, sleep 1 to 2 s, retry up to 10 times. The message file must end with the `Task: <t>` trailer or the script appends it.

- [ ] **Step 1: Write the failing tests** (temporary git repo with a bare origin, `fix-changed` and `pod-lock.sh` replaced by stubs through an env var such as `COMMIT_TASK_FIX`):
  - commits only owned changed paths while another task's file, edited and unstaged, stays unstaged and uncommitted;
  - a file another task staged stays staged and uncommitted (pathspec commit leaves the index alone);
  - an untracked new owned file is committed;
  - a changed path outside ownership is refused with exit 3 and nothing is staged or formatted;
  - the plan file's boxes for the task are ticked in the same commit, other tasks' boxes unchanged;
  - the message ends with `Task: <t>`;
  - nothing to commit exits 4;
  - `index.lock` held for 3 s: the script retries and succeeds; held forever: exit 1 after the retries;
  - 3 concurrent invocations on 3 disjoint task paths produce 3 commits with exactly their paths and no lost edit;
  - `--stash` then `--pop` restores content and leaves other tasks' files untouched; `--discard` removes only that task's changes;
  - a re-run after a second edit adds a second commit with the same trailer (no amend).
- [ ] **Step 2:** They fail.
- [ ] **Step 3:** Implement in bash 3.2. Quote every path, use `-z` lists, never `git add -A` or `git commit -a`.
- [ ] **Step 4:** The test passes.
- [ ] **Step 5:** Commit `feat(agent): commit one dev-build task's owned paths from a shared checkout`.

### Task 6: `start.sh` runs a ticket in place on a pod, or in one run worktree

**Depends on:** none

**Files:**

- Modify: `.agent/skills/dev-build/scripts/start.sh`
- Test: `scripts/start-sh.test.ts`

**Interfaces:**

- Produces: modes `bash start.sh <n> <fix|feat> <slug> [--in-place]` and `bash start.sh <n> --resume <branch>` (existing resume form, only `(fix|feat)/<n>-<slug>`). Removed: `--integration`, `--unit`, `--task`, `--base`. Output `CHECKOUT=<path>` and also `WORKTREE=<path>` (same value, kept one release).
- `--in-place`: requires a clean tree (exit 3 otherwise), fetches, `git switch -c <branch> origin/main` (or `--track` on resume), `pnpm install --frozen-lockfile` through `pod-lock.sh`, pushes the branch as today. Refused (exit 3, message names the path) when `--touches <file list>` includes `.agent/skills/dev-build/`: then it falls back to a run worktree. Without the flag the behaviour is today's single-run worktree. The orchestrator passes `--in-place` only when `pnpm env:detect` says `mode=runner-pod`.

- [ ] **Step 1: Write the failing tests** (extend the file; remove the unit, task and integration cases):
  - in place: branch created from `origin/main`, tree stays at the repo path, `CHECKOUT` equals it; dirty tree exits 3 and changes nothing;
  - in place with `--touches` naming `.agent/skills/dev-build/x`: makes a worktree instead and says why;
  - resume in place on an existing remote branch tracks it; resume refuses a branch checked out elsewhere;
  - new worktree mode unchanged;
  - install or push failure removes only what this call created and exits as today;
  - the removed flags print the usage and exit 2.
- [ ] **Step 2:** They fail.
- [ ] **Step 3:** Delete the unit and task code paths, add `--in-place`. Update the header usage comment (`sed -n '2,39p'` line range in `usage()` must still match).
- [ ] **Step 4:** The test passes.
- [ ] **Step 5:** Commit `feat(agent): run dev-build in place on a pod and drop unit and task worktrees`.

### Task 7: Guard hook that denies unscoped `find_symbol`

**Depends on:** none

**Files:**

- Create: `scripts/serena-guard.mjs`
- Modify: `scripts/runner-serena.sh`
- Test: `scripts/serena-guard.test.ts`
- Test: `scripts/runner-serena.test.ts`

**Interfaces:**

- Produces: `node scripts/serena-guard.mjs` reads the hook JSON from stdin; when `tool_name` matches `mcp__serena__*__find_symbol` and `tool_input.relative_path` is missing or empty it prints `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"…"}}` (the reason says to pass `relative_path`) and exits 0; otherwise it prints nothing and exits 0. Any parse error allows the call.
- `runner-serena.sh` writes one more `PreToolUse` entry, matcher `mcp__serena__.*find_symbol`, command `node "<repo>/scripts/serena-guard.mjs"`, idempotently, like the existing hooks (an older entry at another path is replaced).

- [ ] **Step 1: Write the failing tests.** Guard: denies empty and missing `relative_path`, allows a scoped call, allows other tools, allows invalid JSON. `runner-serena.test.ts`: the settings file gains the entry once after two runs; existing hooks, `env` and foreign entries are kept; a stale path is replaced. Match the existing test style of that file (stubbed `claude`, `uv`).
- [ ] **Step 2:** They fail.
- [ ] **Step 3:** Implement the guard (Node built-ins only) and the extra entry in the embedded node block.
- [ ] **Step 4:** Tests pass.
- [ ] **Step 5:** Commit `feat(runner): deny Serena find_symbol calls with no relative_path`.

### Task 8: dev-build phases, `waves.md`, comments and mistakes list

**Depends on:** Task 4, Task 5, Task 6

**Files:**

- Modify: `.agent/skills/dev-build/SKILL.md`
- Create: `.agent/skills/dev-build/phases/waves.md`
- Delete: `.agent/skills/dev-build/phases/units.md`
- Modify: `.agent/skills/dev-build/phases/1-triage.md`
- Modify: `.agent/skills/dev-build/phases/2-start.md`
- Modify: `.agent/skills/dev-build/phases/3-build.md`
- Modify: `.agent/skills/dev-build/phases/4-verify.md`
- Modify: `.agent/skills/dev-build/phases/5-open-pr.md`
- Modify: `.agent/skills/dev-build/templates/comments.md`
- Modify: `.agent/skills/dev-build/reference/common-mistakes.md`
- Modify: `.agent/skills/dev-build/reference/decisions.md`
- Modify: `.agent/skills/create-pr/SKILL.md`

**Interfaces:**

- Consumes: the CLIs of Tasks 4 to 6 exactly as specified there.
- Produces: `waves.md` with W1 compute (`waves.mjs`, `K` from `pnpm env:detect`: 3 at 4096 MiB or more or off a pod, else 2), W2 run a wave (spawn up to `K`, refill, handle `needs_files`: grant, wait, park to a solo wave via `commit-task.sh --stash`, or Advisor), W3 barrier (per-task `git log --grep "^Task: <t>$"` and `git status` checks, whole-tree clean check, stray paths stashed by name), caps (stuck check 3, a failed agent once more, then the Advisor), block and resume (`Stopped at: build, wave <w>, tasks <numbers>`; done = a `Task: <t>` commit on the branch; unfinished work stays local, spec Q3).

- [ ] **Step 1:** Write `waves.md` and rewrite the Units bullet, intro, phase 3 line and the CRITICAL rule (no low-tier merge exception) in `SKILL.md`; the Scripts rule says that on a pod the run checkout is the main checkout. Keep every rule not named in the spec.
- [ ] **Step 2:** Update phases 1 to 5 as listed in the spec's change table: no UNITS or UNIT STATE; start modes; wave loop and commit checks replace "Parallel tasks" and "Merge a task"; base is always `origin/main`; fix builders commit through `commit-task.sh <ownership> fix-<k>`; round 1 sliced by task commits when the diff exceeds about 5,000 lines (read-only Self-reviewers side by side); PR agent states the size reason.
- [ ] **Step 3:** `comments.md`: delete the units plan, unit merged and resumed (units) comments; Started may say `in <W> waves`; Stopped-at values from the spec. `common-mistakes.md`: remove the unit and merge-conflict items, add the shared-tree mistakes from the spec. `decisions.md`: no unit in the `ASKED_BY` example. `create-pr/SKILL.md`: remove unit wording.
- [ ] **Step 4:** Delete `units.md`. Check every relative link in the edited files resolves (`grep -rn "units.md"` returns nothing).
- [ ] **Step 5:** Commit `feat(agent): replace dev-build units with waves on one checkout`.

### Task 9: dev-build prompts

**Depends on:** Task 5, Task 6

**Files:**

- Modify: `.agent/skills/dev-build/prompts/README.md`
- Modify: `.agent/skills/dev-build/prompts/implementer.md`
- Modify: `.agent/skills/dev-build/prompts/fixer.md`
- Modify: `.agent/skills/dev-build/prompts/common.md`
- Modify: `.agent/skills/dev-build/prompts/triage.md`
- Modify: `.agent/skills/dev-build/prompts/self-reviewer.md`
- Modify: `.agent/skills/dev-build/prompts/pr-agent.md`
- Modify: `.agent/skills/dev-build/prompts/advisor.md`
- Modify: `.agent/skills/dev-build/prompts/e2e-verifier.md`

**Interfaces:**

- Produces: Implementer slot values `CHECKOUT`, `BRANCH`, `TASK` (`<k> of <total>, wave <w>`), `OWNERSHIP` (path to `ownership.json`) and `TASK_ID`; reply lines gain `NEEDS_FILES:` and `COMMIT:`; status `needs_files`. Self-reviewer: optional `SLICE` (task commit range), no `UNIT`. PR agent: no `UNITS`, adds the size reason slot.

- [ ] **Step 1:** `common.md` gets a "Shared checkout" section: other builders edit this tree now; ownership; the forbidden git commands; read-only git with `GIT_OPTIONAL_LOCKS=0` and scoped paths; never whole-tree `fix`; own tests only, through `pod-lock.sh`. Serena lines: scoped calls only, no `rename_symbol` in a parallel wave, re-read a non-owned file right before relying on it, Serena-edit owned files only.
- [ ] **Step 2:** `implementer.md`: commit only through `commit-task.sh`; resume from `git status -- <owned>` and `git log --grep "^Task: <t>$"`; `NEEDS_FILES` instead of editing outside ownership. `fixer.md`: one solo wave, commit with `commit-task.sh … bug`.
- [ ] **Step 3:** `README.md` spawn table and slot values; remove the low-tier merge Implementer. `triage.md`: remove UNITS, UNIT STATE and the unit/task branch exceptions; resume detects done tasks by `Task:` commits on the run branch. Other prompts: drop unit wording, "worktree" becomes "checkout", advisor `WHERE` note as in the spec.
- [ ] **Step 4:** Check each prompt still follows the repo's "Talking to humans" and reply-format conventions, and that no file mentions unit, `--task` or a task worktree.
- [ ] **Step 5:** Commit `feat(agent): teach dev-build agents to share one checkout`.

### Task 10: Shared rules and runbooks

**Depends on:** Task 4, Task 7

**Files:**

- Modify: `.agent/code-tools.md`
- Modify: `docs/runbooks/dev-workflow.md`
- Modify: `docs/runbooks/runner-pod.md`
- Modify: `docs/runbooks/agent-model-tiers.md`
- Modify: `.agent/skills/dev-plan/SKILL.md`

- [ ] **Step 1:** `code-tools.md`: "Right tree only": the in-place run checkout counts as the right tree. Add: owned files only for Serena edits in a parallel wave, no `rename_symbol` there, scoped calls only. Keep the rest, including "never activate or switch".
- [ ] **Step 2:** `dev-workflow.md`: the units paragraph describes waves, one checkout, `Task:` commits. `runner-pod.md` §6: the guard hook and the in-place run note; no new memory claim beyond the measured numbers in the spec. `agent-model-tiers.md`: drop the low-tier merge Implementer if listed. `dev-plan/SKILL.md`: mention the ownership check if it describes the graph gate.
- [ ] **Step 3:** `AGENTS.md` is not edited (spec).
- [ ] **Step 4:** Commit `docs(agent): describe waves, in-place runs and the Serena guard`.

### Task 11: Sweep, local checks and pod simulation

**Depends on:** Task 8, Task 9, Task 10

**Files:**

- Create: `docs/superpowers/plans/2026-11-29-dev-build-waves-verification.md`

- [ ] **Step 1: Sweep.** `grep -rniE "unit|--integration|--task|task worktree|merge conflict" .agent/skills/dev-build .agent/skills/create-pr .agent/code-tools.md` shows no stale wave-era meaning (dev-plan's use of "unit test" and similar is fine). Fix leftovers in the file that owns them, in a new commit per file group.
- [ ] **Step 2: Local checks.** `pnpm test:scripts` for the touched tests (`dev-plan-graph`, `waves`, `commit-task-sh`, `start-sh`, `pod-lock`, `fix-changed`, `serena-guard`, `runner-serena`). One run only. No full suite.
- [ ] **Step 3: Pod simulation** (podman, `agentdesk-runner:dev`, local bare origin, as in `.temp/serena-worktree-handoff.md`): run V1 to V8 from the spec. Record, for each, pass or fail with the evidence (`oom_kill` counts, peak RSS, commit list) in the verification file. Needs a token the human authorises, as before; never print it. If podman or the image is not available, say so, list V1 to V8 as written but not run, and do not tick them.
- [ ] **Step 4:** Adjust `K` or the Serena rules in the skill text only to match what V2, V4 and V8 showed; commit that change separately with the evidence in the message.
- [ ] **Step 5:** Commit the verification file `docs(agent): record the dev-build waves pod simulation`.
- [ ] **Step 6:** Open the PR with `create-pr`; label it for a human merge (`AGENT_RULES=yes`), state the V1 to V8 results, and list judgment calls as `Agent call:`.
