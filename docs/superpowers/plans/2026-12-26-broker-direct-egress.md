<!-- dev-plan: kind=plan id=broker-direct-egress rev=1 hash=08c9c31ab152 spec=docs/superpowers/specs/2026-12-26-broker-direct-egress-design.md spec-hash=3e2982e0985b -->
# Broker Direct Egress Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Only the hosts a pod's grant declares go through the credential broker; the pod reaches every other public host directly.

**Architecture:** `packages/core` turns the grant's routes into a `host:port` list that the Job carries as an env var. In the pod, the entrypoint starts a small loopback CONNECT proxy (`pod-proxy.mjs`) and points `HTTPS_PROXY` at it. That proxy sends credential hosts to the broker and dials the rest itself after an address check. The broker does not change.

**Tech Stack:** Node 22 built-ins (`node:http`, `node:net`, `node:dns`), bash, TypeScript, Zod, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-26-broker-direct-egress-design.md` (read it with this plan).

## Global Constraints

- No new dependency, service, image, operator setting, route, permission, migration or contract change. The broker process and the NetworkPolicy do not change.
- Pod env names: `AGENTDESK_BROKER_HOSTS` (comma list of `host:port`; set but empty means everything goes direct; absent means everything goes to the broker) and `AGENTDESK_EGRESS_ALLOW_CIDRS` (comma list; absent when there is none).
- The pod proxy listens on `127.0.0.1:3130` only. When it cannot connect, the answer is `502` with the text `the run could not reach this host`, the same for every cause. A direct connection may take 10 s. If the proxy cannot start, the pod ends with exit code 83.
- The Job keeps `HTTPS_PROXY` and `https_proxy` as the `secretKeyRef` to the broker URL. `NO_PROXY` does not change.
- The pod proxy logs nothing and holds no real credential. No provider name appears in new code.
- Tests cover BR-1 to BR-6 only. Exit code 83, the restart loop, the version mix, the old broker tunnel and the CONNECT-only and loopback-only listener get no new tests (human decision). Existing cases stay unedited; add new ones beside them.
- No network, DNS or sleeps in tests. Use port 0, except in the entrypoint cases, which run the real entrypoint and its fixed port.
- Tests run by case only, never a whole file, folder, package or suite: `pnpm --filter <pkg> exec vitest run <file> -t "<case>"`, `pnpm exec vitest run --root scripts <file> -t "<case>"`, `pnpm --filter @agentdesk/web exec playwright test <spec> -g "<case>"`. Paste this rule into any subagent prompt.
- Before every commit: `devbox run fix` until it prints `fix: clean.` Before saying done: `pnpm typecheck`. Conventional Commits with the package as scope.
- Sensitive path (run Job/runner): the PR gets `review:sensitive` and a high-effort security review.

## Access and tenant data

- No route, query, workflow, permission or role changes. Terminal attach stays `terminal:attach` (project level), and starting a setup test keeps its permission.
- Tenant data touched: the host names of one pod's own grant. They come from that grant alone, so another project's or org's hosts never appear (tested in Task 4).

## Review Focus

- An address spelled oddly (`127.1`, `0x7f000001`, `2130706433`): the resolved address is checked, so it is refused (BR-6). Test in Task 2.
- A host with several addresses whose first one does not answer: the next checked address is tried (BR-2). Test in Task 2.
- A tool that disconnects while its host is still being resolved: other calls in the pod keep working (BR-2). Test in Task 2.
- A tool that sends its first bytes together with the CONNECT to a direct host: no byte is lost (BR-2). Test in Task 2.
- A grant with no host at all: the list is set but empty and every call goes direct, not to the broker (BR-2). Tests in Tasks 1 and 3.

## Agent calls

- Agent call: `BrokerInput.hosts` and `allowCidrs` are optional, because existing Job spec cases build a `BrokerInput` without them and must stay unedited.
- Agent call: `grantHosts` drops a host whose port is over 65535, because `matchRequest` never matches one.
- Agent call: IPv4 inside IPv6 is judged by its IPv4 part, as `isBlockedAddress` does. A public IPv4 address inside NAT64 is left to the NetworkPolicy, which refuses it.
- Agent call: all checked addresses are tried in order inside the one 10 s limit, because a pod without IPv6 may get an IPv6 answer first.
- Agent call: the entrypoint waits up to 30 s for the pod proxy, the same limit as its broker wait.
- Agent call: the fake pod reads the dev hosts' CA path from `FAKE_DIRECT_CA_PATH`, named like its other `FAKE_` variables.
- Agent call: a fake setup-test pod also prints each call's result as a `setup| ` line, because the setup-test log shows a person only those lines.
- Agent call: new e2e titles start with `egress TC-<n.m>`, because the spec file already has other cases named TC-1.1 to TC-1.3.
- Agent call: TC-5.x read the environment through the fake pod's hash lines and `--fake-echo-env`, and files from its state dir, because its terminal runs no shell.
- Agent call: the ADR and convention edits are in Task 6, the last task to finish the behaviour they describe, because they are too small for a task of their own.

---

<!-- dev-plan:graph:begin -->
## Task graph

Generated by `dev-plan.mjs graph --write` from each task's **Depends on:** line. Do not edit it by hand.
Tasks in the same wave touch no common file and can be built in parallel; a task starts when everything it depends on is merged.

| Wave | Task | Depends on |
| ---- | ---- | ---------- |
| 1 | Task 1: Host list and Job env in core | none |
| 1 | Task 2: Pod proxy | none |
| 1 | Task 5: Fake pod takes both paths | none |
| 2 | Task 3: Entrypoint and image | Task 2 |
| 2 | Task 4: Worker passes the hosts and the opened ranges | Task 1 |
| 3 | Task 6: Broker gate rule, ADRs and convention | Task 1, Task 3, Task 4 |
| 3 | Task 7: Local e2e for both paths | Task 4, Task 5 |

```mermaid
graph LR
  T1["1: Host list and Job env in core"]
  T2["2: Pod proxy"]
  T3["3: Entrypoint and image"]
  T4["4: Worker passes the hosts and the opened ranges"]
  T5["5: Fake pod takes both paths"]
  T6["6: Broker gate rule, ADRs and convention"]
  T7["7: Local e2e for both paths"]
  T2 --> T3
  T1 --> T4
  T1 --> T6
  T3 --> T6
  T4 --> T6
  T4 --> T7
  T5 --> T7
