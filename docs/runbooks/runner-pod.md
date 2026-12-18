# Run the tests inside a runner pod

How an agent working on this repo inside an Agent Desk runner pod runs unit, integration and e2e tests. The pod is generic and hardened (uid 10001, all capabilities dropped, no root, no Docker socket, no devbox/Nix, no user namespaces), so this repo's setup script installs what the tests need, rootless, under `$HOME`, and the tests use local Postgres and Temporal binaries instead of containers.

**Applies to:** agents (and people debugging them) in a runner pod. On your own machine use devbox ([local-dev.md](local-dev.md), [tests-and-e2e.md](tests-and-e2e.md)). Test rules: [testing.md](../conventions/testing.md) §4.

## 1. Find out where you are

```sh
pnpm env:detect          # or: bash scripts/detect-env.sh [--json]
```

It prints `key=value` lines and always exits 0:

| Key                                                    | Meaning                                                                                                       |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `mode`                                                 | `runner-pod` (Job env `AGENTDESK_*`, or uid 10001 in `/workspace`), `human-devbox`, `human-docker`, `unknown` |
| `docker_engine`, `devbox`                              | a container engine answers / devbox is on PATH                                                                |
| `postgres_bin`, `temporal_cli`, `temporal_test_server` | the rootless test tools from step 2 are installed                                                             |
| `chromium`                                             | a Playwright Chromium is installed                                                                            |
| `env_sourced`                                          | `scripts/runner-env.sh` is loaded in this shell                                                               |
| `mem_limit_mib`, `mem_used_mib`, `mem_headroom_mib`    | from the pod's cgroup                                                                                         |
| `disk_free_repo_mib`, `disk_free_home_mib`             | `df` of the repo and `$HOME`                                                                                  |
| `tests`                                                | what to run here                                                                                              |

Not `runner-pod`? Stop here and use [tests-and-e2e.md](tests-and-e2e.md).

## 2. Set up (once per pod)

The project's setup script normally does this; rerunning is safe and skips what is done.

```sh
RUNNER_SETUP_PROFILE=test bash scripts/runner-setup.sh
```

| Profile   | Adds                                                                             | Lets you run                                                  |
| --------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `minimal` | pnpm, `.env`, `pnpm install`                                                     | `pnpm typecheck`, `pnpm lint`, most unit tests                |
| `test`    | (default) Postgres 18 binaries, Temporal CLI 1.10.1, Temporal test server 1.40.0 | `pnpm test`, `scripts/runner-stack.sh`, `pnpm test:e2e:local` |
| `full`    | Playwright Chromium headless shell + its system libraries and a font             | the Playwright suites (`e2e/local`, `e2e/mock`)               |

Every download is pinned and sha256-checked before it is unpacked; a mismatch stops the script. The Debian libraries come through apt (state under `$HOME`, verified against the signed archive index) and are unpacked with `dpkg -x`, never installed. Tools land in `~/.local/opt/runner-tools` (`RUNNER_TOOLS_DIR`) and `~/.cache/ms-playwright`.

The worker's Temporal tests (`createLocal`, `createTimeSkipping`) run as **unit** tests, so with `minimal` they try to download a server at test time. Use `test` or better when the change touches `apps/worker`.

## 3. Run the tests

Agents run named test cases only ([AGENTS.md](../../AGENTS.md)); commands here that run a file or a suite are for people and CI.

