<!-- dev-plan: kind=plan id=credential-broker rev=2 hash=93433a1df94e spec=docs/superpowers/specs/2026-12-20-credential-broker-design.md spec-hash=9eb0b1f4eee8 -->
# Credential Broker Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Take every long-lived credential out of the run pod. A central, stateless credential broker (a second entrypoint of the worker image) adds the real code host, board, model and Gateway-mode runner credentials to each allowed HTTPS request, so the pod holds only placeholders, a per-run proxy key and its own run CA. The #593 sidecar goes away (pod limits equal the runner size again), runner secrets get a mode (Gateway, Setup only, Exposed), the org owner sets an exposed-secrets policy, and production refuses personal-token connections and unverified sign-in files unless the operator opts in.

**Architecture:** Four steps, each its own PR (spec "Rules"): step 1 builds the broker domain in `packages/core/src/broker/` (grant, route match, swap, scrub, CA, grant store, pod directory, proxy server), the broker entrypoint `apps/worker/src/broker-main.ts`, grant write, rotate and remove in the worker activities, the broker health wait, both NetworkPolicies and the fake SCM path end to end. Step 2 gives GitHub, GitLab, Trello and the three agents `podAccess`, flips plugins without `podAccess` to fail closed, removes the per-pod proxy container (pod limits = reservation), and refuses person-credential connections in production. Step 3 adds secret modes, the org policy (migrations 0085 to 0087, three new routes, two new permissions), the `setup` init container and the UI. Step 4 adds Codex and OpenCode sign-in files through the broker with a compare-and-swap refresh. Contracts first in every step; each step starts with its foundation task.

**Tech Stack:** TypeScript, Zod, Node `net`/`http`/`tls`/`crypto`/`zlib`, `@peculiar/x509` (approved, `packages/core` only), `@kubernetes/client-node`, Drizzle/Postgres (RLS), NestJS/Fastify, Temporal, Vite/TanStack Router/Query, Storybook, MSW, Playwright, bash (CI smoke).

**Spec:** `docs/superpowers/specs/2026-12-20-credential-broker-design.md` (rev 6)

## Global Constraints

- Steps and PRs: Task 1 to Task 24 and Task 73 are step 1, Task 25 to Task 41 step 2, Task 42 to Task 60 step 3, Task 61 to Task 72 step 4 (spec "Rules": four PRs of at most about 5,000 changed lines each). A build run takes one step's tasks; a task of a later step never lands in an earlier step's PR. Every task's heading starts with its step.
- PR size: before each step's PR, count changed lines as dev-build does, without lockfiles or migration snapshots. Step 1 is the largest step (25 tasks). If its count is well over about 5,000, it ships as two PRs at this seam, in order. Step 1a is Tasks 1 to 10: the contract and the broker library with their tests, not yet wired. Step 1b is Tasks 11 to 24 and Task 73. No other step splits without asking.
- No new dependency beyond the two approved ones: `@peculiar/x509` in `packages/core` only at an exact pinned version (Task 6; the PR lists it and its transitive dependencies), and glab in the CI images-job smoke check fetched by the GitLab plugin's pinned URL and sha256 from `plugins/gitlab-scm/src/runner-tools.ts` (Task 39). Real `git`, `git http-backend`, `curl`, `gh` and `openssl`-free certs (issued by the broker's own `ca.ts`) only; no new test library.
- Layering (AGENTS.md rule 2): `packages/core/src/broker/` imports only `@agentdesk/contracts`, `@agentdesk/plugin-sdk`, Node builtins, `@kubernetes/client-node`, `zod` and `@peculiar/x509` (enforced by `scripts/check-plugin-boundaries.ts`, Task 2). The broker process imports only `core` and `contracts`.
- Provider-agnostic (rule 3): hosts, paths (`/{repoPath}.git/git-receive-pack`), Trello `key`/`token` slots and every other provider fact live in `plugins/<provider>/src/pod-access.ts`; core, tables, routes and web never name a provider.
- Secrets (rule 5): a real value never reaches Postgres, a log line, a span, a metric, an error message, a problem body, an audit row or a commit. Grant values live only in the grant Secret `org-{orgId}-grant-{runId}` (setup test: `org-{orgId}-grant-setup-{setupTestId}`) in `BROKER_NAMESPACE`; the run Secret holds placeholders, the proxy URL with key, the CA cert, the repo URL and only Exposed (and Setup only, `setup` container only) runner secrets. Test values are obvious fakes (`test-token-not-real-…`). Every broker integration case asserts with a log capture that no value appears in a log line.
- Untrusted text (rule 6): route paths are filled only from the run's stored `repoPath`, `ticketRef`, `boardPath`; ticket, comment and repo text never reach a route, a shell, a k8s field or SQL.
- Access (ADR-0104): new permissions `secret-policy:read` (org; owner, admin) and `secret-policy:update` (org; owner) only in `packages/contracts/src/access.ts` plus migration `0086`. Routes and their checks:
  - `GET /api/orgs/:orgId/secret-policy`: `secret-policy:read`, org level; reads `org_secret_policies` (no row = `allowed`). `org:update` alone gives no read.
  - `PUT /api/orgs/:orgId/secret-policy`: `secret-policy:update`, org level; writes the org's row; audit `org.updated`.
  - `GET /api/projects/:projectId/secret-policy`: `setup:read`, project level; reads the org's row and answers `{ policy, canAddExposed }` for the caller.
  - Env routes (`/api/runners/:runnerId/env`, `env-secrets`, `env-secrets/:name` and project aliases): permissions unchanged (`setup:read`, `secret:update`, project level); adding or switching to Exposed additionally checks the org policy in the service (`owner_only` needs org-level `secret-policy:update`), 409 pointer `/mode`.
  - Runner duplicate and runner reads: unchanged permissions; `RunnerDto.exposedSecrets` added.
  - Connections, available plugins: unchanged permissions; `runsRefused` added.
  - Guard order unchanged; another org's record is 404; tenant from the session only; every query through `withOrg`, project data also filtered by `project_id`. Each new or changed route is tested for allowed, 403, 404 out of scope, cross-tenant, project scope; never mock the guard.
- Broker transport (not an API route, ADR-0107): proxy port `BROKER_PROXY_PORT` (connection kept only from a live sandbox pod in `RUNS_NAMESPACE`, else closed with zero bytes and log reason `not_run_pod`; per request 407 / 403 / 502 as the spec says), health port `BROKER_HEALTH_PORT` (health answer only, never proxies). Proxy key: 32 random bytes, compared by SHA-256 in constant time. Upstream is always verified TLS, in fake mode too: `proxy-server.ts` has no plaintext-upstream branch; extra trust comes only from `upstreamCa`, added to Node's bundled roots (spec "Broker request handling").
- Placeholders (spec rev 5): `<placeholderPrefix or empty>agentdesk-placeholder-<32 lowercase hex from 16 random bytes>`, made by `newPlaceholder`, never derived from the value; unique per credential within a grant, unchanged by a refresh within one pod, new at every pod start. Placeholders are not secrets and appear as literal env values (a step 4 env template goes into the run Secret instead).
- Dev fake hosts (spec "Dev fake hosts"): two `node:https` listeners started by the API on loopback only (`localhost:${FAKE_HOSTS_PORT}`, default 3443, the fake code host under `/scm/` and the fake board under `/board/`; `localhost:${FAKE_GATEWAY_HOST_PORT}`, default 3444, the credential-checking Gateway host), a dev CA made with `ca.ts` in `${FAKE_STATE_DIR}/dev-hosts/`, and the broker trusting it through `upstreamCa` only with `KUBE_MODE=fake`. They are not Nest routes: nothing is added under `/dev` on the API port.
- Migrations: new files `0085_secret_modes.sql`, `0086_org_secret_policies.sql`, `0087_runs_delivered_secrets.sql` with snapshots and journal entries; applied migrations untouched (`applied-migrations.sha256` gains new lines only).
- Tests run by file and case only: `pnpm --filter <pkg> exec vitest run <file> -t "<case>"`, `pnpm --filter @agentdesk/web exec playwright test <spec> -g "<case>"`. Never a whole suite, package or folder. No network in tests (loopback only). Never weaken, skip or delete an access, isolation or fail-closed test; the step 1 "provider without `podAccess` keeps today's path" cases are flipped to the fail-closed cases by Task 32 and Task 33, never deleted without a replacement.
- Coverage: never lower thresholds or the baseline, add ignore comments or widen excludes. The new sensitive group `credential-broker` (90 lines / 85 branches for `packages/core/src/broker/**` and `apps/worker/src/broker-main.ts`) is added to the protected `coverage-thresholds.json` by Task 24; that PR waits for a human.
- Determinism (spec "Determinism"): loopback servers listen on port 0; chunk splits written explicitly; await `finish`/`close`, no sleeps; certificate validity from an injected `Clock`; cache TTL and pod-directory expiry with `vi.useFakeTimers()`; watch events in a fixed order; workflows only in the time-skipping env; a closed connection is asserted by the client socket's `end`/`close` and a zero byte count, never a timeout; e2e uses `expect.poll` on pod log lines and new handles per run.
- Copy: exact strings from the spec's "Copy" list (mode cards, help, errors, banner, org section, wait note, refused method and type reasons, "Runs can't use this", run failure lines).
- Every task that changes something an existing test or spec asserts updates that test in the same task; those files are in its **Files:**.

## Review Focus

- Broker swap only into the route's named slot and only on the exact placeholder; scrub across chunk boundaries in raw, Basic base64, percent-encoded and JSON-escaped forms; `Upgrade` refused on swapped requests; undeclared hosts tunnelled after the blocked-range check (Task 4, Task 5, Task 9).
- Connection-level `not_run_pod` guard and the per-request source-pod check share one helper and one case table (Task 8, Task 10).
- Grant lifecycle: written before `ensureJob` on every pod start, rotated into the grant (never the run Secret), removed on every end path and by reconcile; a Job without a grant fails closed (Task 16, Task 17, Task 18).
- `agentdesk-broker` ingress policy: one AND peer for the proxy port; both policies applied under `managed`; apply failure stops worker start (Task 12).
- Fail closed from step 2: no `podEnv` output and no minted token in the run Secret or pod env (Task 32, Task 33).
- Pod limits equal the reservation for run start, resume and setup test, and again with the `setup` init container (Task 34, Task 47).
- `secretChangeNeedsValue` is the one rule for the API and the form; the API is the authority (Task 42, Task 46).
- Org policy checks: Forbidden for everyone, Owner only for non-owners, value replace allowed, duplicate never refused (Task 44, Task 45, Task 46); run-start refusals leave no Secret, grant or Job (Task 33, Task 50, Task 66).
- Sign-in refresh writes back with `replaceIfVersion`, so two runs of one agent never both rotate a refresh token (Task 62, Task 65).
- Step 4 templates and answer routes: a template expands only `{{placeholder:<credentialId>}}` and never to a value; no stored refresh token in any credential value or template; an answer route opens no upstream connection and logs no body (Task 61, Task 63, Task 64, Task 72).
- Dev fake hosts: loopback-only listeners, started only when `devRoutesEnabled(config)`; the broker's `upstreamCa` is set only with `KUBE_MODE=fake` and never replaces the bundled roots (Task 9, Task 20, Task 73).

## Notes on the plan

- Stories first is a blocker from the spec ("**Blocker: stories first.**" in "## UI and Storybook"), not an ordering preference. Next stories were skipped, so the story tasks add the stories in `apps/web/src/{components,screens}` with their `@/mocks` fixtures: Task 21 (`broker_unavailable`, step 1), Task 36 (connect method and connection row, step 2), Task 51 and Task 52 (secret modes, Environment tab, org General, step 3), Task 68 (agent sign-in types, step 4). Every task that implements or wires that UI in `apps/web/src/{app,features}` depends on its story task: Task 37 on Task 36, Task 53 on Task 52, Task 69 on Task 68. Task 21's only `features/` edits are its own map tests, made after its stories in the same task.
- Agent call: the three run-start refusals are built in the step that creates what they check: the person-credential refusal in step 2 (Task 33, with `personCredential`), the Forbidden + Exposed refusal in step 3 (Task 50, with the policy table), the unverified sign-in refusal in step 4 (Task 66, with `signInFile`/`brokerVerified`). Reason: the spec's rollout rule says no step warns about a refusal that does not exist yet, and the checks need those fields.
- Agent call: the wait reason `broker_unavailable` is added to `packages/contracts/src/schemas/resources.ts` in Task 1 (the step 1 foundation) so the worker (Task 19) and the web (Task 21) code against it in parallel.
- Agent call: `podAccess` signatures: `CodePart.podAccess?(ctx, i: { run: PodAccessRun; workspaceToken: string })`, `BoardPart.podAccess?(ctx, i: { run: PodAccessRun })`, `AgentRuntime.podAccess?(i: { credential: { type; value }; baseUrl: string | null })`; the host mints the workspace token and passes it in, so the token reaches only the grant. Reason: the spec says the minted token goes only into the grant and keeps `mintWorkspaceToken` as the minting method.
- Agent call: path templates may end in `/**` (any deeper path under the prefix); every other template is an exact path. Reason: git smart HTTP and API sub-resources need a prefix, and the spec allows only `{repoPath}`, `{ticketRef}`, `{boardPath}` as placeholders.
- Agent call: credential ids are namespaced by part when compiled (`code.<id>`, `board.<id>`, `agent.<id>`, `secret.<entryId>`), so two parts declaring the same id never collide in one grant.
- Agent call: the proxy URL is `http://<grant name>:<proxy key>@<host>:<port>` (proxy Basic auth); the broker reads the grant named by the user part, compares the key hash, then checks the source pod. Reason: one lookup per request with no key index, and curl, git and gh honour proxy userinfo in `HTTPS_PROXY`.
- Agent call: grant write, read, list and delete go through one `GrantBackend` in `grant-store.ts` with a Kubernetes backend (namespace `BROKER_NAMESPACE`), a file backend (`FAKE_STATE_DIR/grants`, `KUBE_MODE=fake`) and a memory backend that records its namespace (tests), instead of new `KubeGateway` methods. Reason: the broker reads the same store, and `SecretStore` has no list for reconcile.
- The dev fake hosts follow the spec's "Dev fake hosts" design: HTTPS listeners started by the API on loopback (`apps/api/src/dev/fake-hosts.ts`, Task 73), handlers over `FakeStore` in `plugins/fake-scm/src/dev.ts` (Task 73), the dev CA made with `ca.ts`, the broker's `upstreamCa` in fake mode (Task 20), and no plain-HTTP upstream anywhere. Of the fake-host work, `fake.controller.ts` gets only the read-back controls (pushed branches, posted comments); its existing controls stay as they are.
- Agent call: the dev Gateway host on `localhost:${FAKE_GATEWAY_HOST_PORT}` checks `Authorization` against one fixed obvious-fake value (`test-token-not-real-gateway`, exported from `plugins/fake-scm/src/dev.ts`), and the local e2e uses that value for `E2E_GW_TOKEN`. Reason: the spec says the host answers 200 only for the real value and allows only read-back controls, so there is no route to tell the host a value.
- Agent call: the dev fake hosts are their own task (Task 73), apart from the fake SCM `podAccess` (Task 14), because they need the CA (Task 6) and the API's start, and Task 14 only needs the SDK contract.
- Agent call: the step 4 template and answer-route shapes go in the step 4 foundation (Task 61: schema, version bump, compile-time placeholder in `grant.ts`), and the broker side in its own task (Task 72: `compileGrant` expansion, `matchRequest` `answer`, `proxy-server.ts`), so Task 63 and Task 64 build their plugin declarations in parallel against the schema. Reason: rule C (interfaces first); one shape for two plugins.
- Agent call: a request body over the 64 KiB bound on an answer route gets 413 with fixed text and no answer. Reason: the spec bounds the read and says nothing of the overflow; fixed-text refusals are the broker's style.
- Agent call: `compileGrant` returns template env entries apart from placeholder env entries (`secretEnv`), and the worker puts them in the run Secret and lists them in the Job's `secretEnvKeys` (existing `secretKeyRef` path, no `job-spec.ts` change). Reason: the spec says a template's value reaches the pod by `secretKeyRef`, never as a literal env value.
- Agent call: step 1's local e2e (Task 23) covers BR-2, BR-3, BR-4, BR-6, BR-7, BR-8, BR-28; BR-1's cases need the agent credential (step 2) and Gateway and Setup only secrets (step 3), so they are in Task 56.
- Agent call: Task 20 (worker `package.json` script) depends on Task 6 (core `package.json` and lockfile) only because both change package manifests (`@deps`), which two parallel tasks may not share; Task 34 depends on Task 13 for the same reason on `fake-pod.mjs`, Task 41 on Task 24, Task 60 on Task 41 and Task 71 on Task 60 because they rewrite the same ADR files, and Task 49 on Task 22 for `entrypoint.sh`.
- Agent call: on `reauth`, `refreshAgentSignIn` (Task 65) throws a non-retryable `ApplicationFailure` of type `AgentSignInReauth` after its one warning, and the Task 66 timer stops on it. Reason: the existing token-refresh loop already stops on a non-retryable failure, and `TokenRefreshPlan` has no stop field.
- Agent call: no new ADR (spec "Other decisions"); each docs task rewrites the ADR text in place against the merged code of its step.

---

<!-- dev-plan:graph:begin -->
## Task graph

Generated by `dev-plan.mjs graph --write` from each task's **Depends on:** line. Do not edit it by hand.
Tasks in the same wave touch no common file and can be built in parallel; a task starts when everything it depends on is merged.

