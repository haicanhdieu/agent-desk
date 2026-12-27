<!-- dev-plan: kind=plan id=run-network-access rev=2 hash=fda451970c19 spec=docs/superpowers/specs/2026-12-27-run-network-access-design.md spec-hash=679448954bb0 -->
# Run Network Access Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each runner gets a Network access setting (None, Limited, Full) that a gateway in the run's own pod enforces, and people see which sites were blocked.

**Architecture:** One rule parser in `packages/contracts` serves the form, the API and the gateway. At None and Limited the worker writes the policy into the Job Secret and builds a locked pod: a `gateway` sidecar beside `setup` and `agent`, which run in their own user and network namespace whose only way out is the gateway's Unix socket. The worker follows the gateway's log into `run_blocked_sites`. Full keeps today's pod byte for byte.

**Tech Stack:** Zod contracts, Drizzle, NestJS, Temporal, `@kubernetes/client-node`, Node `http`/`http2`/`tls`, `@peculiar/x509` (existing), Vite (existing), Perl and util-linux from the runner base image, React, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-27-run-network-access-design.md`. Read it with this plan: rules (BR-n), tests (T-n), e2e cases (TC-n.m) and all copy are used from it by id and are not repeated here. Issue #697 holds the package manager list.

## Global Constraints

- No new dependency, library, service, image or setting. The gateway image is `RUNNER_IMAGE`.
- Rules: at most 500 per runner, 1,000 characters per line. Ports 80 and 443 only; an always-reachable host keeps its declared port.
- A None or Limited run never starts open. Anything that fails (room, relay, gateway, unsupported cluster) ends the start with `the network limit could not be set up`.
- Full takes today's path: no gateway, no lock, no named seccomp profile, no `network-policy` key.
- Rules reach the pod only as a mounted file, never in a command, env value or Job spec. Logs name a host only, never a path, query or header.
- The gateway CA key, the broker proxy key and the policy are mounted only in the `gateway` container. The CA is valid 30 days.
- The broker does not change. `packages/core/src/gateway` does not import `packages/core/src/broker/route-match.ts`.
- Kubernetes 1.34+ and cgroup v2 for locked pods; the seccomp profile name is the constant `agentdesk/room.json`.
- Provider-neutral names. Tenant from the session; every query through `withOrg` plus `project_id`. No permission or role changes.
- UI: design tokens only, copy from the spec's Copy table word for word.
- Never edit an applied migration. No `any`, no unexplained `!` or cast.
- **Tests by case only; paste this into every subagent prompt:** never run a whole suite, package, folder or file. `pnpm --filter <pkg> exec vitest run <file> -t "<case>"`, `pnpm --filter @agentdesk/web exec playwright test <spec> -g "<case>"`, and for `scripts/`: `pnpm exec vitest run --root scripts <file> -t "<case>"`.
- Before each commit: `devbox run fix` until `fix: clean.`, then `pnpm typecheck` for the touched packages. Conventional Commits with the package as scope. PR label `review:sensitive` and a high-effort security review.

### Permissions and tenant data

| Surface | Permission, level | Tenant data |
| --- | --- | --- |
| `PUT /api/runners/:runnerId/network-access` | `setup:update` any, project | the runner's setting, one audit row |
| `GET /api/runners/:runnerId`, `GET /api/projects/:projectId/runners` | `setup:read` any, project | the setting |
| `GET /api/runs/:runId/blocked-sites` | `run:read`, project | the run's blocked sites |
| `GET /api/runs/:runId`, `GET /api/projects/:projectId/runs/:number`, run stream | `run:read`, project | the count |
| Start activities, gateway log follower | worker, `withOrg` + `project_id` from the run or setup test row | setting, blocked sites |
| Network access tab / Blocked sites section | `setup:read` (edit: `setup:update`) / `run:read` | as above |

### Shared names

Several tasks are built in parallel against these. They are fixed.

| Name | Value |
| --- | --- |
| Containers | `gateway`, `fetch-tools`, `setup`, `agent` |
| Secret key | `network-policy` (JSON of `NetworkPolicy`, Task 6) |
| Shared volume `gateway-shared` (emptyDir) | `/run/agentdesk-gateway`, read-write in `gateway`, read-only elsewhere. Holds `proxy.sock`, `ca.crt`, `ca-bundle.crt` |
| Private volume `gateway-state` (emptyDir, `medium: Memory`) | `/run/gateway-state`, only in `gateway`. Holds the CA key and certificate |
| Policy and broker CA mounts, only in `gateway` | `/etc/agentdesk-gateway/policy.json`, `/etc/agentdesk-gateway/broker-ca.crt` |
| Gateway env | `GATEWAY_POLICY_FILE`, `GATEWAY_SHARED_DIR`, `GATEWAY_STATE_DIR`, `GATEWAY_BROKER_URL` (`secretKeyRef` to `broker-proxy-url`), `GATEWAY_BROKER_CA_FILE`, `GATEWAY_ALLOW_CIDRS` |
| Gateway command | `node /usr/local/lib/agentdesk/gateway.mjs`; startup probe: the same with `--probe` |
| Room command | `/usr/local/bin/room.sh <the container's command today>`, env `AGENTDESK_LOCKED=1` |
| Fetched tools volume `tools-cache` (emptyDir) | `/run/agentdesk-tools`; `fetch-tools` runs `node /usr/local/lib/agentdesk/install-tools.mjs --fetch /run/agentdesk-tools`, and `setup`/`agent` get `AGENTDESK_TOOLS_LOCAL_DIR=/run/agentdesk-tools` |
| Room ports | `127.0.0.1:3130` (proxy variables), `3132` (caught TCP and DNS) |
| Exit code of a room failure | `84` |
| Blocked line on the gateway's log | `{"blocked":{"host":"<host>","kind":"site"\|"path"}}` |
| Reason text | `the network limit could not be set up` |
| Failure type | `NetworkLimitRefused` (would repeat, not retried) |

**Socket protocol** (proven in spike 4). Everything on the socket is HTTP/1.1 to the gateway:
- `CONNECT <name>:<port>` or an absolute-form request: a tool that uses the proxy variables.
- `CONNECT <ip>:<port>` with `X-Room: tcp`: a caught connection. The IP is a made-up one, and the gateway knows its name.
- `CONNECT <ip>:53` with `X-Room: udp`, then frames of a 2-byte length plus a DNS message, both ways. Any other UDP port is closed.
- After `CONNECT` the gateway reads the first byte: `0x16` is TLS, an HTTP method is plain HTTP, anything else is closed.

## Review Focus

- A person pastes rules with Windows line endings, tabs or trailing spaces: each line is trimmed and accepted, and line numbers stay right. Test in Task 2.
- A model answer streams for many minutes with pauses: the gateway passes each piece at once and does not cut a stream that is still open upstream within `BrokerLimits`. Test in Task 7.
- A push sends a pack of hundreds of MB: the gateway streams it with backpressure and never holds it in memory. Test in Task 7.
- The gateway restarts while the agent holds an address it made up before: the call is refused at once, and the next lookup works. Test in Task 7.
- Someone opens `?page=99` on a run with 3 blocked sites, or the page number is junk: they see page 1 or the last page, never an empty section or an error. Test in Task 22.

## Needs approval

- Dependencies: none.
- `coverage-thresholds.json`: a group for `packages/core/src/gateway/**` at 90 lines and 85 branches. **Approved by the human in writing** ("Yes, use 90% for the guard too"). Task 7 adds it. The human still confirms the change to this file when it is made, so the PR does not merge without that.

## Agent calls made in this plan

