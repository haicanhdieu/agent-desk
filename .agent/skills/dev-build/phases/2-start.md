# Phase 2: Start

The **Starter** ([prompts/starter.md](../prompts/starter.md)) runs `scripts/start.sh`; you choose its arguments and read its reply, and never run the script yourself. Ends with a branch, the run's one checkout, the card in `In progress`, and the phase to continue at. Every run, bug or feature, uses this one checkout and branch for phases 3 to 5 ([waves.md](waves.md)).

```sh
start.sh <n> <fix|feat> <slug> [--in-place] [--touches <path>…]        # new run
start.sh <n> --resume <branch> [--in-place] [--touches <path>…]        # Triage said RESUME: yes
```

**Where the run lives.** On a runner pod (`mode=runner-pod` in `bash <main checkout>/scripts/detect-env.sh`, which `pnpm env:detect` runs), `start.sh` works in place by itself, whether or not you pass `--in-place`: the run uses the main checkout itself, so its installed `node_modules` are on the run's tree and no second install spends the pod's memory. Elsewhere, leave `--in-place` out: the run gets one worktree `<root>-wt/<n>` and the user's checkout is untouched. With `--in-place`, also pass `--touches .agent/skills/dev-build/` when the run changes this skill (a plan whose `**Files:**` name a path under it: `git -C <main checkout> show origin/main:<plan path> | grep -c '\.agent/skills/dev-build/'` after `git -C <main checkout> fetch -q origin main`): `start.sh` then uses a run worktree, because the main checkout holds the scripts that are running (on a pod it warns that the worktree gets its own install).

Spawn the Starter with `ARGS` (the arguments above, e.g. `<n> fix <slug>`), `LOG` (`<state folder>/start.log`) and `GH_USER` (`none`, or the login to retry with). It runs the script in the background (in a runner pod its install may wait for another install or test to end) and replies `EXIT`, `RESULT` and, on failure, the log's last lines. Act on `EXIT`:

- **0:** go on below.
- **3** (refused: an existing branch or worktree, a dirty tree, a diverged or missing branch) or **2** (bad input): stop and report, as the two paragraphs below say. Never ask an agent to delete, reset or clean anything to get past it.
- **A 403 or "not found" on the push:** spawn the Starter once more with `GH_USER` set ([GitHub access](../SKILL.md#rules-that-hold-in-every-phase)).
- **Anything else** (an install or fetch that failed): a technical failure. Spawn the Starter once more with the same values (`start.sh` removed what it created); a second failure is a stop condition for the Advisor. Never run the install or debug it yourself.

**New run.** `fix` for a bug, `feat` for a feature; `<slug>` is Triage's `SLUG`. Cuts `<type>/<n>-<slug>` from freshly fetched `origin/main` (in place: `git switch -c` in the main checkout, which must have no changes, untracked files included (ignored files are fine); else the worktree), pushes the branch to `origin` and installs deps ([Keep origin current](3-build.md#keep-origin-current) says when to push again). A failed push removes what it created, so it can be retried (a 403: [GitHub access](../SKILL.md#rules-that-hold-in-every-phase)). It refuses an existing branch or worktree: someone owns it; stop and report.

**Resume.** `<branch>` is Triage's `BRANCH`. Reopens that pushed branch (in place: tracking it in the main checkout) and installs deps. No rebase: `BEHIND` says how far `main` moved; `dev-review` rebases later. Exit 3 (a branch not on `origin`, diverged, checked out elsewhere, or a dirty tree): stop and report; never delete or reset anything to get past it.

Read `BRANCH`, `CHECKOUT`, `MODE` (plus `BEHIND`, `AHEAD` on resume) from the Starter's `RESULT`. Work only in that checkout; off a pod, leave the user's checkout alone. Then `ledger.sh set <ledger> branch <BRANCH>`, and:

1. `board.sh status <n> "In progress"`.
2. Post **Started** (new run) or **Resumed** (resume) from [templates/comments.md](../templates/comments.md). For a new run, compute the waves first ([waves.md](waves.md) W1), so **Started** can say how many.
3. New run: [phase 3](3-build.md). On a resume, go where `STOPPED AT` says:
   - `build, wave <w>, tasks <numbers>`: [phase 3](3-build.md#block-and-resume) (a task with a `Task: <t>` commit on the branch is done);
   - `build (bug fix)`: [phase 3](3-build.md); first restore its parked work as in [waves.md W5](waves.md#w5-block-and-resume) (`commit-task.sh --pop <ownership.json> bug` when the stash `dev-build task bug` is listed), then spawn the Fixer again; it continues from the branch's commits and that work;
   - `verify`: [phase 4](4-verify.md), round 1;
   - `opening the PR`: [phase 5](5-open-pr.md).