| Wave | Task | Depends on |
| ---- | ---- | ---------- |
| 1 | Task 1: Step 1 foundation: podAccess plugin contract, testkit probe and the broker_unavailable wait reason | none |
| 1 | Task 3: Step 1 core: broker configuration and operator opt-ins | none |
| 1 | Task 11: Step 1 core: run Job spec with the broker proxy, placeholders and the run CA mount | none |
| 1 | Task 13: Step 1 core: fake pod --fake-broker-calls seam and credential hash lines | none |
| 1 | Task 42: Step 3 foundation: secret modes, gateway spec, secret-policy contracts and routes, with placeholders | none |
| 1 | Task 43: Step 3 DB: migrations 0085, 0086 and 0087 | none |
| 1 | Task 62: Step 4 core: SecretStore.replaceIfVersion | none |
| 2 | Task 2: Step 1 core: broker foundation: grant schema and compile, module skeletons and the import boundary | Task 1 |
| 2 | Task 12: Step 1 core: broker egress rule and the agentdesk-broker ingress policy | Task 3 |
| 2 | Task 14: Step 1 plugins: fake SCM and fake board podAccess | Task 1 |
| 2 | Task 15: Step 1 core: the provider host validates and collects podAccess | Task 1 |
| 2 | Task 21: Step 1 web: broker_unavailable stories and blocked note | Task 1 |
| 2 | Task 25: Step 2 foundation: person-credential methods, podEnv deprecation and runsRefused on connect methods and connections | Task 1 |
| 2 | Task 28: Step 2 plugins: Trello podAccess | Task 1 |
| 2 | Task 29: Step 2 plugins: Claude agent podAccess | Task 1 |
| 2 | Task 30: Step 2 plugins: Codex agent podAccess (API key) | Task 1 |
| 2 | Task 31: Step 2 plugins: OpenCode agent podAccess (API key) | Task 1 |
| 2 | Task 44: Step 3 API: org and project secret-policy routes | Task 42, Task 43 |
| 2 | Task 45: Step 3 API: runner duplicate keeps modes; RunnerDto.exposedSecrets | Task 42, Task 43 |
| 2 | Task 51: Step 3 stories: SecretModeFields and EnvEntryList with secret modes | Task 42 |
| 3 | Task 4: Step 1 core: broker route match and slot swap | Task 2 |
| 3 | Task 5: Step 1 core: broker response scrub | Task 2 |
| 3 | Task 6: Step 1 core: per-run CA with @peculiar/x509 | Task 2 |
| 3 | Task 7: Step 1 core: broker grant store | Task 2 |
| 3 | Task 8: Step 1 core: broker pod directory and source-pod check | Task 2 |
| 3 | Task 26: Step 2 plugins: GitHub podAccess and the personal-token flag | Task 25 |
| 3 | Task 27: Step 2 plugins: GitLab podAccess and the personal-token flag | Task 25 |
| 3 | Task 32: Step 2 core: the provider host fails closed without podAccess | Task 15, Task 25 |
| 3 | Task 35: Step 2 API: runsRefused on connect methods and saved connections | Task 3, Task 25 |
| 3 | Task 36: Step 2 stories: refused connect method and Runs can't use this connection | Task 25 |
| 3 | Task 46: Step 3 API: secret modes on the env routes with the value and policy checks | Task 44 |
| 3 | Task 52: Step 3 stories: Environment tab Forbidden banner and the org General Runner secrets section | Task 51 |
| 4 | Task 9: Step 1 core: broker proxy server: CONNECT, TLS end, swap and scrub streaming, refusals | Task 4, Task 5, Task 6, Task 7, Task 8 |
| 4 | Task 16: Step 1 worker: grants written, rotated and removed for runs; redaction from the grant | Task 2, Task 3, Task 6, Task 7, Task 11, Task 15 |
| 4 | Task 20: Step 1 worker: the broker entrypoint and the local broker process | Task 2, Task 3, Task 6 |
| 4 | Task 37: Step 2 web: wire refused connect methods and the connection marker; mock e2e | Task 36 |
| 4 | Task 53: Step 3 web: secret modes, policy reads and the org setting wired to the API | Task 52 |
| 4 | Task 73: Step 1 API: dev fake hosts over HTTPS with a dev CA | Task 3, Task 6, Task 14 |
| 5 | Task 10: Step 1 core: broker connection guard, two-org isolation and the new-plugin proof | Task 9 |
| 5 | Task 17: Step 1 worker: setup-test grants | Task 16 |
| 5 | Task 18: Step 1 worker: reconcile removes orphan grants | Task 16 |
| 5 | Task 19: Step 1 worker: runs and setup tests wait while the broker is unhealthy | Task 1, Task 3, Task 16 |
| 5 | Task 54: Step 3 mock e2e: add a secret with a mode, Gateway validation and rows | Task 53 |
| 5 | Task 55: Step 3 mock e2e: value needed again, and Forbidden | Task 53 |
| 6 | Task 22: Step 1 runner and CI: run CA trust and the images-job broker smoke check | Task 10, Task 20 |
| 6 | Task 23: Step 1 local e2e: runs through the credential broker, and the broker-outage phase | Task 10, Task 13, Task 14, Task 16, Task 19, Task 20, Task 21, Task 73 |
| 6 | Task 33: Step 2 worker: no podEnv or workspace token in pods, the model key through the broker, and the personal-token refusal | Task 17, Task 25, Task 32 |
| 6 | Task 38: Step 2 core: real-tool broker cases for GitHub, GitLab and Trello | Task 10, Task 26, Task 27, Task 28 |
| 7 | Task 24: Step 1 docs: ADR 0107, 0109, 0113, security conventions and the broker coverage group | Task 10, Task 12, Task 17, Task 18, Task 19, Task 22, Task 73 |
| 7 | Task 34: Step 2 core: remove the per-pod credential proxy; pod limits equal the reservation | Task 13, Task 29, Task 30, Task 31, Task 33 |
| 7 | Task 39: Step 2 CI: smoke check with gh, glab and a Trello read | Task 22, Task 26, Task 27, Task 28 |
| 8 | Task 40: Step 2 local e2e: capacity waits, resume and setup test at capacity, personal-token connection | Task 33, Task 34 |
| 8 | Task 41: Step 2 docs: ADR 0107, 0105, 0111 | Task 24, Task 33, Task 34, Task 35, Task 37 |
| 8 | Task 47: Step 3 core: the setup init container for Setup only secrets | Task 34 |
| 8 | Task 48: Step 3 core and worker: streamLogs by container; the follower reads setup then agent | Task 34 |
| 8 | Task 49: Step 3 runner and fake pod: prepare and agent phases | Task 22, Task 34 |
| 8 | Task 61: Step 4 foundation: sign-in file flags, runsRefused on agent credential types, and the template and answer-route shapes in PodAccessSchema | Task 34, Task 35 |
| 9 | Task 50: Step 3 worker: secret modes, Gateway secrets in the grant, delivered secrets, and the Forbidden refusal | Task 33, Task 42, Task 43, Task 47 |
| 9 | Task 63: Step 4 plugins: Codex sign-in file through the broker | Task 30, Task 61 |
| 9 | Task 64: Step 4 plugins: OpenCode credentials file through the broker | Task 31, Task 61 |
| 9 | Task 65: Step 4 worker: the refreshAgentSignIn activity | Task 61, Task 62 |
| 9 | Task 67: Step 4 API: runsRefused on agent sign-in types | Task 61 |
| 9 | Task 68: Step 4 stories: refused sign-in types on the agent pane, secret field and agent row | Task 52, Task 61 |
| 9 | Task 72: Step 4 core: env templates and answer routes in the broker | Task 38, Task 61 |
| 10 | Task 56: Step 3 local e2e: placeholders only, Gateway and Setup only secrets, setup test at capacity | Task 23, Task 40, Task 46, Task 48, Task 49, Task 50, Task 73 |
| 10 | Task 57: Step 3 local e2e: the org exposed-secrets setting, Owner only and audit | Task 44, Task 46, Task 50, Task 53 |
| 10 | Task 58: Step 3 local e2e: Forbidden refuses run start and resume | Task 44, Task 46, Task 50, Task 53 |
| 10 | Task 59: Step 3 local e2e: upgraded secrets, audit and duplicate keep modes | Task 45, Task 46, Task 50, Task 53 |
| 10 | Task 60: Step 3 docs: ADR 0107 and 0104 | Task 41, Task 44, Task 46, Task 50 |
| 10 | Task 66: Step 4 worker: sign-in files as placeholders, the refresh timer and the unverified sign-in refusal | Task 19, Task 50, Task 65, Task 72 |
| 10 | Task 69: Step 4 web: wire refused sign-in types; mock e2e | Task 68 |
| 10 | Task 70: Step 4 CI: Codex and OpenCode sign-in refresh in the smoke check | Task 39, Task 63, Task 64, Task 72 |
| 11 | Task 71: Step 4 docs: ADR 0111 and 0107 | Task 60, Task 66, Task 67, Task 69, Task 70 |

```mermaid
graph LR
  T1["1: Step 1 foundation: podAccess plugin contract, testkit probe and the broker_unavailable wait reason"]
  T2["2: Step 1 core: broker foundation: grant schema and compile, module skeletons and the import boundary"]
  T3["3: Step 1 core: broker configuration and operator opt-ins"]
  T4["4: Step 1 core: broker route match and slot swap"]
  T5["5: Step 1 core: broker response scrub"]
  T6["6: Step 1 core: per-run CA with @peculiar/x509"]
  T7["7: Step 1 core: broker grant store"]
  T8["8: Step 1 core: broker pod directory and source-pod check"]
  T9["9: Step 1 core: broker proxy server: CONNECT, TLS end, swap and scrub streaming, refusals"]
  T10["10: Step 1 core: broker connection guard, two-org isolation and the new-plugin proof"]
  T11["11: Step 1 core: run Job spec with the broker proxy, placeholders and the run CA mount"]
  T12["12: Step 1 core: broker egress rule and the agentdesk-broker ingress policy"]
  T13["13: Step 1 core: fake pod --fake-broker-calls seam and credential hash lines"]
  T14["14: Step 1 plugins: fake SCM and fake board podAccess"]
  T73["73: Step 1 API: dev fake hosts over HTTPS with a dev CA"]
  T15["15: Step 1 core: the provider host validates and collects podAccess"]
  T16["16: Step 1 worker: grants written, rotated and removed for runs; redaction from the grant"]
  T17["17: Step 1 worker: setup-test grants"]
  T18["18: Step 1 worker: reconcile removes orphan grants"]
  T19["19: Step 1 worker: runs and setup tests wait while the broker is unhealthy"]
  T20["20: Step 1 worker: the broker entrypoint and the local broker process"]
  T21["21: Step 1 web: broker_unavailable stories and blocked note"]
  T22["22: Step 1 runner and CI: run CA trust and the images-job broker smoke check"]
  T23["23: Step 1 local e2e: runs through the credential broker, and the broker-outage phase"]
  T24["24: Step 1 docs: ADR 0107, 0109, 0113, security conventions and the broker coverage group"]
  T25["25: Step 2 foundation: person-credential methods, podEnv deprecation and runsRefused on connect methods and connections"]
  T26["26: Step 2 plugins: GitHub podAccess and the personal-token flag"]
  T27["27: Step 2 plugins: GitLab podAccess and the personal-token flag"]
  T28["28: Step 2 plugins: Trello podAccess"]
  T29["29: Step 2 plugins: Claude agent podAccess"]
  T30["30: Step 2 plugins: Codex agent podAccess (API key)"]
  T31["31: Step 2 plugins: OpenCode agent podAccess (API key)"]
  T32["32: Step 2 core: the provider host fails closed without podAccess"]
  T33["33: Step 2 worker: no podEnv or workspace token in pods, the model key through the broker, and the personal-token refusal"]
  T34["34: Step 2 core: remove the per-pod credential proxy; pod limits equal the reservation"]
  T35["35: Step 2 API: runsRefused on connect methods and saved connections"]
  T36["36: Step 2 stories: refused connect method and Runs can't use this connection"]
  T37["37: Step 2 web: wire refused connect methods and the connection marker; mock e2e"]
  T38["38: Step 2 core: real-tool broker cases for GitHub, GitLab and Trello"]
  T39["39: Step 2 CI: smoke check with gh, glab and a Trello read"]
  T40["40: Step 2 local e2e: capacity waits, resume and setup test at capacity, personal-token connection"]
  T41["41: Step 2 docs: ADR 0107, 0105, 0111"]
  T42["42: Step 3 foundation: secret modes, gateway spec, secret-policy contracts and routes, with placeholders"]
  T43["43: Step 3 DB: migrations 0085, 0086 and 0087"]
  T44["44: Step 3 API: org and project secret-policy routes"]
  T45["45: Step 3 API: runner duplicate keeps modes; RunnerDto.exposedSecrets"]
  T46["46: Step 3 API: secret modes on the env routes with the value and policy checks"]
  T47["47: Step 3 core: the setup init container for Setup only secrets"]
  T48["48: Step 3 core and worker: streamLogs by container; the follower reads setup then agent"]
  T49["49: Step 3 runner and fake pod: prepare and agent phases"]
  T50["50: Step 3 worker: secret modes, Gateway secrets in the grant, delivered secrets, and the Forbidden refusal"]
  T51["51: Step 3 stories: SecretModeFields and EnvEntryList with secret modes"]
  T52["52: Step 3 stories: Environment tab Forbidden banner and the org General Runner secrets section"]
  T53["53: Step 3 web: secret modes, policy reads and the org setting wired to the API"]
  T54["54: Step 3 mock e2e: add a secret with a mode, Gateway validation and rows"]
  T55["55: Step 3 mock e2e: value needed again, and Forbidden"]
  T56["56: Step 3 local e2e: placeholders only, Gateway and Setup only secrets, setup test at capacity"]
  T57["57: Step 3 local e2e: the org exposed-secrets setting, Owner only and audit"]
  T58["58: Step 3 local e2e: Forbidden refuses run start and resume"]
  T59["59: Step 3 local e2e: upgraded secrets, audit and duplicate keep modes"]
  T60["60: Step 3 docs: ADR 0107 and 0104"]
  T61["61: Step 4 foundation: sign-in file flags, runsRefused on agent credential types, and the template and answer-route shapes in PodAccessSchema"]
  T62["62: Step 4 core: SecretStore.replaceIfVersion"]
  T63["63: Step 4 plugins: Codex sign-in file through the broker"]
  T64["64: Step 4 plugins: OpenCode credentials file through the broker"]
  T72["72: Step 4 core: env templates and answer routes in the broker"]
  T65["65: Step 4 worker: the refreshAgentSignIn activity"]
  T66["66: Step 4 worker: sign-in files as placeholders, the refresh timer and the unverified sign-in refusal"]
  T67["67: Step 4 API: runsRefused on agent sign-in types"]
  T68["68: Step 4 stories: refused sign-in types on the agent pane, secret field and agent row"]
  T69["69: Step 4 web: wire refused sign-in types; mock e2e"]
  T70["70: Step 4 CI: Codex and OpenCode sign-in refresh in the smoke check"]
  T71["71: Step 4 docs: ADR 0111 and 0107"]
  T1 --> T2
  T2 --> T4
  T2 --> T5
  T2 --> T6
  T2 --> T7
  T2 --> T8
  T4 --> T9
  T5 --> T9
  T6 --> T9
  T7 --> T9
  T8 --> T9
  T9 --> T10
  T3 --> T12
  T1 --> T14
  T3 --> T73
  T6 --> T73
  T14 --> T73
  T1 --> T15
  T2 --> T16
  T3 --> T16
  T6 --> T16
  T7 --> T16
  T11 --> T16
  T15 --> T16
  T16 --> T17
  T16 --> T18
  T1 --> T19
  T3 --> T19
  T16 --> T19
  T2 --> T20
  T3 --> T20
  T6 --> T20
  T1 --> T21
  T10 --> T22
  T20 --> T22
  T10 --> T23
  T13 --> T23
  T14 --> T23
  T16 --> T23
  T19 --> T23
  T20 --> T23
  T21 --> T23
  T73 --> T23
  T10 --> T24
  T12 --> T24
  T17 --> T24
  T18 --> T24
  T19 --> T24
  T22 --> T24
  T73 --> T24
  T1 --> T25
  T25 --> T26
  T25 --> T27
  T1 --> T28
  T1 --> T29
  T1 --> T30
  T1 --> T31
  T15 --> T32
  T25 --> T32
  T17 --> T33
  T25 --> T33
  T32 --> T33
  T13 --> T34
  T29 --> T34
  T30 --> T34
  T31 --> T34
  T33 --> T34
  T3 --> T35
  T25 --> T35
  T25 --> T36
  T36 --> T37
  T10 --> T38
  T26 --> T38
  T27 --> T38
  T28 --> T38
  T22 --> T39
  T26 --> T39
  T27 --> T39
  T28 --> T39
  T33 --> T40
  T34 --> T40
  T24 --> T41
  T33 --> T41
  T34 --> T41
  T35 --> T41
  T37 --> T41
  T42 --> T44
  T43 --> T44
  T42 --> T45
  T43 --> T45
  T44 --> T46
  T34 --> T47
  T34 --> T48
  T22 --> T49
  T34 --> T49
  T33 --> T50
  T42 --> T50
  T43 --> T50
  T47 --> T50
  T42 --> T51
  T51 --> T52
  T52 --> T53
  T53 --> T54
  T53 --> T55
  T23 --> T56
  T40 --> T56
  T46 --> T56
  T48 --> T56
  T49 --> T56
  T50 --> T56
  T73 --> T56
  T44 --> T57
  T46 --> T57
  T50 --> T57
  T53 --> T57
  T44 --> T58
  T46 --> T58
  T50 --> T58
  T53 --> T58
  T45 --> T59
  T46 --> T59
  T50 --> T59
  T53 --> T59
  T41 --> T60
  T44 --> T60
  T46 --> T60
  T50 --> T60
  T34 --> T61
  T35 --> T61
  T30 --> T63
  T61 --> T63
  T31 --> T64
  T61 --> T64
  T38 --> T72
  T61 --> T72
  T61 --> T65
  T62 --> T65
  T19 --> T66
  T50 --> T66
  T65 --> T66
  T72 --> T66
  T61 --> T67
  T52 --> T68
  T61 --> T68
  T68 --> T69
  T39 --> T70
  T63 --> T70
  T64 --> T70
  T72 --> T70
  T60 --> T71
  T66 --> T71
  T67 --> T71
  T69 --> T71
  T70 --> T71
```
<!-- dev-plan:graph:end -->

### Task 1: Step 1 foundation: `podAccess` plugin contract, testkit probe and the `broker_unavailable` wait reason

**Depends on:** none

**Files:**

- Create: `packages/plugin-sdk/src/pod-access.ts`
- Modify: `packages/plugin-sdk/src/plugins.ts`
- Modify: `packages/plugin-sdk/src/agent.ts`
- Modify: `packages/plugin-sdk/src/index.ts`
- Modify: `packages/plugin-sdk/src/version.ts`
- Modify: `packages/plugin-sdk/src/testkit/checks.ts`
- Modify: `packages/plugin-sdk/test/schemas.test.ts`
- Modify: `packages/plugin-sdk/test/testkit.test.ts`
- Modify: `packages/contracts/src/schemas/resources.ts`
- Modify: `packages/contracts/src/schemas/resources.test.ts`

**Interfaces:**

- Produces (exported from `@agentdesk/plugin-sdk`):
  - `POD_ACCESS_ATTACH_KINDS = ['header', 'basic', 'query'] as const`; `PodAccessAttachSchema = z.discriminatedUnion('kind', [{ kind: 'header'; name: <RFC 7230 token, 1-64>; prefix?: <1-32 printable, no CR/LF> }, { kind: 'basic'; username?: <0-256, no ':' CR LF> }, { kind: 'query'; name: <[A-Za-z0-9_.-]{1,64}> }])` (closed: an unknown kind fails parse).
  - `PodAccessHostSchema`: lowercase DNS name with optional `:port`, no scheme, path, wildcard or userinfo.
  - `PodAccessPathTemplateSchema`: starts with `/`; placeholders only `{repoPath}`, `{ticketRef}`, `{boardPath}`; may end in `/**`; no `..`, `%`, `\`, `?`, `#`.
  - `PodAccessSchema = z.strictObject({ credentials: z.array(z.strictObject({ id: <[a-z][a-z0-9-]{0,31}>, value: z.string().min(1).max(16384) })).max(16), routes: z.array(z.strictObject({ credentialId, hosts: z.array(PodAccessHostSchema).min(1).max(10), methods: z.array(z.enum(['GET','HEAD','POST','PUT','PATCH','DELETE'])).default([]), paths: z.array(PodAccessPathTemplateSchema).min(1).max(32), attach: PodAccessAttachSchema })).max(64), env: z.array(z.strictObject({ name: <POD_ENV_NAME>, credentialId, placeholderPrefix: <0-32 [A-Za-z0-9_-]>.optional() })).max(16) })` with a refinement that every `credentialId` names a declared credential; `type PodAccess`.
  - `interface PodAccessRun { repoPath: string | null; ticketRef: string | null; boardPath: string | null }`.
  - `CodePart.podAccess?(ctx: ConnectionContext, i: { run: PodAccessRun; workspaceToken: string }): Promise<PodAccess | null>`; `BoardPart.podAccess?(ctx: ConnectionContext, i: { run: PodAccessRun }): Promise<PodAccess | null>`; `AgentRuntime.podAccess?(i: { credential: { type: AgentCredentialType; value: string }; baseUrl: string | null }): PodAccess | null`.
  - `testkit/checks.ts`: a `podAccess` probe that, for a part or runtime declaring it, calls it with fixed fake inputs and fails when the result does not parse with `PodAccessSchema`.
  - `CONTRACT_VERSION` minor bump (`2.7.0` to `2.8.0`).
- Produces (contracts): `WaitReasonSchema` gains `'broker_unavailable'` (additive).

- [ ] **Step 1:** Write failing cases: `schemas.test.ts` describe "PodAccessSchema": each attach kind parses; an unknown kind, a host with a scheme, a path, `*`, userinfo or upper case, 11 hosts, a template with `{other}`, `..`, `%2f`, `?` or a backslash, a route naming an undeclared credential, and a header prefix with CR/LF all fail; a template ending `/**` parses. `testkit.test.ts`: the probe passes a valid declaration, fails an invalid one, and is skipped for a part without `podAccess`. `resources.test.ts`: `broker_unavailable` parses.
- [ ] **Step 2:** Run each case by name. Expected: FAIL.
- [ ] **Step 3:** Implement `pod-access.ts`, the optional methods, the exports, the probe, the version bump and the wait reason.
- [ ] **Step 4:** Run the cases and `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(plugin-sdk): podAccess contract; broker_unavailable wait reason`.

---

### Task 2: Step 1 core: broker foundation: grant schema and compile, module skeletons and the import boundary

**Depends on:** Task 1

**Files:**