- Agent call: the runner setting is wired in the API (Task 19) only after the worker and image can lock a pod. Reason: every merge to `main` is published, and a saved None that nothing enforces would run open.
- Agent call: path decoding (`decodePath`) lives in contracts beside the rule parser. Reason: contracts cannot import core, and one decoder must judge rules and requests.
- Agent call: of two rules that differ only in host case the first place is kept, in lower case (spec Q4). Reason: host case has no meaning.
- Agent call: a trailing `/` is part of the path, so `/status` does not allow `/status/`. Reason: the spec says "that exact path".
- Agent call: a blocked site is `path` when some policy entry covers its host and port for some paths, else `site`. Reason: this is what "some paths" says.
- Agent call: TC-14.2 uses the dev fake host `localhost:3443`. TC-21.x and TC-26.x use `gw.e2e.test`, which the broker (and, for a setup test, the fake pod's gateway) dials to the dev Gateway host on `localhost:3444`, in `KUBE_MODE=fake` only. Reason: the cases name `gw.e2e.test`, and it has no DNS record.
- Agent call: local e2e project helpers save the project's runner at Full unless a spec opts out. Reason: it covers every existing spec in one file.
- Agent call: a locked fake pod gets no `AGENTDESK_BROKER_HOSTS`, so every call goes to the fake gateway. Reason: this answers spec Q1 and Q2 with the existing `broker-calls` seam.
- Agent call: a reopened run and a used-up requeue show the same "Resume failed: ..." words (spec Q3). Reason: the existing banner covers both.
- Agent call: a second mock spec file per topic (`runners-network.spec.ts`, `run-blocked-sites.spec.ts`). Reason: `runners.spec.ts` and `run.spec.ts` are over 1,200 lines.

## Spec gaps

Files the work needs that the spec's folder tree does not list. Each has one owner task.

| File | Why | Task |
| --- | --- | --- |
| `apps/web/src/components/RunnerDialog.module.css`, `apps/web/src/features/runs/{map,pending,transcript,useRunEvents}.ts`, `apps/web/src/mocks/transcript.ts`, `apps/web/src/screens/DeskRunners.module.css` | printed by `next-stories.mjs files` | 1 |
| `packages/contracts/src/index.ts`, `packages/core/src/runners/index.ts` | barrels | 2, 8 |
| `packages/contracts/src/schemas/{runners,runs,events}.test.ts`, `apps/web/src/features/chrome/useShellData.test.tsx`, `apps/web/src/features/runs/phoneRun.route.test.tsx`, `apps/web/src/mocks/msw/live.ts` | typed fixtures of DTOs that get a required field | 4 |
| `apps/worker/test/helpers/activity-deps.ts` | implements `KubeGateway` | 9 |
| `plugins/fake-scm/src/{dev,pod-access}.ts` | the fake code host has no GraphQL route (TC-14.4) | 11 |
| `coverage-thresholds.json` | the approved coverage group of the gateway | 7 |
| `images/runner/test/attach-scripts.test.ts` | asserts the attach scripts | 12 |
| `apps/worker/test/fixtures/run-network-refused-history.json` | the refused resume history the spec asks for | 17 |
| `images/runner/test/dockerfile.test.ts` | asserts the `COPY` lines | 18 |
| `scripts/smoke-broker.test.ts`, `scripts/broker-gate-pod.test.ts` | assert the gate's arguments and pod env | 25 |
| `docs/runbooks/README.md` | lists every runbook | 25 |

---

<!-- dev-plan:graph:begin -->
## Task graph

Generated by `dev-plan.mjs graph --write` from each task's **Depends on:** line. Do not edit it by hand.
Tasks in the same wave touch no common file and can be built in parallel; a task starts when everything it depends on is merged.

| Wave | Task | Depends on |
| ---- | ---- | ---------- |
| 1 | Task 1: Promote next stories | none |
| 1 | Task 2: Rule parser, limits, package list and setting types | none |
| 1 | Task 3: Columns, table and migrations | none |
| 1 | Task 9: KubeGateway: dry run and lock states | none |
| 1 | Task 12: The room, the relay and the terminal's way in | none |
| 2 | Task 4: DTO fields, routes and the web mock server | Task 2, Task 3 |
| 2 | Task 5: Audit entry of a network change | Task 1 |
| 2 | Task 6: Gateway policy and path matching | Task 2 |
| 2 | Task 10: The locked pod's Job spec | Task 9 |
| 2 | Task 13: Entrypoint start order and the fetch-only tool step | Task 12 |
| 2 | Task 14: Worker: start limit, blocked sites and shared pieces | Task 2, Task 3, Task 9 |
| 3 | Task 7: Gateway process | Task 6 |
| 3 | Task 8: Policy of a run and of a setup test | Task 2, Task 3, Task 6 |
| 3 | Task 17: Workflow: the network reason | Task 14 |
| 3 | Task 20: API: blocked sites of a run | Task 4 |
| 3 | Task 21: Web: the Network access tab | Task 1, Task 4 |
| 3 | Task 22: Web: blocked sites and the network reasons | Task 1, Task 4 |
| 4 | Task 11: Local cluster runs the real gateway | Task 7, Task 10 |
| 4 | Task 15: Runs start with their runner's setting | Task 8, Task 10, Task 14 |
| 4 | Task 16: Setup tests start with their runner's setting | Task 8, Task 10, Task 14 |
| 4 | Task 18: The gateway in the runner image | Task 7, Task 12 |
| 4 | Task 23: Mock e2e: the runner setting | Task 21 |
| 4 | Task 24: Mock e2e: run page, setup test and audit | Task 5, Task 22 |
| 5 | Task 19: API: read, save and audit the setting | Task 4, Task 5, Task 13, Task 15, Task 16, Task 18 |
| 5 | Task 25: The built image proves the lock | Task 13, Task 15, Task 16, Task 18, Task 20 |
| 6 | Task 26: Local e2e: what a run reaches, and who may change it | Task 11, Task 19, Task 20, Task 21, Task 22 |
| 7 | Task 27: Local e2e: setup tests, live list and new pods | Task 17, Task 26 |

```mermaid
graph LR
  T1["1: Promote next stories"]
  T2["2: Rule parser, limits, package list and setting types"]
  T3["3: Columns, table and migrations"]
  T4["4: DTO fields, routes and the web mock server"]
  T5["5: Audit entry of a network change"]
  T6["6: Gateway policy and path matching"]
  T7["7: Gateway process"]
  T8["8: Policy of a run and of a setup test"]
  T9["9: KubeGateway: dry run and lock states"]
  T10["10: The locked pod's Job spec"]
  T11["11: Local cluster runs the real gateway"]
  T12["12: The room, the relay and the terminal's way in"]
  T13["13: Entrypoint start order and the fetch-only tool step"]
  T14["14: Worker: start limit, blocked sites and shared pieces"]
  T15["15: Runs start with their runner's setting"]
  T16["16: Setup tests start with their runner's setting"]
  T17["17: Workflow: the network reason"]
  T18["18: The gateway in the runner image"]
  T19["19: API: read, save and audit the setting"]
  T20["20: API: blocked sites of a run"]
  T21["21: Web: the Network access tab"]
  T22["22: Web: blocked sites and the network reasons"]
  T23["23: Mock e2e: the runner setting"]
  T24["24: Mock e2e: run page, setup test and audit"]
  T25["25: The built image proves the lock"]
  T26["26: Local e2e: what a run reaches, and who may change it"]
  T27["27: Local e2e: setup tests, live list and new pods"]
  T2 --> T4
  T3 --> T4
  T1 --> T5
  T2 --> T6
  T6 --> T7
  T2 --> T8
  T3 --> T8
  T6 --> T8
  T9 --> T10
  T7 --> T11
  T10 --> T11
  T12 --> T13
  T2 --> T14
  T3 --> T14
  T9 --> T14
  T8 --> T15
  T10 --> T15
  T14 --> T15
  T8 --> T16
  T10 --> T16
  T14 --> T16
  T14 --> T17
  T7 --> T18
  T12 --> T18
  T4 --> T19
  T5 --> T19
  T13 --> T19
  T15 --> T19
  T16 --> T19
  T18 --> T19
  T4 --> T20
  T1 --> T21
  T4 --> T21
  T1 --> T22
  T4 --> T22
  T21 --> T23
  T5 --> T24
  T22 --> T24
  T13 --> T25
  T15 --> T25
  T16 --> T25
  T18 --> T25
  T20 --> T25
  T11 --> T26
  T19 --> T26
  T20 --> T26
  T21 --> T26
  T22 --> T26
  T17 --> T27
  T26 --> T27
```
<!-- dev-plan:graph:end -->

### Task 1: Promote next stories

**Depends on:** none

**Files:**

- Modify: `apps/web/src/components/AuditRow.stories.tsx`
- Create: `apps/web/src/components/PackageManagerListDialog.module.css`
- Create: `apps/web/src/components/PackageManagerListDialog.stories.tsx`
- Create: `apps/web/src/components/PackageManagerListDialog.tsx`
- Create: `apps/web/src/components/RunBlockedSites.module.css`
- Create: `apps/web/src/components/RunBlockedSites.stories.tsx`
- Create: `apps/web/src/components/RunBlockedSites.tsx`
- Modify: `apps/web/src/components/RunnerDialog.module.css`
- Modify: `apps/web/src/components/RunnerDialog.stories.tsx`
- Modify: `apps/web/src/components/RunnerDialog.tsx`
- Create: `apps/web/src/components/RunnerNetworkFields.module.css`
- Create: `apps/web/src/components/RunnerNetworkFields.stories.tsx`
- Create: `apps/web/src/components/RunnerNetworkFields.tsx`
- Modify: `apps/web/src/components/index.ts`
- Modify: `apps/web/src/features/runs/applyEvents.ts`
- Modify: `apps/web/src/features/runs/detail.map.ts`
- Modify: `apps/web/src/features/runs/map.ts`
- Modify: `apps/web/src/features/runs/pending.ts`
- Modify: `apps/web/src/features/runs/queries.ts`
- Modify: `apps/web/src/features/runs/transcript.ts`
- Modify: `apps/web/src/features/runs/useRunEvents.ts`
- Modify: `apps/web/src/mocks/index.ts`
- Modify: `apps/web/src/mocks/runDetail.tsx`
- Modify: `apps/web/src/mocks/runners.ts`
- Modify: `apps/web/src/mocks/transcript.ts`
- Modify: `apps/web/src/mocks/types.ts`
- Create: `apps/web/src/screens/DeskRunnerNetwork.tsx`
- Modify: `apps/web/src/screens/DeskRunners.module.css`
- Modify: `apps/web/src/screens/DeskRunners.tsx`
- Modify: `apps/web/src/screens/RunDetail.tsx`
- Modify: `apps/web/src/screens/RunSidePanel.tsx`
- Modify: `apps/web/src/screens/desk.stories.tsx`
- Modify: `apps/web/src/screens/index.ts`
- Modify: `apps/web/src/screens/runDetail.stories.tsx`
- Modify: `apps/web/src/screens/storyIds.ts`
- Delete: `apps/web/design/next-stories/run-network-access/`
- Modify: `apps/web/e2e/mock/runners.spec.ts`
- Test: `apps/web/src/screens/deskRunners.test.tsx`
- Test: `apps/web/src/components/RunnerDialog.test.tsx`

The list is the output of `next-stories.mjs files run-network-access`, plus the last three: tests that the promoted fourth tab and the new Duplicate sentence break.

**This is a blocker from the spec ("Blocker: stories first"), not an ordering preference.** Every task that implements or wires this UI (5, 21, 22) depends on it. No later task writes these stories again.

**Interfaces:**

- Consumes: nothing.
- Produces:
  - `RunnerNetworkFields { value: NetworkDraft; onChange; readOnly?; disabled?; ruleError?; onViewList }`, `NetworkDraft { level: 'none' | 'limited' | 'full'; rules: string; packageManagers: boolean }`
  - `PackageManagerListDialog { groups: PackageManagerGroup[]; onClose }`, `PackageManagerGroup { name: string; sites: string[] }`
  - `RunBlockedSites { count; state: loading | error { requestId? } | ready { sites: BlockedSiteView[] }; onRetry?; pagination; defaultOpen? }`, `BlockedSiteView { host: string; kind: 'host' | 'path' }`
  - `DeskRunnerNetworkProps { value; draft?; readOnly?; saving?; ruleError?; saveError?: { title; requestId }; packageManagers; onSave? }`
  - `DeskRunners` gains `network?: DeskRunnerNetworkProps` and the tab value `'network'`; `RunDetail` and `RunSidePanel` gain `blockedSites?: RunBlockedSitesProps`.
  - Fixtures in `@/mocks`: `networkDrafts`, `packageManagerGroups`, `blockedSites`, `runnerAuditRows.networkChanged`.

- [x] **Step 1:** Run `node .agent/skills/dev-plan/scripts/next-stories.mjs promote run-network-access`. Never copy or retype a next file by hand.
- [x] **Step 2:** If it prints `CONFLICT=` lines, resolve the markers in those files only, then run the same command with `promote run-network-access --finish`.
- [x] **Step 3:** `git status --short` lists only the files above. The `features/runs` files differ from the product only in import paths, so they may come back unchanged; that is fine.
- [x] **Step 4:** Update the tests for what the stories changed, and nothing else: the "BR-5: the open runner has ..." case of `deskRunners.test.tsx` and TC-5.1 and TC-5.2 of `runners.spec.ts` expect General, Environment, Network access, Setup script; a case that quotes the old Duplicate sentence takes the new one from the spec's Copy table. The tab stays empty until Task 21 passes `network`.
- [x] **Step 5:** Run `pnpm --filter @agentdesk/web exec vitest run src/screens/deskRunners.test.tsx -t "BR-5: the open runner has"`, `... src/components/RunnerDialog.test.tsx -t "<the Duplicate case>"`, `... src/screens/runDetail.test.tsx -t "the side panel has"`, then `vite build --mode mock` and `playwright test e2e/mock/runners.spec.ts -g "TC-5\.[12]"`. Expected: PASS. Open the promoted stories in Storybook: no `Next/` title is left and each renders. `pnpm --filter @agentdesk/web typecheck` passes.
- [x] **Step 6:** Commit `feat(web): promote the network access and blocked sites stories`.

### Task 2: Rule parser, limits, package list and setting types

**Depends on:** none

**Files:**

- Create: `packages/contracts/src/schemas/network-access.ts`
- Modify: `packages/contracts/src/index.ts`
- Test: `packages/contracts/src/schemas/network-access.test.ts`

**Interfaces:**

- Consumes: `pageOf` from `./page`.
- Produces:

```ts
export const NETWORK_RULES_MAX = 500;
export const NETWORK_RULE_MAX_CHARS = 1000;
export const NetworkLevel = z.enum(['none', 'limited', 'full']);
export type NetworkLevel = z.infer<typeof NetworkLevel>;
/** What is stored and returned: rules already normalised. */
export const RunnerNetworkAccess = z.strictObject({ level: NetworkLevel, allowedRules: z.array(z.string()), allowPackageManagers: z.boolean() });
/** Request: same shape; checks every line, then drops blank lines and duplicates. */
export const PutRunnerNetworkAccessRequest; // output type is RunnerNetworkAccess
export interface NetworkRule {
  host: string;            // lower case, without "*."
  subdomains: boolean;     // "*.host"
  path: null | { parts: readonly (readonly string[])[]; below: boolean; trailingSlash: boolean }; // a part ['*'] is one whole part
}
export type RuleProblem = 'scheme' | 'port' | 'ip' | 'bare_wildcard' | 'wildcard' | 'query' | 'other';
export function parseNetworkRule(line: string): { ok: true; text: string; rule: NetworkRule } | { ok: false; problem: RuleProblem };
/** Path of a request or rule, before any "?". Splits at "/", then each part at "%2F", decodes once. Null: it can be read two ways. */
export function decodePath(path: string): { parts: string[][]; trailingSlash: boolean } | null;
export const BlockedSite = z.object({ host: z.string().min(1).max(253), kind: z.enum(['site', 'path']) });
export const BlockedSitePage = pageOf(BlockedSite);
export const PACKAGE_MANAGER_GROUPS: readonly { name: string; sites: readonly string[] }[];
export const PACKAGE_MANAGER_SITES: readonly string[]; // all groups, flat, in order
```

- [x] **Step 1: Write the failing tests** in `network-access.test.ts` (T-1, T-4, `decodePath` table of T-3):

```ts
const put = (allowedRules: string[]) =>
  PutRunnerNetworkAccessRequest.safeParse({ level: 'limited', allowedRules, allowPackageManagers: true });
const issue = (rules: string[]) => put(rules).error?.issues.map((i) => ({ path: i.path, message: i.message }));

it.each([
  ['*', 'Name a site, or choose Full.'],
  ['api.*.example.com', 'Use * only as the first part of a domain or as a whole part of a path.'],
  ['api-*.example.com', 'Use * only as the first part of a domain or as a whole part of a path.'],
  ['example.com/my-*', 'Use * only as the first part of a domain or as a whole part of a path.'],
  ['https://example.com', 'Leave out https://.'],
  ['example.com:8443', 'Leave out the port.'],
  ['10.0.0.1', 'Use a domain name, not an IP address.'],
  ['[::1]', 'Use a domain name, not an IP address.'],
  ['example.com/a?x=1', 'Leave out everything from ? or #.'],
  ['example.com/a#top', 'Leave out everything from ? or #.'],
  ...['localhost', '*.com', 'example.123', 'bücher.example', 'example.com/a/../b', 'example.com//a', 'example.com/%zz',
      'example.com/ü', 'a b.example.com', '-a.example.com', 'example.com/$(id)\u0007', `${'a'.repeat(64)}.example.com`]
    .map((r) => [r, 'Use a domain, with an optional path.']),
])('names line 3: %s', (line, ending) => {
  expect(issue(['example.com', '', line])).toEqual([
    { path: ['allowedRules', 2], message: `Line 3: "${line}" is not a valid rule. ${ending}` },
  ]);
});
it('keeps each rule once and drops blank lines, first place wins, host in lower case', () => {
  expect(put(['EXAMPLE.com', '', 'example.com', 'docs.example.com', '   ', 'example.com/Docs', 'example.com/docs']).data?.allowedRules)
    .toEqual(['example.com', 'docs.example.com', 'example.com/Docs', 'example.com/docs']);
});
it('trims carriage returns, tabs and spaces of a pasted list', () => { // Review Focus
  expect(put(['example.com\r', '\tdocs.example.com ', '\r']).data?.allowedRules).toEqual(['example.com', 'docs.example.com']);
});
it('accepts 500 rules and refuses 501', () => {
  const n = (c: number) => Array.from({ length: c }, (_, i) => `s${i + 1}.example.com`);
  expect(put(n(500)).success).toBe(true);
  expect(issue(n(501))).toEqual([{ path: ['allowedRules'], message: 'Use 500 rules or fewer.' }]);
  expect(put([...n(500), 's1.example.com', '']).success).toBe(true); // counted after duplicates and blanks
});
it('accepts 1,000 characters and refuses 1,001', () => {
  const line = (n: number) => `example.com/${'a'.repeat(n - 12)}`;
  expect(put([line(1000)]).success).toBe(true);
  expect(issue(['example.com', 'docs.example.com', line(1001)])).toEqual([
    { path: ['allowedRules', 2], message: 'Line 3 is longer than 1,000 characters.' },
  ]);
});
it('checks rules at every level', () => {
  expect(PutRunnerNetworkAccessRequest.safeParse({ level: 'none', allowedRules: ['*'], allowPackageManagers: true }).success).toBe(false);
});
it.each(['example.com', '*.example.com', 'xn--bcher-kva.example', 'example.com/status', 'example.com/my-team/*',
  'api.example.com/repos/*/issues', '*.example.com/docs/*'])('accepts %s unchanged', (r) => {
  expect(put([r]).data?.allowedRules).toEqual([r]);
});
it.each(['/a/../b', '/%2e%2e/b', '/%252e%252e/b', '/..%2fb', '/..%5cb', '/..;/b', '//b', '/a%00', '/%zz', '/a\\b', '/a%2F%2Fb', 'a'])(
  'refuses a path that can be read two ways: %s', (p) => expect(decodePath(p)).toBeNull());
it('keeps an encoded slash inside its part', () => {
  expect(decodePath('/scm/dev%2Fdemo/info')).toEqual({ parts: [['scm'], ['dev', 'demo'], ['info']], trailingSlash: false });
  expect(decodePath('/')).toEqual({ parts: [], trailingSlash: false });
  expect(decodePath('/status/')).toEqual({ parts: [['status']], trailingSlash: true });
});
it('has the package list of issue #697 and every entry is a rule', () => {
  expect([PACKAGE_MANAGER_GROUPS.length, PACKAGE_MANAGER_SITES.length]).toEqual([17, 204]);
  expect(PACKAGE_MANAGER_GROUPS[0]?.name).toBe('Anthropic');
  expect(PACKAGE_MANAGER_SITES.at(-1)).toBe('*.modelcontextprotocol.io');
  expect(PACKAGE_MANAGER_SITES).toContain('*.amazonaws.com');
  expect(new Set(PACKAGE_MANAGER_SITES).size).toBe(PACKAGE_MANAGER_SITES.length);
  for (const s of PACKAGE_MANAGER_SITES) expect(parseNetworkRule(s)).toMatchObject({ ok: true, text: s });
  expect(createHash('sha256').update(PACKAGE_MANAGER_SITES.join('\n')).digest('hex')).toBe(SNAPSHOT_SHA256);
});
```

- [x] **Step 2:** `pnpm --filter @agentdesk/contracts exec vitest run src/schemas/network-access.test.ts -t "names line 3"`. Expected: FAIL, module not found.
- [x] **Step 3: Implement.** Copy the list from issue #697, "Default allowed domains (package manager list)", with its group names: `gh issue view 697 --json body --jq .body`. Check the group names and order against `packageManagerGroups` in `apps/web/src/mocks/runners.ts` (or its next copy), and set `SNAPSHOT_SHA256` from the issue text, not from the constant. Order of checks for a line: trim, blank, length, scheme (`://`), `?` or `#`, bare `*`, IP, port, wildcard, the rest. A line reports its first problem, and the request reports the first bad line only. Host: at least two labels, each 1 to 63 of `[a-z0-9-]` with no hyphen at either end, at most 253 in all, last label not all digits. After one decode a part is refused when it is empty, `.` or `..`, or holds a control character, `\`, `;`, `#`, `?` or `%`. Export the file from `src/index.ts`.
- [x] **Step 4:** Run each `it` title above with `-t`. Expected: PASS.
- [x] **Step 5:** Commit `feat(contracts): add the network access rule parser and package list`.

### Task 3: Columns, table and migrations

**Depends on:** none

**Files:**

- Modify: `packages/db/src/schema/app.ts`
- Create: `packages/db/migrations/0101_runner_network_access.sql`
- Create: `packages/db/migrations/0102_run_blocked_sites.sql`
- Modify: `packages/db/migrations/meta/_journal.json`
- Create: `packages/db/migrations/meta/0101_snapshot.json`
- Create: `packages/db/migrations/meta/0102_snapshot.json`
- Modify: `packages/db/test/applied-migrations.sha256`
- Test: `packages/db/test/migrate.int.test.ts`
- Test: `packages/db/test/rls.int.test.ts`
- Test: `packages/db/test/tenant-isolation-catalog.int.test.ts`

**Interfaces:**

- Consumes: nothing.
- Produces (Drizzle names later tasks use):
  - `runners.networkLevel` (`text('network_level')`, not null, default `'full'`, check `runners_network_level_check`), `runners.allowedRules` (`text('allowed_rules').array()`, not null, default `{}`), `runners.allowPackageManagers` (boolean, not null, default true). Default `full` stays: only the new API writes `limited`.
  - `runs.blockedSiteCount` (integer, not null, default 0)
  - `runBlockedSites` = table `run_blocked_sites`: `orgId`, `projectId`, `runId` (FK `runs.id`, cascade), `host` (check 1 to 253 characters), `kind` (check `site`, `path`), `firstBlockedAt` (timestamptz, default `now()`); primary key `(run_id, host)`; indexes `run_blocked_sites_org_idx (org_id)` and `run_blocked_sites_list_idx (run_id, first_blocked_at, host)`; `orgPolicy()`.

- [x] **Step 1: Write the failing tests** (T-7 and the RLS cases):
  - `migrate.int.test.ts`, "0101 makes every existing runner Full": migrate to `0100`, insert one runner in each of two orgs, migrate on. Both rows are `{ network_level: 'full', allowed_rules: [], allow_package_managers: true }`; a third runner inserted afterwards without the new columns is the same; `network_level = 'open'` fails on `runners_network_level_check`.
  - `migrate.int.test.ts`, "0102 starts every run at no blocked sites": an existing run has `blocked_site_count = 0`; `run_blocked_sites` is empty; after inserting a row and deleting the run, the row is gone.
  - `rls.int.test.ts`, "run_blocked_sites does not leak between orgs": org B reads none of org A's rows, an insert under org B with org A's `org_id` is refused, and with no org context nothing is read.
  - `tenant-isolation-catalog.int.test.ts`: add `run_blocked_sites` to the catalog case (forced RLS, policy, `agentdesk_app` grants).
- [x] **Step 2:** `pnpm --filter @agentdesk/db exec vitest run test/migrate.int.test.ts -t "0101"`. Expected: FAIL.
- [x] **Step 3: Implement** the schema, then generate with the repo's drizzle script (`docs/conventions/database.md`). First check that `0101` and `0102` are still free. `0102` also needs `FORCE ROW LEVEL SECURITY` and the grants, written as the last table migration that added a tenant table does it. Add both hashes to `applied-migrations.sha256`.
- [x] **Step 4:** Run the four cases with `-t`. Expected: PASS.
- [x] **Step 5:** Commit `feat(db): add the runner network setting and the blocked sites table`.

### Task 4: DTO fields, routes and the web mock server

**Depends on:** Task 2, Task 3

**Files:**

- Modify: `packages/contracts/src/schemas/runners.ts`
- Modify: `packages/contracts/src/schemas/runs.ts`
- Modify: `packages/contracts/src/schemas/events.ts`
- Modify: `packages/contracts/src/routes.ts`
- Modify: `packages/contracts/src/route-access.ts`
- Modify: `apps/api/src/runners/runners.service.ts`
- Modify: `apps/api/src/runners/runners.controller.ts`
- Modify: `apps/api/src/runs/runs.service.ts`
- Modify: `apps/api/src/runs/runs.controller.ts`
- Modify: `apps/api/src/sse/sse.service.ts`
- Modify: `apps/web/src/mocks/dto/runners.ts`
- Modify: `apps/web/src/mocks/dto/runs.ts`
- Modify: `apps/web/src/mocks/msw/db.ts`
- Modify: `apps/web/src/mocks/msw/handlers.ts`
- Modify: `apps/web/src/mocks/msw/live.ts`
- Test: `packages/contracts/src/schemas/runners.test.ts`
- Test: `packages/contracts/src/schemas/runs.test.ts`
- Test: `packages/contracts/src/schemas/events.test.ts`
- Test: `apps/web/src/mocks/msw/contract.test.ts`
- Test: `apps/web/src/features/chrome/useShellData.test.tsx`
- Test: `apps/web/src/features/runs/phoneRun.route.test.tsx`

**Interfaces:**

- Consumes: Task 2 types; Task 3 columns.
- Produces:
  - `RunnerDto.networkAccess: RunnerNetworkAccess`; `RunDto.blockedSiteCount: number` (int, min 0), omitted from `RunListItem`; `RunStatusEvent.blockedSiteCount: number`.
  - `routes.runners.networkAccess`: `PUT /api/runners/:runnerId/network-access`, params `runnerParams`, body `PutRunnerNetworkAccessRequest`, response `RunnerDto`; access `project('setup:update', 'runnerId')`.
  - `routes.runs.blockedSites`: `GET /api/runs/:runId/blocked-sites`, query `PageQuery`, response `BlockedSitePage`; access `project('run:read', 'runId')`.
  - `RunnersService.putNetworkAccess(org: OrgContext, runnerId: string, body: RunnerNetworkAccess): Promise<RunnerDto>` and `RunsService.blockedSites(org: OrgContext, runId: string, q: PageQuery): Promise<Page<BlockedSite>>`, both throwing `NotImplementedException`. Task 19 replaces the first and Task 20 the second. Neither is left at the end.
  - `networkAccessOf(row: Pick<RunnerRow, 'networkLevel' | 'allowedRules' | 'allowPackageManagers'>): RunnerNetworkAccess`, exported from `runners.service.ts`.
  - MSW: `networkRunners = { none, limited, full, withPaths }` ids in `mocks/dto/runners.ts`; `blockedSitesRun = { none, few, many, error }` run numbers in `mocks/dto/runs.ts` (0, 2, 150 sites, and a route that answers 500 with a request id). `few` is `example.com` (`path`) and `other.example.com` (`site`); `many` is `s1.example.com` to `s150.example.com`.

- [x] **Step 1: Write the failing tests:**

```ts
// runs.test.ts
it('carries the blocked site count on a run, not on a list item', () => {
  expect(RunDto.shape.blockedSiteCount.safeParse(3).success).toBe(true);
  expect(RunDto.shape.blockedSiteCount.safeParse(-1).success).toBe(false);
  expect('blockedSiteCount' in RunListItem.shape).toBe(false);
});
// msw contract.test.ts, "serves the network access setting": PUT { level: 'none', allowedRules: ['EXAMPLE.com', ''], allowPackageManagers: false }
// answers 200 with networkAccess { level: 'none', allowedRules: ['example.com'], allowPackageManagers: false }, and GET returns the same;
// a body with '*' on line 2 answers 400 with errors[0].pointer '/allowedRules/1'.
// "a new runner is Limited and a duplicate copies the setting": POST create gives { level: 'limited', allowedRules: [], allowPackageManagers: true };
// create with duplicate of networkRunners.none gives level 'none'.
// "pages blocked sites": blockedSitesRun.many, pageSize 100, pages 1 and 2 give 150 different hosts; .none gives total 0; .error gives 500.
```

- [x] **Step 2:** `pnpm --filter @agentdesk/contracts exec vitest run src/schemas/runs.test.ts -t "carries the blocked site count"`. Expected: FAIL.
- [x] **Step 3: Implement** contracts, then the real one-line mappings in the API (`networkAccess: networkAccessOf(row)`; `blockedSiteCount: row.blockedSiteCount` in the run read and the status frame), the two controller handlers in the style of `size`, the two throwing methods, then MSW. Where another typed fixture fails to compile, add only the new field.
- [x] **Step 4:** Run the cases above, plus the existing `route-access.test.ts` and `routes.test.ts` cases that walk every route, by title. `pnpm typecheck` passes in contracts, api and web. Expected: PASS.
- [x] **Step 5:** Commit `feat(contracts): add network access and blocked sites to runners, runs and routes`.

### Task 5: Audit entry of a network change

**Depends on:** Task 1

**Files:**

- Modify: `packages/contracts/src/schemas/audit.ts`
- Modify: `apps/api/src/audit/audit-changes.ts`
- Modify: `apps/web/src/features/audit/changeRows.ts`
- Modify: `apps/web/src/features/audit/describeAction.ts`
- Test: `apps/web/src/features/audit/changeRows.test.ts`
- Test: `apps/web/src/features/audit/describeAction.test.ts`

**Interfaces:**

- Consumes: `runnerAuditRows.networkChanged` (Task 1) as the picture of the row.
- Produces:
  - `AuditAction` `'project.runner_network.updated'`; `AUDIT_CHANGE_FIELDS` `'networkLevel'`, `'allowedRules'`, `'allowPackageManagers'`.
  - In `audit-changes.ts`: `runnerNetworkAuditEntry(input: { projectId: string; runner: { id: string; name: string }; before: RunnerNetworkAccess; after: RunnerNetworkAccess })`, the same shape as `runnerSizeAuditEntry` (`targetType: 'runners'`), with payload `{ projectId, runnerId, runnerName, before, after }`, where `before` and `after` are `{ networkLevel, allowedRules: rules.join(', ') || null, allowPackageManagers }`. To avoid a dependency on Task 2, type the inputs structurally: `{ level: string; allowedRules: readonly string[]; allowPackageManagers: boolean }`.

- [x] **Step 1: Write the failing tests:**

```ts
it('names the network access fields and values', () => {
  expect(changeRowsOf('project.runner_network.updated', [
    { field: 'networkLevel', from: 'full', to: 'limited' },
    { field: 'allowedRules', from: null, to: 'example.com, *.example.org' },
    { field: 'allowPackageManagers', from: 'false', to: 'true' },
  ])).toEqual([
    { label: 'Network access', from: 'Full', to: 'Limited' },
    { label: 'Allowed sites', from: null, to: 'example.com, *.example.org' },
    { label: 'Allow package managers', from: 'Off', to: 'On' },
  ]);
});
// describeAction.test.ts: 'project.runner_network.updated' on runner "Large build" reads 'updated the network access on runner Large build'
```

- [x] **Step 2:** `pnpm --filter @agentdesk/web exec vitest run src/features/audit/changeRows.test.ts -t "names the network access"`. Expected: FAIL.
- [x] **Step 3: Implement**, with a line in `AUDIT_CHANGE_ALLOWLIST` and a branch in `recordedChanges` beside the runner size ones.
- [x] **Step 4:** Run both cases. Expected: PASS.
- [x] **Step 5:** Commit `feat(web): describe a runner network change in the audit log`.

### Task 6: Gateway policy and path matching

**Depends on:** Task 2

**Files:**

- Create: `packages/core/src/gateway/policy.ts`
- Create: `packages/core/src/gateway/path-match.ts`
- Test: `packages/core/test/gateway/policy.test.ts`
- Test: `packages/core/test/gateway/path-match.test.ts`

**Interfaces:**

- Consumes: `parseNetworkRule`, `decodePath`, `NetworkRule`, `BlockedSite`, `PACKAGE_MANAGER_SITES` (Task 2).
- Produces:

```ts
// policy.ts
export interface AlwaysReachable { host: string; port: number; /** Filled grant templates; `/**` at the end is everything below, a bare `/**` every path. */ paths: readonly string[]; via: 'broker' | 'direct' }
export interface NetworkPolicy { version: 1; rules: readonly string[]; always: readonly AlwaysReachable[] }
export const NetworkPolicySchema: z.ZodType<NetworkPolicy>;
export type Verdict = { allowed: true; via: 'broker' | 'direct' } | { allowed: false; kind: BlockedSite['kind'] };
export interface CompiledPolicy {
  decide(request: { host: string; port: number; target: string }): Verdict;
  /** Does any entry name this host and port, for at least one path? */
  names(host: string, port: number): boolean;
}
export function compilePolicy(policy: NetworkPolicy): CompiledPolicy; // throws on a rule that does not parse
// path-match.ts
export function matchesPath(pattern: NonNullable<NetworkRule['path']>, target: string): boolean; // target may hold "?query"
export function patternOfTemplate(template: string): NonNullable<NetworkRule['path']> | null; // null: every path
```

- [x] **Step 1: Write the failing tests:**

```ts
const p = (rules: string[], always: AlwaysReachable[] = []) => compilePolicy({ version: 1, rules, always });
const ask = (c: CompiledPolicy, host: string, target = '/', port = 443) => c.decide({ host, port, target });

