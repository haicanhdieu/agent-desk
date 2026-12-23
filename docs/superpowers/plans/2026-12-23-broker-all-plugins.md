# Broker Support for All Plugins Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every plugin works through the credential broker for everything a run needs, proven by an automatic gate that runs the built images, the real tools and the real broker against fake services and blocks merge and release.

**Architecture:** Fix the dead `/**` route and each plugin's `podAccess`. Grow `scripts/smoke-broker.sh` into a gate driven by one `plugins/<id>/gate/spec.ts` per plugin, with fake hosts and a checker in `scripts/broker-gate/`. Finish the Codex and OpenCode sign-in files already designed in the 2026-12-20 broker plan.

**Tech Stack:** TypeScript, Zod, Node `http`/`https`/`tls`, `git http-backend`, bash, Docker, Vitest, Temporal, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-23-broker-all-plugins-design.md` (read it with this plan). Sign-in tasks also use `docs/superpowers/specs/2026-12-20-credential-broker-design.md` and `docs/superpowers/plans/2026-12-20-credential-broker.md` ("the broker plan").

## Global Constraints

- One PR with every fix and the gate (owner's choice, 2026-12-23). It touches CI, so it waits for a human and gets `review:sensitive`. It will likely pass the usual 5,000 line limit; say so in the PR body.
- No new dependency: fakes are Node built-ins and the existing doubles. The pinned `glab` download is the one already approved.
- No real account, no real network: invented credential values only; the gate's containers have no route to the internet.
- No real value in Postgres, logs, errors, commits, the pod's env, files or output, or the broker log. Script output masks real values.
- Core, worker, runner and tables name no provider. Provider facts live in `plugins/<provider>`. A plugin imports only `@agentdesk/plugin-sdk`.
- `CONTRACT_VERSION` goes to `2.9.0` for `vars` and `help` (Task 8), then one more additive minor bump for the sign-in shapes (Task 12).
- `PodAccessSchema.vars`: at most 8; name `^[A-Z][A-Z0-9_]*$`; value printable ASCII, at most 512. `help`: plain text, at most 800. Both hold no secret.
- No route, permission, role, query or screen is added. The one contract change to an API is `runsRefused` on agent credential types (Task 18): existing routes, permissions unchanged, tenant data unchanged. Grants hold only the run's own connection and agent credentials.
- There is no list of accepted gaps: the finished gate passes only when every plugin and capability passes.
- Tests run by file and case only: `pnpm --filter <pkg> exec vitest run <file> -t "<case>"`; script tests `pnpm exec vitest run --root scripts <file> -t "<case>"`. Never a whole suite, package or file.
- Every commit: `devbox run fix` until `fix: clean.`, `pnpm typecheck`, Conventional Commit with the package as scope. Never weaken lint, type, test or coverage checks.
- The gate needs a Docker engine and built images. Build: the commands of the `images` job in `.github/workflows/ci.yml`. Run: `bash scripts/smoke-broker.sh` (`GATE_ONLY=<plugin folder>` for one plugin). With no engine, push and read the CI log, and say so. Never stop or remove containers you did not start.

## Review Focus

- A tool that waits on an unreachable host (telemetry, update check) hangs a gate case: every wait is bounded and the failure names the plugin, case and command (Task 5).
- A failed gate prints logs: no real value appears in them, also in Base64 Basic form (Task 4, Task 5).
- A Jira account email with `+`, or a stored `apiBase` with a trailing slash, still signs in; no `//` reaches a route (Task 9).
- A project env variable named `JIRA_API_BASE` or `AGENTDESK_ACCESS_HELP` fails the run with the existing clash error naming it, never a silent override (Task 8).
- A self-hosted GitLab on a custom port (`host:8443`) gets routes on that host and port, not on 443 (Task 7).

## Decisions made by this plan

- Agent call: the gate framework (Tasks 3 to 5) comes before the agent cases, because the agent cases are gate specs and need its types.
- Agent call: sign-in work does not wait for #604 (secret modes). The broker plan orders Task 66 after Task 50, but consumes nothing from it; #604 rebases.
- Agent call: `vars` and `AGENTDESK_ACCESS_HELP` leave `compileGrant` in their own list, not in `env`, because `env` names are listed in `AGENTDESK_CREDENTIAL_ENV` and these are not secrets. `job-spec.ts` needs no change.
- Agent call: the gate builds each pod's env with the real `buildRunJob` and `buildSetupTestJob`, so it cannot drift from a run pod.
- Agent call: a git request with no `Authorization` header gets the usual 401 challenge and is not a finding: real `git` probes that way. A wrong or placeholder value is a finding.
- Agent call: a case may carry `extra` commands (routes no capability reaches) and `expectedRefusals` (method and path), so route coverage and missing-credential rules stay exact.

## File Structure

