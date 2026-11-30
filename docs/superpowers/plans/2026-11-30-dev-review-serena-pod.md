# dev-review with Serena on a runner pod

**Goal:** `dev-review` agents on a runner pod find and read TypeScript with Serena.

**Cause:** the pod's one Serena server is rooted on the main checkout, and `sync.sh` made a run worktree, so [code-tools.md](../../../.agent/code-tools.md) "Right tree only" turned Serena off for every role. `dev-build` fixed the same thing by working in place (PR #343). Prose alone did not work on a small model there; the right tree plus the guard hooks did.

**Access control (ADR-0036):** no route, query, workflow or screen changes, so no permission, level or tenant data is touched.

## Needs approval

Nothing. No new dependency: `jq` is removed from the scripts a pod run calls (`gh ... --jq` does the same).

## The risk, and the filter

In place, the main checkout **is the PR branch under review**, so role prompts, `models.json`, the gate scripts and the hook scripts come from it. `sync.sh` therefore uses a run worktree (no Serena) when the PR's base is not `main`, or its diff (`--no-renames`) has a path under `.agent/`, `.claude/`, `.serena/` or `scripts/`, an `AGENTS.md` or `CLAUDE.md` at any depth, or `.mcp.json`.

- `Agent call:` all of `scripts/`, because a hand-kept list of hook and helper scripts goes stale. Cost: those PRs get no Serena.
- `Agent call:` `.mcp.json` too, because Claude Code reads MCP servers from it.
- Open design question from the hand-off, `Agent call:` option A (in place behind this filter), the suggested one. Option B (a pinned copy of the skill outside the checkout) moves every hook path.
- Residual risk: if the checkout already holds a filtered PR branch when the run starts, the orchestrator and `preflight.sh` were already read from it. `sync.sh` moves the checkout to `main`, which protects the rest of the run only.

## Changes

| # | Change | Where |
| - | ------ | ----- |
| 1 | In place on a pod: clean tree, same diverged/ahead refusals, print `WORKTREE=<root>` and `IN_PLACE=yes`. Off a pod, unchanged | `dev-review/scripts/sync.sh` |
| 2 | Filter above; if the checkout already holds a filtered PR branch, switch it to `main` (clean only) and use a worktree | same |
| 3 | Pod installs go through `pod-lock.sh` with `--frozen-lockfile`. A failed in-place install goes back to the previous ref. `Agent call:` it also undoes this run's own unpushed rebase, or every retry is refused as diverged | same |
| 4 | One script for fix / install / any command, pod or not | `dev-review/scripts/pod-run.sh` |
| 5 | One script for the end of a run: never `git worktree remove` the main checkout; go to `main` on a clean tree | `dev-review/scripts/cleanup.sh` |
| 6 | No `jq` in `preflight.sh` and `board.sh` (`Agent call:` `board.sh` too, or the board can never move on a pod). A board failure no longer stops a review | those scripts, `SKILL.md` |
| 7 | In place, phase 1 runs the Board setter, then the Branch syncer | `SKILL.md`, `phases/1-prepare.md` |
| 8 | In place, the Receiver and CI fixer may not edit filtered paths; they reply `blocked` (`Agent call:` a fix commit could otherwise rewrite the running gates) | `prompts/{receiver,ci-fixer}.md` |
| 9 | Serena rule near the top of the code-reading prompts | `prompts/{reviewer,receiver,ci-fixer,branch-syncer}.md` |
| 10 | A `dev-review` in-place run counts as the right tree | `.agent/code-tools.md`, `runner-pod.md` §6 |
| 11 | The search guard lets `git grep` of a named ref through. `Agent call:` bare `HEAD` stays denied, since it is the checkout's own code | `scripts/serena-search-guard.mjs` |

## Tests

Failing first, in `scripts/`: `dev-review-sync-sh.test.ts`, `dev-review-scripts.test.ts` (preflight, board, pod-run, cleanup; a `gh` shim, no network, `jq` on `PATH` fails), and new `git grep` cases in `serena-search-guard.test.ts`.

e2e: no app behaviour changes, so no Playwright spec. The end-to-end proof is the pod simulation below.

## Pod simulation

The real skill, all tiers on haiku, in a `agentdesk-runner:dev` container: merged PR #342 replayed as an open PR against a local origin (its squash commit reverted on `main`, re-applied on the PR branch), with a stateful `gh` stub, so nothing reaches GitHub.