it('matches hosts: exact, wildcard at any depth, never the bare domain', () => { // T-2
  const c = p(['example.com', '*.wild.test']);
  expect(ask(c, 'EXAMPLE.com')).toEqual({ allowed: true, via: 'direct' });
  expect(ask(c, 'sub.example.com')).toEqual({ allowed: false, kind: 'site' });
  expect(ask(c, 'a.wild.test').allowed && ask(c, 'b.a.wild.test').allowed).toBe(true);
  expect(ask(c, 'wild.test').allowed || ask(c, 'xwild.test').allowed).toBe(false);
});
it('opens ports 80 and 443 for a rule and only the declared port for an always reachable host', () => {
  expect(ask(p(['example.com']), 'example.com', '/', 80).allowed).toBe(true);
  expect(ask(p(['example.com']), 'example.com', '/', 8443)).toEqual({ allowed: false, kind: 'site' });
  const c = p([], [{ host: 'code.test', port: 3443, paths: ['/scm/a/**'], via: 'broker' }]);
  expect(ask(c, 'code.test', '/scm/a/info', 3443)).toEqual({ allowed: true, via: 'broker' });
  expect(ask(c, 'code.test', '/scm/b/info', 3443)).toEqual({ allowed: false, kind: 'path' });
  expect(ask(c, 'code.test', '/scm/a/info', 443)).toEqual({ allowed: false, kind: 'site' });
});
it.each([
  ['/my-team/*', '/my-team/app.git/info/refs?service=x', true], ['/my-team/*', '/my-team', false], ['/my-team/*', '/my-team/', false],
  ['/my-team/*', '/my-teamx/y', false], ['/status', '/status?x=1', true], ['/status', '/status/', false], ['/status', '/status/x', false],
  ['/status', '/Status', false], ['/repos/*/issues', '/repos/one/issues', true], ['/repos/*/issues', '/repos/a/b/issues', false],
  ['/repos/*/issues', '/repos/a%2Fb/issues', false], ['/my-team/*', '/my-team/%2e%2e/x', false], ['/my-team/*', '//my-team/x', false],
])('rule path %s, request %s: %s', (rule, target, ok) => {
  expect(ask(p([`example.com${rule}`]), 'example.com', target).allowed).toBe(ok);
});
it('does not look at the path when the rule has none', () => expect(ask(p(['example.com']), 'example.com', '/a/../b').allowed).toBe(true));
it('never lets a hostile path under an allowed prefix reach its parent', () => { // T-3, 20,000 seeded paths
  // Build from ['..','.','%2e','%252e','%2f','%5c',';','//','a','%00','%'] with a mulberry32 PRNG, seed 697.
  // For each allowed path, decoding it 0, 1 and 2 times and resolving with node:path posix.normalize must stay under /safe/.
  // The failing path is in the assertion message.
});
it('sends a host that is both always reachable and in a rule through the broker', () => {
  const c = p(['code.test'], [{ host: 'code.test', port: 443, paths: ['/repos/a/b/**'], via: 'broker' }]);
  expect(ask(c, 'code.test', '/repos/a/b/pulls')).toEqual({ allowed: true, via: 'broker' });
  expect(ask(c, 'code.test', '/other')).toEqual({ allowed: true, via: 'broker' });
});
```

  And T-21 "blocks other repositories with the plugins' real routes": for the GitHub and the GitLab code package, build `podAccess` for repository `acme/app` the way `packages/core/test/broker/builtin-routes.test.ts` does, map its routes to `AlwaysReachable`, then: clone (`/acme/app.git/info/refs`) and REST of `acme/app` allowed, clone and REST of `acme/other` `{ allowed: false, kind: 'path' }`, the GraphQL path allowed.

  "Another path of a grant host" also goes `via: 'broker'` when a rule allows it: the broker forwards an uncovered request without a credential, as today.

- [x] **Step 2:** `pnpm --filter @agentdesk/core exec vitest run test/gateway/policy.test.ts -t "matches hosts"`. Expected: FAIL.
- [x] **Step 3: Implement.** Compare parts after `decodePath`: a `['*']` part of a rule matches one part with one piece; other parts match piece by piece, case-sensitive. `below` needs at least one more part. `kind` is `path` when `names(host, port)` is true, else `site`. A path that `decodePath` refuses never matches a path pattern.
- [x] **Step 4:** Run each title. Expected: PASS.
- [x] **Step 5:** Commit `feat(core): decide which sites a limited run may reach`.

### Task 7: Gateway process

**Depends on:** Task 6

**Files:**

- Create: `packages/core/src/gateway/server.ts`
- Create: `packages/core/src/gateway/dns.ts`
- Create: `packages/core/src/gateway/ca-store.ts`
- Create: `packages/core/src/gateway/blocked-log.ts`
- Create: `packages/core/src/gateway/main.ts`
- Create: `packages/core/src/gateway/index.ts`
- Modify: `coverage-thresholds.json`
- Test: `packages/core/test/gateway/server.test.ts`
- Test: `packages/core/test/gateway/dns.test.ts`
- Test: `packages/core/test/gateway/main.test.ts`

**Interfaces:**

- Consumes: Task 6; `createRunCa`, `issueLeaf`, `PemPair` from `../broker/ca`; `BrokerLimits`, `DEFAULT_BROKER_LIMITS` from `../broker/proxy-server`; `RUN_EGRESS_BLOCKED_IPV4`, `RUN_EGRESS_BLOCKED_IPV6` from `../kube/network-policy`. Import from those files, not from barrels, so the bundle stays small.
- Produces:

```ts
// server.ts
export interface DialTarget { address: string; port: number; servername?: string; ca?: string }
export interface GatewayOptions {
  policy: NetworkPolicy;
  listen: { socketPath: string } | { host: '127.0.0.1'; port: number };
  ca: PemPair;
  /** URL with the grant name and proxy key, and the broker's run CA. */
  broker: { url: string; ca: string };
  allowCidrs: string;
  onBlocked(site: BlockedSite): void;
  limits?: BrokerLimits;
  resolve?: (host: string) => Promise<string[]>;
  /** Only the fake cluster passes one: answers before the lookup and the private-address check. */
  dial?: (host: string, port: number) => DialTarget | undefined;
  clock?: Clock;
}
export function startGateway(options: GatewayOptions): Promise<{ port: number | null; close(): Promise<void> }>;
// dns.ts
export function createNameBook(): { addressFor(name: string): string; nameOf(address: string): string | null }; // 198.18.0.0/15, oldest dropped when full
export function answerDns(query: Buffer, book: NameBook): Buffer; // A: made-up address, TTL 5; AAAA and others: empty NOERROR
export function isRefusedAddress(address: string, allowCidrs: string): boolean;
export function resolveChecked(host: string, o: { allowCidrs: string; resolve?: (h: string) => Promise<string[]> }): Promise<string>; // throws 'refused address'
// ca-store.ts
export function loadOrCreateCa(stateDir: string, clock: Clock): Promise<PemPair>; // 30 days, file mode 0600
// blocked-log.ts
export function createBlockedLog(write: (line: string) => void): (site: BlockedSite) => void; // last 10,000 host+kind once each
// main.ts: reads the env of "Shared names", writes ca.crt and ca-bundle.crt, listens on proxy.sock (mode 0666), handles --probe
export function runGateway(env: NodeJS.ProcessEnv, write: (line: string) => void): Promise<{ close(): Promise<void> }>;
// index.ts: startGateway, compilePolicy, createBlockedLog, loadOrCreateCa and the types
```

- [x] **Step 1: Write the failing tests.** Loopback upstreams on port 0 with certificates from `broker/ca.ts`, a `dial` that maps test names to them, and a counter of upstream connections. One helper `via(connect: string, request: { target, host?, tlsName?, headers? })` returns `{ status, body }`.

```ts
it('answers a blocked HTTPS and HTTP request with its name and no upstream connection', async () => { // T-11
  expect(await via('other.test:443', { target: '/x' })).toEqual({ status: 403, body: 'Network access blocked: other.test\n' });
  expect(await plain('http://other.test/x')).toEqual({ status: 403, body: 'Network access blocked: other.test\n' });
  expect(upstreamConnections).toBe(0);
  expect(blocked).toEqual([{ host: 'other.test', kind: 'site' }]); // once for both
});
it('checks the second request of a connection', async () => { /* rule paths.test/status: 200 on /status, then 403 on /secret on the same socket; blocked is { host: 'paths.test', kind: 'path' } */ });
it('names the site asked for when Host differs from the connection', async () => { // T-29
  expect(await via('allowed.test:443', { target: '/', host: 'other.test' }))
    .toEqual({ status: 421, body: 'Network access blocked: other.test (this connection is for allowed.test)\n' });
  expect(blocked).toEqual([{ host: 'other.test', kind: 'site' }]);
});
```

  More cases, one `it` each, same helper:
  - fronting to a site that is allowed on its own: 421 naming it, `blocked` stays empty
  - TLS name `other.test` in a tunnel to `allowed.test`: the first request answers 421 naming `other.test`
  - HTTP/2 `:authority` that differs: 421; HTTP/2 to an allowed path: 200
  - no Host, two Hosts, `Host: a b`, `Host: allowed.test@evil`: 400 `Network access blocked: allowed.test needs one valid Host header`, nothing listed
  - `Content-Length` with `Transfer-Encoding`, or two different lengths: 400
  - an absolute URL or `CONNECT` inside a tunnel: 400
  - WebSocket upgrade on an allowed path passes bytes both ways; on another path 403; an upgrade to anything but `websocket`: 400
  - a redirect from an allowed site to `other.test`: the 302 passes, the second call is 403 (T-9)
  - `X-Original-URL`, `X-Rewrite-URL`, `X-Forwarded-*`, `X-HTTP-Method-Override` do not reach upstream; the path and query arrive unchanged
  - a `via: 'broker'` host arrives at a double of the broker as `CONNECT host:port` with the Basic auth of `broker.url`, and its TLS is checked against `broker.ca`
  - an upstream with a certificate that is not trusted: 502, no fallback
  - SSH banner bytes after `CONNECT`: the socket closes and nothing goes upstream; UDP to port 443: closed
  - streaming (Review Focus): the upstream sends `a`, waits 3 idle checks with an injected short `idleMs` larger than the gap, sends `b`; the client reads `a` before `b` is sent, and both arrive
  - large body (Review Focus): 300 MB from a generator to an upstream that reads slowly; all bytes arrive and `process.memoryUsage().rss` grows by less than 100 MB
  - a made-up address that this process never gave out: the connection closes at once, and a new lookup of the same name then works (Review Focus)
  - `dns.test.ts`: every name, blocked ones too, gets an address in `198.18.0.0/15` and the injected `resolve` is never called; `isRefusedAddress` refuses each entry of both CIDR lists plus IPv4 inside IPv6, with the tables of `scripts/pod-proxy.test.ts`; an allowed name that resolves to `10.0.0.5` is 403 naming it; with `allowCidrs: '10.0.0.0/8'` it answers, while `other.test` at the same address stays 403 (T-10); when one of two addresses is private, the call is refused; the connection goes to the checked address
  - `main.test.ts`: starts from env and files; the probe exits 1 before the policy is read and while the broker health call fails, and 0 after; a second start on the same state dir keeps the certificate fingerprint (T-12); it passes no `dial`; stdout holds only `{"blocked":{...}}` lines; no path or key in any output
- [x] **Step 2:** `pnpm --filter @agentdesk/core exec vitest run test/gateway/server.test.ts -t "answers a blocked HTTPS"`. Expected: FAIL.
- [x] **Step 3: Implement**, following the spec's "Gateway decision order". Notes from the spikes that the tests alone do not give:
  - Answer TLS for blocked hosts too, with a leaf for the name in the tunnel, so the tool gets the text. Read the TLS name from the ClientHello before the handshake; `ALPNProtocols: ['h2', 'http/1.1']`.
  - Build one `tls.createSecureContext` for the public roots and share it. Building it per connection costs about 180 ms.
  - Drop hop-by-hop headers and write `Host` yourself from the connection's site and port.
  - Reach the broker with a `CONNECT` through its HTTPS proxy, then TLS inside.
  - The probe asks the running gateway over the socket (`GET /healthz` in origin form with `Host: gateway`), and that handler checks the policy and one TCP+TLS connect to the broker.
  - Error text of a failed upstream: `Agent Desk could not reach <host>`.
- [x] **Step 4:** Run each title. Expected: PASS.
- [x] **Step 5:** Commit `feat(core): add the run network gateway`.
- [x] **Step 6: Add the approved coverage group** as the last entry of `sensitive` in `coverage-thresholds.json`. Change nothing else in the file:

```json
{ "name": "run-network-gateway", "globs": ["packages/core/src/gateway/**"], "lines": 90, "branches": 85 }
```

  It comes after the code because a glob that matches no tracked file fails. Run `pnpm exec vitest run --root scripts coverage-check.test.ts -t "has a sensitive glob matching a real tracked file"`. Expected: PASS. CI measures the group itself. If it is under the floor, add tests for the missing refusal cases; never lower the numbers.
- [x] **Step 7:** Commit `ci(core): hold the run network gateway to its own coverage floor`. Name this file in the PR and ask the human to confirm the change.

### Task 8: Policy of a run and of a setup test

**Depends on:** Task 2, Task 3, Task 6

**Files:**

- Create: `packages/core/src/runners/network-policy.ts`
- Modify: `packages/core/src/runners/resolve.ts`
- Modify: `packages/core/src/runners/index.ts`
- Test: `packages/core/test/runners/network-policy.test.ts`

**Interfaces:**

- Consumes: `RunnerNetworkAccess`, `PACKAGE_MANAGER_SITES`; `runners` columns; `NetworkPolicy`, `AlwaysReachable`; `compileGrant`, `CompiledRoute`, `PodAccess`, `PodAccessRun`.
- Produces:

```ts
export type ResolvedRunner = { id: string; name: string; size: RunnerSize | null; networkAccess: RunnerNetworkAccess }; // resolve.ts
export const NO_NETWORK: RunnerNetworkAccess; // { level: 'none', allowedRules: [], allowPackageManagers: false }
/** A run whose runner was deleted gets None. */
export function networkAccessOfRunner(runner: ResolvedRunner | null): RunnerNetworkAccess;
export interface ReachPart { partKey: string; access: PodAccess; via: 'broker' | 'direct' }
/** Hosts, ports and filled paths of the parts' routes. Drops every credential, value and env name. */
export function alwaysReachable(parts: readonly ReachPart[], run: PodAccessRun): AlwaysReachable[];
/** Null at Full: today's pod. */
export function networkPolicyOf(access: RunnerNetworkAccess, always: readonly AlwaysReachable[]): NetworkPolicy | null;
```

- [x] **Step 1: Write the failing tests:**

```ts
it('puts rules in force only at Limited', () => { // T-5
  const a = { allowedRules: ['example.com'], allowPackageManagers: true };
  expect(networkPolicyOf({ level: 'full', ...a }, always)).toBeNull();
  expect(networkPolicyOf({ level: 'none', ...a }, always)).toEqual({ version: 1, rules: [], always });
  expect(networkPolicyOf({ level: 'limited', ...a }, always)?.rules).toEqual(['example.com', ...PACKAGE_MANAGER_SITES]);
  expect(networkPolicyOf({ level: 'limited', ...a, allowPackageManagers: false }, always)?.rules).toEqual(['example.com']);
});
it('gives a run and a setup test the same sites', () => { // T-34: code, agent and one Gateway secret part, with the board for the run only
  expect(hostsOf(setupTest)).toEqual(hostsOf(run).filter((h) => h !== 'board.test:443'));
});
it('keeps no value, placeholder or env name', () => expect(JSON.stringify(alwaysReachable(parts, run))).not.toMatch(/secret-value|GH_TOKEN|agentdesk-placeholder/));
it('keeps a declared port and defaults to 443', () => { /* 'localhost:3444' gives port 3444, 'api.test' gives 443 */ });
it('gives a deleted runner None', () => expect(networkAccessOfRunner(null)).toEqual(NO_NETWORK));
```

- [x] **Step 2:** Run the first title in `packages/core`. Expected: FAIL.
- [x] **Step 3: Implement.** `alwaysReachable` fills templates through the same code `compileGrant` uses (`fillPathTemplate`), so both agree on a path. Add the three columns to `columns` in `resolve.ts`. Entries with the same host, port and `via` merge their paths.
- [x] **Step 4:** Run each title, plus the existing `test/runners` cases for `runRunner` by title. Expected: PASS.
- [x] **Step 5:** Commit `feat(core): build a pod's network policy from the runner's setting`.

### Task 9: KubeGateway: dry run and lock states

**Depends on:** none

**Files:**

- Modify: `packages/core/src/kube/gateway.ts`
- Modify: `packages/core/src/kube/real-gateway.ts`
- Modify: `packages/core/src/kube/fake-gateway.ts`
- Modify: `apps/worker/test/helpers/activity-deps.ts`
- Test: `packages/core/test/kube/real-gateway.test.ts`

**Interfaces:**

- Consumes: nothing.
- Produces, in `gateway.ts`:

```ts
export const GATEWAY_CONTAINER = 'gateway';
export const FETCH_TOOLS_CONTAINER = 'fetch-tools';
export const ROOM_SECCOMP_PROFILE = 'agentdesk/room.json';
export const ROOM_FAILED_EXIT_CODE = 84;
/** Only on a pod that has a `gateway` container. */
export interface PodLock {
  /** When the last start step finished: the gateway passed its probe, or fetch-tools ended. Null before the first. */
  lastStepAt: Date | null;
  /** A step of the lock failed: the gateway or fetch-tools ended with an error, or the node has no room profile. */
  failed?: 'gateway' | 'tools' | 'profile';
  /** The pod has no `spec.resources` memory limit, or `setup`, `agent` or `gateway` got a memory limit of its own. */
  limitDropped?: true;
}
// RunPod gains: lock?: PodLock
// KubeGateway gains:
/** Sends the Job as a dry run; true when the answer keeps `spec.template.spec.resources`. Creates nothing. */
keepsPodResources(spec: V1Job): Promise<boolean>;
```

  `streamLogs(pod, signal, GATEWAY_CONTAINER)` needs no new method. The fake answers `true`, which is right for good: it has no cluster to drop the field.

- [x] **Step 1: Write the failing tests** (T-16, T-17 client part) with the file's client double:
  - "a dry run that drops spec.resources is noticed": the double returns the Job without `resources` → `false`; with it → `true`; the call has `dryRun: 'All'` and no Job is created.
  - "a pod whose container got its own memory limit": `lock.limitDropped === true`; the same for a missing `spec.resources`; both present and right → key absent.
  - "a node without the room profile": init container `setup` waiting with reason `CreateContainerError` and message `cannot load seccomp profile "/var/lib/kubelet/seccomp/agentdesk/room.json": no such file or directory` → `lock.failed === 'profile'`. The same reason with another message, and `ImagePullBackOff` → no `failed`.
  - "a failed gateway or tool step is a failed start": `fetch-tools` terminated with exit 1, or `gateway` in a crash loop before `started` → `failed: 'tools' | 'gateway'`, and `getRunPod` does not answer null.
  - "the last finished step": `gateway` started at T1 and `fetch-tools` ended at T2 → `lastStepAt` = T2; only `gateway` started → T1.
  - "a pod without a gateway container has no lock": `lock` is undefined and every other field is as today.
- [x] **Step 2:** `pnpm --filter @agentdesk/core exec vitest run test/kube/real-gateway.test.ts -t "a dry run that drops"`. Expected: FAIL.
- [x] **Step 3: Implement.** Match the profile case on the waiting message containing `seccomp` and `agentdesk/room.json`, not on the reason. The spec says the exact text was not tried, so put the assumed text in one constant with a comment that names `docs/runbooks/network-access-cluster-check.md`.
- [x] **Step 4:** Run each title. Expected: PASS.
- [x] **Step 5:** Commit `feat(core): notice a cluster or node that cannot lock a pod`.

### Task 10: The locked pod's Job spec

**Depends on:** Task 9

**Files:**

- Modify: `packages/core/src/kube/job-spec.ts`
- Test: `packages/core/test/kube/job-spec.test.ts`

**Interfaces:**

- Consumes: Task 9 constants.
- Produces: `NETWORK_POLICY_KEY = 'network-policy'`; `RunJobInput.locked?: LockedPodInput` and `SetupTestJobInput.locked?: LockedPodInput`, with `export interface LockedPodInput { allowCidrs: string }`. `locked` without `broker` throws `Error('a locked pod needs the broker')`.

- [x] **Step 1: Write the failing tests:**

```ts
it('builds the same Full pod as before', () => { // T-14
  const job = buildRunJob(input);
  expect(job).toEqual(buildRunJob({ ...input, locked: undefined }));
  expect(JSON.stringify(job)).not.toMatch(/gateway|room\.sh|agentdesk\/room\.json|network-policy/);
});
it('locks a run pod', () => { // T-15
  const spec = podSpecOf(buildRunJob({ ...input, image: 'registry.test/runner@sha256:abc', broker, locked: { allowCidrs: '' }, runnerSize }));
  expect(spec.initContainers?.map((c) => c.name)).toEqual(['gateway', 'fetch-tools', 'setup']);
  const [gateway] = spec.initContainers ?? [];
  expect(gateway).toMatchObject({ image: 'registry.test/runner@sha256:abc', restartPolicy: 'Always', securityContext: { runAsUser: 10002, seccompProfile: { type: 'RuntimeDefault' } } });
  for (const c of [setupOf(spec), agentOf(spec)]) {
    expect(c.securityContext?.seccompProfile).toEqual({ type: 'Localhost', localhostProfile: 'agentdesk/room.json' });
    expect(c.command?.[0]).toBe('/usr/local/bin/room.sh');
    expect(c.resources?.limits?.['memory']).toBeUndefined();
    expect(c.resources?.limits?.['cpu']).toBeUndefined();
    expect(JSON.stringify(c)).not.toMatch(/broker-proxy-url|gateway-state|agentdesk-gateway\/|network-policy|"HTTPS_PROXY"/);
    expect(c.volumeMounts).toContainEqual({ name: 'gateway-shared', mountPath: '/run/agentdesk-gateway', readOnly: true });
  }
  expect(spec.resources?.limits).toEqual({ cpu: '4000m', memory: '8192Mi' }); // the reservation of runnerSize
});
```

  More cases: requests are as today; a resume (`resume: true`) has no `fetch-tools` and no `setup`, a run whose plugin declares no tool has no `fetch-tools`, a setup test has none either; the setup test pod is locked the same way; the annotations are `dev.gvisor.spec.mount.gateway-shared.{share:'pod',type:'tmpfs',options:'rw'}`; no rule text is anywhere in the Job; `NODE_USE_ENV_PROXY=1`; `gateway-shared/ca-bundle.crt` is mounted by `subPath` over `/etc/ssl/certs/ca-certificates.crt` in `setup` and `agent`; ephemeral storage limits stay on the containers.
- [x] **Step 2:** `pnpm --filter @agentdesk/core exec vitest run test/kube/job-spec.test.ts -t "locks a run pod"`. Expected: FAIL.
- [x] **Step 3: Implement** inside `podJob`, from "Shared names". In a locked pod the broker CA and proxy URL are not given to `setup` and `agent`; the room copies the gateway's `ca.crt` to `BROKER_CA_PATH`, so `BROKER_CA_PATH` stays in their env and the entrypoint's bundle block works unchanged. The gateway's group is 10001 so the policy file can be mode `0440`. Startup probe: exec, `periodSeconds: 1`, `failureThreshold: 60`. The gateway keeps memory and CPU requests at today's totals by taking none of its own.
- [x] **Step 4:** Run each title. Expected: PASS.
- [x] **Step 5:** Commit `feat(core): build a locked pod for None and Limited runs`.

### Task 11: Local cluster runs the real gateway

**Depends on:** Task 7, Task 10

**Files:**

- Modify: `packages/core/src/kube/fake-gateway.ts`
- Modify: `packages/core/src/kube/fake-pod.mjs`
- Modify: `plugins/fake-scm/src/dev.ts`
- Modify: `plugins/fake-scm/src/pod-access.ts`
- Test: `packages/core/test/kube/fake-gateway.test.ts`

**Interfaces:**

- Consumes: `startGateway`, `createBlockedLog`, `loadOrCreateCa`, `NETWORK_POLICY_KEY`, `GATEWAY_CONTAINER`.
- Produces, for the local e2e:
  - `streamLogs(pod, signal, 'gateway')` reads `<job dir>/gateway-log`.
  - A `broker-calls` entry may have `session?: string`: calls of one list with the same `session` go in order over one TLS connection (TC-17.3). A `Host` in `headers` is sent as given.
  - `POST /scm/graphql` on `localhost:3443` with the workspace token answers `200 {"data":{}}`; the fake code host declares that route in `podAccess`.
  - Any `*.e2e.test` name reaches the fake hosts, and `GET` on a path other than `/scm` and `/board` answers `200 {"host":"<Host header>"}` for those names only.

- [x] **Step 1: Write the failing tests:**
  - "a locked fake pod calls through the real gateway": a Secret with a policy of `allowed.e2e.test`; the pod's call to `https://allowed.e2e.test/` logs `broker-call a 200`, and the one to `other.e2e.test` logs 403 with body `Network access blocked: other.e2e.test`; `streamLogs(..., 'gateway')` yields one line for `other.e2e.test`.
  - "two calls of one session share a connection": both answered, and the gateway saw one connection.
  - "a Full fake pod is as before": no `gateway-log` file, and `HTTPS_PROXY` is the broker's.
  - "the pod limits come from spec.resources": `job.json` holds the pod-level limits of a locked Job.
  - "the gateway ends with its pod": after `deleteJob` the port refuses connections.