```
<!-- dev-plan:graph:end -->

### Task 1: Host list and Job env in core

**Depends on:** none

**Files:**

- Modify: `packages/core/src/broker/grant.ts`
- Modify: `packages/core/src/kube/job-spec.ts`
- Test: `packages/core/test/broker/grant.test.ts`
- Test: `packages/core/test/kube/job-spec.test.ts`
- Test: `packages/core/test/kube/network-policy.test.ts`

**Interfaces:**

- Consumes: `CompiledRoute`, `PodAccessHostSchema` (`@agentdesk/plugin-sdk`), `matchRequest`.
- Produces, both exported from `@agentdesk/core`:

```ts
/** Distinct lowercase `host:port` of every route, answer routes included, in first-seen order; no port means 443. */
export function grantHosts(routes: readonly Pick<CompiledRoute, 'hosts'>[]): string[];

export interface BrokerInput {
  placeholderEnv: { name: string; value: string }[];
  /** Hosts that go through the broker (`grantHosts`); absent sends everything to it. */
  hosts?: readonly string[];
  /** Private ranges the operator opened (`RUN_EGRESS_ALLOW_CIDRS`). */
  allowCidrs?: readonly string[];
}
```

- [x] **Step 1: Write the failing `grantHosts` cases** in `grant.test.ts`, `describe('grantHosts')`:

```ts
it('lists each host once, lowercase, with its port, answer routes included', () => {
  const routes = [
    { hosts: ['API.example.test', 'git.example.test:8443'] },
    { hosts: ['api.example.test:443'] },
    { hosts: ['auth.example.test'] },
  ];
  expect(grantHosts(routes)).toEqual(['api.example.test:443', 'git.example.test:8443', 'auth.example.test:443']);
});
it('keeps the host of an answer-only route of a compiled grant', () => {
  // `access` is the fixture of 'compileGrant templates and answer routes': move the case into that describe.
  expect(grantHosts(compile().routes)).toEqual(['api.example.test:443', 'auth.example.test:443']);
});
it('is empty for no route and drops a port no request can match', () => {
  expect(grantHosts([])).toEqual([]);
  expect(grantHosts([{ hosts: ['a.example.test:99999'] }])).toEqual([]);
});
```

- [x] **Step 2: Write the failing Job env cases** in `job-spec.test.ts`, a new `describe('direct egress in the Job spec')`. Define `const broker = { placeholderEnv: [], hosts: ['code.test:443', 'gw.test:8443'], allowCidrs: ['10.1.2.0/24', 'fd00::/8'] }`, and use the file's `input`, `setupInput` and `RUN`:
  - `gives the setup and the agent container of a run the host list and the opened ranges`: `buildRunJob(input({ broker, setupScript: 'echo hi' }))`. For both `initContainers[0]` (named `setup`) and `containers[0]`, env contains `{ name: 'AGENTDESK_BROKER_HOSTS', value: 'code.test:443,gw.test:8443' }` and `{ name: 'AGENTDESK_EGRESS_ALLOW_CIDRS', value: '10.1.2.0/24,fd00::/8' }`, and `HTTPS_PROXY` is still the `secretKeyRef` with key `BROKER_PROXY_URL_KEY`.
  - `gives both containers of a setup test the same`: the same assertions on `buildSetupTestJob(setupInput({ broker, script: 'echo hi' }))`.
  - `sets an empty list for a grant with no host, and no range variable when none is opened`: with `hosts: []` and `allowCidrs: []`, the hosts entry has value `''` and no `AGENTDESK_EGRESS_ALLOW_CIDRS` entry exists.
  - `refuses a host that is not a plain host name with a port`: `hosts: ['https://x.test/a']` and `hosts: ['a.test,b.test']` both throw.
- [x] **Step 3: Add the network policy case (BR-6)** to `network-policy.test.ts`: `the only in-cluster destinations are DNS and the broker's proxy port`. Build with `allowCidrs: []` and the file's `broker`. Assert with `toEqual` that the egress rules having any peer without an `ipBlock`, mapped to `{ to, ports }`, are exactly the kube-dns rule (UDP and TCP 53) and the broker rule (TCP 3128), and that the only `ipBlock` CIDRs are `0.0.0.0/0` and `::/0`. This pins today's behaviour, so it passes at once.
- [x] **Step 4: Run them.** `pnpm --filter @agentdesk/core exec vitest run test/broker/grant.test.ts -t "grantHosts|answer-only route"`, `… test/kube/job-spec.test.ts -t "direct egress"`, `… test/kube/network-policy.test.ts -t "only in-cluster destinations"`. Expected: the first two FAIL, the third PASSES.
- [x] **Step 5: Implement.** Write `grantHosts` in `grant.ts` with its own host and port split; do not import from `route-match.ts`. In `job-spec.ts`, extend `BrokerInput` and make `brokerEnvVars` parse each host with `PodAccessHostSchema`, then append the hosts variable when `hosts !== undefined` and the range variable when `allowCidrs` is non-empty.
- [x] **Step 6: Run the same commands, plus** `… test/kube/job-spec.test.ts -t "credential broker in the Job spec"`. Expected: PASS.
- [x] **Step 7: Commit** `feat(core): give the pod the list of credential hosts`.

