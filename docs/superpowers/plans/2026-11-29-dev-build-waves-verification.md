# Dev-build waves: pod simulation record

Date: 2026-11-29. Branch `docs/dev-build-waves-spec` at `670f3290` (V3 re-run at `a44a000e`). Checks V1 to V8 from the spec's "Verification" table ([2026-11-29-dev-build-waves-design.md](../specs/2026-11-29-dev-build-waves-design.md)).

## Setup

- Podman machine `podman-machine-default` (applehv, 4 CPUs, 6 GiB), image `docker.io/library/agentdesk-runner:dev` (linux/arm64, uid 10001, git 2.39.5, node 22.23.5, bash 5.2).
- A new container with **no token or credential in its environment** (`podman run -d --name podsim-t11 --memory 2g --memory-swap 2g --entrypoint sleep agentdesk-runner:dev infinity`; raised to 4g for V8). `scripts/detect-env.sh` inside it: `mode=runner-pod`, `mem_limit_mib=2048`. Removed afterwards.
- Repo: `git bundle` of the branch head, fetched into a local bare `/workspace/origin.git` as `main`, cloned to `/workspace/repo`. Nothing was pushed to GitHub.
- The scripts used (`setup.sh`, `v1.sh`, `v3.sh`, `v5.sh`, `mcp.mjs`) lived in the session scratchpad; their logic is described per check below.

## Results

| # | Result | Short evidence |
| --- | --- | --- |
| V1 | **Partly run.** In-place `start.sh`: pass. Serena check by a subagent: written, not run (needs a human-authorised token) | branch cut and pushed in place, refusals and rollback correct |
| V2 | Written, not run: needs a human-authorised token | - |
| V3 | **Pass** after the retry change (30 tries, 0.2 to 1 s jitter). First run failed with a tight plain `git status` loop | re-run: 60/60 exact commits, 0 failures, 3 runs in the pod image and 3 on macOS; first run 59/60 and 57/60 |
| V4 | Written, not run: needs a human-authorised token | - |
| V5 | **Pass** | only C's 3 paths stashed, A and B 16/16 commits, pop byte-identical |
| V6 | Written, not run: needs a human-authorised token | - |
| V7 | Written, not run: needs a human-authorised token | - |
| V8 | **Measured without Claude** (raw MCP over stdio). No guard extension needed | `search_for_pattern` is not offered in the `claude-code` context; `find_referencing_symbols` needs `relative_path`, peak tsserver 348 MiB |

### V1: in-place `start.sh` (pass) and Serena check (not run)

`pnpm` was a shim on `PATH` that logs its arguments (no install, no network); everything else was the real script and real git against the bare origin.

| Step | Command | Result |
| --- | --- | --- |
| New run | `start.sh 900 fix waves-probe --in-place` | exit 0; `BRANCH=fix/900-waves-probe`, `CHECKOUT=/workspace/repo`, `MODE=new`; HEAD on that branch in `/workspace/repo`, upstream `origin/fix/900-waves-probe`, one worktree only; shim log `pnpm install --frozen-lockfile (cwd /workspace/repo, lock dir: /tmp/agentdesk-verify.lock)`, so it ran under `pod-lock.sh` |
| File on the new branch | commit `sim1/probe.ts` on the branch | present at `/workspace/repo/sim1/probe.ts`, the path Serena's one server is rooted on |
| Dirty tree | tracked edit, then `start.sh 901 fix dirty-probe --in-place` | exit 3, `tree at /workspace/repo has uncommitted changes; not starting in place`; no branch created |
| Run touches the skill | `start.sh 902 … --in-place --touches .agent/skills/dev-build/phases/waves.md` | exit 0, `not in place: …`, `CHECKOUT=/workspace/repo-wt/902`; main checkout untouched |
| Install fails | `PNPM_FAIL=1 start.sh 903 fix fail-probe --in-place` | exit 1, `install failed; went back to main and removed the new branch, safe to retry`; branch gone locally and on origin |
| Resume | `start.sh 900 --resume fix/900-waves-probe --in-place` | exit 0, `CHECKOUT=/workspace/repo`, `MODE=resume`, `BEHIND=0`, `AHEAD=1` |

Not run: the subagent's Serena check (`Serena: usable (project /workspace/repo)`, scoped `find_symbol` finding `waveProbe` in the new file). It needs a Claude session.

### V3: concurrent `commit-task.sh` (failed, then passed after the retry change)

3 shells (tasks A, B, C owning `sim/A/`, `sim/B/`, `sim/C/`) x 20 loops. Each loop writes a new `sim/<t>/f<i>.txt`, appends to `sim/<t>/log.txt`, records both sha256 values, then runs `commit-task.sh own.json <t> msg`. A fourth shell runs `git status --porcelain` in a loop. The formatter is replaced through `COMMIT_TASK_FIX` by a stub that still runs through `pod-lock.sh` and prints `fix: clean.` (no `node_modules` in the clone), so the pod lock and the git lock are both exercised. Checks: one commit per loop holding exactly its two paths, one `Task: <t>` trailer, committed blobs equal to the recorded hashes, final tree equal to the files on disk, clean tree.