| File | Responsibility |
| --- | --- |
| `packages/plugin-sdk/src/testkit/broker-gate.ts` | Gate spec types and capability lists. No `vitest` import. |
| `scripts/broker-gate/check.ts` | Pure rules over one case's evidence. |
| `scripts/broker-gate/hosts.ts` | Fake host front (SNI, port 443), git repositories, request recorder. |
| `scripts/broker-gate/pod.ts` | Grant, pod env and `docker run` arguments for one case. |
| `scripts/broker-gate/main.ts` | Modes `plan`, `serve`, `check`. |
| `scripts/smoke-broker.sh` | Containers only: network, broker, hosts, one pod per case phase. |
| `plugins/<id>/gate/spec.ts` | What the plugin needs proven, and its fake handlers. |

---

### Task 1: core: a bare `/**` route matches

**Files:**
- Modify: `packages/core/src/broker/route-match.ts` (`pathMatches`)
- Modify: `packages/core/test/broker/route-match.test.ts`
- Create: `packages/core/test/broker/builtin-routes.test.ts`

**Interfaces:**
- Produces: no signature change. A template that is exactly `/**` matches every path that normalises.

- [ ] **Step 1: Write the failing tests**

In `route-match.test.ts` (reuse its `route`, `grantOf`, `req`):

```ts
describe('a bare /** route', () => {
  const all = grantOf([route({ index: 0, paths: ['/**'] })]);
  it.each(['/v1/messages', '/v1/messages?beta=true', '/a'])('matches %s', (path) => {
    expect(matchRequest(all, req('code.example.test', 'POST', path)).kind).toBe('route');
  });
  it.each(['/', '/v1/', '/v1//x', '/v1/../x', '/v1/%zz'])('does not match %s', (path) => {
    expect(matchRequest(all, req('code.example.test', 'POST', path)).kind).toBe('refused');
  });
});
```

In `builtin-routes.test.ts`: for `claudeAgent` (`api_key` and `oauth_token`), `codexAgent` (`api_key`) and `opencodeAgent` (`api_key`, base URL `https://llm.example.test/v1`), take `create(deps).podAccess(...)`, compile it with `compileGrant({ parts: [{ partKey: 'agent', access }], run: { repoPath: null, ticketRef: null, boardPath: null } })` and assert `matchRequest` returns `route` for `POST /v1/messages` on the route's host.

- [ ] **Step 2: Run both by name.** `pnpm --filter @agentdesk/core exec vitest run test/broker/route-match.test.ts -t "bare /\*\* route"` and the same for `builtin-routes.test.ts`. Expected: FAIL (`refused`).
- [ ] **Step 3: Fix `pathMatches`:** a template of exactly `/**` wants zero segments. Do not change `normalisedSegments`.
- [ ] **Step 4: Run again.** Expected: PASS.
- [ ] **Step 5: Commit** `fix(core): a bare /** broker route matches every path`.

---

### Task 2: ci: run today's broker check before merge and release

**Files:**
- Modify: `.github/workflows/ci.yml` (job `images`), `.github/workflows/release.yml`
- Modify: `scripts/smoke-broker.test.ts`

**Interfaces:**
- Produces: `release.yml` job `gate` (name `release / broker gate`, `ubuntu-24.04-arm`, `needs: release-please`, same `if` as `images`) that builds `agentdesk-worker:ci` and `agentdesk-runner:ci` from the release tag with the same commands as `images`, then runs `bash scripts/smoke-broker.sh`. `images` has `needs: [release-please, gate]`.

- [ ] **Step 1: Write failing cases** in `smoke-broker.test.ts`, reading both workflow files as text: `ci.yml`'s `images` job holds `bash scripts/smoke-broker.sh` after `Smoke runner`; `release.yml` holds a `gate:` job that runs it, and the `images` job's `needs` names `gate`. Update the header comment that calls CI a follow-up.
- [ ] **Step 2: Run by name.** Expected: FAIL.
- [ ] **Step 3: Edit both workflows.**
- [ ] **Step 4: Run by name (PASS), then run `bash scripts/smoke-broker.sh` once.** This is its first real run. Fix each failure it shows in the script, runner or plugin it names; a fault that a later task fixes (agent keys, `gh`/`glab` routes) is not covered by today's script.
- [ ] **Step 5: Commit** `ci: run the broker check on every change and before a release`.

---

### Task 3: plugin-sdk: the gate spec contract

**Files:**
- Create: `packages/plugin-sdk/src/testkit/broker-gate.ts`, `packages/plugin-sdk/test/broker-gate.test.ts`
- Modify: `packages/plugin-sdk/src/testkit/index.ts` (re-export), `packages/plugin-sdk/package.json` (export `./testkit/broker-gate`)

**Interfaces:**
- Produces (gate specs import from `@agentdesk/plugin-sdk/testkit/broker-gate`; `testkit/index.ts` imports `vitest`, which the worker image does not have):