---

### Task 2: Pod proxy

**Depends on:** none

**Files:**

- Create: `images/runner/pod-proxy.mjs`
- Test: `scripts/pod-proxy.test.ts`

**Interfaces:**

- Consumes: `isBlockedAddress(address)` from `images/runner/agents/endpoint-guard.mjs`, imported as `./agents/endpoint-guard.mjs` (the same relative path in the image). Test only: `matchRequest`, `Grant`, `RUN_EGRESS_BLOCKED_IPV4` and `RUN_EGRESS_BLOCKED_IPV6`, imported by source path as `scripts/broker-gate-check.test.ts` does.
- Produces, with JSDoc types:

```js
/** @param {string} target CONNECT authority @param {string} hosts comma list @returns {'broker' | 'direct' | null} null: not host[:port] */
export function choosePath(target, hosts) {}
/** @param {string} address @param {string} allowCidrs comma list @returns {boolean} */
export function isRefusedAddress(address, allowCidrs) {}
/**
 * @param {{ brokerUrl: string, hosts: string, allowCidrs: string, port?: number,
 *   resolve?: (host: string) => Promise<string[]>, dial?: (address: string, port: number) => import('node:net').Socket }} o
 * @returns {Promise<{ port: number, close: () => Promise<void> }>}
 */
export function startPodProxy(o) {}
```

- Run as a program (the same main guard as `endpoint-guard.mjs`), it reads the broker URL from `HTTPS_PROXY` or `https_proxy`, the lists from the two `AGENTDESK_` variables, and listens on 3130. `port` defaults to 3130.

- [x] **Step 1: Write the failing tests.** Import the module with `// @ts-expect-error plain ESM module without types`, as `scripts/runner-context.test.ts` does. Helpers in the file: `echoServer()` (a TCP server on port 0 that echoes and records connections), `brokerDouble(answer)` (a TCP server on port 0 that records the raw request head, writes `answer`, then echoes) and `connectVia(port, target, head?)` (sends a raw CONNECT and returns the status, body and socket). Close everything in `afterEach`.

`describe('host choice')`, one table shared with `matchRequest`:

```ts
const HOSTS = ['api.example.test:443', 'git.example.test:8443', 'auth.example.test:443']; // auth has only an answer route
it.each([
  ['api.example.test:443', 'broker'],
  ['API.Example.Test:443', 'broker'],
  ['api.example.test', 'broker'],
  ['git.example.test:8443', 'broker'],
  ['auth.example.test:443', 'broker'],
  ['git.example.test:443', 'direct'],
  ['api.example.test:8443', 'direct'],
  ['api.example.test.:443', 'direct'],
  ['sub.api.example.test:443', 'direct'],
  ['registry.example.test:443', 'direct'],
])('%s goes %s, as the broker matches it', (target, path) => {
  expect(choosePath(target, HOSTS.join(','))).toBe(path);
  const kind = matchRequest(grant, { host: target, method: 'GET', path: '/' }).kind;
  expect(kind === 'undeclared' ? 'direct' : 'broker').toBe(path);
});
```

  Build `grant` in the test with one swap route for each of the first two hosts and one answer route for the third. Add `an empty list sends every host direct`.

`describe('paths')`:
  - `a credential host reaches the broker with the run's proxy key (BR-1)`: `brokerUrl` is `http://grant%2Fname:k%3Ay@127.0.0.1:<double>`. The recorded head starts with `CONNECT api.example.test:443 HTTP/1.1` and has `Proxy-Authorization: Basic ${base64('grant/name:k:y')}`; the status is 200, bytes echo, and `dial` was not called.
  - `a refusal of the broker is passed back unchanged (BR-1)`: `it.each` over a 407 with a `Proxy-Authenticate` header and a 502, each with a body. The client receives exactly the bytes the double wrote.
  - `a direct host answers and the broker gets no connection (BR-2)`: `resolve` gives `['93.184.216.34']` and `dial` connects to the echo server. The status is 200, bytes echo, `dial` was called with `('93.184.216.34', 443)`, and the double has 0 connections.
  - `bytes sent together with the CONNECT reach a direct host (BR-2)`.
  - `tries the next address when the first does not answer (BR-2)`: `resolve` gives two public addresses; `dial` for the first returns a socket to a closed port.
  - `a tool that goes away while its host resolves does not stop other calls (BR-2)`: hold `resolve` on a promise, destroy the client, release it, then a second CONNECT gets 200.
  - `every failure gets the same answer (BR-6)`: `it.each` over a blocked address, a rejecting `resolve`, an empty answer, a refused direct connection and an unreachable broker. Each gives status 502 and body `the run could not reach this host`.

