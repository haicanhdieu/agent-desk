# 0113. Build, CI and deployment

- Status: Accepted
- Last verified: the broker gate's locked cases (mixed pods passed in CI run 52290984687 (images / build, success)) and the deploy order of the network profiles on 2026-12-28 against 031e8864; 2026-12-26 against 92837032; only the broker gate rule re-checked, the rest as of 2026-12-25; the collect address, its Service and the deploy order, the change request commands of the broker gate and deploying the worker and runner images together on 2026-12-26 with the #703 change; the deploy order of the change request record on 2026-12-27 with the #714 change; the gateway bundle, node setup, the deploy order of the network limit, the broker gate's locked cases and the gateway's coverage group on 2026-12-27 against the #697 branch; the deploy order of the prompt templates on 2026-12-29 with the #750 change
- Replaces: ADR-0016, ADR-0017, ADR-0018 (old numbers, for search)

## Scope

Container images, the runtime contract, configuration, CI and the coverage gate, images of `main` commits, versioned releases, and the local cluster. The run pod and its hardening are in [0107](0107-run-sandbox-and-secrets.md); capacity in [0109](0109-capacity-and-admission.md). This repo holds no deployment manifests. No route or permission is defined here.

## Decision

### Images

- There are four images: `api`, `worker`, `web`, `runner`. They are built for `linux/arm64` only and smoke-tested in CI; `ci.yml` pushes nothing. They are pushed for `main` commits that pass the gate (see Images of `main` commits) and by releases (see Releases). `.github/workflows/ci.yml`, `scripts/smoke-app-images.sh`
- The `api`, `worker`, `web` and `runner` base images MUST be pinned by digest. `scripts/app-images.test.ts`, `images/runner/Dockerfile`
- The runner's agent CLIs MUST be pinned to exact versions in each plugin's `runner.json`, and `gh` in the Dockerfile. `plugins/*/runner/runner.json`, `images/runner/Dockerfile`
- `api` and `worker` run TypeScript source through `tsx`; there is no build output. `apps/api/Dockerfile`, `apps/worker/Dockerfile`
- The runner image also holds the run pod's gateway ([0107](0107-run-sandbox-and-secrets.md)) as one file, `/usr/local/lib/agentdesk/gateway.mjs`, bundled by `scripts/runner-context.mjs` with the Vite of `apps/web`; CI jobs that build the image install the workspace's packages first. It carries the seccomp profile too, which Kubernetes cannot send to a node. `scripts/runner-context.mjs`, `images/runner/Dockerfile`, `.github/workflows/ci.yml`
- `web` is a Vite build served by unprivileged nginx on 8080, with SPA fallback and no API proxy. `apps/web/Dockerfile`, `apps/web/nginx.conf`
- The credential broker ([0107](0107-run-sandbox-and-secrets.md)) is not a fifth image: it is the `worker` image started as `node --import tsx src/broker-main.ts` instead of `src/main.ts` (locally `pnpm --filter @agentdesk/worker broker`). It needs `@peculiar/x509` for the run CA's certificates, pinned to an exact version in `packages/core` only. `apps/worker/src/broker-main.ts`, `apps/worker/package.json`, `packages/core/package.json`

### Runtime contract

- Every image MUST run as uid 10001. `scripts/smoke-app-images.sh`
- `api`, `worker`, `web` and `runner` MUST work with a read-only root file system and a writable `/tmp`; the smoke script runs all four that way. The `api` and `worker` smoke runs set `NODE_ENV=development`, since production refuses the fake kube mode. `scripts/smoke-app-images.sh`
- `scripts/smoke-broker.sh` is the broker gate ([0107](0107-run-sandbox-and-secrets.md)). The `images / build` job runs it on the built `worker` and `runner` images; the `main` publish and the release run it before they push. It starts the `worker` image as the broker (`KUBE_MODE=fake`, file grants), the runner image as each case's pod with its real entrypoint, and fake hosts over HTTPS, on a network with no route out; every plugin's `gate/spec.ts` supplies its cases. It fails when a host that no grant of a case declares reaches the broker, since the pod should dial it directly. A code case that declares comment reply rules also gets a collect key in its grant and its pod (the gate only), and the GitHub and GitLab comment commands throw their output away and ask the broker for the ids; their change request create and edit commands pass only when the CLI prints the link as a line of its own. One code case per plugin also runs behind a gateway at pairs of Setup and Agent run levels, mixed ones in both orders included, and each agent once as a Limited pod, with the runner image as the gateway and each locked container on no network under `images/runner/seccomp/room.json` with its own profile's gateway folder; the locked containers run the escape list in setup, the agent's shell and an attached terminal, and the gate fails when the lock cannot be made. It prints no credential value and masks the specs' values in the container logs it shows on failure. `scripts/smoke-broker.sh`, `scripts/broker-gate/`, `.github/workflows/ci.yml`, `.github/workflows/release.yml`
- The API listens on 3000. `/healthz` MUST NOT need a database; `/readyz` checks Postgres and Temporal. `apps/api/src/health/health.controller.ts`
- Database bootstrap and migration run from the `api` image with `node --import tsx src/migrate.ts`, given the admin URL and three role passwords. It is safe to repeat. `apps/api/src/migrate.ts`