| Run | Status loop | Commits | Retries | Failed past 10 retries | Hash / final tree | Time |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | plain `git status`, no pause (13,021 runs) | **59/60** | 114 | **1** (C loop 10: `Unable to create '.git/index.lock': File exists`) | C loop 10's file went into C loop 11's commit; all other commits exact; final tree equal, clean | 70 s |
| 4 (repeat of 1) | same | **57/60** | 110 | **3** (A 9, B 13, C 6) | same pattern: each failed loop's file went into that task's next commit; final tree equal, clean | - |
| 2 | `GIT_OPTIONAL_LOCKS=0 git status`, no pause (923 runs) | 60/60 | 0 | 0 | all exact, clean | 6 s |
| 3 | plain `git status` every 0.5 s | 60/60 | 1 | 0 | all exact, clean | 7 s |

Run 2 head `c98fdf8b`, run 3 head `7ba8a6f4` (simulation repo only).

Reading: no edit was ever lost or mixed into another task's commit, but the spec's pass line ("no `index.lock` failure past retries") fails when something runs plain `git status` without pause during a wave: that `git status` refreshes the index and takes `index.lock` most of the time, and `commit-task.sh` gives up after 10 retries of 1 to 2 s. The task's commit then fails (exit 1), which the orchestrator treats as a technical failure; the work stays in the tree and its next commit takes it. Agents in a wave are told to use `GIT_OPTIONAL_LOCKS=0` for read-only git (run 2 shows that is enough), so this needs a tool outside those rules to hit it. This run left the script as it was; the retry was then changed in `a44a000e` and V3 re-verified (below).

**Re-run after the retry change (commit `a44a000e`).** `commit-task.sh` now tries up to 30 times with a random 0.2 to 1 s wait between tries (it still frees the git lock between tries, never removes `index.lock`, and exits 1 when the lock never goes away). Same setup as run 1: local bare origin, temp clone, 3 shells x 20 loops on `sim/A/`, `sim/B/`, `sim/C/`, a fourth shell running plain `git status --porcelain` with no pause, formatter stub through `pod-lock.sh`. Checks per loop: the commit holding `sim/<t>/f<i>.txt` holds exactly that file and `sim/<t>/log.txt`, both blobs equal the recorded `git hash-object` values, the message ends with a single `Task: <t>`; plus clean tree at the end.

| Where | Run | Commits | Exact | Failed past retries | Retries (highest try number) | Status runs | Time |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Pod image (`agentdesk-runner:dev`, 2 GiB, git 2.39.5, bash 5.2) | 1 | 60/60 | 60 | 0 | 59 (9) | 17,979 | 19 s |
| Pod image | 2 | 60/60 | 60 | 0 | 60 (4) | 13,022 | 18 s |
| Pod image | 3 | 60/60 | 60 | 0 | 62 (6) | 17,267 | 22 s |
| macOS (git 2.55, bash 3.2) | 1 | 60/60 | 60 | 0 | 53 (9) | 1,849 | 39 s |
| macOS | 2 | 60/60 | 60 | 0 | 64 (9) | 1,799 | 36 s |
| macOS | 3 | 60/60 | 60 | 0 | 57 (6) | 1,837 | 35 s |

For comparison, the old budget (`COMMIT_TASK_RETRIES=10`, a fixed 1.5 s wait) in the same harness gave 60/60 in one pod run (highest try 5) and one macOS run (highest try 10, the old limit): the failure is random, so these two runs did not hit it, but the macOS one used the whole old budget. The highest try seen with the new defaults is 9 of 30.

### V5: kill a builder mid-wave (pass)

A base commit gives C a tracked file. A and B each run 8 commit loops (0.3 s apart). C's builder appends to its tracked file, writes two new files (one in a new subfolder), and is `kill -9`ed before its next edit and before any commit. Then, while A and B keep committing:

- `commit-task.sh --stash own.json C`: exit 0, `STASH=dev-build task C`; `stash@{0}` holds exactly `sim5/C/n1.txt sim5/C/sub/n2.txt sim5/C/tracked.txt`; `git status -- sim5/C` empty.
- A and B: 16/16 commits, each with exactly its own file and the recorded hash; 0 commits touch `sim5/C/`.
- `commit-task.sh --pop own.json C`: exit 0; `sha256sum -c` of C's three files: byte-identical; no `dev-build task C` stash left; status shows ` M tracked.txt`, `?? n1.txt`, `?? sub/` again; nothing else dirty.

### V8: unscoped Serena tools (measured without Claude)