```ts
export const CODE_CAPABILITIES = ['clone', 'fetch', 'push', 'issue_read', 'issue_comment', 'change_read',
  'change_create', 'change_edit', 'change_comment', 'public_read_elsewhere', 'other_repo_gets_no_credential'] as const;
export const BOARD_CAPABILITIES = ['ticket_read', 'comments_read', 'comment_post', 'other_ticket_gets_no_credential'] as const;
export const AGENT_CAPABILITIES = ['sign_in_and_turn', 'tool_call', 'resume_turn'] as const;
export type AgentExtraCapability = 'plugin_install' | 'refresh_answered';

export interface GateCommand { run: string; expect: string }
export interface GateRequest { method: string; host: string; path: string; query: Record<string, string>;
  headers: Record<string, string | string[] | undefined>; body: string }
export interface GateResponse { status: number; headers?: Record<string, string>; body?: string; chunks?: string[];
  /** 'missing': the real service would have refused for lack of a credential. Default 'ok'. */
  verdict?: 'ok' | 'missing' }
/** `secrets` is the running case's `credential`. Null: no such endpoint (the host answers 501 and records it). */
export interface GateHost { host: string; handle(req: GateRequest, secrets: Record<string, string>): GateResponse | null }
export interface GateGitRepo { host: string; path: string; /** credential key that opens it; null: public */
  credentialKey: string | null; username: string; files?: Record<string, string> }
export interface GateCase<C extends string> {
  name: string;
  /** Connect method id, agent credential type, or 'none' (an agent with no credential). */
  method: string;
  credential: Record<string, string>;
  /** Connection config and deployment config, merged by the gate into what `create` and `podAccess` read. */
  config: Record<string, unknown>;
  run: { repoPath: string | null; ticketRef: string | null; boardPath: string | null; baseUrl?: string; model?: string };
  commands: Record<C, GateCommand>;
  extra?: GateCommand[];
  expectedRefusals?: { method: string; path: string }[];
}
export type AgentGateCase = GateCase<(typeof AGENT_CAPABILITIES)[number]> &
  { commands: Partial<Record<AgentExtraCapability, GateCommand>> };
/** An agent with no credential: the only check is that the pod gets nothing. */
export interface EmptyGateCase { name: string; method: 'none'; config: Record<string, unknown>; run: GateCase<never>['run'] }
export type BrokerGateSpec =
  | { kind: 'code'; hosts: GateHost[]; repos: GateGitRepo[]; cases: GateCase<(typeof CODE_CAPABILITIES)[number]>[] }
  | { kind: 'board'; hosts: GateHost[]; repos: GateGitRepo[]; cases: GateCase<(typeof BOARD_CAPABILITIES)[number]>[] }
  | { kind: 'agent'; hosts: GateHost[]; repos: GateGitRepo[]; cases: (AgentGateCase | EmptyGateCase)[] }
  | { kind: 'login' }
  | { kind: 'dev'; coveredBy: string };
export function defineBrokerGate<S extends BrokerGateSpec>(spec: S): S;
```

- [ ] **Step 1: Write failing cases** in `broker-gate.test.ts`: the three capability lists equal the arrays above; a `code` spec missing `push` fails typecheck (`// @ts-expect-error` line); the module's source holds no `vitest` import.
- [ ] **Step 2: Run by name.** Expected: FAIL.
- [ ] **Step 3: Implement.** `defineBrokerGate` returns its argument.
- [ ] **Step 4: Run by name and `pnpm typecheck`.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(plugin-sdk): broker gate spec type and capabilities`.

---

### Task 4: scripts: the gate checker

**Files:**
- Create: `scripts/broker-gate/check.ts`, `scripts/broker-gate-check.test.ts`
- Modify: `scripts/tsconfig.json` (include `broker-gate/**/*.ts`)

**Interfaces:**
- Consumes: `Grant`, `matchRequest` as **types only** (`import type` from `../../packages/core/src/broker`); the function is passed in.
- Produces:

```ts
export interface Recorded { method: string; host: string; url: string; headers: Record<string, string | string[] | undefined>;
  body: string; verdict: 'ok' | 'challenge' | 'missing' | 'unknown' }
export interface CaseEvidence { plugin: string; caseName: string; grant: Grant; requests: Recorded[];
  expectedRefusals: { method: string; path: string }[]; commands: string[]; passedCommands: string[];
  podLogs: string[]; brokerLog: string; podArgs: string[] }
