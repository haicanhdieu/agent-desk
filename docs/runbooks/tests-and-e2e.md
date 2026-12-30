# Run tests and end-to-end checks

How to run unit, integration, mocked e2e and full local e2e tests. What to test and how to write tests is in [testing.md](../conventions/testing.md).

**Applies to:** anyone about to push, review or debug a failing check.

## 1. Before you push

```sh
devbox run fix          # before EVERY commit: prettier --write + eslint --fix on changed files, re-stages
devbox run fix-staged   # same, staged files only
devbox run check        # pnpm format:check && pnpm lint && pnpm typecheck && pnpm test
```

`fix` touches only the files changed in your working tree, so it's fast and never reformats unrelated code. If it exits non-zero, the remaining errors are ones the tools can't fix; fix just those and rerun. Don't run the repo-wide `devbox run format` in a feature commit.

All four `check` gates must pass before you ask for review ([git-workflow.md](../conventions/git-workflow.md)).

## 2. Unit and integration tests

Agents run named test cases only ([AGENTS.md](../../AGENTS.md)); commands here that run a file or a suite are for people and CI.

```sh
devbox run test                                              # every package, unit + integration (turbo, cached)
pnpm test:unit                                               # unit tests only, no Docker needed
pnpm --filter @agentdesk/db test:integration --shard=1/2     # one shard of a package's integration tests (what CI runs)
pnpm --filter @agentdesk/web test                            # one package
pnpm --filter @agentdesk/web test src/ds/Button.test.tsx     # one file
pnpm --filter @agentdesk/web exec vitest run -t "toRunSummary"  # by test name
pnpm --filter @agentdesk/web exec vitest                     # watch mode
```

Run these inside `devbox shell`, or prefix them with `devbox run --`.