### Config

- Platform wiring MUST come from environment variables, parsed by `ConfigSchema` and the plugins' config schemas. An invalid value stops boot and values are not echoed. `packages/core/src/config.ts`
- With `NODE_ENV=production` the config MUST refuse: dev login, fake plugins, the fake price source, `KUBE_MODE=fake`, an unset `RUN_VOLUME_STORAGE_CLASS`, `RUN_NETWORK_POLICY=off`, an unset `RUN_POD_RUNTIME_CLASS` unless `RUN_POD_ALLOW_SHARED_KERNEL=true`, and a Temporal connection that does not authenticate the caller (neither a client certificate nor an API key) unless `TEMPORAL_ALLOW_PLAINTEXT=true` says the network keeps everyone else away from Temporal. `packages/core/src/config.ts`
- The api and the worker open every Temporal connection from one helper: TLS with `TEMPORAL_TLS` or any `TEMPORAL_TLS_*` file (CA, client certificate and key, server name) and always with `TEMPORAL_API_KEY`, which never travels in clear. A configured file that cannot be read stops boot instead of falling back to a plain connection. `packages/core/src/temporal-connection.ts`, `apps/worker/src/main.ts`, `apps/api/src/temporal/temporal-client.module.ts`
- With `RUN_NETWORK_POLICY=managed` (the default) the worker's service account needs `create` and `update` on `networkpolicies` in `RUNS_NAMESPACE`; the worker does not start without them ([0107](0107-run-sandbox-and-secrets.md)). `packages/core/src/kube/network-policy.ts`
- The broker's settings are `RUN_CREDENTIAL_BROKER` (`on` by default; `off` is refused when `NODE_ENV=production`), `BROKER_PROXY_URL` and `BROKER_HEALTH_URL` (http, no credentials in them; the worker puts the proxy URL, with a per-run key, into each pod), `BROKER_POD_SELECTOR` (`namespace=<ns>,<label>=<value>,...`), `BROKER_NAMESPACE` (default `agentdesk-broker`), `BROKER_PROXY_PORT` (3128), `BROKER_HEALTH_PORT` (3129) and `BROKER_GRANT_CACHE_SECONDS` (10). `BROKER_COLLECT_URL` (http, no credentials in it) is where the worker collects the comment ids the broker saw ([0107](0107-run-sandbox-and-secrets.md)): the broker's health port through a headless Service, so the name resolves to every replica. It is optional: unset, the worker warns at start and collects nothing, and writes grants with no collect key or reply rules; with `KUBE_MODE=fake` it defaults to `http://127.0.0.1:<BROKER_HEALTH_PORT>`. With the broker on and `KUBE_MODE` not `fake`, the worker and the broker refuse to start without `BROKER_PROXY_URL`, `BROKER_HEALTH_URL` and `BROKER_POD_SELECTOR`, and the broker process refuses to start with the broker off. `RUN_ALLOW_UNVERIFIED_SIGNIN` (false) lifts the production refusal of a sign-in type the broker gate does not prove, at run start and in the agent forms. `packages/core/src/config.ts`, `apps/worker/src/broker-main.ts`, `apps/worker/src/main.ts`
- With the broker on, the worker refreshes agent sign-in files, so it needs `get` and `update` on the agent credential Secrets. Its service account also needs `create`, `get`, `list`, `update` and `delete` on `secrets` in `BROKER_NAMESPACE` (the grants) and `create` and `update` on `networkpolicies` in the broker pods' namespace as well as in `RUNS_NAMESPACE`; the worker does not start without the policies. The broker's own service account needs `get` and `list` on `secrets` in `BROKER_NAMESPACE` only (never a code host App key or a login secret) and `get`, `list` and `watch` on `pods` in `RUNS_NAMESPACE`. `packages/core/src/broker/grant-store.ts`, `packages/core/src/broker/pod-directory.ts`, `packages/core/src/kube/network-policy.ts`
- An `http` OIDC issuer is refused unless dev login is on. `packages/core/src/config.ts`
- `HOST` defaults to `127.0.0.1` outside production and `0.0.0.0` in production; the `api` image sets `HOST=0.0.0.0`. Dev login and the dev OIDC issuer answer 404 to any TCP peer that is not loopback, whatever `HOST` is; a forwarded header does not count. `packages/core/src/config.ts`, `apps/api/src/dev/loopback-only.guard.ts`
- better-auth's rate limits count per client address: the auth controller sets `x-agentdesk-client-ip` (dropping any value the client sent) to the TCP peer, or, when the peer is in `TRUSTED_PROXY_CIDRS`, to the rightmost `X-Forwarded-For` address that is not a trusted proxy; better-auth reads no other header. `apps/api/src/auth/client-ip.ts`, `apps/api/src/auth/auth.controller.ts`, `apps/api/src/auth/auth.ts`
- A deployment MUST set `NODE_ENV=production`; the `api` and `worker` images set it, so the refusals above apply to them by default. `apps/api/Dockerfile`, `apps/worker/Dockerfile`, `packages/core/src/config.ts`
- `DATABASE_OWNER_URL` and `DATABASE_ADMIN_URL` are optional in the shared config; only the migrate entrypoint reads the admin URL, and it fails if it is missing. `packages/core/src/config.ts`, `apps/api/src/migrate.ts`

