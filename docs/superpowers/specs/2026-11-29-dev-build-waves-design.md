# dev-build waves on one shared checkout

Status: approved by the human on 2026-11-29. The three open questions of the proposal were answered by the human on 2026-11-29 ("go with your recommendations"): Q1 option 3, Q2 option 1, Q3 option 1.

Source proposal (gitignored): `.temp/dev-build-wave-redesign.md`. Measurements: `.temp/serena-worktree-handoff.md`.

Supersedes the worktree, unit and integration-branch parts of [2026-11-29-parallel-build-design.md](2026-11-29-parallel-build-design.md). Its goals "independent tasks are built at the same time" and "task of about 1,000 lines" stay.

## Intent

dev-build must build tasks in parallel on a runner pod with 2-4 GiB of RAM, with Serena and tests working. Today every parallel task (and every unit) gets its own git worktree with its own `node_modules` (about 1 GiB each) and no Serena (the pod's one Serena server is rooted on the main checkout). On a small pod that means out-of-memory kills, serialized installs, plain tools only.

## Goals

- One run = one checkout and one branch. No task worktrees, unit worktrees, integration branch or local merges.
- **Waves replace units.** Tasks that need nothing from each other form a wave. A wave's tasks are built in parallel by separate subagents that edit files directly in the shared checkout. Wave w+1 starts only after every task of wave w has committed.
- Every task is its own commit, tagged `Task: <t>`.
- Conflicts between parallel builders are prevented by declared file ownership, enforced when committing, not by builders' discipline alone.
- Serena works on a pod (one server, right tree, guard against unscoped calls). Memory stays inside the pod limit.
- Everything dev-build guarantees today stays: orchestrator never writes code, Advisor for every stop, phase 4 (gates, exactly 2 self-review rounds), one PR to `main`, issue comments and board steps.

## Non-goals

- No change to `dev-review`, the gates' content, or the PR template.
- No product code, route, query or screen change, so ADR-0036 access rules are not touched (see "Access and tenant scope").
- No lock server, patch protocol or extra committer role.
- No new dependency.

## Anti-goals

- Speed gained by weakening a gate, a test-first rule or an access test.
- Parallel tasks when the plan does not state their files.

## Approaches

| | Approach | Verdict |
| --- | --- | --- |
| A | Waves, shared tree, ownership declared up front (the plan's `**Files:**`), enforced by a commit script | **Chosen** |
| B | Waves, shared tree, advisory runtime file locks | Rejected: the Edit tool takes no lock; hooks may not identify subagents (unverified) |
| C | One committer agent applies per-agent patches | Rejected: new role, patches against a moving tree, tests still need one tree |
| D | Keep worktrees, share `node_modules` by symlink | Rejected: pnpm workspace links would resolve to the main checkout; 2 Serena slots OOM at 2 GiB (verified) |
| E | Serial, one tree | Baseline, no parallelism |

Agent call: A, because dev-plan already rejects two parallel tasks that share a file, so ownership is mostly in the plan; the rest is enforced mechanically at commit.

Tags below: **[verified]** measured in the podman runner-pod simulation or read in code; **[reasoned]** follows from git/pnpm/script behaviour, not run; **[unverified]** must pass a check in "Verification" before adoption.

## Design

### Where the run lives (Q1: option 3)

| Environment | Run checkout |
| --- | --- |
| Runner pod (`pnpm env:detect` says `mode=runner-pod`) | **In place:** the main checkout (`/workspace/repo`). `start.sh` checks the tree is clean, fetches, runs `git switch -c <type>/<n>-<slug> origin/main`, then `pnpm install --frozen-lockfile` (near no-op). `node_modules` exists already and Serena's one server is on this exact path **[verified: single server works on `/workspace/repo`]**. |
| Human machine (devbox) | One run worktree `<root>-wt/<n>`, as today's single-unit run. The user's checkout is untouched. |

A ticket whose files include `.agent/skills/dev-build/**` would change the skill under the running orchestrator, so `start.sh` uses worktree mode for it even on a pod **[reasoned]**. A dirty tree in in-place mode exits 3 (as a dirty worktree does today).

### Plan input

dev-plan already writes `**Depends on:**` and `**Files:**` per task, and `dev-plan.mjs graph` already fails when parallel tasks share a file **[verified: read]**.

- A plan task with no `**Files:**` is exclusive (its own wave).
- Issue-body tasks have no file lists and are already serial: one task per wave. A bug is one Fixer in one wave.
- Triage drops `UNITS` and `UNIT STATE`. Waves are computed by a script, not by a model.

### Computing waves (`scripts/waves.mjs`, deterministic)

Input: plan path, task range, `--max <K>`. Output: lines `WAVE <w>: <task ids>` and `OWNERSHIP: <path>` to `ownership.json` (`{ "<t>": [paths] }`) under `$(git rev-parse --git-path dev-build)/<n>/`.

1. Parse with dev-plan's `parseTasks` and `analyzeGraph` (exported, or moved to a shared `.agent/lib/plan-graph.mjs`). A graph error (cycle, unknown dependency, shared file in parallel tasks) is a plan defect and goes to the Advisor.
2. Expand ownership per task: listed files, plus the `__snapshots__` file of each owned test, plus class tokens for areas that share generated or index files:

   | Token | Claimed by a task that lists | Rule |
   | --- | --- | --- |
   | `@deps` | any `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml` | solo wave. Any new dependency still needs human approval (AGENTS.md) |
   | `@migrations` | anything under `packages/db/migrations/**` (shared `meta/_journal.json`) | solo wave |
   | `@routeTree` | adding or removing a TanStack route file (regenerates `routeTree.gen.ts`) | one per wave |
   | `@storybook-registry` | `design/prototype/project/canvas.json`, `apps/web/src/screens/storyIds.ts`, `scripts/parity.mjs` | one per wave |
   | `@no-files` | no files listed | solo wave |

   Hot plain files (`packages/contracts/src/routes.ts`, any `index.ts` barrel, `apps/web/e2e/` helpers) are ordinary paths: two tasks conflict only if both list them.
3. Level = `1 + max(level of dependencies)` (dev-plan's existing wave).
4. Pack each level greedily in task order: a task joins the current wave only if its ownership is disjoint from all tasks in it and neither is solo; otherwise it opens the next wave of the same level. Solo tasks of a level go first, so contracts, migrations and deps land before their siblings.
5. `K` caps how many builders run at once. A wave larger than `K` refills as builders finish. The **wave barrier** holds: no task of wave w+1 starts until all of wave w have committed and passed the checks below.

### Parallelism and memory

Measured **[verified, arm64 simulation]**: Serena with scoped calls about 520 MiB (Python 106 + two `tsserver` 237 and 179); after one unscoped `find_symbol` about 1.5 GiB; claude process about 250 MiB; root `tsc` about 700 MB each.

Design A runs one Serena server and one `node_modules`. Install, `fix` and vitest take turns through `pod-lock.sh`; typecheck and lint run only in phase 4. Estimated peak in a wave: claude + Serena + one vitest, about 1.2-1.6 GiB **[reasoned]**. Whether each subagent adds an OS process, and `tsserver` growth with 3 builders, are **[unverified]** (V2, V7).

Rule: `K = 3` when `mem_limit_mib >= 4096` or off a pod; `K = 2` below that. Raising 2 GiB pods to 3 needs V2 to pass. The E2E verifier still runs alone.

### Editing and committing in the shared tree

Builder rules (prompts):

- Edit only files in your ownership. Read anything.
- Never run `git add -A`, `git add .`, `git commit -a`, `git stash`, `checkout`, `restore`, `reset`, `switch`, `rebase`, `clean`, or `git commit` directly. Read-only git is allowed with `GIT_OPTIONAL_LOCKS=0` and scoped to owned paths.
- Never run whole-tree `devbox run fix` or `fix-changed.mjs` without `--paths`: today it formats and re-stages every changed file **[verified: read `scripts/fix-changed.mjs`]**, which would rewrite other builders' half-written files.
- Run only your own test files, via `pod-lock.sh`. A test failing on a file another running task owns is an ownership defect: reply `NEEDS_FILES`.

`scripts/commit-task.sh <n> <t> <msg-file>`, the builder's last step:

1. Changed paths come from `git status --porcelain -z -- <owned paths>`. A path outside ownership is refused (exit 3, `OUTSIDE OWNERSHIP: <path>`).
2. `node scripts/fix-changed.mjs --paths <paths>` (new flag; formats and lints only those, re-stages none). Must print `fix: clean.`
3. Take a separate git lock (`lock.sh` with its own name, so commits never wait behind a test run).
4. Tick the task's plan checkboxes (inside the lock, so parallel ticks do not collide).
5. `git add -- <paths> <plan file>`, then `git commit --only -F <msg> -- <paths> <plan file>` **[reasoned; V3]**.
6. On `index.lock`: release, sleep a random 0.2-1 s, retry up to 30 times, then fail as a technical failure (30 tries ride out a tool running plain `git status` in a tight loop; V3).
7. Message ends with `Task: <t>` and the session's Co-Authored-By line. Prints `COMMIT=<sha>` and `PATHS=<list>`.

The builder commits (not the orchestrator), so "the orchestrator never writes code" holds. A re-spawn adds another commit with the same trailer; never amend.

Orchestrator checks per task: `git log --grep "^Task: <t>$" --stat origin/main..HEAD` shows a commit touching only owned paths with tests; `git status --porcelain -- <owned>` is empty. Wave barrier: whole-tree `git status --porcelain` is empty; a stray dirty path is stashed by name (a git operation, like today's `merge --abort`) and handed to the task whose `CHANGES` mention it.

Attribution in phase 4: `git log --format='%h %(trailers:key=Task,valueonly)' origin/main..HEAD -- <file>`.

### Files needed outside ownership

A builder never edits them. It replies `STATUS: needs_files` with `NEEDS_FILES: <path> -> why` and leaves its work uncommitted. The orchestrator:

1. File owned by no task of the wave and not a class token: add to that task's ownership, record a judgment call, re-spawn with `NOTE: ownership extended: <path>`; the builder continues from `git status -- <owned>`.
2. Owned by a running task: wait for its commit, then step 1.
3. Class token (`@deps`, `@migrations`): `commit-task.sh --stash <t>` parks the task's paths (`git stash push -u -- <owned>`); the task gets a new solo wave right after the current one.
4. The plan is wrong: Advisor.

Subagents are never paused to wait.

### Failure mid-wave

- Technical failure or dead builder: `commit-task.sh --stash <t>` saves only that task's paths; other builders are untouched **[reasoned; V5]**. Re-spawn once (it pops the stash). A second failure goes to the Advisor.
- Discard: `--discard <t>` runs under the git lock, on that task's paths only.
- Block: start no new builder, wait for running ones. Committed tasks are on the branch: push it. Unfinished tasks stay in a local named stash and are listed. `Stopped at: build, wave <w>, tasks <numbers>`. **Q3 option 1:** unfinished work is not pushed anywhere; a resume elsewhere restarts that task. A task counts as done when a `Task: <t>` commit is on the run branch.

### Tests, lint, typecheck, install

| What | When | How |
| --- | --- | --- |
| `pnpm install` | `start.sh`; inside a solo `@deps` wave | `pod-lock.sh` |
| Builder's own tests | during the wave | `pod-lock.sh pnpm --filter <pkg> exec vitest run <own files>` |
| Format and eslint of own files | `commit-task.sh` | `fix-changed.mjs --paths` |
| Whole-tree fix, lint, typecheck, scoped tests, e2e | phase 4 only, nobody building | `verify.sh`, unchanged |

No gates between waves, as there are none between task merges today.

### Verify phase (Q2: option 1)

Phase 4 runs nothing in parallel except read-only reviewers: E2E verifier alone, then `verify.sh`, fixes by one builder at a time (own `ownership=*`, committing via `commit-task.sh <n> fix-<k>`, trailer `Task: fix-<k>`), then exactly 2 self-review rounds on `origin/main...HEAD`.

Units used to cap review size at about 5,000 lines. Replacement: when the diff exceeds about 5,000 changed lines (counted as today), **round 1 is split into slices of at most about 5,000 lines, grouped by task commits, one read-only Self-reviewer per slice, run side by side**. Round 2 and fixes stay serial. The PR agent states the size reason in the PR.

### Serena on the shared checkout

- One server, no slots, no `activate_project`. `code-tools.md`'s "never activate or switch" stays. In-place mode makes the builders' tree the server's tree.
- Add the guard hook to what `runner-serena.sh` writes: PreToolUse, matcher `mcp__serena.*__find_symbol`, deny when `relative_path` is empty **[verified]**. Extending it to `search_for_pattern` and other tree-wide tools is **[unverified]** (V8).
- `replace_symbol_body` and `insert_*` only on owned files. `rename_symbol` only in a solo wave or phase 4, never in a parallel wave (it rewrites callers other tasks may own).
- Stale view after another builder edits a file: **[unverified]** (V4). Until it passes: re-read a non-owned file (`get_symbols_overview` or plain Read) right before relying on it; never Serena-edit a file another builder changed this wave.
- Two parallel subagents on one server worked **[verified]**; three is **[unverified]** (V2).

## Changes

### `.agent/skills/dev-build/`

| File | Change |
| --- | --- |
| `SKILL.md` | Waves on one checkout (in place on a pod, one run worktree elsewhere); no units, integration branch or merges; phase 3 line; Units bullet becomes Waves; remove the merge-conflict `low` exception from the CRITICAL rule |
| `phases/units.md` | Delete |
| `phases/waves.md` | New: compute, run a wave (spawn, refill, `NEEDS_FILES`), barrier checks, caps, block and resume |
| `phases/1-triage.md`, `2-start.md`, `3-build.md`, `4-verify.md`, `5-open-pr.md` | Remove units; wave loop and commit checks; base always `origin/main`; sliced round 1; size reason in PR |
| `scripts/start.sh` (+ `start-sh.test.ts`) | Drop `--integration`, `--unit`, `--task`; in-place mode; refuse in place for dev-build skill changes; print `CHECKOUT=` (keep `WORKTREE=` one release) |
| `scripts/waves.mjs` (+ test) | New |
| `scripts/commit-task.sh` (+ test) | New, with `--stash` and `--discard` |
| `scripts/lock.sh` (+ `pod-lock` test) | Named lock for git |
| `scripts/verify.sh` | Comment update; optional early fail on a dirty tree |
| `prompts/README.md`, `implementer.md`, `fixer.md`, `common.md`, `triage.md`, `self-reviewer.md`, `pr-agent.md`, `advisor.md`, `e2e-verifier.md` | Slot values `CHECKOUT`, `BRANCH`, `TASK`, `OWNED`; shared-checkout rules; `NEEDS_FILES` and `COMMIT` reply lines; drop UNIT/UNITS and the low-tier merge Implementer; optional `SLICE` |
| `templates/comments.md` | Delete unit comments; Stopped-at values use waves |
| `reference/common-mistakes.md`, `decisions.md` | Remove unit items; add shared-tree mistakes (`git add -A`, whole-tree fix, editing outside ownership, `rename_symbol` in a parallel wave, starting w+1 early, touching another task's paths, amending) |

### Outside dev-build

| File | Change | Human merge |
| --- | --- | --- |
| `scripts/fix-changed.mjs` | `--paths` flag (+ test) | no |
| `scripts/runner-serena.sh` (+ test), new guard script (+ test) | Guard hook | normal review |
| `.agent/skills/dev-plan/` (`dev-plan.mjs`, `planner.md`, `plan-sections.md`) | Export `parseTasks`/`analyzeGraph`; class tokens in the overlap check; hot files listed explicitly | yes (agent config) |
| `.agent/code-tools.md` | In-place run checkout is the right tree; owned-files-only and `rename_symbol` limits | yes (agent config) |
| `docs/runbooks/dev-workflow.md`, `runner-pod.md` §6, `agent-model-tiers.md` | Waves paragraph; guard hook and in-place note; drop low-tier merge Implementer | tiers doc: yes |
| `AGENTS.md` | No edit | n/a |

This touches `.agent/**`: `flags.sh` reports `AGENT_RULES=yes`, so a human merges the PR.

## Access and tenant scope

No route, query, workflow or screen of the product changes. No permission, role or tenant data is touched. The change is limited to agent skills, runner scripts and docs. Existing access tests are untouched; nothing may be weakened.

## Needs approval

None expected: no new package, image, CI action, CLI binary or workspace package. `waves.mjs` and the hook guard use Node built-ins and the existing `dev-plan.mjs`.

## Tests

- **Repo (CI):** `waves.test.ts` (levels, packing, class tokens, solo, `K`); `commit-task` test on a temporary git repo (refusal outside ownership, pathspec commit, concurrent invocations, lock retry, stash and discard); `start-sh.test.ts` in-place, worktree and resume cases; `fix-changed --paths`; `runner-serena.test.ts` guard entry and guard script; `dev-plan-graph.test.ts` class tokens.
- **E2E rule:** these are agent tooling, so the e2e is the runner-pod simulation below. If the pod simulation cannot be run, the PR lists V1-V8 as written but not run.

## Verification (podman runner-pod simulation, before adopting)

Setup from the handoff: image `agentdesk-runner:dev`, local bare `origin.git`, `RUNNER_ENABLE_SERENA=1 RUNNER_SETUP_PROFILE=minimal`, `podman update --memory 2g|4g`, `oom_kill` from `memory.events`.

| # | Test | Pass |
| --- | --- | --- |
| V1 | In-place `start.sh`; a subagent's Serena check | `Serena: usable (project /workspace/repo)`; scoped `find_symbol` finds a symbol from a file changed on the new branch |
| V2 | 2 GiB then 4 GiB: K=2 and K=3 Implementers in a wave: scoped Serena calls, `replace_symbol_body` on owned files, one `pod-lock` vitest | `oom_kill` +0 at the chosen K; peak RSS per process recorded |
| V3 | No LLM: 3 shells x 20 loops editing disjoint files and calling `commit-task.sh` concurrently, with a `git status` loop | 60 commits with exactly their paths, no `index.lock` failure past retries, no lost edit (hash check) |
| V4 | Builder A edits `x.ts` (Edit tool); B queries `x.ts` through Serena, then `replace_symbol_body` on `y.ts` while A edits `x.ts` | B sees A's change; `x.ts` keeps A's edit |
| V5 | Kill a builder mid-wave; `commit-task.sh --stash <t>` | only its paths stashed; others commit; pop restores |
| V6 | Real dev-build on a fixture plan (contracts solo, 2 parallel, 1 e2e) with stubbed `gh` and board | 3 waves, 4 `Task:` commits, gates green, 2 review rounds, push to the bare origin |
| V7 | `ps` during a wave | whether each subagent adds a process; feeds `K` |
| V8 | Unscoped `search_for_pattern` and `find_referencing_symbols` | decide whether to extend the guard |

K stays 2 under 4 GiB until V2 shows 3 fit.

## Risks

| Risk | Mitigation |
| --- | --- |
| Plan `**Files:**` incomplete | `NEEDS_FILES` protocol; commit-time refusal; barrier `git status` check |
| `tsserver` growth OOMs a 2 GiB pod | Guard hook; K=2 under 4 GiB; V2 first |
| Serena stale view | V4; owned-files-only Serena edits; re-read others |
| Whole-tree tool mid-wave (`fix`, `vite build` regenerating `routeTree.gen.ts`) | Prompt rules, `@routeTree` token, `fix-changed --paths` |
| `git commit --only` under concurrency mixes paths | Git lock; V3 |
| No cross-unit parallelism | By design; waves still run K tasks across the whole plan |
| Half-done work only in a local stash | Accepted (Q3 option 1); listed in the block comment |
| Mid-run skill edits under a running orchestrator | In-place refused for dev-build skill changes |

## Rollout

1. Approve this spec; write the plan (`docs/superpowers/plans/2026-11-29-dev-build-waves.md`) with the scripts and tests first, then prompts and phase docs, then dev-plan and `code-tools.md`.
2. Run V1-V8 in the pod simulation; record results in the PR.
3. Human merges (agent config).
