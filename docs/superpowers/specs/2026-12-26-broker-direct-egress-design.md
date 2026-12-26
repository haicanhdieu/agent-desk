<!-- dev-plan: kind=spec id=broker-direct-egress rev=2 hash=3e2982e0985b source=issue#698 -->
# Broker direct egress design

Status: draft. Sensitive paths: run Job/runner (`review:sensitive`, high-effort security review).
Source: issue #698

## Summary

With the credential broker on, a run pod sends all its HTTPS traffic through the broker, even to hosts that need no credential, which slows runs down.
After this change only the hosts that the pod's grant declares go through the broker; the pod reaches every other public host directly.
This holds for the setup script, the agent and anything it starts, the terminal and setup-test pods.
Credentials work as today, no real credential the broker handles reaches the pod, and our infrastructure stays unreachable from it.

Two terms are used throughout. A **credential host** is a host and port that a route of the pod's grant declares, including a Gateway secret's listed hosts and hosts the broker only answers for. A **direct host** is any other host and port.

## Business rules

Confirmed by the human at planning time.

### Goal

Traffic that needs no credential stops paying for the broker hop, and credential calls work as today. The requirement gives no speed target, so success is the path the traffic takes.

The human's principle: the run pod is a sandbox and must not reach our infrastructure, other pods in the cluster included. It may reach the internet, but never with a real credential; anything that needs a credential goes through today's credential broker.

### Actors

No role gains or loses anything.

| Actor | May do |
| ----- | ------ |
| Agent in a run pod, and anything it starts | Calls credential hosts with placeholders, and direct hosts. |
| Setup script | The same, in a run pod or a setup-test pod. |
| Person attached to the terminal (`terminal:attach`, unchanged) | The same, by hand. |
| Person who starts a setup test (permission unchanged) | Starts it and reads its log. |
| Operator | Opens private ranges on purpose with `RUN_EGRESS_ALLOW_CIDRS`, as today. |

### Rules

Surface: run terminal and setup-test log (the outermost places where a person sees what a call from a pod did; no screen or route changes)

| Id | Category | Rule |
| -- | -------- | ---- |
| BR-1 | side-effect | When a tool in a run pod calls a credential host with its placeholder, the agent or attached person runs it → the host accepts the call as authenticated, as today. |
| BR-2 | side-effect | When a tool in a run pod calls any other public host, the agent or attached person runs it → the host answers, and the broker's log has no line for it. |
| BR-3 | side-effect | When a run's setup script calls a credential host and another public host, the script runs → both answer, and only the credential host is in the broker's log. |
| BR-4 | side-effect | When a setup test's script calls its code host and another public host, the person who started it reads the log → both calls succeeded, and only the code host is in the broker's log. |
| BR-5 | permission | When a person attached to the terminal lists the environment and files, they look for credentials → they see placeholders for every credential the broker handles, never a real value. |
| BR-6 | permission | When a tool in a run or setup-test pod calls our infrastructure (another pod or service in the cluster, a private or internal address, cloud metadata), by address or by name, the agent, script or attached person runs it → the connection fails. A range the operator opened on purpose is the one exception. |

BR-7 to BR-10 are not used: the ids belonged to drafts that were dropped. A Gateway secret's host and the sign-in refresh are cases of BR-1.

### Not observable

- The broker going down mid-run and the pod's own proxy failing to start are technical outcomes, not business rules (human). Their behaviour is under "Failure and scale" in Architecture.

### States

No state change.

### Limits and validation

No new input. The credential hosts come from the plugins' pod access and from Gateway secrets (1 to 10 hosts each), never from ticket, comment or repo text.

The broker's limit of 128 connections per pod no longer counts direct traffic.

### Edge cases

- **Host with only an answer route.** It is a credential host. `auth.openai.com` has a route the broker answers itself; sent direct, the CLI's refresh would reach the vendor with a dummy refresh token and break the sign-in.
- **Request on a credential host that no route covers.** It still goes through the broker and leaves without a credential, as today.
- **Same host, another port.** It is a direct host unless the grant declares that port too.
- **Placeholder sent to a direct host.** A repo may point a tool at another host; the request then carries only a placeholder.
- **Broker unhealthy before the start.** The run still waits with `broker_unavailable`, since credential calls need the broker.
- **Code that ignores the proxy variables.** Only the network policy holds it, as today.