`RUNNER_ENABLE_SERENA=1 RUNNER_SETUP_PROFILE=minimal bash scripts/runner-setup.sh` in the container (51 s, exit 0, no token), so `node_modules` is installed. A small Node client started the registered server (`serena start-mcp-server --context claude-code --agent-interface tools --project /workspace/repo`) over stdio, called tools directly, and read `VmRSS`/`VmHWM` from `/proc` and `oom_kill` from `memory.events` after each call. Container limit 4 GiB. `oom_kill` stayed 0 throughout. (cgroup `memory.current` includes page cache from the install, so the per-process numbers are the ones to read.)

| Call (fresh server each run) | Time | Serena (python) | tsserver (largest / second) | ts-lsp wrapper |
| --- | --- | --- | --- | --- |
| scoped `find_symbol withOrg` in `packages/db/src/withOrg.ts` | 3.6 s | 113 MiB | 176 / 144 MiB | 61 MiB |
| then `find_referencing_symbols withOrg` (used in 107 files) | 2.5 s | 113 MiB | **348** / 177 MiB | 61 MiB |
| `search_for_pattern` (no path) | - | `Unknown tool: search_for_pattern` | - | - |
| reference: **unscoped** `find_symbol withOrg` (cache deleted first) | 41.9 s | 587 MiB (peak 678) | 1,345 MiB (**peak 2,015**) / 508 MiB | 156 MiB (peak 196) |
| then `find_referencing_symbols withOrg` | 24.3 s | 589 MiB | 1,337 / 164 MiB | 103 MiB |

Tools the `claude-code` context offers: `replace_content replace_in_files replace_symbol_body insert_after_symbol insert_before_symbol get_symbols_overview find_symbol find_referencing_symbols find_implementations find_declaration get_diagnostics_for_file rename_symbol safe_delete_symbol` plus memory and onboarding tools. `find_referencing_symbols` requires `relative_path`.

Decision: **do not extend the guard.** `search_for_pattern` does not exist in the pod's context, and `find_referencing_symbols` is always anchored to one file; even for a symbol used in 107 files it added about 200 MiB to one tsserver (about 700 MiB for the whole Serena stack). The unscoped `find_symbol` the guard already blocks is the expensive one (about 3.4 GiB of peak RSS summed across the Serena processes). The LLM part of V8 (agents choosing these tools in a real run) was not run.

## Not run, and the exact step for a human

All need a Claude token that a human authorises. Load it into the container's environment without printing it (as in the handoff: `podman run -e CLAUDE_CODE_OAUTH_TOKEN …` from a shell where the human exported it), then, in `/workspace/repo` of the simulation container after `RUNNER_ENABLE_SERENA=1 RUNNER_SETUP_PROFILE=minimal bash scripts/runner-setup.sh`:

| # | Step |
| --- | --- |
| V1 (Serena part) | After `start.sh 900 fix waves-probe --in-place` and a commit adding `sim1/probe.ts` with `export function waveProbe()`, run `claude -p "Spawn one subagent. It runs the Serena check from .agent/code-tools.md and reports its check line, then calls find_symbol waveProbe with relative_path sim1/probe.ts." --permission-mode bypassPermissions`. Pass: `Serena: usable (project /workspace/repo)` and the symbol found. |
| V2 | `podman update --memory 2g --memory-swap 2g <ctr>`, then an orchestrator `claude -p` that spawns K=2 Implementer-like subagents at once, each doing scoped Serena reads and `replace_symbol_body` on its own file and one `bash .agent/skills/dev-build/scripts/pod-lock.sh pnpm --filter <pkg> exec vitest run <file>`; sample `/proc/*/status` every second and read `oom_kill` from `/sys/fs/cgroup/memory.events` before and after. Repeat at 4g with K=3. Pass: `oom_kill` +0 at the chosen K; record peak RSS per process. |
| V4 | Two subagents at once: A edits `x.ts` with the Edit tool; B then reads `x.ts` through Serena (`find_symbol` with `include_body`) and runs `replace_symbol_body` on `y.ts` while A edits `x.ts` again. Pass: B's read shows A's first change, and `x.ts` on disk ends with A's edits. |
| V6 | Run the real `/dev-build` on a fixture plan (one contracts task alone, 2 parallel tasks, 1 e2e task) with `gh` and the board script replaced by stubs on `PATH` and `origin` the local bare repo. Pass: 3 waves, 4 `Task:` commits, gates green, 2 review rounds, branch pushed to the bare origin. |
| V7 | During V2's or V6's wave, `ps -eo pid,ppid,rss,args` every few seconds. Record whether each subagent adds its own process (claude, Serena, tsserver) and feed it into the K rule. |
| V8 (LLM part) | During V6, count the Serena calls agents make (`grep -c` in the session logs) by tool, and confirm no tree-wide call outside the guard appears. |

## Open

- V3: resolved by waiting longer (30 tries, 0.2 to 1 s jitter; see the re-run above). Agents still use `GIT_OPTIONAL_LOCKS=0` for read-only git.
- K and the Serena rules were not changed (Step 4): V2, V4 and V7 were not run, and V8's result keeps the guard as it is.
