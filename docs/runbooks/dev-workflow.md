# Move a ticket from Ready to Done

How a GitHub issue moves through the [project board](https://github.com/users/haicanhdieu/projects/4/views/1): which column means what, which label mirrors it, who moves it, and how to start the agent for each step. The steps are **build → review and merge → QA test → done**. Build has the `dev-build` skill and review/merge has `dev-review`. QA is done by people until its skill lands.

**Applies to:** anyone who files, triages, builds, reviews or tests a ticket, and every agent skill that changes a ticket's status. Code rules stay in [git-workflow.md](../conventions/git-workflow.md).

## 1. The flow

```mermaid
flowchart LR
  Backlog -->|human triage| Ready
  Ready -->|dev-build starts| IP[In progress]
  IP -->|requirement unclear or needs a human decision| Blocked
  Blocked -->|human answers, moves back| Ready
  IP -->|PR opened| Review[In review]
  Review -->|dev-review: needs a human decision| Blocked
  Blocked -->|human answers, moves back| Review
  Review -->|dev-review: clean review, CI green, merged| QA
  QA -->|tests pass, issue closed| Done
  QA -->|tests fail: qa:failed| Ready
```

## 2. Columns and labels

The board's **Status** field is the source of truth. A `status:*` label mirrors it so you can filter issues without the board (`gh issue list --label status:ready`). Never set one without the other: use [`board.sh`](../../.agent/skills/shared-scripts/board.sh), which sets both.

| Status      | Label                | Meaning                                                      | Moved here by             |
| ----------- | -------------------- | ------------------------------------------------------------ | ------------------------- |
| Backlog     | _(none)_             | Filed, not triaged.                                          | whoever files it          |
| Ready       | `status:ready`       | Clear enough to build (see §3).                              | human triage, or QA       |
| In progress | `status:in-progress` | Being built on its own branch.                               | `dev-build`               |
| Blocked     | `status:blocked`     | Waiting on a human answer; the question is the last comment. | `dev-build`, `dev-review` |
| In review   | `status:in-review`   | PR open against `main`.                                      | `dev-build`               |
| QA          | `status:qa`          | PR merged to `main`; waiting for QA.                         | `dev-review`              |
| Done        | _(none)_             | QA passed; issue closed.                                     | QA                        |

Other labels:

| Label              | On    | Meaning                                                                                                                           |
| ------------------ | ----- | --------------------------------------------------------------------------------------------------------------------------------- |
| `bug`              | issue | Something is broken. `dev-build` takes the bug-fix path.                                                                          |
| `enhancement`      | issue | New behavior. `dev-build` takes the feature path.                                                                                 |
| `qa:failed`        | issue | QA found a problem after merge. `dev-build` takes the bug-fix path. Remove it when fixed.                                         |
| `agent-authored`   | PR    | Written by an agent (`dev-build`, or fixes from `dev-review`).                                                                    |
| `review:sensitive` | PR    | Touches a [sensitive path](../conventions/git-workflow.md#sensitive-paths). `dev-review` runs its security review at high effort. |
| `internal`         | PR    | Legacy: a `dev-build` sub-PR into an integration branch. `dev-build` no longer opens sub-PRs. Never targets `main`.               |

PRs say `Closes #<n>` for each issue they deliver, so merging closes it. Use `Refs #<n>` only for related issues the PR does not finish. The card still moves to **QA** after merge; a failed QA reopens the issue.

## 3. Triage: make a ticket Ready

1. Add a type label: `bug` or `enhancement`.
2. Check it is buildable:
   - **Bug:** what you did, what you expected, what happened (error text, screenshot, run id). One sentence each is enough.
   - **Feature:** a task list the agent can follow without guessing: `- [ ]` steps or numbered steps that name the behavior and where it goes, plus how to tell it is done. Or a link to a plan that is on `main`. A new screen, flow or module also needs a spec ([git-workflow.md §4](../conventions/git-workflow.md#4-when-a-spec-plan-or-adr-is-required)).
3. Move it:

   ```sh
   bash .agent/skills/shared-scripts/board.sh status <n> Ready
   ```

   You should see `#<n> -> Ready (status:ready)`.

## 4. Build: run `dev-build`

In Claude Code, from the repo root:

```text
/dev-build 42                      # a GitHub issue
/dev-build "the runs list shows UTC times; it should use the browser timezone"   # a description
```

A description is first filed as a new issue, so the board tracks it. The skill then:

1. Reads the issue, comments and labels, and decides bug or feature.
2. Stops with a comment (status **Blocked**) if the requirement is unclear. It asks one question at a time.
3. Creates `fix/<n>-<slug>` or `feat/<n>-<slug>` from the latest `origin/main` in its run checkout (see below), pushes it right away, and moves the card to **In progress**. While it builds, it pushes again after every wave and every time the checks pass on new commits. If it blocked earlier after building had started and you have answered, it reopens that pushed branch and continues instead.
4. Fixes (systematic debugging, then a failing test first) or implements the task list (test-driven). When an agent stops on a question a human would answer, an Advisor agent rules on it first from the repo's rules, ADRs and the ticket, and posts the decision on the issue (it is also listed in the PR). A question those sources don't settle, or that would change the architecture, a requirement or a rule, stops at **Blocked** with a comment asking you to pick one of up to 3 solutions.
5. Verifies (lint, types, unit tests and e2e are fixed until green, deciding each time whether the product or the test is wrong against the requirement; then two self-review rounds, each followed by fixes and green checks), pushes, opens a PR to `main`, labels it, and moves the card to **In review**. A check stuck on the same failure goes to an Advisor agent, and to **Blocked** with the failing output only if that needs a human.

Every ticket runs as **waves** on one checkout and one branch ([waves.md](../../.agent/skills/dev-build/phases/waves.md)). `dev-build` computes the waves from the plan's task graph: tasks that do not depend on each other and own different files share a wave, and a wave starts only when the one before it is committed and checked. Builders in a wave (as many at once as the pod's fixed memory limit allows: 1 under 6 GiB or an unknown limit, 2 from 6 GiB, 3 from 8 GiB) edit only the files their task owns, run only their own tests, and finish with one commit whose message ends with `Task: <t>`, made by `commit-task.sh`; commits are never amended. In a runner pod (`pnpm env:detect` says `mode=runner-pod`) the run works in place on the main checkout; on a human machine it uses one run worktree. A ticket that changes `dev-build` itself uses a run worktree even on a pod. Installs and tests take turns through a lock, and every heavy command runs under the memory guard (`.agent/skills/shared-scripts/mem-guard.sh run`), which stops it (exit 76, retried once) before the pod is OOM-killed; typecheck, lint, builds, whole-tree `fix` and e2e run once, in the verify phase, by the Gate verifier alone. The run's ledger and state (findings, verify logs, decisions) live under the git common dir, so a run that dies with its pod resumes from them. To make this work, `dev-plan` plans interfaces first: shared contracts and service interfaces, then the packages in parallel, then the tasks that connect and prove them, and its graph check flags tasks whose files overlap. There are no units, integration branch or sub-PRs: after the verify phase and two self-review rounds, **one** PR from the run branch goes to `main`, to **In review**, and `dev-review` reviews all of it.

If the card is already In progress, In review, QA or Done, `dev-build` stops and tells you; it never takes over someone else's branch.

## 5. Answer a Blocked ticket

1. Read the agent's last comment on the issue. It asks **one** question: what is missing, or which of up to 3 solutions to pick. If more is missing, it asks the next question on the next run.
2. Reply in a comment, or edit the issue body (add the task list or repro).
3. Move it back and rerun the skill that blocked:
   - blocked by `dev-build` (comment on the issue): `board.sh status <n> Ready`, then `/dev-build <n>`. If the comment says "Work so far is pushed on `<branch>`", the rerun continues from that branch at the step in its `Stopped at:` line; otherwise it starts fresh. Keep that branch and those two lines of the comment as they are;
   - blocked by `dev-review` (comment on the PR): `board.sh status <n> "In review"`, then `/dev-review <pr>`.

## 6. Review and merge: run `dev-review`

In Claude Code, from the repo root:

```text
/dev-review 57        # a PR number or URL
/dev-review #42       # an issue: reviews its open PR
```

The skill:

1. Checks the PR can be taken: it stops (no comment) if the PR is closed, from a fork, its issue is still **Blocked**, or its last "I stopped" comment has no answer. Then, in parallel, one agent moves the card to **In review** and another rebases the PR on its latest target branch (usually `main`) in its own worktree (reusing `dev-build`'s if it is clean and fully pushed), resolves conflicts and pushes. A conflict that needs a product decision goes to the Advisor.
2. Runs a review loop. A reviewer agent uses `superpowers:requesting-code-review` and posts its issues (**Critical**, **Important**, **Minor**) and a "Ready to merge" verdict on the PR. Everything the first review finds is fixed, Minors too. From the second review on, only a Critical or Important issue starts another fix (which then covers the Minors too); a review with only Minors passes and they are listed in the report. To fix, a second agent uses `superpowers:receiving-code-review`: it fixes what holds, declines the rest with evidence, runs the checks, pushes and posts what it did. Then the PR is reviewed again, at most five reviews in all.

   | Review request | Goes on to CI when             | Otherwise                                     |
   | -------------- | ------------------------------ | --------------------------------------------- |
   | 1              | no issues at all               | fix all issues, review again                  |
   | 2 to 4         | no Critical or Important issue | fix all issues, Minors included, review again |
   | 5              | no Critical or Important issue | **Blocked**                                   |

   So there are at most four fix passes. A question or concern from any agent goes to an Advisor agent; anything it can't settle stops at **Blocked**.

3. Waits for CI and fixes failures (at most 6 tries, then one last try at higher effort). A red check counts as caused by the PR unless the log shows an infra error.
4. Squash-merges into the target branch: with `--auto` if it has required status checks, otherwise after it has watched every check go green itself. The rebase in step 1 is the only routine sync: a green PR that is merely behind its target is merged as it is. It syncs again only on a conflict, or if GitHub refuses the merge as out of date.
5. Moves the issue to **QA** (closing it if the merge did not) and comments.

It stops at **Blocked** when it needs a human: the fifth review does not allow the merge, or a question the Advisor can't settle. PRs that change agent rules or CI (`AGENTS.md`, `.claude/`, `.agent/`, `.github/workflows/`) get reviewed and fixed, then wait at **In review** for a human to merge ([git-workflow.md §7](../conventions/git-workflow.md#7-rules-for-ai-agent-authored-changes) rule 7).

To review by hand instead, use [code-review-checklist.md](../conventions/code-review-checklist.md), merge per [git-workflow.md §5](../conventions/git-workflow.md#5-merge-policy), and run `board.sh status <n> QA`.

## 7. QA test _(manual until the qa-test skill lands)_

1. Test the change on QA (or locally with `devbox run e2e-local`).
2. **Pass:** comment what you tested (the merge already closed the issue; close it if not), then `board.sh status <n> Done`.
3. **Fail:** reopen the issue, comment what failed (steps, expected, actual), add `qa:failed`, and move it to **Ready**. `dev-build` will take it as a bug fix on a new branch.

## Troubleshooting

| Symptom                                                            | Fix                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `board.sh` or `gh pr create` fails with 403 / not found            | The active `gh` account can't write to the repo or project. Pass a token for one that can, per command: `GH_TOKEN=$(gh auth token --user <login>) bash …`. Don't `gh auth switch`.                                                      |
| `board has no Status option '…'`                                   | Spelling is exact and case-sensitive: `Backlog`, `Ready`, `In progress`, `Blocked`, `In review`, `QA`, `Done`.                                                                                                                          |
| Card and label disagree                                            | Someone changed one by hand. Rerun `board.sh status <n> "<Status>"` with the right column; it fixes both.                                                                                                                               |
| Issue still open after the PR merged                               | The PR body used `Refs #<n>`. Close the issue by hand and use `Closes #<n>` next time.                                                                                                                                                  |
| `dev-build` says "already in progress" but nobody is on it         | A run died. Every run pushes its branch at the start, so check for an open PR, then the branch. If you don't need its work, delete it (and its `--u`/`--t` branches) on `origin` and locally, move the card to **Ready** and run again. |
| `dev-review` merged before CI finished                             | `main` has no required status checks, and auto-merge was used anyway. Make `gate / ci-passed` required in branch protection ([git-workflow.md §6](../conventions/git-workflow.md#6-ci-gates)).                                          |
| `dev-review` can't create its worktree: branch already checked out | `dev-build`'s worktree still holds it. The skill reuses it if it is clean and fully pushed; otherwise `git worktree remove <path>` after checking nothing is unpushed.                                                                  |
| Wrong project board                                                | `board.sh` defaults to project 4 of the repo owner. Set `BOARD_OWNER` / `BOARD_NUMBER` to point elsewhere.                                                                                                                              |