### Tenancy and permission

No route, query, workflow, permission or role changes. The set of credential hosts is per pod and comes from that pod's own grant, so one project's or org's hosts never appear in another's pod.

### Lifecycle, compatibility and side effects

- The set is fixed when the pod is created. A saved Gateway secret change reaches only later pods, as today.
- No stored data and no audit entry.
- Pods started before the rollout (runs last up to 7 days) still send everything to the broker, and the broker still tunnels undeclared hosts for them.
- The broker's log no longer has a line for each direct host. The second acceptance criterion asks for this.
- An operator with `RUN_NETWORK_POLICY=external` whose policy lets pods reach only the broker would lose public hosts. ADR-0107 already requires an equivalent policy, with public egress allowed.
- Comments, statuses, notifications and live events do not change.

"Never with real credentials" covers every credential the broker handles today. Exposed and Setup only project secrets still give their real value to the pod, because an admin chose that mode (ADR-0107); this change does not touch those modes.

### Out of scope

- Any route or permission change.
- Locking the pod's internet access: issue #697. Nothing is prepared for it here.

## Architecture

Confirmed by the human at planning time.

### Overview

```mermaid
flowchart LR
    subgraph worker["apps/worker"]
        START["start activities"]
    end
    subgraph core["packages/core"]
        HOSTS["grantHosts"]
        JOB["Job builder (job-spec.ts)"]
    end
    subgraph pod["Run or setup-test pod (images/runner)"]
        ENTRY["entrypoint.sh"]
        TOOLS["setup script, agent, terminal"]
        PROXY["pod-proxy.mjs on 127.0.0.1:3130"]
    end
    BROKER["Credential broker (worker image)"]
    CRED["Credential hosts"]
    NET["Direct hosts"]
    INFRA["Our infrastructure"]

    START -->|"grant routes"| HOSTS
    HOSTS -->|"host:port list"| START
    START -->|"hosts, allowed CIDRs"| JOB
    JOB -->|"AGENTDESK_BROKER_HOSTS, HTTPS_PROXY = broker"| ENTRY
    ENTRY -->|"starts, sets HTTPS_PROXY to it"| PROXY
    TOOLS -->|"CONNECT"| PROXY
    PROXY -->|"credential host: CONNECT with the run's proxy key"| BROKER
    BROKER -->|"real credential"| CRED
    PROXY -->|"any other host, after the address check"| NET
    PROXY -.->|"refused"| INFRA

    classDef new stroke-width:3px,stroke:#2a7
    classDef changed stroke-dasharray:4 3,stroke:#a70
    class HOSTS,PROXY new
    class START,JOB,ENTRY changed
```

Green, thick: new. Orange, dashed: changed. The broker process does not change.

A small proxy inside the pod (the **pod proxy**) makes the choice. Tools keep using `HTTPS_PROXY`, which now names 127.0.0.1. The pod proxy sends a CONNECT for a credential host to the broker and dials every other host itself. It works for every tool that honours `HTTPS_PROXY`, which the broker already requires.

- **`packages/core`** computes the host list from the grant's routes and puts it in the Job. `podJob` is the one builder of run and setup-test Jobs.
- **`apps/worker`** passes the list and the allowed CIDRs.
- **`images/runner`** holds the pod proxy, started by `entrypoint.sh`.

Rejected alternatives:

| Alternative | Why not |
| ----------- | ------- |
| Map credential hosts to the broker with `hostAliases`, no proxy variables | Tools send no `Proxy-Authorization`, so the per-run proxy key is lost (ADR-0107); it captures every port of the host and needs a fixed broker IP and new listeners. |
| `NO_PROXY` or per-tool proxy settings | `NO_PROXY` cannot say "proxy only these hosts", and no per-tool setting covers every tool a setup script or agent starts. |
| iptables redirect | Needs `NET_ADMIN`; the pod drops all capabilities. |
| The pod proxy as a native sidecar container | Adds a container to the pod's reservation and shape (ADR-0107, ADR-0109) for no isolation gain, since the agent can already bypass the proxy variables. |

#### Host list (packages/core, apps/worker)