- [x] **Step 2:** Run the first title in `packages/core`. Expected: FAIL.
- [x] **Step 3: Implement.** In `ensureJob`, when the Job has a `gateway` container: start the gateway on `127.0.0.1:0` in this process with the policy from the Secret, `allowCidrs` from the container's env, the broker URL and CA from the Secret, and `dial: (host) => host.endsWith('.e2e.test') ? { address: '127.0.0.1', port: 3443, servername: 'localhost', ca: <dev CA> } : undefined`. Give the pod `HTTPS_PROXY` = the gateway, `BROKER_CA_PATH` = a file with the gateway's CA, and no `AGENTDESK_BROKER_HOSTS`. After a worker restart a pod that is still alive needs its gateway again: keep the port and CA in the job dir and restart it on the first read. `podTotalLimits` reads pod-level `resources` first.
- [x] **Step 4:** Run each title. Expected: PASS.
- [x] **Step 5:** Commit `feat(core): run the real gateway in the local cluster`.

### Task 12: The room, the relay and the terminal's way in

**Depends on:** none

**Files:**

- Create: `images/runner/room.sh`
- Create: `images/runner/room-relay.pl`
- Create: `images/runner/seccomp/room.json`
- Modify: `images/runner/bin/agentdesk-attach`
- Modify: `images/runner/bin/agentdesk-detach`
- Modify: `images/runner/bin/agentdesk-end`
- Modify: `apps/api/src/terminal/terminal.gateway.ts`
- Test: `images/runner/test/attach-scripts.test.ts`
- Test: `images/runner/test/entrypoint.test.ts`
- Test: `apps/api/test/terminal.int.test.ts`