In every new shell, load the env first (the memory caps reach an agent's shells without it, §5; the tool paths below do not). It sets `TEST_PG_MODE=local`, `TEST_PG_BIN_DIR`, `TEMPORAL_CLI_PATH`, `TEMPORAL_TEST_SERVER_PATH`, and for `full` also `LD_LIBRARY_PATH`, `FONTCONFIG_FILE` and `PLAYWRIGHT_BROWSERS_PATH`:

```sh
source scripts/runner-env.sh
pnpm typecheck
pnpm test:unit                                  # always
pnpm test                                       # unit + integration
pnpm --filter @agentdesk/db test:integration    # one package
node scripts/fix-changed.mjs                    # instead of `devbox run fix`
```

With `TEST_PG_MODE=local`, every `startPg()` starts its own throwaway Postgres on a free loopback port (data dir under the OS temp dir, deleted on `stop()`), so packages that turbo runs at the same time never share roles. Roles, passwords and migrations are the same as with Testcontainers; `appUrl` still connects as `agentdesk_app`, so RLS is tested the same way.

## 4. Run the local e2e

```sh
scripts/runner-stack.sh up        # Postgres :54329, Temporal :7233 (namespace agentdesk), migrate, api :3000, worker
pnpm test:e2e:local               # scripts/e2e-local.ts
pnpm --filter @agentdesk/web exec playwright test e2e/local   # needs the full profile; Playwright starts Vite itself
scripts/runner-stack.sh status
scripts/runner-stack.sh down      # also stops KUBE_MODE=fake run "pods"
```

Everything listens on 127.0.0.1. State, logs and PID files are in `.agentdesk/runner-stack/` (`RUNNER_STACK_DIR`); logs are in its `logs/` folder. `RUNNER_STACK_APPS=0` starts only Postgres, Temporal and the migration. The stack uses the ports and the Postgres admin login from `.env.example`; keep them if you edit `.env`. The stack ignores a `BOT_NAME` exported in the shell (the pod's own QA identity); set it in `.env` to change the bot login.

The mocked suite needs no stack: `pnpm --filter @agentdesk/web test:e2e:mock` (full profile).

## 5. Budget

Measured on 2026-11-16 in the runner image (arm64, `--user 10001 --cap-drop ALL --security-opt no-new-privileges --memory 4g`, network off after setup). `memory.peak` is the container cgroup's peak and includes page cache, so it overstates what the pod must really hold.

| Step                                           | Time      | `memory.peak` | Disk                                                                        |
| ---------------------------------------------- | --------- | ------------- | --------------------------------------------------------------------------- |
| Setup `full` from scratch (pnpm install ~33 s) | 69 s      | 2.1 GiB       | 2.4 GB total (repo + node_modules 0.9 GB, pnpm store 0.9 GB, tools 0.57 GB) |
| Setup rerun (everything installed)             | 3 s       |               |                                                                             |
| `test` profile tools only                      | ~9 s      |               | 254 MB (Postgres 60, Temporal CLI 112, test server 82)                      |
| `full` adds Chromium + libraries               | ~25 s     |               | 316 MB                                                                      |
| `pnpm test` (all packages, unit + integration) | not timed | 2.9 GiB       |                                                                             |
| `runner-stack.sh up`                           | 20 s      | 0.9 GiB       |                                                                             |
| `pnpm test:e2e:local` on the stack             | 30 s      | 1.7 GiB       |                                                                             |
| Playwright `e2e/local` on the stack (\*)       | 94 s      | 2.4 GiB       |                                                                             |

(\*) Run with network on: the app loads Google Fonts, and with no network the spec's "no console errors" check fails on `ERR_INTERNET_DISCONNECTED`. Everything else passed with the network off.

The table was measured under a 4 GiB cap, before the caps below. The default run pod is 2 GiB (`RUN_POD_MEMORY_LIMIT`, 2026-11-19) and a project sets its own size; nothing in this repo changes that limit. A run was OOM-killed at 2 GiB by the root `pnpm typecheck`, whose two parallel `tsc` processes (~700 MB each) plus the agent filled the pod. A small pod does not fit two heavy steps at once: run `pnpm test` with the stack down, and keep the caps below. It has not been re-measured at 2 GiB.

**Caps.** vitest, turbo and Playwright size their pools from the host's CPU count and memory, not the pod's, so `scripts/runner-env.sh` caps what one command fans out to, from the pod's own cgroup (`memory.max`, `cpu.max`):

| Variable                             | Value                                                                                                                 |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `NODE_OPTIONS=--max-old-space-size=` | the limit in MiB minus 1800, at least 1024, at most 2560 (4 GiB pod: 2296; no limit: 2560). A ceiling, not a reserve. |
| `VITEST_MAX_WORKERS`                 | 1 under 6144 MiB, else 2; never more than the pod's CPUs (the cgroup quota, not `nproc`, which shows the node's)      |
| `E2E_WORKERS`                        | 1                                                                                                                     |
| `CHECK_CONCURRENCY`                  | 1                                                                                                                     |

A value you already set wins. The caps reach every shell an agent opens, not only one that sourced the file: on a pod, `scripts/runner-setup.sh` copies them into the `env` of `.claude/settings.local.json` (`scripts/runner-agent-env.mjs`), which Claude Code applies to each command, so a bare `pnpm` is capped too. `AGENTDESK_CAPS` (`<limit MiB>:<heap>`) marks them as derived: when the pod was resized since, sourcing `runner-env.sh` derives them again, and a setup rerun rewrites the file. Not verified in a real pod session: that Claude Code passes `NODE_OPTIONS` from that `env` to its shells. Other agents (Codex, OpenCode) do not read that file: there, source `runner-env.sh`. The root `pnpm test`, `typecheck`, `lint` and `test:unit` pass `--concurrency=${CHECK_CONCURRENCY:-2}` to turbo, so the cap is 1 in a run pod and 2 elsewhere. A pod that goes over its limit is killed by the kernel (exit 137); the run then resumes by itself up to the agent's "Automatic resumes after a crash" (default 5), and shows as paused after that. Under full parallel load (`turbo run test` on 4 CPUs) a few timing-sensitive tests (web route tests with the 5 s default timeout, the worker's "multi-MB scrollback in linear time") can time out; they pass when rerun alone (`pnpm --filter <pkg> test <file>`).