### CI

- `gate / ci-passed` aggregates every job and is meant to be the only required check. Branch protection is set on the hosting platform, not in this repo. `.github/workflows/ci.yml`
- A Markdown-only PR skips the code gates; format still runs. Anything unrecognised, an empty diff, or a push to `main` runs everything. `scripts/ci-changes.ts`
- The release workflow (`.github/workflows/release.yml`) runs only on pushes to `stable` and `release/**`, and the promote workflows only on demand; none is part of the gate. `ci.yml` runs on pushes to `main` and `stable` and on every PR. A new push to a PR cancels its running CI; every pushed commit of `main` and `stable` MUST get its own run, never cancelled by a later push.
- The `publish-main` workflow runs after `ci.yml` and is not part of the gate: a failed or slow publish neither changes `gate / ci-passed` nor holds up CI for the next commit. `.github/workflows/publish-main.yml`
- Integration shard counts come from `.github/ci-shards.json`; worker and web unit shards are listed in the workflow. A new package with tests MUST be added to the unit matrix. `scripts/ci-matrix.ts`, `.github/workflows/ci.yml`

### Images of `main` commits

- When `ci.yml` succeeds for a push to `main` of this repository, the four images of the tested commit MUST be published to `ghcr.io/<owner>/agent-desk-<image>` as `sha-<full 40-character commit>`, for `linux/arm64`, with the same source, revision and license labels as a release. A pull request, a fork, another branch, or a failed or cancelled gate publishes nothing. `.github/workflows/publish-main.yml`
- One job builds all four, smoke-tests them and runs the broker gate, and pushes those same images only after every check has passed. Only that job has `packages: write`. `.github/workflows/publish-main.yml`
- A `sha-` tag MUST NOT be overwritten. The job looks each tag up first, pushes only the missing ones, and fails on any answer other than found or not found. The registry does not enforce this. `.github/workflows/publish-main.yml`, `scripts/publish-main-images.test.ts`
- `sha-` images are unreleased builds. The publish moves no `X.Y.Z`, `X.Y`, `latest` or other moving tag. `.github/workflows/publish-main.yml`
- Every `sha-` tag MUST be kept for at least 90 days. There is no automatic cleanup; one added later MUST NOT delete a version that also has a release tag.

### Releases