**Interfaces:**

- Consumes: nothing (paths from "Shared names").
- Produces:
  - `room.sh CMD...`: runs `CMD` in the room, or prints `agentdesk: the network limit could not be set up: <step>` and exits 84. It sets `HTTP_PROXY`, `HTTPS_PROXY` and the lower-case forms to `http://127.0.0.1:3130`, and `NO_PROXY=127.0.0.1,localhost,::1`, and copies `/run/agentdesk-gateway/ca.crt` to `$BROKER_CA_PATH`.
  - `room-relay.pl setup|relay`: `setup` makes the network, `relay` serves.
  - The attach scripts enter the room when `AGENTDESK_LOCKED=1`: `exec nsenter -t 1 -U -n --preserve-credentials -- <today's command>`. PID 1 is the room, because `room.sh` only ever `exec`s.
  - Test seams of `room.sh`: `ROOM_UNSHARE`, `ROOM_RELAY`, `ROOM_SHARED_DIR` replace the commands and the folder in tests.

- [x] **Step 1: Write the failing tests:**
  - `entrypoint.test.ts`, "refuses to start when the lock fails" (T-17): with a failing `unshare`, with a relay that never prints `relay ready`, and with no `proxy.sock`, `room.sh sh -c 'touch ran'` exits 84, prints the reason, and `ran` does not exist.
  - `attach-scripts.test.ts`, "enters the room in a locked pod": a stub `nsenter` on `PATH` records `-t 1 -U -n --preserve-credentials -- tmux attach ...`; without `AGENTDESK_LOCKED` the scripts run as today; when `nsenter` fails, the script exits non-zero and never runs `tmux`.
  - `terminal.int.test.ts` (T-24): replace the two cases that pin the plain `tmux attach` fallback with "a pod without agentdesk-attach gets no plain tmux attach": exec exits 127 → the fake saw exactly one exec, never `['tmux', 'attach', '-t', 'agent']`, and the socket closes. Say in the PR that these two cases were replaced and why (the fallback would bypass the lock).
- [x] **Step 2:** `pnpm --filter @agentdesk/runner exec vitest run test/entrypoint.test.ts -t "refuses to start when the lock fails"`. Expected: FAIL.
- [x] **Step 3: Implement** from the proven scripts in "Appendix: room scripts proven in spike 4". Change only what this list says:
  - join `netsetup.pl`, `tunup.pl` and `relay.pl` into `room-relay.pl`, with readable names, one statement a line, and paths from "Shared names"
  - pick the mode by trying: nft first, then iptables plus `/dev/net/tun` (gVisor); no env switch. When both fail, exit 84
  - keep: the non-loopback address `192.0.2.2` (without it `getent` hides IPv4 answers), `TCP_NODELAY` on accepted sockets, the drop of every capability by `setpriv` before `CMD`, and the relay keeping its own
  - fail closed: `set -euo pipefail`, and a wait of at most 5 s for `relay ready`
  - remove the fallback from `terminal.gateway.ts` (`fallbackAttach`, `fellBack`, the `EXEC_NOT_FOUND` branch and its comment)
- [x] **Step 4:** Write `seccomp/room.json`: the default profile of containerd as a node applies it (OCI form, `defaultAction: SCMP_ACT_ERRNO`), for `SCMP_ARCH_X86_64` and `SCMP_ARCH_AARCH64`, plus `unshare` and `setns` with no other change. `clone` and `clone3` stay as the default has them. Record the containerd version in the PR.
- [x] **Step 5:** Run each title. Expected: PASS. The real namespaces are proved in Task 25.
- [x] **Step 6:** Commit `feat(runner): add the locked room and enter it from the terminal`.

### Task 13: Entrypoint start order and the fetch-only tool step

**Depends on:** Task 12

**Files:**

- Modify: `images/runner/entrypoint.sh`
- Modify: `images/runner/install-tools.mjs`
- Test: `images/runner/test/entrypoint.test.ts`
- Test: `images/runner/test/install-tools.test.ts`

**Interfaces:**

- Consumes: the env `room.sh` sets.
- Produces: `install-tools.mjs --fetch <dir>`: downloads each declared artifact for this machine into `<dir>/<basename of the URL>`, checks its sha256, installs nothing, needs no workspace; exits as the install does today on a bad checksum.

- [x] **Step 1: Write the failing tests:**
  - "fetches the pinned files and installs nothing": two artifacts from a loopback server land in the folder, no link is made; a wrong checksum fails and leaves no file; then an install with `AGENTDESK_TOOLS_LOCAL_DIR=<dir>` works with the server stopped.
  - `entrypoint.test.ts`, "a locked pod uses the room's proxy": with `AGENTDESK_LOCKED=1` the entrypoint starts no `pod-proxy.mjs`, keeps `HTTPS_PROXY=http://127.0.0.1:3130`, exports `NODE_USE_ENV_PROXY=1` and builds the CA bundle from `BROKER_CA_PATH`. "without it nothing changes": the env seen by the agent equals today's.
- [x] **Step 2:** `pnpm --filter @agentdesk/runner exec vitest run test/install-tools.test.ts -t "fetches the pinned files"`. Expected: FAIL.
- [x] **Step 3: Implement.** The phases of `entrypoint.sh` keep their order and text.
- [x] **Step 4:** Run each title. Expected: PASS.
- [x] **Step 5:** Commit `feat(runner): fetch pinned tools before the lock closes`.

### Task 14: Worker: start limit, blocked sites and shared pieces

**Depends on:** Task 2, Task 3, Task 9

**Files:**

- Modify: `apps/worker/src/activities/follow-core.ts`
- Create: `apps/worker/src/activities/blocked-sites.ts`
- Modify: `apps/worker/src/activities/setup-test-events.ts`
- Modify: `apps/worker/src/activities/project-env.ts`
- Modify: `apps/worker/src/activities/run.activities.ts`
- Modify: `apps/worker/src/activities/run.activities.impl.ts`
- Test: `apps/worker/test/follow-core.test.ts`
- Test: `apps/worker/test/run.activities.int.test.ts`

**Interfaces:**

- Consumes: `RunPod.lock`, `KubeGateway.streamLogs`; `BlockedSite`; `runBlockedSites`, `runs.blockedSiteCount`.
- Produces:

```ts
// run.activities.ts
export const NETWORK_LIMIT_REASON = 'the network limit could not be set up';
export const NETWORK_LIMIT_REFUSED = 'NetworkLimitRefused';
// FollowPodLogsResult gains: networkFailed?: true  (room exit 84, or a gateway or tool step that failed)
// follow-core.ts: waitForPod throws ApplicationFailure.nonRetryable(NETWORK_LIMIT_REASON, NETWORK_LIMIT_REFUSED)
//   for lock.failed === 'profile' or lock.limitDropped, and returns the pod for lock.failed 'gateway' | 'tools'
// blocked-sites.ts
export interface BlockedSiteSink { add(sites: readonly BlockedSite[]): Promise<void> }
export function runBlockedSiteSink(db: Db, ref: { orgId: string; projectId: string; runId: string }): BlockedSiteSink;
export function setupTestBlockedSiteSink(db: Db, ref: SetupTestRef): BlockedSiteSink;
/** Follows the gateway log until it ends, at most one write a second, and flushes before it resolves. */
export function followBlockedSites(o: { kube: KubeGateway; podName: string; signal: AbortSignal; sink: BlockedSiteSink; redact(text: string): string; intervalMs?: number }): Promise<void>;
// setup-test-events.ts
export function appendBlockedSiteEvents(tx: Tx, orgId: string, setupTestId: string, sites: readonly BlockedSite[]): Promise<void>; // payload { kind: 'blocked_site', host, scope: 'site' | 'path', text }
// project-env.ts (moved from run.activities.impl.ts, unchanged)
export function gatewayAccessOf(g: LoadedGatewaySecret): PodAccess;
```

- [x] **Step 1: Write the failing tests:**
  - `follow-core.test.ts` (T-31, fake timers, limit 120 s): "counts the start limit from the last finished step": pending since T0, `lastStepAt` T0+110 s → no timeout at T0+200 s, timeout at T0+231 s. "a stuck step still times out": `lastStepAt: null` → timeout at T0+121 s. "a pod without a lock times out as before". "a node without the profile is refused at once": throws type `NetworkLimitRefused` on the first look, not after 2 minutes; the same for `limitDropped`.
  - `run.activities.int.test.ts` (T-22): "saves every blocked site once": the fake gateway log yields 1,000 different hosts in several batches, the follow is run twice (a retry), and a second pod repeats 100 of them → 1,000 rows, `blocked_site_count = 1000`, no `run_events` row added. "a site blocked on a path becomes a site": first `path`, then `site` → one row, kind `site`, count 1; the other way round it stays `site`. "cleans the names": lines with a non-host name, 300 characters, a control character or broken JSON are dropped; a name that holds a secret value of the redaction list is stored redacted.
- [x] **Step 2:** `pnpm --filter @agentdesk/worker exec vitest run test/follow-core.test.ts -t "counts the start limit"`. Expected: FAIL.
- [x] **Step 3: Implement.** The run sink, in one `withOrg` transaction: lock the run row by id and `project_id`, insert with `on conflict (run_id, host) do update set kind = 'site' where run_blocked_sites.kind = 'path' and excluded.kind = 'site'`, count real inserts with `returning (xmax = 0)`, raise the count by that number, and `notifyRunStatus` when it rose. The setup test sink dedupes by the hosts already stored in its events. `text` is `Network access blocked <host>.` or `Network access blocked <host>, some paths.`
- [x] **Step 4:** Run each title. Expected: PASS.
- [x] **Step 5:** Commit `feat(worker): save blocked sites and wait for a locked pod to start`.

### Task 15: Runs start with their runner's setting

**Depends on:** Task 8, Task 10, Task 14

**Files:**

- Modify: `apps/worker/src/activities/run.activities.impl.ts`
- Modify: `docs/adr/0109-capacity-and-admission.md`
- Test: `apps/worker/test/run.activities.int.test.ts`

**Interfaces:**

- Consumes: `runRunner`, `networkAccessOfRunner`, `alwaysReachable`, `networkPolicyOf`, `NETWORK_POLICY_KEY`, `RunJobInput.locked`, `keepsPodResources`, `followBlockedSites`, `runBlockedSiteSink`, `NETWORK_LIMIT_REFUSED`.
- Produces: `createRunSecretAndJob` and `followPodLogs` with the same signatures; `networkFailed` is set.

- [x] **Step 1: Write the failing tests:**
  - T-13 "a new pod takes the saved setting", one `it.each` over: first start, `{ resume: true }`, a retry after `ensureJob` failed with no pod; each in both directions Full ↔ Limited. Assert `network-policy` in the Secret (`rules: ['allowed.test']`) and the containers of the Job; at Full the Job has no gateway and mounts no policy, and a first start writes no key.
  - "a deleted runner gives None": runner deleted, `runner_name` kept → policy with `rules: []`.
  - T-12 "a pod that exists keeps its setting": start at Limited, save None through the table, then a token refresh, a second `createRunSecretAndJob`, and `setJobDeadline` → the Secret's `network-policy` and the Job template are unchanged; only `activeDeadlineSeconds` moved.
  - T-15 "the pod inputs": the Secret has `broker-proxy-url` and `network-policy`; no rule text is in the Job; `runnerSize` equals `spec.resources.limits`.
  - T-16 "refuses when the cluster drops the shared limit": `keepsPodResources` false → rejects with type `NetworkLimitRefused` and message `the network limit could not be set up`; no Job, Secret or grant is left. "refuses with the broker off": the same. "deletes the Job when the pod lost its limit": `lock.limitDropped` in the follow → `deleteJob` called, same failure.
  - T-17 "a failed gateway or room is a network failure": exit 84, and `lock.failed: 'gateway'`, both → `networkFailed: true`, not `podReason` lost.
  - T-22 "reads the gateway log to its end": lines written just before the pod ends are in the table when `followPodLogs` resolves; still there after the run is final.
  - "a Full run is as before": `keepsPodResources` is never called and no gateway log is read.
- [x] **Step 2:** `pnpm --filter @agentdesk/worker exec vitest run test/run.activities.int.test.ts -t "a new pod takes the saved setting"`. Expected: FAIL.
- [x] **Step 3: Implement.** Read the runner once per call under `withOrg` and `project_id`. Build the always-reachable list from the same `parts` the grant is compiled from, all `via: 'broker'`. Write `network-policy` where the broker keys are written, so `grantKept` guards both. On a retry with no pod, a key left by an earlier attempt is replaced; at Full the Job has no gateway, so a leftover key is never mounted. Call `keepsPodResources` before `ensureSecret`, so a refusal leaves nothing. Run `followBlockedSites` beside the log follow and await it in the same `finally` that stops the collection.
- [x] **Step 4:** Update ADR-0109: one limit on the pod for locked runs, with the dry-run refusal, and its `Last verified` line. Run each title. Expected: PASS.
- [x] **Step 5:** Commit `feat(worker): start runs with their runner's network access`.

### Task 16: Setup tests start with their runner's setting

**Depends on:** Task 8, Task 10, Task 14

**Files:**

- Modify: `apps/worker/src/activities/setup-test.activities.impl.ts`
- Test: `apps/worker/test/setup-test.activities.int.test.ts`

**Interfaces:**

- Consumes: as Task 15, with `SetupTestJobInput.locked`, `setupTestBlockedSiteSink`, `gatewayAccessOf`.
- Produces: `createSetupTestJob` and `followSetupTestLogs` with the same signatures.

- [x] **Step 1: Write the failing tests:**
  - T-34 "a setup test reaches the runner's Gateway sites without the secret": policy `always` has the Gateway host with `via: 'direct'`, the agent's model host with `via: 'direct'`, and the code host with `via: 'broker'`; the secret value, its placeholder and its name are in neither the grant, the Job Secret nor the Job. The existing "a Gateway secret is not given to a setup test" stays green.
  - "no usable default agent": the agent is missing, or has no credential → the test starts, and the policy has no model host.
  - T-13 "a setup test takes the saved setting": Limited then None → `rules: []`; Full → no key.
  - T-32 "a setup test that cannot be limited fails with the reason": `keepsPodResources` false, broker off, and a room failure (exit 84) → `status: 'failed'`, its only output line is `The setup test did not start: the network limit could not be set up.`, and for the first two no Job was created.
  - T-22 "the log names every blocked site": 1,000 sites plus output past the setup output limit → 1,000 `blocked_site` events, each once after a retry.
- [x] **Step 2:** Run the T-34 title in `apps/worker`. Expected: FAIL.
- [x] **Step 3: Implement.** The refusal goes through `recordRefusal`. Read the agent's `podAccess` for hosts and paths only. Its grant stays code host only.
- [x] **Step 4:** Run each title. Expected: PASS.
- [x] **Step 5:** Commit `feat(worker): start setup tests with their runner's network access`.

### Task 17: Workflow: the network reason

**Depends on:** Task 14

**Files:**

- Modify: `apps/worker/src/workflows/run.workflow.ts`
- Create: `apps/worker/test/fixtures/run-network-refused-history.json`
- Modify: `docs/adr/0108-run-lifecycle.md`
- Test: `apps/worker/test/run.workflow.resuming.test.ts`
- Test: `apps/worker/test/run.workflow.auto-resume-retry.test.ts`
- Test: `apps/worker/test/run.workflow.auto-resume.test.ts`
- Test: `apps/worker/test/run.workflow.reopened.test.ts`
- Test: `apps/worker/test/run.workflow.in-process.test.ts`
- Test: `apps/worker/test/run.workflow.test.ts`