## 5a. Memory guard

The pod's cgroup has no swap and `memory.oom.group=1`: when one process overflows the limit, the kernel kills the whole pod (exit 137), the run resumes with an empty `/tmp`, and after "Automatic resumes after a crash" it shows as paused. About 2.1 GiB is always in use during a run with Serena on (Serena and its TypeScript server about 1.4 GiB, the agent about 0.5 GiB, the rest about 0.25 GiB), and the web `tsc` alone needs about 2 GiB of heap: in a 4 GiB pod one heavy step at a time is all that fits, and not always. `scripts/mem-guard.sh` keeps a step from taking the pod with it. It never changes the limit.

```sh
. scripts/mem-guard.sh && mem_guard_retry auto pnpm --filter @agentdesk/web typecheck   # in a script
bash scripts/mem-guard.sh run auto pnpm --filter @agentdesk/web exec vite build --mode mock   # from any shell
bash scripts/mem-guard.sh status                                                           # MEM: used/limit MiB
```

What it does for one command:

1. **Waits for room.** Used memory is `memory.current` minus `inactive_file` (cold page cache). It waits until the step's budget is free, at most `MEM_GUARD_MAX_WAIT` (300 s), and stops waiting once used memory has not dropped for `MEM_GUARD_STALL` (10 s): heavy commands already take turns, so room only appears when something is still ending. A step that still lacks room runs anyway, with a `MEMGUARD: … starts with N MiB free` line.
2. **Watches.** It samples every `MEM_GUARD_INTERVAL` (2 s) into `mem.tsv`. At `MEM_GUARD_KILL_PCT` (92%) of the limit it stops the command's own process group (TERM, then KILL after `MEM_GUARD_GRACE`, 5 s), prints `MEMGUARD: stopped <step> at <used>/<limit> MiB` and returns **75**. Nothing else is touched. A burst faster than one sample can still beat it: it is a guard, not a guarantee.
3. **Tries once more** (`mem_guard_retry`, which every caller below uses) with `VITEST_MAX_WORKERS=1` and `--pool=forks` for vitest, `--workers=1` for Playwright. A second stop returns 75 and `MEMGUARD: … stopped for memory twice: no result (memory), not a test failure`.