- `grantHosts(routes)` in `packages/core/src/broker/grant.ts` returns distinct lowercase `host:port` values; no port means 443. Answer routes are included.
- The two start activities add `hosts` and `allowCidrs` to the `broker` input of the Job.
- Hosts are validated again with `PodAccessHostSchema` before they enter the Job spec.
- A retry that finds its Job keeps it, as today. Grant refreshes change values only, never routes, so the list is fixed for the pod's life.

#### Entrypoint (images/runner)

This runs after the CA bundle block, in every phase (`prepare`, `agent`, resume, setup test), when a broker proxy is set and `AGENTDESK_BROKER_HOSTS` is set. A list that is set but empty counts: everything goes direct.

1. Keep the broker URL in a variable that is not exported.
2. Start `pod-proxy.mjs` in a restart loop, with its output discarded.
3. Wait until its port, 3130, accepts a connection.
4. Export `HTTPS_PROXY` and `https_proxy` as `http://127.0.0.1:3130`.

The existing 30 s broker wait keeps probing the broker, not the pod proxy. The terminal needs no change: its shell is in the tmux session the entrypoint starts, so it inherits the exported variables.

#### Pod proxy (images/runner)

- It listens on `127.0.0.1:3130` only, a fixed port, so the entrypoint can export the address without reading it back. 3128 and 3129 are the broker's defaults, and the broker gate runs broker and pod in one network namespace, so they are taken there.
- It accepts CONNECT only; anything else gets 400, as from the broker.
- **Credential host:** it sends a CONNECT to the broker with the run's proxy credentials and pipes the bytes. A refusal the broker sends (407, 502) is passed back unchanged. A broker that cannot be reached gets the 502 answer below.
- **Direct host:** it resolves the name, checks every answer, connects to a checked address without a second lookup, and pipes the bytes.
- **When it cannot connect,** the tool's CONNECT gets `502` with the fixed text `the run could not reach this host`, and the connection closes. The text names no host, address or reason. As with the broker today, the answer is the same in every case:
  - blocked address: any DNS answer, or an IP literal, is in a blocked range and not in the allowed CIDRs. It is refused before any connection is made.
  - unreachable direct host: the name does not resolve, the connection is refused, or there is no connection within 10 s.
  - unreachable broker, for a credential host.
- The path chooser is an exported function, importable without starting the server (the same main guard as `endpoint-guard.mjs`). It agrees with `matchRequest` on host and port: lowercase, no port means 443, a trailing dot is not removed.
- It holds no real credential, only the proxy key the pod already has. It logs no host, URL or header.

#### Private and internal addresses

Two fences apply:

1. **The NetworkPolicy `agentdesk-run-pods`** is the one hostile code cannot skip. It does not change.
2. **The pod proxy** refuses a host when any DNS answer is a blocked address, and a blocked IP literal.

The pod proxy blocks every range the NetworkPolicy blocks, not the shorter list the broker uses. It uses `isBlockedAddress` from `images/runner/agents/endpoint-guard.mjs`, plus these policy-only ranges as a constant in `pod-proxy.mjs`: `168.63.129.16/32`, `192.0.0.0/24`, `198.18.0.0/15`, `224.0.0.0/4`, `240.0.0.0/4`, `fec0::/10`. A test compares the result with `RUN_EGRESS_BLOCKED_IPV4` and `RUN_EGRESS_BLOCKED_IPV6`, so the lists cannot drift. `endpoint-guard.mjs` and the broker keep their own lists.

The in-cluster exceptions all exist today: cluster DNS, the broker's proxy port, and what the operator lists in `RUN_EGRESS_ALLOW_CIDRS`.

Remaining risk, to record in ADR-0107: code that ignores the proxy variables skips the pod proxy's check, as it skips the broker's today. Then only a CNI that enforces the policy keeps it out, and nothing checks that enforcement.

#### Failure and scale

- **The pod proxy cannot start:** the pod ends with a fixed line and exit code 83, as 81 and 82 do. It does not silently fall back to the broker.
- **It dies later:** it restarts after about 1 s, and tools see a refused connection meanwhile. An agent that kills it harms only its own run.
- **The broker is down mid-run:** only credential hosts fail, with the 502 answer above. The health check before a start stays.
- **Load:** the broker's logs, CPU and per-pod connection limit no longer include direct traffic. DNS lookups for direct hosts move to the pod; the policy already allows cluster DNS.