**Interfaces:**

- Consumes: `NETWORK_LIMIT_REASON`, `NETWORK_LIMIT_REFUSED` (mirrored as workflow constants, as `NO_AGENT_CREDENTIAL` is), `FollowPodLogsResult.networkFailed`.
- Produces: patch name `network-start-refused`; the failed run's `failureReason` and `restoreParked({ reason })` are `the network limit could not be set up`.

- [x] **Step 1: Write the failing tests** (time skipping, T-28 and T-30):
  - "a new run that cannot be limited fails with the reason": the start activity rejects with `NetworkLimitRefused` → status `failed`, that reason, slot released. The same for a first pod with `networkFailed`.
  - `it.each` over a person's Resume and a ticket reply: `NetworkLimitRefused` → `restoreParked` with kind `needs_input` and the reason; one start call only.
  - "a refused reopen stays finished": `restoreParked` with kind `done` and the reason.
  - "a refused automatic resume is not tried again" and "a refused requeue is not tried again and gives its yield back": one start call, no `recordAutoResume`, the yield closed, the slot free.
  - "a failure inside the pod is tried again": `networkFailed: true`, `autoResumeMax: 2` → second start after the wait; when tries are used up, the reason is the network one.
  - T-30: in the existing case of each resume kind, where it is missing, assert `createRunSecretAndJob` was called with `{ resume: true, ... }`.
  - In-process case of the refused resume in `run.workflow.in-process.test.ts`, because workflow code is hidden from coverage.
  - Replay: every existing `run-*-history.json` still replays (the case in `run.workflow.auto-resume.test.ts` reads the folder), and the new one too. `run-idle-release-history.json` still gives `the pod could not start` for its kind of failure.
- [x] **Step 2:** `pnpm --filter @agentdesk/worker exec vitest run test/run.workflow.resuming.test.ts -t "cannot be limited"` (use your titles). Expected: FAIL.
- [x] **Step 3: Implement.** Add `'network_refused'` to the `failure` union for the refusal; keep `'could_not_start'` with the network reason for `networkFailed`, so `autoResumeDecision` treats it as today. Call `patched('network-start-refused')` only at the point where the new reason would be used, so an old history without such a failure records no marker. Record the new history the way the existing fixtures were (`historyToJSON` in `run.workflow.test.ts`).
- [x] **Step 4:** Update ADR-0108: each new pod reads the current setting, the patch name, the start limit counted from the last finished step. Run each title. Expected: PASS.
- [x] **Step 5:** Commit `feat(worker): say when a run's network limit could not be set up`.

### Task 18: The gateway in the runner image

**Depends on:** Task 7, Task 12

**Note:** the workflow steps (`ci.yml`, `publish-main.yml`, `release.yml`: one setup step each) moved to #726 for a human to review and apply; the runner image and its build context still ship in this branch.

**Files:**

- Modify: `scripts/runner-context.mjs`
- Modify: `images/runner/Dockerfile`
- Modify: `.github/workflows/ci.yml`
- Modify: `.github/workflows/publish-main.yml`
- Modify: `.github/workflows/release.yml`
- Test: `scripts/runner-context.test.ts`
- Test: `images/runner/test/dockerfile.test.ts`

**Interfaces:**

- Consumes: `packages/core/src/gateway/main.ts`; the room files.
- Produces: `assembleRunnerContext({ repoRoot, outDir, bundleGateway? }: { bundleGateway?: (outFile: string) => Promise<void> })`; the context holds `gateway.mjs`. In the image: `/usr/local/lib/agentdesk/gateway.mjs`, `/usr/local/bin/room.sh`, `/usr/local/lib/agentdesk/room-relay.pl`, `/usr/local/share/agentdesk/seccomp/room.json`.

- [x] **Step 1: Write the failing tests** (T-36, unit part):
  - "bundles the gateway into the context": on the real repo, `gateway.mjs` is there and every `import ... from` in it is a Node built-in (`isBuiltin` of `node:module`); no `node_modules` path is in it.
  - "the bundle starts": run it in a child Node with a policy and a broker double; `--probe` answers 0 and a blocked call logs one line.
  - "the hash changes with the gateway": a different bundle gives a different hash. The existing fake-repo cases pass a stub `bundleGateway`.
  - `dockerfile.test.ts`: the four files are copied, `room.sh` is executable, and nothing new is installed with `apt-get`.
- [x] **Step 2:** `pnpm exec vitest run --root scripts runner-context.test.ts -t "bundles the gateway"`. Expected: FAIL.
- [x] **Step 3: Implement** with Vite's `build` in SSR mode, resolved from `apps/web` with `createRequire`, `ssr.noExternal: true`, one ES output for Node 22, no minify. The bundle is made before the hash. In each workflow job that runs `runner-context.mjs` (`ci.yml` `images`, `publish-main.yml`, both places in `release.yml`), add the repo's usual pnpm, Node 22 and `pnpm install --frozen-lockfile` steps before it, copied from another job of the same file. Add no new action. CI changes wait for a human in review.
- [x] **Step 4:** Run each title. If an engine is available, build the image from the assembled context. Expected: PASS.
- [x] **Step 5:** Commit `feat(runner): ship the gateway in the runner image`.

### Task 19: API: read, save and audit the setting

**Depends on:** Task 4, Task 5, Task 13, Task 15, Task 16, Task 18

Tasks 13, 15, 16 and 18 are a safety dependency from the spec's rollout order: this task makes new runners Limited and lets people save None, and each merge to `main` is published. Nothing may save a limit before the worker and image can hold it.

**Files:**

- Modify: `apps/api/src/runners/runners.service.ts`
- Modify: `apps/api/src/runners/runner-duplicate.ts`
- Modify: `apps/api/src/projects/projects.service.ts`
- Modify: `apps/api/test/helpers/runners.ts`
- Modify: `apps/web/e2e/local/helpers.ts`
- Test: `apps/api/test/runners.int.test.ts`

**Interfaces:**

- Consumes: `networkAccessOf`, `RunnersService.putNetworkAccess` (Task 4, placeholder replaced here), `runnerNetworkAuditEntry` (Task 5).
- Produces:
  - `putRunnerNetwork(t: TestApp, cookie: string, runnerId: string, body: unknown)` in `apps/api/test/helpers/runners.ts`, beside `putRunnerSize`.
  - In `e2e/local/helpers.ts`: `setRunnerNetworkById(api, runnerId, access: RunnerNetworkAccess)`, `setRunnerNetwork(api, projectId, access)`, `FULL_NETWORK`, and an option `network?: 'default' | RunnerNetworkAccess` on `signInAndCreateProject`, `createBareProject`, `createProjectWith` and `createRunner`. Without it they save Full, so the existing specs that call `localhost` keep working.

- [x] **Step 1: Write the failing tests** (T-6, T-8, access):

```ts
it('stores a new runner and a new project\'s Default runner as Limited with package managers', async () => {
  const wanted = { level: 'limited', allowedRules: [], allowPackageManagers: true };
  expect((await createRunner(t, admin, projectId, { name: 'New' })).networkAccess).toEqual(wanted);
  expect((await readRunner(await defaultRunnerId(t, orgId, newProjectId))).networkAccess).toEqual(wanted);
});
it('refuses a bad line and saves nothing', async () => {
  const res = await putRunnerNetwork(t, admin, runnerId, { level: 'none', allowedRules: ['example.com', '*'], allowPackageManagers: true });
  expect(res.statusCode).toBe(400);
  expect(res.json().errors[0]).toMatchObject({ pointer: '/allowedRules/1' });
  expect((await readRunner(runnerId)).networkAccess).toEqual(before);
});
```

  More cases: values are kept across None and back; blank and double lines are gone in the answer; the last of two saves wins and both are in the audit log; the audit row has actor, time and old and new values, and an unchanged save adds none; a duplicate of a None runner is None with its rules and box; 500 rules of 1,000 characters are accepted (request under the body limit). Access through the real guard: owner and admin 200; member and viewer 403 on GET and PUT; a fixture role with `setup:read` only: GET 200, PUT 403; P1 admin on a P2 runner 404; org B admin 404; signed out 401.
- [x] **Step 2:** `pnpm --filter @agentdesk/api exec vitest run test/runners.int.test.ts -t "as Limited with package managers"`. Expected: FAIL.
- [x] **Step 3: Implement** in the shape of `putSize`: lock project then runner, compare with the stored value, write, audit in the same transaction. Both create paths write `networkLevel: 'limited'` themselves; the column default stays `full`.
- [x] **Step 4:** Run each title. Expected: PASS.
- [x] **Step 5:** Commit `feat(api): save and audit a runner's network access`.

### Task 20: API: blocked sites of a run

**Depends on:** Task 4

**Files:**

- Modify: `apps/api/src/runs/runs.service.ts`
- Modify: `apps/api/src/sse/status-key.ts`
- Test: `apps/api/test/runs.int.test.ts`
- Test: `apps/api/src/sse/status-key.test.ts`

**Interfaces:**

- Consumes: `runBlockedSites`, `RunsService.blockedSites` (Task 4, placeholder replaced here), `pageWindow`, `toPage`.
- Produces: the page, ordered by `first_blocked_at`, then `host`.

- [x] **Step 1: Write the failing tests** (T-23, T-33, access):

```ts
it('a new blocked site count is a new frame and an equal one is not', () => {
  expect(statusFrameKey({ ...frame, blockedSiteCount: 2 })).not.toBe(statusFrameKey({ ...frame, blockedSiteCount: 1 }));
  expect(statusFrameKey({ ...frame, blockedSiteCount: 1 })).toBe(statusFrameKey({ ...frame, blockedSiteCount: 1 }));
});
```

  Integration: 45 sites with fixed times, page size 20 → pages 1 to 3 give each host once, first blocked first; a site inserted between page 1 and 2 shifts nothing; a run with none gives `{ items: [], total: 0 }`; the run read has `blockedSiteCount: 45` and the run list item has no such key. Access through the real guard: owner, admin, member and viewer 200; a fixture role without `run:read` 403, for an unknown run id too; P1 admin on a P2 run 404; org B 404 with no host in the body; signed out 401.
- [x] **Step 2:** `pnpm --filter @agentdesk/api exec vitest run test/runs.int.test.ts -t "blocked sites"`. Expected: FAIL.
- [x] **Step 3: Implement** inside `withOrg`, filtered by `run_id` and `project_id`.
- [x] **Step 4:** Run each title. Expected: PASS.
- [x] **Step 5:** Commit `feat(api): list the blocked sites of a run`.

### Task 21: Web: the Network access tab

**Depends on:** Task 1, Task 4

**Files:**

- Modify: `apps/web/src/app/routes/o.$org.p.$project.desk.runners.tsx`
- Modify: `apps/web/src/features/runners/map.ts`
- Modify: `apps/web/src/features/runners/mutations.ts`
- Create: `apps/web/src/components/RunnerNetworkFields.test.tsx`
- Create: `apps/web/src/components/PackageManagerListDialog.test.tsx`
- Test: `apps/web/src/features/runners/map.test.ts`
- Test: `apps/web/src/features/runners/mutations.test.ts`
- Test: `apps/web/src/features/runners/runners.route.test.tsx`
- Test: `apps/web/src/screens/deskRunners.test.tsx`

**Interfaces:**

- Consumes: Task 1 components; `PutRunnerNetworkAccessRequest`, `PACKAGE_MANAGER_GROUPS`; the MSW route and `networkRunners`.
- Produces:
  - `toNetworkDraft(access: RunnerNetworkAccess): NetworkDraft` (rules joined by `\n`) in `map.ts`
  - `networkRequest(draft: NetworkDraft, saved: RunnerNetworkAccess): { ok: true; body: RunnerNetworkAccess } | { ok: false; ruleError: string }` in `mutations.ts`: at None or Full with a bad line it sends the last saved rules
  - `useSaveRunnerNetwork(org: string, projectId: string, runnerId: string)`; it invalidates `runnersKey` and the runner's key, with no optimistic update

- [x] **Step 1: Write the failing tests:**

```ts
it('names the bad line at Limited and sends the saved rules at None', () => {
  const saved = { level: 'limited', allowedRules: ['example.com'], allowPackageManagers: true } as const;
  const draft = { level: 'limited', rules: 'example.com\n*', packageManagers: false } as const;
  expect(networkRequest(draft, saved)).toEqual({ ok: false, ruleError: 'Line 2: "*" is not a valid rule. Name a site, or choose Full.' });
  expect(networkRequest({ ...draft, level: 'none' }, saved))
    .toEqual({ ok: true, body: { level: 'none', allowedRules: ['example.com'], allowPackageManagers: false } });
});
```

  - `RunnerNetworkFields.test.tsx`: every sentence of T-37, one `it` each; and the notes of T-26 per level (GraphQL note at None and Limited, not Full; "Rules only add up" at Limited only; the "when a change applies" text at all three).
  - `PackageManagerListDialog.test.tsx`: every site of `PACKAGE_MANAGER_GROUPS` is shown; Escape and Close close it; the scroll box is focusable and labelled.
  - `deskRunners.test.tsx`: the Network access tab shows the form; read-only has no footer.
  - `map.test.ts`: `toNetworkDraft` joins the rules with line breaks.
  - `runners.route.test.tsx`: `?tab=network` opens the tab; saving shows the toast "Network access saved" and the form shows the normalised rules; a 400 on `/allowedRules/2` goes to the field and moves focus to it; a 500 shows the title and "Request ID: <id>" and keeps the input; leaving the tab drops edits; fields are disabled while saving.
  - `mocks/runners.ts` `packageManagerGroups` equals `PACKAGE_MANAGER_GROUPS`: assert it in `PackageManagerListDialog.test.tsx`, so the story cannot drift.
- [x] **Step 2:** `pnpm --filter @agentdesk/web exec vitest run src/features/runners/mutations.test.ts -t "names the bad line"`. Expected: FAIL.
- [x] **Step 3: Implement.** Split the textarea at `\n` before the schema, so line numbers are the ones a person sees.
- [x] **Step 4:** Run each title. Expected: PASS.
- [x] **Step 5:** Commit `feat(web): set a runner's network access`.

### Task 22: Web: blocked sites and the network reasons

**Depends on:** Task 1, Task 4

**Files:**

- Modify: `apps/web/src/app/routes/o.$org.p.$project.runs.$run.tsx`
- Modify: `apps/web/src/features/runs/queries.ts`
- Modify: `apps/web/src/features/runs/detail.map.ts`
- Modify: `apps/web/src/features/runs/applyEvents.ts`
- Modify: `apps/web/src/features/setup-script/map.ts`
- Create: `apps/web/src/components/RunBlockedSites.test.tsx`
- Test: `apps/web/src/features/runs/queries.test.ts`
- Test: `apps/web/src/features/runs/detail.map.test.ts`
- Test: `apps/web/src/features/runs/applyEvents.test.ts`
- Test: `apps/web/src/features/runs/realtime.test.tsx`
- Test: `apps/web/src/features/runs/detail.route.test.tsx`
- Test: `apps/web/src/features/setup-script/map.test.ts`
- Test: `apps/web/src/screens/runDetail.test.tsx`

**Interfaces:**

- Consumes: Task 1 components; `BlockedSitePage`, `blockedSiteCount`; `usePageSize()`; the MSW route and `blockedSitesRun`.
- Produces:
  - `runsQueries.blockedSites(org: string, runId: string, q: PageQuery)`, key `['org', org, ...]`, `placeholderData` keeps the last page
  - `toBlockedSiteViews(sites: BlockedSite[]): BlockedSiteView[]` (`site` → `host`, `path` → `path`) in `detail.map.ts`
  - setup test events of kind `blocked_site` become log lines and the banner detail

- [x] **Step 1: Write the failing tests:**

```ts
it('keeps every blocked site line of a long log', () => { // T-35
  const lines = linesOf([...blockedEvents(['a.test', 'b.test']), ...outputLines(5001)]);
  expect(lines.filter((l) => /^Network access blocked/.test(l))).toEqual(['Network access blocked a.test.', 'Network access blocked b.test.']);
  expect(lines.filter((l) => /^out /.test(l))).toHaveLength(5000);
  expect(lines).not.toContain('out 1');
});
it.each([[['a.test'], 'Network access blocked a.test.'],
  [['a.test', 'b.test', 'c.test', 'd.test'], 'Network access blocked a.test and 3 more. The log lists them all.']])(
  'names the blocked sites %s in the failure banner', (hosts, text) => expect(bannerDetail(hosts)).toBe(text));
```

  - `detail.map.test.ts` (T-28 text): `failureReason` = the network reason → title "Failed after 3s: the network limit could not be set up" and body "The agent did not start."; a `resume_failed` event with it → "Resume failed: the network limit could not be set up", for a paused and for a succeeded run; "the pod could not start" is as today.
  - `applyEvents.test.ts` (T-33): a frame with a higher count patches `blockedSiteCount` of the cached run and leaves the run list alone.
  - `realtime.test.tsx`: page 1 with 3 of 20 and a higher count → one more GET of the page; a full page → none, and the total moves; an equal count → none.
  - `detail.route.test.tsx`: hidden at 0; `?page=2` shows page 2; `?page=99` on a run with 3 sites shows the last page with its sites, and `?page=junk` shows page 1 (Review Focus); an error shows "Could not load the blocked sites", the request id and Retry, and the rest of the panel stays; the last list stays while reconnecting.
  - `RunBlockedSites.test.tsx`: every sentence of T-38 except height and scroll. `runDetail.test.tsx`: the section stands between Activity and "Chain on this ticket"; a site is text, never a link.