**Exit 75 / `MEMGUARD` is "no result", never a failed test and never a pass.** `verify.sh` and `pr-gates.sh` print `MEMGUARD: <job> …` and, when nothing else is red, end with `VERIFY: MEMGUARD` and exit 75; `e2e-changed.sh` exits 75 the same way. Run that command again alone; if it still does not fit, the step is too big for this pod: leave it to CI and say so, or split it. Do not raise a limit.

Budgets (free MiB a step should find; **estimates** from one 4 GiB pod, `MEM_GUARD_NEED_<STEP>` overrides one):

| Step (how a command is recognised)        | Budget | Variable                    |
| ----------------------------------------- | ------ | --------------------------- |
| typecheck (`typecheck`, `tsc`)            | 2200   | `MEM_GUARD_NEED_TYPECHECK`  |
| lint (`lint`, `eslint`)                   | 1200   | `MEM_GUARD_NEED_LINT`       |
| vitest                                    | 900    | `MEM_GUARD_NEED_VITEST`     |
| `vite build`                              | 1200   | `MEM_GUARD_NEED_VITE_BUILD` |
| playwright                                | 1200   | `MEM_GUARD_NEED_PLAYWRIGHT` |
| stack up (`runner-stack.sh up`)           | 1000   | `MEM_GUARD_NEED_STACK_UP`   |
| anything else (an install, `fix-changed`) | 300    | `MEM_GUARD_NEED_OTHER`      |

Where it is wired: `pod-lock.sh` (every command, so also dev-review's `pod-run.sh`), every job of `verify.sh` and `pr-gates.sh`, each step of `e2e-changed.sh` (stack up, `vite build --mode mock`, each Playwright run, with `--workers=1` on a pod), and the Gate verifier's e2e commands, which run under `pod-lock.sh --hold` and so use the `bash scripts/mem-guard.sh run auto …` form. With no memory limit (your own machine, or no cgroup v2 files) every call just runs the command.

**Serena.** The guard never shuts Serena down and never restarts it on a schedule. Only as the last resort, on the second try of a command that still lacks room after waiting, when Serena (its server, proxy and TypeScript server together) holds more memory than any other process and what a restart gives back (what it holds above `MEM_GUARD_SERENA_FRESH_MIB`, 550) would cover the step's budget, it runs `scripts/serena-power.sh restart`: Serena finishes its calls in flight, stops, starts again on the same project and answers before the command goes on. At most once per command and once per `MEM_GUARD_SERENA_EVERY` (600 s, a safety against loops). It prints `MEMGUARD: restarted Serena (freed ~N MiB)` and logs a `serena-restart` row. **A Serena call that fails right after that line is retried after a few seconds; it does not mean Serena is gone.** `MEM_GUARD_SERENA=off` switches this off.

**`mem.tsv`.** `<git dir>/dev-build/mem.tsv` (`git rev-parse --git-path dev-build`): on the pod's volume, so it survives a killed pod, and inside the git dir, so it is never committed. Columns: `time event step used_mib limit_mib need_mib`; events are `wait`, `start`, `sample`, `kill`, `end:<exit code>` and `serena-restart` (its last column is the MiB freed). Over 4 MB it is moved to `mem.tsv.1`. After an exit 137, the last rows show what ran and how full the pod was. The run's other state is there too on a pod (the ledger, `VERIFY_LOG`, findings files); only the lock stays in `/tmp`, so it dies with the pod.

**The watchdog** (`watchdog.mjs tick`) adds a `MEM:` line (used/limit MiB, `memory.peak`, the `max` and `oom_kill` counts of `memory.events`) and a `TOP:` line (the 5 largest processes by resident memory, program names only). It only reads.

**How to tune.** Read `mem.tsv` first. A step that is stopped although the pod had room: raise `MEM_GUARD_KILL_PCT` a little (the last 8% is the margin for one sample interval). A step that starts without room and is then stopped: its budget is right and the pod is too full, so look at `TOP:`. A long wait that never helps: lower `MEM_GUARD_STALL`. A budget that is clearly off in the `sample` rows of that step: set `MEM_GUARD_NEED_<STEP>`. `MEM_GUARD=off` runs everything unguarded (not on a pod you care about).

**Typecheck and lint on a pod.** A bare `pnpm … typecheck`, `pnpm … lint`, `turbo run typecheck|lint` or `tsc` typed by an agent is denied by `scripts/test-scope-guard.mjs` on a runner pod: they run under `pod-lock.sh` (or `pod-run.sh … run`), one at a time and guarded, or inside `verify.sh`. `dev-build` builders do not run them at all. `tsc --incremental` was not added: it shortens a rerun but a cold run holds the same program in memory, and no pod measurement shows a lower peak.

## 6. Optional: Serena (semantic code tools)

Serena gives Claude Code symbol-aware tools (find a symbol, find its references, edit by symbol) on top of language servers. It is off by default. Turn it on for a pod by setting one variable when you run setup; it works with every profile, including `minimal`:

```sh
RUNNER_ENABLE_SERENA=1 RUNNER_SETUP_PROFILE=minimal bash scripts/runner-setup.sh
```

Valid values are unset, `0` and `1`; anything else stops setup with exit 64. The work is done by `scripts/runner-serena.sh`, which only runs on Linux and only when the `claude` CLI is on `PATH` (otherwise it prints a message and skips).

What setup installs and writes, as the runner user:

| Where                                | What                                                                                                                                                  |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `~/.local/bin`                       | `uv` 0.9.28 (sha256-checked release) and the `serena` command (registered by absolute path)                                                           |
| `~/.local/share/uv`                  | the Serena tool environment (`serena-agent` 2.1.0, with a uv-provided Python 3.12)                                                                    |
| `~/.serena`                          | Serena's own config and caches, created on first use; setup also copies `contexts/claude-code-search.yml` here (see "Serena context" below)           |
| `~/.claude.json` (user scope)        | the `serena` MCP server entry, with `--context claude-code-search`, `--agent-interface tools` and `--project-from-cwd` (no pinned path)               |
| `<repo>/.serena`                     | Serena's project data, with the `typescript` language server set in `project.yml`; the script adds it to `.git/info/exclude` so it is never committed |
| `<repo>/.claude/settings.local.json` | Serena's four Claude Code hooks and `env.ENABLE_TOOL_SEARCH`, merged into the file (already in this repo's `.gitignore`)                              |