`describe('our infrastructure (BR-6)')`:
  - Write a small `edges(cidr)` helper that gives the first and last address of a CIDR. For every entry of `RUN_EGRESS_BLOCKED_IPV4`, both edges are refused as they are and as `::ffff:<v4>` and `64:ff9b::<v4>`. For every entry of `RUN_EGRESS_BLOCKED_IPV6` except `::ffff:0:0/96` and `64:ff9b::/96` (covered by the IPv4 rows), both edges are refused.
  - `never dials a refused address`: `it.each` over `10.0.0.5:443`, `[fd00::1]:443`, `169.254.169.254:80`, a name resolving to `10.0.0.5`, and a name resolving to `['93.184.216.34', '10.0.0.5']`. Each gives 502 and `dial` has no call.
  - `an address spelled another way is judged by what it resolves to`: `127.1`, `0x7f000001` and `2130706433` with `resolve` giving `['127.0.0.1']`. Each gives 502 with no dial.
  - `a range the operator opened is reached, others are not`: `allowCidrs: '10.1.2.0/24,fd00::/8'` allows `10.1.2.3`, `::ffff:10.1.2.3` and `fd00::1`, and refuses `10.1.3.1`.
  - `public addresses are allowed`: `93.184.216.34`, `2606:2800:220:1:248:1893:25c8:1946`.

- [x] **Step 2: Run** `pnpm exec vitest run --root scripts pod-proxy.test.ts -t "host choice|paths|our infrastructure"`. Expected: FAIL, module not found.
- [x] **Step 3: Implement `pod-proxy.mjs`.** Decisions the tests do not fix:
  - Listen with `http.createServer` on `127.0.0.1`. A plain request, or a CONNECT whose target is not `host[:port]` with a port of 1 to 65535, gets 400. Brackets are taken off an IPv6 literal before the address check. A trailing dot is kept.
  - Broker path: open a raw `net` socket to the broker URL's host and port, write the CONNECT with `Host` and `Proxy-Authorization`, then pipe both ways without parsing, so any answer passes back unchanged.
  - Direct path: default `resolve` is `dns.lookup(host, { all: true })`. An IP literal is not resolved. If any answer is refused, nothing is dialled. Dial the checked addresses in order by address, so no second lookup happens.
  - One 10 s timer (`CONNECT_TIMEOUT_MS`) covers the lookup and all dials, and also the connection to the broker. It is cleared once connected; an open tunnel has no idle limit.
  - Every socket gets an `error` listener; either side closing destroys the other.
  - Policy-only ranges are the constant `POLICY_ONLY_RANGES`: `168.63.129.16/32`, `192.0.0.0/24`, `198.18.0.0/15`, `224.0.0.0/4`, `240.0.0.0/4`, `fec0::/10`. Use `net.BlockList` for them and for the allowed ranges. A malformed allowed range is ignored, so it opens nothing.
  - For the policy-only IPv4 ranges, unwrap IPv4 inside IPv6 by normalising with `new URL('http://[' + address + ']/').hostname` and matching `/^\[(?:::ffff:|64:ff9b::|::)([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/`. The allowed ranges unwrap only `::ffff:`, as the broker does.
  - Write nothing to stdout or stderr except Node's own crash output, which the entrypoint discards.
- [x] **Step 4: Run the same command.** Expected: PASS. Also run `pnpm --filter @agentdesk/runner lint`.
- [x] **Step 5: Commit** `feat(runner): add the pod proxy that picks broker or direct`.

---

### Task 3: Entrypoint and image

**Depends on:** Task 2

**Files:**

- Modify: `images/runner/entrypoint.sh`
- Modify: `images/runner/Dockerfile`
- Test: `images/runner/test/entrypoint.test.ts`

**Interfaces:**

- Consumes: `$LIB_DIR/pod-proxy.mjs` run as a program (Task 2). The test harness already copies top-level runner files into its lib dir.
- Produces: in every phase, `HTTPS_PROXY` and `https_proxy` are `http://127.0.0.1:3130` when a broker proxy and `AGENTDESK_BROKER_HOSTS` are both set.

- [x] **Step 1: Write the failing cases**, `describe('entrypoint direct egress')`. Fixtures in the file:
  - `brokerDouble()`: a loopback TCP server on port 0 that records CONNECT targets and answers 200. It also takes the entrypoint's bare broker-wait probe, which it must not record.
  - `directHost()`: a loopback TCP server on port 0 that counts connections.
  - `PROBE`: a setup script of the form `node -e '…'` that sends one CONNECT for `cred.example.test:443` and one for `127.0.0.1:<direct port>` to the host and port in `$HTTPS_PROXY`, then prints `cred <status>` and `direct <status>`.
  - `envTmux()`: a temp dir with an executable `tmux` that, on `new-session`, writes `HTTPS_PROXY` and `https_proxy` to a file and then runs the real stub `test/stubs/tmux`. Pass it at the front of `PATH`; leave the stub itself unchanged.
  - Common env: `HTTPS_PROXY` and `https_proxy` as `http://grant:key@127.0.0.1:<broker>`, `AGENTDESK_BROKER_HOSTS=cred.example.test:443`, `AGENTDESK_EGRESS_ALLOW_CIDRS=127.0.0.0/8`.

  Cases:
  - `a setup script reaches a credential host through the broker and another host directly (BR-3)`: `RUN_PHASE=prepare`. stdout has `setup| cred 200` and `setup| direct 200`; the broker saw only `cred.example.test:443`; the direct host got a connection.
  - `a setup test's script takes the same paths (BR-4)`: the same with `RUN_MODE=setup_test`.
  - `an empty host list sends everything direct (BR-2)`: `AGENTDESK_BROKER_HOSTS=''`. The script probes only the direct host and prints `$HTTPS_PROXY`, which is `http://127.0.0.1:3130`; the broker saw no CONNECT.
  - `the agent and the terminal get the pod proxy (BR-1, BR-2)`: the tmux env file has both variables as `http://127.0.0.1:3130`, and stdout never contains `key@`.
  - `a resumed pod gets the pod proxy (BR-1, BR-2)`: `RUN_MODE=resume` with a prepared home and repo, as `broker-wait.test.ts` builds them. The same assertion.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/runner exec vitest run test/entrypoint.test.ts -t "direct egress"`. Expected: FAIL.
- [x] **Step 3: Implement in `entrypoint.sh`,** directly after the CA bundle block:

```bash
broker_url="${HTTPS_PROXY:-${https_proxy:-}}"
if [ -n "$broker_url" ] && [ -n "${AGENTDESK_BROKER_HOSTS+set}" ]; then
  (
    proxy_pid=''
    trap '[ -z "$proxy_pid" ] || kill "$proxy_pid" 2> /dev/null; exit 0' TERM
    while :; do
      node "$LIB_DIR/pod-proxy.mjs" &
      proxy_pid=$!
      wait "$proxy_pid" || true
      sleep 1
    done
  ) < /dev/null > /dev/null 2>&1 &
  pod_proxy_loop=$!
  trap 'kill "$pod_proxy_loop" 2> /dev/null || true' EXIT
  # wait for 127.0.0.1:3130 here (up to 30 s), then export both variables