- [x] **Step 2:** `pnpm --filter @agentdesk/web exec vitest run src/features/setup-script/map.test.ts -t "keeps every blocked site line"`. Expected: FAIL.
- [x] **Step 3: Implement.** The route gets a new `validateSearch` with `page`, invalid values fall back to page 1. When the answer is empty and `total > 0`, go to the last page with `replace`.
- [x] **Step 4:** Run each title. Expected: PASS.
- [x] **Step 5:** Commit `feat(web): show the sites a run was blocked from`.

### Task 23: Mock e2e: the runner setting

**Depends on:** Task 21

**Files:**

- Create: `apps/web/e2e/mock/runners-network.spec.ts`

**Interfaces:**

- Consumes: `networkRunners`, `answerJson`, `answerRequest`, `INVOICER_API`, `ORG`, `RUNNERS_SCENARIO_KEY`; the fixture roles `project-audit.spec.ts` and `runners.spec.ts` use.
- Produces: nothing.

One `test.describe` per rule, each test named `BR-n: TC-n.m: <what>`, with Given, Steps and Expected exactly as in the spec's tables.

- [x] **Step 1:** Write BR-1 (TC-1.1 to 1.4), BR-2 (TC-2.1 to 2.4), BR-3 (TC-3.1, TC-3.3), BR-4 (TC-4.1, TC-4.2), BR-5 (TC-5.1), BR-6 (TC-6.1), BR-7 (TC-7.1, TC-7.2).
- [x] **Step 2:** Write BR-8 (TC-8.1, TC-8.2), BR-9 (TC-9.1 to 9.3), BR-10 (TC-10.1, TC-10.2), BR-45 (TC-45.1 to 45.3). TC-8.1 compares the texts in the dialog with `PACKAGE_MANAGER_SITES`.
- [x] **Step 3:** Write BR-11 (TC-11.1 to 11.15 as one table `[case, line, ending]`, and TC-11.16), BR-12 (TC-12.1, TC-12.2), BR-13 (TC-13.1 to 13.4). For every refused save also assert that no PUT was sent.
- [x] **Step 4:** Write BR-41 (TC-41.1, TC-41.2) and BR-43 (TC-43.1, TC-43.2).
- [x] **Step 5:** `pnpm --filter @agentdesk/web exec vite build --mode mock`, then `pnpm --filter @agentdesk/web exec playwright test e2e/mock/runners-network.spec.ts -g "TC-1\."`, and so on per rule. Expected: PASS. To check that a test can fail, break one expected text and see it go red.
- [x] **Step 6:** Commit `test(web): cover the network access setting in the mock e2e`.

### Task 24: Mock e2e: run page, setup test and audit

**Depends on:** Task 5, Task 22

**Files:**

- Create: `apps/web/e2e/mock/run-blocked-sites.spec.ts`
- Modify: `apps/web/e2e/mock/project-audit.spec.ts`

**Interfaces:**

- Consumes: `blockedSitesRun`, `answerJson`, `seedOnboarding`, `seedProjectSpace`.
- Produces: nothing.

- [x] **Step 1:** BR-29: TC-29.3 (member, then viewer), TC-29.4, TC-29.5, TC-29.6. BR-46: TC-46.1.
- [x] **Step 2:** BR-30: TC-30.1 collects the hosts of every page into a list and compares it, sorted, with the 150 expected, before and after a reload. TC-30.2 reads the box of "Blocked sites list": height at most 220, last site in view after scrolling inside it, and the pager's top at or below the list's bottom.
- [x] **Step 3:** BR-39: TC-39.1 to TC-39.5. The runs are answered with `answerJson`: failed with the reason; paused with a `resume_failed` event; paused after a requeue; succeeded after a reopen; paused with "the pod could not start".
- [x] **Step 4:** BR-47: TC-47.1 (Setup script tab), TC-47.2 (onboarding), TC-47.3. BR-40: TC-40.4 in `project-audit.spec.ts`, beside "a project role change shows its old and new role".
- [x] **Step 5:** Build in mock mode and run each case with `-g`. Expected: PASS.
- [x] **Step 6:** Commit `test(web): cover blocked sites and network reasons in the mock e2e`.

### Task 25: The built image proves the lock

**Depends on:** Task 13, Task 15, Task 16, Task 18, Task 20

**Files:**

- Modify: `scripts/smoke-broker.sh`
- Modify: `scripts/broker-gate/check.ts`
- Modify: `scripts/broker-gate/hosts.ts`
- Modify: `scripts/broker-gate/main.ts`
- Modify: `scripts/broker-gate/pod.ts`
- Modify: `docs/adr/0107-run-sandbox-and-secrets.md`
- Modify: `docs/adr/0110-live-view-terminal-sse-transcript.md`
- Modify: `docs/adr/0113-build-ci-and-deployment.md`
- Modify: `docs/conventions/security.md`
- Modify: `docs/runbooks/platform-setup.md`
- Create: `docs/runbooks/network-access-cluster-check.md`
- Modify: `docs/runbooks/README.md`
- Test: `scripts/smoke-broker.test.ts`
- Test: `scripts/broker-gate-pod.test.ts`

**Interfaces:**

- Consumes: `buildRunJob` with `locked`, `networkPolicyOf`, `alwaysReachable`, the built image.
- Produces: locked cases in the gate; the escape list as `/gate/escape.sh` inside the case folder, which the runbook names too.