- `main` is the development branch and is never released from. A release is a `vX.Y.Z` tag on a commit of `stable` (or of a `release/X.Y` branch for a fix to an older line), made by release-please when its release PR merges. `.github/workflows/release.yml`, `release-please-config.json`
- `stable` MUST change only through promotion or release PRs. Two manual workflows cherry-pick (`-x`) main commits onto a branch from `stable` and open the PR: one takes every main commit up to a chosen one, the other only chosen PRs. Commits go in main's order, a commit already on `stable` is skipped, only commits whose `gate / ci-passed` passed on main go, and a promotion PR is merged with rebase so each commit keeps its title. A conflict stops the promotion, except one only in an ADR's `Last verified` line, where the picked commit's line is taken. `.github/workflows/promote-commit.yml`, `.github/workflows/promote-prs.yml`, `.github/actions/promote/action.yml`, `scripts/promote.mjs`
- A promotion MUST NOT bring a migration without every earlier main commit with a migration, because drizzle's migrator applies only migrations newer than the last one applied. `scripts/promote.mjs`
- One version covers the whole platform: the four images and every plugin, which are built into them. The version lives in `.release-please-manifest.json` and `version.txt`; the workspace `package.json` versions stay `0.0.0`. `release-please-config.json`
- The next version MUST come from the Conventional Commit titles that reached `stable` since the last release: before 1.0 a breaking change bumps the minor and `feat` or `fix` the patch; from 1.0 on, plain semver. `release-please-config.json`
- The release PR MUST be opened with a GitHub App token (`RELEASE_APP_ID`, `RELEASE_APP_PRIVATE_KEY`), so that `ci.yml` runs on it; without the App id the workflow skips itself. `.github/workflows/release.yml`
- A release builds each image from the tag, runs the same smoke check as CI, then pushes it to `ghcr.io/<owner>/agent-desk-<image>` as `X.Y.Z` and `X.Y`, and as `latest` only when no existing release tag is higher. `.github/workflows/release.yml`, `scripts/release-image-tags.mjs`
- A fix lands on `main` first. For the newest line it is promoted to `stable`; for an older line it is cherry-picked to `release/X.Y` and MUST NOT add a migration. `docs/runbooks/releases.md`
- `CHANGELOG.md`, `version.txt` and `.release-please-manifest.json` are current only on `stable`; on `main` they stay at the version `stable` started from. `.github/workflows/release.yml`

### Coverage gate

- CI merges unit and integration coverage per package and fails under the package floors. `coverage-thresholds.json`, `scripts/coverage-merge.ts`
- A package MUST NOT drop more than 0.5 points below the base branch's baseline, and baseline values only go up. `scripts/coverage-ratchet.ts`, `coverage-baseline.json`
- Changed lines on a PR MUST be at least 80 percent covered. `.github/workflows/ci.yml`, `scripts/patch-coverage.ts`
- Sensitive groups (auth, webhooks, secrets and tokens, terminal, tenancy, run sandbox, credential broker, run network gateway) have their own floors; a glob that matches nothing fails. `coverage-thresholds.json`, `scripts/coverage-check.ts`
- An added coverage ignore comment, a wider exclude or narrower include, or a lowered threshold fails unless the PR body has a `## Coverage exceptions` section. It does not excuse a lowered baseline. `scripts/coverage-guard.ts`, `scripts/coverage-ratchet.ts`
- e2e and visual parity are not measured, and `images/runner` is not gated. `scripts/coverage-check.ts`

### Local cluster

- `KUBE_MODE` defaults to `fake`, so the local stack needs no cluster. `packages/core/src/config.ts`
- Local dev and the local e2e run through the broker: `.env.example` sets `RUN_CREDENTIAL_BROKER=on`, and `process-compose.yaml` starts a `broker` process (ready when `GET :3129/healthz` answers 200). With `KUBE_MODE=fake` it keeps grants as files, skips the source-pod check and listens on loopback only. The API starts two HTTPS listeners on loopback (`localhost:${FAKE_HOSTS_PORT}`, default 3443, the fake code host under `/scm/` and the fake board under `/board/`; `localhost:${FAKE_GATEWAY_HOST_PORT}`, default 3444, a host that answers 200 only for one fixed fake token) only where dev routes are enabled, with a dev CA written to `${FAKE_STATE_DIR}/dev-hosts/`; the broker trusts that CA as an addition to its roots, in fake mode only, and has no plain-HTTP upstream anywhere. `.env.example`, `process-compose.yaml`, `apps/api/src/dev/fake-hosts.ts`, `apps/worker/src/broker-main.ts`
- Real runs locally use one `rancher/k3s` container on rootful Podman with namespaces `agentdesk-runs` and `agentdesk`, the runner image imported by hand, and `KUBE_MODE=kubeconfig`. `docs/runbooks/connect-github-app-local.md`

## Planned, not built

None of the following exists in this repo. Do not design against it as if it did.

- A QA host: a separate capped k3s container on a shared Mac mini, exposed through its own tunnel.
- One Helm chart with a values file per target, delivered by Flux from OCI release bundles, with promotion by tag.
- A portable split between platform and app: Gateway API routing (`/api`, `/auth`, `/webhooks` to the API, `/` to web), Secrets with fixed names supplied per target, and AWS and Azure targets.
- A conftest portability and hardening gate (rules P1 to P5) run against each target's render.