export type FindingRule = 'command' | 'route_unused' | 'unknown_request' | 'missing_credential' | 'placeholder_upstream' | 'real_value_leaked';
export interface Finding { plugin: string; caseName: string; rule: FindingRule; detail: string }
export function checkCase(e: CaseEvidence, match: typeof matchRequest): Finding[];
export function mask(text: string, secrets: string[]): string;
```

Rules: a route is used when a recorded request matches it **and** carries `grant.values[credentialKey]` in its `attach` slot (header with prefix; Basic password; query name). `placeholder_upstream`: the string `agentdesk-placeholder-` in url, any header (Basic decoded) or body. `real_value_leaked`: a value, raw or inside a Basic base64, in `podLogs`, `brokerLog` or `podArgs`. `detail` is always passed through `mask`.

- [ ] **Step 1: Write failing tests:** one clean case returns `[]`; then one seeded fault per rule, each expecting exactly that rule: a command missing from `passedCommands`; a second `Bearer`/`token` route only one of which was used; a `verdict: 'unknown'` request; a `missing` request not in `expectedRefusals` (and `[]` when listed); a placeholder inside a Basic header; a real value in `podArgs`. `mask` hides the raw and Basic forms.
- [ ] **Step 2: Run by name.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run by name.** Expected: PASS.
- [ ] **Step 5: Commit** `test(scripts): broker gate checker`.

---

### Task 5: scripts: the gate runs plugin specs on a closed network (Trello first)

**Files:**
- Create: `scripts/broker-gate/{hosts,pod,main}.ts`, `scripts/broker-gate-hosts.test.ts`
- Rewrite: `scripts/smoke-broker.sh`; update `scripts/smoke-broker.test.ts`
- Create: `plugins/trello-tracker/gate/spec.ts`; modify its `package.json` (export `"./gate": "./gate/spec.ts"`) and `tsconfig.json` (include `gate`)
- Modify: `plugins/trello-tracker/src/pod-access.ts`, `test/pod-access.test.ts`

**Interfaces:**
- Consumes: Task 3 types, `checkCase`, `mask`; core `compileGrant`, `GrantWriter`, `FileGrantBackend`, `createRunCa`, `issueLeaf`, `newProxyKey`, `hashProxyKey`, `grantSecretName`, `parsePodAccess`, `buildSetupTestJob`, `buildRunJob`, `BUILTIN_*_PACKAGES` (all by relative path, `../../packages/core/src/...`); `startGitHttp`, `createUpstreamCa` from `packages/core/test/broker/upstream-doubles.ts`.
- Produces:
  - `hosts.ts`: `startHosts(o: { specs: BrokerGateSpec[]; upstream: UpstreamCa; current: () => { case: string; secrets: Record<string,string> }; record: (caseId: string, r: Recorded) => void; port?: number }): Promise<{ port: number; close(): Promise<void> }>`. Unhandled request: 501, verdict `unknown`. A host that is both a git repo and an API host serves the handler first, then git.
  - `pod.ts`: `buildCase(...)` writes, per case phase, the grant, the run CA, the token file and `args` (NUL-separated `docker run` `-e NAME=value` pairs made from the real Job: literals with `$$` undone, `secretKeyRef`s resolved from the Secret data).
  - `main.ts plan` prints the host names; `serve` writes `cases.tsv` (`id`, `phase`, dir) and `ready`; `check` prints findings and exits 1 if any.
- Script behaviour: `docker network create --internal`; `--add-host <name>:127.0.0.1` for every planned host; `scripts/broker-gate` is copied to `$work/app/scripts/broker-gate`; before each case the script writes `$state/current-case`; code and board cases run as the setup script of a setup-test pod that prints `gate: <command> ok|FAIL`; every wait is bounded and a timeout names plugin, case and command; `GATE_ONLY` limits the specs; logs shown on failure are masked. Board cases clone a neutral repository the gate adds.
- Trello `podAccess`: add `GET /1/cards/{ticketRef}/**`.

- [ ] **Step 1: Write failing tests.** `broker-gate-hosts.test.ts` on port 0 with a two-handler test spec: a handled request is recorded `ok`; an unhandled one answers 501 and is recorded `unknown`; an anonymous git request gets 401 recorded `challenge`. Trello `pod-access.test.ts`: routes include `GET /1/cards/{ticketRef}/**` and no write on it. `smoke-broker.test.ts`: replace the content assertions with: `--internal`; broker image in fake mode; `current-case`; `GATE_ONLY`; no `set -x`; no unbounded loop; the pinned `glab` sha256 check still precedes the first pod; no hand-written routes (`routes:` absent).
- [ ] **Step 2: Run by name.** Expected: FAIL.
- [ ] **Step 3: Implement,** then write the Trello spec: `kind: 'board'`, one case `method: 'key'`; fixtures from `test/fixtures/card.json`; a second card `99` the fake would serve to the same key and token. Commands are `curl` with `$TRELLO_API_KEY`/`$TRELLO_TOKEN`: `ticket_read` (card), `comments_read` (actions), `comment_post`, `other_ticket_gets_no_credential` (card 99, expect `401`, listed in `expectedRefusals`); `extra`: board, board card, checklists. The old GitHub, GitLab and echo stages are removed here; Tasks 6 and 7 bring GitHub and GitLab back as specs.
- [ ] **Step 4: Run tests by name (PASS) and `GATE_ONLY=trello-tracker bash scripts/smoke-broker.sh`.** Expected: ends `smoke(broker): ok`.
- [ ] **Step 5: Commit** `test(scripts): broker gate driven by plugin specs, Trello first`.

---

### Task 6: github-scm: REST and GraphQL for `gh`

**Files:**
- Modify: `plugins/github-scm/src/pod-access.ts`, `test/pod-access.test.ts`, `package.json`, `tsconfig.json`
- Create: `plugins/github-scm/gate/spec.ts`; extend `test/fixtures/` and name sources in a fixtures `README.md`

**Interfaces:**
- Produces: `githubPodAccess(run, workspaceToken)` unchanged signature. Git routes unchanged. On `api.github.com`, for both `Bearer ` and `token `: `GET /repos/{repoPath}`; `GET, POST, PATCH, PUT, DELETE /repos/{repoPath}/**`; `POST /graphql`. Nothing for `/user`, `/search`, `/orgs`.

- [ ] **Step 1: Write failing cases:** the exact route list above for both schemes; no path starts with `/user`, `/search` or `/orgs`; `compileGrant` + `matchRequest` on `GET /repos/acme/widgets/issues/12/comments` → `route`, on `GET /repos/acme/other` → `refused`.
- [ ] **Step 2: Run by name.** Expected: FAIL.
- [ ] **Step 3: Implement the routes.**
- [ ] **Step 4: Write the spec** (`kind: 'code'`, cases `token` and `app`; the run has a repo and ticket `12`):
  - `clone`, `fetch`, `push`: `git`.
  - `issue_read` `gh issue view 12 --comments`; `change_read` `gh pr view 1 --comments && gh pr diff 1 && gh pr list && gh repo view`; `change_create` `gh pr create --title gate --body gate --head gate --base main` then check the body ends `` Authorized by `gate-user` `` (the fake stores the body; the command reads it back with `gh pr view 1 --json body`); `change_edit` `gh pr edit 1 --title gate2`; `issue_comment` `gh issue comment 12 --body gate`; `change_comment` `gh pr comment 1 --body gate`.
  - `public_read_elsewhere`: `curl` of a public release and `git clone` of a public repo `acme/public-lib`. `other_repo_gets_no_credential`: `curl` of private `acme/other`, expect `404`.
  - `extra`: `curl` with `Authorization: Bearer $GH_TOKEN` and `token $GH_TOKEN` as needed so all six API routes carry the value.
  - The GraphQL fake answers by the operation the pinned `gh` sends and returns null for any other.
- [ ] **Step 5: Run `GATE_ONLY=github-scm`, add one handler per reported `unknown_request` from the GitHub API reference, repeat until `ok`.** Never add a catch-all handler. A posted comment must also show as an `agentdesk: posted` line where the runner reports it (BR-7); if a setup-test pod cannot show it, assert the URL `gh` prints and prove the line in Task 10's `tool_call`.
- [ ] **Step 6: Commit** `fix(plugin-github-scm): gh reads, comments and pull requests work through the broker`.

---

### Task 7: gitlab-scm: the project API and GraphQL for `glab`

**Files:**
- Modify: `plugins/gitlab-scm/src/pod-access.ts`, `test/pod-access.test.ts`, `package.json`, `tsconfig.json`
- Create: `plugins/gitlab-scm/gate/spec.ts`

**Interfaces:**
- Produces: `gitlabPodAccess(run, workspaceToken, baseUrl)` unchanged. With `{api} = {prefix}/api/v4` and `{project} = {api}/projects/{repoPathEncoded}`, header `private-token`: `GET {api}/user`; `GET {project}`; `GET, POST, PUT {project}/merge_requests/**` and `{project}/issues/**`; `GET {project}/repository/**`, `{project}/labels`, `{project}/milestones`, `{project}/pipelines/**`, `{project}/jobs/**`; `POST {prefix}/api/graphql`.

- [ ] **Step 1: Write failing cases:** the list above; `compileGrant` + `matchRequest` refuses `variables`, `hooks`, `access_tokens`, `deploy_keys`, `deploy_tokens`, `members`, `protected_branches`, `runners`, `triggers` under the project, and `PUT {project}`; with `baseUrl = 'https://git.example.test:8443/gl'` the hosts are `['git.example.test:8443']` and paths start `/gl/`.
- [ ] **Step 2: Run by name.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Write the spec:** cases `bot` (gitlab.com) and `pat` (`GITLAB_BASE_URL` with a path prefix). Commands: `glab mr create/view/update/note`, `glab issue view/note`, `glab api`; git clone, fetch, push; public and other-project cases as Task 6. The pod installs the pinned `glab` through `AGENTDESK_RUNNER_TOOLS`.
- [ ] **Step 5: Run `GATE_ONLY=gitlab-scm` and fill the fake from the reported requests.** If `glab` sends `authorization: Bearer`, add a second set of API routes with that attach and a test for it.
- [ ] **Step 6: Commit** `fix(plugin-gitlab-scm): glab works through the broker`.

---

### Task 8: plugin-sdk and core: `vars` and `help` in pod access

**Files:**
- Modify: `packages/plugin-sdk/src/pod-access.ts`, `src/version.ts`, `test/schemas.test.ts`
- Modify: `packages/core/src/broker/grant.ts`, `test/broker/grant.test.ts`
- Modify: `apps/worker/src/activities/run.activities.impl.ts`, `setup-test.activities.impl.ts`, `apps/worker/test/run.activities.int.test.ts`
- Modify: `packages/contracts/src/schemas/prompt-templates.ts`, `prompt-templates.test.ts`

**Interfaces:**
- Produces: `PodAccessSchema` gains optional `vars: { name: string; value: string }[]` and `help: string`. `CompiledGrant` gains `vars: { name: string; value: string }[]`: every part's `vars`, plus one `AGENTDESK_ACCESS_HELP` (the parts' `help` joined with `\n`) when any part has `help`. `AGENTDESK_ACCESS_HELP` is a reserved name. Version `2.9.0`.

- [ ] **Step 1: Write failing cases:** schema limits (9 vars, bad name, 513-character value, 801-character help fail; old declarations pass); `compileGrant`: vars and joined help returned, not in `env`; a var named like an env entry or another part's var throws `GrantCompileError('duplicate env name …')`; a var or help containing a credential value throws; worker: the run Job has the vars as literal env (a `$` arrives unchanged), they are absent from `AGENTDESK_CREDENTIAL_ENV`, and a project env of the same name fails with `ProjectEnvClashError`; prompt template test: `DEFAULT_TICKET_PROMPT_TEMPLATE` names `AGENTDESK_ACCESS_HELP`.
- [ ] **Step 2: Run by name.** Expected: FAIL.
- [ ] **Step 3: Implement.** Both activities push `compiled.vars` into `placeholderEnv`. In the prompt, after "with the credentials your environment gives you" add " (the environment variable AGENTDESK_ACCESS_HELP, when set, says how)".
- [ ] **Step 4: Run by name and `pnpm typecheck`.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(plugin-sdk): plain variables and help text in pod access`.

---

### Task 9: jira-tracker: pod access

**Files:**
- Create: `plugins/jira-tracker/src/pod-access.ts`, `test/pod-access.test.ts`, `gate/spec.ts`
- Modify: `src/board.ts`, `src/manifest.ts` (`contractVersion: '2.9.0'`), `package.json`, `tsconfig.json`; `apps/worker/test/run.activities.int.test.ts`

**Interfaces:**
- Consumes: `issueKey(boardPath, ref)` from `./client` (throws for another project); `vars`, `help` (Task 8).
- Produces: `jiraPodAccess(ctx: ConnectionContext, run: PodAccessRun): PodAccess | null`, wired as `board.podAccess`. Null without `boardPath`, `ticketRef`, `email`, `apiToken`, when `issueKey` throws, or when `config.apiBase` is neither `https://<site>.atlassian.net` nor `https://api.atlassian.com/ex/jira/<cloudId>` (trailing slashes trimmed). Host and path prefix from `apiBase`. For `v` in 2, 3: `GET {prefix}/rest/api/{v}/issue/{ticketRef}`; `GET, POST {prefix}/rest/api/{v}/issue/{ticketRef}/comment`. Attach `{ kind: 'basic', username: email }`. `env`: `JIRA_API_TOKEN`. `vars`: `JIRA_API_BASE`. `help`, exactly:

```text
Jira board: the base address is in $JIRA_API_BASE and the token in $JIRA_API_TOKEN (any user name). Read your issue: curl -su "agent:$JIRA_API_TOKEN" "$JIRA_API_BASE/rest/api/2/issue/<issue key>". Its comments: add /comment. Post a comment: curl -su "agent:$JIRA_API_TOKEN" -H "Content-Type: application/json" -d '{"body":"text"}' "$JIRA_API_BASE/rest/api/2/issue/<issue key>/comment".
```

- [ ] **Step 1: Write failing cases:** both `apiBase` forms give the right host and prefix; a trailing slash gives no `//`; every null condition; a key of another project is null; `email` `a+b@example.test` is the route username and appears in no `env` or `vars`; the declaration parses with `PodAccessSchema`; worker test: a Jira run's Secret and env hold the placeholder and `JIRA_API_BASE`, never the email or token.
- [ ] **Step 2: Run by name.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Write the spec** (`kind: 'board'`, two cases `method: 'token'`: site form and `api.atlassian.com` form): `ticket_read` (v2), `comments_read`, `comment_post` (plain-text body), `other_ticket_gets_no_credential` (same project, other key the fake would serve, expect `401`); `extra`: the v3 read, comments and comment so all routes are used.
- [ ] **Step 5: Run `GATE_ONLY=jira-tracker` until `ok`; commit** `feat(plugin-jira-tracker): a run reads and comments on its Jira issue`.

---

### Task 10: claude-agent: gate spec with the real CLI

**Files:**
- Create: `plugins/claude-agent/gate/spec.ts`; modify `package.json`, `tsconfig.json`
- Modify: `scripts/broker-gate/{pod,main}.ts`, `scripts/smoke-broker.sh`
- Modify only if the gate shows a fault: `images/runner/entrypoint.sh`, `plugins/claude-agent/runner/*`, `plugins/claude-agent/src/pod-access.ts` (each with a failing test first)

**Interfaces:**
- Produces: agent cases run `buildRunJob` pods with the real `commands.sh` and `prepare.sh`: phase `start`, then phase `resume` (`resume: true`, new placeholders, same `/workspace` directory). The gate waits for `agentdesk: state done declared`, then `docker stop`. The pod gets `AGENTDESK_GUARD_RESOLVE={"*":["93.184.216.34"]}` (the endpoint guard's existing test seam), because fake custom hosts resolve to loopback. Command keys: `sign_in_and_turn` passes on the `done` line in `start`; `tool_call` on the model fake receiving the tool result `status recorded: done`; `resume_turn` on the `done` line in `resume`.

- [ ] **Step 1: Write failing cases** in `broker-gate-hosts.test.ts`: a `chunks` response arrives as separate chunks of `text/event-stream`; `smoke-broker.test.ts`: the script runs a `resume` phase with the same workspace mount.
- [ ] **Step 2: Run by name.** Expected: FAIL.
- [ ] **Step 3: Implement the two-phase run.**
- [ ] **Step 4: Write the spec:** cases `api_key` and `oauth_token`, plus `api_key` with `baseUrl: 'https://llm.gate.test/anthropic'`. Fake `POST /v1/messages` streams SSE: turn one a `tool_use` of `Bash` running `agentdesk-status done "gate ok"`, turn two plain text and `end_turn`; correct auth slot per credential type, else verdict `missing`. `plugin_install`: a public git marketplace repo `acme/plugins`, a seeded `.claude/settings.json` enabling one plugin, expect `agentdesk: plugin installed`.
- [ ] **Step 5: Run `GATE_ONLY=claude-agent` until `ok`.** Likely faults and their fix: a CA variable the CLI reads that the entrypoint does not export; a saved first-pod placeholder after resume; a `//` from a base URL with a path. Every other endpoint the CLI calls on the model host gets its own handler.
- [ ] **Step 6: Commit** `test(plugin-claude-agent): the real CLI signs in, works and resumes through the broker`.

---

### Task 11: codex-agent and opencode-agent: key cases

**Files:**
- Create: `plugins/{codex-agent,opencode-agent}/gate/spec.ts`; modify their `package.json`, `tsconfig.json`
- Modify only if the gate shows a fault: their `runner/*` or `src/pod-access.ts`, `images/runner/entrypoint.sh`

**Interfaces:**
- Consumes: the agent phases of Task 10.
- Produces: Codex case `api_key` (`api.openai.com`, Responses API stream). OpenCode cases `api_key` (`baseUrl: 'https://llm.gate.test/v1'`, chat completions stream) and an `EmptyGateCase` `none` (the gate asserts the compiled grant is empty and the built pod env holds no key).

- [ ] **Step 1: Write the two specs** with scripted two-turn streams as Task 10, each in its own API's format. Auth: `authorization: Bearer`.
- [ ] **Step 2: Run `GATE_ONLY=codex-agent`, then `GATE_ONLY=opencode-agent`.** Expected first: findings. An `upgrade` refusal means the CLI needs WebSocket: configure the CLI to use HTTP streaming in the plugin's managed config; if it cannot, stop and ask (the broker refuses `Upgrade` by design).
- [ ] **Step 3: Fix each fault with a failing test in the owning package; run until both are `ok`.**
- [ ] **Step 4: Commit** `test(plugins): Codex and OpenCode keys work through the broker`.

---

### Task 12: plugin-sdk: sign-in file shapes

**Source:** broker plan Task 61. Read it and apply it as written, with these changes: its `package.json` story and web fixtures are already on main; `CONTRACT_VERSION` moves from `2.9.0` to `2.10.0`; `compileGrant` keeps Task 8's `vars`.

- [ ] Follow Task 61's steps. Commit `feat(plugin-sdk): sign-in file flags, env templates and answer routes`.

---

### Task 13: core: templates and answer routes in the broker

**Source:** broker plan Task 72, as written. Added: in `scripts/broker-gate/check.ts`, an answer route counts as used when `brokerLog` has a line with its route index and status 200; no upstream request is expected.

- [ ] **Step 1:** Add to `broker-gate-check.test.ts`: an unused answer route is `route_unused`; one logged with its index is not. Run by name (FAIL).
- [ ] **Step 2:** Follow Task 72's steps, then make the new case pass.
- [ ] **Step 3:** Commit `feat(core): broker env templates and answer routes`.

---

### Task 14: core: `SecretStore.replaceIfVersion`

**Source:** broker plan Task 62, as written.

- [ ] Follow its steps. Commit `feat(core): compare-and-swap secret replace`.

---

### Task 15: codex-agent: sign-in file through the broker

**Source:** broker plan Task 63, as written.
**Files added:** `plugins/codex-agent/gate/spec.ts`.

- [ ] **Step 1:** Follow Task 63's steps.
- [ ] **Step 2:** Add gate case `auth_json` with an invented `auth.json`: all three agent commands plus `refresh_answered` (the CLI refreshes, gets the answer route's body, and the next model call carries the real access token). The sign-in and model hosts and paths are what the pinned CLI really calls (expected `auth.openai.com` `/oauth/token` and `chatgpt.com`; not verified).
- [ ] **Step 3:** Run `GATE_ONLY=codex-agent`. If the CLI refuses the plain placeholder because it parses a JWT, the template gives it an unsigned JWT whose claims are the stored non-secret claims and whose signature part is the placeholder; the broker still swaps only the exact string it issued. Test that no stored token is in the template.
- [ ] **Step 4:** Only when the case is `ok`, set `brokerVerified: true` and update `contract.test.ts`.
- [ ] **Step 5:** Commit `feat(plugin-codex-agent): sign-in file through the broker`.

---

### Task 16: opencode-agent: credentials file through the broker

**Source:** broker plan Task 64, as written, with one route set per provider the file names (spec "Agents, sign-in files").
**Files added:** `plugins/opencode-agent/gate/spec.ts`.

- [ ] **Step 1:** Follow Task 64's steps, with a case for a file naming two providers: two credentials, two host route sets, no refresh token anywhere.
- [ ] **Step 2:** Add gate case `auth_json` as in Task 15; run until `ok`; only then set `brokerVerified: true`.
- [ ] **Step 3:** Commit `feat(plugin-opencode-agent): credentials file through the broker`.

---

### Task 17: worker: sign-in refresh, placeholders in the pod and the refusal

**Source:** broker plan Tasks 65 and 66, as written. `refusesUnverifiedSignIn` already exists in `packages/core/src/config.ts`. Ignore their dependency on secret modes.

- [ ] **Step 1:** Follow Task 65's steps; commit `feat(worker): agent sign-in refresh with compare-and-swap`.
- [ ] **Step 2:** Follow Task 66's steps; commit `feat(worker): agent sign-in files through the broker`.

---

### Task 18: api and web: refused sign-in types

**Source:** broker plan Tasks 67 and 69, as written. `AgentPane`, `SecretField` and `AgentRow` already take `runsRefused`. Permissions and routes unchanged; Task 67 adds its own tenant and access cases only if `plugins.int.test.ts` lacks them.

- [ ] **Step 1:** Follow Task 67's steps.
- [ ] **Step 2:** Follow Task 69's steps, including its mock e2e cases run with `-g`.
- [ ] **Step 3:** Commit per source task.

---

### Task 19: every plugin must have a spec

**Files:**
- Create: `scripts/broker-gate-coverage.test.ts`
- Create: `plugins/{fake-scm,github-login,gitlab-login,google-login,keycloak-login,oidc-login}/gate/spec.ts`; modify their `package.json`, `tsconfig.json`
- Modify: `packages/core/test/broker/builtin-routes.test.ts`, `scripts/broker-gate/main.ts`

**Interfaces:**
- Produces: login specs `{ kind: 'login' }`; fake-scm `{ kind: 'dev', coveredBy: 'apps/web/e2e/local/run-credential-broker.spec.ts' }`. `main.ts` gives a `login` spec one check: no variable, route or file reaches a pod from that package.

- [ ] **Step 1: Write the failing tests.** For every folder under `plugins/` and every package in the three `BUILTIN_*` lists: a `gate/spec.ts` exists; a manifest offering `code` or `board`, or an agent package, is not `login` or `dev`; every agent `credentialTypes[].type` and every provider `connect[].id` has a case with that `method` (`fake-scm` alone may be `dev` and has no cases); `plugin_install` is present when `runner.json` names `pluginsInstall`; `refresh_answered` for each `auth_json` case; `coveredBy` names an existing file; no `GateHost` handler returns a value for `GET /gate-unknown-path` (no catch-all). In `builtin-routes.test.ts`, replace Task 1's inline list: compile every spec case's real `podAccess` and assert each path template of each route matches a request built from it.
- [ ] **Step 2: Run by name.** Expected: FAIL on the missing specs.
- [ ] **Step 3: Add the six specs.**
- [ ] **Step 4: Run by name (PASS), then the whole gate `bash scripts/smoke-broker.sh`.** Expected: `smoke(broker): ok`.
- [ ] **Step 5: Commit** `test(scripts): every shipped plugin needs a broker gate spec`.

---

### Task 20: docs and final check

**Files:**
- Modify: `docs/adr/0105-provider-plugins-and-connections.md`, `0107-run-sandbox-and-secrets.md`, `0111-agents-models-prompts-usage.md`

- [ ] **Step 1:** Rewrite in place against the merged code, never citing specs or plans; update `Last verified`. 0105: Jira pod access, `vars`, `help`, the duty to ship a gate spec. 0107: GitHub and GitLab routes, GraphQL not limited to one repository (#638), sign-in files, gaps now closed (`gh pr create/edit`, sign-in files), the gate in CI and release, what it cannot prove (spec list). 0111: sign-in files, `brokerVerified`, refresh, production refusal.
- [ ] **Step 2:** Run `bash scripts/smoke-broker.sh`, `pnpm typecheck` and the changed test cases by name. Report real results.
- [ ] **Step 3:** Commit `docs: broker pod access for every plugin and the broker gate`. Open the PR with the `create-pr` skill: list the agent calls, note that it closes #605, keeps #638 open, changes CI (waits for a human) and exceeds the size guide.