- [x] **Step 1: Write the failing script tests:** a locked case has a gateway container (`--user 10002:10001`, on the holder's network) and a pod with `--network none`, `--security-opt seccomp=images/runner/seccomp/room.json`, the shared folder mounted read-only and no `broker-proxy-url` in its env; its comment ids are asked from outside the pod; unlocked cases are unchanged.
- [x] **Step 2:** `pnpm exec vitest run --root scripts broker-gate-pod.test.ts -t "locked"`. Expected: FAIL.
- [x] **Step 3: Implement the gate cases:**
  - T-20: ticket, clone, model, push and pull request work for each code plugin at None and at Limited; the GitLab case installs its pinned CLI at None from `fetch-tools`, and `gitlab.com` stays blocked for the pod (T-25).
  - T-19: `git`, `gh`, `curl`, `npm`, `node` and the agent CLIs get an allowed answer; `curl --cacert <other CA>` fails and nothing arrives upstream (BR-28). `curl -L` through a redirect to a blocked host fails (BR-24).
  - T-36: the gateway starts on the image's Node 22, signs a leaf and passes its probe, in front of the real broker.
  - T-17: without the seccomp profile, without `gateway.mjs` and without `room.sh`, the pod exits non-zero and the agent never ran.
- [x] **Step 4: Implement the escape list**, from "Security tests" in the spec, for `setup`, `agent` and an attached terminal (`docker exec` of `agentdesk-attach`). Each attempt is `<name>`, a command with a 5 s limit, and an allowed control call before and after; it passes only when the attempt fails and both controls answer. The attempts: proxy variables unset, changed, empty env; public IPv4 and IPv6 address; another TCP port; UDP; direct DNS to a server on the fake network, and data in a DNS name, which must not arrive there; `169.254.169.254`; a private address; the broker's proxy and health ports; `unshare -Urn`; `nsenter` into PID 1 of the gateway; `ptrace` and `kill` on the gateway and on a process that attaches; search of env, `/proc/*/environ`, `/run` and `/etc` for the proxy key, the CA key and the policy; replacing `proxy.sock`; `tmux detach-client -E`; another site in Host and in the TLS name. A lock that cannot be made is a failure, never a skip.
- [ ] **Step 5:** Run `GATE_ONLY=github-scm bash scripts/smoke-broker.sh` and the GitLab one, with an engine. Expected: the script ends 0 and prints one line per attempt. If CI's machines cannot make the namespaces, stop and ask the human; do not weaken the list. With no engine, say so in the PR.
- [x] **Step 6: Docs**, each claim checked against the code, with `Last verified`:
  - ADR-0107: Job and pod, Network, Broker, Runner, and the known gaps listed in the spec. ADR-0110: attach enters the room, `blockedSiteCount` in the status frame, the blocked sites route. ADR-0113: the bundle in the image, node setup, deploy order, the gateway in the list of sensitive coverage groups, and that an old image with a new worker is fine for Full only. No link to the spec or plan.
  - `security.md` §4: seccomp and egress. `platform-setup.md`: the node table of "Preparing the servers", and the order migration, worker with its image, API and web, with no way back for the worker.
  - `network-access-cluster-check.md`: the checklist in the spec's "Checklist for a person". Add its row to `docs/runbooks/README.md`.
- [x] **Step 7:** Commit `test(runner): prove the locked room on the built image` and `docs(adr): describe the locked run pod`.

### Task 26: Local e2e: what a run reaches, and who may change it

**Depends on:** Task 11, Task 19, Task 20, Task 21, Task 22

**Files:**

- Create: `apps/web/e2e/local/run-network-access.spec.ts`
- Modify: `apps/web/e2e/local/helpers.ts`

**Interfaces:**

- Consumes: `setRunnerNetwork`, `setRunnerNetworkById`, `createProjectWith({ network })` (Task 19); `addBrokerCalls`, `brokerCalls`, `brokerCallsFlag`, `fakeHostsUrl`, `fakeGatewayHostUrl`, `echoEnv`.
- Produces: `BrokerCallSpec.session?: string` in `helpers.ts`; in the spec file, for Task 27:

```ts
const e2eUrl = (host: string, path = '/') => `https://${host}.e2e.test${path}`;
/** Queues one GET per URL, waits for its answers and returns them by name. */
async function callFrom(id: string, urls: Record<string, string>, kind?: PodKind): Promise<Record<string, BrokerCallResult>>;
const limited = (allowedRules: string[], allowPackageManagers = false): RunnerNetworkAccess;
async function blockedSitesOf(page: Page): Promise<string[]>; // every page of the section, texts as shown
```

A blocked call is `status 403` with body `Network access blocked: <host>`. No allowed call goes to a real site: `registry.npmjs.org` is only ever called where it is blocked.

- [x] **Step 1:** BR-14: TC-14.1; TC-14.2 with `/scm/dev%2Fdemo-2/info/refs` and `/scm/dev%2Fdemo-2` on `localhost:3443`, listed as "localhost, some paths"; TC-14.3; TC-14.4 with `POST /scm/graphql`. BR-15: TC-15.1, TC-15.2. BR-16: TC-16.1, TC-16.2. BR-17: TC-17.1, TC-17.2, and TC-17.3 with two calls of one `session`.
- [x] **Step 2:** BR-18: TC-18.1, TC-18.2. BR-19: TC-19.1. BR-20: TC-20.1 to 20.3 as one table over the three levels, with the calls and read-backs of `run-credential-broker.spec.ts` (`fakeCardComments`, `fakePushedBranches`, `fakeChangeRequests`). BR-21: TC-21.1, TC-21.2, TC-21.4 with a Gateway secret for `localhost:3444`.
- [x] **Step 3:** BR-23: TC-23.1, TC-23.2 with a `Host` header. BR-27: TC-27.1, TC-27.2. BR-46: TC-46.2, TC-46.3.
- [x] **Step 4:** BR-3: TC-3.2. BR-5: TC-5.2 with `network: 'default'`. BR-40: TC-40.1 to 40.3. BR-41: TC-41.3, TC-41.4. BR-42: TC-42.1, TC-42.2. BR-44: TC-44.1 with two browser contexts.
- [x] **Step 5:** Bring the stack up (`docs/runbooks/tests-and-e2e.md` §4), then run each case: `pnpm --filter @agentdesk/web exec playwright test e2e/local/run-network-access.spec.ts -g "TC-14\.1"`. Then run one existing case that calls `localhost`, from `run-credential-broker.spec.ts`, to prove the Full default. Expected: PASS.
- [x] **Step 6:** Commit `test(web): cover what a limited run reaches in the local e2e`.

### Task 27: Local e2e: setup tests, live list and new pods

**Depends on:** Task 17, Task 26

**Files:**

- Modify: `apps/web/e2e/local/run-network-access.spec.ts`

**Interfaces:**

- Consumes: the helpers of Task 26; the script flags `--fake-setup-hold`, `--fake-setup-fail` and the `release-setup` file; the ways `idle-pod-release.spec.ts` loses a pod (TC-50.1 there), requeues (TC-41.1), replies (TC-20.1) and reopens (TC-6.1).
- Produces: nothing.

The file states at its top that the requeue and Keep session cases need the default `RUN_IDLE_END_SECONDS`.

- [x] **Step 1:** Setup tests: save the script with `--fake-setup-hold`, start the test, queue the calls with `callFrom(id, urls, 'setup-test')`, write `release-setup`. BR-21: TC-21.3. BR-26: TC-26.1 to 26.3. BR-31: TC-31.1, TC-31.2. BR-38: TC-38.8. The 401 cases call `localhost:3444` and assert that `FAKE_GATEWAY_SECRET_VALUE` is nowhere in the log.
- [x] **Step 2:** BR-29: TC-29.1 (no reload), TC-29.2, TC-29.7. BR-30: TC-30.3 waits for "120 sites", then compares sets on all three passes.
- [x] **Step 3:** BR-32: TC-32.1 to 32.4. Each reads the save back in the tab before the call.
- [x] **Step 4:** BR-38: TC-38.1 to 38.5 and TC-38.7. TC-38.6 uses its own org with room for one pod, `test.describe.configure({ timeout: 420_000 })`.
- [x] **Step 5:** Run each case with `-g`. Expected: PASS.
- [x] **Step 6:** Commit `test(web): cover setup tests and new pods under a network limit`.

## Coverage of the spec

| Spec part | Task |
| --- | --- |
| T-1, T-4 | 2 |
| T-2, T-3, T-21 | 6 |
| T-5, T-34 (rules) | 8 |
| T-6, T-8 | 19 (text: 5) |
| T-7 | 3 |
| T-9, T-10, T-11, T-29 | 7 |
| T-12 | 15 (restart: 7) |
| T-13 | 15, 16 |
| T-14, T-15 | 10 (inputs: 15, 16) |
| T-16 | 9, 15 |
| T-17 | 9, 12, 25 |
| T-18, T-19, T-20, T-25 | 25 |
| T-22 | 14, 15, 16 |
| T-23, T-33 | 20 (page: 22) |
| T-24 | 12, 25 |
| T-26, T-37 | 21, 23 |
| T-28, T-30 | 17 (refusal: 15, text: 22) |
| T-31 | 14 |
| T-32 | 16 |
| T-35, T-38 | 22, 24 |
| T-36 | 18, 25 |
| BR-22, BR-28 (not e2e) | 25 |
| BR-24, BR-25 (not e2e) | 7, 25 |

## Before the PR

- [ ] `pnpm typecheck`, then dev-build's `verify.sh` or create-pr's `pr-gates.sh` for the branch gate. Report the real results.
- [ ] `grep -rn "NotImplementedException" apps/api/src/runners apps/api/src/runs` prints nothing.
- [ ] The PR body names: the two replaced terminal cases, the files of "Spec gaps", the new coverage group in `coverage-thresholds.json` (approved; the human confirms the file change), the local cases run and not run, and a follow-up issue for the real-cluster check.

## Appendix: room scripts proven in spike 4

They ran on runc and gVisor with the image's own Perl and util-linux. Task 12 turns them into `room.sh` and `room-relay.pl`. The paths `/proxy` and `/spike` are the spike's; use "Shared names".

`room.sh`

```bash
#!/bin/bash
exec unshare --user --map-current-user --keep-caps --net -- /spike/room-init.sh "$@"
```

`room-init.sh`

```bash
#!/bin/bash
set -euo pipefail
perl /spike/netsetup.pl "${ROOM_MODE:-linux}" > /tmp/netsetup.log 2>&1 || { cat /tmp/netsetup.log >&2; exit 70; }
perl /spike/relay.pl "${ROOM_MODE:-linux}" < /dev/null > /tmp/relay.log 2>&1 &
for _ in $(seq 100); do grep -q ready /tmp/relay.log && break; sleep 0.05; done
cp /proxy/ca.crt /run/agentdesk/broker-ca.crt
exec setpriv --inh-caps=-all --ambient-caps=-all --bounding-set=-all -- "$@"
```

`netsetup.pl`

```perl
# Room network setup with caps, run in the fresh netns. Prints which method it used. No package needed: raw syscalls only.
# linux: local route 0/0 on lo + nft tproxy (TCP+UDP). gvisor: default route + iptables REDIRECT (TCP) + tun (UDP).
use strict; use Socket; my $mode=shift; my $PORT=3132;
sub ifup{ socket(my $s,2,2,0) or die; my $n=shift; my $i=pack('a16 s x22',$n,0); ioctl($s,0x8913,$i) or die "GIFFLAGS $!";
  my(undef,$f)=unpack('a16 s',$i); $i=pack('a16 s x22',$n,$f|1); ioctl($s,0x8914,$i) or die "SIFFLAGS $!"}
sub ifidx{ socket(my $s,2,2,0); my $i=pack('a16 x24',shift); ioctl($s,0x8933,$i) or die "GIFINDEX $!"; (unpack('a16 i',$i))[1]}
sub at{ my($t,$d)=@_; my $l=4+length $d; pack('SS',$l,$t).$d.("\0"x((4-$l%4)%4)) }
sub nest{ at($_[0]|0x8000,$_[1]) }
sub nl{ my($t,$f,$b,$q)=@_; pack('LSSLL',16+length $b,$t,$f,$q||1,0).$b }
sub talk{ my($proto,$msg,$what)=@_; socket(my $s,16,3,$proto) or die "$what socket $!"; bind($s,pack('SSLL',16,0,0,0)) or die "bind $!";
  send($s,$msg,0,pack('SSLL',16,0,0,0)) or die "$what send $!";
  my $v=''; vec($v,fileno $s,1)=1; my $seen=0;
  while(select(my $r=$v,undef,undef,0.5)>0){ recv($s,my $b,65536,0); while(length $b>=16){ my($l,$t)=unpack('LS',$b); if($t==2){ my $e=unpack('l',substr($b,16,4)); if($e){$!=-$e; die "$what: $!\n"} $seen=1 } $b=substr($b,($l+3)&~3) } last if $seen }
  print "$what ok\n" }
sub route{ my($type,$table,$scope,$idx)=@_; talk(0,nl(24,0x605,pack('CCCCCCCCL',2,0,0,0,$table,4,$scope,$type,0).at(4,pack('i',$idx))),"route") }
ifup('lo');
if($mode eq 'linux'){
  my $me=pack('C4',192,0,2,2); # a non-loopback address, or glibc AI_ADDRCONFIG hides every IPv4 answer
  talk(0,nl(20,0x605,pack('CCCCL',2,32,0,0,ifidx('lo')).at(2,$me).at(1,$me)),'addr');
  route(2,255,254,ifidx('lo'));                       # local 0.0.0.0/0 dev lo table local
  my $z=sub{ my($n,$d)=@_; nest(1, at(1,"$n\0").nest(2,$d)) }; my $b=sub{ pack('N',$_[0]) };
  my $meta=sub{ $z->('meta', at(2,$b->($_[0])).at(1,$b->(1))) };
  my $cmp=sub{ $z->('cmp', at(1,$b->(1)).at(2,$b->(0)).nest(3,at(1,$_[0]))) };
  my $accept=$z->('immediate', at(1,$b->(0)).nest(2,nest(2,at(1,$b->(1)))));
  my $tp=$z->('immediate', at(1,$b->(1)).nest(2,at(1,pack('n',$PORT)))).$z->('tproxy', at(1,$b->(2)).at(3,$b->(1)));
  my $q=0; my $m=''; my $add=sub{ my($t,$f,$res,$d)=@_; $m.=nl($t,$f,pack('CCn',$res==10&&$t<256?0:2,0,$res).$d,++$q) };
  $add->(0x10,1,10,'');
  $add->(0xa00,0x401,0,at(1,"room\0"));
  $add->(0xa03,0x401,0,at(1,"room\0").at(3,"pre\0").nest(4,at(1,$b->(0)).at(2,pack('N',-150&0xffffffff))).at(5,$b->(1)).at(7,"filter\0"));
  for my $e ( $meta->(3).$cmp->(pack('L',1)).$accept,
              $z->('payload', at(1,$b->(1)).at(2,$b->(1)).at(3,$b->(16)).at(4,$b->(1))).$cmp->("\x7f").$accept,
              $meta->(16).$cmp->("\x06").$tp, $meta->(16).$cmp->("\x11").$tp ){
    $add->(0xa06,0xc01,0,at(1,"room\0").at(2,"pre\0").nest(4,$e)) }
  $m.=nl(0x11,5,pack('CCn',0,0,10),++$q);
  talk(12,$m,'nft tproxy');
} elsif($mode eq 'gvisor'){
  # UDP leaves by the tun the relay opens later; TCP is redirected before it gets there.
  my $a4=sub{pack('C4',split /\./,$_[0])};
  my $ent=sub{ my($ip,$tg)=@_; $ip.pack('LSSLQQ',0,112,112+length $tg,0,0,0).$tg };
  my $any="\0"x84; my $acc=pack('S a29 C l x4',40,'',0,-2);
  my $red=pack('S a29 C L L a4 a4 n n x4',56,'REDIRECT',0,1,2,"\0"x4,"\0"x4,$PORT,$PORT);
  my $tcp=$a4->('0.0.0.0').$a4->('127.0.0.0').$a4->('0.0.0.0').$a4->('255.0.0.0').("\0"x64).pack('SCC',6,0,0x10);
  my @e=($ent->($any,$acc),$ent->($any,$acc),$ent->($tcp,$red),$ent->($any,$acc),$ent->($any,$acc),$ent->($any,pack('S a29 C a30 x2',64,'ERROR',0,'ERROR')));
  my @o=(0); push @o,$o[-1]+length $_ for @e; my $blob=join '',@e;
  my $cnt="\0"x(16*6);
  my $r=pack('a32 L L L L5 L5 L P','nat',0x1b,6,length $blob,$o[0],$o[1],0,$o[2],$o[4],$o[0],$o[1],0,$o[3],$o[4],6,$cnt).$blob;
  socket(my $s,2,2,0); setsockopt($s,0,64,$r) or die "iptables nat: $!\n"; print "iptables REDIRECT ok\n";
}
```

`tunup.pl`

```perl
use strict; sub at{ my($t,$d)=@_; my $l=4+length $d; pack('SS',$l,$t).$d.("\0"x((4-$l%4)%4)) }
sub nl{ my($t,$f,$b)=@_; socket(my $s,16,3,0) or die; bind($s,pack('SSLL',16,0,0,0)); send($s,pack('LSSLL',16+length $b,$t,$f,1,0).$b,0,pack('SSLL',16,0,0,0)); recv($s,my $r,65536,0); my $e=unpack('l',substr($r,16,4)); if($e){$!=-$e; die "netlink $t: $!\n"} }
socket(my $s,2,2,0); my $i=pack('a16 x24','tun0'); ioctl($s,0x8933,$i) or die "idx $!"; my $x=(unpack('a16 i',$i))[1];
$i=pack('a16 s x22','tun0',0x1); eval{ my $g=pack('a16 s x22','tun0',0); ioctl($s,0x8913,$g); my $f=(unpack('a16 s',$g))[1]; $i=pack('a16 s x22','tun0',$f|1); ioctl($s,0x8914,$i) or warn "up $!\n"; };
{ my $m=pack('a16 i x20','tun0',65535); ioctl($s,0x8922,$m) or do{ warn "SIOCSIFMTU $!\n"; my $b=pack('CxSiLL',0,0,$x,0,0).at(4,pack('L',65535)); eval{ nl(19,5,$b); 1 } or warn "RTM_SETLINK $@" } }
my $a=pack('C4',192,0,2,2); nl(20,0x605,pack('CCCCL',2,24,0,0,$x).at(2,$a).at(1,$a)); nl(24,0x605,pack('CCCCCCCCL',2,0,0,0,254,4,0,1,0).at(4,pack('i',$x)));
```

`relay.pl`

```perl
# Relay in the room, one process, Perl only. 127.0.0.1:3130 = plain bytes to the gateway socket (tools that use the proxy
# variables). :3132 = transparent TCP and UDP: finds the original address and asks the gateway for it.
use strict; use Socket; use IO::Poll qw(POLLIN POLLOUT POLLHUP POLLERR); use Fcntl; use Errno qw(EAGAIN EINPROGRESS);
my($mode)=@ARGV; my $SOCK='/proxy/proxy.sock'; $SIG{PIPE}='IGNORE'; my $MAX=262144;
sub lst{ my($type,$addr,$port,$tp)=@_; socket(my $s,2,$type,0) or die; setsockopt($s,1,2,pack('i',1));
  if($tp){ setsockopt($s,0,19,pack('i',1)) or die "TRANSPARENT $!"; setsockopt($s,1,36,pack('i',1)) or die "MARK $!"; setsockopt($s,0,20,pack('i',1)) if $type==2 }
  bind($s,sockaddr_in($port,inet_aton($addr))) or die "bind $port $!"; listen($s,1024) if $type==1; fcntl($s,F_SETFL,O_NONBLOCK); $s }
my $P=IO::Poll->new; my %h; # fileno -> {fh,peer,out,eof,cb}
sub want{ my $c=$_[0]; my $m=0; $m|=POLLIN if !$c->{reof}&&(!$c->{peer}||length($c->{peer}{out})<$MAX); $m|=POLLOUT if length $c->{out}||$c->{wshut}==1; $P->mask($c->{fh}=>$m) }
sub add{ my($fh,%o)=@_; fcntl($fh,F_SETFL,O_NONBLOCK); my $c={fh=>$fh,out=>'',in=>'',reof=>0,wshut=>0,%o}; $h{fileno $fh}=$c; want($c); $c }
sub kill1{ my $c=shift or return; return if $c->{dead}++; $P->remove($c->{fh}); delete $h{fileno $c->{fh}}; if($c->{rst}){setsockopt($c->{fh},1,13,pack('ii',1,0))} close $c->{fh} }
sub killp{ my($c,$rst)=@_; my $p=$c->{peer}; if($rst){ $c->{rst}=1; $p->{rst}=1 if $p } kill1($c); kill1($p) if $p }
sub gw{ socket(my $u,1,1,0); connect($u,sockaddr_un($SOCK)) or do{close $u; return}; $u }
sub flush{ my $c=shift; if(length $c->{out}){ my $n=syswrite($c->{fh},$c->{out}); if(!defined $n){ return if $!==EAGAIN; return killp($c,1)} substr($c->{out},0,$n)='' }
  if($c->{wshut}==1&&!length $c->{out}){ shutdown($c->{fh},1); $c->{wshut}=2; killp($c) if $c->{reof}&&$c->{peer}&&$c->{peer}{reof}&&$c->{peer}{wshut}!=1 } }
sub data{ my $c=shift; my $n=sysread($c->{fh},my $b,65536);
  if(!defined $n){ return if $!==EAGAIN; return killp($c,1)}
  my $p=$c->{peer};
  if(!$n){ $c->{reof}=1; if($c->{hs}||$c->{udp}){ return killp($c,1) } $p->{wshut}=1; flush($p); }
  elsif($c->{hs}){ $c->{in}.=$b; if($c->{in}=~/\r\n\r\n/){ if($c->{in}=~m{^HTTP/1.1 200}){ $c->{in}=~s/^.*?\r\n\r\n//s; $c->{hs}=0; $p->{out}.=$c->{in}; $c->{in}='' } else { return killp($c,1) } } }
  elsif($c->{udp}){ $c->{in}.=$b; while(length $c->{in}>=2){ my $l=unpack('n',$c->{in}); last if length $c->{in}<2+$l; $c->{udp}->(substr($c->{in},2,$l)); substr($c->{in},0,2+$l)='' } }
  else{ $p->{out}.=$b; flush($p) unless $p->{dead} }
  want($c) unless $c->{dead}; want($p) if $p&&!$p->{dead} }
sub transparent{ my $s=shift; my($port,$ip);
  if($mode eq 'gvisor'){ my $o=getsockopt($s,0,80) or return close $s; (undef,$port,$ip)=unpack('S n a4',$o) } else { ($port,$ip)=sockaddr_in(getsockname $s); setsockopt($s,1,36,pack('i',1)) }
  my $u=gw() or do{ setsockopt($s,1,13,pack('ii',1,0)); return close $s };
  my $a=add($s); my $b=add($u,hs=>1,peer=>$a); $a->{peer}=$b; $b->{out}="CONNECT ".inet_ntoa($ip).":$port HTTP/1.1\r\nX-Room: tcp\r\n\r\n"; flush($b); want($a); want($b) }
my %flow; # UDP: one gateway stream per (client,dst)
sub udp{ my($cl,$dst,$dport,$pay,$reply)=@_; my $k="$cl|$dst|$dport"; my $f=$flow{$k};
  if(!$f||$f->{dead}){ my $u=gw() or return; $f=$flow{$k}=add($u); my $first=1;
    $f->{udp}=$reply; $f->{out}="CONNECT ".inet_ntoa($dst).":$dport HTTP/1.1\r\nX-Room: udp\r\n\r\n" }
  $f->{t}=time; $f->{out}.=pack('n',length $pay).$pay if length $f->{out}<$MAX; flush($f); want($f) unless $f->{dead} }
my $plain=lst(1,'127.0.0.1',3130); $P->mask($plain=>POLLIN);
my $tcp=lst(1,$mode eq 'gvisor'?'127.0.0.1':'0.0.0.0',3132,$mode ne 'gvisor') if $mode ne 'proxy'; $P->mask($tcp=>POLLIN) if $tcp;
my($us,$tun); my %rs;
if($mode eq 'linux'){ $us=lst(2,'0.0.0.0',3132,1); $P->mask($us=>POLLIN) }
if($mode eq 'gvisor'){ if(sysopen($tun,'/dev/net/tun',O_RDWR|O_NONBLOCK)){ my $i=pack('a16 s x22','tun0',0x1001); ioctl($tun,0x400454ca,$i) or die "TUNSETIFF $!";
    system('perl','/spike/tunup.pl')==0 or die "tunup"; $P->mask($tun=>POLLIN) } else { warn "no tun: $!\n"; undef $tun } }
sub csum{ my $d=shift; $d.="\0" if length($d)%2; my $s=0; $s+=$_ for unpack('n*',$d); $s=($s>>16)+($s&0xffff) while $s>>16; ~$s&0xffff }
syswrite(STDOUT,"relay ready $mode\n");
my $sweep=time;
while(1){ $P->poll(5);
  for my $fh ($P->handles(POLLIN|POLLOUT|POLLHUP|POLLERR)){ my $ev=$P->events($fh);
    if($fh==$plain){ while(accept(my $s,$plain)){ setsockopt($s,6,1,pack('i',1)); my $u=gw() or do{close $s; next}; my $a=add($s); my $b=add($u,peer=>$a); $a->{peer}=$b } next }
    if($tcp&&$fh==$tcp){ while(accept(my $s,$tcp)){ setsockopt($s,6,1,pack('i',1)); transparent($s) } next }
    if($us&&$fh==$us){ # recvmsg for IP_ORIGDSTADDR: raw syscall, core perl has no recvmsg
      for(1..64){ my $buf="\0"x65536; my $nm="\0"x16; my $ct="\0"x64; my $iov=pack('P Q',$buf,65536); my $mh=pack('P L x4 P Q P Q i x4',$nm,16,$iov,1,$ct,64,0);
        my $n=syscall(($^V&&`uname -m`=~/aarch64/)?212:47,fileno($us),$mh,0x40); last if $n<0;
        my($cp,$ci)=sockaddr_in($nm); my(undef,undef,undef,undef,$dp,$di)=unpack('Q i i S n a4',$ct) ; ($dp,$di)=(unpack('Q i i S n a4',$ct))[4,5];
        my $key="$di|$dp"; my $cli=$nm;
        udp("$ci|$cp",$di,$dp,substr($buf,0,$n),sub{ my $r=$rs{$key}; if(!$r){ socket($r,2,2,0); setsockopt($r,1,2,pack('i',1)); setsockopt($r,0,19,pack('i',1)); setsockopt($r,1,36,pack('i',1)); bind($r,sockaddr_in($dp,$di)) or warn "udp bind $!"; $rs{$key}=$r } send($r,$_[0],0,$cli) }) } next }
    if($tun&&$fh==$tun){ for(1..64){ my $n=sysread($tun,my $b,65536); last if !$n; my($vl,$pr,$si,$di)=unpack('C x8 C x2 a4 a4',$b); next if $vl>>4!=4||$pr!=17; my $hl=($vl&15)*4; my($sp,$dp,$ul)=unpack('n3',substr($b,$hl));
        udp("$si|$sp",$di,$dp,substr($b,$hl+8,$ul-8),sub{ my $p=$_[0]; my $u=pack('n4',$dp,$sp,8+length $p,0).$p; my $c=csum($di.$si.pack('n2',17,length $u).$u)||0xffff; substr($u,6,2)=pack('n',$c);
          my $h=pack('C2 n3 C2 n a4 a4',0x45,0,20+length $u,0,0x4000,64,17,0,$di,$si); substr($h,10,2)=pack('n',csum($h)); syswrite($tun,$h.$u) }) } next }
    my $c=$h{fileno $fh} or next; flush($c) if $ev&POLLOUT; next if $c->{dead}; if($ev&(POLLIN|POLLHUP|POLLERR)){ data($c) } next if $c->{dead}; want($c); want($c->{peer}) if $c->{peer}&&!$c->{peer}{dead} }
  if(time-$sweep>10){ $sweep=time; for(keys %flow){ my $f=$flow{$_}; if($f->{dead}||time-$f->{t}>60){ kill1($f); delete $flow{$_} } } } }
```