#### Mixed versions

The worker and the runner image are deployed separately (`RUNNER_IMAGE`), and neither mix breaks runs:

| Worker | Runner image | Result |
| ------ | ------------ | ------ |
| new | old | The image ignores the list and sends everything to the broker. |
| old | new | There is no list, so everything goes to the broker. |

### Data model

Migration: No schema change. The grant format (`GrantSchema` version 1) does not change.

### API

No new endpoint and no contract change. Terminal attach (WebSocket) and webhooks do not change.

### Folder structure

```text
images/runner/
├── pod-proxy.mjs                           # A  loopback CONNECT proxy; exports the broker-or-direct choice and the address check
├── entrypoint.sh                           # M  starts and restarts the pod proxy after the CA bundle block, exports the proxy variables; the broker wait keeps probing the broker
├── Dockerfile                              # M  copies pod-proxy.mjs to /usr/local/lib/agentdesk/ with mode 0644
└── test/
    └── entrypoint.test.ts                  # M  setup, agent, resume, setup test and terminal all get the pod proxy
```

```text
packages/core/
├── src/
│   ├── broker/
│   │   └── grant.ts                        # M  grantHosts
│   └── kube/
│       ├── job-spec.ts                     # M  BrokerInput gains hosts and allowCidrs; brokerEnvVars validates and emits them
│       ├── fake-pod.mjs                    # M  broker calls choose broker or direct from the host list
│       └── fake-gateway.ts                 # M  gives the fake pod the dev hosts' CA, which direct calls must trust
└── test/
    ├── broker/
    │   └── grant.test.ts                   # M  grantHosts cases
    └── kube/
        ├── job-spec.test.ts                # M  the new env in both containers and both Job kinds
        ├── network-policy.test.ts          # M  pins the whole list of in-cluster destinations
        ├── fake-pod.test.ts                # M  both paths
        └── fake-gateway.test.ts            # M  the CA hand-over
```

```text
apps/worker/
├── src/
│   └── activities/
│       ├── run.activities.impl.ts          # M  passes hosts and allowed CIDRs
│       └── setup-test.activities.impl.ts   # M  same for setup tests
└── test/
    ├── run.activities.int.test.ts          # M  the run Job's own hosts only; no real credential
    └── setup-test.activities.int.test.ts   # M  same for the setup-test Job
```

```text
scripts/
├── pod-proxy.test.ts                       # A  host choice against matchRequest, ranges against the NetworkPolicy, internal address refused
├── broker-gate-pod.test.ts                 # M  the pod env
├── broker-gate-check.test.ts               # M  the new rule
└── broker-gate/
    ├── pod.ts                              # M  passes the host list and loopback as an allowed CIDR; keeps both grants of an agent case
    ├── check.ts                            # M  new rule: a host no grant of the case declares must not appear in the broker's log
    └── main.ts                             # M  hands the rule both grants
```

```text
apps/web/
└── e2e/
    └── local/
        ├── run-credential-broker.spec.ts   # M  direct and brokered calls
        └── helpers.ts                      # M  reads a run's broker log lines; broker calls for setup-test pods
```

```text
docs/
├── adr/
│   ├── 0107-run-sandbox-and-secrets.md     # M  Network, Credential broker, Runner, Consequences
│   └── 0113-build-ci-and-deployment.md     # M  what the broker gate now proves
└── conventions/
    └── security.md                         # M  §4 broker bullet: direct hosts and their two fences
```

### Third-party libraries

None. The pod proxy uses Node built-ins (`node:http`, `node:net`, `node:dns`), already in the runner image.

### Services and integrations

| Service | New or existing | How it is used |
| ------- | --------------- | -------------- |
| Credential broker | existing | Handles credential hosts only. Keeps its plain tunnel for undeclared hosts, which pods from an older image still use. |
| Kubernetes | existing | The Job carries two more env vars. The NetworkPolicy does not change. |

### Configuration

No new operator setting. An `external` NetworkPolicy must allow public egress, as the managed one does.