fi
```

  - The loop starts before the export, so the proxy inherits the broker URL in `HTTPS_PROXY`. `broker_url` is never exported.
  - The readiness wait probes `/dev/tcp/127.0.0.1/3130` every 0.1 s. After 30 s it prints `agentdesk: pod proxy failed to start` and exits 83.
  - The EXIT trap is for the setup container and the tests, where nothing else stops the loop. It must not change the exit code.
  - The broker wait reads `broker_proxy="$broker_url"`, so it keeps probing the broker.
  - Add a comment above the block in the file's style (ADR 0107), and add the two variables and exit code 83 to the header comment.
- [x] **Step 4: Update the `Dockerfile`:** `COPY pod-proxy.mjs /usr/local/lib/agentdesk/pod-proxy.mjs` after the `install-tools.mjs` copy, and add that path to the existing `chmod 0644` list.
- [x] **Step 5: Run the new cases and the touched ones:** the Step 2 command; `… test/entrypoint.test.ts -t "run CA trust|prepare and agent phases"`; `… test/broker-wait.test.ts -t "waits for a broker that refuses|does not wait or probe on a resume|never answers"`; `… test/dockerfile.test.ts -t "never glues two absolute paths"`. Expected: PASS, and `pgrep -f pod-proxy.mjs` finds nothing afterwards.
- [x] **Step 6: Commit** `feat(runner): start the pod proxy in every phase`. These tests run in no CI job: report their results in the PR.

---

### Task 4: Worker passes the hosts and the opened ranges

**Depends on:** Task 1

**Files:**

- Modify: `apps/worker/src/activities/run.activities.impl.ts`
- Modify: `apps/worker/src/activities/setup-test.activities.impl.ts`
- Test: `apps/worker/test/run.activities.int.test.ts`
- Test: `apps/worker/test/setup-test.activities.int.test.ts`

**Interfaces:**

- Consumes: `grantHosts`, `BrokerInput` (Task 1), `Config['RUN_EGRESS_ALLOW_CIDRS']` (`string[]`).
- Produces: each broker Job's `broker` input holds `hosts: grantHosts(compiled.routes)` and `allowCidrs: deps.config.RUN_EGRESS_ALLOW_CIDRS`.

- [x] **Step 1: Write the failing run cases** in `describe('credential broker grants')`, with its `acts`, `seedBrokerRun`, `ctxFor`, `grantOf` and `brokerConfig`:
  - `gives the pod the hosts of its own grant and the opened ranges, and no real value (BR-1, BR-5)`: config adds `RUN_EGRESS_ALLOW_CIDRS: ['10.9.0.0/16']`. `kube.podEnv` has `AGENTDESK_BROKER_HOSTS` whose sorted entries equal `['api.anthropic.com:443', 'board.test:443', 'code.test:443']` and `AGENTDESK_EGRESS_ALLOW_CIDRS` equal to `10.9.0.0/16`. `JSON.stringify(env)` holds none of the grant's real values.
  - Inside `describe('Gateway secrets (BR-15)')`: `the listed host is in the host list of its own project's pod only (BR-1)`. The pod of `splitProject` lists `api.example.com:443`. A second project of `ORG`, and a project of a second organization, each with their own code connection and agent, do not list it. Assert that each of their lists still has `code.test:443`, so the check cannot pass on an empty list. Seed them as the existing cases do (`beforeAll` of this describe for a project; the "other org" case of the run author tests for an organization, with `loadRun(otherOrg, runId)` for the context), store each agent's credential under its own `org-<org>-agent-<agent>` name, and delete Jobs, volumes and rows afterwards. Go through `withOrg`/RLS as the activities do; mock no access check.
- [x] **Step 2: Write the failing setup-test case** in `describe('createSetupTestJob credential broker')`: `gives the pod its code host and the opened ranges, and no real value (BR-4, BR-5)`. With `RUN_EGRESS_ALLOW_CIDRS: ['10.9.0.0/16']`, env has `AGENTDESK_BROKER_HOSTS` equal to `code.test:443`, the range variable, and no `CLONE_TOKEN`.
- [x] **Step 3: Run** `pnpm --filter @agentdesk/worker exec vitest run test/run.activities.int.test.ts -t "hosts of its own grant|own project's pod only"` and `… test/setup-test.activities.int.test.ts -t "its code host and the opened ranges"`. Expected: FAIL.
- [x] **Step 4: Implement.** Type the local `broker` in both files as `BrokerInput | undefined`, fill the two fields where `broker` is assigned, and add `'RUN_EGRESS_ALLOW_CIDRS'` to both config `Pick` types. If a test's hand-made config lacks the key, typecheck shows it; add `[]` there only when the file is one of the four above, otherwise stop and report it.
- [x] **Step 5: Run the same commands, plus** `… run.activities.int.test.ts -t "puts placeholders only in the run Secret|with the broker off, no grant is written"` and `… setup-test.activities.int.test.ts -t "puts placeholders only in the setup-test Secret|with the broker off there is no grant"`. Expected: PASS.
- [x] **Step 6: Commit** `feat(worker): pass the grant's hosts to run and setup-test pods`.

