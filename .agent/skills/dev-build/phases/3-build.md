# Phase 3: Build

Ends with every task committed on the run's branch, each as its own `Task: <t>` commit, and a clean tree. Builders edit and commit in the run's one checkout (`CHECKOUT`), each only its owned files and only through `commit-task.sh`; you never edit code. The git commands you run yourself are the checks, a stash by name and the pushes this skill names.

- **Bug:** one **Fixer**, alone in one wave (task id `bug`, [solo ownership](waves.md#w1-compute-the-waves)). It finds the root cause, writes a failing test that reproduces the bug (repo rule 9), then fixes it, and commits through `commit-task.sh <ownership.json> bug <msg-file>`.
- **Next stories:** a plan from dev-plan may start with a "Promote next stories" task. Its Implementer moves the approved UI from `apps/web/design/next-stories/<slug>/` into the product with `next-stories.mjs promote`; it writes no stories and no tests of its own. Never build or redraw those stories in any other task.
- **Feature:** one **Implementer** per task (Triage's `TASKS`, from its `TASK SOURCE`), in **waves** ([waves.md](waves.md)): a wave's tasks at the same time, at most `K` builders at once. It reads its own task text from the source, and `commit-task.sh` ticks the task's checkboxes in the plan file (if in the repo) in the same commit. Pass Triage's `E2E REQUIREMENTS` files as `E2E_FILES` (or `none`).

Spawn them as [prompts/README.md](../prompts/README.md) says.

## Waves

Follow [waves.md](waves.md): W1 computes the waves and `ownership.json` with `waves.mjs`, W2 runs one wave at a time (spawn up to `K`, refill, files outside ownership), W3 checks each task's commit and the clean tree at the wave barrier. In a runner pod, installs, `fix` and test runs take turns (`pod-lock.sh`), each under the memory guard ([Memory budget](../SKILL.md#memory-budget)): a builder that waits for the lock or for headroom has not failed. A builder `blocked` with `MEMORY: needs_input` (the guard stopped its command twice) is a stop condition for the Advisor, never a reason to skip its tests.

**No gates between waves.** [Phase 4](4-verify.md) starts when every wave is done. From then on, fixes for gates and reviews are made by one builder at a time.

## Keep origin current

Committed work never waits on this machine. `start.sh` pushes the run's branch when it creates it. After that, push it, `git -C <checkout> push -u origin <branch>`:

- **after every wave barrier that passes** ([waves.md](waves.md) W3), before the next wave starts;
- **every time its gates go green on a new head** ([phase 4](4-verify.md) A): that carries the fixes. Any other commit waits until the gates pass; when the run stops, push as [Block and resume](#block-and-resume) says.

Pushes must fast-forward: never force-push. A rejected push means someone else wrote to the branch: a stop condition for the Advisor.

## Check each builder reply

`SKILLS:` is self-reported, not proof alone.

1. `SKILLS:`: a Fixer lists `superpowers:systematic-debugging` then `superpowers:test-driven-development`; an Implementer lists `superpowers:test-driven-development`.
2. Git evidence: the task's own commits, `git -C <checkout> log --grep "^Task: <t>$" --stat origin/main..HEAD` (`<t>` is the task number, `bug`, or `fix-<k>` in [phase 4](4-verify.md)); they touch only the task's owned paths (and the plan file), and `GIT_OPTIONAL_LOCKS=0 git -C <checkout> status --porcelain -- <owned paths>` is empty ([waves.md](waves.md) W3). A Fixer's diff has a new regression test; an Implementer's has tests for the task's behaviors. Source changes with no tests did not follow TDD. A "Promote next stories" task needs no new tests: its proof is that the existing tests of the touched files pass and `git -C <checkout> ls-files apps/web/design/next-stories/<slug>` prints nothing. A folder left behind means the task is not done. A builder that fixes only test bugs (a re-spawn or a phase 4 fix) changes tests alone and needs no new regression test. For any commit that fixes an e2e test, also run [Check e2e test fixes](4-verify.md#check-e2e-test-fixes). ([Phase 4](4-verify.md) also proves the regression test fails without the fix.)

If either fails, even when the diff looks fine, spawn the builder once more with `NOTE: You did not load <skill>. Load it now with the Skill tool as your first action, follow it, and redo what does not comply. Your reply is rejected again if SKILLS lacks it.` Never accept the work as is, and never fix or finish it yourself. A second miss is a technical failure.

## Blocked or failed

**Builder `blocked`** (a contradiction, a missing decision, a Fixer that can't reproduce, missing task text): ask the Advisor (once the running builders have returned, [waves.md](waves.md) W2) and act as [Decisions](../reference/decisions.md) says. Only on `needs_human`: block as [Block and resume](#block-and-resume) says, post **Needs clarification** with the question, branch and `Stopped at:` lines, `board.sh status <n> Blocked`, stop.

**Technical failure:** park its paths and spawn it once more with the error in `NOTE` ([waves.md](waves.md) W2); a second failure is a stop condition for the Advisor (it may rule a fresh agent, a smaller task or a different approach); stop only on its `needs_human`.

## Block and resume

On a stop during the build, follow [waves.md](waves.md) W5: start no new builder, wait for the running ones, park each unfinished task's paths with `commit-task.sh --stash`, push the branch (committed tasks only; never commit an unfinished or unchecked task to save work). In the block comment, `Stopped at:` is `build, wave <w>, tasks <the unfinished task numbers>` (a bug: `build (bug fix)`). Unfinished work stays in its local named stash and is not pushed.

On a resume, a task with a `Task: <t>` commit on the run branch (`git -C <checkout> log --grep "^Task: <t>$" --oneline origin/main..HEAD`) is done and never rebuilt; the others run in their waves again, from their stash when it is on this machine ([waves.md](waves.md) W5).
