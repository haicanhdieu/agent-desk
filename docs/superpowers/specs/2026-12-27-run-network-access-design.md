<!-- dev-plan: kind=spec id=run-network-access rev=3 hash=020f7f776e60 source=issue#697 -->
# Run network access design

Status: draft. Sensitive paths: run Job/runner, terminal, secrets/tokens (the broker proxy key moves to the gateway), RLS (a new table), migrations.
Source: issue #697

## Summary

Today a run's code can send data to any public address, and a project admin cannot limit it.
Each runner has two **Network access** profiles, **Setup** (the setup script and setup tests) and **Agent run** (the agent and its tools), each None, Limited or Full. A container held to None or Limited goes through a gateway in the run's pod, which checks every request of every tool; a pod with both profiles at Full is today's pod.
Admins and owners change each profile; a change applies to pods created after the save. Anyone who can read a run sees which sites were blocked, and in which phase.
Runners from before the setting existed are Full. New runners start both profiles at Limited with package managers allowed. The profiles per phase came with #733 (`2026-12-28-network-phase-profiles-design.md`).

## Business rules

Confirmed by the human at planning time.

"The run" includes its setup script, its agent, everything the agent starts and the terminal. The **setup phase** is the `setup` container, which clones, installs the pinned tools and runs the setup script; it exists only on a fresh start of a runner with a setup script. The **agent phase** is everything after it.

### Goal

A project admin decides which sites a runner's runs can use, people can see what was blocked, and a correctly set up run still does its job at every level.

### Actors

| Actor | May do |
| ----- | ------ |
| Owner, admin (org or project scope) | View (`setup:read`) and change (`setup:update`) both profiles on the project's runners. |
| Member, viewer | Cannot see or change the profiles. See the blocked sites of runs they can read (`run:read`). |
| Setup script, setup test | Are held to the runner's Setup profile. |
| Agent, anything it starts, terminal user | Are held to the runner's Agent run profile. |
| Ticket sources, SCM webhook senders | Never touch a profile. |

No new permission or role. A setup test's log keeps `setup:read`.

### Rules

Surface: UI (every change reaches a person on the Runners page, the run page and terminal, the setup test log or the project audit page)

A run "at" a level in a rule means that the profile of the phase making the call has that level.

