# Waves: parallel tasks on one checkout

[Phase 3](3-build.md) builds a feature's tasks in **waves**. Tasks that need nothing from each other form a wave; a wave's builders edit files directly in the run's one checkout, each only in the files it owns, and each task ends as its own commit tagged `Task: <t>`. Wave w+1 starts only after every task of wave w has committed and passed the checks below.

One run = one checkout (`start.sh`'s `CHECKOUT`: in place on a runner pod, else the run worktree `<root>-wt/<n>`) and one branch (`<type>/<n>-<slug>`). There are no task or unit worktrees, no integration branch and no local merges. CI runs once, on the one PR to `main`, and `dev-review` (outside this skill) reviews the whole diff there.

Everything in [SKILL.md](../SKILL.md), [reference/decisions.md](../reference/decisions.md) and [reference/common-mistakes.md](../reference/common-mistakes.md) holds unless this file says otherwise.

## W1. Compute the waves

Waves come from a script, never from a model. Once they are computed, add one ledger line per task not done yet: `ledger.sh task <ledger> <t> <<'EOF'` with its title ([SKILL.md](../SKILL.md#rules-that-hold-in-every-phase)); a phase 4 `fix-<k>` gets its line when you spawn it.

**`K`, the builders at once.** From `bash <main checkout>/scripts/detect-env.sh` (needs only bash; `pnpm env:detect` runs the same script but fails when pnpm is not on your PATH, and a failed run is not an "unknown" limit: use the script): `K = 3` when `mode` is not `runner-pod`. On a runner pod it follows `mem_limit_mib`: `K = 1` under 6144, `K = 2` from 6144, `K = 3` from 8192 (an `unknown` limit on a pod is 1). Never raise it, and never ask for a bigger pod: the limit is the project's setting. Measured, not guessed: in run 300 a 4 GiB pod was OOM-killed with 2 builders at once (the agent, Serena and the rest hold about 2.1 GiB before any builder runs a test); whether 3 builders fit under 8 GiB is unverified, so watch the watchdog's `MEM:` line there.

**Plan task source.** Keep the run state under the checkout's git dir, never in the tree:

```sh
state=$(git -C <checkout> rev-parse --path-format=absolute --git-path dev-build)/<n>
node <main checkout>/.agent/skills/dev-build/scripts/waves.mjs <checkout>/<plan path> --max <K> --out "$state"
```

It prints one `WAVE <w>: Task <a> Task <b> …` line per wave, then `K=<k>` and `OWNERSHIP: <path>`. `ownership.json` maps each task to the paths it may edit (`{ "<t>": [paths and class tokens] }`): its `**Files:**`, the snapshot file of each owned test, class tokens (`@deps`, `@migrations`, `@routeTree`, `@storybook-registry`, `@no-files`), and the committed generated files a token stands for (`@routeTree`: `apps/web/src/app/routeTree.gen.ts`; `@migrations`: `packages/db/migrations/meta/`; `@deps`: `pnpm-lock.yaml`). A task with no `**Files:**`, or one that touches dependencies or migrations, is alone in its wave. Keep the wave lines and the ownership path.

- Exit 1 with `error:` lines (a cycle, an unknown dependency, a file shared by parallel tasks) is a plan defect: ask the Advisor. Never edit the plan or the waves yourself.
- Build only Triage's `TASKS`: drop the plan's other tasks from the wave lines (and, on a resume, the done ones, [W5](#w5-block-and-resume)); drop a wave left empty. Order comes from the plan's `**Depends on:**` only; never invent or enforce another order (deploy or rollout order is the plan's and humans').

**Issue-body tasks** (no file lists): `node <main checkout>/.agent/skills/dev-build/scripts/waves.mjs --serial <count>` gives one task per wave. **A bug** is one wave with one Fixer, task id `bug`.

**Solo ownership.** `--serial` writes no ownership file, and a phase 4 fix builder (`fix-<k>`) is not in the plan. A builder that runs alone owns the whole tree: add `"<id>": [every line of git -C <checkout> ls-tree --name-only HEAD]` to `$state/ownership.json` (create it when missing) before you spawn it. Nobody else builds then, so nothing can collide.

The **Started** comment may say `in <W> waves` ([templates/comments.md](../templates/comments.md)).

## W2. Run a wave

**Running `commit-task.sh`** (commit, `--stash`, `--pop`, `--discard`), you and every builder: always `cd <checkout> && bash <main checkout>/.agent/skills/dev-build/scripts/commit-task.sh …` with absolute `ownership.json`, message and plan paths. It commits in the checkout of its working directory and refuses (exit 2) an `ownership.json` that is not under that checkout's `--git-path dev-build`, so a call from the main checkout never lands a run worktree's task there.

1. Spawn the wave's builders in task order, at most `K` at once ([prompts/README.md](../prompts/README.md): `CHECKOUT`, `BRANCH`, `TASK` as `<k> of <total>, wave <w>`, `TASK_ID`, `OWNERSHIP`, plus the task source values). When one returns and its [task checks](#w3-checks) pass, spawn the next task of the **same** wave (refill). Never start a task of wave w+1 early.
2. Each builder edits only its owned paths, runs only its own tests (through `pod-lock.sh`), and commits as its last step through `commit-task.sh <ownership.json> <task> <msg-file> [<plan file>]`, which formats and commits only that task's owned paths and ticks its plan boxes ([scripts/commit-task.sh](../scripts/commit-task.sh): exit 3 outside ownership, 4 nothing to commit, 1 a technical failure). It never runs whole-tree `fix`, `git add -A`, `git commit` directly, or `rename_symbol` in a parallel wave; its prompt holds those rules.
3. Act on each reply:
   - **`done`** with `COMMIT:`: the [task checks](#w3-checks), then refill.
   - **`needs_files`** with `NEEDS_FILES: <path> -> why`: the builder left its work uncommitted. Follow [Files outside ownership](#files-outside-ownership).
   - **`blocked`**: ask the Advisor ([phase 3, Blocked or failed](3-build.md#blocked-or-failed)).
   - **Technical failure, or the builder died:** `commit-task.sh --stash <ownership.json> <t>` parks only that task's changed paths (exit 4: nothing to park); other builders are untouched. Re-spawn it once with the error in `NOTE`, after `commit-task.sh --pop <ownership.json> <t>` restores its work, so it continues from `git status -- <owned>`. A second failure is a stop condition for the Advisor. To throw a task's work away instead (an Advisor ruling), `commit-task.sh --discard <ownership.json> <t>` restores and cleans that task's paths only.
4. An Advisor call reads the checkout, so it waits until nothing else runs there ([decisions.md](../reference/decisions.md)): start no new builder, let the running ones return, then ask. Subagents are never paused to wait.

### Files outside ownership

A builder never edits a file outside its ownership. On `NEEDS_FILES: <path>`:

1. **Owned by no task of the wave, and not a class token:** add it to that task's list in `ownership.json`, record a judgment call (`Agent call: ownership of <path> given to task <t>, <why>`), and re-spawn the builder with `NOTE: ownership extended: <path>`. It continues from `git status -- <owned>`.
2. **Owned by a running task:** wait for that task's commit and checks, then step 1.
3. **A class token** (`@deps`, `@migrations`: a `package.json`, the lockfile, `pnpm-workspace.yaml`, or a migration): `commit-task.sh --stash <ownership.json> <t>` parks the task's paths; add the path and its token to its ownership; the task gets a new solo wave right after the current one, where you `commit-task.sh --pop <ownership.json> <t>` and re-spawn it. A new dependency still needs human approval ([AGENTS.md](../../../../AGENTS.md)).
4. **The plan is wrong** (the task needs another task's work, or a whole area it does not list): ask the Advisor.

## W3. Checks

**Per task**, on its reply, before you refill:

```sh
git -C <checkout> log --grep "^Task: <t>$" --stat origin/main..HEAD
GIT_OPTIONAL_LOCKS=0 git -C <checkout> status --porcelain -- <the task's owned paths>
```

At least one commit has the trailer, touching only owned paths (and the plan file) and with tests for the task's behaviors ([phase 3, Check each builder reply](3-build.md#check-each-builder-reply)); the status prints nothing; the task's ledger line is ticked with that commit (if not, `ledger.sh tick <ledger> <t> <sha>` yourself). If either fails, re-spawn the builder once with what is wrong in `NOTE`; a second miss is a technical failure.

**Wave barrier**, once every task of the wave passed its checks:

```sh
GIT_OPTIONAL_LOCKS=0 git -C <checkout> status --porcelain
```

It must print nothing. A stray dirty path (no builder of the wave may commit it): park it by name, `git -C <checkout> stash push -u -m "dev-build stray <path>" -- <path>`, then hand it to the task whose `CHANGES` mention it: add the path to that task's ownership, find its entry with `git -C <checkout> stash list` (the line naming `dev-build stray <path>`), `git -C <checkout> stash pop stash@{<n>}` with that entry's number, and re-spawn that builder to commit it (another commit with the same trailer). If no task mentions it, it is a stop condition for the Advisor. Only when the barrier is clean: push the branch ([Keep origin current](3-build.md#keep-origin-current)) and start wave w+1.

No gates run between waves. [Phase 4](4-verify.md) starts when every wave is done.

## W4. Caps

- Builders at once: **`K`** (W1). Waves at once: **one**.
- Self-review rounds: **exactly 2**, then done. No Advisor, no extra round.
- Gates (lint, types, unit tests, e2e): **no cap**, fix until green. Stuck check: the same check failing the same way after 3 fix attempts goes to the Advisor.
- Technical failure of an agent: spawn it **once** more with the error; a second failure goes to the Advisor.

A hit stuck check or technical failure is a stop condition: ask the Advisor ([reference/decisions.md](../reference/decisions.md)); block (W5) only on its `needs_human`. A decided ruling grants one extra attempt of that kind. Counters restart on a resumed run.

## W5. Block and resume

On a block (an Advisor `needs_human`; a stuck check or technical failure counts only after the Advisor was asked):

1. Start no new builder. Wait for the running ones to return.
2. For each unfinished task with changes: `commit-task.sh --stash <ownership.json> <t>` (exit 4: nothing to park). Note each `STASH=` name for your report.
3. Push the branch: the committed tasks are on it. Never commit an unfinished or unchecked task to save work.
4. Post **Needs clarification** ([templates/comments.md](../templates/comments.md), "I stopped") with `Work so far is pushed on` the branch and `Stopped at: build, wave <w>, tasks <the unfinished task numbers>` (a bug: `build (bug fix)`).
5. `board.sh status <n> Blocked`, report (the stash names included), stop the watchdog ([watchdog.md](../reference/watchdog.md#stop)), stop.

Unfinished work stays only in its local named stash: it is not pushed anywhere, and a resume on another machine restarts that task.

**Resume.** After `start.sh <n> --resume <branch>`, compute the waves again (W1, same `K` rule). A task is **done** when a `Task: <t>` commit is on the run branch (`git -C <checkout> log --grep "^Task: <t>$" --oneline origin/main..HEAD`): never rebuild it. Drop done tasks from the waves and carry on with the first wave that has an unfinished task. For an unfinished task whose stash `dev-build task <t>` is in `git -C <checkout> stash list`, run `commit-task.sh --pop <ownership.json> <t>` before spawning its builder; otherwise it starts over.

Triage reads the `Stopped at:` line back next run.
