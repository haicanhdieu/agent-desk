# Phase 3: Build

Ends with every task committed and merged into the unit branch. Builders work and commit in their worktree; you never edit code (a task merge is yours).

- **Bug:** one **Fixer**. It finds the root cause, writes a failing test that reproduces the bug (repo rule 9), then fixes it.
- **Feature:** one **Implementer** per task (Triage's `TASKS`, from its `TASK SOURCE`), independent tasks **at the same time** ([Parallel tasks](#parallel-tasks)). It reads its own task text from the source, and ticks the task's checkbox in the plan file (if in the repo) in the same commit. Pass Triage's `E2E REQUIREMENTS` files as `E2E_FILES` (or `none`).

Spawn them as [prompts/README.md](../prompts/README.md) says.

## Parallel tasks

The **unit branch** below is the run's branch with one unit, else the unit's branch ([units.md](units.md)); the unit worktree is its worktree.

- A task is **ready** when every task it depends on (Triage's `TASK DEPENDS`) is merged into the unit branch. A dependency in another unit means waiting until that whole unit is merged into the integration branch.
- **At most 3 builders at once across the whole run**, all units counted. Start ready tasks in task order; when a task is merged, start the ones it made ready.
- A unit with one task, and a bug, are built in the unit worktree: no task branch, no task merge. With two or more tasks, **every** task gets its own branch and worktree, even when only one is ready:

  ```sh
  start.sh <n> --task <t> --base <unit branch>   # <unit branch>--t<t>, cut from the local unit head
  ```

  Keep its `BRANCH`, `WORKTREE` and `BASE` (the sha it was cut from): the builder gets these three. It refuses an existing branch or worktree: stop and report. Run `start.sh` in the background: in a runner pod its install may wait for the lock longer than your tool's timeout. If the install fails, a task run removes what it created, so it can be retried.

- **One writer per worktree.** In a runner pod, installs and test runs take turns (`pod-lock.sh`): a builder that waits for the lock has not failed.

**Merge a task** only after [its reply and git evidence](#check-each-builder-reply) pass on the task branch. One merge at a time into the unit worktree, which must be clean:

```sh
git -C <unit worktree> merge --no-ff <task branch> -m "<Conventional Commits title>" -m "Task: <t>"   # then the session's attribution lines
git -C <unit worktree> push -u origin <unit branch>        # right away (Keep origin current)
git worktree remove <task worktree>
git push origin --delete <task branch> 2>/dev/null || true   # only a resumed task was pushed; before -d, which would check its upstream
git -C <unit worktree> branch -d <task branch>             # from the unit worktree: only its HEAD holds the merge
```

On a conflict: `git -C <unit worktree> merge --abort`, then a fresh Implementer in the **task** worktree, at tier `low`, effort `high`, with the task "Merge `<unit branch>` into this branch and resolve the conflicts, keeping both sides' intent; if the two sides want different behavior, stop and say so". Then merge again.

**No gates between task merges.** [Phase 4](4-verify.md) starts when every task of the unit is merged. From then on, fixes for gates and reviews are made by one builder at a time in the unit worktree.

## Keep origin current

Merged work never waits on this machine. `start.sh` pushes the run's branch (with several units, the integration branch) when it creates it. After that, push the branch that got the work, `git -C <its worktree> push -u origin <branch>`:

- **after every task merge or unit merge into it:** a task merge (above, before the next one), a unit merge ([units.md](units.md) M3 step 4);
- **every time its gates go green on a new head** ([phase 4](4-verify.md) A): that carries fixes, builds made straight in the unit worktree, and merges of the integration branch. Any other commit waits until the gates pass; when the run stops, push as [Block and resume](#block-and-resume) says.

A unit branch first appears on origin with its first such push. Task branches are pushed only on a stop. Pushes must fast-forward: never force-push. A rejected push means someone else wrote to the branch: a stop condition for the Advisor (for a unit merge, follow [units.md](units.md) M3 step 4).

## Check each builder reply

`SKILLS:` is self-reported, not proof alone.

1. `SKILLS:`: a Fixer lists `superpowers:systematic-debugging` then `superpowers:test-driven-development`; an Implementer lists `superpowers:test-driven-development`.
2. Git evidence: `git -C <worktree> log --stat <base>..HEAD` in the builder's worktree. `<base>` is `start.sh`'s `BASE` for a task worktree; for a builder in the unit worktree it is `origin/main` (a unit: `origin/<integration>`), or the head before that builder started. A Fixer's diff has a new regression test; an Implementer's has tests for the task's behaviors. Source changes with no tests did not follow TDD. A builder that fixes only test bugs (a re-spawn or a fix unit) changes tests alone and needs no new regression test. For any commit that fixes an e2e test, also run [Check e2e test fixes](4-verify.md#check-e2e-test-fixes). ([Phase 4](4-verify.md) also proves the regression test fails without the fix.)

If either fails, even when the diff looks fine, spawn the builder once more with `NOTE: You did not load <skill>. Load it now with the Skill tool as your first action, follow it, and redo what does not comply. Your reply is rejected again if SKILLS lacks it.` Never accept the work as is, and never fix or finish it yourself. A second miss is a technical failure.

## Blocked or failed

**Builder `blocked`** (a contradiction, a missing decision, a Fixer that can't reproduce, missing task text): ask the Advisor and act as [Decisions](../reference/decisions.md) says. Only on `needs_human`: post **Needs clarification** with the question, branch and `Stopped at:` lines, push the branch so work is not lost, `board.sh status <n> Blocked`, stop.

**Technical failure:** spawn it once more with the error in `NOTE`; a second failure is a stop condition for the Advisor (it may rule a fresh agent, a smaller task or a different approach); stop only on its `needs_human`.

## Block and resume

On a stop with task branches: start no new builder and wait for the running ones. Push the unit branch (even with no commit of its own when it has task branches: a task resumes against it), and every unmerged task branch that has commits (`git -C <task worktree> push -u origin <task branch>`). Never merge an unfinished or unchecked task to save work. Then remove every unmerged task branch that has **no** commit since its `BASE`, so a resume on this machine can start it again: if its worktree is dirty, first keep the work with `git -C <task worktree> stash push -u -m "dev-build task <t>"` (name the stash in your report), then `git worktree remove <task worktree>` and `git branch -D <task branch>`.

In the block comment, `Stopped at:` is `build, tasks <the unfinished task numbers>`.

On a resume, per task of the unit:

- a merge commit with the trailer `Task: <t>` is on the unit branch (`git -C <unit worktree> log --grep "^Task: <t>$" --oneline <base>..HEAD`): done, never rebuilt;
- its branch `<unit branch>--t<t>` is on origin: `start.sh <n> --resume <unit branch>--t<t>` (resume the unit branch first), then spawn its builder, which continues from the commits; the evidence base is `git merge-base <unit branch> <task branch>`;
- otherwise: not started; schedule it as usual.