---

### Task 5: Fake pod takes both paths

**Depends on:** none

**Files:**

- Modify: `packages/core/src/kube/fake-pod.mjs`
- Modify: `packages/core/src/kube/fake-gateway.ts`
- Test: `packages/core/test/kube/fake-pod.test.ts`
- Test: `packages/core/test/kube/fake-gateway.test.ts`

**Interfaces:**

- Consumes: the env name `AGENTDESK_BROKER_HOSTS` (Global Constraints).
- Produces, for Task 7:
  - A `--fake-broker-calls` or `broker-calls` request goes direct when `AGENTDESK_BROKER_HOSTS` is set and does not list the URL's `host:port` (443 when the URL has no port). Otherwise it goes through `HTTPS_PROXY`, as today.
  - A direct call trusts the PEM at `FAKE_DIRECT_CA_PATH`. The gateway sets that to `<parent of its state dir>/dev-hosts/ca.crt` for a Job with the run CA volume, when the file exists.
  - The result line `agentdesk: broker-call <name> <status|error> <b64 body>` in `log` is unchanged for both paths. With `RUN_MODE=setup_test` the pod also writes `setup| broker-call <name> <status|error>` to its prepare log (`prepLog`), with no body.

- [x] **Step 1: Write the failing fake pod cases** in `describe('broker calls and credential hash lines')`. Add `AGENTDESK_BROKER_HOSTS` and `FAKE_DIRECT_CA_PATH` to `POD_ENV`. Add `directDouble()`: a loopback TLS server on port 0 with a leaf from its own `createRunCa`, which answers 401 and counts requests.
  - `sends a listed host through the proxy (BR-1)`: list `localhost:3443`; the proxy double saw `localhost:3443`.
  - `sends a host that is not listed direct, trusting the dev hosts' CA (BR-2)`: list `localhost:3443`, call `https://localhost:<direct port>/`. The line is `broker-call gw 401 …`, the proxy double saw nothing and the direct double got 1 request.
  - `treats another port of a listed host as direct (BR-2)`.
  - `an empty list sends every call direct (BR-2)`.
  - `a setup test shows each call's result in its setup output (BR-4)`: `RUN_MODE: 'setup_test'`, `RUN_PHASE: 'agent'`, `SETUP_SCRIPT: '--fake-setup-hold'`, calls queued through the `broker-calls` file. `setup-log` contains `setup| broker-call gw 401`.
- [x] **Step 2: Write the failing gateway cases** in `fake-gateway.test.ts`. Use a gateway of their own with state dir `<temp>/kube`, so the CA file is not shared with other cases:
  - `a broker pod gets the dev hosts' CA for direct calls`: write `<temp>/dev-hosts/ca.crt`, start a Job with `{ placeholderEnv: [] }` as broker and the run CA in its Secret. The pod's env has `FAKE_DIRECT_CA_PATH` naming a file with those bytes.
  - `a pod gets no direct CA without that file, or without the broker`.
- [x] **Step 3: Run** `pnpm --filter @agentdesk/core exec vitest run test/kube/fake-pod.test.ts -t "BR-1|BR-2|BR-4"` and `… test/kube/fake-gateway.test.ts -t "direct c|direct CA"`. Expected: FAIL.
- [x] **Step 4: Implement.** In `brokerCall`, choose the path before the `HTTPS_PROXY` check. A direct call is a plain `https.request` with `ca` from `FAKE_DIRECT_CA_PATH` when set and the same 5 s timeout. Update the "broker calls" paragraph of the header comment. In the gateway, set the variable in the block that hands over `BROKER_CA_PATH`.
- [x] **Step 5: Run the same commands, plus** `… fake-pod.test.ts -t "makes a call from the prompt through the proxy|even when NO_PROXY holds localhost|broker-calls state file"` and `… fake-gateway.test.ts -t "BROKER_CA_PATH"`. Expected: PASS.
- [x] **Step 6: Commit** `test(core): let the fake pod call hosts directly`.

---

### Task 6: Broker gate rule, ADRs and convention

**Depends on:** Task 1, Task 3, Task 4

**Files:**

- Modify: `scripts/broker-gate/pod.ts`
- Modify: `scripts/broker-gate/check.ts`
- Modify: `scripts/broker-gate/main.ts`
- Test: `scripts/broker-gate-pod.test.ts`
- Test: `scripts/broker-gate-check.test.ts`
- Modify: `docs/adr/0107-run-sandbox-and-secrets.md`
- Modify: `docs/adr/0113-build-ci-and-deployment.md`
- Modify: `docs/conventions/security.md`

**Interfaces:**

- Consumes: `grantHosts`, `BrokerInput.hosts` and `allowCidrs` (Task 1), the runner image with the pod proxy (Task 3).
- Produces: `CaseEvidence.grants?: Grant[]` (default `[grant]`), `FindingRule` gains `'undeclared_via_broker'`, and each case dir gains `grants.json` (every grant of the case) beside `grant.json`, which keeps the first.