| Name | Kind | Added or changed | Where it is set | Default | Used by | Purpose |
| ---- | ---- | ---------------- | --------------- | ------- | ------- | ------- |
| `AGENTDESK_BROKER_HOSTS` | env var (pod) | added | Job spec, only with the broker on | absent: everything goes to the broker | `entrypoint.sh`, `pod-proxy.mjs`, `fake-pod.mjs` | Comma list of credential hosts. |
| `AGENTDESK_EGRESS_ALLOW_CIDRS` | env var (pod) | added | Job spec, only with the broker on, from `RUN_EGRESS_ALLOW_CIDRS` | none | `pod-proxy.mjs` | Ranges the operator opened. |
| `HTTPS_PROXY`, `https_proxy` | env var (pod) | changed inside the pod only | Job spec (unchanged `secretKeyRef` to the broker URL), then overridden by `entrypoint.sh` | unchanged | every tool in the pod | Points tools at the pod proxy. |

`NO_PROXY` does not change. The `AGENTDESK_` prefix is already reserved, so no project variable can set these names. The host list and the CIDRs are not secrets.

### Other decisions

- **Events and live updates:** no change.
- **Workflows:** no change, so no determinism concern.
- **Provider plugins:** no change, and no provider name in the new code.
- **Sensitive path:** run Job/runner.
- **ADRs:** no new ADR. ADR-0107 (Network, Credential broker, Runner, Consequences) is rewritten in place, ADR-0113 gains the gate's new rule, and the broker bullet of `docs/conventions/security.md` §4 is updated.

## Testing

Confirmed by the human at planning time.

Tests cover the business rules, all of them, and nothing else (human). Exit code 83, the restart loop, the version mix, the old broker tunnel, and the CONNECT-only and loopback-only listener are implementation choices and get no new tests. Existing tests of those areas stay as they are.

| Rule | Behaviour | Layer | Where the test lives | E2E env |
| ---- | --------- | ----- | -------------------- | ------- |
| BR-1 | A credential host goes to the broker and is authenticated | unit | `scripts/pod-proxy.test.ts` (reaches the broker double), `packages/core/test/broker/grant.test.ts` (`grantHosts`), `packages/core/test/broker/proxy-server.test.ts` (existing) | — |
| BR-1 | The same, from a run | e2e | `apps/web/e2e/local/run-credential-broker.spec.ts` | local |
| BR-1 | Gateway secret: the listed host is a credential host, and project or org B's pod never lists A's host | integration | `apps/worker/test/run.activities.int.test.ts` (two projects, two orgs) | — |
| BR-1 | Gateway secret: project A gets 200 through the broker, project B gets 401 direct | e2e | `apps/web/e2e/local/run-credential-broker.spec.ts` | local |
| BR-1 | Sign-in refresh: an answer-only host stays a credential host | unit | `packages/core/test/broker/grant.test.ts`, host table in `scripts/pod-proxy.test.ts` | — |
| BR-2 | A direct host answers and the broker gets no connection | unit | `scripts/pod-proxy.test.ts`, with a host table shared with `matchRequest` | — |
| BR-2 | A direct host answers and has no broker log line | e2e | `apps/web/e2e/local/run-credential-broker.spec.ts` (same run as BR-1) | local |
| BR-1, BR-2 | The agent's children, the terminal and a resumed pod take the same paths | integration | `images/runner/test/entrypoint.test.ts` (tmux environment, `RUN_MODE=resume`); the broker gate runs agent start and resume | — |
| BR-3 | A run's setup script takes both paths | unit, integration | `packages/core/test/kube/job-spec.test.ts` (the `setup` init container has the host list), `images/runner/test/entrypoint.test.ts` (`RUN_PHASE=prepare`) | — |
| BR-4 | A setup test takes both paths | unit, integration | `packages/core/test/kube/job-spec.test.ts` (setup-test Job), `apps/worker/test/setup-test.activities.int.test.ts`; the broker gate runs a real setup script | — |
| BR-4 | The same, with calls from the fake setup-test pod | e2e | `apps/web/e2e/local/run-credential-broker.spec.ts` | local |
| BR-5 | The pod holds placeholders only | integration | `apps/worker/test/run.activities.int.test.ts`, `apps/worker/test/setup-test.activities.int.test.ts` (existing cases plus the new env) | — |
| BR-5 | A person attached to the terminal sees placeholders only | e2e | `apps/web/e2e/local/run-credential-broker.spec.ts` (existing TC-1.1, TC-1.3) | local |
| BR-6 | Our infrastructure is unreachable | unit | `packages/core/test/kube/network-policy.test.ts`, `scripts/pod-proxy.test.ts` (a blocked address is never dialled) | — |