- Backend integration tests start their own Postgres through Testcontainers, so a container engine must be running (`docker ps`). They do **not** use the dev database on 54329. Without a container engine (a runner pod), see [§4a](#4a-in-a-runner-pod).
- `pnpm test` doesn't need the dev stack running.
- Docker-backed tests are named `*.int.test.ts`; everything else is a unit test. `pnpm lint` checks the naming.
- On Podman, set `TESTCONTAINERS_RYUK_DISABLED=true` (see [testing.md](../conventions/testing.md) §4).
- In CI, shard counts live in `.github/ci-shards.json`. If a CI check fails, rerun the failing command from the job (names above) locally.
- If turbo replays a stale result, run `pnpm turbo run test --force`.

## 3. Mocked end-to-end (frontend only, no backend)

These are Playwright tests against the SPA running on MSW.

```sh
devbox run playwright-install   # once: downloads Chromium
devbox run e2e-mock             # vite build --mode mock + playwright test e2e/mock
```

To click through the mocked app by hand: `devbox run dev-mock`, then open http://localhost:5173.

## 3a. Run only the e2e for your change

While implementing, run just the specs you wrote or changed, never the full e2e. Write them first, and do not skip them. Titles below are the `test('...')` names in your spec.

```sh
# Mock e2e (UI changes, no Docker): build once, then run the one spec or title
pnpm --filter @agentdesk/web exec vite build --mode mock
pnpm --filter @agentdesk/web exec playwright test e2e/mock/run.spec.ts -g "<title>"

# Local e2e (behaviour across API, worker, runner or the fake pod): stack up first (§4), then
pnpm --filter @agentdesk/web exec playwright test e2e/local/run.spec.ts -g "<title>"
```

- `pnpm --filter @agentdesk/web test:e2e:mock` and `devbox run e2e-local` run every spec; they are for people and CI, not for agents. `scripts/e2e-local.ts` has no filter, so cover new cross-component behaviour with a Playwright local spec or a new scenario there.
- A local spec that needs short idle times uses the env from §4.
- Run identity: the worker gives each run pod `RUN_AUTHOR_NAME`, `RUN_AUTHOR_EMAIL` (the trigger person's commit identity, or the bot's). The fake pod runs no git, so the local spec only sees the `agentdesk: git identity` line in the pod log; commit author and trailer are tested with real git in `images/runner/test`. The worker, not the pod, writes `Authorized by` into the change request (`apps/worker/src/activities/authorized-by.ts`); `run-author.spec.ts` proves it on the fake SCM. `git commit --no-verify` skips the trailer hook (author and committer stay right).
- Two-phase local specs (`e2e/local/resources-over-allocated.spec.ts`, TC-25.4) skip phase 2 on a normal stack, so a plain run does not prove it. Run phase 1 (`-g "phase 1"`), restart the stack with the `RESOURCE_POOL_CPU_MILLICORES` value phase 1 prints (`scripts/runner-stack.sh down`, then `up`), then run phase 2 with `E2E_REQUIRE_OVER_ALLOCATED=1 pnpm --filter @agentdesk/web exec playwright test e2e/local/resources-over-allocated.spec.ts -g "phase 2"`. With that variable set, phase 2 fails instead of skipping.
- `e2e/local/run-credential-broker-outage.spec.ts` (BR-8, TC-8.1 to TC-8.3) runs in phases on one stack, in this order, because a project's setup test cannot pass while the broker is down. (1) Prepare with the broker up: `pnpm --filter @agentdesk/web exec playwright test e2e/local/run-credential-broker-outage.spec.ts -g "TC-8\.1 prepare"` (creates a project, finishes its setup, saves it in a state file). (2) Stop the broker (`process-compose process stop broker`, or `kill $(cat .agentdesk/runner-stack/broker.pid)` on the runner-pod stack). (3) Phase 1: `E2E_REQUIRE_BROKER_OUTAGE=1 pnpm --filter @agentdesk/web exec playwright test e2e/local/run-credential-broker-outage.spec.ts -g "TC-8\.1:"` (signs in on the saved project and starts a run, no setup walk; it leaves a queued run and a state file). (4) Start the broker again, then phase 2: `E2E_REQUIRE_BROKER_RESTORED=1 pnpm --filter @agentdesk/web exec playwright test e2e/local/run-credential-broker-outage.spec.ts -g "TC-8\.2"` (it deletes the state files). TC-8.3 runs on a stack with a healthy broker: `-g "TC-8\.3"`. Phase 1 and 2 skip on the other kind of stack; with a variable set, the case fails instead of skipping. The other broker cases (`e2e/local/run-credential-broker.spec.ts`) run on the normal stack.
- The `#774` cases of `e2e/local/run-network-access.spec.ts` (calls made while the broker does not answer, small and too large to hold, calls whose client leaves during that time, and a call that gets 502 once the retry limit passes) each pause the stack's broker for 20 to 40 s (the 502 case for about 90 s) with `SIGSTOP` to the `src/broker-main.ts` processes it finds in `/proc` (Linux only), so they skip unless `E2E_BROKER_PAUSE=1`. Use a stack nothing else is using: `E2E_BROKER_PAUSE=1 pnpm --filter @agentdesk/web exec playwright test e2e/local/run-network-access.spec.ts -g "#774"`. CI does not run it.
- `e2e/local/run-gate-outage.spec.ts` (an unreadable capacity gate) replaces the stack's `resource-gate` workflow with a stand-in, so it skips unless `E2E_GATE_OUTAGE=1`. Use a stack nothing else is using, with the `temporal` CLI on PATH (`TEMPORAL_ADDRESS` and `TEMPORAL_NAMESPACE` when they differ from `127.0.0.1:7233` and `agentdesk`): `E2E_GATE_OUTAGE=1 pnpm --filter @agentdesk/web exec playwright test e2e/local/run-gate-outage.spec.ts -g "unreadable"`. It takes a few minutes. It does not prove the 15-minute give-up or the backoff waits (fixed constants); `apps/worker/test/run.workflow.slot-retry.test.ts` (runs) and `apps/worker/test/setup-test.workflow.test.ts` (setup tests) do, on the time-skipping server. CI does not run it.
- TC-714.5 in `e2e/local/run-author.spec.ts` (change request links the broker does not collect) runs only on a stack with the broker off, and skips on a normal stack and in CI, so a plain run does not prove it. Restart the stack (`scripts/runner-stack.sh down`, then `RUN_CREDENTIAL_BROKER=off scripts/runner-stack.sh up`) and run `E2E_BROKER_OFF=1 pnpm --filter @agentdesk/web exec playwright test e2e/local/run-author.spec.ts -g "TC-714\.5"`.
- `e2e/local/plugin-removed.spec.ts` (BR-6) has three phases on one state file. Phase 1 (`-g "phase 1"`) runs on a stack with `fake-board` in `PROVIDER_PLUGINS`. Restart the stack without `fake-board` in that list (`scripts/runner-stack.sh down`, then `up`, other plugins kept) and run `E2E_REQUIRE_PLUGIN_REMOVED=1 pnpm --filter @agentdesk/web exec playwright test e2e/local/plugin-removed.spec.ts -g "TC-6.1|TC-6.3"`. Restart with `fake-board` back and run `E2E_REQUIRE_PLUGIN_RESTORED=1 pnpm --filter @agentdesk/web exec playwright test e2e/local/plugin-removed.spec.ts -g "TC-6.2"` (it deletes the state file). With a variable set, its phase fails instead of skipping. The mocked case (TC-6.4) is `e2e/mock/connections-unavailable.spec.ts`.
- The dev-login-off cases of `e2e/local/platform-login-methods.spec.ts` (BR-12, TC-12.1 to TC-12.3: the last enabled login method cannot be disabled or removed) run only on a stack with `AUTH_DEV_LOGIN=false`, and they skip on a normal stack, so a plain run does not prove them. Dev login cannot sign anyone in on that stack, so take a platform admin's session cookie first. Start the stack with dev login on and take the cookie: `curl -si 'http://127.0.0.1:3000/auth/dev-login?handle=admin&redirect=/' | tr -d '\r' | sed -n 's/^set-cookie: *\([^;]*\).*/\1/Ip' | paste -sd';' | sed 's/;/; /g'` (it prints `name=value`; keep it out of logs and commits). Restart the stack with dev login off (in a runner pod: `scripts/runner-stack.sh down`, then `AUTH_DEV_LOGIN=false scripts/runner-stack.sh up`). Run `E2E_DEV_LOGIN_OFF=1 E2E_PLATFORM_ADMIN_COOKIE='<name=value>' pnpm --filter @agentdesk/web exec playwright test e2e/local/platform-login-methods.spec.ts -g "with dev login off"`. TC-12.4 (dev login on) runs in the normal run. CI has no job for this; run it when you change the last-enabled rule.
- `e2e/local/user-guides.spec.ts` (setup guides): TC-5.6, TC-6.1 and TC-6.2 always run and fail unless the stack has the GitHub plugins. Start the stack with `PROVIDER_PLUGINS` set to `github-code,github-board` plus the `.env.example` list (`scripts/runner-stack.sh down`, then `PROVIDER_PLUGINS=github-code,github-board,<that list> scripts/runner-stack.sh up`), and run `pnpm --filter @agentdesk/web exec playwright test e2e/local/user-guides.spec.ts -g "TC-|Regression:|BR-37:"`. Nothing is submitted to GitHub. CI does not run these cases.
- If the stack cannot start (no Docker engine, runner pod), say so in the PR and list the specs written but not run; never tick them as passed.

## 4. Full local end-to-end

These run against the real stack with the fake provider and `KUBE_MODE=fake`.

```sh
devbox run dev-bg                # start the stack (see local-dev.md)
devbox services ls               # wait until api and web are Ready
devbox run e2e-local             # scripts/e2e-local.ts, then web Playwright e2e/local
```

`scripts/e2e-local.ts` runs three scenarios: a webhook-mode run, a polling-mode run (it triggers the poll schedule through Temporal), and a run with `--fake-fail` whose agent crashes: it must end `paused` with the pause reason `agent_crashed`, its work kept. The Playwright suite does the same comment → idle → terminal → finish flow through the UI.

The pause tests in `apps/web/e2e/local/run.spec.ts` only run with a short idle time: start the stack with `RUN_IDLE_END_SECONDS=5 RUN_LEASE_TTL_SECONDS=4 TERMINAL_LEASE_INTERVAL_MS=1000 devbox run dev-bg`, then run `E2E_IDLE_END_SECONDS=5 devbox run e2e-local`. The interval must be at most half the lease TTL. `RUN_IDLE_END_SECONDS` overrides every project's saved idle time while it is set to anything but 300.

The Stop session cases in `apps/web/e2e/local/stop-session.spec.ts` that need short timers (idle end, ending deadline) run only on a stack started with `RUN_IDLE_END_SECONDS=5 RUN_LEASE_TTL_SECONDS=4 TERMINAL_LEASE_INTERVAL_MS=1000 RUN_ENDING_DEADLINE_SECONDS=10`, with `E2E_IDLE_END_SECONDS=5` and `E2E_ENDING_DEADLINE_SECONDS=10` set for Playwright: `-g "TC-12|TC-15.2|TC-16.1"`. `TC-37.2` of `transcript.spec.ts` (a run paused by the idle timeout) also needs `E2E_IDLE_END_SECONDS`.

The cluster-outage tests (`-g "cluster outage"`) need the stack started with `RUN_RECONNECT_WINDOW_SECONDS=20 devbox run dev-bg`, then `E2E_RECONNECT_WINDOW_SECONDS=20 pnpm --filter @agentdesk/web exec playwright test e2e/local/run.spec.ts -g "cluster outage"`; they simulate the outage by creating `<fake state dir>/kube/.outage`, which hits every run on that stack. Run only them (`-g`), never with the full `e2e-local`, and not on a stack you or other tests are using: use a separate stack.

The local specs sign users in with dev login, which accepts only `<handle>@dev.local` for a handle that has a `platform_admins` entry or a pending invitation. So the stack needs `AUTH_DEV_LOGIN=true` (the `.env.example` default); the stack start then seeds `admin@dev.local` as platform admin ([platform-setup.md](platform-setup.md) step 5). `scripts/e2e-local.ts` and every spec that builds a user or an org (`helpers.ts`, `rbac-cast.ts`) log in as `admin`, create an org through the platform routes and invite each user by handle; the `e2e-<rand>` handles are new on every run, so the e2e tests can run against a stack you are also using. For a clean slate, run `devbox run db-reset` first.

Env vars read by the e2e scripts and specs (all optional; the defaults match `devbox run dev-bg`):

| Variable                                                                              | Read by                                                     | Meaning                                                                                                                                                                         |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `E2E_BASE_URL`                                                                        | `scripts/e2e-local.ts`                                      | API base URL, default `http://localhost:3000`                                                                                                                                   |
| `PUBLIC_ORIGIN`, `TEMPORAL_ADDRESS`, `TEMPORAL_NAMESPACE`                             | `scripts/e2e-local.ts`                                      | Browser origin (default `http://localhost:5173`), Temporal address (`localhost:7233`) and namespace (`agentdesk`); the script loads the repo's `.env` first                     |
| `E2E_FAKE_STATE_DIR`                                                                  | `e2e/local/helpers.ts`                                      | Where the stack keeps the fake cluster state, default `<repo>/.agentdesk/fake`; set it when the stack was started with another state dir                                        |
| `E2E_TERMINAL_REAUTH_MS`                                                              | `e2e/local/rbac-grants.spec.ts` (TC-35.1)                   | The stack's `TERMINAL_REAUTH_MS` (default 60000) when you started it smaller, so the revoke test waits one interval plus a margin for the 4403 close. Unset, it waits for 60 s. |
| `E2E_IDLE_END_SECONDS`, `E2E_ENDING_DEADLINE_SECONDS`, `E2E_RECONNECT_WINDOW_SECONDS` | `run.spec.ts`, `stop-session.spec.ts`, `transcript.spec.ts` | Short-timer cases, see above                                                                                                                                                    |
| `AGENTDESK_COMPOSE_FILE`                                                              | `e2e/local/run-model.spec.ts`                               | Compose file used to stop and start containers, default `<repo>/docker-compose.yml`                                                                                             |
| `E2E_TARGET`, `E2E_WORKERS`                                                           | `apps/web/playwright.config.ts`                             | `mock` or `local` (set by the package scripts; when unset the config reads it from the CLI path) and the Playwright worker count (a runner pod sets 1)                          |

## 4a. In a runner pod

A runner pod has no Docker and no devbox, so the commands above don't apply as written. Check where you are first:

```sh
pnpm env:detect        # mode=runner-pod | human-devbox | human-docker | unknown, plus what is installed and a `tests=` hint
```

When `mode=runner-pod`:

```sh
bash scripts/runner-setup.sh                             # once per pod (profile full: + Chromium); the project's setup script may have done it
source scripts/runner-env.sh                             # in every new shell
pnpm test:unit                                           # always
pnpm test                                                # unit + integration, against local Postgres/Temporal binaries
scripts/runner-stack.sh up && pnpm test:e2e:local        # full local e2e; `scripts/runner-stack.sh down` after
```

Profiles, the browser suites and the memory/disk budget are in [runner-pod.md](runner-pod.md).

## 5. Visual parity

See [storybook-and-parity.md](storybook-and-parity.md).

## 6. Debugging a failure

| Failure                            | Look at                                                                                                                |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Vitest                             | Rerun the single file with `-t`; add `--reporter=verbose`                                                              |
| Testcontainers can't start         | `docker ps` works? With Podman, set `DOCKER_HOST` to the Podman socket and `TESTCONTAINERS_RYUK_DISABLED=true`         |
| Playwright                         | `pnpm --filter @agentdesk/web exec playwright show-report`; rerun with `--headed` or `--debug`                         |
| e2e-local stuck waiting for `idle` | Temporal UI http://localhost:8233: find the run's workflow and read its history; worker logs in the TUI                |
| Flaky timing                       | Tests must inject time and ids ([testing.md](../conventions/testing.md)). Treat the flake as a bug, don't add retries. |

## 7. Coverage

Rules and thresholds: [testing.md](../conventions/testing.md) §10. Coverage is off in plain `test` runs.

```sh
pnpm test:unit:coverage                                   # unit coverage, every package, no Docker
pnpm --filter @agentdesk/db test:integration:coverage     # integration coverage (Docker); also api, worker, core
pnpm --filter @agentdesk/web test:coverage                # one package, unit (web and contracts have no integration tests)
```

- Reports land in `<pkg>/coverage/unit` and `<pkg>/coverage/integration` (`text-summary` in the terminal, `lcov` and `coverage-final.json` on disk). The directories are git-ignored.
- On Podman, integration coverage needs `TESTCONTAINERS_RYUK_DISABLED=true` ([§2](#2-unit-and-integration-tests)).
- A local run covers one kind at a time. CI merges unit and integration per package, so its numbers are higher than either local report alone.
- **Reading CI:** open the `test / coverage` job. Its log prints a summary table (lines and branches per package), then the floor, ratchet, patch-coverage and guard steps. The patch step lists uncovered changed lines in the job summary. The merged report is uploaded as the `coverage-merged` artifact.
- **Raising the baseline:** after you add tests, download the `coverage-merged` artifact and run `pnpm --silent exec tsx scripts/coverage-ratchet.ts --update <dir>` (it only raises `coverage-baseline.json`), then commit the file with the PR that raised coverage. CI prints a notice when a package is more than 1 point above its baseline.
- **Exception:** put a `## Coverage exceptions` section in the PR body saying what and why; a human reviews the PR.