| Id    | Category            | Rule |
| ----- | ------------------- | ---- |
| BR-1  | conditional-display | When an owner or admin opens a runner's network access → they see the Profile dropdown on "Setup", only the picked profile's picked level with its description, and what is always reachable; when they open the level dropdown, they see all three levels with their descriptions, and after picking one only that one shows. |
| BR-2  | conditional-display | When an admin picks Limited for a profile → they see that profile's "Allowed sites" box and Allow package managers; at None and Full both are hidden. |
| BR-3  | persistence         | When an admin saves a profile's level, rules or checkbox → they see the same values after a reload, and the other profile is unchanged. |
| BR-4  | persistence         | When an admin changes a profile's level and back, also with a save between → that profile's rules and checkbox are as before. |
| BR-5  | persistence         | When an admin creates a runner, or a new project gets its Default runner → both profiles show Limited with Allow package managers checked. |
| BR-6  | persistence         | When an admin opens a runner from before the release → it shows Full, and its runs reach what they did before. |
| BR-7  | persistence         | When an admin duplicates a runner → the copy shows the source's level, rules and checkbox in both profiles. |
| BR-8  | navigation          | When an admin opens the package manager list from the setting → they see every site on it. |
| BR-9  | conditional-display | When an admin picks None or Limited → the screen says the code host's GraphQL API can still reach other repositories the connection's token can; at Full it does not show. |
| BR-10 | conditional-display | When an admin picks Limited → the screen says rules only add up, so a path rule does not narrow a site the package manager list allows. |
| BR-11 | validation          | When an admin saves a line that is a bare `*`, a misplaced wildcard, a URL with a scheme, a port, an IP address, a query, or an invalid domain or path → they see an error naming that line, and nothing is saved. |
| BR-12 | validation          | When an admin saves rules with blank lines or duplicates (host case ignored) → the saved list shows each rule once. |
| BR-13 | limit               | When an admin saves more than 500 rules or a line over 1,000 characters → they see an error, and nothing is saved. |
| BR-14 | side-effect         | When a None run calls anything not always reachable, such as a registry or another repository (GraphQL excepted, BR-9) → the call fails. |
| BR-15 | side-effect         | When a Limited run calls a site a domain rule allows, over HTTP or HTTPS → it answers; any other site fails. |
| BR-16 | side-effect         | When a rule is `*.example.com` → a run reaches every subdomain at any depth, but not `example.com`. |
| BR-17 | side-effect         | When a rule has a path → a run reaches only matching paths; any other path on that site fails, on every request of a connection. |
| BR-18 | side-effect         | When Allow package managers is checked → a Limited run reaches the listed sites; unchecked, only what a rule names. |
| BR-19 | side-effect         | When a run is at Full → it reaches any public address by any port or protocol, as before. |
| BR-20 | side-effect         | When a correctly set up run is at any level → it reads its ticket, clones, calls the model, pushes and opens a pull request. |
| BR-21 | side-effect         | When a runner has a Gateway secret → its runs and setup tests reach that secret's sites at every level; a setup test does not get the secret itself. |
| BR-22 | permission          | When code in a None or Limited run changes its own settings, or uses an IP address, another port or protocol, or DNS lookups → it still cannot reach a site that is not allowed. |
| BR-23 | permission          | When a request connects to an allowed site but asks for one that is not allowed (domain fronting) → it is blocked as in BR-27, naming the site it asked for, and that site is in Blocked sites. |
| BR-24 | side-effect         | When an allowed site redirects to a blocked one → the second call fails. |
| BR-25 | permission          | When a run at any level calls a private or internal address, directly or through a listed domain → it fails, except in a range the operator opened; that range does not widen None or Limited. |
| BR-26 | side-effect         | When a setup script or setup test calls a site → it is allowed or blocked by the Setup profile; when the agent, a repository plugin or a terminal user calls one → by the Agent run profile. A plugin install that runs in setup (#743: Claude Code or Codex, a runner with no Setup only secrets, and a setup script or an Agent run that is not Full) follows the Setup profile. |
| BR-27 | feedback-state      | When a request is blocked → it fails quickly with a message that says network access blocked it and names the site. |
| BR-28 | feedback-state      | When a tool does not accept the gateway's certificate at None or Limited → it fails and never gets through unchecked. |
| BR-29 | conditional-display | When a run has blocked sites, anyone who can read the run opens it → they see a "Blocked sites" list, each site once with the phase or phases that blocked it ("Setup", "Agent run"), during the run and after it; a site stored before profiles has no phase. |
| BR-30 | conditional-display | When a run is blocked from many sites → every one of them is in the Blocked sites list with its phases, also after a reload and after the run ends. |
| BR-31 | feedback-state      | When a setup script fails after a blocked call → the setup test log names every blocked site. |
| BR-32 | state-transition    | When an admin changes either profile while a run has a pod, also while it is still in setup → that run keeps both profiles it started with, tighter or looser, also after Keep session or past its time limit. |
| BR-38 | state-transition    | When a run gets a new pod (new run, Resume, ticket reply, automatic resume, automatic requeue, reopened run), or a setup test starts → it uses the profiles saved at that time; a run that continues its session does not run setup again, so it follows the Agent run profile. |
| BR-39 | feedback-state      | When a limit cannot be put in place → a None or Limited run does not start and the run page says "the network limit could not be set up"; a resume, or a requeue once its tries are used up, stays paused with that reason, and a reopened run stays finished. |
| BR-40 | side-effect         | When an admin changes a profile → the project audit page shows who, when, which profile, old and new values; a save with no change adds nothing. |
| BR-41 | permission          | When a member or viewer opens the setting → they get Forbidden and cannot read or change it. |
| BR-42 | permission          | When an admin of another project or org asks for the runner → it is not found. |
| BR-43 | permission          | When a person can read but not change runners (fixture role only) → the setting is read-only. |
| BR-44 | persistence         | When two admins save one profile at once → the last save is shown, and both are in the audit log. |
| BR-45 | conditional-display | When an admin opens a profile → it says when a saved change applies: Setup says it applies to the setup script of new runs and setup tests, and that a resumed run uses only the Agent run setting; Agent run says it applies to new runs and to runs that come back from a pause, that a running run keeps its setting until its session is stopped or paused, and that a resumed run does not run setup again. |
| BR-46 | conditional-display | When only some paths of an allowed site were blocked → the Blocked sites list marks that site so on each phase it applies to ("(some paths)"; ", some paths" for a site with no phase), without showing the path. |
| BR-47 | feedback-state      | When a limit cannot be put in place for a setup test at None or Limited → the test fails without running the script, and its log says "The setup test did not start: the network limit could not be set up." |

BR-33 to BR-37 are not used: they covered live changes, which the human dropped. Their ids are not reused.

### Not observable

- How the lock and gateway work: internal design; its effect is BR-22.
- The gateway and the agent share one memory limit equal to the runner size: the agent has slightly less memory. When the cluster cannot apply the limit, the effect is BR-39.
- The pinned code host tool is downloaded without opening its site to the run: it happens before the run's code; its effect is BR-20.
- The rollout order: from the day the setting shows, BR-39 holds.

### States

| From | To | Who or what |
| ---- | -- | ----------- |
| Any level of a profile | Any other level | An owner or admin. It takes effect at the next pod. |
| A run with no pod | A pod with the current profiles | The run starts; a person resumes it; a ticket reply resumes it; it resumes automatically after a crash or lost pod; it is requeued automatically; or it is reopened. No person needs to have started it. A run that continues its session runs no setup, so only Agent run applies to it. |

Not a new pod, so both profiles stay: Keep session, and a working run that Auto requeue lets run past its time limit. The move from the setup phase to the agent phase is not a new pod either: each phase has the profile the pod started with.
A pod is freed by the idle end, the time limit, a requeue, Stop, Finish, Cancel, Close session or a crash. So most waiting runs pick up a change soon; a run that keeps working does not.

Forbidden: a running pod changing its profiles; a None or Limited phase starting unlimited.
No new run status, pause reason or automatic restart.

### Limits and validation

| Input | Format and limits | Default |
| ----- | ----------------- | ------- |
| Level | Required: None, Limited or Full | Limited in each profile (runners from before the setting: Full) |
| Allow package managers | On or off | On, in each profile |
| Rules ("Allowed sites") | Optional, one per line; `domain` or `domain/path`; at most 500 per profile and 1,000 characters per line | Empty |

Rule grammar:

- **Domain:** at least two labels, valid labels, at most 253 characters, last label not a number. International names in `xn--` form. Host case is ignored. `example.com` is that host only.
- **Wildcard in a domain:** `*` only as the whole first label. `*.example.com` is every subdomain at any depth, not the host itself. A bare `*` is refused.
- **No path:** every path of the site.
- **A path without `*`:** that exact path. `example.com/status` does not allow `/status/x`.
- **`/*` at the end:** everything below, at any depth, but not the path itself. `example.com/my-team/*` allows `/my-team/app.git/info/refs`, not `/my-team` or `/my-teamx/y`.
- **`*` as a whole part in the middle:** exactly one part, as in `api.example.com/repos/*/issues`.
- **`*` as a piece of a part** (`my-*`, `api-*.example.com`) is refused.
- `*.example.com/docs/*` is allowed.
- **Path matching:** case-sensitive; the query is ignored. A rule path is ASCII, with other characters percent-encoded. A path that can be read two ways (`..`, `//`, `\`, bad escapes) is refused in a rule and in a request matched against a path.
- A scheme, a port, an IP address, `?` or `#` in a rule is refused.

Blank lines and duplicates are dropped. When one line is wrong, nothing is saved. The API checks rules at every level, since they are kept when the level changes.

Rules only add up. There is no deny rule, so a path rule does not narrow a site that another rule, the checked package list or "Always reachable" allows in full.

Rules cover ports 80 and 443. Always reachable sites keep their configured port. At None and Limited, SSH, other ports and other protocols are refused.

**Always reachable**, at every level:

- the agent's model API; for a key-based agent this is the whole API host
- the run's repository on the code host (clone, fetch, push, pull requests)
- the run's ticket on the ticket source
- the hosts of the runner's Gateway secrets

Setup tests follow the Setup profile, as the setup script of a run does; the agent follows Agent run. Both profiles of a run hold the same always reachable list. A setup test therefore reaches the repository, the sites of the runner's Gateway secrets and the model API. The secret itself is still not given to the test, as today. The model API is that of the project's default agent, and no credential is given for it. A setup test has no ticket, so there is no ticket to reach.

**Package manager list:** the snapshot in issue #697, "Default allowed domains (package manager list)", unchanged.

**Blocked sites:** every one is saved and listed, each once, with no limit. A long list may load in parts, as long as every site can be reached.

### Edge cases

- Limited with no rules and the box off is allowed and acts like None.
- Package managers checked plus `github.com/my-org/*`: all of `github.com` stays open.
- At Limited, other repositories on the code host are blocked unless a rule or the checked list allows them.
- At None and Limited, the code host's GraphQL API can reach what the connection's token can. This is accepted; a token limited to one repository closes it.
- An admin tightens a runner while a run works: that run is not cut off. A person with `run:update` stops it to do that; resuming it uses the current Agent run profile.
- Several saves during a run: its next pod uses the latest one.
- A queued run whose pod does not exist yet uses the new profiles.
- Domain fronting: the site named and listed is the one the request asked for. If that site is allowed too (a tool sharing one connection), the request is still refused, so the tool opens its own connection, and nothing is listed.
- A redirect is checked hop by hop. A download that redirects to another host fails unless that host is allowed too.
- A repository plugin from a blocked site: its install fails with a warning and the run goes on, as today.
- A tool with its own certificate list (Java, `curl --cacert`) fails with a certificate error at None and Limited, even for an allowed site.
- Sites the agent tools try but do not need (`downloads.claude.ai`, `models.opencode.ai`) are not added; they show as blocked and the run goes on.
- Private addresses stay blocked by the installer-level block, as today. Where the installer opened a range, an address in it follows the same rules as any other site.
- A Gateway secret changed during a run reaches later pods only (ADR-0107), the same as this setting.
- A run whose runner was deleted gets None in both profiles.
- A setup test that cannot be limited fails with the reason as its log, as a setup test refused for Exposed secrets does (ADR-0107).

### Tenancy and permission

- Project level: every read and write is scoped by org (`withOrg`) and by project. An admin of P1 gets "not found" for P2's runner.
- Another org never sees the runner, its rules or its runs' blocked sites.
- A run obeys only its own runner's profiles.
- Blocked site names come from code in the run: they are redacted plain text, never a link, and the site name only, never the path or query.
- Ticket, comment and repository text never changes a rule.

### Lifecycle, compatibility and side effects

- Both profiles are created with the runner, copied by Duplicate and deleted with it. There is no version history.
- Every change is in the project audit log: who, when, which profile, old and new values.
- Every blocked site stays with the run after it ends.
- Runners from before the setting existed are Full and behave as before. A runner saved before the profiles shows its values in both. New runners, a new project's Default runner included, start both profiles at Limited. A new project may need rules added before its first run works.
- Pods running at release keep today's access until they are released.
- A runner created before the new API runs counts as existing at release, so it is Full. The rollout order (see Architecture, Rollout) means no old worker can meet a limited runner.
- BR-2 of `2026-12-26-broker-direct-egress-design.md` (any public host answers) then holds only at Full.
- Three points replace the issue's text, by the human's answers: a rule may hold a path, the rules box is labelled "Allowed sites" (the issue said "Allowed domains"), and a saved change does not reach running runs (the issue said "within about a minute").
- Side effects: an audit entry, the Blocked sites list on the run page, and blocked sites in the setup test log. No ticket comment, notification or status change.

### Out of scope

- An org-wide rule that caps what projects may choose.
- The real-cluster check: a separate later task for a person. It does not hold the release.

## Architecture

Confirmed by the human at planning time.

"Locked pod" is the pod of a None or Limited run or setup test. "Room" is the user and network namespace inside it that holds everything untrusted. "Spike" refers to the isolation spikes run for issue #697. "Not tried" marks a part no spike ran.

### Overview

```mermaid
flowchart LR
    subgraph web["apps/web"]
        TAB["Network access tab, Blocked sites"]
    end
    subgraph api["apps/api"]
        ROUTE["runner network profile route, run reads"]
    end
    subgraph contracts["packages/contracts"]
        PARSER["rule parser, limits, package list"]
    end
    DB[("Postgres: runners, runs")]
    subgraph worker["apps/worker"]
        START["pod start activities"]
    end
    subgraph core["packages/core"]
        POLICY["network-policy.ts"]
        JOB["job-spec.ts"]
    end
    SECRET["Job Secret"]
    subgraph pod["Locked pod (None, Limited)"]
        ROOM["locked room: setup, agent, terminal, relay"]
        GW["gateway container (runner image)"]
    end
    BROKER["Credential broker"]
    CRED["Credential hosts"]
    NET["Other allowed sites"]

    TAB -->|"PUT one profile"| ROUTE
    PARSER -->|"same rules"| TAB
    PARSER -->|"same rules"| ROUTE
    PARSER -->|"same rules"| GW
    ROUTE -->|"profiles, audit"| DB
    DB -->|"both profiles at every pod start"| START
    START -->|"profiles + grant routes"| POLICY
    POLICY -->|"network-policy key"| SECRET
    START -->|"locked shape"| JOB
    JOB -->|"creates"| pod
    SECRET -->|"mounted file, gateway only"| GW
    ROOM -->|"Unix socket, only way out"| GW
    GW -->|"credential host"| BROKER
    BROKER --> CRED
    GW -->|"after the private-address check"| NET
    GW -->|"log: blocked site"| START
    START -->|"blocked sites, count"| DB
    ROUTE -->|"run with count, pages of blocked sites"| TAB

    classDef new stroke-width:3px,stroke:#2a7
    classDef changed stroke-dasharray:4 3,stroke:#a70
    class PARSER,POLICY,GW,ROOM new
    class TAB,ROUTE,DB,START,JOB,SECRET changed
```

Green, thick: new. Orange, dashed: changed. The broker does not change. A pod with both profiles at Full takes today's path and has none of the new parts. The gateway serves one socket per locked profile.

**Where each piece lives**

- `packages/contracts`: rule parser, limits, package list, setting and blocked-site types. One parser serves the form, the API and the gateway.
- `packages/db`: the table `runner_network_profiles`, the old columns on `runners`, the table `run_blocked_sites`, a count on `runs`.
- `packages/core`: gateway and its process entry, path matcher, policy, Job spec.
- `apps/api`: the route, audit entry, run reads, terminal.
- `apps/worker`: pod start, following the gateway log.
- `images/runner`: the room, the relay, the attach scripts, the seccomp profile and the bundled gateway.
- `apps/web`: see UI and Storybook.

The gateway is part of Agent Desk; whoever installs it has nothing to configure. It is TypeScript in `packages/core/src/gateway/` and ships in the runner image as one bundled file, `/usr/local/lib/agentdesk/gateway.mjs`. The worker starts the gateway container from `RUNNER_IMAGE`, the same image as the agent container, so both always match.

- `scripts/runner-context.mjs`, which already assembles the runner image's files, makes the bundle with the Vite the repo has (`apps/web`). A trial on `broker/ca.ts` with `@peculiar/x509` gave one 433 KB file that imports only Node's own modules and signs a valid certificate. That was Node 26 on a laptop, not yet Node 22 in the image.
- The CI jobs that build the runner image must install packages first; today they do not.
- The agent can read the gateway's code in its image. That is no secret: the key, the policy and the CA key are mounted only in the gateway container.
- It is not started from the worker image, as the broker is, because the worker is never told its own image name. Reading its own pod would need a new cluster permission, and guessing the name from `RUNNER_IMAGE` breaks with digests and private registries.

**Gaps today**

| Today | Gap |
| ----- | --- |
| `podJob` builds one shape for runs and setup tests (`packages/core/src/kube/job-spec.ts`) | No second container, no lock |
| `pod-proxy.mjs` runs inside the agent container; tools may ignore it | It cannot be the boundary, and it holds the broker key next to the agent |
| The broker reads HTTPS of credential hosts only and forwards uncovered requests without a credential | Other repositories stay reachable at None |
| Pod limits equal the reservation and are set on each container (ADR-0109) | Two containers need one shared limit |

#### Contracts

- `NetworkProfile` is `setup` or `agent`, the names of the two containers. `RunnerNetworkAccess { level: 'none' | 'limited' | 'full', allowedRules: string[], allowPackageManagers: boolean }` is one profile's setting.
- `RunnerDto.networkProfiles` (one setting per profile) and `PutRunnerNetworkAccessRequest` (one profile's full setting). `RunnerDto.networkAccess` stays, deprecated, with the Agent run values, for pages opened before the release.
- `BlockedSite { host, kind: 'site' | 'path', profiles: { profile, kind }[] }` and `BlockedSitePage` (`pageOf(BlockedSite)`); `profiles` is empty for a site stored before profiles. `AuditEntryDto.networkProfile` names the saved profile, or is null.
- `blockedSiteCount` on `RunDto` and `RunStatusEvent`; it is left out of `RunListItem`
- `PauseReason` does not change.

The field is `allowedRules` and the column `allowed_rules`, because a rule combines domain, path and wildcard. The screen label is "Allowed sites". With ASCII paths the largest policy stays near 500 KB, under a Secret's 1 MiB.

#### Worker

- Every pod start reads the runner and both its profiles under `withOrg` plus `project_id`, through one reader in `packages/core/src/runners/network-profiles.ts`. All starts go through two activities, `createRunSecretAndJob` and `createSetupTestJob`, the only callers of `ensureJob`: new run, a person's resume, a ticket reply, automatic resume after a crash, automatic requeue at the time limit, reopen, setup test.
- A run's `setup` container follows Setup and its `agent` container Agent run. Both containers of a setup test follow Setup. Only the containers a pod has count: a run with no setup script and no plugins in setup (#743), or one that continues its session, has `agent` only.
- An extended pod (Auto requeue on, `setJobDeadline`) is the same pod and keeps its profiles past its time limit. The ways a pod is freed need no change.
- A pod whose containers are all Full takes today's path untouched. Otherwise the worker computes the policy once and builds a locked pod.
- The policy (`{ version: 2, profiles }`, the rules, package list and always-reachable entries of each locked profile in use) is one more key, `network-policy`, in the pod's own Job Secret, mounted as a file only in the gateway. The Secret already exists, is per pod and is deleted with it. A start whose Secret would pass 1 MiB is refused as one that cannot be limited.
- One function, `alwaysReachable` in `packages/core/src/runners/network-policy.ts`, builds the always-reachable list for runs and setup tests from the same parts: code host, ticket source, agent, Gateway secrets.
- A setup test's policy also holds the runner's Gateway secret sites and the model API of the project's default agent. Its grant does not change: code host only. The activity reads the agent's `podAccess` and the Gateway settings for hosts and paths and drops the values: no secret, placeholder or variable for them reaches the grant, the Job Secret or the pod.
- A setup test's call to such a site therefore goes out without a credential: direct from the gateway, after the private-address check with the installer's opened ranges, on the port the secret names.
- When the default agent is missing or has no usable credential, the setup test runs without the model API.
- Retry of a failed start: with no pod yet, the attempt reads the profiles again and replaces the key, as it does for the proxy key. With a pod already there, the key is left alone (`grantKept` logic).
- A run whose runner was deleted gets None in both profiles.
- One small workflow change in `run.workflow.ts`, for the reason text only. A resume or requeue that cannot be limited today says just "the pod could not start". It gets its own failure type and result field, so the run shows "the network limit could not be set up". A new run that is refused fails with the same reason. It is guarded by `patched('network-start-refused')`. No signal and no pause reason.
- A refusal that would repeat (memory limit dropped, broker off, seccomp profile missing on the node) is not retried automatically. A failure inside the pod (room, gateway) is retried as any failed start is today.
- A setup test that cannot be limited is refused through `recordRefusal`: it ends as `failed`, with the reason as a line in its log. No new field.

#### Locked pod

In start order:

1. **`gateway`**: native sidecar, runner image, UID 10002, RuntimeDefault seccomp. It alone gets the broker proxy key (`secretKeyRef`) and the broker's CA certificate. It logs nothing but blocked sites and its own errors. It listens on one Unix socket per locked profile, each on its own shared volume, `gateway-shared-<profile>`, which only the container of that profile mounts, read-only. Its startup probe passes once the policy file is read and every socket answers.
2. **`fetch-tools`**, only on a fresh run whose plugin declares tools and whose installing container is locked (`setup` when the pod has one, else `agent`) (a resume or requeue finds them on the volume and only relinks, `install-tools.mjs --relink`; a setup test installs none): downloads the pinned, checksummed files before any repository code exists. The entrypoint then installs them through the existing `AGENTDESK_TOOLS_LOCAL_DIR`. Without this step None ends every GitLab run (exit 86). gitlab.com does not open for the run.
3. **`setup` and `agent`**: in a locked one, `room.sh` makes the user and network namespace, starts the relay, drops all capabilities, then runs the unchanged phases of `entrypoint.sh`. In a mixed pod the Full container has today's Full shape (`RuntimeDefault` seccomp, broker proxy env, broker CA mount, no room) and the locked one the locked shape.

- **Start limit:** a pod must start `setup` or `agent` within 2 minutes of its creation (`follow-core.ts`), and a tool download alone may take 110 s. While `gateway` and `fetch-tools` make progress, the limit counts from the end of the last finished one. `getRunPod` also reads these two containers, or their failure would look like a lost pod.
- **Room failure** exits 84.
- **Seccomp** on a locked `setup` or `agent`: `Localhost`, the node default plus `unshare` and `setns`, under the fixed name `agentdesk/room.json`. A node without the file cannot create the container. The worker reads that from the pod's waiting reason and refuses the start at once, instead of waiting out the 2 minutes. The exact reason text was not tried. gVisor also needs the `dev.gvisor.spec.mount.*` annotations and the matching containerd setting.
- **Relay:** a Perl relay, TCP and DNS only. Tools that ignore proxy settings are caught too, so their requests are checked and named. runc nodes need the `nft_tproxy` module, which the kernel loaded by itself in spike 3; gVisor uses its own redirect. The relay finds out which one works. The gVisor annotations are always set, and runc ignores them. The relay must set `TCP_NODELAY`.
- **DNS** in the room returns a made-up address per name. The gateway alone does real lookups, and only for allowed names. This closes the DNS leak.
- **One shared limit:** `spec.resources` equals the reservation, with no CPU or memory limit on the containers, in a mixed pod too. Requests stay as today. This needs Kubernetes 1.34+ and cgroup v2.
- **Refusal when the limit is dropped:** before creating a locked Job the worker sends it as a dry run and refuses the start when `spec.resources` comes back missing. It checks the real pod again when it appears, because a LimitRange acts on pods, not Jobs. It deletes the Job if the field is gone or a container got its own memory limit. Not tried.
- **Exec:** every exec enters the room first; `agentdesk-attach` does it itself. The plain `tmux attach` fallback is removed.
- **Failure:** anything that fails (room, relay, gateway, unsupported cluster) ends the run with a plain reason. It never runs open.
- Rules reach the pod as a mounted file, never in a command or the Job spec.

#### Gateway decision order, per request

1. Take the site from the connection. The TLS name and the Host (or `:authority`) must equal it. This closes domain fronting.
   - On a mismatch the answer is 421 with the text `Network access blocked: <site asked for> (this connection is for <site of the connection>)`. A wrong TLS name is answered the same way on the first request, so the tool still gets a text.
   - The site asked for goes on Blocked sites when the policy does not allow it. When it is allowed on its own, nothing is listed.
   - A missing, double or malformed Host gets 400 naming the connection's site and lists nothing. The Host is untrusted: it is checked as a host name before it goes into a text or a log.
2. The request is allowed if an always-reachable entry or a rule covers its host, port and path; else 403 `Network access blocked: <host>`. The gateway ends TLS for blocked sites as well, so HTTPS tools get this text.
3. A path rule uses the strict parser proven in spike 4: any path that could be read two ways is refused. A rule with no path does not look at the path.
4. A grant host goes to the broker. Any other host goes direct after the private-address check, to the checked address.

- Every request on a connection is checked. HTTP/1.1 and HTTP/2 from tools are supported. SSH, UDP and other protocols are refused.
- Ports are 80 and 443; an always-reachable host keeps its declared port.
- "Always reachable" is the host and path of the grant's own routes (model API, run repository, ticket, Gateway secret hosts), from the existing `podAccess` routes. A setup test also has the sites named under Worker, which are not in its grant. Other repositories at None are therefore refused by the gateway. `api.anthropic.com` is declared with every path, so Claude's organisation policy calls pass.
- Limits on headers, body handling, connections and idle time follow `BrokerLimits`. The CA list is loaded once.
- The gateway does not reuse `packages/core/src/broker/route-match.ts`.

#### Certificates

- The gateway makes its own CA per pod. The key stays on an in-memory volume mounted only in the gateway, so a gateway restart keeps the same CA. It is valid for 30 days, as the broker's run CA is, because a pod's time can be extended.
- The agent trusts the gateway CA only. The gateway trusts the broker's run CA for grant hosts and public roots for the rest. The broker keeps its behaviour. Not tried with the real broker.
- In a locked container, the joined CA file is mounted over the system file as well as set in today's variables, plus `NODE_USE_ENV_PROXY=1`.

#### Rollout

- The order, so that a None or Limited run never starts unlimited: migration, then the new worker with its matching runner image on all replicas (old workers gone), then the new API and web. Until the new API runs, every runner is Full, so no old worker can meet a limited one. The operator keeps this order; code cannot enforce it on an old worker.
- After that the worker must not go back to an older version, which would run None and Limited runners open. `releases.md` already makes releases forward-only after a migration; the `platform-setup.md` runbook says it for `main` builds too.
- The profiles keep that order: migration, the worker with its matching runner image, the API, the web app. The worker must not go back to one that reads only the old columns. While the API rolls over, a save made on an old API on a runner that already has profile rows is not applied, and a duplicate made there copies the old columns only (ADR-0113).
- A new worker with an old runner image cannot run a locked pod (no `room.sh`, no gateway): the start fails with the reason. ADR-0113 says that pair is fine; it stays so for Full only.
- The broker does not change, so it has no place in the order.
- Operators prepare nodes first (see Preparing the servers): new runners start at Limited, and on an unprepared node None and Limited runs are refused with the reason. Full works everywhere.
- Prove first in the build, because no spike tried them: the gateway in front of the real broker, this gateway on Kubernetes or gVisor, and the dry-run check.

#### Preparing the servers

Once per node, by hand, as the `platform-setup.md` runbook says:

| Part | What to do |
| ---- | ---------- |
| Seccomp profile | Copy the file `agentdesk/room.json` into the kubelet's `seccomp` folder. The runner image holds it. Kubernetes has no API to send it. |
| gVisor nodes only | Set `pod_annotations = ["dev.gvisor.*"]` in containerd. |
| `nft_tproxy` | Nothing, unless a node blocks module loading. |

The worker writes the pod annotations itself. A helper pod on every node that copies the profile is not part of this change.

### Data model

Migration: `0102_runner_network_access.sql` (runners) and `0103_run_blocked_sites.sql` (the new table and the count on `runs`); the profiles add `0104_runner_network_profiles.sql` and `0105_run_blocked_sites_profiles.sql`.

```mermaid
erDiagram
    PROJECTS ||--o{ RUNNERS : "has"
    RUNNERS ||--o{ RUNNER_NETWORK_PROFILES : "has one per profile"
    RUNNERS ||--o{ RUNS : "sets the network of (count added)"
    RUNS ||--o{ RUN_BLOCKED_SITES : "was blocked from (new table)"
```

#### runners (changed; scope: project)

The three network columns are no longer updated. They are read only for a runner with no profile row, and then for `setup` and `agent` alike.

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| `network_level` | text | no | `full` | check: `none`, `limited`, `full` | added | Existing rows become Full. The default stays `full`; the new API writes `limited` itself in both places that create a runner (`runners.service.ts`, `projects.service.ts`). |
| `allowed_rules` | text[] | no | `{}` | — | added | The rules; each combines domain, path and wildcard |
| `allow_package_managers` | boolean | no | `true` | — | added | |

RLS: unchanged; the existing `orgPolicy()` covers it.

#### runner_network_profiles (new; scope: project)

One row per runner and profile: `org_id`, `project_id`, `runner_id` (references `runners(id)`, on delete cascade), `profile_code` (check: `setup`, `agent`), `level` (no default), `allowed_rules`, `allow_package_managers`, `updated_at`. Primary key (`runner_id`, `profile_code`). `orgPolicy()`, forced, with grants to `agentdesk_app`; reads and writes also filter by `project_id`.

A runner with no row reads the old columns for `setup` and `agent`. With one row, a missing profile is None. A new runner gets both rows at Limited with package managers on, Duplicate copies both, and the first save of a runner with no row writes both, the unsaved one from the columns. There is no backfill.

//### runs (changed; scope: project)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| `blocked_site_count` | integer | no | `0` | — | added | Rows in `run_blocked_sites`. The page knows whether to show the section, and hears of new sites, without counting rows each time. |

RLS: unchanged; the existing `orgPolicy()` covers it.

#### run_blocked_sites (new; scope: project)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| `org_id` | uuid | no | — | index | added | Tenant; no foreign key of its own, as `run_activity` |
| `project_id` | uuid | no | — | — | added | Project scope; no foreign key of its own |
| `run_id` | uuid | no | — | primary key with `host`; references `runs(id)`, on delete cascade | added | |
| `host` | text | no | — | primary key with `run_id`; check 1 to 253 characters | added | Host only, never a path |
| `kind` | text | no | — | check: `site`, `path` | added | A `path` row becomes `site` if the whole site is blocked later |
| `profile_kinds` | jsonb | no | `{}` | — | added | The kind per profile, such as `{"setup":"site","agent":"path"}`; empty for a site stored before profiles |
| `first_blocked_at` | timestamptz | no | `now()` | index (`run_id`, `first_blocked_at`, `host`) for the list | added | |

RLS: `orgPolicy()`, forced, with grants to `agentdesk_app`. Reads also filter by `project_id`.

It is a table because an unlimited list in a column would be rewritten in full for every new site and sent with every run read.

### API

| Method | Path | Who may call it | Request | Response | Contract |
| ------ | ---- | --------------- | ------- | -------- | -------- |
| PUT | `/api/runners/:runnerId/network-profiles/:profile` (new; replaces `PUT /api/runners/:runnerId/network-access`, which answers 404) | `setup:update`, project level, `any` | `PutRunnerNetworkAccessRequest`: one profile's full setting | `RunnerDto`; 400 (unknown profile, or with the pointer of the bad line), 403, 404 | `network-access.ts`, `runners.ts` |
| GET | `/api/projects/:projectId/runners` | `setup:read`, project level, `any` | unchanged | page of `RunnerDto`, with `networkProfiles` | `runners.ts` |
| GET | `/api/runners/:runnerId` | `setup:read`, project level, `any` | unchanged | `RunnerDto`, with `networkProfiles` | `runners.ts` |
| GET | `/api/runs/:runId/blocked-sites` (new) | `run:read`, project level | `PageQuery` | `BlockedSitePage` with each site's `profiles`, first blocked first; 403, 404 | `network-access.ts` |
| GET | `/api/runs/:runId` | `run:read`, project level | unchanged | `RunDto`, with `blockedSiteCount` | `runs.ts` |
| GET | `/api/projects/:projectId/runs/:number` | `run:read`, project level | unchanged | `RunDto`, with `blockedSiteCount` | `runs.ts` |

Tenant data touched: the project's runners and their network profiles, and its runs and their blocked sites.

- The save writes the audit entry `project.runner_network.updated`, with the profile, before and after, in the same transaction. An unchanged save writes none.
- The blocked sites route filters by run and `project_id` inside `withOrg`. First blocked first, so pages do not shift while new sites arrive. Every page can be loaded, so every site can be seen.
- The run stream's status frame carries `blockedSiteCount`. When it grows, the page reloads the list page on screen, unless that page is already full: new sites go to the last page, so only the total moves.
- WebSocket terminal: authorization is unchanged. The attach enters the room.
- Webhooks: no change.

Naming: every path follows `docs/conventions/backend.md` §12. A profile is addressed by its natural key under `network-profiles`, as `/env-vars/:name` is. `blocked-sites` is a collection under its run, paged in the query.

### Folder structure

```text
packages/contracts/
└── src/
    ├── routes.ts                            # M  two new routes
    ├── route-access.ts                      # M  their access entries
    └── schemas/
        ├── network-access.ts                # A  setting, rule parser, limits, package list, BlockedSite and its page
        ├── network-access.test.ts           # A  grammar, line errors, package list
        ├── runners.ts                       # M  networkAccess and PUT request
        ├── runs.ts                          # M  blockedSiteCount
        ├── events.ts                        # M  blockedSiteCount on the status frame
        └── audit.ts                         # M  project.runner_network.updated
```

```text
packages/db/
├── src/schema/app.ts                        # M  runner columns, run_blocked_sites, count on runs
├── migrations/
│   ├── 0102_runner_network_access.sql       # A  runner columns
│   ├── 0103_run_blocked_sites.sql           # A  table with forced RLS and grants; count on runs
│   └── meta/                                # M  Drizzle journal and snapshots
└── test/
    ├── applied-migrations.sha256            # M  new hashes
    ├── migrate.int.test.ts                  # M  existing runners become Full
    ├── rls.int.test.ts                      # M  the new table
    └── tenant-isolation-catalog.int.test.ts # M  the new table
```

```text
packages/core/
├── src/
│   ├── gateway/
│   │   ├── main.ts                          # A  gateway process entry, the file that is bundled
│   │   ├── index.ts                         # A  gateway: exports
│   │   ├── server.ts                        # A  gateway: request checks
│   │   ├── policy.ts                        # A  gateway: allow or refuse
│   │   ├── path-match.ts                    # A  gateway: strict path matching
│   │   ├── dns.ts                           # A  gateway: name lookups
│   │   ├── ca-store.ts                      # A  gateway: per-pod CA
│   │   └── blocked-log.ts                   # A  gateway: one line per blocked site
│   ├── kube/
│   │   ├── job-spec.ts                      # M  locked pod
│   │   ├── gateway.ts                       # M  dry run, pod check, missing profile, gateway log, init container states
│   │   ├── real-gateway.ts                  # M  dry run, pod check, missing profile, gateway log, init container states
│   │   ├── fake-gateway.ts                  # M  runs the real gateway code locally
│   │   └── fake-pod.mjs                     # M  uses that gateway
│   └── runners/
│       ├── network-policy.ts                # A  setting plus always-reachable sites → policy, for runs and setup tests
│       └── resolve.ts                       # M  loads the setting; deleted runner gives None
└── test/
    ├── gateway/
    │   ├── main.test.ts                     # A  start and readiness
    │   ├── server.test.ts                   # A  request checks, fronting
    │   ├── policy.test.ts                   # A  other repositories, real podAccess routes
    │   ├── path-match.test.ts               # A  hostile paths
    │   └── dns.test.ts                      # A  name lookups
    ├── kube/
    │   ├── job-spec.test.ts                 # M  pod shape
    │   ├── real-gateway.test.ts             # M  dropped limit, missing profile, init container states
    │   └── fake-gateway.test.ts             # M  local gateway
    └── runners/network-policy.test.ts       # A  policy per level; a run and a setup test get the same sites
```

```text
apps/api/
├── src/
│   ├── audit/audit-changes.ts               # M  before and after
│   ├── projects/projects.service.ts         # M  Default runner of a new project written as Limited
│   ├── runners/
│   │   ├── runners.service.ts               # M  new runner written as Limited; save and audit
│   │   ├── runners.controller.ts            # M  route handler
│   │   └── runner-duplicate.ts              # M  copies the setting
│   ├── runs/
│   │   ├── runs.service.ts                  # M  blocked sites page and count
│   │   └── runs.controller.ts               # M  route handler
│   ├── sse/
│   │   ├── sse.service.ts                   # M  count in the status frame
│   │   ├── status-key.ts                    # M  count in the status frame
│   │   └── status-key.test.ts               # M  a new count is a new frame
│   └── terminal/terminal.gateway.ts         # M  fallback removed
└── test/
    ├── helpers/runners.ts                   # M  level override
    ├── runners.int.test.ts                  # M  setting, defaults, access, isolation, audit
    ├── runs.int.test.ts                     # M  who can read blocked sites
    └── terminal.int.test.ts                 # M  attach
```

```text
apps/worker/
├── src/
│   ├── activities/
│   │   ├── run.activities.ts                # M  refusal type and result field
│   │   ├── run.activities.impl.ts           # M  policy key, locked start, refusal, blocked sites
│   │   ├── setup-test.activities.impl.ts    # M  policy key, locked start, refusal, blocked sites
│   │   ├── blocked-sites.ts                 # A  follows the gateway log, checks, saves in batches
│   │   ├── setup-test-events.ts             # M  `blocked_site` line
│   │   ├── project-env.ts                   # M  Gateway secret access shared by runs and setup tests
│   │   └── follow-core.ts                   # M  start limit while tools are fetched
│   └── workflows/run.workflow.ts            # M  network reason of a refused resume or requeue
└── test/
    ├── follow-core.test.ts                  # M  start limit
    ├── run.activities.int.test.ts           # M  pod inputs, resume and requeue use the current setting, many blocked sites
    ├── setup-test.activities.int.test.ts    # M  pod inputs, refusal, blocked sites, sites without secrets
    ├── run.workflow.resuming.test.ts        # M  refused resume
    ├── run.workflow.auto-resume-retry.test.ts   # M  refused automatic resume and requeue
    └── run.workflow.*.test.ts               # M  start-call assert in each resume kind's case, where missing
```

```text
images/runner/
├── Dockerfile                               # M  room files, gateway bundle, seccomp profile
├── entrypoint.sh                            # M  start order
├── install-tools.mjs                        # M  fetch-only step
├── room.sh                                  # A  makes the locked room
├── room-relay.pl                            # A  TCP and DNS relay
├── seccomp/room.json                        # A  node seccomp profile, also kept in the image
├── bin/
│   ├── agentdesk-attach                     # M  enters the room
│   ├── agentdesk-detach                     # M  enters the room
│   └── agentdesk-end                        # M  enters the room
└── test/
    ├── entrypoint.test.ts                   # M  refusal when the lock fails
    └── install-tools.test.ts                # M  fetch-only step
```

```text
apps/web/
├── e2e/
│   ├── local/
│   │   ├── run-network-access.spec.ts       # A  end-to-end cases, lower role included
│   │   └── helpers.ts                       # M  setRunnerNetwork
│   └── mock/
│       ├── runners.spec.ts                  # M  setting cases, level dropdown (or a sibling file)
│       ├── run detail spec                  # A or M  Blocked sites: pages, collapse, height and scroll; the plan names the file
│       └── project-audit.spec.ts            # M  audit text
└── src/
    ├── app/routes/
    │   ├── o.$org.p.$project.desk.runners.tsx   # M  `tab=network`, the save
    │   └── o.$org.p.$project.runs.$run.tsx      # M  new `validateSearch` with `page`, the list query
    ├── components/
    │   ├── index.ts                             # M  exports
    │   ├── RunnerNetworkFields.{tsx,module.css,stories.tsx,test.tsx}       # A  level dropdown, rules, checkbox, notes
    │   ├── PackageManagerListDialog.{tsx,module.css,stories.tsx,test.tsx}  # A  the list
    │   ├── RunBlockedSites.{tsx,module.css,stories.tsx,test.tsx}           # A  the list on the run page
    │   ├── RunnerDialog.{tsx,stories.tsx,test.tsx}  # M  duplicate text
    │   └── AuditRow.stories.tsx                 # M  the new row
    ├── features/
    │   ├── audit/
    │   │   ├── changeRows.ts, changeRows.test.ts         # M  fields of the new row
    │   │   └── describeAction.ts, describeAction.test.ts # M  text of the new row
    │   ├── runners/
    │   │   ├── map.ts, map.test.ts              # M  the setting
    │   │   ├── mutations.ts, mutations.test.ts  # M  the save
    │   │   └── runners.route.test.tsx           # M  the tab
    │   ├── runs/
    │   │   ├── queries.ts, queries.test.ts      # M  the blocked sites query
    │   │   ├── detail.map.ts, detail.map.test.ts    # M  blocked sites, reason text, count
    │   │   ├── applyEvents.ts, applyEvents.test.ts  # M  patches the live count
    │   │   ├── realtime.test.tsx                # M  a higher count reloads a page with room, not a full one
    │   │   └── detail.route.test.tsx            # M  Blocked sites
    │   └── setup-script/map.ts, map.test.ts     # M  blocked sites in the failure detail; their log lines are never dropped
    ├── mocks/
    │   ├── index.ts                             # M  exports
    │   ├── types.ts                             # M  new fields
    │   ├── runners.ts                           # M  one runner per level, one with path rules
    │   ├── runDetail.tsx                        # M  run with blocked sites
    │   ├── dto/{runners,runs}.ts                # M  new fields
    │   └── msw/{db,handlers,contract.test}.ts   # M  new route and fields
    └── screens/
        ├── index.ts                             # M  exports
        ├── DeskRunnerNetwork.tsx                # A  the tab's form
        ├── DeskRunners.tsx, deskRunners.test.tsx    # M  fourth tab
        ├── RunDetail.tsx                       # M  passes the list to the panel
        ├── RunSidePanel.tsx, runDetail.test.tsx     # M  Blocked sites section
        ├── desk.stories.tsx                     # M  see UI and Storybook
        ├── runDetail.stories.tsx                # M  see UI and Storybook
        └── storyIds.ts                          # M  new screen stories
```

```text
(repo root)/
├── .github/workflows/{ci,publish-main,release}.yml  # M  install packages before the runner image is built
├── scripts/
│   ├── runner-context.mjs                   # M  bundles the gateway into the runner image's files
│   ├── runner-context.test.ts               # M  the bundle is there and needs no package
│   ├── smoke-broker.sh                      # M  gateway container, escape list, locked shell cases
│   └── broker-gate/{check,hosts,main,pod}.ts    # M  allowed and blocked cases; comment ids asked from outside a locked pod
└── docs/
    ├── adr/
    │   ├── 0107-run-sandbox-and-secrets.md  # M  Job and pod, Network, Broker, Runner, gaps
    │   ├── 0108-run-lifecycle.md            # M  each new pod reads the current setting, patch name, start limit
    │   ├── 0109-capacity-and-admission.md   # M  pod-level limit
    │   ├── 0110-live-view-terminal-sse-transcript.md    # M  attach, status frame, blocked sites
    │   └── 0113-build-ci-and-deployment.md  # M  gateway bundle in the runner image, node setup, deploy order
    ├── conventions/security.md              # M  §4 seccomp and egress
    └── runbooks/
        ├── platform-setup.md                # M  node preparation and deploy order
        └── network-access-cluster-check.md  # A  real-cluster checklist
```

### Third-party libraries

| Library | New or existing | Used for | Approval |
| ------- | --------------- | -------- | -------- |
| `@peculiar/x509` | existing (pinned in `packages/core`) | Gateway certificates | existing |
| Vite | existing (`apps/web`) | Bundles the gateway into one file for the runner image | existing |
| `@kubernetes/client-node` | existing | Already types pod-level resources (`V1PodSpec.resources`) | existing |

The rest is Node's own `http`, `http2` and `tls`, and Perl, `unshare`, `nsenter` and `setpriv`, which are in the runner base image. No new dependency.

### Services and integrations

| Service | New or existing | How it is used |
| ------- | --------------- | -------------- |
| Gateway container | new, one per locked pod | The existing runner image (`RUNNER_IMAGE`) with the bundled gateway as its command. It checks every request. One per run, so there is no shared bottleneck. |
| Credential broker | existing | No code change. The gateway calls it for credential hosts. Comment ids (#705) keep working: the broker sees the same calls, and the worker, not the pod, collects them. With the broker off (development only), None and Limited runs are refused, as Gateway secrets are. |
| Kubernetes | existing | Locked pods need 1.34+, cgroup v2 and prepared nodes: the seccomp profile, `nft_tproxy` on runc, mount-annotation support on gVisor. The namespace stays `restricted` and the NetworkPolicy is unchanged. |

### Configuration

| Name | Kind | Added or changed | Where it is set | Default | Used by | Purpose |
| ---- | ---- | ---------------- | --------------- | ------- | ------- | ------- |
| `network-policy` | key in the Job Secret (rules, not a credential) | added | Written by the worker into the pod's Job Secret | none | gateway | The policy of this pod's locked profiles |
| Broker proxy key | secret | changed | The pod's Job Secret | none | gateway | In locked pods it is given to the gateway, no longer to the agent |

No new setting: the gateway's image is the existing `RUNNER_IMAGE`, and the seccomp profile name is a constant.

The gateway CA's private key is generated in memory, never stored or logged.

### Other decisions

- **Blocked sites.** The gateway prints one JSON line (host, kind and the profile of the socket the request came in on) per newly blocked site on its own container log, and the blocked call fails at once. The agent cannot write there, so it cannot be forged. The worker follows that log, checks and redacts the name, and writes batches, at most one a second: insert the rows, raise `runs.blocked_site_count` by the rows really added, and notify `run_status`, in one transaction. A site already saved is not added again, so an activity retry or a second pod makes no duplicate.
- **No run event per site.** The run page loads the newest 5,000 events (`LOG_CAP`), and an unlimited list would push the run's real history out.
- **Gateway memory.** The gateway remembers the last 10,000 names it printed; a repeat is dropped by the table. When the pod ends, the worker reads the gateway log to its end before it finishes.
- **Setup test.** One event per site with its own kind, `blocked_site`, shown as a log line. It does not count toward the setup output limit, which would cut the list. Nothing is stored elsewhere.
- **Workflows.** `run.workflow.ts` gains the network reason behind `patched('network-start-refused')`.
- **Broker gate.** Its cases ask the broker's health port for comment ids from inside the pod. A locked pod cannot reach that private address, so for locked cases the script asks from outside.
- **Logs** name a host only, never a path, query or header.
- **Memory.** The gateway uses about 66 MB idle and 180 MB at peak (plain container; more under gVisor), out of the runner size. When memory runs out, gVisor ends the whole run, as today. On runc the gateway may be killed first; it restarts in about 1 s, and later kills wait longer.
- **Local development.** `FakeKubeGateway` runs the real gateway code in its process and points the fake pod at it, with one route per phase: the gateway, or direct for Full. Names ending `.e2e.test` map to the dev fake hosts through an injected dialer that only the fake gateway passes.
- **Sensitive paths:** run Job/runner, terminal, secrets, RLS, migrations. The PR gets `review:sensitive` and a high-effort security review.
- **ADRs.** Update 0107, 0108, 0109, 0110 and 0113, and `docs/conventions/security.md` §4. No new ADR: 0107 covers the topic.
- **Known gaps for ADR-0107:**
  - the blocked list has no limit, so code that invents names can grow the table until the run is deleted
  - names can be lost if the node rotates the gateway log while the worker is away (accepted by the human)
  - tools with their own CA list or client certificates fail; Java needs its own trust store
  - gRPC fails
  - the content of an open WebSocket is not read
  - GraphQL is not limited to the repository
  - an allowed site can still receive data
  - there is no second barrier if the room has a hole; the NetworkPolicy is per pod
  - the real-cluster check is not proven until a person has done it
- **Outside this change, for a human:** the broker's `route-match.ts` accepts double-encoded dots (`%252e%252e`) and dots followed by `%00`. It matters only if a real site decodes twice.

## UI and Storybook

Screens and components this changes (paths under `apps/web/src`):

| Piece | Change | States |
| ----- | ------ | ------ |
| Runners page, `screens/DeskRunners` | New fourth tab "Network access", between Environment and Setup script. Entry: Configure > Runners > a runner, or `?runner=<id>&tab=network`. Guard stays `setup:read`. | Loading, load error and permission denied are the page's own |
| `screens/DeskRunnerNetwork` | New: the tab's form, with its own Save. A "Profile" dropdown (Setup, Agent run) is first; the form below is the picked profile's, and only that profile is saved. The level is a dropdown: closed it shows only the picked level, with its text; open it lists the three levels as cards | each profile, profile list open, Limited, level list open, Limited with no rules, None, Full, unsaved, saving, line error, save error, read-only, package manager list open, phone |
| `components/RunnerNetworkFields` | New, controlled. Holds the level dropdown | Limited, level list open, Limited with no rules, None, Full, line error, saving, read-only |
| `components/PackageManagerListDialog` | New: the sites in named groups, in a box that scrolls | One state (fixed data), and phone |
| `components/RunBlockedSites`, in `screens/RunSidePanel` between Activity and "Chain on this ticket" | New section on run detail. It expands and collapses, and its list has a maximum height with its own scroll | Expanded (the start) and collapsed. In every run status, a queued (requeued) run included. Hidden at 0. Above 0: loading (Skeleton lines), list, more than one page, page loading, error (Banner with Retry and request id; the rest of the panel stays). Kept after the run ends; while reconnecting the last list stays |
| Run detail banners | New reason text in the existing failed-run notice and resume-failure banner; `screens/RunTerminalArea.tsx` itself does not change | No new state |
| Setup script tab and onboarding | The existing failed-test banner and log show the new reasons; `screens/RunnerSetupScript.tsx` and `screens/SetupWorkspace.tsx` do not change | No new state |
| `components/RunnerDialog` | Duplicate sentence | Duplicate, name taken, server error, phone |
| Project and org audit pages, `AuditRow` | Wording of the new row | — |

Reused: Popover with `components/useMenuNav.ts` and RadioCard for the level dropdown, Pagination, Skeleton, TextArea mono, Field, Checkbox, Dialog, Banner, Button, Section, Note, Tabs, Toast. Design tokens only.

User flows:

- **Change access.** Open the tab (Setup shows first), pick a profile, open the level dropdown and pick a level (the list closes and only the picked level shows), edit rules and checkbox (Limited only), Save changes, see the toast. Only that profile is sent and changed. The form then shows the saved values, without blank lines and duplicates. The picked profile is in the URL as `profile`.
- **Switch level and back.** Rules and checkbox stay in the form while hidden and are sent at every level, so they survive a save at None or Full.
- **Bad line at Limited.** Save names the line at the field, nothing is sent and the text stays.
- **Bad line, then None or Full picked.** The save sends the last saved rules; the typed text stays until the person leaves the tab.
- **Save refused by the API.** `/allowedRules` errors go to the field, others to a banner; input is kept.
- **Change while a run is going.** That run keeps both profiles and shows nothing new. Every new pod uses the new ones.
- **Cut off a running run, or apply a change to it.** The person uses the existing Stop on the run page. After Resume it runs in a new pod with the current Agent run profile.
- **Site blocked in a run.** The tool's own error names it, and it appears once in "Blocked sites", live, and stays after the run ends. Every blocked site is listed, in pages. The person can hide the section with Hide and open it again with Show; the count stays visible.
- **Site blocked in a setup test.** The log has one line per site, all of them. The failure banner names the site; with several it names the first and gives the count.
- **Limit cannot be set up for a run.** A new run fails to start with the reason; a resume, or a requeue once its tries are used up, stays paused with the reason.
- **Limit cannot be set up for a setup test.** The test is marked failed. The tab shows its existing "Last test failed" banner and View log opens the reason; onboarding shows "Setup failed" with View log.
- **New runner.** The dialog still asks only for a name; the tab shows both profiles at Limited with the checkbox ticked. Duplicate copies both.
- **Leaving** the profile, the tab or the runner drops unsaved edits, as on General.

Behaviour:

- **Data.** Values come from the runner list query. A save invalidates `runnersKey` and the runner's key, with no optimistic update. Fields are disabled while saving.
- **Level dropdown.** A press on a level picks it and closes the list; a press on the level already picked only closes it. It is disabled while saving and when read-only. "View the list" works in both.
- **Blocked sites.** `RunDto` carries only the count. The section starts expanded. Hide leaves only the heading, the count and Show. The list is at most 220px high and scrolls inside; the pages stay below it. The section reads pages from its own route with the shared `Pagination`: `?page=N` on the run page, size from `usePageSize()`, first blocked first. The query key starts with `['org', org]`. Each site names the phases that blocked it, with "(some paths)" after the phase it applies to; `kind: path` shows "some paths" only on a site with no phase. The component's own `kind` is `host` or `path`; `features/runs/detail.map.ts` maps the API's `site` to `host`. While another page loads, the list on screen stays.
- **Live update.** The status frame carries `blockedSiteCount`. `applyRunStatus` (`features/runs/applyEvents.ts`) patches the count, which moves the heading and the page total. When it grew, the page reloads the list page on screen; a full page is not reloaded. The worker writes at most once a second. A site that turns from "some paths" to fully blocked does not raise the count, so its mark is corrected at the next load. There is no run event, so the Lifecycle list and "Resume failed" are not affected.
- **Setup test log.** The log view keeps only its newest 5,000 lines (`SCROLLBACK_MAX_LINES`, `logLines` in `features/setup-script/map.ts`). Blocked-site lines are not counted there and never dropped.
- **Validation** uses the contracts request schema only; the line number and reason come from it. Errors show on Save and clear on edit. Spell check, autocorrect and capitals are off.
- **Roles.** Owner and admin see and change. Member and viewer have no Runners page. `setup:read` without `setup:update` is read-only with no footer, and can still switch profiles. Everyone with `run:read` sees Blocked sites, which shows no rule and no link to the setting.
- **Accessibility.** The level button is named by "Network access" and the picked level, and says whether its list is open. Opening moves focus to the picked level; the cards are a radio group. Arrow keys move and pick, and the list stays open; Enter, Space, Escape or a press outside closes it, and Escape returns focus to the button. A refused save moves focus to the textarea, with the error tied to it. The dialog traps focus, closes on Escape and returns focus; its scroll box is focusable and labelled. Blocked sites is a list with a heading. Its Hide/Show button says whether it is expanded, and its scroll box can take focus and is named "Blocked sites list". New entries are not announced one by one. Its pages are named "Blocked sites pages".
- **Layout.** Fields scroll; header, tabs and footer stay. Phone uses the existing 639px rules. Long rules scroll in the textarea; long site names are cut, with the full name in a tooltip.

Copy ("given" = the issue's wording):

| Where | Text |
| ----- | ---- |
| Tab and group title | "Network access" |
| Level None (given) | "Sessions can't reach the internet." |
| Level Limited (given) | "Sessions reach only what you allow below." |
| Level Full (given) | "Sessions can reach any domain." |
| When a change applies, Setup | "Runs and setup tests that start after you save use the new setting for their setup script. A resumed run does not run its setup script again: it uses only the Agent run setting." |
| When a change applies, Agent run | "Runs that start after you save use the new setting. So do runs that come back from a pause, a stop or the queue. A running run keeps its old one: stop its session to cut it off, and resume it to pick up the change. A resumed run does not run setup again, so only this profile applies to it." |
| Rules field (the human's pick) | "Allowed sites" |
| Rules help | "One rule per line. example.com allows that site only. *.example.com allows its subdomains. Add a path to narrow a rule: example.com/my-team/* allows everything below my-team." |
| Note at Limited | "Rules only add up. A path rule does not narrow a site that another rule or the package manager list already allows." |
| Checkbox (given) | "Allow package managers" |
| Checkbox description | "Adds the default list of package registries, code hosts and tool downloads." |
| Checkbox button; dialog title; dialog close button | "View the list"; "Package manager list"; "Close" |
| Always reachable | Setup: "At every level, the setup script can reach:". Agent run: "At every level, the agent can reach:". Then "The agent's model API", "Its repository on the code host", "The run's ticket on the ticket source" (on Setup followed by "(a setup test has none)"), "The sites of this runner's Gateway secrets" |
| Under that list, Setup only | "Setup tests use this profile too, but do not get the Gateway secrets or the agent's credential." |
| Note at None and Limited, other repositories | "If the code host token can open other repositories, a run can still reach them through the code host's GraphQL API. A token limited to one repository prevents this." |
| Note at None and Limited, what is checked | "Every request is checked, so Agent Desk reads HTTPS traffic. Only HTTP and HTTPS work. Tools that keep their own list of trusted certificates can fail." |
| Note at None and Limited, memory | "The gateway that checks requests shares this runner's memory." |
| Line error | `Line 3: "<text>" is not a valid rule. <ending>` |
| Ending: scheme | "Leave out https://." |
| Ending: port | "Leave out the port." |
| Ending: IP address | "Use a domain name, not an IP address." |
| Ending: bare `*` | "Name a site, or choose Full." |
| Ending: other wildcard | "Use * only as the first part of a domain or as a whole part of a path." |
| Ending: query | "Leave out everything from ? or #." |
| Ending: anything else | "Use a domain, with an optional path." |
| Limits | "Use 500 rules or fewer." / "Line 3 is longer than 1,000 characters." |
| Footer; toast | "Cancel", "Save changes"; "Setup network access saved" or "Agent run network access saved" |
| Save refused, no field | The problem's own title, then "Request ID: <id>" |
| Read-only | "You can see these but not change them." |
| Duplicate dialog | "Copies its size, network access, variables, secrets and setup script (as version 1). Secret values are copied on the server and never shown." |
| Run page heading; aside; button | "Blocked sites"; "1 site" / "<n> sites"; "Hide" / "Show" |
| Run page note | "This run was not allowed to reach these sites." |
| Run page, only some paths blocked | A site with no phase: "example.com, some paths" |
| Run page, a site's phases | "example.com, Setup", "example.com, Agent run (some paths)", "example.com, Setup, Agent run (some paths)" |
| Run page, list not loaded | "Could not load the blocked sites"; "Request ID: <id>"; "Retry" |
| Reason: limit not set up | "the network limit could not be set up", shown as "Failed after 3s: the network limit could not be set up" or "Resume failed: the network limit could not be set up" |
| New run, limit not set up, under the title | "The agent did not start." |
| Setup test log, limit not set up | "The setup test did not start: the network limit could not be set up." |
| Setup test log, one line per site | "Network access blocked example.com." / "Network access blocked example.com, some paths." |
| Setup test failure banner detail | One: "Network access blocked example.com." Several: "Network access blocked example.com and 3 more. The log lists them all." |
| Audit row | "<who> updated network access for the Setup profile on runner <name>" (the same with "Agent run"; an entry from before profiles keeps "<who> updated the network access on runner <name>"); fields "Network access", "Allowed sites", "Allow package managers" |

Next stories: `apps/web/design/next-stories/run-network-access`, approved by the human at planning time, with two changes asked for while reviewing and drawn: the level is a dropdown that shows only the picked level, and the Blocked sites section expands and collapses, with a maximum height and inner scroll. In Storybook the titles start with `Next/run-network-access/`:

- `Screens/Desk`, the tab: #DeskRunnerNetworkLimited, #DeskRunnerNetworkLevelOpen, #DeskRunnerNetworkNoRules, #DeskRunnerNetworkNone, #DeskRunnerNetworkFull, #DeskRunnerNetworkDirty, #DeskRunnerNetworkSaving, #DeskRunnerNetworkLineError, #DeskRunnerNetworkSaveError, #DeskRunnerNetworkReadOnly, #DeskRunnerNetworkPackageList, #DeskRunnerNetworkPhone
- `Screens/Desk`, dialog and setup test: #DeskRunnerDuplicate, #DeskRunnerScriptTestBlockedOne, #DeskRunnerScriptTestBlockedMany, #DeskRunnerScriptTestNotLimited, #DeskRunnerScriptLastTestNotLimited
- `Screens/Run detail`: #RunBlockedSites, #RunBlockedSitesCollapsed, #RunBlockedSitesEnded, #RunBlockedSitesQueued, #RunBlockedSitesReconnecting, #RunBlockedSitesPaged, #RunBlockedSitesPageLoading, #RunBlockedSitesLoading, #RunBlockedSitesError, #RunNetworkStartFailed, #RunNetworkResumeFailed
- `Components/RunnerNetworkFields`: #Limited, #LevelOpen, #LimitedNoRules, #None, #Full, #LineError, #Saving, #ReadOnly
- `Components/PackageManagerListDialog`: #Open, #Phone
- `Components/RunBlockedSites`: #Few, #One, #LongName, #Paged, #PageLoading, #Loading, #Error, #Collapsed
- `Components/RunnerDialog`: #Duplicate, #NameTaken, #ServerError, #Phone
- `Components/AuditRow`: #RunnerNetworkChanged

**Blocker: stories first.** Before any task that implements this UI in `apps/web/src/{app,features}` or wires it to data starts, the related Storybook stories are added or updated and reviewed: every changed or new `ds/`, `components/` and `screens/` piece has a story for each state above (default, loading, empty, error, and the others the spec names), fed from `@/mocks` fixtures, with each new screen story listed in `screens/storyIds.ts` `screenStories`. No UI implementation work begins until that is done.

## Testing

Confirmed by the human at planning time.

The lowest layer comes first; e2e is in addition. "T-n" names a behaviour in the table under "Behaviours by layer", which gives its test file. Local e2e lives in the new `apps/web/e2e/local/run-network-access.spec.ts`. Mock e2e lives in `apps/web/e2e/mock/runners.spec.ts` (or a sibling), `project-audit.spec.ts` and a run detail spec.

| Rule  | Behaviour | Layer | Where the test lives | E2E env |
| ----- | --------- | ----- | -------------------- | ------- |
| BR-1  | Open the tab: only the picked level shows. Open the dropdown: all three level texts. Read what is always reachable | component/story, e2e | T-26, T-37; mock spec | mock |
| BR-2  | Pick each level in the dropdown, once by mouse and once by keyboard: the list closes, only the picked level shows, rules box and checkbox show at Limited only | component/story, e2e | T-26, T-37; mock spec | mock |
| BR-3  | Save, reload, same values | integration, e2e | T-6; mock and local specs | mock, local |
| BR-4  | Change level and back, with and without a save | integration, e2e | T-6; mock spec | mock |
| BR-5  | New runner (mock); Default runner of a new project (local) | integration, e2e | T-6; mock and local specs | mock, local |
| BR-6  | An upgraded runner shows Full and its pod is today's | integration, unit, e2e | T-7, T-14; mock spec | mock |
| BR-7  | Duplicate and open the copy | integration, e2e | T-6; mock spec | mock |
| BR-8  | Open the package list | contract, component/story, e2e | T-4, T-26; mock spec | mock |
| BR-9  | The GraphQL note shows at None and Limited, not at Full | component/story, e2e | T-26; mock spec | mock |
| BR-10 | The "rules only add up" note shows at Limited | component/story, e2e | T-26; mock spec | mock |
| BR-11 | One bad line is named, nothing saved | contract, e2e | T-1; mock spec | mock |
| BR-12 | Blank and double lines are gone after the save | contract, integration, e2e | T-1, T-6; mock spec | mock |
| BR-13 | 501 rules, then one line too long | contract, e2e | T-1; mock spec | mock |
| BR-14 | A None run calls an unlisted site and another repository | unit, e2e | T-5, T-21; local spec | local |
| BR-15 | A Limited run calls an allowed and an unlisted site over HTTPS; plain HTTP by unit | unit, e2e | T-5, T-9; local spec | local |
| BR-16 | `*.` rule: one and two levels deep pass, the bare domain fails | unit, e2e | T-2; local spec | local |
| BR-17 | Path rule: a matching path passes, another fails | unit, e2e | T-2, T-3, T-9; local spec | local |
| BR-18 | Box off: a site on the list is blocked; box on by contract and unit only | contract, unit, e2e | T-4, T-5; local spec | local |
| BR-19 | A Full run calls a dev fake host on port 3443 direct | unit, e2e | T-14; local spec | local |
| BR-20 | At None and Limited: read ticket, clone, push, open a pull request | integration (built image), e2e | T-20; local spec | local |
| BR-21 | A None run reaches the fake Gateway host; a setup test reaches it too, without the secret (BR-26) | unit, integration, e2e | T-5, T-34; local spec | local |
| BR-22 | Escape attempts from setup, agent and terminal all fail | integration (built image) | T-18, T-24 | — |
| BR-23 | An allowed site with a blocked one in Host is refused, the text names the blocked one, and it is in Blocked sites; other TLS name by unit | unit, integration (built image), e2e | T-29, T-18; local spec | local |
| BR-24 | A redirect to a blocked site fails | unit, integration (built image) | T-9 | — |
| BR-25 | Private and internal addresses are refused | unit, integration (built image) | T-10, T-18 | — |
| BR-26 | Setup test at None: a blocked site fails, the runner's Gateway secret site answers 401 because no secret is sent, and the log shows no secret value. The setup test follows Setup and the agent Agent run. Setup script and terminal on the built image | unit, integration, e2e | T-15, T-24, T-34; local spec | local |
| BR-27 | The blocked call's answer names the site | unit, e2e | T-11; local spec | local |
| BR-28 | A tool that does not trust the gateway fails | integration (built image) | T-19 | — |
| BR-29 | The list shows during the run without a reload (local) and after it; a member sees it; collapse and expand it (mock) | integration, unit, component/story, e2e | T-22, T-23, T-26, T-33, T-38; mock and local specs | mock, local |
| BR-30 | 150 sites (mock) and 120 sites (local): go through the pages, every site is there once, also after a reload and after the run ends. Mock: the last site of a page is reached by scrolling inside the list, and the list stays within its height | integration, component/story, e2e | T-22, T-23, T-26, T-38; mock and local specs | mock, local |
| BR-31 | The setup test log names every blocked site; a log over 5,000 lines by unit | integration, unit, e2e | T-22, T-35; local spec | local |
| BR-32 | A Limited run is working; save None, read it back, call again: same results. Repeat with Full, and after Keep session | integration, unit, e2e | T-12; local spec | local |
| BR-38 | After a save, a new run, Resume, a ticket reply, an automatic resume (lost pod), a requeue, a reopened run and a setup test each follow the new setting | integration, e2e | T-13, T-30; local spec | local |
| BR-39 | The run page shows the reason: failed start, paused resume, finished reopen (mock); the refusal itself lower | unit, integration, e2e | T-16, T-17, T-28; mock spec | mock |
| BR-40 | Audit entry with old and new values (local); its text (mock) | integration, unit, e2e | T-8; mock and local specs | mock, local |
| BR-41 | Member and viewer: Forbidden page, 403 | integration, e2e | T-6; mock and local specs | mock, local |
| BR-42 | P1 admin and an admin of another org get 404 | integration, e2e | T-6; local spec | local |
| BR-43 | Read-only for a setup reader: the picked level shows and the dropdown does not open | component/story, e2e | T-26, T-37; mock spec | mock |
| BR-44 | Two admins save; the last value shows, two audit entries | integration, e2e | T-6; local spec | local |
| BR-45 | The note on when a change applies shows at every level | component/story, e2e | T-26; mock spec | mock |
| BR-46 | A site blocked only on some paths is marked, with no path shown; local reads it after a reload | integration, component/story, e2e | T-22, T-26; mock and local specs | mock, local |
| BR-47 | A setup test that could not be limited shows as failed and its log has the reason (mock); the refusal itself by worker integration | integration, e2e | T-32; mock spec | mock |
| —     | The start limit counts from the last finished step | unit | T-31 | — |
| —     | The gateway file in the runner image is complete and starts | unit, integration (built image) | T-36 | — |
| —     | The pinned code host tool works at None without opening its site to the run | integration (built image) | T-25 | — |

BR-41 and BR-42 are the role-based e2e cases AGENTS.md asks for. Local e2e never lets an allowed call go to a real site. No CI workflow runs Playwright: the implementer runs the new specs and reports them.

### Behaviours by layer

| Id | Behaviour | Layer | Where |
| --- | --- | --- | --- |
| T-1 | Rule input: accepted and refused forms, case, blank lines, duplicates, limits, shell or header characters refused; the error names the line; nothing saved | contract | `packages/contracts/src/schemas/network-access.test.ts` |
| T-2 | Rule matching: host, wildcard depth, apex, whole path parts, case, encoded slash, query ignored | unit | `packages/core/test/gateway/` |
| T-3 | A path that can be read two ways is refused: `..`, `%2e%2e`, `%252e%252e`, `..%2f`, `..%5c`, `..;/`, `//`, `%00`, bad escapes. A fixed table plus a seeded random run | unit | `packages/core/test/gateway/` |
| T-4 | The package list equals the issue's snapshot and every entry is a valid rule | contract | `packages/contracts/src/schemas/network-access.test.ts` |
| T-5 | Rules in force per level, with the always reachable set | unit | `packages/core/test/runners/network-policy.test.ts` |
| T-6 | Each profile read, changed and refused, the other unchanged; a runner made by the API is stored with both profiles Limited and the box on, in both create paths (new runner, new project's Default runner); values kept across levels, duplicate copies both, last save wins | integration | `apps/api/test/runners.int.test.ts` |
| T-7 | 0102: existing runners become Full; a runner inserted without the new columns (an old API) is Full too. Limited is written by the new API only (T-6). 0103: existing runs have count 0 and no blocked sites | integration | `packages/db/test/migrate.int.test.ts` |
| T-8 | Audit row with who, when, old and new; none for an unchanged save | integration; unit for the text | `apps/api/test/runners.int.test.ts`; `apps/web/src/features/audit/*.test.ts` |
| T-9 | Every request is checked: second request on one connection, HTTP/2 authority, conflicting lengths, WebSocket on another path, redirect to a blocked site | unit, loopback servers | `packages/core/test/gateway/server.test.ts` |
| T-10 | Private and internal addresses refused at None and Limited, also when an allowed name resolves to one; an opened operator range does not widen a level | unit | `packages/core/test/gateway/`, with the lists `scripts/pod-proxy.test.ts` uses |
| T-11 | A refused HTTP or HTTPS request gets a text that says network access blocked it and names the site, with no upstream connection | unit | `packages/core/test/gateway/` |
| T-12 | A pod that exists keeps its setting: after a save, its `network-policy` key and Job template are unchanged through a token refresh, a retry while the pod exists, Keep session and an extended time limit (`setJobDeadline` changes the deadline only); a gateway restart reads the same file and keeps the same certificate | integration; unit for the restart | `apps/worker/test/run.activities.int.test.ts`; `packages/core/test/gateway/main.test.ts` |
| T-13 | A pod made after the save takes the current profiles, in both directions between Full and limited: a fresh start, a start with `resume`, a retry with no pod yet, a setup test; a deleted runner gives None | integration | `apps/worker/test/run.activities.int.test.ts`, `setup-test.activities.int.test.ts` |
| T-14 | A Full pod is the same as today: no gateway, no lock, no named seccomp profile | unit | `packages/core/test/kube/job-spec.test.ts` |
| T-15 | Pod with a None or Limited container, mixed pods included: gateway with one socket and volume per locked profile beside `setup` and `agent`, started from the same image as the agent (`RUNNER_IMAGE`, a digest included), a locked `setup` or `agent` on the fixed profile `agentdesk/room.json`, no new setting needed; proxy key and CA key not in their env or mounts, shared memory limit equals the reservation; same for resume and setup test | unit; integration for inputs | `packages/core/test/kube/job-spec.test.ts`; `apps/worker/test/{run,setup-test}.activities.int.test.ts` |
| T-16 | A node without the seccomp profile is noticed from the pod's waiting reason and refused at once, not after the 2 minutes; another waiting reason is handled as today. A cluster that drops the shared memory limit, or adds a container limit, is noticed: the start is refused with a reason and nothing is left running | unit; integration for the reason | `packages/core/test/kube/real-gateway.test.ts`; `apps/worker/test/run.activities.int.test.ts` |
| T-17 | If the lock or gateway cannot be set up, the run does not start and says why: the room script exits 84; a gateway or tool step that fails is read as a failed start, not a lost pod; an old runner image with no room script or gateway fails the same way | unit (runner script, client); integration (built image) | `images/runner/test/entrypoint.test.ts`; `packages/core/test/kube/real-gateway.test.ts`; `scripts/smoke-broker.sh` |
| T-18 | Nothing in the run gets out another way (the escape list under Security tests) | integration (built image) | `scripts/smoke-broker.sh`, `scripts/broker-gate/` |
| T-19 | git, gh, curl, npm, node and the agent CLIs work through the gateway; a tool that will not trust it fails and is not let round | integration (built image) | `scripts/smoke-broker.sh`, `scripts/broker-gate/` |
| T-20 | Ticket, clone, model, push and pull request work at None and Limited | integration (built image); e2e | broker gate cases; `run-network-access.spec.ts` |
| T-21 | Other repositories at None: git and REST refused, GraphQL accepted, with the plugins' real `podAccess` routes | unit | `packages/core/test/gateway/policy.test.ts` |
| T-22 | Blocked sites of a run: every one is saved, each once (also after an activity retry or a second pod), and the count equals the rows; each with the kind of every profile that blocked it; a `path` entry becomes `site` when the whole site is blocked later; host only, cleaned and redacted; kept after the end. No run event is written for them. A setup test's log has one line per site, all of them, also past its output limit | integration with 1,000 different sites, in several batches with one retry | `apps/worker/test/{run,setup-test}.activities.int.test.ts` |
| T-23 | Blocked sites route: first blocked first; walking all pages gives every site once, also when new sites arrive between two pages; a run with none gives an empty page. The run read carries the count, the run list does not. Access cases are under Security tests | integration | `apps/api/test/runs.int.test.ts` |
| T-24 | The terminal enters the lock; the plain `tmux attach` fallback cannot bypass it | integration; integration (built image) | `apps/api/test/terminal.int.test.ts`; `scripts/smoke-broker.sh` |
| T-25 | A code host CLI the plugin downloads at pod start works at None without opening its site to the run | integration (built image) | broker gate, GitLab case |
| T-26 | Screen: levels, the "Allowed sites" field and line errors, package list, always reachable text, GraphQL note (None and Limited, not Full), read-only, loading, error, text on new pods only, HTTPS note, setup test failure banner with one and with several blocked sites (`features/setup-script/map.test.ts`), Blocked sites section (hidden at 0, one, several pages with page 2, loading, page loading, error with Retry, pages usable by keyboard) | component/story | `apps/web/src/screens`, `apps/web/src/components` |
| T-28 | A run that cannot be limited fails to start with the reason. A resume or requeue stays paused with it, a reopened run stays finished. A refusal that would repeat (memory limit dropped, broker off, profile missing on the node) is not retried; a failure inside the pod is retried as today | integration (workflow, time skipping, plus replay); integration for the refusal; unit for the text | `apps/worker/test/run.workflow.{resuming,auto-resume-retry}.test.ts`; `apps/worker/test/run.activities.int.test.ts`; `apps/web/src/features/runs/detail.map.test.ts` |
| T-29 | Domain fronting: another site in Host, `:authority` or the TLS name gets 421 with a text naming the site asked for. That site is listed when the policy does not allow it, and not listed when it does. A missing, double or malformed Host gets 400 and lists nothing | unit | `packages/core/test/gateway/server.test.ts` |
| T-30 | A person's Resume, a ticket reply, an automatic resume, a requeue and a reopen all start through the one activity T-13 proves: an assert on the start call in the existing case of each kind, where it is missing | integration (workflow) | `apps/worker/test/run.workflow.*.test.ts` |
| T-31 | Start limit: while the gateway or the tool download makes progress, the 2 minutes count from the end of the last finished step; a stuck step still times out; a pod without these steps times out as today | unit, fake timers | `apps/worker/test/follow-core.test.ts` |
| T-32 | A setup test that cannot be limited is `failed` with the reason in its log, and its script never ran | integration | `apps/worker/test/setup-test.activities.int.test.ts`, beside the refusal for Exposed secrets |
| T-33 | Live update: a higher count is a new status frame, and an equal one is not sent again. On the page, a higher count always moves the total; it loads the list page on screen again only when that page has room, not when it is full. An equal count loads nothing. Nothing is added to the Lifecycle list or hides a resume failure, because there is no event | unit | `apps/api/src/sse/status-key.test.ts`; `apps/web/src/features/runs/applyEvents.test.ts` (total), `realtime.test.tsx` (load or no load) |
| T-34 | A setup test gets the allowed sites of the Setup profile and a run's agent those of Agent run; both profiles hold the same always reachable list, Gateway secret sites included, and the test's has no ticket; no Gateway secret value, placeholder or credential is in the test's pod, Secret or grant | unit for the rules; integration | `packages/core/test/runners/network-policy.test.ts`; `apps/worker/test/setup-test.activities.int.test.ts`, beside "a Gateway secret is not given to a setup test", which stays |
| T-35 | A blocked-site line stays in the setup test log view when the log has more than 5,000 lines (`SCROLLBACK_MAX_LINES`): blocked sites first, then 5,001 other lines; every blocked-site line is still there, and the other lines are cut to the newest 5,000 | unit | `apps/web/src/features/setup-script/map.test.ts` |
| T-36 | The gateway file in the runner image is complete: the bundle is in the build context and imports only Node's own modules; in the built image it starts on the image's Node 22, signs a certificate and answers its startup probe | unit; integration (built image) | `scripts/runner-context.test.ts`; `scripts/smoke-broker.sh` |
| T-37 | Level dropdown: closed it shows only the picked level with its text; open it shows all three, with focus on the picked one. A press on a level picks it and closes the list; a press on the picked one only closes it. Arrow keys move and pick while the list stays open; Enter, Space, Escape or a press outside closes it, and Escape returns focus to the button. The button is named "Network access" with the picked level and says if the list is open. It does not open while saving or when read-only | component/story; e2e (mock) | `apps/web/src/components/RunnerNetworkFields.test.tsx`; `apps/web/e2e/mock/runners.spec.ts` |
| T-38 | Blocked sites section: starts expanded; Hide leaves only the heading, the count and Show; Show brings the list back; the button says if it is expanded; a live new count moves the number while it is collapsed and does not open it. The list is at most 220px high and scrolls inside, its box takes keyboard focus under the name "Blocked sites list", and the pages stay below it | component/story; e2e (mock) for the height and the scroll, because the component tests have no layout | `apps/web/src/components/RunBlockedSites.test.tsx`; the run detail mock spec |

T-27 is not used.

- **Migrations.** Runners in two orgs become Full, and so does a runner inserted afterwards without the new columns. Existing runs have count 0 and no blocked sites. `run_blocked_sites` gets a leak test between two orgs in `rls.int.test.ts` (read, insert and no context) and a case in `tenant-isolation-catalog.int.test.ts` for forced RLS, the policy and the app grants. Its project scope is proved through the route, because RLS covers orgs only. Deleting a run deletes its rows.
- **Workflows.** The patched change needs time-skipping cases for a refused resume, requeue, reopen and automatic resume: no second try after a refusal that would repeat, a normal retry after a failure inside the pod, and the yield of a requeue closed after a refusal, so the slot is free.
- **Replay.** Every existing run history, `run-idle-release-history.json` included, still replays. One new history with a refused resume is recorded. A history of a run that failed its resume before this change still shows the old general text.
- **Determinism.** Random paths use a fixed seed and print the failing path. "Quickly" is proven by no upstream connection, not by a time. "Keeps its setting" first reads the save back, then makes the call. The many-sites tests wait for the count to reach the number sent, then walk the pages and compare sets. The only order asserted is first blocked first, with fixed times. Escape attempts that should hang have a bounded timeout and count only if the control call worked. Tests use port 0 and injected intervals. Requeue and idle cases need the default `RUN_IDLE_END_SECONDS`, as `idle-pod-release.spec.ts` does; the new local spec states it. The requeue case uses its own org with room for one pod.

### Not provable by e2e

| Behaviour | Reason | Layer that proves it |
| --------- | ------ | -------------------- |
| BR-22 | The fake pod has no lock | Built image |
| BR-24 | The fake pod follows no redirects | Gateway unit; curl on the built image |
| BR-25 | Needs a controlled name lookup | Gateway unit; built image |
| BR-28 | Needs real tools | Built image |
| BR-6, the upgrade itself | The local stack starts already migrated | Migration test |
| BR-15, plain HTTP | Covered lower | Gateway unit |
| BR-18, box on | An e2e call would go to the real site | Contract and unit |
| BR-26, setup script and terminal | The fake pod runs neither | Built image |
| BR-23, another TLS name | The fake pod cannot send it | Gateway unit |
| BR-32, past the time limit | It is the same pod; only its deadline changes | Worker integration |
| BR-31, a log over 5,000 lines | Covered lower | Web unit |
| BR-39 and BR-47, the refusal itself | The fake cluster has no lock to lose | Worker integration, workflow and built image |
| The deploy order | No run of the app can show it | T-6 and T-7 prove no Limited runner exists before the new API writes one; the runbook and ADR-0113 carry the order |
| Real Kubernetes, gVisor, managed clouds | Not available to CI | The checklist, done by a person later |

**Where the escape list runs.** In the existing `images / build` job through `scripts/smoke-broker.sh`, which also gates `publish-main.yml` and `release.yml`. The script needs the gateway container (the runner image it already builds), the seccomp profile from `images/runner/seccomp/room.json` and the shared socket added. Locked cases ask the broker for comment ids from outside the pod, and the failed inside call is itself an escape check. The CI jobs that build the runner image install packages first, because the bundle needs them. If CI machines cannot create the lock, the script fails; it never skips the list quietly.

**Checklist for a person**, `docs/runbooks/network-access-cluster-check.md`, with a follow-up issue linked from the PR. It does not hold the release. Contents:

- the same escape list, run from a script the runbook names, on the target cluster, on runc and on gVisor if used
- a node without the seccomp profile: a Limited run is refused at once with the reason. Write down the real waiting reason text; T-16 uses an assumed one until then
- the shared memory limit is present on the created pod (Kubernetes 1.34 or later); a run that fills its memory
- the NetworkPolicy still applies to the pod
- one real run per level with a real code host, model API and package install
- a changed setting: the running pod keeps its own, a resumed one takes the new

### Fakes and fixtures

Existing: `FakeKubeGateway`, `fake-pod.mjs`, dev fake hosts (3443, 3444), broker gate fake hosts, loopback servers, `MemorySecretStore`, MSW, the recorded workflow histories.

New:

- `FakeKubeGateway` runs the real gateway code for None and Limited; Full keeps today's path.
- Names ending `.e2e.test` go to the dev fake hosts through a dialer only the fake gateway passes. A unit test proves a normally started gateway has none.
- A Kubernetes client double that returns a dry-run Job without `spec.resources`, a pod with an added container limit, and a gateway or tool step that fails.
- One recorded history of a refused resume.
- A controlled name lookup, and certificates made at test time by `packages/core/src/broker/ca.ts`; none is committed.
- Web fixtures: one runner per level, one with path rules, a refused setup test, a run with a count, and a handler for the paged route with 0, 1 and 150 sites and an error. `mocks/msw/contract.test.ts` checks them.
- `apps/api/test/helpers/runners.ts`: level override. `e2e/local/helpers.ts`: `setRunnerNetwork`, beside `setRunnerSize`.
- Existing local specs about other features set their runner to Full, since new runners start Limited and those specs call `localhost`.

Registries, code hosts and model APIs are never called.

### Security tests

- **Access**, through the real guard and RLS: owner and admin allowed; member and viewer 403; `setup:read` alone may view, not change; P1 admin on P2 404; another org 404; signed out 401.
- **Blocked sites route**, through the real guard and RLS: each built-in role that can read the run gets the list, member and viewer included; a fixture role without `run:read` 403, also for an unknown run id; a P1 admin on a P2 run 404; another org 404; signed out 401.
- **Escape list** on the built image, runc in Docker, for `setup`, `agent` and an attached terminal. Each attempt has an allowed call as control, so a dead network cannot pass:
  - unset or change the proxy variables; clean environment
  - public IPv4 and IPv6 address, other TCP port, UDP, direct DNS, data in a DNS name
  - cloud metadata and private addresses, the broker's own port included
  - new user and network namespace; `nsenter`, `ptrace` or signals on the gateway
  - search env, `/proc` and shared folders for the proxy key, the CA key and the policy file
  - replace the gateway socket; `tmux detach-client -E` from a terminal
  - domain fronting: an allowed site in the connection, another in Host or in the TLS name
- **Hostile requests:** T-3, T-9 and T-29.
- **Untrusted text:** blocked site names, and the Host in a refusal text, are checked for length and characters, redacted and shown as plain text. A refused path is never stored or shown. Rules reach the pod only as a mounted file.
- **Webhooks:** not touched.

### Coverage risks

- `job-spec.ts` and `real-gateway.ts` are in the `run-sandbox` group (86 lines, 65 branches) and the terminal in `terminal` (90, 77). New branches need their refusal cases.
- `packages/core/src/gateway` counts for the core floor (80, 70) and for changed lines. A group of its own is proposed (see Agent calls).
- Workflow code is hidden from coverage. An in-process case for the refused resume supplements the time-skipping ones.
- `images/runner` (room, relay, attach scripts) is not measured, and its tests are in no CI job. The built image check repeats their key cases in CI.

## Agent calls

- Agent call: hold every process in a locked room (own network namespace, one socket to the gateway) (architecture: the orchestrator's call; the other lock needs a privileged run namespace)
- Agent call: refuse the start if the cluster drops the shared limit, by a dry run and then a check of the real pod (architecture: otherwise the pod has no memory limit)
- Agent call: the policy travels as a key in the Job Secret (architecture: it is fixed for the pod's life, so no broker change is needed)
- Agent call: rule paths are ASCII, other characters percent-encoded (architecture: keeps the largest policy under the Secret size limit)
- Agent call: the gateway code is in `packages/core` and ships as one bundled file in the runner image (architecture: nothing to configure, both containers always match, and the code counts for coverage)
- Agent call: the seccomp profile is copied by hand once per node, with no helper pod (architecture: a helper would write to every node's disk as root; it is a later choice that needs approval)
- Agent call: the gateway has its own CA per pod and the agent trusts only that one (architecture: the broker's behaviour stays as is)
- Agent call: the relay catches tools that ignore proxy settings (architecture: they are checked and get the clear message)
- Agent call: "always reachable" means the grant's own hosts and paths (architecture: blocks other repositories at None without changing the broker)
- Agent call: pinned plugin tools are fetched before any repository code runs (architecture: GitLab runs work at None without opening gitlab.com)
- Agent call: a run whose runner was deleted gets None (architecture: safest)
- Agent call: any lock or gateway failure stops the start with a reason (architecture, business: a limited run must never run open)
- Agent call: blocked sites are a table, host only (architecture: an unlimited list in a column would be rewritten for every new site and sent with every run read, and a path can hold a secret)
- Agent call: the count of blocked sites is stored on `runs` (architecture: no counting of rows on each read)
- Agent call: no run event per blocked site (architecture: an unlimited list would push the run's real history out of the newest 5,000 events)
- Agent call: a setup test with no usable default agent runs without the model API (architecture: a test needs no agent today either)
- Agent call: the `network_level` column default stays `full`, and the new API writes `limited` (architecture: no Limited runner can exist before the new API runs)
- Agent call: domain fronting answers 421 with a text naming the site asked for (architecture, business: the site it connected to is allowed, so naming that one would mislead)
- Agent call: the site asked for is listed only when the policy does not allow it (architecture, business: an allowed site was not blocked, only that connection was)
- Agent call: a missing, double or malformed Host gets 400 and lists nothing (architecture: the Host is untrusted)
- Agent call: a refusal that would repeat is not retried automatically (architecture: it would fail the same way)
- Agent call: a setup test that cannot be limited ends as failed with the reason in its log (architecture: no new field)
- Agent call: the gateway CA is valid for 30 days (architecture: a pod's time can be extended; the same as the broker's run CA)
- Agent call: workers are rolled out before the API and web (business: a limited run must never start open)
- Agent call: with the broker off in development, None and Limited runs are refused (architecture: the gateway needs it)
- Agent call: path and wildcard meaning as in Limits and validation; a `*` inside a word is refused (business: it would also allow look-alike names)
- Agent call: rules only add up, and the screen says so (business: the issue has no deny rule, and an admin could think a site is limited when it is not)
- Agent call: at Limited, other repositories are blocked unless a rule or the checked list allows them (business: "any other destination fails")
- Agent call: rules cover ports 80 and 443 only (business: the issue names only HTTP and HTTPS)
- Agent call: 500 rules and 1,000 characters per line (business: 500 matches the runner entry cap, and both keep the list bounded)
- Agent call: a domain needs two labels (business: `localhost` is not a public site and `*.com` is nearly everything)
- Agent call: Limited with nothing allowed can be saved (business: nothing forbids it)
- Agent call: the API checks rules at every level (business: they are kept when the level changes)
- Agent call: for key-based agents the whole model API site is always reachable (business: Claude's organisation policy calls keep working)
- Agent call: everyone who can read a run sees its blocked sites, names only (business: they are run output, and paths can hold private data)
- Agent call: a long blocked list may load in parts (business: every site can still be reached)
- Agent call: for a setup test the model API is that of the project's default agent, without a credential (business: a test has no agent of its own and already uses the default one)
- Agent call: the pinned code host tool installs at every level without opening its site (business: the run fails without it)
- Agent call: extra sites the agent tools try are not added to any list (business: runs passed without them)
- Agent call: the setting screen never warns or asks to confirm when the level is lowered; the Agent run text says a running run keeps its setting (business, ui-ux: an admin who tightens it may think they are cut off, and the rule is the same for every change)
- Agent call: a new project's Default runner starts at Limited (business: it is a new runner)
- Agent call: the last of two saves wins (business: as elsewhere in the repo)
- Agent call: a save that changes nothing writes no audit entry (business: nothing changed)
- Agent call: the GraphQL note shows at None and Limited, not at Full (ui-ux: Limited has the same exception, and at Full every site is open)
- Agent call: a full page of blocked sites is not reloaded, only the total moves (ui-ux: new sites go to the last page)
- Agent call: a mark that turns from "some paths" to fully blocked is corrected at the next load of the list (ui-ux, testing: the count stays the same)
- Agent call: blocked-site lines are never dropped from the setup log view (ui-ux: a long log would otherwise lose names)
- Agent call: the run carries only the count, and the list is read in pages, first blocked first (ui-ux: the list has no limit, and pages do not shift while the run goes on)
- Agent call: with several blocked sites the setup test banner names the first and gives the count (ui-ux: a banner is one or two lines, and the log is whole)
- Agent call: a separate tab with its own Save (ui-ux: General's Save already chains up to three calls)
- Agent call: a hidden bad line never blocks saving None or Full (ui-ux: choosing None must always work)
- Agent call: the package manager list opens in a dialog (ui-ux: keeps the person on the form)
- Agent call: "Blocked sites" speaks of the run, not the runner (ui-ux: the runner's setting may have changed since)
- Agent call: "some paths" marks a site that is partly allowed (ui-ux: the path itself can hold secrets)
- Agent call: "Blocked sites" has no link to the setting (ui-ux: members and viewers cannot open it)
- Agent call: the HTTPS, protocol and memory notes are on the tab (ui-ux: they explain failures an admin would not understand)
- Agent call: all copy not marked "given" (ui-ux: in the existing style)
- Agent call: the escape list runs in the existing CI image check and fails if the lock cannot be made there (testing: no new tool, and a silent skip would look like proof)
- Agent call: the checklist is a runbook with a follow-up issue, and ADR-0107 lists it as not proven until done (testing: it is a person's later task)
- Agent call: propose a coverage group for the gateway at 90% lines and 85% branches (testing: it is a security boundary, as the broker is; it raises the gate, and `coverage-thresholds.json` waits for a human)
- Agent call: existing local specs about other features set their runner to Full (testing: new runners start Limited, which refuses the `localhost` fake hosts; no product exception for tests)
- Agent call: `FakeKubeGateway` runs the real gateway code (testing: a copy of the rules in the fake pod could pass while a real pod fails)
- Agent call: the requeue e2e uses its own org with room for one pod (testing: no effect on other tests)
- Agent call: for locked pods the broker gate asks for comment ids from outside the pod (testing: the pod must not reach that port)
- Agent call: an old run's history still shows the old general resume-failure text on replay (testing: old runs do not take the new branch)
- Agent call: random path tests use a fixed seed and no new package (testing: repeatable)
- Agent call: the two cases in `terminal.int.test.ts` that pin the plain `tmux attach` fallback are replaced by cases that it is refused, and the PR says so (testing: the fallback would bypass the lock)

## Open questions

- Whether GitHub's CI machines let a container make the lock's namespaces is not checked. If they do not, a human decides how to prove the escape list.
- The gateway's coverage group (90, 85) needs a human's approval in `coverage-thresholds.json`.

## E2E requirements

These rules are requirements. Each is what a user can see at the UI (every change reaches a person on the Runners page, the run page and terminal, the setup test log or the project audit page); the feature is done when every case below passes as an e2e spec. Derived from this spec's business rules and issue #697 (package manager list), not from the code.

In the cases below, "a None, Limited or Full runner", and a setting given or saved through the API without a profile, mean both profiles. A save on the tab saves the picked profile: Setup unless a case names another. In the local cases of BR-32 and BR-38 that save a level or rules for a run, the profile saved on the tab is Agent run.

### Rules

| Id | Category | Rule | Source |
| --- | --- | --- | --- |
| BR-1 | conditional-display | When an owner or admin opens a runner's network access → they see the Profile dropdown on "Setup", only the picked profile's picked level with its description, and what is always reachable; when they open the level dropdown, they see all three levels with their descriptions, and after picking one only that one shows. | spec §Business rules, §UI and Storybook (Copy) |
| BR-2 | conditional-display | When an admin picks Limited for a profile → they see that profile's "Allowed sites" box and Allow package managers; at None and Full both are hidden. | spec §Business rules, §UI and Storybook |
| BR-3 | persistence | When an admin saves a profile's level, rules or checkbox → they see the same values after a reload, and the other profile is unchanged. | spec §Business rules, §UI and Storybook (User flows) |
| BR-4 | persistence | When an admin changes a profile's level and back, also with a save between → that profile's rules and checkbox are as before. | spec §UI and Storybook (User flows) |
| BR-5 | persistence | When an admin creates a runner, or a new project gets its Default runner → both profiles show Limited with Allow package managers checked. | spec §Limits and validation |
| BR-6 | persistence | When an admin opens a runner from before the release → it shows Full, and its runs reach what they did before. | spec §Lifecycle, compatibility and side effects |
| BR-7 | persistence | When an admin duplicates a runner → the copy shows the source's level, rules and checkbox in both profiles. | spec §Lifecycle, compatibility and side effects |
| BR-8 | navigation | When an admin opens the package manager list from the setting → they see every site on it. | spec §Limits and validation; issue #697 (package manager list) |
| BR-9 | conditional-display | When an admin picks None or Limited → the screen says the code host's GraphQL API can still reach other repositories the connection's token can; at Full it does not show. | spec §UI and Storybook (Copy) |
| BR-10 | conditional-display | When an admin picks Limited → the screen says rules only add up, so a path rule does not narrow a site the package manager list allows. | spec §UI and Storybook (Copy) |
| BR-11 | validation | When an admin saves a line that is a bare `*`, a misplaced wildcard, a URL with a scheme, a port, an IP address, a query, or an invalid domain or path → they see an error naming that line, and nothing is saved. | spec §Limits and validation, §UI and Storybook (Copy) |
| BR-12 | validation | When an admin saves rules with blank lines or duplicates (host case ignored) → the saved list shows each rule once. | spec §Limits and validation |
| BR-13 | limit | When an admin saves more than 500 rules or a line over 1,000 characters → they see an error, and nothing is saved. | spec §Limits and validation |
| BR-14 | side-effect | When a None run calls anything not always reachable, such as a registry or another repository (GraphQL excepted, BR-9) → the call fails. | spec §Limits and validation |
| BR-15 | side-effect | When a Limited run calls a site a domain rule allows, over HTTP or HTTPS → it answers; any other site fails. | spec §Limits and validation |
| BR-16 | side-effect | When a rule is `*.example.com` → a run reaches every subdomain at any depth, but not `example.com`. | spec §Limits and validation |
| BR-17 | side-effect | When a rule has a path → a run reaches only matching paths; any other path on that site fails, on every request of a connection. | spec §Limits and validation |
| BR-18 | side-effect | When Allow package managers is checked → a Limited run reaches the listed sites; unchecked, only what a rule names. | spec §Limits and validation; issue #697 (package manager list) |
| BR-19 | side-effect | When a run is at Full → it reaches any public address by any port or protocol, as before. | spec §Business rules |
| BR-20 | side-effect | When a correctly set up run is at any level → it reads its ticket, clones, calls the model, pushes and opens a pull request. | spec §Limits and validation (Always reachable) |
| BR-21 | side-effect | When a runner has a Gateway secret → its runs and setup tests reach that secret's sites at every level; a setup test does not get the secret itself. | spec §Limits and validation (Always reachable) |
| BR-22 | permission | When code in a None or Limited run changes its own settings, or uses an IP address, another port or protocol, or DNS lookups → it still cannot reach a site that is not allowed. | spec §Business rules |
| BR-23 | permission | When a request connects to an allowed site but asks for one that is not allowed (domain fronting) → it is blocked as in BR-27, naming the site it asked for, and that site is in Blocked sites. | spec §Edge cases |
| BR-24 | side-effect | When an allowed site redirects to a blocked one → the second call fails. | spec §Edge cases |
| BR-25 | permission | When a run at any level calls a private or internal address, directly or through a listed domain → it fails, except in a range the operator opened; that range does not widen None or Limited. | spec §Edge cases |
| BR-26 | side-effect | When a setup script or setup test calls a site → it is allowed or blocked by the Setup profile; when the agent, a repository plugin or a terminal user calls one → by the Agent run profile. A plugin install that runs in setup (#743: Claude Code or Codex, a runner with no Setup only secrets, and a setup script or an Agent run that is not Full) follows the Setup profile. | spec §Limits and validation |
| BR-27 | feedback-state | When a request is blocked → it fails quickly with a message that says network access blocked it and names the site. | spec §Business rules |
| BR-28 | feedback-state | When a tool does not accept the gateway's certificate at None or Limited → it fails and never gets through unchecked. | spec §Edge cases |
| BR-29 | conditional-display | When a run has blocked sites, anyone who can read the run opens it → they see a "Blocked sites" list, each site once with the phase or phases that blocked it ("Setup", "Agent run"), during the run and after it; a site stored before profiles has no phase. | spec §UI and Storybook |
| BR-30 | conditional-display | When a run is blocked from many sites → every one of them is in the Blocked sites list with its phases, also after a reload and after the run ends. | spec §Limits and validation (Blocked sites) |
| BR-31 | feedback-state | When a setup script fails after a blocked call → the setup test log names every blocked site. | spec §UI and Storybook (Copy) |
| BR-32 | state-transition | When an admin changes either profile while a run has a pod, also while it is still in setup → that run keeps both profiles it started with, tighter or looser, also after Keep session or past its time limit. | spec §States |
| BR-38 | state-transition | When a run gets a new pod (new run, Resume, ticket reply, automatic resume, automatic requeue, reopened run), or a setup test starts → it uses the profiles saved at that time; a run that continues its session does not run setup again, so it follows the Agent run profile. | spec §States |
| BR-39 | feedback-state | When a limit cannot be put in place → a None or Limited run does not start and the run page says "the network limit could not be set up"; a resume, or a requeue once its tries are used up, stays paused with that reason, and a reopened run stays finished. | spec §UI and Storybook (Copy) |
| BR-40 | side-effect | When an admin changes a profile → the project audit page shows who, when, which profile, old and new values; a save with no change adds nothing. | spec §Lifecycle, compatibility and side effects, §UI and Storybook (Copy) |
| BR-41 | permission | When a member or viewer opens the setting → they get Forbidden and cannot read or change it. | spec §Actors |
| BR-42 | permission | When an admin of another project or org asks for the runner → it is not found. | spec §Tenancy and permission |
| BR-43 | permission | When a person can read but not change runners (fixture role only) → the setting is read-only. | spec §UI and Storybook (Behaviour) |
| BR-44 | persistence | When two admins save one profile at once → the last save is shown, and both are in the audit log. | spec §Business rules |
| BR-45 | conditional-display | When an admin opens a profile → it says when a saved change applies: Setup says it applies to the setup script of new runs and setup tests, and that a resumed run uses only the Agent run setting; Agent run says it applies to new runs and to runs that come back from a pause, that a running run keeps its setting until its session is stopped or paused, and that a resumed run does not run setup again. | spec §UI and Storybook (Copy) |
| BR-46 | conditional-display | When only some paths of an allowed site were blocked → the Blocked sites list marks that site so on each phase it applies to ("(some paths)"; ", some paths" for a site with no phase), without showing the path. | spec §UI and Storybook (Copy) |
| BR-47 | feedback-state | When a limit cannot be put in place for a setup test at None or Limited → the test fails without running the script, and its log says "The setup test did not start: the network limit could not be set up." | spec §UI and Storybook (Copy) |

### Test cases

#### BR-1: picker and descriptions

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-1.1 | positive | mock | Signed in as project admin; a Limited runner | 1. Open the runner's "Network access" tab (Configure > Runners > the runner). | The Profile dropdown shows Setup; the level dropdown is closed and shows only Limited with "Sessions reach only what you allow below."; the None and Full descriptions are not shown; the text "At every level, the setup script can reach:" followed by "The agent's model API", "Its repository on the code host", "The run's ticket on the ticket source (a setup test has none)", "The sites of this runner's Gateway secrets" is shown |
| TC-1.2 | positive | mock | Signed in as project admin; a Limited runner, tab open | 1. Open the level dropdown. | Three levels are listed: None with "Sessions can't reach the internet.", Limited with "Sessions reach only what you allow below.", Full with "Sessions can reach any domain."; Limited is the picked one and has focus |
| TC-1.3 | positive | mock | Signed in as project admin; a Limited runner, dropdown open | 1. Click None. | The list closes; only None with "Sessions can't reach the internet." shows; the Limited and Full descriptions are gone; the always-reachable text is still shown |
| TC-1.4 | negative | mock | Signed in as project admin; a Limited runner, dropdown open | 1. Click Limited (already picked). | The list closes and Limited is still the only level shown |

#### BR-2: Limited-only fields

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-2.1 | positive | mock | Signed in as project admin; a Full runner, tab open | 1. Open the level dropdown. 2. Click Limited. | The "Allowed sites" box and the "Allow package managers" checkbox are shown |
| TC-2.2 | negative | mock | Signed in as project admin; a Limited runner, tab open | 1. Open the level dropdown. 2. Click None. | No "Allowed sites" box and no "Allow package managers" checkbox |
| TC-2.3 | negative | mock | Signed in as project admin; a Limited runner, tab open | 1. Open the level dropdown. 2. Click Full. | No "Allowed sites" box and no "Allow package managers" checkbox |
| TC-2.4 | positive | mock | Signed in as project admin; a None runner, tab open, keyboard only | 1. Focus the level button and press Enter. 2. Press the arrow key until Limited is picked. 3. Press Enter. | The list closes, only Limited shows, and the "Allowed sites" box and "Allow package managers" checkbox are shown |

#### BR-3: saved values survive reload

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-3.1 | positive | mock | Signed in as project admin; a Limited runner with no rules, box on, tab open | 1. Type `example.com` and `*.docs.example.com` on two lines in "Allowed sites". 2. Clear "Allow package managers". 3. Click "Save changes". 4. Reload the page and open the tab. | After step 3 the toast "Setup network access saved"; after the reload Limited, both lines and the box unchecked |
| TC-3.2 | positive | local | Signed in as project admin in the running stack; a runner at Limited | 1. Open the runner's "Network access" tab (Configure > Runners > the runner). 2. Enter `allowed.e2e.test` in "Allowed sites" and clear "Allow package managers". 3. Click "Save changes". 4. Reload and open the tab. 5. Pick None, click "Save changes", reload and open the tab. | After step 4 Limited, `allowed.e2e.test` and the box unchecked; after step 5 None |
| TC-3.3 | negative | mock | Signed in as project admin; a Limited runner, tab open | 1. Type `example.com` in "Allowed sites" without saving. 2. Open the General tab. 3. Return to "Network access". | The unsaved line is gone; the field shows the saved rules |

#### BR-4: switching level and back

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-4.1 | state | mock | Signed in as project admin; a Limited runner with rule `example.com` and the box unchecked, tab open | 1. Pick Full. 2. Pick Limited. | "Allowed sites" shows `example.com` and "Allow package managers" is unchecked |
| TC-4.2 | state | mock | Signed in as project admin; a Limited runner with rule `example.com` and the box unchecked, tab open | 1. Pick None. 2. Click "Save changes". 3. Reload and open the tab. 4. Pick Limited. | After step 3 None; after step 4 `example.com` and the box unchecked |

#### BR-5: new runner defaults

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-5.1 | positive | mock | Signed in as project admin; on the Runners page | 1. Create a runner, giving only a name. 2. Open its "Network access" tab. | In both profiles Limited is shown, "Allow package managers" is checked, "Allowed sites" is empty |
| TC-5.2 | positive | local | Signed in as owner in the running stack | 1. Create a new project. 2. Open its Runners page and the Default runner. 3. Open "Network access". | In both profiles Limited is shown, "Allow package managers" is checked, "Allowed sites" is empty |

#### BR-6: runners from before the release

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-6.1 | positive | mock | Signed in as project admin; a runner from before the release (stored as Full) | 1. Open the runner's "Network access" tab (Configure > Runners > the runner). | In both profiles only Full with "Sessions can reach any domain." is shown; no "Allowed sites" box and no "Allow package managers" checkbox |

#### BR-7: duplicate

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-7.1 | positive | mock | Signed in as project admin; a Limited runner with rules `example.com` and `api.example.com/repos/*/issues`, box unchecked | 1. Duplicate the runner and confirm with a new name. 2. Open the copy's "Network access" tab. | The dialog says "Copies its size, network access, variables, secrets and setup script (as version 1). Secret values are copied on the server and never shown."; both profiles of the copy show Limited, both rules and the box unchecked |
| TC-7.2 | positive | mock | Signed in as project admin; a None runner | 1. Duplicate it with a new name. 2. Open the copy's "Network access" tab. | Both profiles of the copy show None, not the new-runner default Limited |

#### BR-8: package manager list

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-8.1 | positive | mock | Signed in as project admin; a Limited runner, tab open | 1. Click "View the list". | A dialog titled "Package manager list" shows, in named groups in a scrolling box, every site of the issue #697 "Default allowed domains (package manager list)" snapshot, wildcard entries such as `*.amazonaws.com` included, down to the last one `*.modelcontextprotocol.io` |
| TC-8.2 | negative | mock | Signed in as project admin; the "Package manager list" dialog open | 1. Click "Close". 2. Click "View the list" again. 3. Press Escape. | Each time the dialog closes, the Network access tab is as before and focus returns to "View the list" |

#### BR-9: GraphQL note

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-9.1 | positive | mock | Signed in as project admin; a Full runner, tab open | 1. Pick None. | The note "If the code host token can open other repositories, a run can still reach them through the code host's GraphQL API. A token limited to one repository prevents this." is shown |
| TC-9.2 | positive | mock | Signed in as project admin; a Full runner, tab open | 1. Pick Limited. | The note "If the code host token can open other repositories, a run can still reach them through the code host's GraphQL API. A token limited to one repository prevents this." is shown |
| TC-9.3 | negative | mock | Signed in as project admin; a Limited runner, tab open | 1. Pick Full. | The GraphQL note is not shown |

#### BR-10: rules-only-add-up note

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-10.1 | positive | mock | Signed in as project admin; a Full runner, tab open | 1. Pick Limited. | The note "Rules only add up. A path rule does not narrow a site that another rule or the package manager list already allows." is shown |
| TC-10.2 | negative | mock | Signed in as project admin; a Limited runner, tab open | 1. Pick None. 2. Pick Full. | The "Rules only add up" note is shown at neither |

#### BR-11: bad rule lines

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-11.1 | negative | mock | Signed in as project admin; a Limited runner whose saved "Allowed sites" is `example.com`; its Network access tab open | 1. In "Allowed sites" add line 2 `docs.example.com` and line 3 `*`. 2. Click "Save changes". 3. Reload the page and open the tab. | A line error at the "Allowed sites" field reads `Line 3: "*" is not a valid rule. Name a site, or choose Full.`; no "Setup network access saved" toast; the typed text stays; after a reload the field shows only `example.com` |
| TC-11.2 | negative | mock | Signed in as project admin; a Limited runner whose saved "Allowed sites" is `example.com`; its Network access tab open | 1. In "Allowed sites" add line 2 `docs.example.com` and line 3 `api.*.example.com`. 2. Click "Save changes". 3. Reload the page and open the tab. | A line error at the "Allowed sites" field reads `Line 3: "api.*.example.com" is not a valid rule. Use * only as the first part of a domain or as a whole part of a path.`; no "Setup network access saved" toast; the typed text stays; after a reload the field shows only `example.com` |
| TC-11.3 | negative | mock | Signed in as project admin; a Limited runner whose saved "Allowed sites" is `example.com`; its Network access tab open | 1. In "Allowed sites" add line 2 `docs.example.com` and line 3 `api-*.example.com`. 2. Click "Save changes". 3. Reload the page and open the tab. | A line error at the "Allowed sites" field reads `Line 3: "api-*.example.com" is not a valid rule. Use * only as the first part of a domain or as a whole part of a path.`; no "Setup network access saved" toast; the typed text stays; after a reload the field shows only `example.com` |
| TC-11.4 | negative | mock | Signed in as project admin; a Limited runner whose saved "Allowed sites" is `example.com`; its Network access tab open | 1. In "Allowed sites" add line 2 `docs.example.com` and line 3 `example.com/my-*`. 2. Click "Save changes". 3. Reload the page and open the tab. | A line error at the "Allowed sites" field reads `Line 3: "example.com/my-*" is not a valid rule. Use * only as the first part of a domain or as a whole part of a path.`; no "Setup network access saved" toast; the typed text stays; after a reload the field shows only `example.com` |
| TC-11.5 | negative | mock | Signed in as project admin; a Limited runner whose saved "Allowed sites" is `example.com`; its Network access tab open | 1. In "Allowed sites" add line 2 `docs.example.com` and line 3 `https://example.com`. 2. Click "Save changes". 3. Reload the page and open the tab. | A line error at the "Allowed sites" field reads `Line 3: "https://example.com" is not a valid rule. Leave out https://.`; no "Setup network access saved" toast; the typed text stays; after a reload the field shows only `example.com` |
| TC-11.6 | negative | mock | Signed in as project admin; a Limited runner whose saved "Allowed sites" is `example.com`; its Network access tab open | 1. In "Allowed sites" add line 2 `docs.example.com` and line 3 `example.com:8443`. 2. Click "Save changes". 3. Reload the page and open the tab. | A line error at the "Allowed sites" field reads `Line 3: "example.com:8443" is not a valid rule. Leave out the port.`; no "Setup network access saved" toast; the typed text stays; after a reload the field shows only `example.com` |
| TC-11.7 | negative | mock | Signed in as project admin; a Limited runner whose saved "Allowed sites" is `example.com`; its Network access tab open | 1. In "Allowed sites" add line 2 `docs.example.com` and line 3 `10.0.0.1`. 2. Click "Save changes". 3. Reload the page and open the tab. | A line error at the "Allowed sites" field reads `Line 3: "10.0.0.1" is not a valid rule. Use a domain name, not an IP address.`; no "Setup network access saved" toast; the typed text stays; after a reload the field shows only `example.com` |
| TC-11.8 | negative | mock | Signed in as project admin; a Limited runner whose saved "Allowed sites" is `example.com`; its Network access tab open | 1. In "Allowed sites" add line 2 `docs.example.com` and line 3 `example.com/a?x=1`. 2. Click "Save changes". 3. Reload the page and open the tab. | A line error at the "Allowed sites" field reads `Line 3: "example.com/a?x=1" is not a valid rule. Leave out everything from ? or #.`; no "Setup network access saved" toast; the typed text stays; after a reload the field shows only `example.com` |
| TC-11.9 | negative | mock | Signed in as project admin; a Limited runner whose saved "Allowed sites" is `example.com`; its Network access tab open | 1. In "Allowed sites" add line 2 `docs.example.com` and line 3 `example.com/a#top`. 2. Click "Save changes". 3. Reload the page and open the tab. | A line error at the "Allowed sites" field reads `Line 3: "example.com/a#top" is not a valid rule. Leave out everything from ? or #.`; no "Setup network access saved" toast; the typed text stays; after a reload the field shows only `example.com` |
| TC-11.10 | negative | mock | Signed in as project admin; a Limited runner whose saved "Allowed sites" is `example.com`; its Network access tab open | 1. In "Allowed sites" add line 2 `docs.example.com` and line 3 `localhost`. 2. Click "Save changes". 3. Reload the page and open the tab. | A line error at the "Allowed sites" field reads `Line 3: "localhost" is not a valid rule. Use a domain, with an optional path.`; no "Setup network access saved" toast; the typed text stays; after a reload the field shows only `example.com` |
| TC-11.11 | negative | mock | Signed in as project admin; a Limited runner whose saved "Allowed sites" is `example.com`; its Network access tab open | 1. In "Allowed sites" add line 2 `docs.example.com` and line 3 `example.123`. 2. Click "Save changes". 3. Reload the page and open the tab. | A line error at the "Allowed sites" field reads `Line 3: "example.123" is not a valid rule. Use a domain, with an optional path.`; no "Setup network access saved" toast; the typed text stays; after a reload the field shows only `example.com` |
| TC-11.12 | negative | mock | Signed in as project admin; a Limited runner whose saved "Allowed sites" is `example.com`; its Network access tab open | 1. In "Allowed sites" add line 2 `docs.example.com` and line 3 `bücher.example`. 2. Click "Save changes". 3. Reload the page and open the tab. | A line error at the "Allowed sites" field reads `Line 3: "bücher.example" is not a valid rule. Use a domain, with an optional path.`; no "Setup network access saved" toast; the typed text stays; after a reload the field shows only `example.com` |
| TC-11.13 | negative | mock | Signed in as project admin; a Limited runner whose saved "Allowed sites" is `example.com`; its Network access tab open | 1. In "Allowed sites" add line 2 `docs.example.com` and line 3 `example.com/a/../b`. 2. Click "Save changes". 3. Reload the page and open the tab. | A line error at the "Allowed sites" field reads `Line 3: "example.com/a/../b" is not a valid rule. Use a domain, with an optional path.`; no "Setup network access saved" toast; the typed text stays; after a reload the field shows only `example.com` |
| TC-11.14 | negative | mock | Signed in as project admin; a Limited runner whose saved "Allowed sites" is `example.com`; its Network access tab open | 1. In "Allowed sites" add line 2 `docs.example.com` and line 3 `example.com//a`. 2. Click "Save changes". 3. Reload the page and open the tab. | A line error at the "Allowed sites" field reads `Line 3: "example.com//a" is not a valid rule. Use a domain, with an optional path.`; no "Setup network access saved" toast; the typed text stays; after a reload the field shows only `example.com` |
| TC-11.15 | negative | mock | Signed in as project admin; a Limited runner whose saved "Allowed sites" is `example.com`; its Network access tab open | 1. In "Allowed sites" add line 2 `docs.example.com` and line 3 `example.com/%zz`. 2. Click "Save changes". 3. Reload the page and open the tab. | A line error at the "Allowed sites" field reads `Line 3: "example.com/%zz" is not a valid rule. Use a domain, with an optional path.`; no "Setup network access saved" toast; the typed text stays; after a reload the field shows only `example.com` |
| TC-11.16 | positive | mock | Signed in as project admin; a Limited runner whose saved "Allowed sites" is `example.com`; its Network access tab open | 1. Replace the field with these lines: `example.com`, `*.example.com`, `xn--bcher-kva.example`, `example.com/status`, `example.com/my-team/*`, `api.example.com/repos/*/issues`, `*.example.com/docs/*`. 2. Click "Save changes". 3. Reload and open the tab. | No line error; "Setup network access saved"; all seven lines are shown |

#### BR-12: blank lines and duplicates

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-12.1 | positive | mock | Signed in as project admin; a Limited runner with no rules, tab open | 1. Enter these lines in "Allowed sites": `example.com`, an empty line, `EXAMPLE.com`, `docs.example.com`, `example.com`, a line of spaces. 2. Click "Save changes". | "Setup network access saved"; the field shows two rules, `example.com` once and `docs.example.com` once, with no blank line |
| TC-12.2 | boundary | mock | Signed in as project admin; a Limited runner with no rules, tab open | 1. Enter `example.com/Docs` and `example.com/docs`. 2. Click "Save changes". | Both lines stay, because paths are case-sensitive |

#### BR-13: rule limits

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-13.1 | boundary | mock | Signed in as project admin; a Limited runner whose saved "Allowed sites" is `example.com`, tab open | 1. Replace the field with 500 different lines `s1.example.com` to `s500.example.com`. 2. Click "Save changes". 3. Reload and open the tab. | "Setup network access saved"; 500 rules are shown |
| TC-13.2 | boundary | mock | Signed in as project admin; a Limited runner whose saved "Allowed sites" is `example.com`, tab open | 1. Replace the field with 501 different lines `s1.example.com` to `s501.example.com`. 2. Click "Save changes". 3. Reload and open the tab. | "Use 500 rules or fewer." is shown; no toast; after the reload only `example.com` |
| TC-13.3 | boundary | mock | Signed in as project admin; a Limited runner whose saved "Allowed sites" is `example.com`, tab open | 1. Add as line 2 a rule of exactly 1,000 characters (`example.com/` then 988 × `a`). 2. Click "Save changes". 3. Reload and open the tab. | "Setup network access saved"; both rules are shown |
| TC-13.4 | boundary | mock | Signed in as project admin; a Limited runner whose saved "Allowed sites" is `example.com`, tab open | 1. Add line 2 `docs.example.com` and as line 3 a rule of 1,001 characters (`example.com/` then 989 × `a`). 2. Click "Save changes". 3. Reload and open the tab. | "Line 3 is longer than 1,000 characters." is shown; no toast; after the reload only `example.com` |

#### BR-14: None refuses other sites

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-14.1 | negative | local | A None runner in the running stack; a run on it whose agent can be told which URL to call (Q1) | 1. Start the run. 2. Have it call `https://registry.npmjs.org/`. 3. Open the run page. | The call fails with "Network access blocked: registry.npmjs.org"; "Blocked sites" lists `registry.npmjs.org` |
| TC-14.2 | negative | local | A None runner; the fake code host has a second repository the connection can open | 1. Start a run. 2. Have it clone the second repository and request it over the code host REST API. | Both calls fail with a text saying network access blocked them; "Blocked sites" lists the code host as ", Agent run (some paths)" |
| TC-14.3 | negative | local | A runner with saved rule `allowed.e2e.test` and the box checked, then saved at None | 1. Start a run. 2. Have it call `https://allowed.e2e.test/`. | The call fails with "Network access blocked: allowed.e2e.test"; the saved rule does not apply at None |
| TC-14.4 | boundary | local | A None runner; a run on it | 1. Have the run send a request to the code host's GraphQL API. | The request is answered and no blocked message appears (the stated GraphQL exception) |

#### BR-15: Limited domain rules

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-15.1 | positive | local | A Limited runner with rule `allowed.e2e.test`, box unchecked | 1. Start a run. 2. Have it call `https://allowed.e2e.test/`. 3. Open the run page. | The call is answered by the fake host; no "Blocked sites" section |
| TC-15.2 | negative | local | A Limited runner with rule `allowed.e2e.test`, box unchecked | 1. Start a run. 2. Have it call `https://other.e2e.test/`. 3. Have it call `https://sub.allowed.e2e.test/`. | Both calls fail with "Network access blocked: <host>"; "Blocked sites" lists `other.e2e.test` and `sub.allowed.e2e.test` |

#### BR-16: wildcard rules

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-16.1 | positive | local | A Limited runner with rule `*.wild.e2e.test`, box unchecked; a run on it | 1. Have the run call `https://a.wild.e2e.test/`. 2. Have it call `https://b.a.wild.e2e.test/`. | Both calls are answered; no "Blocked sites" section |
| TC-16.2 | boundary | local | A Limited runner with rule `*.wild.e2e.test`, box unchecked; a run on it | 1. Have the run call `https://wild.e2e.test/`. 2. Have it call `https://xwild.e2e.test/`. | Both calls fail with "Network access blocked: <host>"; "Blocked sites" lists `wild.e2e.test` and `xwild.e2e.test` |

#### BR-17: path rules

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-17.1 | positive | local | A Limited runner with rules `paths.e2e.test/my-team/*`, `paths.e2e.test/status` and `paths.e2e.test/repos/*/issues`, box unchecked; a run on it | 1. Have the run call, on `https://paths.e2e.test`, `/my-team/app.git/info/refs?service=x`, `/status` and `/repos/one/issues`. | All three are answered (the query is ignored); no "Blocked sites" section |
| TC-17.2 | negative | local | A Limited runner with rules `paths.e2e.test/my-team/*`, `paths.e2e.test/status` and `paths.e2e.test/repos/*/issues`, box unchecked; a run on it | 1. Have the run call, on `https://paths.e2e.test`, `/my-team`, `/my-teamx/y`, `/status/x`, `/Status` and `/repos/a/b/issues`. | Each fails with a text saying network access blocked it and naming `paths.e2e.test`; "Blocked sites" lists "paths.e2e.test, Agent run (some paths)" once and shows no path |
| TC-17.3 | negative | local | A Limited runner with rules `paths.e2e.test/my-team/*`, `paths.e2e.test/status` and `paths.e2e.test/repos/*/issues`, box unchecked; a run on it | 1. Have the run send, over one reused connection, `/status` and then `/secret`. | The first is answered; the second fails with a text saying network access blocked it |

#### BR-18: package manager checkbox

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-18.1 | negative | local | A Limited runner with rule `allowed.e2e.test`, "Allow package managers" unchecked; a run on it | 1. Have the run call `https://registry.npmjs.org/`. | The call fails with "Network access blocked: registry.npmjs.org"; "Blocked sites" lists it |
| TC-18.2 | positive | local | The same runner and box unchecked; a run on it | 1. Have the run call `https://allowed.e2e.test/`. | The call is answered: what a rule names is reachable with the box off |

#### BR-19: Full

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-19.1 | positive | local | A Full runner; a run on it | 1. Have the run call a dev fake host on port 3443 directly. 2. Open the run page. | The call is answered; no blocked message; no "Blocked sites" section |

#### BR-20: a correct run works at any level

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-20.1 | positive | local | A None runner, on a project with a correctly set up agent, repository and ticket source (fake stack) | 1. Start a run on a ticket. 2. Watch it on the run page until it ends its work. 3. Open the ticket's repository on the fake code host. | The run reads the ticket, clones, gets model answers, pushes its branch and opens a pull request that the run page and the code host show; no "Blocked sites" entry for the code host, ticket source or model API |
| TC-20.2 | positive | local | A Limited runner with no rules and the box unchecked, on a project with a correctly set up agent, repository and ticket source (fake stack) | 1. Start a run on a ticket. 2. Watch it on the run page until it ends its work. 3. Open the ticket's repository on the fake code host. | The run reads the ticket, clones, gets model answers, pushes its branch and opens a pull request that the run page and the code host show; no "Blocked sites" entry for the code host, ticket source or model API |
| TC-20.3 | positive | local | A Full runner, on a project with a correctly set up agent, repository and ticket source (fake stack) | 1. Start a run on a ticket. 2. Watch it on the run page until it ends its work. 3. Open the ticket's repository on the fake code host. | The run reads the ticket, clones, gets model answers, pushes its branch and opens a pull request that the run page and the code host show; no "Blocked sites" entry for the code host, ticket source or model API |

#### BR-21: Gateway secret sites

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-21.1 | positive | local | A None runner whose Gateway secret lists the fake host `gw.e2e.test`; a run on it | 1. Have the run call `https://gw.e2e.test/`. | The call is answered with the secret accepted; "Blocked sites" does not list it |
| TC-21.2 | positive | local | A Limited runner with no rules and the box unchecked whose Gateway secret lists the fake host `gw.e2e.test`; a run on it | 1. Have the run call `https://gw.e2e.test/`. | The call is answered; no "Blocked sites" entry |
| TC-21.3 | permission | local | A None runner whose Gateway secret lists the fake host `gw.e2e.test` with a known secret value | 1. Run its setup test with a script that calls `https://gw.e2e.test/` (Q2). 2. Open the test log. | The site is reached and answers 401 because no secret is sent; the secret value is not in the log; no "Network access blocked" line for it |
| TC-21.4 | negative | local | Two None runners; only runner A has the Gateway secret for `gw.e2e.test` | 1. Start a run on runner B. 2. Have it call `https://gw.e2e.test/`. | The call fails with "Network access blocked: gw.e2e.test" |

#### BR-22: no way round the limit

Not e2e: the fake pod has no lock; proved by integration on the built image (spec ## Testing).

#### BR-23: domain fronting

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-23.1 | negative | local | A Limited runner with rule `allowed.e2e.test`, box unchecked; a run on it | 1. Have the run connect to `allowed.e2e.test` over HTTPS and send `Host: other.e2e.test`. 2. Open the run page. | The call is refused with 421 and `Network access blocked: other.e2e.test (this connection is for allowed.e2e.test)`; "Blocked sites" lists `other.e2e.test` and not `allowed.e2e.test` |
| TC-23.2 | boundary | local | A Limited runner with rules `allowed.e2e.test` and `second.e2e.test`; a run on it | 1. Have the run connect to `allowed.e2e.test` and send `Host: second.e2e.test`. | The call is refused with 421 and a text naming `second.e2e.test`; no "Blocked sites" section |

#### BR-24: redirects

Not e2e: the fake pod follows no redirects; proved by gateway unit tests and curl on the built image (spec ## Testing).

#### BR-25: private addresses

Not e2e: needs a controlled name lookup; proved by gateway unit tests and the built image (spec ## Testing).

#### BR-26: setup test, setup script and terminal

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-26.1 | negative | local | A None runner whose Gateway secret lists the fake host `gw.e2e.test` | 1. Set a setup script that calls `https://other.e2e.test/` and fails on error (Q2). 2. Run the setup test. 3. Open the log. | The call fails and the log has "Network access blocked other.e2e.test."; the test is shown as failed |
| TC-26.2 | positive | local | A Limited runner, box unchecked, with rule `pkg.e2e.test` in Setup and no rules in Agent run | A setup test follows Setup and the agent follows Agent run: 1. Run a setup test whose script calls `https://pkg.e2e.test/`. 2. Open the log. 3. Start a run on the runner that calls the same URL. | The test's call is answered, the test passes and its log has no blocked line for `pkg.e2e.test`; the run's call is blocked, naming `pkg.e2e.test` |
| TC-26.3 | boundary | local | A None runner whose Gateway secret lists the fake host `gw.e2e.test` with a known secret value | 1. Run a setup test whose script calls `https://gw.e2e.test/`. 2. Open the log. | The site answers 401 (no secret is sent); no secret value appears in the log |

#### BR-27: blocked message

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-27.1 | positive | local | A Limited runner with no rules, box unchecked; a run on it | 1. Have the run call `https://other.e2e.test/`. 2. Read the run's output. | The call ends at once with an error, not a timeout, reading "Network access blocked: other.e2e.test" |
| TC-27.2 | negative | local | A Limited runner with rule `allowed.e2e.test`; a run on it | 1. Have the run call `https://allowed.e2e.test/`. 2. Read the run's output. | The call is answered and the output has no "Network access blocked" text |

#### BR-28: certificate not trusted

Not e2e: needs real tools; proved by integration on the built image (spec ## Testing).

#### BR-29: Blocked sites list

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-29.1 | positive | local | A None runner; a working run, its run page open | 1. Have the run call `https://other.e2e.test/` twice. 2. Watch the page without reloading. | A "Blocked sites" section appears, expanded, with "1 site", the note "This run was not allowed to reach these sites." and "other.e2e.test, Agent run" once, not as a link |
| TC-29.2 | state | local | A None runner; a working run that has been refused `other.e2e.test` | 1. End the run (Stop or Finish). 2. Reload the run page. | "Blocked sites" still lists `other.e2e.test` once |
| TC-29.3 | permission | mock | Signed in as member, then as viewer; a run they can read with blocked sites | 1. Open the run page. | Both see "Blocked sites" with every site, with no link to the runner setting and no rule shown |
| TC-29.4 | negative | mock | Signed in as project admin; a run with no blocked sites | 1. Open the run page. | No "Blocked sites" section |
| TC-29.5 | positive | mock | Signed in as project admin; a run with blocked sites, run page open | 1. Click "Hide". 2. Click "Show". | The section starts expanded; after "Hide" only the heading, the count and "Show" remain; after "Show" the list is back |
| TC-29.6 | state | mock | Signed in as project admin; a requeued (queued) run with blocked sites | 1. Open the run page. | "Blocked sites" is shown with its list |
| TC-29.7 | permission | local | A run with a blocked site in org A; an admin signed in to org B | 1. As the org B admin, send `GET /api/runs/<org A run id>/blocked-sites`. | 404; no site name in the response |

#### BR-30: many blocked sites

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-30.1 | boundary | mock | Signed in as project admin; a finished run with 150 blocked sites | 1. Open the run page. 2. Go through every page named "Blocked sites pages". 3. Reload and go through them again. | The heading says "150 sites"; across the pages each of the 150 appears exactly once, both times |
| TC-30.2 | boundary | mock | Signed in as project admin; a run with 150 blocked sites, run page open | 1. Scroll inside the "Blocked sites list" to the last site of the page. | The last site of the page is reached; the list stays at most 220px high and the pages stay below it |
| TC-30.3 | boundary | local | A None runner; a run that calls 120 different `*.e2e.test` hosts | 1. Open the run page and go through every page. 2. Reload and repeat. 3. End the run, reload and repeat. | "120 sites"; each of the 120 hosts appears exactly once on all three passes |

#### BR-31: setup test log

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-31.1 | positive | local | A None runner with a setup script that calls `https://a.e2e.test/` twice and `https://b.e2e.test/`, `https://c.e2e.test/` and `https://d.e2e.test/` once, then fails (Q2) | 1. Run the setup test. 2. Read the failure banner. 3. Click "View log". | The log has one line each "Network access blocked a.e2e.test." to "Network access blocked d.e2e.test.", `a` once; the banner detail reads "Network access blocked a.e2e.test and 3 more. The log lists them all." |
| TC-31.2 | boundary | local | A None runner with a setup script that calls only `https://a.e2e.test/` and then fails | 1. Run the setup test. 2. Read the banner and the log. | The banner detail and the log line read "Network access blocked a.e2e.test." |

#### BR-32: running pod keeps its setting

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-32.1 | state | local | A Limited runner with rule `allowed.e2e.test`; a working run that has called it and been refused `other.e2e.test` | 1. Save the runner at None. 2. Reload the tab and check None. 3. Have the same run call both URLs again. | Same results as before: `allowed.e2e.test` answers, `other.e2e.test` is blocked |
| TC-32.2 | state | local | A None runner; a working run that has been refused `other.e2e.test` | 1. Save the runner at Full. 2. Reload the tab and check Full. 3. Have the same run call `https://other.e2e.test/` again. | Still "Network access blocked: other.e2e.test" |
| TC-32.3 | state | local | A Limited runner with rule `allowed.e2e.test`; a run waiting with its pod, RUN_IDLE_END_SECONDS at its default | 1. Save the runner at None and reload to confirm. 2. Use "Keep session" on the run. 3. Have the run call `https://allowed.e2e.test/`. | The call is still answered |
| TC-32.4 | state | local | A Limited runner with rule `allowed.e2e.test`, box unchecked; a working run | 1. Change the rules to `second.e2e.test`, check "Allow package managers" and save. 2. Have the run call `allowed.e2e.test`, `second.e2e.test` and `registry.npmjs.org`. | `allowed.e2e.test` answers; the other two are blocked |

#### BR-38: new pod takes the saved setting

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-38.1 | state | local | A runner saved at Limited with rule `allowed.e2e.test`, box unchecked, then saved at None | 1. Start a new run that calls `https://allowed.e2e.test/`. | The new pod's call to `https://allowed.e2e.test/` fails with "Network access blocked: allowed.e2e.test" |
| TC-38.2 | state | local | A runner saved at Limited with rule `allowed.e2e.test`, box unchecked; a run paused by "Stop" after a successful call | 1. Save the runner at None. 2. Click Resume on the run. 3. Have it call the URL. | The new pod's call to `https://allowed.e2e.test/` fails with "Network access blocked: allowed.e2e.test" |
| TC-38.3 | state | local | A runner at None; a paused run whose call to `https://allowed.e2e.test/` was blocked | 1. Save the runner at Full or at Limited with that rule. 2. Click Resume. 3. Have it call the URL. | The call is answered |
| TC-38.4 | state | local | A runner saved at Limited with rule `allowed.e2e.test`, box unchecked; a run whose pod was freed while it waits for a ticket reply | 1. Save None. 2. Reply on the ticket. 3. Let the resumed run call the URL. | The new pod's call to `https://allowed.e2e.test/` fails with "Network access blocked: allowed.e2e.test" |
| TC-38.5 | state | local | A runner saved at Limited with rule `allowed.e2e.test`, box unchecked; a working run | 1. Save None. 2. Make the run's pod be lost so it resumes automatically. 3. Let it call the URL. | The new pod's call to `https://allowed.e2e.test/` fails with "Network access blocked: allowed.e2e.test" |
| TC-38.6 | state | local | A runner saved at Limited with rule `allowed.e2e.test`, box unchecked with Auto requeue on; its own org with room for one pod; a run that will be requeued at its time limit; RUN_IDLE_END_SECONDS at its default | 1. Save None. 2. Let the run be requeued and start again. 3. Let it call the URL. | The new pod's call to `https://allowed.e2e.test/` fails with "Network access blocked: allowed.e2e.test" |
| TC-38.7 | state | local | A runner saved at Limited with rule `allowed.e2e.test`, box unchecked; a finished run that can be reopened | 1. Save None. 2. Reopen the run. 3. Have it call the URL. | The new pod's call to `https://allowed.e2e.test/` fails with "Network access blocked: allowed.e2e.test" |
| TC-38.8 | state | local | A runner saved at Limited with rule `allowed.e2e.test`, box unchecked, then saved at None | 1. Run a setup test whose script calls `https://allowed.e2e.test/` (Q2). 2. Open the log. | The log has "Network access blocked allowed.e2e.test." |

#### BR-39: run that cannot be limited

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-39.1 | negative | mock | A new None or Limited run refused because the limit could not be set up | 1. Open the run page. | The run is failed: "Failed after 3s: the network limit could not be set up" (duration per the fixture), with "The agent did not start." under the title |
| TC-39.2 | negative | mock | A paused run whose resume was refused for that reason | 1. Open the run page. | The run is still paused and shows "Resume failed: the network limit could not be set up" |
| TC-39.3 | negative | mock | A requeued run whose tries are used up after that refusal | 1. Open the run page. | The run is paused and the page says "the network limit could not be set up" |
| TC-39.4 | negative | mock | A finished run whose reopen was refused for that reason | 1. Open the run page. | The run is still finished and the page says "the network limit could not be set up" (Q3) |
| TC-39.5 | boundary | mock | A paused run whose resume failed for another reason ("the pod could not start") | 1. Open the run page. | The page does not say "the network limit could not be set up" |

#### BR-40: audit log

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-40.1 | positive | local | Signed in as project admin; a runner at Limited with no rules, box checked | 1. Save it at None. 2. Open the project audit page. | A new entry "<who> updated network access for the Setup profile on runner <name>" with the admin, the time, and "Network access" old Limited and new None |
| TC-40.2 | positive | local | Signed in as project admin; a Limited runner | 1. Add rule `allowed.e2e.test`, clear "Allow package managers" and save. 2. Open the project audit page. | The new entry shows old and new values for "Allowed sites" and "Allow package managers" |
| TC-40.3 | negative | local | Signed in as project admin; a runner whose profiles are saved | 1. Note the audit entries. 2. Click "Save changes" on the tab with nothing changed (if the control is available), and save each profile unchanged through the API. 3. Reload the audit page. | No new entry |
| TC-40.4 | positive | mock | An audit page with a change of a runner's Setup network access | 1. Open the project audit page. | The row reads "<who> updated network access for the Setup profile on runner <name>", with fields "Network access", "Allowed sites" and "Allow package managers" and their old and new values |

#### BR-41: member and viewer

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-41.1 | permission | mock | Signed in as member | 1. Open the Runners page URL with `?runner=<id>&tab=network`. | A Forbidden page; no level, rules or checkbox are shown |
| TC-41.2 | permission | mock | Signed in as viewer | 1. Open the Runners page URL with `?runner=<id>&tab=network`. | A Forbidden page; no level, rules or checkbox are shown |
| TC-41.3 | permission | local | Signed in as member; an existing runner of their project | 1. Open the runner's `tab=network` URL. 2. Send `GET /api/runners/<id>`. 3. Send `PUT /api/runners/<id>/network-profiles/setup` and `.../network-profiles/agent`, each with `{level: "full", allowedRules: [], allowPackageManagers: true}`. 4. As admin, open the tab. | Forbidden page; every request gets 403; the admin sees both profiles unchanged |
| TC-41.4 | permission | local | Signed in as viewer; an existing runner of their project | 1. Open the runner's `tab=network` URL. 2. Send `GET /api/runners/<id>`. 3. Send the same two `PUT`s as in TC-41.3. 4. As admin, open the tab. | Forbidden page; every request gets 403; the admin sees both profiles unchanged |

#### BR-42: other project or org

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-42.1 | permission | local | A runner in project P2; signed in as admin of project P1 only, same org | 1. Send `GET /api/runners/<P2 runner id>`. 2. Send `PUT /api/runners/<P2 runner id>/network-profiles/setup` and `.../network-profiles/agent` with a full setting. 3. As a P2 admin, open the tab. | Every request gets 404 with no runner data; both profiles are unchanged |
| TC-42.2 | permission | local | A runner in org A; signed in as admin of org B | 1. Send `GET /api/runners/<org A runner id>`. 2. Send both `PUT`s with a full setting. 3. As an org A admin, open the tab. | Every request gets 404 with no runner data; both profiles are unchanged |

#### BR-43: read-only

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-43.1 | permission | mock | Signed in with a fixture role holding `setup:read` without `setup:update`; a Limited runner | 1. Open the runner's "Network access" tab (Configure > Runners > the runner). 2. Press the level button. 3. Try to type in "Allowed sites" and click the checkbox. | Only Limited shows and the list does not open; rules and checkbox cannot be changed; "You can see these but not change them." is shown; no "Cancel" or "Save changes" |
| TC-43.2 | positive | mock | Signed in with a fixture role holding `setup:read` without `setup:update`; a Limited runner, tab open | 1. Click "View the list". | The "Package manager list" dialog opens |

#### BR-44: two admins save

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-44.1 | state | local | Two admins of the same project, both with the runner's "Network access" tab open | 1. Admin A picks None and clicks "Save changes". 2. Admin B picks Full and clicks "Save changes". 3. Both reload and open the tab. 4. Open the project audit page. | Both see Full; the audit page has two entries, one by A and one by B |

#### BR-45: when a change applies

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-45.1 | positive | mock | Signed in as project admin; a None runner | 1. Open the runner's "Network access" tab (Configure > Runners > the runner). | The Profile dropdown shows Setup and the text "Runs and setup tests that start after you save use the new setting for their setup script. A resumed run does not run its setup script again: it uses only the Agent run setting." is shown |
| TC-45.2 | positive | mock | Signed in as project admin; a Limited runner | 1. Open the runner's "Network access" tab (Configure > Runners > the runner). | The Profile dropdown shows Setup and the text "Runs and setup tests that start after you save use the new setting for their setup script. A resumed run does not run its setup script again: it uses only the Agent run setting." is shown |
| TC-45.3 | positive | mock | Signed in as project admin; a Full runner | 1. Open the runner's "Network access" tab (Configure > Runners > the runner). | The Profile dropdown shows Setup and the text "Runs and setup tests that start after you save use the new setting for their setup script. A resumed run does not run its setup script again: it uses only the Agent run setting." is shown |

#### BR-46: some paths

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-46.1 | positive | mock | Signed in as project admin; a run with `example.com` blocked on some paths only and `other.example.com` blocked entirely | 1. Open the run page. | The list shows "example.com, some paths" and `other.example.com` with no mark; no path is shown |
| TC-46.2 | positive | local | A Limited runner with rule `paths.e2e.test/ok`, box unchecked; a run on it | 1. Have the run call `https://paths.e2e.test/hidden-path`. 2. Reload the run page. | "Blocked sites" shows "paths.e2e.test, Agent run (some paths)"; `hidden-path` appears nowhere in the section |
| TC-46.3 | negative | local | A None runner; a run on it | 1. Have the run call `https://other.e2e.test/some/path`. 2. Reload the run page. | The list shows "other.e2e.test, Agent run" without "some paths" and without the path |

#### BR-47: setup test that cannot be limited

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-47.1 | negative | mock | Signed in as project admin; a None or Limited runner whose last setup test was refused because the limit could not be set up | 1. Open the runner's Setup script tab. 2. Click "View log". | The "Last test failed" banner is shown; the log reads "The setup test did not start: the network limit could not be set up." and no script output |
| TC-47.2 | negative | mock | Onboarding, with a setup test refused for the same reason | 1. Open the onboarding setup step. 2. Click "View log". | "Setup failed" is shown; the log reads "The setup test did not start: the network limit could not be set up." |
| TC-47.3 | boundary | mock | Signed in as project admin; a runner whose last setup test failed in its own script | 1. Open the Setup script tab. 2. Click "View log". | The log does not contain "the network limit could not be set up" |

### Open questions

- Q1 (BR-14, TC-14.1; also every local case where a run calls a URL: BR-14 to BR-21, BR-23, BR-26, BR-27, BR-29 to BR-32, BR-38, BR-46): no source says how a local e2e tells the fake pod's run to call a URL, send its own Host or reuse a connection, nor where the answer or the blocked text is shown. Until answered, the cases assert what the run's output and the run page show.
- Q2 (BR-31, TC-31.1; also TC-21.3, TC-26.1 to TC-26.3, TC-38.8): these are local setup test cases, but spec ## Testing says "The fake pod runs neither" the setup script nor the terminal (row "BR-26, setup script and terminal"). How a local setup test makes its calls is not stated. Until answered, the cases assert the setup test log and banner the spec words.
- Q3 (BR-39, TC-39.4): no source words what a reopened run that stays finished shows, or how a requeue with its tries used up words it. Until answered, the cases assert only "the network limit could not be set up".
- Q4 (BR-12, TC-12.1): which spelling is kept when two rules differ only in host case is not stated. Until answered, the case asserts one `example.com` rule, ignoring case.
- Q5 (BR-19, TC-19.1): the rule says any port or protocol; the source gives a local proof for port 3443 only. Until answered, the case asserts that call only.