This is not a bug fix. The BR-2 case is written first and fails today.

**Where the tests run.** The pod proxy's cases live in `scripts/`, because `images/runner` tests run in no CI job while `test / scripts` does. The entrypoint cases run locally and are reported in the PR; the broker gate proves the wiring in CI. No CI change.

**E2E method.**

- Filter the broker log by run id (`subjectId`).
- Make the direct call first, then the credential call. Wait for the credential call's line, then assert there is no line for the direct host.
- The direct host is the dev Gateway host `localhost:3444`, in a project with no Gateway secret for it. Its 401 proves it was reached.
- Each e2e uses its own projects. Tests use port 0, no DNS and no sleeps.

### Not provable by e2e

- **BR-3:** the fake pod never executes a setup script. Proved by the Job spec and entrypoint tests.
- **BR-6:** `KUBE_MODE=fake` has no cluster network, and all fake hosts are loopback, which must be allowed. Proved by the network policy and pod proxy tests.
- **Sign-in refresh (a case of BR-1):** the fake pod runs no agent CLI. Proved by the unit tests, and the broker gate's `refresh_answered` runs the real CLIs.

### Fakes and fixtures

- **`fake-pod.mjs` (existing, changed):** picks the path from `AGENTDESK_BROKER_HOSTS`; when it is absent, the broker, as today. It runs no entrypoint, so it makes the choice itself. Direct calls trust `FAKE_STATE_DIR/dev-hosts/ca.crt`, which `fake-gateway.ts` hands to the pod. New cases in `fake-pod.test.ts` and `fake-gateway.test.ts` check both.
- **`helpers.ts` (existing, changed):** a broker log reader that fails when it finds no log; `addBrokerCalls` and `brokerCalls` also work on a setup-test pod's directory.
- **Pod proxy tests (new):** an injected resolver and dial, and a broker double.
- **Broker gate (existing, changed):** a new rule fails a case when the broker log has a host that no grant of the case declares; an agent case has two grants (start and resume). Gate pods get loopback in the allowed CIDRs. Board cases already clone from `code.gate.test`, which their grant does not declare, so this proves the direct path. New cases in `broker-gate-check.test.ts` and `broker-gate-pod.test.ts` check the rule and the pod env.
- Existing Job spec, fake pod, `broker-gate-pod` and `broker-wait` cases stay unedited; new cases are added beside them.

### Security tests

- **BR-5:** no real credential in the pod.
- **BR-6, network policy:** the only in-cluster destinations are DNS and the broker's proxy port; one new case pins the whole list.
- **BR-6, pod proxy:** a table holds every range of the NetworkPolicy, by IP, by name, with one private answer among public ones, and as IPv4 inside IPv6.
- **Tenant isolation (BR-1, Gateway secret):** a pod of another project or org never lists the host.
- No route or permission changes, so there are no authorization, webhook or attach tests.

### Coverage risks

- `job-spec.ts` (run-sandbox floor 86/65) and `packages/core/src/broker/**` (90/85) are covered by the BR-1, BR-3 and BR-4 cases.
- `images/runner` is not gated.
- If the changed lines of a gated package fall under 80%, cases are added to the rule they serve.

## Agent calls