Things to know:

- Serena line numbers are 0-based. Claude Code's own file tools are 1-based.
- The first use of a language downloads that language's server, so the pod needs network access then. Nothing is prefetched at setup. The first symbol query on a fresh pod is slow (about 1 to 2 minutes in a measured run) while the server starts and indexes.
- Without a language server in `.serena/project.yml` (`language_servers: []`) every symbol query returns `[]` and the agent falls back to grep. Setup sets `typescript`; it fills in an empty list but keeps one set by hand.
- Check it: `uv tool list` shows `serena-agent v2.1.0`, and `claude mcp get serena` shows `Command:` (the absolute path of `serena`, because the agent's `PATH` has no `~/.local/bin`) and the `Scope: User` and `Args:` lines with `--project-from-cwd`. For the hooks, `grep -c serena-hooks .claude/settings.local.json` prints 4 (if you added no other lines that mention `serena-hooks`).
- When it takes effect: Claude Code reads its MCP servers when it starts. On a fresh pod it works when setup runs as the project's `SETUP_SCRIPT` (before Claude starts). If you run setup in a live session, Serena appears after the next resume or restart.
- Time: setup is capped by `SETUP_TIMEOUT_SECONDS` (default 600). The uv and Python download alone measured 66 to 112 seconds, so keep headroom with the other profile steps. A rerun is cheap but not free: `claude mcp get` health-checks the server, which starts it once per rerun.
- Failure is fail-closed: if Serena setup fails (download, sha256 mismatch, `claude mcp add`), `runner-setup.sh` stops with that error under `set -e`, so a pod that opted in never looks ready without Serena. Fix the cause and rerun, or unset the flag.
- Lifecycle: everything lives on the pod's volume, so it survives a resume. A recreated volume starts empty: rerun setup with the flag. Rerunning does not reinstall or re-register when Serena is already at the pinned version and registered for this checkout, but every run still rewrites `.claude/settings.local.json` (re-formatted as 2-space JSON).
- Upgrade: bump `SERENA_VERSION` (and `UV_VERSION` plus both sha256 values if uv moves) in `scripts/runner-serena.sh`, then rerun setup. A changed pin reinstalls.
- Serena context: the pod registers Serena with `--context claude-code-search`, not the stock `claude-code`. `scripts/serena-contexts/claude-code-search.yml` is a copy of the stock 2.1.0 context minus the `search_for_pattern` exclusion, with a reworded `description:` line; setup copies it to `${SERENA_HOME:-~/.serena}/contexts/` on every run (Serena loads a custom context by name from there; the registration does not pass `SERENA_HOME`, so if you set it for setup, set it the same in the environment Claude Code starts the server from), and the registration check compares the `Args:` line, so a pod still registered with `--context claude-code` is re-registered. When you bump `SERENA_VERSION`, re-copy the stock context and remove only that exclusion. Checked offline with Serena 2.1.0: the stock context offers 21 tools, the copy 22, and a scoped `search_for_pattern` returns matching lines. Not verified: pod memory with unscoped searches (pass `relative_path`), and how often agents use it. `search_for_pattern` takes context-line options; the search guard does not see Serena calls, so it cannot limit them. `scripts/local-serena.sh` (Mac) still uses the stock `claude-code` context.
- Proxy and memory: Claude Code never reconnects a stdio MCP server that dies, so a killed Serena would be gone for the rest of the session (`dev-build` run 220, issue #423). Setup therefore registers `scripts/serena-mcp-proxy.mjs`, which stays up and runs Serena behind it. `bash scripts/serena-power.sh down` stops Serena (frees most of its memory; the tools stay listed), `up` starts it, `status` prints `up` or `down`. Any Serena call while it is down starts it again by itself, and so does a crash. Use `down` only for a step that reads no code; never `kill` Serena. `restart` is `down` then `up`: the memory guard (§5a) uses it as its last resort, and a Serena call that fails right after a `MEMGUARD: restarted Serena` line is retried after a few seconds. Verified in a pod-image container with a real Claude Code 2.1.323 session: call, `down`, call, status `up`. Set `SERENA_PROXY_LOG=<file>` to log what the proxy sees.
- Hooks: setup adds the four hooks from [Serena's Claude Code setup](https://oraios.github.io/serena/02-usage/030_clients.html), to get the agent to use Serena. Each calls `serena-hooks` by its quoted absolute path:
  - `remind` (`PreToolUse`, every tool) nudges the agent to use Serena after repeated searches or code reads, shell ones included. It denies one tool call, then waits at least 2 minutes before it can deny again.
  - `auto-approve` (`PreToolUse`, `mcp__serena__*`) approves Serena's tools in `acceptEdits` or `auto` mode. Runs use `bypassPermissions`, so it has no effect there.
  - `activate` (`SessionStart`) prompts the agent to activate the project and read Serena's instructions.
  - `cleanup` (`SessionEnd`) removes the session's hook data.
- Guard hook: setup also adds `scripts/serena-guard.mjs` as a `PreToolUse` hook with the matcher `mcp__serena__.*find_symbol`. It denies a `find_symbol` call with no `relative_path`, because an unscoped search walks the whole checkout (measured: Serena about 520 MiB with scoped calls, about 1.5 GiB after one unscoped `find_symbol`; the `claude` process about 250 MiB). Pass a file or directory. It covers `find_symbol` only. `search_for_pattern` is offered through the custom context (see "Serena context" below; the stock `claude-code` context excludes it); `find_referencing_symbols` and the other Serena tools are not guarded, and what agents call in a real run is unverified.
- Search guard hook: setup also adds `scripts/serena-search-guard.mjs` as a `PreToolUse` hook with the matcher `Bash|Grep`. In this checkout it denies `cat`, `head`, `tail`, `sed`, `awk`, `grep` and `rg` on `.ts`/`.tsx` files, recursive `grep`/`rg` over `apps`, `packages`, `scripts` and `images`, and the Grep tool over TypeScript; the message says the whole command line was blocked and nothing in it ran, and names the Serena symbolic read tools first, `search_for_pattern` only as a last resort (Serena's own `remind` hook counts it as a grep and denies a run of three), and the edit (`replace_content`, `replace_symbol_body`, `insert_after_symbol`, `insert_before_symbol`) tools. Scripting one-liners (`python3`, `perl`, `ruby`) are judged per command, so a test run or `git diff` on the same line as an edit script is not a read, and `perl -i`/`-pi`/`-0pi` count as writes, like `sed -i`. It allows writes (`>`, `sed -i`), a recursive search that excludes both `--exclude=*.ts` and `--exclude=*.tsx` or whose paths hold no TypeScript (a glob or variable path still counts as code), other trees (a run worktree), docs and config, the Read tool (Edit needs it) `git grep` of a named ref other than the checkout (`origin/main`, a sha, `HEAD~1`), and any command that contains the shell comment `# serena-fallback: <what failed>` (the escape for a Serena call that failed; it must be a real comment with a non-empty reason, so a bare word, `echo serena-fallback`, a quoted string or an empty reason is denied, and it is added only after a failed attempt, never in advance). Measured in the `/dev-build 336` simulation: with haiku builders and no guard, 15 of their Bash commands read code with `cat`/`sed`/`grep` and one Serena call was made.
- Worktrees: Serena starts with `--project-from-cwd` ([Serena and git worktrees](https://oraios.github.io/serena/02-usage/999_additional-usage.html)). It walks up from the folder Claude started in to the nearest one holding `.serena/project.yml` or `.git`, and a worktree has its own `.git` file, so a worktree (Claude Code's own under `.claude/worktrees/`, or a run worktree) gets its own project instead of the original checkout's. A worktree needs no setup: Serena writes its `.serena/project.yml` on first start and detects `typescript`. Checked offline with serena-agent 2.1.0: a fresh worktree, and one nested under a checkout that has its own `.serena`, both answered `get_symbols_overview` for a file that exists only in the worktree. `.serena/` stays out of git (the shared `.git/info/exclude` covers every worktree): committing it, as the Serena docs suggest, would make every in-place start see an untracked file and refuse (`start.sh` and `commit-task.sh` need a clean tree). Not verified: whether a subagent gets its own Serena server rooted in its worktree or shares its parent's, which is rooted where the parent started. Check `Serena: usable (project <path>)` against your own folder, as [code-tools.md](../../.agent/code-tools.md) says, and use `serena-fallback` if it names another tree. The hooks live in the checkout's `.claude/settings.local.json`, which a worktree does not copy; Claude Code applies the session's hooks to its subagents.
- In-place runs: a `dev-build` run on a pod (`bash scripts/detect-env.sh`, or `pnpm env:detect`, says `mode=runner-pod`) works in place on this checkout, which is the project Serena starts on, so builders in a wave share that server. Several builders editing at once follow the limits in [code-tools.md](../../.agent/code-tools.md): owned files only, no `rename_symbol`, scoped calls. A ticket that changes `dev-build` itself uses a run worktree instead. How many builders a pod runs at once is in [waves.md](../../.agent/skills/dev-build/phases/waves.md).
- In-place reviews: `dev-review` on a pod checks the PR out on this checkout too, so its Reviewer, Receiver and CI fixer can use Serena ([sync.sh](../../.agent/skills/dev-review/scripts/sync.sh)). The checkout is then the PR under review, so a PR whose base is not `main`, or that changes `.agent/`, `.claude/`, `.serena/`, `scripts/`, `.mcp.json`, an `AGENTS.md` or a `CLAUDE.md`, gets a run worktree and no Serena. A run that stops on **Blocked** leaves the checkout on the PR branch. `dev-review` also needs the `superpowers` plugin under that name (`requesting-code-review`, `receiving-code-review`, `systematic-debugging`, `test-driven-development`).
- Serena calls the hooks alpha.
- Tool loading: Claude Code [defers MCP tools](https://code.claude.com/docs/en/mcp) until the agent searches for them, and in a real run with Serena on, no agent made a symbol query. Setup therefore sets `env.ENABLE_TOOL_SEARCH` to `"false"`, so tools load up front. This covers **every** MCP server in the pod, not only Serena, and uses more context. A value already set in `env` in `settings.local.json` is kept.
- Setup never edits `.claude/settings.json`. In `settings.local.json` it keeps your other settings and hooks, a rerun adds no duplicates, and a Serena hook with an old path is replaced. An empty or whitespace-only file counts as `{}`. If the file is not a JSON object, or its `hooks` or `env` section is malformed, setup stops and leaves the file untouched.
- Remove the hooks by deleting the `serena-hooks` entries from `.claude/settings.local.json`. Turning the flag off does not remove them. Like the MCP server, they apply when Claude Code starts.
- The script does not edit `CLAUDE.md` or `AGENTS.md`. A project that opts in should tell its agents when to use Serena, as the "Code tools" section of this repo's [AGENTS.md](../../AGENTS.md) does.

## 7. Troubleshooting

| Symptom                                                                      | Fix                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runner-setup: sha256 mismatch`                                              | Don't bypass it. Someone changed the file upstream, or a pin is stale: report it.                                                                                                                                    |
| `the Chromium pin is for 1.65.0`                                             | apps/web's Playwright moved; update the `CHROMIUM_*` pins in `scripts/runner-setup.sh` (version, revision, sha256 for both arches).                                                                                  |
| Integration test tries Docker (`Could not find a working container runtime`) | `source scripts/runner-env.sh` (sets `TEST_PG_MODE=local`) or rerun setup with `test`.                                                                                                                               |
| Worker test: `failed to download ephemeral server executable`                | Same: the env is not loaded, or the profile was `minimal`.                                                                                                                                                           |
| `runner-stack: postgres did not start`                                       | Read `.agentdesk/runner-stack/logs/postgres.log`; a stale server from another checkout may hold :54329.                                                                                                              |
| Terminal closes with `4409` in e2e                                           | The fake run pod was not recognised; check `logs/api.log` and `logs/worker.log`.                                                                                                                                     |
| Chromium: `SkFontMgr ... Not implemented` and the page closes                | `FONTCONFIG_FILE` is not set: `source scripts/runner-env.sh` (full profile).                                                                                                                                         |
| `runner-serena: skipping, the claude CLI is not on PATH`                     | Serena was not set up. Install or expose `claude`, then rerun setup with `RUNNER_ENABLE_SERENA=1`.                                                                                                                   |
| `runner-serena: claude mcp add failed`                                       | Serena is installed but not registered, and setup stopped with this error. Run the `claude mcp add --scope local serena -- ~/.local/bin/serena start-mcp-server ...` line by hand, or fix the cause and rerun setup. |
| Exit 75 and a `MEMGUARD:` line, or `VERIFY: MEMGUARD`                        | The memory guard stopped a command twice (§5a): no result, not a failure. Run it again alone; read `<git dir>/dev-build/mem.tsv` and the watchdog's `TOP:` line.                                                     |
| A Serena call fails right after `MEMGUARD: restarted Serena`                 | Retry it after a few seconds: the guard restarted Serena to free memory (§5a), it is not gone.                                                                                                                       |
| `typecheck`, `lint` or `tsc` is denied with "run only under the pod lock"    | Run it as `bash .agent/skills/dev-build/scripts/pod-lock.sh <command>` (§5a).                                                                                                                                        |
| Serena tool fails on first use of a language                                 | The language server download needs network access; allow egress and retry.                                                                                                                                           |