- [x] **Step 1: Write the failing check cases** in `broker-gate-check.test.ts`, with `line(host, subjectId)` giving `JSON.stringify({ broker: { subjectId, host, status: 200 } })`:
  - `reports a host no grant of the case declares, once`: two lines for `registry.example.test:443` with subject `ID` give one finding with rule `undeclared_via_broker` and detail `registry.example.test:443`.
  - `accepts a declared host, also one only the resume grant declares`: a second grant with its own `subjectId` and host `other.example.test`, passed in `grants`.
  - `sees a host the resumed pod sent`: a line with the second grant's `subjectId` and an undeclared host is reported.
  - `ignores lines of another case and lines with no host`.
- [x] **Step 2: Write the failing pod cases** in `broker-gate-pod.test.ts`:
  - `gives the pod the grant's hosts and loopback as an opened range`: `AGENTDESK_BROKER_HOSTS` equals `grantHosts(grant.routes).join(',')` for the case's `grant.json` and does not contain `code.gate.test`; `AGENTDESK_EGRESS_ALLOW_CIDRS` equals `127.0.0.0/8,::1/128`.
  - `keeps both grants of an agent case`: `grants.json` has 2 grants with different `subjectId`s, the first equal to `grant.json`; the args of both phases have the hosts variable.
- [x] **Step 3: Run** `pnpm exec vitest run --root scripts broker-gate-check.test.ts -t "no grant of the case declares|only the resume grant|resumed pod sent|another case"` and `… broker-gate-pod.test.ts -t "opened range|both grants"`. Expected: FAIL.
- [x] **Step 4: Implement.** In `pod.ts`, pass `hosts` and `allowCidrs` in both `broker` inputs and give `writeCase` every grant. In `check.ts`, read broker lines as `answered` does, keep those whose `subjectId` belongs to one of the grants and that have a `host`, and report a host when `match(grant, { host, method: 'GET', path: '/' }).kind` is `undeclared` for all of them. In `main.ts`, read `grants.json` and pass `grants`.
- [x] **Step 5: Run the same commands, plus** `… broker-gate-check.test.ts -t "finds nothing in a clean case|counts an answer route"` and `… broker-gate-pod.test.ts -t "names the case|starts and one that resumes"`. Expected: PASS.
- [ ] **Step 6: Run the gate with Docker.** Build both images from this branch as the `images / build` job of `.github/workflows/ci.yml` does, then `GATE_ONLY=trello-tracker bash scripts/smoke-broker.sh` (setup case, clones `code.gate.test`) and `GATE_ONLY=codex-agent bash scripts/smoke-broker.sh` (start, resume, `refresh_answered`). Expected: `smoke(broker): ok`. Without Docker, say so in the PR; CI runs it.
- [x] **Step 7: Rewrite the ADR rules in place.** No amendment log and no link to the spec or this plan. Check every claim against the code and update `Last verified` in both ADRs.
  - ADR-0107 **Network:** the two fences (the policy as the boundary, the pod proxy's check for tools that honour the proxy variables), that both refuse the same ranges (the pod proxy judges IPv4 inside IPv6 by its IPv4 part), and that `RUN_EGRESS_ALLOW_CIDRS` is the one exception. An `external` policy must allow public egress.
  - ADR-0107 **Credential broker:** only hosts the grant declares go through the broker, answer-only hosts and Gateway hosts included, by host and port; the two env variables; the Job's `HTTPS_PROXY` is replaced in the pod. The broker's tunnel for undeclared hosts stays, for pods of an older image. Direct hosts have no broker log line.
  - ADR-0107 **Runner:** the pod proxy, its start in every phase, port 3130, the restart, exit 83, the fixed 502 text, and that the broker wait still probes the broker.
  - ADR-0107 **Consequences:** code that ignores the proxy variables skips the pod proxy's check, and then only a CNI that enforces the policy keeps it out; nothing checks that enforcement. The gate also fails when a host no grant declares reaches the broker.
  - ADR-0113: the gate's new rule, in the `scripts/smoke-broker.sh` bullet.
  - `docs/conventions/security.md` §4, broker bullet: direct hosts leave the pod without the broker and are held by the two fences; `pod-proxy.mjs` **MUST** refuse every range the NetworkPolicy refuses, with IPv4 inside IPv6 judged by its IPv4 part.
- [x] **Step 8: Commit** `test(scripts): fail the broker gate on a host that should go direct` and `docs(adr): record direct egress for run pods`.

---

### Task 7: Local e2e for both paths

**Depends on:** Task 4, Task 5

**Files:**

- Modify: `apps/web/e2e/local/helpers.ts`
- Test: `apps/web/e2e/local/run-credential-broker.spec.ts`

**Interfaces:**

- Consumes: the fake pod behaviour of Task 5 and the pod env of Task 4.
- Covers: BR-1 (TC-1.1 to TC-1.4), BR-2 (TC-2.1, TC-2.2), BR-4 (TC-4.1, TC-4.2), BR-5 (TC-5.1 to TC-5.3). BR-3 is proved in Tasks 1 and 3, BR-6 in Tasks 1 and 2.
- Produces in `helpers.ts`:

```ts
export type PodKind = 'run' | 'setup-test';
export async function addBrokerCalls(id: string, calls: BrokerCallSpec[], kind?: PodKind): Promise<void>; // default 'run'
export async function brokerCalls(id: string, kind?: PodKind): Promise<BrokerCallResult[]>; // default 'run'
export interface BrokerLogLine {
  subjectId?: string;
  host?: string;
  method?: string;
  route?: number;
  status?: number;
  unmatched?: 'path' | 'method' | 'route';
}
/** The broker's log lines of one run or setup test. Throws, naming the paths it tried, when no broker log exists. */
export async function brokerLogOf(subjectId: string): Promise<BrokerLogLine[]>;
```

- [x] **Step 1: Write the helpers.** `brokerLogOf` reads every one of these that exists: `$RUNNER_STACK_DIR/logs/broker.log` (default `<repo>/.agentdesk/runner-stack/logs/broker.log`) and `<repo>/.devbox/compose.log`, the paths `agents-multi.spec.ts` uses. On each line it parses from the first `{"broker":` with Zod, skips lines that do not parse, and filters by `subjectId`. Logged hosts always carry the port, for example `localhost:3443`.
- [x] **Step 2: Let the spec file make more projects.** Extract the body of `beforeAll` into `makeWorld(page): Promise<World>`, and give `startCodeRun`, `startBoardRun` and `commentOnCard` a last parameter `w: World = world`. `callThroughBroker` gets a last parameter `kind: PodKind = 'run'`. Existing cases keep their text. Add local helpers `addGatewaySecret(w, name, hosts, methods?)` and `logHosts(id)`.
- [x] **Step 3: Write `describe('direct egress: runs')`.** Every case makes its own project with `makeWorld`, opens the run page, and cancels its runs at the end. `CODE_HOST` is `localhost:${FAKE_HOSTS_PORT}`. Make the direct call first and await it, then make the credential call, poll `brokerLogOf` until it has the credential call's line, then assert that no line has the direct host.

| Title starts with | Calls, in order | Assertions |
| ----------------- | --------------- | ---------- |
| `egress TC-1.1` | `GET` own repository with the `GH_TOKEN` placeholder | 200; a line for `CODE_HOST` with a `route` |
| `egress TC-1.2` | `GET` Gateway host with the secret's placeholder as Bearer | 200; a line for `GW_HOST` |
| `egress TC-1.3` | secret allows only `GET`; `POST` with the placeholder | 401; a line for `GW_HOST` with `unmatched: 'method'` |
| `egress TC-1.4` | project A has the secret; in B's run `GET` Gateway host, then own repository | 401, then 200; B's log has `CODE_HOST` and not `GW_HOST` |
| `egress TC-2.1` | no Gateway secret; `GET` Gateway host, then own repository | the same as TC-1.4 |
| `egress TC-2.2` | Gateway secret for `localhost:3445` only; `GET` `localhost:3444`, then own repository | 401, then 200; log has `CODE_HOST` and not `localhost:3444` |

- [x] **Step 4: Write `describe('direct egress: setup tests')`.** Save a setup script with `# --fake-setup-hold` through the API, open `/o/<handle>/p/<projectId>/desk/runners?runner=<id>&tab=script`, press "Test setup", and poll `/api/runners/<id>/setup-tests/latest` for the test's id. Read the placeholder from `<FAKE_STATE_DIR>/kube/setup-test-<id>/workspace-token` and check it with `PLACEHOLDER_RE`. Make the Gateway host call, then the repository call, both with kind `setup-test`. Write `release-setup` in that dir in a `finally`, wait for "Last test passed", and press "View log".
  - `egress TC-4.1`: the page's log shows `broker-call gw 401` and `broker-call own 200`; the broker's log for the test id has `CODE_HOST` and not `GW_HOST`.
  - `egress TC-4.2`: the runner has a Gateway secret `E2E_GW_TOKEN` for `GW_HOST` and the script names `$E2E_GW_TOKEN`. The log also shows `Setup tests do not get Gateway secrets, so these are not set here: E2E_GW_TOKEN.`, `FAKE_GATEWAY_SECRET_VALUE` is nowhere on the page, and the call and broker assertions are those of TC-4.1.
- [x] **Step 5: Write `describe('direct egress: the terminal shows placeholders')`** on one project with a code connection, a board connection, an agent credential, a Gateway secret and an Exposed secret `E2E_EXPOSED` with a known value. The real values to look for are the Gateway value, the board key, the agent key and `fake-workspace-token`.
  - `egress TC-5.1`: for each of `FAKE_BOARD_TOKEN`, `ANTHROPIC_API_KEY`, `E2E_GW_TOKEN` (board runs) and `GH_TOKEN` (a code run), start a run with `--fake-echo-env=<name>` and open it. The `Claude Code terminal` group shows the value, it matches `PLACEHOLDER_RE`, and no `agentdesk: env` hash of that run equals the hash of a real value.
  - `egress TC-5.2`: in a board run, the `workspace-token` file matches `PLACEHOLDER_RE`, the `agentdesk: file workspace-token` hash equals that file's hash, and no regular file under `<FAKE_STATE_DIR>/kube/run-<id>/` contains a real value.
  - `egress TC-5.3`: with `--fake-echo-env=E2E_EXPOSED` the terminal shows the Exposed value; in the same run the hash of `E2E_GW_TOKEN` is not the hash of its real value; a second run shows that variable's placeholder on the terminal.
- [x] **Step 6: Start the stack from this branch** (`devbox run dev`, or `scripts/runner-stack.sh up` in a runner pod) **and run** `pnpm --filter @agentdesk/web exec playwright test e2e/local/run-credential-broker.spec.ts -g "egress TC-"`. Expected: 11 passed. To see the BR-2 case fail first, run `-g "egress TC-2.1"` against a stack from `main`: the broker's log then has `localhost:3444`.
  Note: the run against a stack from `main` was not done; only the run from this branch was.
- [x] **Step 7: Run the existing cases the refactor touches:** the same command with `-g "TC-2.2: a push|TC-3.1|TC-15.1|TC-28.1"`. Expected: PASS. If the stack cannot start, list the specs in the PR as written but not run.
- [x] **Step 8: Commit** `test(web): prove direct and brokered calls end to end`.

---

## Needs approval

None. The pod proxy uses Node built-ins that are already in the runner image.