- Create: `packages/core/src/broker/grant.ts`
- Create: `packages/core/src/broker/route-match.ts`
- Create: `packages/core/src/broker/swap.ts`
- Create: `packages/core/src/broker/scrub.ts`
- Create: `packages/core/src/broker/ca.ts`
- Create: `packages/core/src/broker/grant-store.ts`
- Create: `packages/core/src/broker/pod-directory.ts`
- Create: `packages/core/src/broker/proxy-server.ts`
- Create: `packages/core/src/broker/index.ts`
- Modify: `packages/core/src/index.ts`
- Create: `packages/core/test/broker/grant.test.ts`
- Modify: `scripts/check-plugin-boundaries.ts`
- Modify: `scripts/check-plugin-boundaries.test.ts`

**Interfaces:**

- Consumes: `PodAccessSchema`, `PodAccess`, `PodAccessRun` (Task 1); `Clock` (`packages/core/src/clock.ts`).
- Produces in `grant.ts` (real):
  - `GrantSubject = 'run' | 'setup-test'`; `CompiledRoute = { index: number; credentialKey: string; hosts: string[]; methods: string[]; paths: string[]; attach: PodAccessAttach }`.
  - `GrantSchema = z.strictObject({ version: z.literal(1), orgId, projectId, subject, subjectId, routes: CompiledRoute[], values: z.record(z.string(), z.string()), proxyKeySha256: <64 hex>, ca: z.strictObject({ certPem, keyPem }), createdAt })`; `type Grant`.
  - `grantSecretName(orgId: string, subject: GrantSubject, subjectId: string): string` (`org-{orgId}-grant-{id}` / `org-{orgId}-grant-setup-{id}`, ids checked as uuids).
  - `fillPathTemplate(template: string, run: PodAccessRun): string | null` (null when a named id is missing; each id is percent-encoded per segment and refused when it holds `..`, `%2f`, `%2e`, `\`, `@`, CR/LF or a host).
  - `compileGrant(input: { parts: { partKey: 'code' | 'board' | 'agent' | `secret.${string}`; access: PodAccess }[]; run: PodAccessRun }): { routes: CompiledRoute[]; values: Record<string, string>; env: { name: string; value: string }[] }` (placeholders for every env entry; only values a route swaps in are kept; duplicate env names throw `GrantCompileError`).
  - `newPlaceholder(prefix?: string): string` (`<prefix or empty>agentdesk-placeholder-<32 lowercase hex from 16 random bytes>`, never derived from a value), `newProxyKey(): string` (32 random bytes, base64url), `hashProxyKey(key: string): string`, `proxyKeyMatches(key: string, sha256: string): boolean` (constant time).
  - `encodeGrantSecret(grant: Grant): Record<string, string>` / `decodeGrantSecret(data: Record<string, string>): Grant`.
- Produces as placeholders, each throwing `Error('not implemented: replaced by Task <n>')`, with these exact signatures:
  - `route-match.ts` (Task 4): `matchRequest(grant: Grant, req: { host: string; method: string; path: string }): { kind: 'route'; route: CompiledRoute } | { kind: 'refused' } | { kind: 'undeclared' }`.
  - `swap.ts` (Task 4): `swapIntoSlot(route: CompiledRoute, req: { headers: Record<string, string | string[]>; url: URL }, values: Record<string, string>, placeholders: Record<string, string>): { headers: Record<string, string | string[]>; url: URL; swapped: string[] }`.
  - `scrub.ts` (Task 5): `scrubForms(value: string): string[]`; `createScrubber(pairs: { value: string; placeholder: string }[]): import('node:stream').Transform`.
  - `ca.ts` (Task 6): `createRunCa(o: { clock: Clock; validForMs: number }): Promise<{ certPem: string; keyPem: string }>`; `issueLeaf(ca: { certPem: string; keyPem: string }, host: string, o: { clock: Clock }): Promise<{ certPem: string; keyPem: string }>`.
  - `grant-store.ts` (Task 7): `interface GrantBackend { namespace: string; put(name: string, data: Record<string, string>, labels: Record<string, string>): Promise<void>; get(name: string): Promise<Record<string, string> | null>; delete(name: string): Promise<void>; list(): Promise<{ name: string; labels: Record<string, string> }[]> }`; `createGrantBackend(config: Pick<Config, 'KUBE_MODE' | 'KUBECONFIG' | 'FAKE_STATE_DIR' | 'BROKER_NAMESPACE'>): GrantBackend`; `class MemoryGrantBackend implements GrantBackend`; `class GrantWriter { constructor(backend: GrantBackend); write(grant: Grant): Promise<void>; remove(orgId: string, subject: GrantSubject, subjectId: string): Promise<void>; list(): Promise<{ orgId: string; subject: GrantSubject; subjectId: string; name: string }[]> }`; `class GrantReader { constructor(backend: GrantBackend, o: { ttlMs: number; clock: Clock }); read(name: string): Promise<Grant | null> }`.
  - `pod-directory.ts` (Task 8): `interface PodEntry { ip: string; namespace: string; labels: Record<string, string> }`; `interface PodDirectory { lookup(ip: string): PodEntry | null; close(): void }`; `createKubePodDirectory(o: { api: CoreV1Api; watch: Watch; runsNamespace: string }): Promise<PodDirectory>`; `skipPodDirectory(): PodDirectory`; `checkSourcePod(dir: PodDirectory, ip: string, o: { runsNamespace: string; expect: { orgId: string; subject: GrantSubject; subjectId: string } | null; skip: boolean }): 'ok' | 'not_run_pod' | 'wrong_pod'`.
  - `proxy-server.ts` (Task 9): `createBrokerProxy(o: { grants: GrantReader; pods: PodDirectory; runsNamespace: string; skipPodCheck: boolean; allowCidrs: readonly string[]; upstreamCa?: readonly string[]; resolve?: (host: string) => Promise<string[]>; log: (line: BrokerLogLine) => void; clock: Clock }): { server: import('node:net').Server; close(): Promise<void> }`; `type BrokerLogLine = { orgId?: string; subject?: GrantSubject; subjectId?: string; host?: string; method?: string; route?: number; reason?: 'not_run_pod' | 'bad_key' | 'no_grant' | 'wrong_pod' | 'route' | 'method' | 'path' | 'blocked' | 'upstream' | 'upgrade'; status?: number; bytes?: number }`.
- `broker/index.ts` exports every module; `packages/core/src/index.ts` adds `export * from './broker'`.
- `check-plugin-boundaries.ts`: a file under `packages/core/src/broker/` importing any `@agentdesk/plugin-*` package other than `@agentdesk/plugin-sdk` fails the check.

- [ ] **Step 1:** Write failing cases: `grant.test.ts`: `compileGrant` over a test-only plugin's `podAccess` keeps only swapped values, namespaces credential keys by part, gives each env entry a placeholder, drops a route whose template names a missing id; `newPlaceholder` matches `^<prefix>agentdesk-placeholder-[0-9a-f]{32}$` and two calls differ; each credential in one grant gets its own placeholder; `fillPathTemplate` table (`..`, `%2f`, `%2e`, backslash, `@`, CR/LF, `evil.com/x` in an id) never widens a path; `grantSecretName` for both subjects and a non-uuid id; `encodeGrantSecret` / `decodeGrantSecret` round trip and a tampered body refused; `proxyKeyMatches` true/false. `check-plugin-boundaries.test.ts`: a broker file importing `@agentdesk/plugin-github-scm` fails, `@agentdesk/plugin-sdk` passes.
- [ ] **Step 2:** Run each case by name. Expected: FAIL.
- [ ] **Step 3:** Implement `grant.ts`, the placeholder modules with their exact signatures, both barrels and the boundary rule.
- [ ] **Step 4:** Run the cases and `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(core): broker grant schema and module skeletons`.

---

### Task 3: Step 1 core: broker configuration and operator opt-ins

**Depends on:** none

**Files:**

- Modify: `packages/core/src/config.ts`
- Modify: `packages/core/test/config.test.ts`
- Modify: `.env.example`

**Interfaces:**

- Produces (`Config`): `RUN_CREDENTIAL_BROKER: 'on' | 'off'` (default `on`), `BROKER_PROXY_URL?: string` (http URL, no userinfo), `BROKER_HEALTH_URL?: string`, `BROKER_NAMESPACE` (default `agentdesk-broker`), `BROKER_POD_SELECTOR?: { namespace: string; labels: Record<string, string> }` (parsed from `namespace=<ns>,<k>=<v>,…`), `BROKER_PROXY_PORT` (default `3128`), `BROKER_HEALTH_PORT` (default `3129`), `BROKER_GRANT_CACHE_SECONDS` (default `10`), `RUN_ALLOW_PERSON_TOKENS: boolean` (default `false`), `RUN_ALLOW_UNVERIFIED_SIGNIN: boolean` (default `false`), `FAKE_HOSTS_PORT` (default `3443`), `FAKE_GATEWAY_HOST_PORT` (default `3444`).
- Produces: `assertBrokerConfig(config: Config): void` (throws when `NODE_ENV=production` and `RUN_CREDENTIAL_BROKER=off`; throws outside `KUBE_MODE=fake` when the broker is on and `BROKER_PROXY_URL`, `BROKER_HEALTH_URL` or `BROKER_POD_SELECTOR` is unset); `refusesPersonTokens(config): boolean` and `refusesUnverifiedSignIn(config): boolean` (true only in production without the opt-in).
- `.env.example`: the new keys with local values (`BROKER_PROXY_URL=http://127.0.0.1:3128`, `BROKER_HEALTH_URL=http://127.0.0.1:3129/healthz`, `FAKE_HOSTS_PORT=3443`, `FAKE_GATEWAY_HOST_PORT=3444`, `RUN_EGRESS_ALLOW_CIDRS=127.0.0.0/8,::1/128` so the broker's blocked-range check passes for the dev fake hosts).

- [ ] **Step 1:** Write failing cases in `config.test.ts` describe "credential broker config": defaults (the two fake host ports included); `off` refused in production and allowed in development; each of the three missing keys refused outside fake mode and allowed in fake mode; selector parse and a bad selector; both refusal helpers in production with and without the opt-in and outside production (BR-25, BR-26 unit half).
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement the keys, `assertBrokerConfig` and the helpers; update `.env.example`.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(core): credential broker configuration`.

---

### Task 4: Step 1 core: broker route match and slot swap

**Depends on:** Task 2

**Files:**

- Modify: `packages/core/src/broker/route-match.ts`
- Modify: `packages/core/src/broker/swap.ts`
- Create: `packages/core/test/broker/route-match.test.ts`
- Create: `packages/core/test/broker/swap.test.ts`

**Interfaces:**

- Consumes: `Grant`, `CompiledRoute` (Task 2).
- Produces: the real `matchRequest` and `swapIntoSlot` (replacing the Task 2 placeholders): hosts compared lowercased; a route host without a port matches port 443 only, one with a port matches only that port (spec "Route hosts"); methods empty = all; a path matches an exact template or a `/**` prefix after dot-segment and percent-decoding normalisation; a declared host with no matching route or method is `refused`; an undeclared host is `undeclared`. Swap only into the route's slot (header by name with optional prefix, Basic password with the optional user name, query parameter by name) and only when the slot holds exactly the placeholder; anything else is left as sent.

- [ ] **Step 1:** Write failing table-driven cases (security tests "Route templates…", "Swap only in the named slot…"): matching per attach kind; method refused; path refused; `..`, `%2e%2e`, `%2f`, double slashes and a trailing `?` cannot reach another repo's path; host case; `api.example.com` matches `:443` only and `localhost:3443` matches only port 3443; a placeholder in the body, another header or another query parameter is untouched; a slot with the placeholder plus extra text is untouched; a Basic header whose password is the placeholder gets the value with the route's user name.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement both modules.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(core): broker route match and slot swap`.

---

### Task 5: Step 1 core: broker response scrub

**Depends on:** Task 2

**Files:**

- Modify: `packages/core/src/broker/scrub.ts`
- Create: `packages/core/test/broker/scrub.test.ts`

**Interfaces:**

- Produces: the real `scrubForms` (raw, Basic base64 of `user:value` and `:value`, percent-encoded, JSON-escaped) and `createScrubber` (a streaming Transform replacing every form of every value with its placeholder's same form, keeping a tail of the longest form's length minus 1 byte across chunks, honouring backpressure, never buffering a whole body).

- [ ] **Step 1:** Write failing cases: each form replaced; a value split across two, three and one-byte chunks; two values overlapping; output byte count equals input minus the differences; no value in the output for 1 MiB written in random chunk sizes from a fixed seed; backpressure (a paused reader stops the writer).
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(core): broker response scrub`.

---

### Task 6: Step 1 core: per-run CA with `@peculiar/x509`

**Depends on:** Task 2

**Files:**

- Modify: `packages/core/src/broker/ca.ts`
- Modify: `packages/core/package.json`
- Modify: `pnpm-lock.yaml`
- Create: `packages/core/test/broker/ca.test.ts`

**Interfaces:**

- Produces: the real `createRunCa` (ECDSA P-256, CA basic constraints, valid from the clock's now for `validForMs` plus a 10-minute margin) and `issueLeaf` (ECDSA P-256 leaf for one host, SAN = that host, 24 h or the CA's end, whichever is first, signed by the CA). `@peculiar/x509` at an exact version (no `^`).

- [ ] **Step 1:** Write failing cases: a leaf verifies against its CA with Node's `X509Certificate.verify`; another run's CA does not verify it; key type P-256; validity from an injected clock; SAN holds exactly the host; a host with a port or a wildcard is refused.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Add the pinned dependency (`pnpm --filter @agentdesk/core add -E @peculiar/x509@<version>`), implement `ca.ts`.
- [ ] **Step 4:** Run by name. Expected: PASS. Record the package and its transitive dependencies for the PR body.
- [ ] **Step 5:** Commit `feat(core): per-run broker CA`.

---

### Task 7: Step 1 core: broker grant store

**Depends on:** Task 2

**Files:**

- Modify: `packages/core/src/broker/grant-store.ts`
- Create: `packages/core/test/broker/grant-store.test.ts`

**Interfaces:**

- Consumes: `Grant`, `grantSecretName`, `encodeGrantSecret`, `decodeGrantSecret` (Task 2).
- Produces: the real `GrantBackend` implementations (Kubernetes Secrets in `BROKER_NAMESPACE` with labels `agentdesk/kind=grant`, `agentdesk/org-id`, `agentdesk/run-id` or `agentdesk/setup-test-id`; create-or-replace; a 404 delete is success; file backend under `FAKE_STATE_DIR/grants` with 0600 files; `MemoryGrantBackend` recording `namespace`), `GrantWriter` and `GrantReader` (in-memory TTL cache of `ttlMs`, a miss re-reads, a removed grant is gone after the TTL, values never logged).

- [ ] **Step 1:** Write failing cases: write then read; replace keeps one object with the same name; remove then read after the TTL is null (fake timers); a read inside the TTL is served from cache, after it re-read (rotation visible within 10 s); `list` parses org, subject and id from labels and skips a Secret without them; the memory backend records the broker namespace; the Kubernetes backend's calls (a fake `CoreV1Api`) target `BROKER_NAMESPACE`.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(core): broker grant store`.

---

### Task 8: Step 1 core: broker pod directory and source-pod check

**Depends on:** Task 2

**Files:**

- Modify: `packages/core/src/broker/pod-directory.ts`
- Create: `packages/core/test/broker/pod-directory.test.ts`
- Create: `packages/core/test/broker/source-pod-cases.ts`

**Interfaces:**

- Produces: the real `createKubePodDirectory` (list + watch of pods in `RUNS_NAMESPACE`, keyed by pod IP; a deleted pod is removed at once; an IP reused by a new pod maps to the new pod only), `skipPodDirectory` (fake mode) and `checkSourcePod` (`not_run_pod` for an unknown address, another namespace or a pod without `app.kubernetes.io/managed-by: agentdesk`; `wrong_pod` when the pod's org, run or setup-test labels differ from `expect`; `ok` otherwise; `skip` returns `ok`).
- Produces `source-pod-cases.ts`: one exported table of cases (unknown IP, other namespace, unlabelled pod, pod not yet seen, deleted pod, reused IP, matching pod, other run's pod) used by this test and by the connection-level guard test (Task 10).

- [ ] **Step 1:** Write failing cases from the shared table, with ordered watch events (ADDED, MODIFIED, DELETED, ADDED reusing the IP) and `skip`.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(core): broker pod directory and source-pod check`.

---

### Task 9: Step 1 core: broker proxy server: CONNECT, TLS end, swap and scrub streaming, refusals

**Depends on:** Task 4, Task 5, Task 6, Task 7, Task 8

**Files:**

- Modify: `packages/core/src/broker/proxy-server.ts`
- Create: `packages/core/test/broker/proxy-server.test.ts`
- Create: `packages/core/test/broker/upstream-doubles.ts`

**Interfaces:**

- Consumes: `matchRequest`, `swapIntoSlot` (Task 4), `createScrubber` (Task 5), `issueLeaf` (Task 6), `GrantReader`, `MemoryGrantBackend` (Task 7), `checkSourcePod` (Task 8), the guarded transport's blocked-range check (`packages/core/src/net/guarded-http.ts`).
- Produces: the real `createBrokerProxy`: always goes upstream over verified TLS (no plaintext-upstream branch), trusting Node's bundled roots plus `upstreamCa` when given (added, never replacing them); reads `Proxy-Authorization` (grant name + key) on CONNECT and absolute-URI requests; 407 when the grant is missing, the key hash differs or the source pod is not the grant's; for a declared host, ends TLS with a leaf from the run's CA, matches each inner request (403 with fixed text on route, method or path), swaps, sends `accept-encoding: identity`, decodes gzip/deflate/br if the host compresses anyway, scrubs response headers and body, refuses `Upgrade` on swapped requests, streams with backpressure; for an undeclared host, a plain tunnel after every DNS answer passes the blocked-range check (`RUN_EGRESS_ALLOW_CIDRS` exceptions), 502 with fixed text otherwise; one structured log line per request (no query, header, body or value); OTel span per request through the existing tracing setup.
- Produces `upstream-doubles.ts`: loopback HTTPS doubles (API echo, model API, token endpoint, smart-HTTP git via `git http-backend`) with certs issued by `ca.ts`, trusted by the broker through `upstreamCa`, port 0, a connection counter and explicit chunk writers.

- [ ] **Step 1:** Write failing loopback cases (spec "Broker as a real forward proxy"): swap per attach kind with `curl` through `HTTPS_PROXY`; a placeholder in a body arrives unchanged; echo scrubbed in all forms and across chunk splits; gzip, deflate and br responses scrubbed; `Upgrade` refused; 403 for another path and method; 407 for a missing grant, a wrong key and a removed grant (BR-5 broker half); 502 for a blocked address; an undeclared host tunnelled with nothing added and a private address refused; real `git clone` and `git push` through the broker against the `git http-backend` double; a client trusting only run B's CA rejects run A's leaf; a closed upstream gives the client a connection error (BR-9 broker half); an upstream whose cert is not signed by a bundled root or `upstreamCa` fails with 502 (no plaintext fallback); log capture holds no value.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement the proxy server and the doubles.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(core): broker proxy server`.

---

### Task 10: Step 1 core: broker connection guard, two-org isolation and the new-plugin proof

**Depends on:** Task 9

**Files:**

- Modify: `packages/core/src/broker/proxy-server.ts`
- Modify: `packages/core/test/broker/proxy-server.test.ts`

**Interfaces:**

- Consumes: `source-pod-cases.ts` (Task 8), `upstream-doubles.ts` (Task 9).
- Produces: in `createBrokerProxy`, a connection-level check before any byte is read: the source address must map to a live pod in `runsNamespace` with the sandbox label (the same `checkSourcePod` helper with `expect: null`); otherwise the socket is destroyed with nothing read, answered or tunnelled and one log line with reason `not_run_pod`; `skipPodCheck` turns it off.

- [ ] **Step 1:** Write failing cases: the shared source-pod table run through the connection guard (client sees `end` with zero bytes, the upstream double counts no connection, no TLS handshake); a sandbox pod with a bad key still 407 and a good key 200; fake mode lets an unknown address reach the per-request check; two orgs with two grants: key A from pod B 407, key A after removal 407, run B to run A's repo or card 403, org B's repo in run A 403 (BR-29); the test-only plugin (defined in the test) whose `podAccess` declares its own loopback host, one credential and each attach kind: swap into the named slot, another path or method 403, placeholder untouched elsewhere.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement the connection guard.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(core): broker refuses connections not from a run pod`.

---

### Task 11: Step 1 core: run Job spec with the broker proxy, placeholders and the run CA mount

**Depends on:** none

**Files:**

- Modify: `packages/core/src/kube/job-spec.ts`
- Modify: `packages/core/test/kube/job-spec.test.ts`

**Interfaces:**

- Produces: `BROKER_PROXY_URL_KEY = 'broker-proxy-url'`, `BROKER_CA_KEY = 'broker-ca'`, `BROKER_CA_PATH = '/run/agentdesk/broker-ca.crt'`; `RunJobInput.broker?: { placeholderEnv: { name: string; value: string }[] }` and the same on `SetupTestJobInput`. With `broker` set: `HTTPS_PROXY` and `https_proxy` from `secretKeyRef` `BROKER_PROXY_URL_KEY` (never literal), `NO_PROXY`/`no_proxy` `127.0.0.1,localhost,::1`, placeholders as literal env values, the run Secret key `broker-ca` mounted read-only at `BROKER_CA_PATH` (mode 0444). Without `broker` the spec is today's (the step 1 path for providers without `podAccess` and `RUN_CREDENTIAL_BROKER=off`).

- [ ] **Step 1:** Write failing cases: with `broker`, both proxy variables are `secretKeyRef`s, no literal env value holds the proxy key, the CA volume and mount, placeholders literal; without it, the spec equals today's; a placeholder env name outside `POD_ENV_NAME` throws.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name and the existing job-spec cases by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(core): run pods reach the credential broker`.

---

### Task 12: Step 1 core: broker egress rule and the `agentdesk-broker` ingress policy

**Depends on:** Task 3

**Files:**

- Modify: `packages/core/src/kube/network-policy.ts`
- Modify: `packages/core/test/kube/network-policy.test.ts`
- Modify: `apps/worker/src/main.ts`
- Modify: `apps/worker/test/main-boot.test.ts`

**Interfaces:**

- Consumes: `BROKER_POD_SELECTOR`, `BROKER_PROXY_PORT`, `BROKER_HEALTH_PORT`, `assertBrokerConfig` (Task 3).
- Produces: `BROKER_NETWORK_POLICY_NAME = 'agentdesk-broker'`; `buildRunNetworkPolicy(o: { allowCidrs; broker?: { namespace: string; labels: Record<string, string>; proxyPort: number } })` adds one egress rule to the broker pods on the proxy port; `buildBrokerNetworkPolicy(o: { namespace: string; labels: Record<string, string>; runsNamespace: string; proxyPort: number; healthPort: number }): V1NetworkPolicy` (selects only the broker pods; types exactly `[Ingress]`; proxy port with exactly one `from` peer holding both `namespaceSelector` `kubernetes.io/metadata.name: <runsNamespace>` and `podSelector` `app.kubernetes.io/managed-by: agentdesk`; health port open); `ensureRunNetworkPolicy` takes the name from the policy's own metadata on replace; `applyRunNetworkPolicy` creates or replaces both under `managed` on a real cluster, neither under `external` or fake, and passes on an apply error. Worker `main.ts` calls `assertBrokerConfig` before start and its start log names both policies.

- [ ] **Step 1:** Write failing cases in `network-policy.test.ts` (spec "Broker ingress NetworkPolicy"): the egress rule; the ingress policy's selector, types, one AND peer, open health port; both applied under `managed`, neither under `external` or fake; an apply error for either is thrown; replace uses the policy's own name. `main-boot.test.ts`: start refused by `assertBrokerConfig`; the start log names both policies.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(core): broker network policies`.

---

### Task 13: Step 1 core: fake pod `--fake-broker-calls` seam and credential hash lines

**Depends on:** none

**Files:**

- Modify: `packages/core/src/kube/fake-pod.mjs`
- Modify: `packages/core/test/kube/fake-pod.test.ts`

**Interfaces:**

- Produces in the fake pod: `--fake-broker-calls=<b64 JSON list of { name; method; url; headers?; body? }>` in the prompt (and a `broker-calls` file in the state dir for calls made later in the run) makes each request through `HTTPS_PROXY` always, even for `localhost`, which is in `NO_PROXY` (the one known difference from a real pod, spec "Dev fake hosts"), trusting `BROKER_CA_PATH`, and logs `agentdesk: broker-call <name> <status> <b64 body>`; for every env name listed in `AGENTDESK_CREDENTIAL_ENV` (comma list the worker sets) and every `E2E_` name it logs `agentdesk: env <NAME> <first 12 hex of sha256(value)>`, and for the workspace token file `agentdesk: file workspace-token <12 hex>`. Placeholders are logged as hashes like any value; no raw value except through `--fake-echo-env`.

- [ ] **Step 1:** Write failing cases: a call through a loopback proxy double is made and logged; a call to `https://localhost:<port>/…` with `NO_PROXY` holding `localhost` still goes through the proxy double; a later call read from the state file; hash lines for listed credential names and the token file; an unlisted name gets no line; the prompt is never executed.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `test(core): fake pod broker calls and credential hash lines`.

---

### Task 14: Step 1 plugins: fake SCM and fake board `podAccess`

**Depends on:** Task 1

**Files:**

- Create: `plugins/fake-scm/src/pod-access.ts`
- Modify: `plugins/fake-scm/src/code.ts`
- Modify: `plugins/fake-scm/src/board.ts`
- Modify: `plugins/fake-scm/src/config.ts`
- Create: `plugins/fake-scm/test/pod-access.test.ts`

**Interfaces:**

- Consumes: `PodAccess`, `CodePart.podAccess`, `BoardPart.podAccess` (Task 1).
- Produces: `FakeConfigSchema` gains `FAKE_HOSTS_PORT` (default `3443`). `FAKE_SCM_HOST_PATH_PREFIX = '/scm'` and `FAKE_BOARD_HOST_PATH_PREFIX = '/board'` exported from `pod-access.ts`. Fake SCM `code.podAccess` (routes on host `localhost:${FAKE_HOSTS_PORT}` under `/scm/` for repo info, push and change request on `{repoPath}` only, plus the code echo endpoint; header attach with the workspace token) and fake board `board.podAccess` (same host under `/board/`: card read, comments read and comment post on `{boardPath}`/`{ticketRef}` only, plus the board echo endpoint; query attach `key`/`token`); env names as today's fake variables. The paths are the ones the dev fake host handlers serve (Task 73).

- [ ] **Step 1:** Write failing cases in `pod-access.test.ts`: both declarations parse with `PodAccessSchema`; the host is `localhost:<FAKE_HOSTS_PORT>` (default and a set port); paths only from the run's ids and only under `/scm/` or `/board/`; board routes absent without a board ticket.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(plugins): fake SCM and fake board podAccess`.

---

### Task 73: Step 1 API: dev fake hosts over HTTPS with a dev CA

**Depends on:** Task 3, Task 6, Task 14

**Files:**

- Modify: `plugins/fake-scm/src/dev.ts`
- Create: `apps/api/src/dev/fake-hosts.ts`
- Modify: `apps/api/src/main.ts`
- Modify: `apps/api/src/dev/fake.controller.ts`
- Create: `apps/api/test/dev-fake-hosts.test.ts`
- Modify: `apps/api/test/dev-fake.int.test.ts`

**Interfaces:**

- Consumes: `createRunCa`, `issueLeaf` (Task 6), `FAKE_HOSTS_PORT`, `FAKE_GATEWAY_HOST_PORT` (Task 3), `FAKE_SCM_HOST_PATH_PREFIX`, `FAKE_BOARD_HOST_PATH_PREFIX` and the `podAccess` paths (Task 14), `devRoutesEnabled` (`apps/api/src/dev/dev-routes.guard.ts`), `isLoopbackAddress` (`apps/api/src/dev/loopback-only.guard.ts`), `FakeStore`.
- Produces in `plugins/fake-scm/src/dev.ts` (plain functions over `FakeStore`, no Nest): `FAKE_GATEWAY_SECRET_VALUE = 'test-token-not-real-gateway'`; `fakeHostHandler(store: FakeStore): (req: IncomingMessage, res: ServerResponse) => void` for `localhost:${FAKE_HOSTS_PORT}`: under `/scm/` repo info and push recording, change request create and the code echo endpoint; under `/board/` card read, comments read, comment post and the board echo endpoint (echo endpoints answer with the credential they received); each handler answers 401 unless the real value (the store's workspace token, board key and token) is in its slot; `fakeGatewayHostHandler(): (req, res) => void` for `localhost:${FAKE_GATEWAY_HOST_PORT}`: 200 only when `Authorization` holds `FAKE_GATEWAY_SECRET_VALUE`, 401 otherwise; read-back helpers `pushedBranches(repo)` and `postedComments(card)` on the dev controls.
- Produces in `apps/api/src/dev/fake-hosts.ts`: `startDevFakeHosts(o: { config: Pick<Config, 'NODE_ENV' | 'PROVIDER_PLUGINS' | 'FAKE_STATE_DIR' | 'FAKE_HOSTS_PORT' | 'FAKE_GATEWAY_HOST_PORT'>; store: FakeStore; clock: Clock; ports?: { hosts: number; gateway: number } }): Promise<{ ports: { hosts: number; gateway: number }; close(): Promise<void> } | null>`: null unless `devRoutesEnabled(config)`; before listen, makes a dev CA with `createRunCa` valid 30 days, written to `${FAKE_STATE_DIR}/dev-hosts/ca.crt` and `ca.key` (0600), reusing an existing one unless it is within a day of expiry; mints the `localhost` leaf in memory with `issueLeaf` (host name only, never a port) and re-mints it before it expires; two `node:https` listeners bound to `127.0.0.1` and `::1` only, each dropping a connection whose socket address fails `isLoopbackAddress`. `apps/api/src/main.ts` calls it after `createApp` and closes it on shutdown. `fake.controller.ts` gains only the read-back controls the e2e helpers use, behind the session like the other `/dev/fake` routes: pushed branches and posted comments (its existing controls unchanged). Nothing is added under `/dev` for the hosts themselves; the session guard is unchanged.

- [ ] **Step 1:** Write failing cases in `dev-fake-hosts.test.ts` (plain unit test, file-based store in a temp dir, port 0, injected clock): each `/scm/` and `/board/` handler answers with the right credential and 401 otherwise; both echo endpoints echo; the Gateway host 200 with `FAKE_GATEWAY_SECRET_VALUE` and 401 otherwise; a connection from a non-loopback address (injected socket address) is dropped; not started in production or without a fake plugin; the CA file is written 0600, reused on a second start and replaced within a day of expiry; the leaf verifies against the CA and its SAN is `localhost` only; the leaf is re-minted before expiry. `dev-fake.int.test.ts`: the pushed-branches and posted-comments read-back controls answer behind the session.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement the handlers, the listeners, the start call and the read-back controls.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(api): dev fake hosts over HTTPS`.

---

### Task 15: Step 1 core: the provider host validates and collects `podAccess`

**Depends on:** Task 1

**Files:**

- Modify: `packages/core/src/providers/host.ts`
- Modify: `packages/core/src/providers/errors.ts`
- Modify: `packages/core/test/providers/host.test.ts`

**Interfaces:**

- Produces on `BoundConnection`: `codePodAccess(i: { run: PodAccessRun; workspaceToken: string }): Promise<PodAccess | null>` and `boardPodAccess(i: { run: PodAccessRun }): Promise<PodAccess | null>` (null when the part declares none; the result parsed with `PodAccessSchema`, a bad one throws `PodAccessInvalidError`); `PodAccessInvalidError` in `errors.ts`. Step 1 keeps `boardPodEnv` and today's path for a part without `podAccess`.

- [ ] **Step 1:** Write failing cases in `host.test.ts`: a part declaring `podAccess` is collected and parsed; an unknown attach kind throws `PodAccessInvalidError`; a plugin error maps like other parts; "a provider without podAccess keeps today's path" (null, `boardPodEnv` still returned).
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(core): collect plugin podAccess`.

---

### Task 16: Step 1 worker: grants written, rotated and removed for runs; redaction from the grant

**Depends on:** Task 2, Task 3, Task 6, Task 7, Task 11, Task 15

**Files:**

- Modify: `apps/worker/src/activities/run.activities.impl.ts`
- Modify: `apps/worker/src/activities/run.activities.ts`
- Modify: `apps/worker/src/activities/index.ts`
- Modify: `apps/worker/test/helpers/activity-deps.ts`
- Modify: `apps/worker/test/run.activities.int.test.ts`
- Modify: `apps/worker/test/token-refresh.test.ts`

**Interfaces:**

- Consumes: `compileGrant`, `grantSecretName`, `newProxyKey`, `hashProxyKey` (Task 2), `createRunCa` (Task 6), `GrantWriter`, `GrantReader`, `MemoryGrantBackend`, `createGrantBackend` (Task 7), `RunJobInput.broker`, `BROKER_PROXY_URL_KEY`, `BROKER_CA_KEY` (Task 11), `codePodAccess`, `boardPodAccess` (Task 15), config keys (Task 3).
- Produces: activity deps gain `grants: GrantWriter` and `grantReader: GrantReader` (`activity-deps.ts` with a `MemoryGrantBackend` in `BROKER_NAMESPACE`). `createRunSecretAndJob` (fresh start, resume, restart): mints the token, collects code, board (only when the ticket is a board card) and agent `podAccess`, compiles the grant from the stored `repoPath`, `ticketRef`, `boardPath`, makes a new proxy key and CA, writes the grant (create-or-replace, same name) before `ensureJob`, and puts only placeholders, the proxy URL with key and the CA cert in the run Secret; `AGENTDESK_CREDENTIAL_ENV` lists the placeholder names. A provider without `podAccess` keeps today's path (step 1). `refreshWorkspaceToken` rewrites the grant's token (timing unchanged); `deleteJob` and `ensureJobGone` remove the grant with the run Secret; `redactionList` reads the real values from the grant.

- [ ] **Step 1:** Write failing cases in `run.activities.int.test.ts` describe "credential broker grants": grant written before the Job with only swapped values, in `BROKER_NAMESPACE`, named `org-{orgId}-grant-{runId}`, no App private key or login secret; run Secret and pod env hold placeholders only; a code-side ticket gets no board route (BR-28 worker half); resume rewrites the grant with a new key and CA; idempotent retry keeps one grant; grant removed on finish, cancel, fail, park and `ensureJobGone` (BR-5 worker half); `redactionList` still covers real values; a provider without `podAccess` keeps today's path; the test-only plugin's routes compile into the grant and its env names hold placeholders. `token-refresh.test.ts`: the refreshed token lands in the grant, never in the run Secret.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name and the existing `run.activities.int.test.ts` start, resume and end cases by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(worker): credential broker grants for runs`.

---

### Task 17: Step 1 worker: setup-test grants

**Depends on:** Task 16

**Files:**

- Modify: `apps/worker/src/activities/setup-test.activities.impl.ts`
- Modify: `apps/worker/test/setup-test.activities.int.test.ts`

**Interfaces:**

- Consumes: the grant deps and helpers (Task 16).
- Produces: the setup-test activity writes `org-{orgId}-grant-setup-{setupTestId}` (subject `setup-test`) before its Job, removes it at the end, and builds the Job with `broker` placeholders.

- [ ] **Step 1:** Write failing cases: grant written and removed; setup-test Secret holds placeholders; a provider without `podAccess` keeps today's path.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(worker): credential broker grants for setup tests`.

---

### Task 18: Step 1 worker: reconcile removes orphan grants

**Depends on:** Task 16

**Files:**

- Modify: `apps/worker/src/activities/reconcile.activity.ts`
- Modify: `apps/worker/test/reconcile.int.test.ts`

**Interfaces:**

- Consumes: `GrantWriter.list`, `GrantWriter.remove` (Task 7, wired by Task 16).
- Produces: reconcile deletes every grant with no live run or setup test, like orphan run Secrets.

- [ ] **Step 1:** Write failing cases: an orphan run grant and an orphan setup-test grant are removed; a live run's grant is kept; another org's live run is never touched by a wrong label match.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(worker): reconcile removes orphan grants`.

---

### Task 19: Step 1 worker: runs and setup tests wait while the broker is unhealthy

**Depends on:** Task 1, Task 3, Task 16

**Files:**

- Create: `apps/worker/src/activities/broker-health.activity.ts`
- Modify: `apps/worker/src/activities/run.activities.ts`
- Modify: `apps/worker/src/workflows/run.workflow.ts`
- Modify: `apps/worker/src/workflows/setup-test.workflow.ts`
- Create: `apps/worker/test/broker-health.activity.test.ts`
- Create: `apps/worker/test/run.workflow.broker-health.test.ts`
- Modify: `apps/worker/test/setup-test.workflow.test.ts`
- Modify: `apps/worker/test/stub-workflows.ts`

**Interfaces:**

- Consumes: `broker_unavailable` (Task 1), `BROKER_HEALTH_URL`, `RUN_CREDENTIAL_BROKER` (Task 3), the activity registration (Task 16).
- Produces: `checkBrokerHealth(): Promise<{ healthy: boolean }>` (GET `BROKER_HEALTH_URL`, 2 s timeout, no retries inside; always healthy when the broker is off). In the run workflow (fresh start, resume, crash restart) and the setup-test workflow, before `requestSlot`: while unhealthy, status `queued` with wait reason `broker_unavailable` and a re-check on a 30 s timer, holding no lease; guarded by `patched('broker-health-wait')`. The gate workflow is not changed.

- [ ] **Step 1:** Write failing cases: activity healthy, 500, timeout and broker off; workflow (time-skipping): unhealthy then healthy starts by itself and clears the reason (BR-8 workflow half); no slot requested while waiting; resume and setup test wait the same way; cancel while waiting; a broker outage mid-run changes no status (BR-9 workflow half); a replay of a history recorded before the patch takes the old path.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name and the existing `run.workflow.resource-gate.test.ts` and `setup-test.workflow.test.ts` cases by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(worker): wait for the credential broker before a pod start`.

---

### Task 20: Step 1 worker: the broker entrypoint and the local broker process

**Depends on:** Task 2, Task 3, Task 6

**Files:**

- Create: `apps/worker/src/broker-main.ts`
- Modify: `apps/worker/package.json`
- Create: `apps/worker/test/broker-main.test.ts`
- Modify: `process-compose.yaml`
- Modify: `docker-compose.yml`

**Interfaces:**

- Consumes: `createBrokerProxy`, `GrantReader`, `createGrantBackend`, `createKubePodDirectory`, `skipPodDirectory` (Task 2 signatures), config (Task 3).
- Produces: `startBroker(config: Config, deps?: Partial<BrokerDeps>): Promise<{ close(): Promise<void>; proxyPort: number; healthPort: number }>`; refuses to start when `RUN_CREDENTIAL_BROKER=off` or `assertBrokerConfig` throws; proxy listener on `BROKER_PROXY_PORT`; health listener on `BROKER_HEALTH_PORT` answering only `GET /healthz` (200 once the grant backend and pod directory are ready) and refusing CONNECT and absolute-URI requests; `KUBE_MODE=fake` uses `skipPodDirectory` and the file grant backend, and only then sets `upstreamCa` from `${FAKE_STATE_DIR}/dev-hosts/ca.crt` (resolved as `FAKE_STATE_DIR` is; no file, nothing added; no config key). Script `broker` (`tsx src/broker-main.ts`). A `broker` process in `process-compose.yaml` and `docker-compose.yml` with the `.env` keys and `depends_on: api` (healthy), so the dev CA exists before the broker reads it.

- [ ] **Step 1:** Write failing cases in `broker-main.test.ts` (like `main-boot.test.ts`): health answers; a CONNECT and an absolute-URI GET on the health port get no tunnel and no upstream call; start refused with the broker off in production and with a missing key outside fake mode; in fake mode `upstreamCa` holds the dev CA file's certificate, and nothing when the file is absent; outside fake mode it is never set even when the file exists.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement the entrypoint, the script and both compose entries.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(worker): credential broker entrypoint`.

---

### Task 21: Step 1 web: `broker_unavailable` stories and blocked note

**Depends on:** Task 1

**Files:**

- Modify: `apps/web/src/mocks/dto/runs.ts`
- Modify: `apps/web/src/screens/RunDetail.tsx`
- Modify: `apps/web/src/screens/runDetail.stories.tsx`
- Modify: `apps/web/src/screens/runs.stories.tsx`
- Modify: `apps/web/src/screens/runDetail.test.tsx`
- Modify: `apps/web/src/features/runs/map.test.ts`
- Modify: `apps/web/src/features/runs/detail.map.test.ts`

**Interfaces:**

- Consumes: `broker_unavailable` (Task 1).
- Produces: `mocks/dto/runs.ts` `waiting('broker_unavailable', …)` fixture; `RunDetail.tsx` `BLOCKED.broker_unavailable` with note "Blocked: the credential broker is unavailable", body "No run can start until the credential broker is back. This run starts by itself then.", hint "Ask your operator to check the credential broker."; stories `RunBlockedBrokerUnavailable` (run detail) and the reason in the runs list story; no queue position (like `pool_unset`).

- [ ] **Step 1:** Add the fixture and the stories first (blocker), then write failing cases: `runDetail.test.tsx` `waitNote('broker_unavailable', 1)` and the notice body and hint; `map.test.ts` list note; `detail.map.test.ts` `waitingOf` gives no position.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement the copy in `RunDetail.tsx` (`BLOCKED` map and `waitNote`). `features/runs/map.ts` and `detail.map.ts` already read `waitNote` and give no position for a reason that does not end in `_full`, so they stay unchanged (the spec lists them as changed only where they change); if a case shows they must change, stop and report.
- [ ] **Step 4:** Run by name; check both stories render in Storybook. Expected: PASS.
- [ ] **Step 5:** Commit `feat(web): broker_unavailable wait note`.

---

### Task 22: Step 1 runner and CI: run CA trust and the images-job broker smoke check

**Depends on:** Task 10, Task 20

**Files:**

- Modify: `images/runner/entrypoint.sh`
- Modify: `images/runner/test/entrypoint.test.ts`
- Create: `scripts/smoke-broker.sh`
- Create: `scripts/smoke-broker.test.ts`
- Modify: `.github/workflows/ci.yml`

**Interfaces:**

- Produces: `entrypoint.sh` builds `/run/agentdesk/ca-bundle.crt` (system bundle + `BROKER_CA_PATH`) when the CA file exists and exports `SSL_CERT_FILE`, `GIT_SSL_CAINFO`, `CURL_CA_BUNDLE`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE` (fixed paths, no untrusted text). `smoke-broker.sh`: on a docker network, the built worker image as `broker` in fake mode with the file grant backend, a fake-host container (the worker image's node running the core upstream doubles) that writes its CA to the shared state dir (`${FAKE_STATE_DIR}/dev-hosts/ca.crt`), which the broker trusts by the same `upstreamCa` rule as local dev, the built runner image as the pod with `HTTPS_PROXY` and a grant written for it; checks `git clone`, `git push` and a `curl` swap through the broker; bounded `wait_for` loops like `smoke-app-images.sh`. CI `images` job runs it after the image builds.

- [ ] **Step 1:** Write failing cases: `entrypoint.test.ts`: bundle built and the five variables exported with the CA mounted, nothing changed without it. `smoke-broker.test.ts`: the script's argument checks, network aliases, the shared state dir mounted into both the fake-host and broker containers, the broker started with `KUBE_MODE=fake`, bounded waits and that it never prints a value.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement the entrypoint change, the script and the CI step.
- [ ] **Step 4:** Run by name. Expected: PASS. The CI step itself runs in CI on the PR.
- [ ] **Step 5:** Commit `ci: credential broker smoke check; runner trusts the run CA`.

---

### Task 23: Step 1 local e2e: runs through the credential broker, and the broker-outage phase

**Depends on:** Task 10, Task 13, Task 14, Task 16, Task 19, Task 20, Task 21, Task 73

**Files:**

- Create: `apps/web/e2e/local/run-credential-broker.spec.ts`
- Create: `apps/web/e2e/local/run-credential-broker-outage.spec.ts`
- Modify: `apps/web/e2e/local/helpers.ts`
- Modify: `docs/runbooks/tests-and-e2e.md`

**Interfaces:**

- Consumes: the stack with the `broker` process (Task 20), the fake pod seam (Task 13), fake SCM `podAccess` (Task 14), the dev fake hosts on `localhost:${FAKE_HOSTS_PORT}` and their read-back controls (Task 73).
- Produces in `helpers.ts`: `brokerCalls(runId)` (parsed `agentdesk: broker-call` lines), `envHash(runId, name)`, `echoEnv(runId, name)` (a value read through `--fake-echo-env`), `addBrokerCalls(runId, calls)` (writes the fake pod's `broker-calls` file), `fakePushedBranches(repo)`, `fakeCardComments(card)`, `fakeHostsUrl(path)` and `fakeGatewayHostUrl(path)` (from `FAKE_HOSTS_PORT` and `FAKE_GATEWAY_HOST_PORT`), `PLACEHOLDER_RE = /agentdesk-placeholder-[0-9a-f]{32}$/` and `FAKE_GATEWAY_SECRET_VALUE` (the same literal as `plugins/fake-scm/src/dev.ts`).
- Covers, local env: BR-2 TC-2.1, TC-2.2; BR-3 TC-3.1, TC-3.2; BR-4 TC-4.1 to TC-4.4; BR-6 TC-6.1, TC-6.2; BR-7 TC-7.1, TC-7.2; BR-28 TC-28.1, TC-28.2 (in `run-credential-broker.spec.ts`); BR-8 TC-8.1 to TC-8.3 (in `run-credential-broker-outage.spec.ts`, its own phase on its own stack with the broker stopped, entry in `tests-and-e2e.md` §3a like `resources-over-allocated.spec.ts`).

- [ ] **Step 1:** Write the specs, one `test` per TC above, tagged with its TC id; new handles per run; `expect.poll` on pod log lines. Every placeholder the cases read (TC-6.x, TC-7.x) is asserted to match `PLACEHOLDER_RE` after any prefix. TC-6.1 and TC-6.2 put the text holding the placeholder on the card or in the repository after the run starts, then make the post with `addBrokerCalls`.
- [ ] **Step 2:** Add the phase entry to the runbook.
- [ ] **Step 3:** Run each case by `-g` against the local stack (and the outage phase on its own stack). Expected: PASS. If the stack cannot start, say so and list the specs written but not run.
- [ ] **Step 4:** Commit `test(web): credential broker local e2e`.

---

### Task 24: Step 1 docs: ADR 0107, 0109, 0113, security conventions and the broker coverage group

**Depends on:** Task 10, Task 12, Task 17, Task 18, Task 19, Task 22, Task 73

**Files:**

- Modify: `docs/adr/0107-run-sandbox-and-secrets.md`
- Modify: `docs/adr/0109-capacity-and-admission.md`
- Modify: `docs/adr/0113-build-ci-and-deployment.md`
- Modify: `docs/conventions/security.md`
- Modify: `coverage-thresholds.json`

**Interfaces:**

- Consumes: merged code of Task 1 to Task 22 and Task 73.

- [ ] **Step 1:** Rewrite in place, each claim checked against the branch and the `Last verified` line updated: ADR 0107 (credential proxy becomes the credential broker; grant copies in a broker-only namespace as a deliberate change from "references"; Secrets, Workspace token, Runner, Network with both broker fences, Redaction; still exposed); ADR 0109 (`broker_unavailable` wait); ADR 0113 (broker process from the worker image, RBAC for the worker SA on Secrets in `BROKER_NAMESPACE` and `networkpolicies` in the broker pods' namespace, the broker SA, config refusals, images-job smoke, local dev with the dev fake hosts and the fake-mode `upstreamCa`, `@peculiar/x509`, deploy order); `security.md` §1, §2, §4.
- [ ] **Step 2:** Add the `credential-broker` sensitive group (globs `packages/core/src/broker/**`, `apps/worker/src/broker-main.ts`; 90 lines / 85 branches) to `coverage-thresholds.json` (raise only; the PR waits for a human).
- [ ] **Step 3:** Commit `docs: credential broker in ADR 0107, 0109, 0113 and security.md`.

---

### Task 25: Step 2 foundation: person-credential methods, `podEnv` deprecation and `runsRefused` on connect methods and connections

**Depends on:** Task 1

**Files:**

- Modify: `packages/plugin-sdk/src/manifest.ts`
- Modify: `packages/plugin-sdk/src/plugins.ts`
- Modify: `packages/plugin-sdk/test/schemas.test.ts`
- Modify: `packages/contracts/src/schemas/providers.ts`
- Modify: `packages/contracts/src/schemas/providers.test.ts`
- Modify: `packages/contracts/src/schemas/connections.ts`
- Modify: `packages/contracts/src/schemas/connections.test.ts`
- Modify: `apps/api/src/connections/connections.service.ts`
- Modify: `apps/api/src/plugins/plugins.service.ts`
- Modify: `plugins/fake-scm/src/manifest.ts`
- Modify: `plugins/fake-scm/test/contract.test.ts`
- Modify: `apps/web/src/mocks/dto/providers.ts`
- Modify: `apps/web/src/mocks/dto/connections.ts`

**Interfaces:**

- Produces: `ConnectMethodSchema` (both kinds) `personCredential?: boolean`; `podEnv` and `CodePart.mintWorkspaceToken` for pod use marked `@deprecated` (removed the release after; a plugin declaring only `podEnv` still loads). Contracts: `ConnectMethodDto` (both kinds) `runsRefused: boolean`; `ConnectionDto.method` `{ id; label; runsRefused: boolean } | null`. Fake SCM `token` ("Pasted token") sets `personCredential: true`.
- Placeholders (compile only): `connections.service.ts` and `plugins.service.ts` set `runsRefused: false` ("not implemented: replaced by Task 35"); web fixtures carry `runsRefused: false` (refused fixtures added by Task 36).

- [ ] **Step 1:** Write failing cases: SDK schema accepts `personCredential`; a plugin with only `podEnv` passes manifest load; contracts parse `runsRefused` as boolean and reject a missing one; fake SCM manifest test asserts the flag on `token` only.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement with the placeholders.
- [ ] **Step 4:** Run by name and `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(contracts): runsRefused and person-credential connect methods`.

---

### Task 26: Step 2 plugins: GitHub `podAccess` and the personal-token flag

**Depends on:** Task 25

**Files:**

- Create: `plugins/github-scm/src/pod-access.ts`
- Modify: `plugins/github-scm/src/code.ts`
- Modify: `plugins/github-scm/src/manifest.ts`
- Create: `plugins/github-scm/test/pod-access.test.ts`
- Modify: `plugins/github-scm/test/code.test.ts`
- Modify: `plugins/github-scm/test/contract.test.ts`

**Interfaces:**

- Consumes: `CodePart.podAccess` (Task 1), `personCredential` (Task 25).
- Produces: `code.podAccess` with routes for `github.com` smart HTTP (`/{repoPath}.git/info/refs`, `git-upload-pack`, `git-receive-pack`, Basic attach with the workspace token), `api.github.com` repo and pull-request routes on `{repoPath}` (header `authorization`, prefix `Bearer`), env `GH_TOKEN` and the token file placeholder; `podEnv` removed from the part; manifest `token` sets `personCredential: true`, `app` does not.

- [ ] **Step 1:** Write failing cases: the declaration parses; routes only on the run's repo; no route for another repo; flags per method.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(plugins): GitHub podAccess`.

---

### Task 27: Step 2 plugins: GitLab `podAccess` and the personal-token flag

**Depends on:** Task 25

**Files:**

- Create: `plugins/gitlab-scm/src/pod-access.ts`
- Modify: `plugins/gitlab-scm/src/code.ts`
- Modify: `plugins/gitlab-scm/src/manifest.ts`
- Create: `plugins/gitlab-scm/test/pod-access.test.ts`
- Modify: `plugins/gitlab-scm/test/code.test.ts`
- Modify: `plugins/gitlab-scm/test/contract.test.ts`

**Interfaces:**

- Produces: `code.podAccess` for the connection's GitLab host: smart HTTP on `/{repoPath}.git/**` (Basic, user `oauth2`), API v4 project and merge-request routes on the encoded `{repoPath}` (header `private-token`), env `GITLAB_TOKEN` placeholder; manifest `pat` sets `personCredential: true`, `bot` does not.

- [ ] **Step 1:** Write failing cases as Task 26, for GitLab.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(plugins): GitLab podAccess`.

---

### Task 28: Step 2 plugins: Trello `podAccess`

**Depends on:** Task 1

**Files:**

- Create: `plugins/trello-tracker/src/pod-access.ts`
- Modify: `plugins/trello-tracker/src/board.ts`
- Create: `plugins/trello-tracker/test/pod-access.test.ts`
- Modify: `plugins/trello-tracker/test/board.test.ts`

**Interfaces:**

- Produces: `board.podAccess` for `api.trello.com`: GET card `/1/cards/{ticketRef}` and its actions, POST comment on `{ticketRef}`, GET board on `{boardPath}`, query attach `key` and `token` (two credentials); env `TRELLO_API_KEY`, `TRELLO_TOKEN` placeholders; `podEnv` removed.

- [ ] **Step 1:** Write failing cases: parses; only the run's card and board; methods as listed.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(plugins): Trello podAccess`.

---

### Task 29: Step 2 plugins: Claude agent `podAccess`

**Depends on:** Task 1

**Files:**

- Create: `plugins/claude-agent/src/pod-access.ts`
- Modify: `plugins/claude-agent/src/adapter.ts`
- Create: `plugins/claude-agent/test/pod-access.test.ts`
- Modify: `plugins/claude-agent/test/adapter.test.ts`

**Interfaces:**

- Produces: `runtime.podAccess` for the API key (`x-api-key`) and OAuth token (`authorization: Bearer`) types on the Anthropic API host or the custom base URL's host; env from `credentialEnv`; `credentialProxy` removed from the adapter.

- [ ] **Step 1:** Write failing cases: per type, the slot and host; a custom base URL's host; no route for another host.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(plugins): Claude agent podAccess`.

---

### Task 30: Step 2 plugins: Codex agent `podAccess` (API key)

**Depends on:** Task 1

**Files:**

- Create: `plugins/codex-agent/src/pod-access.ts`
- Modify: `plugins/codex-agent/src/adapter.ts`
- Create: `plugins/codex-agent/test/pod-access.test.ts`
- Modify: `plugins/codex-agent/test/adapter.test.ts`

**Interfaces:**

- Produces: `runtime.podAccess` for the API key type (`authorization: Bearer` on the OpenAI API host or the custom base URL's host); null for `auth_json` until step 4; `credentialProxy` removed.

- [ ] **Step 1:** Write failing cases as Task 29, for Codex.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(plugins): Codex agent podAccess`.

---

### Task 31: Step 2 plugins: OpenCode agent `podAccess` (API key)

**Depends on:** Task 1

**Files:**

- Create: `plugins/opencode-agent/src/pod-access.ts`
- Modify: `plugins/opencode-agent/src/adapter.ts`
- Create: `plugins/opencode-agent/test/pod-access.test.ts`
- Modify: `plugins/opencode-agent/test/adapter.test.ts`

**Interfaces:**

- Produces: `runtime.podAccess` for the API key type on its provider host or the custom address's host; null for `auth_json` until step 4; `credentialProxy` removed.

- [ ] **Step 1:** Write failing cases as Task 29, for OpenCode.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(plugins): OpenCode agent podAccess`.

---

### Task 32: Step 2 core: the provider host fails closed without `podAccess`

**Depends on:** Task 15, Task 25

**Files:**

- Modify: `packages/core/src/providers/host.ts`
- Modify: `packages/core/test/providers/host.test.ts`

**Interfaces:**

- Produces: `boardPodEnv` is no longer called for the pod; a part without `podAccess` gives null and no env; `podEnvSkipped(row): { pluginId: string } | null` for the worker's one warning per run. The step 1 case "a provider without podAccess keeps today's path" becomes "a provider without podAccess gets no pod access and still loads" (same file, never deleted).

- [ ] **Step 1:** Flip the case and add: `podEnv` not called; the plugin still loads; other parts still work (BR-40 host half).
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement and remove the legacy branch.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(core): plugins without podAccess fail closed`.

---

### Task 33: Step 2 worker: no `podEnv` or workspace token in pods, the model key through the broker, and the personal-token refusal

**Depends on:** Task 17, Task 25, Task 32

**Files:**

- Modify: `apps/worker/src/activities/run.activities.impl.ts`
- Modify: `apps/worker/src/activities/setup-test.activities.impl.ts`
- Modify: `apps/worker/test/run.activities.int.test.ts`
- Modify: `apps/worker/test/setup-test.activities.int.test.ts`
- Modify: `apps/worker/test/poll.int.test.ts`

**Interfaces:**

- Consumes: `refusesPersonTokens` (Task 3), `personCredential` (Task 25), `podEnvSkipped` (Task 32).
- Produces: `createRunSecretAndJob` and the setup-test activity put no `podEnv` output and no minted token in the run Secret or pod env; the agent's `podAccess` compiles into the grant and the pod gets only its placeholder; the `credentialProxy` input and `CREDENTIAL_PROXY_URL` base URL are no longer used; one structured warning per run naming the plugin id for a part without `podAccess`. Refusal (b) before any Secret, grant or Job, as non-retryable `ApplicationFailure` type `PersonCredentialRefused`, message "Runs can't use the <connection name> connection: it holds a personal token."; a connection with no recorded method is checked with `confirmMethod` against the plugin's non-person methods and refused with a reconnect message if none confirms. The same check on resume (attempt fails, run stays parked) and on setup tests.

- [ ] **Step 1:** Flip the step 1 "keeps today's path" cases to fail closed (BR-40): a test plugin part with `podEnv` and no `podAccess` puts neither marker name nor value in the run Secret, `FakeKubeGateway.podEnv` or the setup-test Job; the minted token only in the grant (run start, resume, setup test). Add production-config cases: the fake SCM `token` connection refused naming the connection, no Job, no grant (BR-25 worker half); a connection with no recorded method refused with the reconnect message; `app` and `bot` methods pass (BR-35); with `RUN_ALLOW_PERSON_TOKENS` the run starts; `poll.int.test.ts`: the refused connection still polls and takes tickets (BR-34 production half).
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(worker): pods get placeholders only; personal tokens refused in production`.

---

### Task 34: Step 2 core: remove the per-pod credential proxy; pod limits equal the reservation

**Depends on:** Task 13, Task 29, Task 30, Task 31, Task 33

**Files:**

- Modify: `packages/core/src/kube/job-spec.ts`
- Modify: `packages/core/test/kube/job-spec.test.ts`
- Modify: `packages/core/src/kube/fake-gateway.ts`
- Modify: `packages/core/test/kube/fake-gateway-capacity.test.ts`
- Modify: `packages/core/test/kube/fake-gateway.test.ts`
- Modify: `packages/core/src/kube/fake-pod.mjs`
- Modify: `packages/core/test/kube/fake-pod.test.ts`
- Modify: `packages/core/src/config.ts`
- Modify: `packages/core/test/config.test.ts`
- Modify: `.env.example`
- Modify: `packages/plugin-sdk/src/agent.ts`
- Modify: `packages/plugin-sdk/src/agent.test.ts`
- Delete: `images/runner/agents/credential-proxy.mjs`
- Delete: `images/runner/test/credential-proxy.test.ts`

**Interfaces:**

- Produces: `credentialProxyContainer`, `CREDENTIAL_PROXY_*`, `CredentialProxyInput` and the `credentialProxy` input removed (one container per run pod); `AgentCredentialProxy` and `AgentRuntime.credentialProxy` removed from the SDK; `RUN_CREDENTIAL_PROXY` removed from config and `.env.example`; the fake pod's proxy placeholder logging removed. `FakeKubeGateway.ensureJob` counts every container's limits, native sidecars included, and init containers by the max rule.

- [ ] **Step 1:** Write the failing admission-finding cases first (spec "Admission finding"): `job-spec.test.ts` "pod total limits equal the reservation" for `buildRunJob` fresh, resume and `buildSetupTestJob`; `fake-gateway-capacity.test.ts` "counts every container's limits, native sidecars included" and "counts init containers by the max rule". Run them on the current code: FAIL.
- [ ] **Step 2:** Remove the proxy container, types, config key, SDK type and the runner files; fix the fake gateway's counting.
- [ ] **Step 3:** Run the new cases and the existing job-spec, fake-gateway, fake-pod and config cases by name; `pnpm typecheck`. Expected: PASS.
- [ ] **Step 4:** Commit `fix(core): one container per run pod; limits equal the reservation`.

---

### Task 35: Step 2 API: `runsRefused` on connect methods and saved connections

**Depends on:** Task 3, Task 25

**Files:**

- Modify: `apps/api/src/connections/connections.service.ts`
- Modify: `apps/api/src/plugins/plugins.service.ts`
- Modify: `apps/api/test/connections.int.test.ts`
- Modify: `apps/api/test/plugins.int.test.ts`

**Interfaces:**

- Consumes: `refusesPersonTokens` (Task 3), `personCredential` (Task 25).
- Produces: `runsRefused = refusesPersonTokens(config) && method.personCredential === true` on every `ConnectMethodDto` (org and project available plugins, providers) and on `ConnectionDto.method` (replacing the Task 25 placeholders). Saving a person-token connection is not blocked.

- [ ] **Step 1:** Write failing cases with production config injected: the fake SCM `token` method and a connection made with it carry `runsRefused: true`; with the opt-in and outside production `false`; other methods `false`; `expectContract` on each response; permissions unchanged (existing access cases by name).
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(api): runsRefused for person-credential methods`.

---

### Task 36: Step 2 stories: refused connect method and "Runs can't use this" connection

**Depends on:** Task 25

**Files:**

- Modify: `apps/web/src/components/ConnectPane.tsx`
- Modify: `apps/web/src/components/ConnectPane.stories.tsx`
- Modify: `apps/web/src/components/ConnectPane.test.tsx`
- Modify: `apps/web/src/components/ConnectionRow.tsx`
- Modify: `apps/web/src/components/ConnectionRow.stories.tsx`
- Modify: `apps/web/src/components/ConnectionRow.test.tsx`
- Modify: `apps/web/src/screens/connections.stories.tsx`
- Modify: `apps/web/src/mocks/connection.ts`

**Interfaces:**

- Consumes: `runsRefused` (Task 25).
- Produces: `ConnectPane`: a refused method's `RadioCard` disabled with the reason "Runs can't use this here: it stores a personal credential. Pick another way, or ask your operator to allow it." as its description; the method step shown even for a one-method plugin when that method is refused, Continue disabled; reconnect opens on the method step with the saved method disabled. `ConnectionRow`: optional `runsRefused` adds `InlineStatus` tone `err` "Runs can't use this" in the status column (reason in tooltip and sr text); the existing disabled-plugin status wins. Stories `MethodRefused`, `OnlyMethodRefused`, `ReconnectRefusedMethod`, `RunsCannotUse`, and the connections screen list with such a connection; fixtures from the fake SCM "Pasted token" method.

- [ ] **Step 1:** Add the fixtures and stories (blocker), then write failing component cases for each state above.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement the component changes.
- [ ] **Step 4:** Run by name; check the stories. Expected: PASS.
- [ ] **Step 5:** Commit `feat(web): refused connect method and connection marker stories`.

---

### Task 37: Step 2 web: wire refused connect methods and the connection marker; mock e2e

**Depends on:** Task 36

**Files:**

- Modify: `apps/web/src/features/connections/pluginRows.ts`
- Modify: `apps/web/src/features/connections/pluginRows.test.ts`
- Modify: `apps/web/src/app/routes/o.$org.p.$project.desk.connections.tsx`
- Modify: `apps/web/src/features/connections/connections.route.test.tsx`
- Modify: `apps/web/src/mocks/msw/connections.ts`
- Modify: `apps/web/e2e/mock/connect-methods.spec.ts`
- Modify: `apps/web/e2e/mock/project-connections.spec.ts`

**Interfaces:**

- Consumes: the components (Task 36).
- Produces: the connections route passes `runsRefused` from `ConnectMethodDto` and `ConnectionDto.method` to `ConnectPane` and `ConnectionRow`; a disabled method is never submitted; a server field error on the method shows as today. MSW scenarios: refusing deployment, opt-in deployment, non-production deployment.
- Covers, mock env: BR-31 TC-31.1 to TC-31.6 (`connect-methods.spec.ts`); BR-32 TC-32.1 to TC-32.4 (`project-connections.spec.ts`).

- [ ] **Step 1:** Write failing route and map cases, then the mock e2e cases tagged by TC.
- [ ] **Step 2:** Run by name / `-g`. Expected: FAIL.
- [ ] **Step 3:** Implement the wiring and the MSW scenarios.
- [ ] **Step 4:** Run by name / `-g`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(web): show person-token refusal on connect and connections`.

---

### Task 38: Step 2 core: real-tool broker cases for GitHub, GitLab and Trello

**Depends on:** Task 10, Task 26, Task 27, Task 28

**Files:**

- Modify: `packages/core/test/broker/proxy-server.test.ts`
- Modify: `packages/core/test/broker/upstream-doubles.ts`

**Interfaces:**

- Consumes: the GitHub, GitLab and Trello plugins' real `podAccess` (Task 26, Task 27, Task 28), the doubles (Task 9).
- Produces: `git http-backend` doubles mapped to `github.com` / `gitlab.com` and a Trello double serving `plugins/trello-tracker/test/fixtures/card.json` and `board.actions.json`, each reached by per-request `--resolve`/`--connect-to`-style mapping (nothing global).

- [ ] **Step 1:** Write failing cases (spec "Real git clone and push per provider", "Real-tool Trello read"): per provider, real `git clone` and `git push` with the grant compiled from the plugin's `podAccess`; the double sees the token only in the declared slot; git's output holds no value; another repo's path 403. Trello: real `curl` with placeholder `key`/`token`; the double sees the real values only in those parameters; output holds the card and comments and no value; another card or board 403; an unlisted method 403; `--max-time` only as a guard.
- [ ] **Step 2:** Run by name. Expected: FAIL until the doubles exist, then PASS.
- [ ] **Step 3:** Commit `test(core): real git and curl through the broker per provider`.

---

### Task 39: Step 2 CI: smoke check with gh, glab and a Trello read

**Depends on:** Task 22, Task 26, Task 27, Task 28

**Files:**

- Modify: `scripts/smoke-broker.sh`
- Modify: `scripts/smoke-broker.test.ts`

**Interfaces:**

- Produces: step 2 smoke: `git clone` + `git push` and `gh pr create` / `glab mr create` with grants compiled from the GitHub and GitLab plugins' `podAccess`; the runner image's `curl` reads a card from the Trello double on alias `api.trello.com` with a grant from the Trello plugin's `podAccess`; glab fetched by the GitLab plugin's pinned URL and sha256 from `runner-tools.ts`.

- [ ] **Step 1:** Write failing script-test cases for the new stages and the pinned glab fetch (sha256 checked before use).
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS. The smoke itself runs in CI (human review on the PR).
- [ ] **Step 5:** Commit `ci: broker smoke with gh, glab and Trello`.

---

### Task 40: Step 2 local e2e: capacity waits, resume and setup test at capacity, personal-token connection

**Depends on:** Task 33, Task 34

**Files:**

- Delete: `apps/web/e2e/local/run-credential-proxy.spec.ts`
- Modify: `apps/web/e2e/local/resources-runner-size.spec.ts`
- Modify: `apps/web/e2e/local/resources-admission.spec.ts`
- Modify: `apps/web/e2e/local/setup-test-capacity.spec.ts`
- Modify: `apps/web/e2e/local/connections.spec.ts`

**Interfaces:**

- Covers, local env: BR-10 TC-10.1 to TC-10.3 (`resources-runner-size.spec.ts`), TC-10.4, TC-10.5 (`resources-admission.spec.ts`, TC-10.5 exclusive-platform like TC-19.4); BR-39 TC-39.1 (`resources-runner-size.spec.ts`), TC-39.2 (`setup-test-capacity.spec.ts`); BR-34 TC-34.1, TC-34.2 (`connections.spec.ts`, fake SCM "Pasted token").

- [ ] **Step 1:** Delete the proxy spec (its cases are replaced by Task 23 and Task 56). Write the cases tagged by TC.
- [ ] **Step 2:** Run each by `-g`. Expected: PASS (the N+1 case fails before Task 34's fake counting fix).
- [ ] **Step 3:** Commit `test(web): capacity and personal-token local e2e`.

---

### Task 41: Step 2 docs: ADR 0107, 0105, 0111

**Depends on:** Task 24, Task 33, Task 34, Task 35, Task 37

**Files:**

- Modify: `docs/adr/0107-run-sandbox-and-secrets.md`
- Modify: `docs/adr/0105-provider-plugins-and-connections.md`
- Modify: `docs/adr/0111-agents-models-prompts-usage.md`

- [ ] **Step 1:** Rewrite in place against the merged code: ADR 0107 (one-container pod, model key via the broker, board variables only as placeholders and only for board tickets), ADR 0105 (`podAccess`, `personCredential`, `podEnv` deprecation for one release, person tokens refused in production, fail closed), ADR 0111 (agent credential through the broker); update `Last verified`.
- [ ] **Step 2:** Commit `docs: broker podAccess in ADR 0107, 0105, 0111`.

---

### Task 42: Step 3 foundation: secret modes, gateway spec, secret-policy contracts and routes, with placeholders

**Depends on:** none

**Files:**

- Modify: `packages/contracts/src/access.ts`
- Modify: `packages/contracts/src/access.test.ts`
- Modify: `packages/contracts/src/routes.ts`
- Modify: `packages/contracts/src/routes.test.ts`
- Modify: `packages/contracts/src/route-access.ts`
- Modify: `packages/contracts/src/route-access.test.ts`
- Modify: `packages/contracts/src/role-matrix.test.ts`
- Modify: `packages/contracts/src/index.ts`
- Modify: `packages/contracts/src/schemas/env.ts`
- Modify: `packages/contracts/src/schemas/env.test.ts`
- Modify: `packages/contracts/src/schemas/runners.ts`
- Modify: `packages/contracts/src/schemas/runners.test.ts`
- Create: `packages/contracts/src/schemas/secret-policy.ts`
- Create: `packages/contracts/src/schemas/secret-policy.test.ts`
- Modify: `apps/api/src/setup/project-env.service.ts`
- Modify: `apps/api/src/runners/runners.service.ts`
- Modify: `apps/api/test/authz.int.test.ts`
- Modify: `apps/web/src/mocks/dto/setup.ts`
- Modify: `apps/web/src/mocks/dto/runners.ts`
- Modify: `apps/web/src/mocks/msw/handlers.ts`
- Modify: `apps/web/src/mocks/msw/db.ts`

**Interfaces:**

- Produces (exported from `@agentdesk/contracts`):
  - `schemas/env.ts`: `SecretMode = z.enum(['gateway', 'setup_only', 'exposed'])`; `GatewayHost` (lowercase DNS name with optional `:port`; no scheme, path, wildcard); `GatewayAttach = z.discriminatedUnion('kind', [{ kind: 'header'; name; scheme?: string }, { kind: 'basic'; username?: string }, { kind: 'query'; name }])`; `GatewaySpec = z.strictObject({ hosts: z.array(GatewayHost).min(1).max(10) (unique after normalising), attach: GatewayAttach, methods: z.array(z.enum(['GET','HEAD','POST','PUT','PATCH','DELETE'])).optional() })`; `CreateEnvSecretRequest` gains `mode: SecretMode` and `gateway?: GatewaySpec` (required iff `mode = gateway`); `UpdateEnvSecretRequest` gains `mode?`, `gateway?`; `EnvEntryDto` gains `mode: SecretMode | null` and `gateway: GatewaySpec | null`; `secretChangeNeedsValue(before: { mode: SecretMode; gateway: GatewaySpec | null }, after: { mode: SecretMode; gateway: GatewaySpec | null }): boolean`; `NEW_DESTINATION_VALUE_HELP = 'Enter the value again: it will go somewhere new.'`. Field errors are Zod messages, exactly: hosts empty "Add at least one host."; 11th host "Use 10 hosts or fewer."; scheme "Enter the host name without http:// or https://."; path "Enter the host name without a path."; wildcard "Enter each host name in full, without *."; any other invalid host "Enter a host name like api.example.com, with an optional :port."; duplicate host "This host is already listed."; missing header name "Enter a header name."; missing parameter name "Enter a parameter name."; missing value on a new-destination edit "Enter a value." (the existing `EnvSecretValue` message).
  - `schemas/runners.ts`: `RunnerDto.exposedSecrets: z.number().int().nonnegative()`.
  - `schemas/secret-policy.ts`: `ExposedSecretPolicy = z.enum(['allowed', 'owner_only', 'forbidden'])`; `SecretPolicyDto = z.strictObject({ policy, updatedAt: Timestamp.nullable(), updatedBy: Id.nullable() })`; `PutSecretPolicyRequest = z.strictObject({ policy })`; `ProjectSecretPolicyDto = z.strictObject({ policy, canAddExposed: z.boolean() })`.
  - `access.ts`: `secret-policy:read` and `secret-policy:update`, org level.
  - `routes.ts`: `orgSecretPolicy.get` `GET /api/orgs/:orgId/secret-policy`, `orgSecretPolicy.put` `PUT /api/orgs/:orgId/secret-policy`, `projectSecretPolicy.get` `GET /api/projects/:projectId/secret-policy`; `route-access.ts`: `org('secret-policy:read')`, `org('secret-policy:update')`, `project('setup:read', 'projectId')`.
- Placeholders (compile only): `project-env.service.ts` answers `mode: 'exposed'` for secrets and `null` for plain, `gateway: null`, and ignores a request `mode`/`gateway` (replaced by Task 46); `runners.service.ts` `exposedSecrets: 0` (replaced by Task 45); `authz.int.test.ts` the three keys in `NOT_REGISTERED_YET` with their `DENIAL_TABLE` rows (removed by Task 44); MSW `routeHandlers` entries answering 501 "not implemented: replaced by Task 53"; web fixtures `mode`, `gateway`, `exposedSecrets` (drawn values added by Task 51 and Task 52).

- [ ] **Step 1:** Write failing cases: `env.test.ts` the full `secretChangeNeedsValue` table (spec "secretChangeNeedsValue": 9 mode pairs and every Gateway change), gateway host rules (1, 10, 11 hosts, scheme, path, wildcard, port, duplicates after normalising), attach and methods, each refusal asserting its exact message on its path; create without mode fails, gateway without spec fails; `secret-policy.test.ts` parses `policy` and rejects an `exposedSecrets` key; `runners.test.ts` non-negative integer; `routes.test.ts`, `route-access.test.ts`, `role-matrix.test.ts`, `access.test.ts` rows for the new keys and permissions.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement the contracts and the placeholders.
- [ ] **Step 4:** Run by name, the `authz.int.test.ts` registration and denial cases and `mocks/msw/contract.test.ts` by name; `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(contracts): secret modes and exposed-secrets policy`.

---

### Task 43: Step 3 DB: migrations 0085, 0086 and 0087

**Depends on:** none

**Files:**

- Create: `packages/db/migrations/0085_secret_modes.sql`
- Create: `packages/db/migrations/0086_org_secret_policies.sql`
- Create: `packages/db/migrations/0087_runs_delivered_secrets.sql`
- Create: `packages/db/migrations/meta/0085_snapshot.json`
- Create: `packages/db/migrations/meta/0086_snapshot.json`
- Create: `packages/db/migrations/meta/0087_snapshot.json`
- Modify: `packages/db/migrations/meta/_journal.json`
- Modify: `packages/db/src/schema/app.ts`
- Modify: `packages/db/test/migrate.int.test.ts`
- Modify: `packages/db/test/rls.int.test.ts`
- Modify: `packages/db/test/tenant-isolation-catalog.int.test.ts`
- Modify: `packages/db/test/applied-migrations.sha256`

**Interfaces:**

- Produces (Drizzle, exported from `@agentdesk/db`): `projectEnvVars.mode` (text, null), `projectEnvVars.gateway` (jsonb, null); table `orgSecretPolicies` (`orgId` pk, `exposedSecrets` text, `updatedAt`, `updatedBy`); `runs.deliveredSecrets` (jsonb typed `{ name: string; mode: string }[] | null` locally).
- Produces (SQL, spec "### Data model"): 0085 adds both columns, backfills every `kind='secret'` row to `exposed`, check constraints (null mode for plain; one of the three for secrets; `gateway` non-null iff `mode='gateway'`); 0086 creates `org_secret_policies` (check in `allowed`, `owner_only`, `forbidden`; FK `organization`), ENABLE + FORCE RLS with `orgPolicy()`, grants to `agentdesk_app`, and seeds `secret-policy:read` (owner, admin) and `secret-policy:update` (owner) into the role templates like `0026_seed_role_templates.sql`; 0087 adds `runs.delivered_secrets`.

- [ ] **Step 1:** Write failing cases in `migrate.int.test.ts`: 0085 inserts secret and plain rows before and asserts `exposed` / null after, and the check rejects bad combinations; 0086 role-template seeds per role; 0087 applies on existing runs (null). `rls.int.test.ts`: `org_secret_policies` two-org leak test. `tenant-isolation-catalog.int.test.ts`: the table covered.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Write the migrations, the schema, snapshots and journal; add the three new lines to `applied-migrations.sha256` (new lines only).
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(db): secret modes, org secret policies, runs.delivered_secrets`.

---

### Task 44: Step 3 API: org and project secret-policy routes

**Depends on:** Task 42, Task 43

**Files:**

- Create: `apps/api/src/orgs/secret-policy.controller.ts`
- Create: `apps/api/src/orgs/secret-policy.service.ts`
- Modify: `apps/api/src/orgs/orgs.module.ts`
- Create: `apps/api/src/setup/project-secret-policy.controller.ts`
- Modify: `apps/api/src/setup/setup.module.ts`
- Create: `apps/api/test/secret-policy.int.test.ts`
- Modify: `apps/api/test/authz.int.test.ts`

**Interfaces:**

- Consumes: contracts (Task 42), `orgSecretPolicies` (Task 43).
- Produces: `SecretPolicyService` (exported from `OrgsModule`): `policyOf(org: OrgScope): Promise<ExposedSecretPolicy>` (no row = `allowed`), `get(org): Promise<SecretPolicyDto>`, `put(org, access, body): Promise<SecretPolicyDto>` (audit `org.updated`), `canAddExposed(org, access, projectId): Promise<boolean>` (policy `allowed`, or `owner_only` and org-level `secret-policy:update`; and project `secret:update`). Controllers for the three routes; the column `exposed_secrets` maps to `policy`.

- [ ] **Step 1:** Write failing cases in `secret-policy.int.test.ts` with `expectContract`: org GET/PUT use `policy`; owner reads and writes, admin reads only, member 403, a custom role with `org:update` and no `secret-policy:read` 403 on GET, a custom role with only `secret-policy:read` reads and gets 403 on PUT; cross-tenant 404; audit row `org.updated`; project GET `{ policy, canAddExposed }` for owner, admin non-owner, project editor without org permission and viewer under each policy; admin on P1 gets 404 on P2. Remove the keys from `NOT_REGISTERED_YET`.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name and the `authz.int.test.ts` cases by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(api): exposed-secrets policy routes`.

---

### Task 45: Step 3 API: runner duplicate keeps modes; `RunnerDto.exposedSecrets`

**Depends on:** Task 42, Task 43

**Files:**

- Modify: `apps/api/src/runners/runners.service.ts`
- Modify: `apps/api/src/runners/runner-duplicate.ts`
- Modify: `apps/api/src/runners/runners.controller.ts`
- Modify: `apps/api/test/runners.int.test.ts`

**Interfaces:**

- Produces: `exposedSecrets` counted server-side beside `variables` and `secrets` (replacing the Task 42 placeholder); duplicate copies each secret's `mode` and `gateway` with its value; never refused by the policy (a non-owner under `owner_only`, anyone under `forbidden`).

- [ ] **Step 1:** Write failing cases: list and detail count only Exposed secrets; duplicate keeps modes and gateway; under Forbidden the duplicate of a runner with an Exposed secret is 201, keeps the entries and value, `exposedSecrets` > 0 (BR-41 API half); under Owner only an admin non-owner duplicates.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(api): runner duplicate keeps secret modes`.

---

### Task 46: Step 3 API: secret modes on the env routes with the value and policy checks

**Depends on:** Task 44

**Files:**

- Modify: `apps/api/src/setup/project-env.controller.ts`
- Modify: `apps/api/src/setup/project-env.service.ts`
- Modify: `apps/api/test/project-env.int.test.ts`
- Modify: `apps/api/test/runs.int.test.ts`

**Interfaces:**

- Consumes: `secretChangeNeedsValue`, `GatewaySpec` (Task 42), `SecretPolicyService` (Task 44).
- Produces: create and update store `mode` and `gateway` (replacing the Task 42 placeholder); 400 problem pointer `/value` with the field error "Enter a value." when `secretChangeNeedsValue` says so and no value is given (stored secret unchanged, no audit row); 409 pointer `/mode` when adding or switching to Exposed and the policy refuses (`forbidden`, or `owner_only` without org-level `secret-policy:update`); value-only replace of an Exposed secret needs no owner; mode and host changes audited as "updated a secret on runner <name>", never a value. `runs.int.test.ts`: the run read has no delivered-secrets field.

- [ ] **Step 1:** Write failing cases (spec "API" testing list) on runner and project-alias routes: each mode created; gateway validation errors; Exposed → Gateway without value 400 `/value` with the secret unchanged and no audit row, with value 200; Exposed → Setup only and removing a host without value 200; Forbidden: owner 409 `/mode` on add and switch; Owner only: admin non-owner 409, owner 200, admin value replace 200; allowed, 403, 404 out of scope, cross-tenant, project scope; `runs.int.test.ts` contract case.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(api): runner secret modes with value and policy checks`.

---

### Task 47: Step 3 core: the `setup` init container for Setup only secrets

**Depends on:** Task 34

**Files:**

- Modify: `packages/core/src/kube/job-spec.ts`
- Modify: `packages/core/test/kube/job-spec.test.ts`
- Modify: `packages/core/test/kube/fake-gateway-capacity.test.ts`

**Interfaces:**

- Produces: `SETUP_CONTAINER = 'setup'`; `RunJobInput.setupOnlySecrets?: { name: string; key: string }[]` and `SetupTestJobInput` the same: on a fresh start with a setup script, a `setup` init container (same image, `RUN_PHASE=prepare`, same resources) before the `agent` container (`RUN_PHASE=agent`); Setup only secrets as `secretKeyRef` only in `setup`; resume pods have no `setup` container.

- [ ] **Step 1:** Write failing cases: init container present on fresh start, absent on resume; Setup only refs only in `setup`; "init container's limits do not exceed the main container's, so the total stays the reservation"; the three limits checks again with the init container (job-spec and fake-gateway capacity).
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(core): setup init container for Setup only secrets`.

---

### Task 48: Step 3 core and worker: `streamLogs` by container; the follower reads `setup` then `agent`

**Depends on:** Task 34

**Files:**

- Modify: `packages/core/src/kube/gateway.ts`
- Modify: `packages/core/src/kube/real-gateway.ts`
- Modify: `packages/core/src/kube/fake-gateway.ts`
- Modify: `packages/core/test/kube/real-gateway.test.ts`
- Modify: `packages/core/test/kube/fake-gateway.test.ts`
- Modify: `apps/worker/src/activities/follow-core.ts`
- Modify: `apps/worker/test/follow-core.test.ts`

**Interfaces:**

- Produces: `KubeGateway.streamLogs(podName: string, signal: AbortSignal, container?: string): AsyncIterable<string>` (default `RUN_CONTAINER`); the follower reads `setup` to its end, then `agent`, when the pod has a `setup` container.

- [ ] **Step 1:** Write failing cases: the real gateway passes the container; the fake gateway serves each container's log; the follower reads both in order and only `agent` on a resume pod.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(core): follow setup then agent logs`.

---

### Task 49: Step 3 runner and fake pod: prepare and agent phases

**Depends on:** Task 22, Task 34

**Files:**

- Modify: `images/runner/entrypoint.sh`
- Modify: `images/runner/test/entrypoint.test.ts`
- Modify: `packages/core/src/kube/fake-pod.mjs`
- Modify: `packages/core/test/kube/fake-pod.test.ts`

**Interfaces:**

- Produces: `entrypoint.sh` with `RUN_PHASE=prepare` clones, installs plugins and tools, runs the setup script and exits; with `RUN_PHASE=agent` skips those steps when the workspace is prepared; unset keeps today's single-container flow (resume). The fake pod logs a setup-phase hash line `agentdesk: setup-env <NAME> <12 hex>` for `E2E_` names in prepare and the usual lines in agent.

- [ ] **Step 1:** Write failing cases for both phases in each test file.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(runner): prepare and agent phases`.

---

### Task 50: Step 3 worker: secret modes, Gateway secrets in the grant, delivered secrets, and the Forbidden refusal

**Depends on:** Task 33, Task 42, Task 43, Task 47

**Files:**

- Modify: `apps/worker/src/activities/run.activities.impl.ts`
- Modify: `apps/worker/src/activities/setup-test.activities.impl.ts`
- Modify: `apps/worker/src/activities/project-env.ts`
- Modify: `apps/worker/test/run.activities.int.test.ts`
- Modify: `apps/worker/test/setup-test.activities.int.test.ts`
- Modify: `apps/worker/test/project-env.int.test.ts`

**Interfaces:**

- Consumes: `GatewaySpec`, `ExposedSecretPolicy` (Task 42), columns (Task 43), `setupOnlySecrets` (Task 47).
- Produces: the run Secret holds only Exposed values (agent env) and Setup only values (referenced only by `setup`); Gateway secrets compile into the grant as `secret.<entryId>` routes with a placeholder env value; `runs.delivered_secrets` written under `withOrg` at each pod start as the union of `{ name, mode }` (never values; setup tests none). Refusal (a) before any Secret, grant or Job: org policy `forbidden` and the runner has an Exposed secret, non-retryable, message "Exposed secrets are turned off for this organization: <NAMES>"; on resume the attempt fails and the run stays parked; a setup test is refused only when its script names an Exposed secret.

- [ ] **Step 1:** Write failing cases: run Secret per mode; Gateway secret in the grant only; Setup only not in agent env; `delivered_secrets` names and modes only and unioned across a resume; Forbidden + Exposed refused naming the variable with no Job and no grant, also on a duplicated runner (BR-41 worker half) and on resume; Owner only with an Exposed secret starts (BR-37); setup test refused only when its script names the secret.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(worker): runner secret modes through the broker`.

---

### Task 51: Step 3 stories: `SecretModeFields` and `EnvEntryList` with secret modes

**Depends on:** Task 42

**Files:**

- Create: `apps/web/src/components/SecretModeFields.tsx`
- Create: `apps/web/src/components/SecretModeFields.stories.tsx`
- Create: `apps/web/src/components/SecretModeFields.test.tsx`
- Modify: `apps/web/src/components/EnvEntryList.tsx`
- Modify: `apps/web/src/components/EnvEntryList.stories.tsx`
- Modify: `apps/web/src/components/EnvEntryList.test.tsx`
- Modify: `apps/web/src/components/index.ts`
- Modify: `apps/web/src/mocks/setup.ts`

**Interfaces:**

- Consumes: `SecretMode`, `GatewaySpec`, `secretChangeNeedsValue`, `CreateEnvSecretRequest`, `UpdateEnvSecretRequest` (Task 42).
- Produces: `SecretModeFields` props `{ value: { mode: SecretMode | null; gateway: GatewaySpec draft }; exposed: { disabled: boolean; reason: string | null }; errors; onChange }` (fieldset "How runs get it", `RadioCard`s, Gateway hosts chip input, "Send it as" `SegmentedControl`, methods checkboxes; copy as the spec). `EnvEntryList` gains `secretPolicy: { policy: ExposedSecretPolicy; canAddExposed: boolean } | 'loading' | 'error'` and rows `mode`, `gateway`: mode group on add (none preselected), field errors from the contracts request schemas, value required when `secretChangeNeedsValue`, its "Enter a value." error shown with `NEW_DESTINATION_VALUE_HELP` beside it, the Edit of Exposed under Forbidden (no mode preselected, help), row mode label, first host +N with full list in `title` and sr text, "Turned off" err marker under Forbidden; gateway fields kept in local state across mode switches. Stories: `SecretModeFields` `Gateway`, `SetupOnly`, `Exposed`, `ExposedDisabled`, `Errors`; `EnvEntryList` `SecretModes`, `AddingSecretGateway`, `AddingSecretGatewayErrors`, `AddingSecretExposedOwnerOnly`, `AddingSecretExposedForbidden`, `EditingSecretNewDestination`, `EditingExposedToGatewayNeedsValue`, `EditingExposedToSetupOnly`, `EditingExposedUnderForbidden`, `ReadOnlySecretsWithModes`, `ForbiddenRows`, `LongHosts`; env fixtures with modes and gateway in `@/mocks`.

- [ ] **Step 1:** Add the fixtures and stories (blocker), then write failing component cases for each state, the accessibility names and focus rules.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement the components.
- [ ] **Step 4:** Run by name; check the stories. Expected: PASS.
- [ ] **Step 5:** Commit `feat(web): secret mode fields and Environment list stories`.

---

### Task 52: Step 3 stories: Environment tab Forbidden banner and the org General Runner secrets section

**Depends on:** Task 51

**Files:**

- Modify: `apps/web/src/screens/DeskSetupEnvironment.tsx`
- Modify: `apps/web/src/screens/OrgGeneral.tsx`
- Modify: `apps/web/src/screens/desk.stories.tsx`
- Modify: `apps/web/src/screens/orgSettings.stories.tsx`
- Modify: `apps/web/src/screens/storyIds.ts`
- Modify: `apps/web/src/screens/deskRunners.test.tsx`
- Modify: `apps/web/src/screens/orgGeneral.test.tsx`
- Modify: `apps/web/src/mocks/runners.ts`
- Modify: `apps/web/src/mocks/orgSettings.ts`

**Interfaces:**

- Produces: `DeskSetupEnvironment` takes `secretPolicy` and the runner's `exposedSecrets`; the changed secrets paragraph; a static err `Banner` (title and detail as the spec) when `policy = forbidden` and `exposedSecrets > 0`; loading and error states of the policy read never replace the tab. `OrgGeneral` gains a "Runner secrets" `SettingsSection` with a fieldset "Exposed secrets" of three `RadioCard`s and its own Save (editable), read-only text with "Only an organization owner can change this." (read only), hidden (neither); saving, save error Banner, field error from the problem pointer, Skeleton and section err Banner with Retry. Stories: Environment tab with modes and with the Forbidden banner; `OrgGeneral` Runner secrets editable, read-only, saving, error, listed in `screenStories`; runner fixtures with `exposedSecrets`; org and project secret-policy fixtures (`allowed`, `owner_only` with and without `canAddExposed`, `forbidden`).

- [ ] **Step 1:** Add the fixtures and stories (blocker), then write failing screen cases for each state.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement the screens.
- [ ] **Step 4:** Run by name; check the stories. Expected: PASS.
- [ ] **Step 5:** Commit `feat(web): Environment tab banner and org Runner secrets stories`.

---

### Task 53: Step 3 web: secret modes, policy reads and the org setting wired to the API

**Depends on:** Task 52

**Files:**

- Modify: `apps/web/src/features/setup-script/mutations.ts`
- Modify: `apps/web/src/features/setup-script/queries.ts`
- Modify: `apps/web/src/features/setup-script/env.mutations.test.tsx`
- Create: `apps/web/src/features/orgs/secretPolicy.ts`
- Create: `apps/web/src/features/orgs/secretPolicy.test.tsx`
- Modify: `apps/web/src/app/routes/o.$org.p.$project.desk.runners.tsx`
- Modify: `apps/web/src/features/runners/runners.route.test.tsx`
- Modify: `apps/web/src/app/routes/o.$org.settings.general.tsx`
- Modify: `apps/web/src/features/orgSettings/general.route.test.tsx`
- Modify: `apps/web/src/mocks/msw/handlers.ts`
- Modify: `apps/web/src/mocks/msw/db.ts`

**Interfaces:**

- Consumes: the screens and components (Task 51, Task 52), routes (Task 42).
- Produces: env create and update send `mode` and `gateway` (only the picked mode's fields); `useProjectSecretPolicy(org, projectId)` with key `['org', org, 'project', project, 'secret-policy']`; `useOrgSecretPolicy(org)` and `useSaveOrgSecretPolicy(org)` in `features/orgs/secretPolicy.ts`, the PUT invalidating the `['org', org]`-prefixed secret-policy keys; the runners route passes `secretPolicy` and `exposedSecrets`; the general route shows the section per `secret-policy:read` / `secret-policy:update` (show/hide only). MSW handlers replace the Task 42 501 placeholders: env with modes, runners with counts, org and project secret-policy reads and PUT, scenarios for 409 `/mode`, 400 `/value` and a failed project policy read.

- [ ] **Step 1:** Write failing hook and route cases (request bodies, keys, invalidation, role-based visibility).
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name and `mocks/msw/contract.test.ts` by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(web): wire secret modes and the exposed-secrets policy`.

---

### Task 54: Step 3 mock e2e: add a secret with a mode, Gateway validation and rows

**Depends on:** Task 53

**Files:**

- Modify: `apps/web/e2e/mock/desk-setup-environment-secrets.spec.ts`

**Interfaces:**

- Covers, mock env: BR-11 TC-11.1 to TC-11.5; BR-12 TC-12.1 to TC-12.16; BR-13 TC-13.1 to TC-13.4.

- [ ] **Step 1:** Write the cases tagged by TC; each field error asserted on its field with the spec's exact wording ("Add at least one host.", "Use 10 hosts or fewer.", and the others in `schemas/env.ts`).
- [ ] **Step 2:** Run each by `-g`. Expected: PASS.
- [ ] **Step 3:** Commit `test(web): secret mode mock e2e`.

---

### Task 55: Step 3 mock e2e: value needed again, and Forbidden

**Depends on:** Task 53

**Files:**

- Modify: `apps/web/e2e/mock/desk-setup-environment.spec.ts`

**Interfaces:**

- Covers, mock env: BR-17 TC-17.1 to TC-17.17; BR-18 TC-18.1 to TC-18.7.

- [ ] **Step 1:** Write the cases tagged by TC; the missing-value cases assert "Enter a value." with the help "Enter the value again: it will go somewhere new." beside it.
- [ ] **Step 2:** Run each by `-g`. Expected: PASS.
- [ ] **Step 3:** Commit `test(web): secret edit and Forbidden mock e2e`.

---

### Task 56: Step 3 local e2e: placeholders only, Gateway and Setup only secrets, setup test at capacity

**Depends on:** Task 23, Task 40, Task 46, Task 48, Task 49, Task 50, Task 73

**Files:**

- Modify: `apps/web/e2e/local/run-credential-broker.spec.ts`
- Modify: `apps/web/e2e/local/setup-test-capacity.spec.ts`

**Interfaces:**

- Covers, local env: BR-1 TC-1.1 to TC-1.3; BR-15 TC-15.1, TC-15.2 (H is the dev Gateway host `localhost:${FAKE_GATEWAY_HOST_PORT}`, which answers 200 only for `FAKE_GATEWAY_SECRET_VALUE`, used as `E2E_GW_TOKEN`'s value; H2 is the fake code host's echo endpoint on `localhost:${FAKE_HOSTS_PORT}`; Task 73); BR-16 TC-16.1, TC-16.2 (in `run-credential-broker.spec.ts`); BR-39 TC-39.3 (`setup-test-capacity.spec.ts`). Secrets made through the API with `E2E_` names.

- [ ] **Step 1:** Write the cases tagged by TC; every value read through `--fake-echo-env` (TC-1.x, TC-15.x) matches `PLACEHOLDER_RE` after any prefix, and no hash line equals a real value's hash.
- [ ] **Step 2:** Run each by `-g`. Expected: PASS.
- [ ] **Step 3:** Commit `test(web): Gateway and Setup only local e2e`.

---

### Task 57: Step 3 local e2e: the org exposed-secrets setting, Owner only and audit

**Depends on:** Task 44, Task 46, Task 50, Task 53

**Files:**

- Modify: `apps/web/e2e/local/org-settings.spec.ts`
- Create: `apps/web/e2e/local/rbac-secret-policy.spec.ts`

**Interfaces:**

- Covers, local env: BR-21 TC-21.1 to TC-21.5; BR-22 TC-22.1; BR-38 TC-38.1, TC-38.2 (`org-settings.spec.ts`); BR-20 TC-20.1 to TC-20.7; BR-37 TC-37.1 to TC-37.3 (`rbac-secret-policy.spec.ts`, role-based, owner and admin users per `rbac-cast.ts`).

- [ ] **Step 1:** Write the cases tagged by TC.
- [ ] **Step 2:** Run each by `-g`. Expected: PASS.
- [ ] **Step 3:** Commit `test(web): exposed-secrets policy local e2e`.

---

### Task 58: Step 3 local e2e: Forbidden refuses run start and resume

**Depends on:** Task 44, Task 46, Task 50, Task 53

**Files:**

- Create: `apps/web/e2e/local/run-secret-policy.spec.ts`

**Interfaces:**

- Covers, local env: BR-19 TC-19.1 to TC-19.3; BR-27 TC-27.1, TC-27.2.

- [ ] **Step 1:** Write the cases tagged by TC; the failure line names `E2E_DB_PASS` and its value appears nowhere on the page.
- [ ] **Step 2:** Run each by `-g`. Expected: PASS.
- [ ] **Step 3:** Commit `test(web): Forbidden run refusal local e2e`.

---

### Task 59: Step 3 local e2e: upgraded secrets, audit and duplicate keep modes

**Depends on:** Task 45, Task 46, Task 50, Task 53

**Files:**

- Modify: `apps/web/e2e/local/project-env.spec.ts`

**Interfaces:**

- Covers, local env: BR-14 TC-14.1, TC-14.2; BR-23 TC-23.1, TC-23.2; BR-24 TC-24.1 to TC-24.4.

- [ ] **Step 1:** Write the cases tagged by TC.
- [ ] **Step 2:** Run each by `-g`. Expected: PASS.
- [ ] **Step 3:** Commit `test(web): secret modes on the Environment tab local e2e`.

---

### Task 60: Step 3 docs: ADR 0107 and 0104

**Depends on:** Task 41, Task 44, Task 46, Task 50

**Files:**

- Modify: `docs/adr/0107-run-sandbox-and-secrets.md`
- Modify: `docs/adr/0104-access-control-rbac.md`

- [ ] **Step 1:** Rewrite in place against the merged code: ADR 0107 (secret modes, setup init container, org policy, still exposed: Exposed secrets), ADR 0104 (`secret-policy:read`, `secret-policy:update`, role templates); update `Last verified`.
- [ ] **Step 2:** Commit `docs: secret modes and policy in ADR 0107 and 0104`.

---

### Task 61: Step 4 foundation: sign-in file flags, `runsRefused` on agent credential types, and the template and answer-route shapes in `PodAccessSchema`

**Depends on:** Task 34, Task 35

**Files:**

- Modify: `packages/plugin-sdk/src/agent.ts`
- Modify: `packages/plugin-sdk/src/agent.test.ts`
- Modify: `packages/plugin-sdk/src/pod-access.ts`
- Modify: `packages/plugin-sdk/src/testkit/checks.ts`
- Modify: `packages/plugin-sdk/src/version.ts`
- Modify: `packages/plugin-sdk/test/schemas.test.ts`
- Modify: `packages/plugin-sdk/test/testkit.test.ts`
- Modify: `packages/core/src/broker/grant.ts`
- Modify: `packages/contracts/src/schemas/plugins.ts`
- Modify: `packages/contracts/src/schemas/plugins.test.ts`
- Modify: `apps/api/src/plugins/plugins.service.ts`
- Modify: `apps/web/src/mocks/dto/plugins.ts`
- Modify: `apps/web/src/mocks/pluginFixtures.ts`

**Interfaces:**

- Produces: `AgentCapabilitiesSchema.credentialTypes[]` gains `signInFile?: boolean` and `brokerVerified?: boolean`; contracts `AgentPluginDto.capabilities.credentialTypes[]` gains `runsRefused: boolean`.
- Produces: `AgentRuntime.signInExpiresAt?` and `AgentRuntime.refreshSignIn?` (spec "Provider adapters"); the testkit probe fails an agent package whose credential type sets `signInFile: true` without both methods. Signatures: `signInExpiresAt?(i: { type: AgentCredentialType; value: string }): string | null` (no network call; ISO time or null when unknown) and `refreshSignIn?(i: { type: AgentCredentialType; value: string }): Promise<{ value: string; expiresAt: string | null }>` (calls the vendor's token endpoint through `deps.fetch`, returns the whole new stored file, throws the plugin error `reauth` when the vendor refuses the refresh token, never puts a value in an error or a log line).
- Produces in `pod-access.ts` (spec "Provider adapters", step 4), exported from `@agentdesk/plugin-sdk`:
  - `POD_ACCESS_TEMPLATE_MAX = 16384`; `PodAccessTemplateSchema`: a string of at most 16 KiB; the only expansion is an exact `{{placeholder:<credentialId>}}` token; `podAccessTemplateIds(template: string): string[]` (the ids it names).
  - `env[]` entry is `z.union([{ name, credentialId, placeholderPrefix? }, { name, template: PodAccessTemplateSchema }])`.
  - A route is `z.union([<today's swap route>, z.strictObject({ hosts, methods: <at least one>, paths: <exact templates, no "/**">, answer: z.strictObject({ status: z.number().int().min(200).max(299), contentType: z.literal('application/json'), body: PodAccessTemplateSchema }) })])`.
  - Refinements (failing parse, so the host raises `PodAccessInvalidError`): every template token names a credential declared in the same `podAccess`; an answer route that overlaps a swap route on the same host, method and path is refused.
  - Type guards `isTemplateEnv(entry)` and `isAnswerRoute(route)`.
  - `CONTRACT_VERSION` gets another additive minor bump.
- Placeholders (compile only): `grant.ts` `compileGrant` throws `GrantCompileError('not implemented: replaced by Task 72')` for a template env entry or an answer route; `plugins.service.ts` `runsRefused: false` (replaced by Task 67); web fixtures `runsRefused: false` (refused fixtures added by Task 68).

- [ ] **Step 1:** Write failing cases: `agent.test.ts` both flags; `agent.test.ts`: both methods are optional; `testkit.test.ts`: the probe fails a `signInFile` type with either method missing and passes with both; `plugins.test.ts` `runsRefused` parses as boolean; `schemas.test.ts` describe "PodAccessSchema templates and answer routes": a template env entry parses; a template over 16 KiB fails; a token naming an unknown credential fails; text that is not an exact token is kept as-is; an answer route with a status outside 200 to 299, another content type, no method or a `/**` path fails; an answer route overlapping a swap route on the same host, method and path fails; today's forms still parse. `testkit.test.ts`: the probe parses both forms.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement with the placeholders.
- [ ] **Step 4:** Run by name and `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(plugin-sdk): sign-in file flags, env templates and answer routes`.

---

### Task 62: Step 4 core: `SecretStore.replaceIfVersion`

**Depends on:** none

**Files:**

- Modify: `packages/core/src/secrets/secret-store.ts`
- Modify: `packages/core/src/secrets/kube-secret-store.ts`
- Modify: `packages/core/src/secrets/memory-secret-store.ts`
- Modify: `packages/core/src/secrets/file-secret-store.ts`
- Modify: `packages/core/test/secrets.test.ts`

**Interfaces:**

- Produces: `SecretStore.getVersioned(name): Promise<{ data: Record<string, string>; version: string } | null>` and `SecretStore.replaceIfVersion(name: string, data: Record<string, string>, version: string): Promise<'replaced' | 'conflict'>` (Kubernetes: `resourceVersion` on replace, 409 → `conflict`; memory and file: a counter).

- [ ] **Step 1:** Write failing cases per store: replace at the current version; a stale version gives `conflict` and leaves data; two racing writers, one wins.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(core): compare-and-swap secret replace`.

---

### Task 63: Step 4 plugins: Codex sign-in file through the broker

**Depends on:** Task 30, Task 61

**Files:**

- Modify: `plugins/codex-agent/src/pod-access.ts`
- Modify: `plugins/codex-agent/src/manifest.ts`
- Modify: `plugins/codex-agent/src/adapter.ts`
- Modify: `plugins/codex-agent/test/pod-access.test.ts`
- Modify: `plugins/codex-agent/test/adapter.test.ts`
- Modify: `plugins/codex-agent/test/contract.test.ts`

**Interfaces:**

- Consumes: the template env entry, the answer route, `podAccessTemplateIds` (Task 61).
- Produces: `auth_json` sets `signInFile: true`, `brokerVerified: false` (set true only by Task 70 when its smoke check is green). `runtime.podAccess` for `auth_json`, built from the stored `auth.json`: one credential, the access token, swapped into `authorization: Bearer` on the model host; an env entry `{ name: 'AGENT_CREDENTIAL_FILE', template }` whose template is the stored file with the access token replaced by `{{placeholder:<access-token id>}}`, the refresh token dropped and only the plugin's non-credential account fields kept, so it reaches `$CODEX_HOME/auth.json` through today's `prepare.sh` path; an answer route for the CLI's token endpoint (POST on the OpenAI sign-in host's token path, exact path) whose body returns the access-token placeholder and plugin-chosen non-credential fields, so the CLI keeps the same placeholder after it refreshes. `adapter.ts` wires it (`credentialEnv` unchanged; the file no longer goes to the pod as stored).
- Produces: `adapter.ts` implements `signInExpiresAt` and `refreshSignIn` for `auth_json`.

- [ ] **Step 1:** Write failing cases: flags in `contract.test.ts`; `pod-access.test.ts` over a fixture `auth.json` with obvious fake tokens: the declaration parses with `PodAccessSchema`; neither any credential value nor any template contains the stored refresh token; the template names only declared credentials; the answer body holds the access-token placeholder token and no value; routes only on the model and token hosts; `adapter.test.ts`: `podAccess` for `api_key` unchanged. `adapter.test.ts` with an injected `deps.fetch` double, no network: the expiry is read from the fixture file; the refresh posts the stored refresh token to the plugin's token endpoint and returns the whole new file; a refused refresh token throws `reauth`; no value in any error. `contract.test.ts`: the testkit probe passes.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(plugins): Codex sign-in file through the broker`.

---

### Task 64: Step 4 plugins: OpenCode credentials file through the broker

**Depends on:** Task 31, Task 61

**Files:**

- Modify: `plugins/opencode-agent/src/pod-access.ts`
- Modify: `plugins/opencode-agent/src/manifest.ts`
- Modify: `plugins/opencode-agent/src/adapter.ts`
- Modify: `plugins/opencode-agent/test/pod-access.test.ts`
- Modify: `plugins/opencode-agent/test/adapter.test.ts`
- Modify: `plugins/opencode-agent/test/contract.test.ts`

**Interfaces:**

- Consumes: the template env entry, the answer route, `podAccessTemplateIds` (Task 61).
- Produces: as Task 63 for OpenCode's "Credentials file" (`auth_json`): `signInFile: true`, `brokerVerified: false`; the access token swapped on its provider's host; an `AGENT_CREDENTIAL_FILE` template of the file OpenCode imports, with placeholders and no refresh token; an answer route for its provider's token endpoint returning the access-token placeholder.
- Produces: `adapter.ts` implements `signInExpiresAt` and `refreshSignIn` for `auth_json`.

- [ ] **Step 1:** Write failing cases as Task 63, for OpenCode. `adapter.test.ts` with an injected `deps.fetch` double, no network: the expiry is read from the fixture file; the refresh posts the stored refresh token to the plugin's token endpoint and returns the whole new file; a refused refresh token throws `reauth`; no value in any error. `contract.test.ts`: the testkit probe passes.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(plugins): OpenCode credentials file through the broker`.

---

### Task 72: Step 4 core: env templates and answer routes in the broker

**Depends on:** Task 38, Task 61

**Files:**

- Modify: `packages/core/src/broker/grant.ts`
- Modify: `packages/core/src/broker/route-match.ts`
- Modify: `packages/core/src/broker/proxy-server.ts`
- Modify: `packages/core/test/broker/grant.test.ts`
- Modify: `packages/core/test/broker/route-match.test.ts`
- Modify: `packages/core/test/broker/proxy-server.test.ts`

**Interfaces:**

- Consumes: the template and answer-route shapes and guards (Task 61), `upstream-doubles.ts` connection counter (Task 9).
- Produces (replacing the Task 61 placeholder):
  - `grant.ts`: `CompiledRoute` gains `answer?: { status: number; contentType: 'application/json'; body: string }`, which holds placeholders only; on an answer route `credentialKey` and `attach` are absent (both become optional, set on every swap route); `compileGrant` expands every template at compile time (each `{{placeholder:<id>}}` becomes that credential's placeholder, all other text as-is) and asserts that no compiled template contains any credential value (`GrantCompileError` otherwise); its result gains `secretEnv: { name: string; value: string }[]` for template env entries (the worker puts them in the run Secret, never as literal env).
  - `route-match.ts`: `matchRequest` returns `{ kind: 'answer'; route: CompiledRoute }` for an answer route; `swapIntoSlot` is reached only for `kind: 'route'`.
  - `proxy-server.ts`: after the usual 407 checks, TLS end and match, an `answer` match reads and drops the request body (bounded to 64 KiB; over it, 413 with fixed text), writes the stored answer with its status and content type, opens no upstream connection, and logs the usual line with the route index and no body.

- [ ] **Step 1:** Write failing cases: `grant.test.ts` the substitution rule (a token becomes the placeholder; other text and a near-miss token are copied as-is), a template naming an unknown id refused, no credential value in any compiled template or answer, template env in `secretEnv` and not in `env`; `route-match.test.ts` an answer route matches only its method and exact path; `proxy-server.test.ts` the answer is returned through `curl` with the proxy, the upstream double counts zero connections, a body over 64 KiB gets 413, and the log capture holds no value and no body.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name and the existing route-match and proxy-server cases by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(core): broker env templates and answer routes`.

---

### Task 65: Step 4 worker: the `refreshAgentSignIn` activity

**Depends on:** Task 61, Task 62

**Files:**

- Create: `apps/worker/src/activities/agent-signin-refresh.activity.ts`
- Create: `apps/worker/test/agent-signin-refresh.activity.test.ts`

**Interfaces:**

- Consumes: `getVersioned`, `replaceIfVersion` (Task 62), `GrantWriter` (Task 7), `AgentRuntime.signInExpiresAt` and `AgentRuntime.refreshSignIn` (Task 61), `TokenRefreshPlan` and `nextRefreshDelaySeconds` (`apps/worker/src/workflows/token-refresh.ts`, existing).
- Produces: `refreshAgentSignIn(ctx: { orgId: string; runId: string; agentId: string }): Promise<TokenRefreshPlan>`: re-reads the agent Secret, refreshes only when the stored access token is near expiry, writes back with `replaceIfVersion` (on `conflict` re-reads and uses the winner's token), then updates the run's grant: the access token's value changes, its placeholder never does. The provider calls are the agent runtime's `signInExpiresAt` and `refreshSignIn` (Task 61), passed in as `Pick<AgentRuntime, 'signInExpiresAt' | 'refreshSignIn'>` and tested with a stub runtime; core and the worker name no provider. The returned plan's `nextRefreshSeconds` is `nextRefreshDelaySeconds(<expiry after the refresh>, clock.now())`, absent when the expiry is unknown, as token-refresh's timing. On `reauth` the stored file and the grant stay as they are, the activity logs one structured warning naming the agent plugin id with no value, and throws a non-retryable `ApplicationFailure` of type `AgentSignInReauth`, on which the Task 66 timer stops (as the token-refresh loop stops on a non-retryable failure); the run goes on until the access token expires.

- [ ] **Step 1:** Write failing cases with a stub runtime: no refresh when far from expiry; refresh and grant updated with the same placeholder; the returned `TokenRefreshPlan` follows `nextRefreshDelaySeconds`; two runs of one agent: one rotation, the loser re-reads; `reauth` leaves the stored file and the grant unchanged, stops the timer, and logs one warning naming the agent plugin id with no value; no value in a log line or error.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(worker): agent sign-in refresh with compare-and-swap`.

---

### Task 66: Step 4 worker: sign-in files as placeholders, the refresh timer and the unverified sign-in refusal

**Depends on:** Task 19, Task 50, Task 65, Task 72

**Files:**

- Modify: `apps/worker/src/activities/run.activities.impl.ts`
- Modify: `apps/worker/src/activities/run.activities.ts`
- Modify: `apps/worker/src/activities/index.ts`
- Modify: `apps/worker/src/workflows/run.workflow.ts`
- Modify: `apps/worker/test/run.activities.int.test.ts`
- Create: `apps/worker/test/run.workflow.signin-refresh.test.ts`

**Interfaces:**

- Consumes: `refreshAgentSignIn` (Task 65), `refusesUnverifiedSignIn` (Task 3), `signInFile`, `brokerVerified` (Task 61), `compileGrant` `secretEnv` (Task 72).
- Produces: the pod's sign-in file holds placeholders and no refresh token: for a sign-in-file type the stored file no longer goes into `AGENT_CREDENTIAL_FILE`; the agent's `podAccess` template entries (`secretEnv`) go into the run Secret and the Job's `secretEnvKeys` (reaching the pod by `secretKeyRef`, never as a literal env value), and the version marker stays as today; a per-run timer (like token-refresh) calls `refreshAgentSignIn`, guarded by `patched('agent-signin-refresh')`, and stops on `AgentSignInReauth`; the timer is armed only when the agent's runtime has both refresh methods; the runtime is resolved as run start resolves it. Refusal (c) before any Secret, grant or Job: production, the credential type is `signInFile && !brokerVerified` and `RUN_ALLOW_UNVERIFIED_SIGNIN` is not true; message "Runs can't use the <agent name> agent's <sign-in type label> sign-in here yet." with the label from the plugin's `credentialTypes[].label`; the same on resume (stays parked) and setup tests.

- [ ] **Step 1:** Write failing cases: with a test agent whose `podAccess` declares a template env entry, the run Secret holds the expanded template (placeholders only, no stored refresh token, no value) and the Job references it by `secretKeyRef`; production config refusal with the exact message, no Job and no grant (BR-26, BR-36 worker half); opt-in starts; a verified type starts; resume refused stays parked; time-skipping timer calls the refresh and stops at run end; the timer stops on `AgentSignInReauth` and the run goes on; a runtime without both refresh methods gets no timer; replay of a pre-patch history.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(worker): agent sign-in files through the broker`.

---

### Task 67: Step 4 API: `runsRefused` on agent sign-in types

**Depends on:** Task 61

**Files:**

- Modify: `apps/api/src/plugins/plugins.service.ts`
- Modify: `apps/api/test/plugins.int.test.ts`

**Interfaces:**

- Produces: `runsRefused = refusesUnverifiedSignIn(config) && type.signInFile === true && type.brokerVerified !== true` on each `credentialTypes[]` entry (replacing the Task 61 placeholder).

- [ ] **Step 1:** Write failing cases with production config: Codex and OpenCode `auth_json` refused; API key types not; opt-in and non-production not; `expectContract`.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name. Expected: PASS.
- [ ] **Step 5:** Commit `feat(api): runsRefused for unverified sign-in types`.

---

### Task 68: Step 4 stories: refused sign-in types on the agent pane, secret field and agent row

**Depends on:** Task 52, Task 61

**Files:**

- Modify: `apps/web/src/components/AgentPane.tsx`
- Modify: `apps/web/src/components/AgentPane.stories.tsx`
- Modify: `apps/web/src/components/AgentPane.test.tsx`
- Modify: `apps/web/src/components/SecretField.tsx`
- Modify: `apps/web/src/components/SecretField.stories.tsx`
- Modify: `apps/web/src/components/SecretField.test.tsx`
- Modify: `apps/web/src/components/AgentRow.tsx`
- Modify: `apps/web/src/components/AgentRow.stories.tsx`
- Modify: `apps/web/src/components/AgentRow.test.tsx`
- Modify: `apps/web/src/screens/desk.stories.tsx`
- Modify: `apps/web/src/mocks/agent.ts`

**Interfaces:**

- Produces: `SecretField` `credentialTypes` entries accept `disabled` and `reason` (passed to its replace-panel `SegmentedControl`, option focusable with `aria-disabled` and `aria-describedby`); `AgentPane` Authentication option disabled with "Runs can't use this sign-in type here yet. Pick another, or ask your operator to allow it.", the reason under Credential with Save disabled when it is the only type, the saved credential marked "Runs can't use this"; `AgentRow` optional `runsRefused` marker beside `AgentStatusMark` ("Unavailable" wins). Stories `SignInTypeRefused`, `OnlySignInTypeRefused`, `SavedRefusedType`, `ReplacingWithRefusedType`, `RunsCannotUse`, and the Agent tab with a refused type.

- [ ] **Step 1:** Add the fixtures and stories (blocker), then write failing component cases.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name; check the stories. Expected: PASS.
- [ ] **Step 5:** Commit `feat(web): refused sign-in type stories`.

---

### Task 69: Step 4 web: wire refused sign-in types; mock e2e

**Depends on:** Task 68

**Files:**

- Modify: `apps/web/src/features/desk/agent.pane.ts`
- Modify: `apps/web/src/features/desk/agents.map.ts`
- Modify: `apps/web/src/features/desk/agents.map.test.ts`
- Modify: `apps/web/src/features/desk/agent.route.test.tsx`
- Modify: `apps/web/src/mocks/msw/agentScenarios.ts`
- Modify: `apps/web/e2e/mock/agents-editor.spec.ts`

**Interfaces:**

- Produces: `runsRefused` from `AgentPluginDto.capabilities.credentialTypes[]` passed to `AgentPane`, `SecretField` and `AgentRow`; a refused type is never submitted. MSW scenarios for a refusing deployment (Codex and OpenCode) and an opt-in one.
- Covers, mock env: BR-33 TC-33.1 to TC-33.7.

- [ ] **Step 1:** Write failing map and route cases, then the mock e2e cases tagged by TC.
- [ ] **Step 2:** Run by name / `-g`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run by name / `-g`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(web): show refused sign-in types`.

---

### Task 70: Step 4 CI: Codex and OpenCode sign-in refresh in the smoke check

**Depends on:** Task 39, Task 63, Task 64, Task 72

**Files:**

- Modify: `scripts/smoke-broker.sh`
- Modify: `scripts/smoke-broker.test.ts`
- Modify: `plugins/codex-agent/src/manifest.ts`
- Modify: `plugins/opencode-agent/src/manifest.ts`

**Interfaces:**

- Produces: a smoke stage per CLI that runs its own refresh through the broker, which answers from the plugin's answer route with no upstream call, and checks it got the access-token placeholder and the next model call succeeded with the real token swapped in. `brokerVerified: true` is set on a CLI's `auth_json` only when its stage is green in this PR's CI; otherwise it stays false and the PR says so.

- [ ] **Step 1:** Write failing script-test cases for both stages.
- [ ] **Step 2:** Run by name. Expected: FAIL.
- [ ] **Step 3:** Implement the stages.
- [ ] **Step 4:** Run by name. Expected: PASS. After CI on the PR, set `brokerVerified` per green stage.
- [ ] **Step 5:** Commit `ci: sign-in refresh through the broker`.

---

### Task 71: Step 4 docs: ADR 0111 and 0107

**Depends on:** Task 60, Task 66, Task 67, Task 69, Task 70

**Files:**

- Modify: `docs/adr/0111-agents-models-prompts-usage.md`
- Modify: `docs/adr/0107-run-sandbox-and-secrets.md`

- [ ] **Step 1:** Rewrite in place against the merged code: ADR 0111 (sign-in files, `signInFile`, `brokerVerified`, refresh with compare-and-swap, production refusal); ADR 0107 (sign-in files reach pods as placeholders); update `Last verified`.
- [ ] **Step 2:** Commit `docs: agent sign-in files in ADR 0111 and 0107`.

## Needs approval

None beyond the two the human already approved (`@peculiar/x509`, glab in the CI smoke check).