## Why

CI proves each image builds and starts the way it is meant to run. Env-only wiring keeps targets different in data, not code. The floors, ratchet and patch rule stop coverage sliding, and sensitive paths are held higher because a regression there is a security bug.

## Consequences and known gaps

- Network limit ([0107](0107-run-sandbox-and-secrets.md)): deploy the database migration, then the new worker with its matching runner image on all replicas (old workers gone), then the API and web. Until the new API runs no runner has a network profile row, so both profiles are the runner's old columns (on an install older than the network limit every runner is Full until then, so no old worker meets a limited one). After that the worker MUST NOT go back to an older version: one older than the network limit runs None and Limited runners open, and one older than profiles reads the old columns, which are no longer updated. A worker and a runner image of different gateway policy versions refuse every locked pod (Full only is fine). Two limits of the roll-over, while an old API still serves: a save made on it is not applied to a runner that has profile rows, and a duplicate made on it copies only the old columns, so the copy can be looser than its source until someone saves it. The broker has no place in this order. Nodes are prepared first (`docs/runbooks/platform-setup.md`).
- Prompt templates per trigger type ([0111](0111-agents-models-prompts-usage.md)): deploy the database migration, then the new worker on all replicas, then the API, then the web. An old worker ignores a saved schedule prompt without an error, and an old API answers the ticket lines to the new spawner form. After a worker rollback, scheduled runs use the old built-in text until the worker is forward again.
- No amd64 images exist: the worker image copies the arm64 `@swc/core` addon and the opencode runner manifest verifies the arm64 binary.
- Deployment, routing and host setup are provided by the platform, not by this repo.
- `web` and the API must be put on one origin by something outside this repo.
- The broker's Deployment (two or more replicas across zones, with a disruption budget), its service account, `BROKER_NAMESPACE` and the RBAC above are provided by the platform; this repo holds no manifest for them. They MUST exist before a worker that turns the broker on is deployed: without them every run and setup test waits with `broker_unavailable`, and a worker whose policy apply fails does not start. A broker deployed alone has no effect until a worker writes grants. Deploy the broker with or before the worker: an older broker rejects a grant that holds an answer route, so every request of that run gets a 407.
- Collecting comment ids also needs from the platform a headless Service for the broker's health port that publishes not-ready pods too, the worker allowed to reach that port, and `BROKER_COLLECT_URL` on the worker. Deploy in this order: the new broker image on all replicas, then the new worker, then the Service and the setting; an older broker refuses a grant that holds a collect key, so every request of that run gets a 407. To roll the broker back, unset `BROKER_COLLECT_URL` first and let live runs end, or resume them.
- Change request links ([0107](0107-run-sandbox-and-secrets.md)) use the same Service, setting and key. Deploy the database migration, then all broker replicas, then the worker, the API and the runner image; an older broker refuses a grant that holds `changeRequestReplies`. An old worker cannot read such a grant either: to roll the worker back, unset `BROKER_COLLECT_URL` first and let live runs end. A new worker with an old runner image records nothing for runs whose links are not collected.
- The `worker` and `runner` images are deployed together: the worker writes the "Authorized by" line that the runner's `gh` wrapper wrote before, so an old worker with a new runner image writes none. A new worker with an old image is fine for Full runners only.
- The worker's RBAC for `networkpolicies`, Temporal's TLS and authorizer, and the CNI that enforces NetworkPolicy are provided by the platform; `scripts/e2e-local.ts` still connects to the local Temporal in clear.
- A commit whose CI run on `main` was cancelled (merges in quick succession) gets no `sha-` images, and nothing removes old `sha-` versions, so the four packages only grow.
- `TRUSTED_PROXY_CIDRS` is set by the platform to its ingress; without it every request through the ingress shares the ingress's rate-limit bucket. The limits are kept in memory per replica, so N replicas allow N times the limit.
- `docker-compose.yml` is for local development only (default passwords, an unauthenticated Temporal); it publishes its ports on `127.0.0.1`.
- Plugin packages have no baseline entry, so the ratchet does not apply to them.
- The gate runs the PR's own copy of the workflow and scripts; edits to them need human review.

## Related

[0100](0100-system-architecture-and-layering.md), [0101](0101-web-app.md), [0102](0102-tenancy-and-data-access.md), [0107](0107-run-sandbox-and-secrets.md), [0109](0109-capacity-and-admission.md). Issue #29. Runbook: `docs/runbooks/releases.md`.