- Agent call: the split lives in the runner image; `packages/core` computes the list, `apps/worker` passes it, and the broker does not change (architecture: `podJob` builds both kinds of Job, and the entrypoint's CA bundle block already sets up the broker in both containers and on resume)
- Agent call: `grantHosts` returns distinct lowercase `host:port` values, answer routes included (architecture: `auth.openai.com` has only an answer route)
- Agent call: the Job keeps the broker URL in `HTTPS_PROXY` and the entrypoint overrides it (architecture: the worker and the runner image deploy separately, so neither version mix breaks runs)
- Agent call: when the pod proxy cannot start, the pod ends with exit code 83 (architecture: as 81 and 82 do, not a silent fall back to the broker)
- Agent call: the pod proxy listens on the fixed port 3130 (architecture: the entrypoint can export it without reading it back, and 3128 and 3129 are taken in the broker gate)
- Agent call: the 502 text is `the run could not reach this host`, and a direct connection may take 10 s (architecture: one fixed text for every case, as the broker answers today)
- Agent call: a broker that cannot be reached for a credential host gets the same 502 answer (architecture: a refusal the broker itself sends is passed back unchanged)
- Agent call: both fences stay, the NetworkPolicy as the boundary and an address check in the pod proxy (architecture, business: the human gave a principle, not a pick; this keeps ordinary tools off our infrastructure even where the cluster does not enforce policies)
- Agent call: the pod proxy refuses every range the NetworkPolicy refuses, not the broker's shorter list (architecture, business, testing: the human said the sandbox must not reach our infrastructure)
- Agent call: `RUN_EGRESS_ALLOW_CIDRS` stays the one exception an operator can add (business: the operator opens those ranges on purpose, ADR-0107)
- Agent call: the pod proxy's own cases live in `scripts/pod-proxy.test.ts` (architecture: the runner's tests run in no CI job, and this rule needs a CI proof)
- Agent call: no on/off setting for the new behaviour (business: none was asked for)
- Agent call: "configured for placeholder replacement" means every host the grant declares, answer-only hosts included (business: sent direct, a CLI's refresh would break the sign-in)
- Agent call: the unit is host plus port (business: as in the grant)
- Agent call: the broker keeps its plain tunnel for undeclared hosts (business, architecture: pods started before the rollout or from an older image still send everything to it)
- Agent call: "never with real credentials" covers the credentials the broker handles today, so Exposed and Setup only secrets keep giving their real value to the pod (business: an admin chose that mode, and the human's answer says "today credential broker")

## Open questions

- None.

## E2E requirements

These rules are requirements. Each is what a user can see at the run terminal and setup-test log (the outermost places where a person sees what a call from a pod did; no screen or route changes); the feature is done when every case below passes as an e2e spec. Derived from this spec's business rules, ADR-0107, the credential broker spec (2026-12-20) and the runners spec (2026-12-18), not from the code.

### Rules

| Id | Category | Rule | Source |
| -- | -------- | ---- | ------ |
| BR-1 | side-effect | When a tool in a run pod calls a credential host with its placeholder, the agent or attached person runs it → the host accepts the call as authenticated, as today. | This spec, Business rules › Rules |
| BR-2 | side-effect | When a tool in a run pod calls any other public host, the agent or attached person runs it → the host answers, and the broker's log has no line for it. | This spec, Business rules › Rules |
| BR-3 | side-effect | When a run's setup script calls a credential host and another public host, the script runs → both answer, and only the credential host is in the broker's log. | This spec, Business rules › Rules |
| BR-4 | side-effect | When a setup test's script calls its code host and another public host, the person who started it reads the log → both calls succeeded, and only the code host is in the broker's log. | This spec, Business rules › Rules |
| BR-5 | permission | When a person attached to the terminal lists the environment and files, they look for credentials → they see placeholders for every credential the broker handles, never a real value. | This spec, Business rules › Rules |
| BR-6 | permission | When a tool in a run or setup-test pod calls our infrastructure (another pod or service in the cluster, a private or internal address, cloud metadata), by address or by name, the agent, script or attached person runs it → the connection fails. A range the operator opened on purpose is the one exception. | This spec, Business rules › Rules |

### Test cases

"The broker's log" is read for the case's own run or setup test only (spec ## Testing, E2E method). `localhost:3444` is the dev Gateway host: it answers 401 to a call without the real credential. Each case uses its own projects.

#### BR-1: A credential host accepts the call

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-1.1 | positive | local | Local stack with the credential broker on. A project with a code connection. Its run's pod is set to make a code host call for the run's own repository with its placeholder. | 1. Start a run. 2. Open the run's terminal and wait for the call's result. | 1. The code host accepts the call as authenticated (a success answer). 2. The broker's log has a line for the code host. |
| TC-1.2 | positive | local | Local stack with the broker on. Project A has a Gateway secret whose listed host is `localhost:3444`. Its run's pod is set to call that host with the secret's placeholder in the secret's attach slot. | 1. Start a run in project A. 2. Open the run's terminal and wait for the call's result. | 1. The host answers 200. 2. The broker's log has a line for `localhost:3444`. |
| TC-1.3 | negative | local | As TC-1.2, but the Gateway secret allows only GET, and the pod is set to POST to `localhost:3444` with the placeholder. | 1. Start a run in project A. 2. Open the run's terminal and wait for the call's result. | 1. The host answers 401: the call left without the credential. 2. The broker's log has a line for `localhost:3444` marked unmatched. |
| TC-1.4 | negative | local | Project A has a Gateway secret for `localhost:3444`. Project B has no Gateway secret. B's run's pod is set to call `localhost:3444`, then make a code host call with its placeholder. | 1. Start a run in project B. 2. Open the run's terminal and wait for both results. | 1. `localhost:3444` answers 401. 2. The broker's log for B's run has the code host's line and no line for `localhost:3444`. |

#### BR-2: Any other public host is reached directly

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-2.1 | positive | local | Local stack with the broker on. A project with a code connection and no Gateway secret. Its run's pod is set to call `localhost:3444` first, then make a code host call with its placeholder. | 1. Start a run. 2. Open the run's terminal and wait for both results. | 1. `localhost:3444` answers (401, which shows it was reached). 2. Once the broker's log has the code host's line, it has no line for `localhost:3444`. |
| TC-2.2 | boundary | local | A project with a code connection and a Gateway secret whose only listed host is `localhost:3445` (same host name, another port). Its run's pod is set to call `localhost:3444` first, then make a code host call with its placeholder. | 1. Start a run. 2. Open the run's terminal and wait for both results. | 1. `localhost:3444` answers 401. 2. Once the broker's log has the code host's line, it has no line for `localhost:3444`. |

#### BR-3: A run's setup script takes both paths

Not e2e: the fake pod never executes a setup script; proved by the Job spec and entrypoint tests, unit and integration (spec ## Testing).

#### BR-4: A setup test takes both paths

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-4.1 | positive | local | Local stack with the broker on. A project with a code connection and no Gateway secret, signed in as a person who may start a setup test. The fake setup-test pod is set to call `localhost:3444` first, then its code host with its placeholder. | 1. Open the runner's "Setup script" tab. 2. Press "Test setup". 3. Read the test's log. | 1. The log shows that both calls were answered: the code host accepted its call, and `localhost:3444` answered 401 (reached). 2. The broker's log has the code host's line and no line for `localhost:3444`. |
| TC-4.2 | negative | local | As TC-4.1, but the runner has a Gateway secret for `localhost:3444` and the setup script names it. A setup test does not get a Gateway secret. | 1. Open the runner's "Setup script" tab. 2. Press "Test setup". 3. Read the test's log. | 1. The log lists the secret's name as not set in a setup test, never its value. 2. `localhost:3444` answers 401. 3. The broker's log has the code host's line and no line for `localhost:3444`. |

#### BR-5: The terminal shows placeholders only

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-5.1 | permission | local | Local stack with the broker on. A project with a code connection, a board connection, an agent credential and a Gateway secret, each with a known test value. A running run of a board card, and a person with `terminal:attach` on it. | 1. Attach to the run's terminal. 2. List the environment. | 1. The variables for the code host token, board key and token, agent credential and Gateway secret hold placeholders. 2. None of the known real values appears. |
| TC-5.2 | permission | local | As TC-5.1. | 1. Attach to the run's terminal. 2. List the workspace and credential files and print their contents. | 1. Where a file holds a credential, it holds a placeholder. 2. None of the known real values appears. |
| TC-5.3 | boundary | local | As TC-5.1, plus an Exposed secret with a known test value (a mode the broker does not handle). | 1. Attach to the run's terminal. 2. List the environment. | 1. The Exposed secret's variable shows its real value. 2. The Gateway secret's variable still shows a placeholder. |

#### BR-6: Our infrastructure is unreachable

Not e2e: `KUBE_MODE=fake` has no cluster network, and all fake hosts are loopback, which must be allowed; proved by the network policy and pod proxy unit tests (spec ## Testing).
