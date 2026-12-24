<!-- dev-plan: kind=spec id=credential-broker rev=9 hash=5c9f8469fbb0 source=issue#595 -->
# Credential broker design

Status: draft. Sensitive paths: run Job/runner (one-container run pod, `HTTPS_PROXY` with the proxy key, run CA mount, `setup` init container in step 3, sidecar removed, NetworkPolicy egress rule to the broker, `agentdesk-broker` ingress NetworkPolicy applied by the worker, run-start refusals), secrets/tokens (grant Secrets with credential copies in a broker-only namespace, workspace token and sign-in refresh into the grant, swap and scrub, secret modes, redaction list read from the grant, sign-in file templates in the run Secret by `secretKeyRef` and sign-in refresh answers served by the broker in step 4), auth/access control (new permissions `secret-policy:read` and `secret-policy:update`, three new routes with `routeAccess` entries, owner-only Exposed rule, connection-level `not_run_pod` guard, proxy key and source-pod check on the broker), RLS/`withOrg` (new org-scope table `org_secret_policies` under `orgPolicy()`, `runs.delivered_secrets` written under `withOrg`), migrations (`0088_secret_modes.sql` with backfill, `0089_org_secret_policies.sql` with role-template seed, `0090_runs_delivered_secrets.sql`, `0091_secret_mode_default.sql`). Webhooks and the terminal are not touched.
Source: issue #595

## Summary

Since #593 the agent's model key sits behind a credential proxy, but the code host workspace token, board credentials (for example the Trello key and token) and Codex/OpenCode sign-in files are still readable inside a run pod, so a prompt injection could send them out.
A central credential broker (one shared, stateless service outside the runs namespace) now adds the real credential to each allowed HTTPS request, so the pod holds only placeholders and a per-run proxy key; git push, pull/merge requests and ticket reading keep working for GitHub, GitLab and Trello.
The #593 sidecar goes away, so a pod's limits equal its runner size again and a run that does not fit waits instead of failing after 120 s.
Admins pick a mode for each runner secret (Gateway, Setup only, Exposed); the org owner sets whether Exposed secrets are Allowed, Owner only or Forbidden.
In production, runs refuse personal access token connections and unverified sign-in file types unless the operator opts in. Designed as four steps (1 to 4 below) and delivered as five sub-issues of #595 that each keep main working ("Delivery as five sub-issues" below).

## Business rules

Confirmed by the human at planning time.

### Goal

A prompt injection in a run pod cannot steal a code host, board, agent sign-in or runner credential that outlives the run or reaches beyond its repository and ticket. Success: the pod's env and files hold only placeholders; git push, PR/MR creation and ticket reading still work for GitHub, GitLab and Trello; a run that does not fit capacity waits instead of failing after 120 s. Adding a code, board or agent plugin that declares `podAccess` needs no change in `packages/core/src/broker`, the worker or the runner image; a plugin that declares none gets no pod access.

### Actors

| Actor | May do |
| ----- | ------ |
| Agent in the run pod (and anything it runs, including untrusted repo code) | Uses placeholders only; acts on its own run's repository and ticket through the broker. |
| Person attached to a run terminal (`terminal:attach`, any/own; ADR-0104) | Sees what the agent sees: placeholders, never real values. |
| Project or org owner/admin (`setup:read`, `setup:update`, `secret:update`, project level; ADR-0107 Access) | Adds runner secrets and picks each one's mode; sees each secret's mode and gateway hosts; learns the org policy that applies to them through the project secret-policy read (`setup:read`), so the Environment tab can say why Exposed is disabled. |
| Org owner | Edits the org's exposed-secrets setting (Allowed / Owner only / Forbidden), through the new owner-only org-level permission `secret-policy:update`; also holds `secret-policy:read`. |
| Org admin (not owner) | Sees the setting read-only through the new org-level permission `secret-policy:read` (seeded to owner and admin), not through `org:update`. |
| Member, viewer | No change; they hold no `setup:read`, so they never see secret names or modes (ADR-0104 §Roles). |
| Operator (deployment config) | Opts in to personal-token connections and to unverified agent sign-in files in production. |
| Outside parties (code host, board) | Unchanged; they receive the real credential from the broker instead of the pod. |

### Rules

Surface: UI (Runner Environment tab, org General page, Runs list and run detail, run terminal, connect and agent credential forms and rows): every change a person sees reaches them through these screens; the broker, worker and API changes show only through them and through the agent's tool results in the terminal.

The scope is all four steps of the broker comment's rough order, delivered as five sub-issues ("Delivery as five sub-issues" under "Lifecycle, compatibility and side effects"):

1. Broker, grants, run identity, swap and scrub, NetworkPolicy, admission health check, fake SCM end to end.
2. GitHub, GitLab, Trello `podAccess`; the model API moves onto the broker; the per-pod proxy container is removed (admission finding); personal-token connections refused in production unless the operator opts in.
3. Runner secret modes (Gateway, Setup only, Exposed) and the org exposed-secrets setting.
4. Agent sign-in files (Codex, OpenCode).

Plus: ADR 0107 and `docs/conventions/security.md` record what is still exposed.

| Id | Category | Rule |
| -- | -------- | ---- |
| BR-1 | security | When a person attached to a running run's terminal lists the environment and the workspace files, they see placeholders for the code host token, board key and token, agent credential and every Gateway or Setup only secret, never a real value. |
| BR-2 | happy-path | When the agent in a run on a GitHub, GitLab or fake code connection clones, pushes a branch and opens a pull/merge request on the run's repository, each step succeeds and the change request shows on the run. |
| BR-3 | happy-path | When the agent in a run whose ticket is a board card reads that card and its comments, it gets the card, including comments added during the run. |
| BR-4 | permission | When the agent asks for another repository, another board or another card, the request is sent without the credential and the host decides; nothing changes there with the run's access. |
| BR-5 | state-transition | When a run has ended, a request with its old proxy address is refused (407). |
| BR-6 | security | When ticket or repository text holds a placeholder that the agent posts in a comment body, the comment shows the placeholder, not the real value. |
| BR-7 | security | When a code host or board answer echoes a value the broker swapped in, the agent sees the placeholder in its place. |
| BR-8 | state-transition | When the credential broker is unhealthy, a new run stays queued with a reason that says it waits for the credential service, and starts by itself once the broker is healthy. |
| BR-9 | error | When the broker becomes unreachable during a run, the agent's calls fail with a connection error and the run keeps its status. |
| BR-10 | limit | When a run's runner size does not fit the remaining project, org or platform capacity, the run waits with "Waiting for capacity" and never fails with "pod pending for over 120 s". |
| BR-11 | validation | When an admin adds a runner secret, they must pick Gateway, Setup only or Exposed; Save without a mode shows an error. |
| BR-12 | validation | When an admin picks Gateway, they must give 1 to 10 hosts and an attach shape (header with its name, Basic with its user name, or query with its parameter name), and may pick methods; an 11th host, an empty list, a host with a scheme, path or wildcard is refused with a field error. |
| BR-13 | conditional-display | When the Environment tab lists secrets, each row shows its mode, and a Gateway row shows its hosts. |
| BR-14 | persistence | When an existing project is opened after the upgrade, every secret it had shows as Exposed and runs get the real values as before. |
| BR-15 | side-effect | When a run starts on a runner with a Gateway secret, a tool in the pod calling one of its hosts with the placeholder in the named slot gets the host's real answer; the same placeholder sent to another host reaches it unchanged. |
| BR-16 | side-effect | When a run starts on a runner with a Setup only secret, the setup script can read it and the agent's environment does not hold it. |
| BR-17 | validation | When an admin edits a secret so its value would go somewhere new (adds a gateway host, adds a method or clears the methods, changes the attach shape or its header name, header prefix, Basic user name or query parameter name, switches Exposed or Setup only to Gateway, switches Gateway to Setup only, or switches anything to Exposed), Save requires the value again and shows a field error without it; removing a host, removing a method or switching Exposed to Setup only saves without it. |
| BR-18 | permission | When the org setting is Forbidden, nobody (org owner included) can add an Exposed secret or switch one to Exposed; the choice shows disabled with its reason. |
| BR-19 | error | When the org setting is Forbidden and a run starts on a runner that still has an Exposed secret, the run fails before a pod exists and its error names the variable, never its value. |
| BR-20 | permission | When the org setting is Owner only, an org admin who is not an org owner cannot add an Exposed secret or switch an existing secret to Exposed (the Exposed choice is disabled with its reason; a direct request is refused with an error on the mode); an org owner can. |
| BR-21 | permission | When an org owner opens org General, they can change the exposed-secrets setting; an org admin sees it read-only; members and viewers never see it (read needs `secret-policy:read`). |
| BR-22 | side-effect | When an owner changes the setting, the org audit page shows "updated the organization settings". |
| BR-23 | side-effect | When an admin changes a secret's mode or gateway hosts, the project audit page shows "updated a secret on runner <name>", never a value. |
| BR-24 | persistence | When an admin duplicates a runner, each copied secret keeps its mode and gateway settings. |
| BR-25 | error | In production without the operator's opt-in, a run whose code connection uses a personal access token fails before a pod exists with an error naming the connection and saying runs can't use a personal token. |
| BR-26 | error | In production without the operator's opt-in, a run whose agent uses a Codex or OpenCode sign-in type not yet verified fails before a pod exists with the error "Runs can't use the <agent name> agent's <sign-in type label> sign-in here yet." (names the sign-in type and the agent). |
| BR-27 | state-transition | When a parked run is resumed and a refusal in BR-19, BR-25 or BR-26 applies, the resume fails and the run stays parked with the error shown. |
| BR-28 | permission | When a project has a board connection and a run's ticket is on the code side, the run gets no board access (a board call goes out without a credential). |
| BR-29 | isolation | When two runs of different orgs (or projects) run at once, neither run's proxy key or requests reach the other run's repository, card or secrets. |
| BR-31 | conditional-display | When a person opens the connect or replace form for a code host on a production deployment that refuses personal tokens, the personal access token method shows disabled with the reason that runs can't use it; on a deployment that allows it (operator opt-in, or not production) it is enabled as before. |
| BR-32 | conditional-display | When a saved connection uses a personal access token on such a deployment, its row shows "Runs can't use this"; the row loses the marker once the operator opts in. |
| BR-33 | conditional-display | When a person sets an agent's credential on a production deployment that refuses a Codex or OpenCode sign-in file type, that sign-in method shows disabled with its reason, and a saved agent using it shows "Runs can't use this". |
| BR-34 | happy-path | When a connection uses a personal access token in production without opt-in, it stays connected and new tickets from it still arrive; only its runs fail at start (BR-25). |
| BR-35 | happy-path | In production, a run on a GitLab service-account or project access token connection, or a GitHub App connection, starts, pushes and opens its change request as normal. |
| BR-36 | error | In production without the operator's opt-in, a run whose agent uses a refused sign-in file type fails before a pod exists with an error naming the agent (same message as BR-26). |
| BR-37 | permission | When the org setting is Owner only, an org admin who is not owner can still replace the value of an existing Exposed secret, and runs on runners with Exposed secrets (including those set before the upgrade) still start and get the real values. |
| BR-38 | state-transition | When an org owner changes the setting from Allowed to Owner only, existing Exposed secrets stay Exposed and runs using them are unaffected. |
| BR-39 | limit | When a person resumes a parked run or starts a setup test and capacity is just enough for its runner size, the pod starts and never fails with "pod pending for over 120 s", including on a runner whose secrets reach a setup script (Setup only). |
| BR-40 | security | After step 2, when a project's connection comes from a plugin that declares no pod access, a run on it still starts, and a person attached to its terminal sees none of that plugin's credentials or variables in the environment or workspace files. |
| BR-41 | persistence | When the org setting is Forbidden and an admin duplicates a runner that has an Exposed secret, the duplicate is created, keeps that secret as Exposed with its value, shows the same Forbidden notice and row markers as the original, and a run on it fails before a pod exists naming the variable. |

BR-30 was dropped (the per-run record of secret names and modes is shown nowhere); its id is not reused.

### Not observable

- Per-run record of secret names and modes: stored on the run row (`runs.delivered_secrets`), returned by no API and shown on no screen in this change; no rule until a follow-up shows it (a screen or API field for `setup:read` holders is a possible follow-up, not in this change).
- Grant values held as copies in a broker-only namespace, the broker reading Secrets only there: no user sees it; effects covered by BR-1, BR-29.
- Per-run CA made with `@peculiar/x509`: effects covered by BR-2, BR-3.
- Which sign-in types count as verified (their broker smoke check is green): a CI fact; effect covered by BR-26, BR-33, BR-36.
- Person-credential flag on the manifest connect method: plugin data; effect covered by BR-25, BR-31, BR-32.
- Grant store contents, per-run CA, proxy key hash, broker replicas, HA and disruption budget: effects covered by BR-5, BR-8, BR-29.
- Response decompression and chunk-split scrubbing: effect covered by BR-7.
- Refresh tokens of sign-in files held by the worker: effect covered by BR-1.
- ADR 0107 and `security.md` updated: docs, not a product surface.
- `podEnv`/`mintWorkspaceToken` deprecation for one release, removal the release after: plugin-author contract; effect covered by BR-1, BR-40.
- Pod total limits equal the reservation for run start, resume and setup test Jobs, and with the `setup` init container counted by the init-container max rule; the fake gateway's counting fix ships in step 2: CI/infra facts; effect covered by BR-10, BR-39.
- `secretChangeNeedsValue` contract tests over every mode pair and gateway change: effect covered by BR-17.
- API field naming (`policy` on `SecretPolicyDto`, `PutSecretPolicyRequest`, `ProjectSecretPolicyDto`; `exposedSecrets` only the `RunnerDto` count): effect covered by BR-18, BR-20, BR-21.
- Which PR ships the refused-credential UI (connection parts in step 2, agent parts in step 4): delivery order; effect covered by BR-31, BR-32, BR-33.
- The fake code host's pasted-token method flagged as a person credential: plugin data; lets the local e2e prove BR-25 and BR-34's dev behaviour.
- Smoke script name, broker loopback test file and fail-closed worker test placement: test layout, not business; effect covered by BR-2, BR-3, BR-26, BR-40.

### States

- Run `queued` stays `queued` while the broker is unhealthy (new wait reason `broker_unavailable`) and moves to `starting` by itself once it is healthy. The same wait applies to resumes, crash restarts and setup tests (every pod start needs the broker).
- Run `queued` → `starting` → fails non-retryably, before a pod exists, when: the org setting is Forbidden and the runner has an Exposed secret (error names the variable); the code connection uses a person-credential method in production without opt-in; the agent uses an unverified sign-in file type in production without opt-in (error names both the agent and the sign-in type: "Runs can't use the <agent name> agent's <sign-in type label> sign-in here yet.", the label from the agent plugin's `credentialTypes[].label`). All are refused at pod start, like `ForkChangeRequest` (ADR-0107), so nothing is created.
- A parked run's resume under these refusals: the attempt fails and the run stays parked with the error shown (ADR-0108: a failed attempt restores the parked state).
- Broker outage mid-run: no status change; the agent's calls fail with a connection error and may retry.
- Run end or park: the grant is removed; the old proxy key gets 407. A resume gets a new grant and key.
- Runner secret mode: any → any of Gateway, Setup only, Exposed (Exchanged is not offered). One pure helper in contracts, `secretChangeNeedsValue`, decides for API and UI whether the value is needed again; in it Exposed covers Exposed and Setup only, not Gateway.
  - Without the value: removing a gateway host, removing a method, Exposed → Setup only.
  - With the value: Exposed → Gateway, Setup only → Gateway, Gateway → Setup only, any → Exposed, adding a host, adding a method or clearing methods (allow all), changing the attach shape or its slot name (header name, header prefix, Basic user name, query parameter name).
  - Why: with Gateway, Agent Desk itself sends the value to hosts the editor picks, which it never did for an Exposed secret; under Forbidden an Exposed value reaches no run, so someone who never knew the value must not switch it to Gateway with a host of their choice.

### Limits and validation

- Secret mode: required for every new secret; one of Gateway, Setup only, Exposed. No mode is preselected. Until the mode picker is wired to the API (plan Task 53), the API saves a new secret sent with no mode as Exposed, with the same policy checks as any Exposed secret, so today's secret form keeps working; from then on a mode is required.
- Gateway hosts: 1 to 10; each a lowercase DNS host name with optional `:port`, no scheme, path or wildcard, unique within the entry. A host that resolves to a non-public address is refused when used (ADR-0107 proxy rule: every DNS answer checked against the blocked ranges; `RUN_EGRESS_ALLOW_CIDRS` exceptions apply).
- Gateway attach: one of header (header name, optional prefix), basic (optional Basic user name; the value goes in the password slot), query (parameter name). A closed list.
- Gateway methods: optional; when none are picked, every method is allowed.
- Existing value limits unchanged: 6 characters to 8 KiB, one line, 500 entries / 256 KiB per runner.
- Org setting: Allowed, Owner only, Forbidden; default Allowed for existing and new orgs (no row means Allowed). Under Owner only, only an org owner can add an Exposed secret or switch an existing secret to Exposed; existing Exposed secrets (the upgraded ones included) keep working in runs; replacing an Exposed secret's value needs no owner.
- Operator opt-ins (`RUN_ALLOW_PERSON_TOKENS`, `RUN_ALLOW_UNVERIFIED_SIGNIN`): default off in production; outside production both refusals are off. Both refusals, and `runsRefused` on connect methods, connections and agent credential types, apply only while the broker is on (`RUN_CREDENTIAL_BROKER=on`): with it off, runs use today's path and nothing is refused. A Codex or OpenCode sign-in type counts as verified only when its broker smoke check is green; until then production refuses it unless the operator opts in.

### Edge cases

- Broker down at admission: runs wait with a visible reason and start by themselves. Down mid-run: calls fail, run continues.
- Proxy key used from another pod or after run end: 407. Request for another repo, board or card: sent without a credential.
- Connection credential revoked or deleted mid-run: the host's own error reaches the agent (the broker forwards it); disconnect is still refused while runs are in progress (ADR-0105).
- Token rotation (GitHub App, 1 h): the broker uses the current token; the agent sees no change.
- Duplicate runner: copies each secret's mode, hosts, attach and methods with the value, server-side as today. A non-owner duplicating an Exposed secret under Owner only is allowed (it is not a new Exposed decision).
- Duplicate runner with an Exposed secret while the org setting is Forbidden: copied as-is (every mode, Exposed included, with its value); the API does not refuse it (201); the copy shows the Forbidden banner and row markers like the original, and its runs fail at start naming the variable. A duplicate is not a new Exposed decision; the run-start refusal is the guard, and no value reaches any pod.
- Setup test under Forbidden: refused when its script names an Exposed secret (a setup test only receives the secrets its script names, ADR-0107).
- Setup test with a Gateway secret: the test does not get it; when its script names one, the setup-test log lists the names (never values) that are not set there, since a run would set a placeholder.
- Setting changed to Forbidden while runs are live: only pods created after the change are affected (ADR-0107: a save reaches only pods created after it).
- Two runs on the same repo at once: separate grants, keys and CAs; neither can use the other's.
- Org suspended: runs cancel (ADR-0103); grants are removed with them.
- Personal-token connection in production without opt-in: still connects, takes tickets and posts its comments host-side; only run start fails.
- Saved personal-token connection or unverified sign-in agent created before the upgrade: row marked "Runs can't use this"; nothing is deleted.
- Operator turns the opt-in on later: forms enable the method, the row marker goes away, runs start (marker and form state are read from this deployment's refusal).
- A direct API call that saves a personal-token connection in production is not blocked at save; the run-start check is the guard.
- Admin (not owner) under Owner only replaces an Exposed secret's value: allowed. The same admin switching Gateway → Exposed: refused with a field error.
- Org owner changes the setting Allowed → Owner only: existing Exposed secrets and runs are untouched.
- A plugin without `podAccess` after step 2: the run still starts, with no access to that plugin's hosts (as a Jira-board run today).
- A connection with no recorded connect method: checked with the plugin's `confirmMethod` against its non-person methods and refused if none confirms; the message says to reconnect.

### Tenancy and permission

- Each grant covers one run (or setup test) of one org and project; broker requests are checked only against that run's grant.
- Secret mode and gateway details: read with `setup:read`, write with `secret:update`, project level (ADR-0107 Access). Exposed under Owner only: adding one or switching one to Exposed needs org-level `secret-policy:update` (owner); value replacement needs only `secret:update`.
- Org setting: read with `secret-policy:read` (org level; seeded to owner and admin), not with `org:update`; write with `secret-policy:update` (org level; owner only). Project editors see the applicable policy through the project secret-policy read (`setup:read`). Members and viewers hold neither and never see it. Granted only in `packages/contracts/src/access.ts` plus migration `0089` (role templates), with ADR-0104 updated.
- Project policy read (`GET /api/projects/:projectId/secret-policy`): `setup:read`, project level; answers for the caller.
- Recorded secret names and modes per run: stored on the run row only; returned by no API and shown on no screen, so nobody sees them.
- Refusal markers on connection and agent rows and forms: seen by whoever can see those rows today; they carry no provider names and are read from manifest and capability data.
- Routes come from the run's stored repository, ticket and board ids, never from ticket or repo text (AGENTS.md rule 6).

### Lifecycle, compatibility and side effects

- Grant: created at each pod start, removed at run end, park, cancel and pod deletion; orphans removed by reconcile. Not user-visible.
- Secret mode and gateway config: created with the secret, changed by edit, deleted with it; audited as today's runner secret rows ("updated a secret on runner <name>"), never a value.
- Org setting change: org audit entry `org.updated`, "updated the organization settings" (`apps/web/src/features/audit/describeAction.ts`).
- Per-run record of secret names and modes received, never values: written on the run row at each pod start (union across resumes); kept with the run; not shown or returned. Setup tests get no record.
- Grant values: copies of only the values the routes swap in, in a per-pod grant Secret in a broker-only namespace; removed with the run.
- Existing runner secrets become Exposed; runs work as before. Existing orgs: setting Allowed, so nothing changes until an owner tightens it.
- Board variables (`TRELLO_API_KEY`, `TRELLO_TOKEN`) become placeholders; code-side runs no longer get them. This changes today's behaviour (ADR-0107: every run of a project with a board connection gets the board variables).
- Rollout of the refused-credential UI: the refused person-token method on the connect form and the "Runs can't use this" connection marker ship in step 2, with the person-token run-start refusal; the refused sign-in type on the agent credential form and the agent marker ship in step 4, with the sign-in refusal. No step warns about a refusal that does not exist yet. The secret mode UI (the "How runs get it" group on the secret form, the row mode labels and "Turned off" marker, the reworded secrets paragraph and the Forbidden banner) ships in step 3 with secret modes in the API: in steps 1 and 2 the promoted `EnvEntryList` and `DeskSetupEnvironment` show today's secret form and paragraph while no `secretPolicy` is passed, and only the secret row button's new name "Edit <name>" is live from step 1.
- The fake code host's existing pasted-token method ("Pasted token") counts as a person credential from step 2, so local and dev deployments can exercise BR-25 and BR-34 without a real provider; in dev (not production) it still runs, like any person token.
- Personal-token connections (GitHub and GitLab "Personal access token"): after step 2, in production without opt-in, they keep connecting and taking tickets but their runs fail at start, and their rows say "Runs can't use this". GitLab service-account/project tokens and the GitHub App keep running.
- Codex/OpenCode sign-in files: refused in production per CLI until its broker smoke check is green, unless the operator opts in; saved agents marked "Runs can't use this" while refused.
- `RUN_CREDENTIAL_PROXY` and the sidecar go away; the model key moves to the broker.
- Plugins without `podAccess` (out-of-tree ones included): step 1 keeps today's path for them; from the step 2 merge they still load for one release, but no `podEnv` output and no workspace token reaches a run pod; the deprecated SDK parts are removed the release after (a later change, not in this plan).
- Moving an existing (upgraded) Exposed secret to Gateway needs the value entered once.
- Delivery as five sub-issues (human call, Dec 21 2026): the four steps ship as five sub-issues of #595. Each merges to main on its own and keeps main working, and an issue may take more than one PR of about 5,000 changed lines. Until issue 3 (the cutover), `RUN_CREDENTIAL_BROKER` defaults to `off`. With it off, every run start, resume and setup test uses today's path (no grant, no broker proxy, no run CA, the #593 sidecar kept), the person-token and sign-in refusals do not apply, and `runsRefused` is false. Local dev and local e2e set it `on` in `.env.example`, so the broker path is exercised before the cutover.
  1. Broker foundation and hidden screens (plan Tasks 74, 1 to 10, 20, 21, 75): the contract, the broker library and entrypoint, and the promoted stories. Nothing calls the broker, and the new screens sit behind props no route passes.
  2. Pods and providers through the broker, behind the switch (Tasks 11 to 19, 22 to 28, 35, 37 to 39, 73): grants, the health wait, GitHub, GitLab and Trello `podAccess`, the refused-method UI, the CI smoke check and local e2e with the broker on. Needs issue 1. With the switch off, pods are built as today.
  3. Cutover (Tasks 29 to 34, 40, 41): the agents' `podAccess`, fail closed without `podAccess`, the personal-token refusal, the sidecar removed and pod limits equal to the reservation. `RUN_CREDENTIAL_BROKER` defaults to `on` and `off` is refused in production. Needs issue 2. It is the only merge that changes production, so the broker Deployment, its service account and `BROKER_NAMESPACE` go out before it.
  4. Secret modes (Tasks 42 to 60): Tasks 42 to 45 can merge before issue 3, and the rest needs issue 3. Existing secrets stay Exposed, the policy stays Allowed, and the mode picker stays hidden until Task 53.
  5. Codex and OpenCode sign-in files (Tasks 61 to 67, 69 to 72): needs issues 3 and 4 (Task 66 needs Task 50).
- What a user sees: a new queued wait reason while the broker is unhealthy (Runs list and run detail); new start-failure errors (Forbidden exposed secret naming the variable, personal-token connection refused naming the connection, sign-in type refused naming the agent and the type: "Runs can't use the <agent name> agent's <sign-in type label> sign-in here yet."); ticket finish comment as today for a failed run; refused methods disabled in the connect and agent forms and "Runs can't use this" on saved rows (production without opt-in only); agent tools' requests that no route covers go out without a credential (the host answers them), and get 407 after run end. No new ticket comments or notifications.

### Out of scope

- Exchanged mode ("later" in the broker comment).
- Egress allow-list on the broker ("the natural follow-up").
- Catching a host that echoes only part of a value (an open risk, not fixed).
- The per-run gateway sidecar and per-tool base URL rewrites (rejected in the broker comment).
- Removing the deprecated `podEnv` and pod `mintWorkspaceToken` (the release after this one).

## Architecture

Confirmed by the human at planning time.

### Overview

```mermaid
flowchart LR
    subgraph WEB["apps/web"]
      UI["Environment tab, org General,<br/>connect/agent forms, run wait note"]
    end
    subgraph API["apps/api"]
      SP["setup, runners, orgs,<br/>connections, plugins modules"]
    end
    subgraph WORKER["apps/worker"]
      ACT["run / setup-test activities<br/>grant compile, refusals,<br/>token + sign-in refresh"]
      WF["run / setup-test workflows<br/>checkBrokerHealth wait"]
    end
    subgraph PLATFORM["Platform namespace"]
      B["Credential broker<br/>(worker image, broker entrypoint,<br/>packages/core/src/broker)"]
    end
    subgraph BNS["BROKER_NAMESPACE"]
      GS[("Grant Secrets<br/>org-{orgId}-grant-{runId}")]
    end
    subgraph RUNS["Runs namespace"]
      POD["Run pod: one agent container<br/>(+ setup init container, step 3)<br/>placeholders, HTTPS_PROXY with key,<br/>run CA cert"]
    end
    PG[("Postgres<br/>project_env_vars, org_secret_policies,<br/>runs.delivered_secrets")]
    UI -->|"contracts api"| SP
    SP --> PG
    WF --> ACT
    ACT -->|"health check"| B
    ACT -->|"write / rotate / remove grant"| GS
    ACT -->|"run Secret + Job"| POD
    GS -->|"get Secrets"| B
    POD -->|"all HTTPS, proxy key"| B
    B -->|"credential added"| HOSTS["Code host, board API, model API,<br/>gateway-mode hosts"]
    B -.->|"tunnel, nothing added"| OTHER["Any other public host"]
    classDef new fill:#e6f4ea,stroke:#2e7d32;
    classDef changed fill:#fff4e5,stroke:#b26a00;
    class B,GS new;
    class UI,SP,ACT,WF,POD,PG changed;
```

- `packages/contracts`: `SecretMode`, `GatewaySpec`, `secretChangeNeedsValue`, secret-policy schemas, `RunnerDto.exposedSecrets`, `runsRefused` flags, wait reason `broker_unavailable`, new permissions and `routeAccess` entries.
- `packages/plugin-sdk`: `podAccess` as plain-data Zod schemas (`pod-access.ts`), `personCredential` on connect methods, `signInFile` and `brokerVerified` on agent credential types; providers implement it in `plugins/<provider>/src/pod-access.ts`.
- `packages/core/src/broker/`: framework-free broker domain code (grant schema, route match, swap, scrub, CA, grant store, pod directory, proxy server); coverage-gated. `providers/host.ts` validates and collects `podAccess`. `kube/job-spec.ts` builds the one-container pod; `kube/network-policy.ts` adds the broker egress rule and the broker ingress policy (`buildBrokerNetworkPolicy`).
- `packages/db`: migrations `0088` to `0091`.
- `apps/worker`: the broker process is a second entrypoint of the worker app and image (`src/broker-main.ts`, script `broker`), deployed as its own Deployment with its own service account; it imports only `core` and `contracts`. Grant creation, rotation and removal are worker activities. No new app, workspace package or image.
- `apps/api`: secret modes, org policy, project policy read, refused-credential flags, after `contracts`.
- `apps/web`: screens and components in `## UI and Storybook`.
- `images/runner`: trusts the run CA and points tools at the broker; `agents/credential-proxy.mjs` is deleted in step 2.

Broker request handling:

- Connection refused: on the proxy port the broker keeps a connection only when its source address belongs to a live pod in `RUNS_NAMESPACE` that carries the sandbox label `app.kubernetes.io/managed-by: agentdesk`. It looks this up in its existing per-replica pod directory, with the same lookup and the same handling of a pod not yet seen as the per-request source-pod check, so the broker needs no new RBAC. Any other connection is closed before the broker reads or answers a byte: no CONNECT, no tunnel, no TLS; one log line with reason `not_run_pod`. The per-request proxy key and run check (407) still runs after this. The health port (`BROKER_HEALTH_PORT`) serves only the health answer, never a proxied request, so the worker's `checkBrokerHealth` can still reach it. With `KUBE_MODE=fake` this check is skipped along with the source-pod check; fake mode is already refused in production. Built in step 1.
- Request refused: 407 (no live grant, key mismatch or wrong source pod), 400 (`Upgrade`), 502 with fixed text (upstream blocked address or failure). A request on a declared host that no route covers is sent without a credential (placeholders removed from headers and query pairs, raw path forwarded, response streamed back unscrubbed). Undeclared hosts: plain CONNECT tunnel, nothing added, after the blocked-range check (the broker never becomes a path to private addresses; ADR 0107 Network); `RUN_EGRESS_ALLOW_CIDRS` applies.
- Identity: proxy key of 32 random bytes, compared by SHA-256 hash in constant time; useless off the run's own pod (the source IP must map to a live pod with the matching run or setup-test label, from a per-replica pod watch).
- TLS for declared hosts is ended with the run's own CA; the pod trusts only its own run's CA certificate.
- Swap: only into the route's slot (named header, Basic password, named query parameter), and only when that slot holds the exact placeholder. A placeholder anywhere else (a comment body) is sent as-is.
- Scrub: on swapped requests, response headers and body in raw, Basic base64, percent-encoded and JSON-escaped forms, across chunk boundaries (keeping a tail of the longest form's length minus 1 byte); `accept-encoding: identity` sent, gzip/deflate/br decoded if a host compresses anyway; `Upgrade` refused on swapped requests. Streams with backpressure and never buffers a whole body.
- Values: never logged, cached to disk or returned; read per grant with a 10 s in-memory cache, so a rotated token or removed grant takes effect within 10 s; pod deletion is seen at once by the pod watch.
- Logs: one structured line per request: orgId, runId or setupTestId, host, method, matched route index or refusal reason or `unmatched` (`path`, `method`, `route`), status, bytes; never the query, headers, body or any value. OTel spans through the existing tracing setup.
- Answer routes (step 4): after the usual 407 checks, TLS end and match, a request that matches an answer route has its body read and dropped (bounded to 64 KiB; it holds only the placeholder refresh token), gets the stored answer, and opens no upstream connection; the usual log line names the route index.
- Route hosts: a route host without a port matches port 443 only; one with a port matches only that port.
- Upstream: the broker always goes upstream over verified TLS, in fake mode or any other; `proxy-server.ts` has no plaintext-upstream branch. `createBrokerProxy` gains `upstreamCa?: readonly string[]`, added to Node's bundled roots and never replacing them; the unit tests' upstream doubles use it, and `broker-main.ts` sets it only for the dev fake hosts (Dev fake hosts below).
- Scale: stateless replicas (2+ across zones with a disruption budget); per-replica pod watch and grant cache; bandwidth (git packs, tunnels) is the sizing input. Each request is checked only against its own grant.

Worker:

- One grant per pod start (fresh start, resume, restart), written in `createRunSecretAndJob` before `ensureJob`, same name each time, a new proxy key and CA for each pod (the old pod is gone, ADR 0108). Idempotent: create-or-replace. Setup-test activities do the same with the setup-test grant.
- Grant contents are compiled in the activity from the `podAccess` of the code part, the board part (only when the run's ticket is a board card), the agent runtime, and gateway-mode runner secrets; values never leave the activity. Route paths are filled only from the run's stored `repoPath`, `ticketRef`, `boardPath`.
- From step 2, `createRunSecretAndJob` and the setup-test activity put no `podEnv` output and no minted workspace token into the run Secret or pod env; the minted token goes only into the grant. Until step 2 merges (step 1 only), a provider without `podAccess` keeps today's path.
- Run-start refusals, before any Secret, grant or Job, as non-retryable `ApplicationFailure` (like `ForkChangeRequest`, ADR 0107): (a) org policy `forbidden` and the runner has an Exposed secret (message names the variables); (b) production, the broker on, `RUN_ALLOW_PERSON_TOKENS` not true, and the code connection's recorded method is `personCredential`; a connection with no recorded method is checked with the plugin's `confirmMethod` against its non-person methods and refused if none confirms (message says to reconnect); (c) production, the broker on, the agent's credential type is a sign-in file whose `brokerVerified` is false and `RUN_ALLOW_UNVERIFIED_SIGNIN` not true; its message is "Runs can't use the <agent name> agent's <sign-in type label> sign-in here yet.", the label from the agent plugin's `credentialTypes[].label` (plugin data, no provider names in core). The same checks run for resumes (the attempt fails, the run stays parked) and setup tests (a setup test's Exposed refusal only when its script names that secret).
- `refreshWorkspaceToken` writes the new token into the grant Secret instead of the run Secret, with the same timing rules (`token-refresh.ts`); the pod's token file holds only the placeholder.
- `deleteJob` and `ensureJobGone` delete the grant with the run Secret; `reconcile.activity.ts` deletes orphan grants (no live run or setup test), like orphan run Secrets.
- `redactionList` reads the real values from the grant (the run Secret now holds placeholders), so redaction keeps covering real values.
- Broker health: new activity `checkBrokerHealth` (HTTP GET to `BROKER_HEALTH_URL`, 2 s timeout, no retries inside). The run workflow and setup-test workflow call it before `requestSlot`; while unhealthy they set wait reason `broker_unavailable` and re-check on a 30 s Temporal timer, so the run waits queued and holds no lease. The gate workflow stays IO-free (ADR 0109; determinism). Guarded by `patched()` for in-flight workflows, with a replay test.
- Step 4 sign-in refresh: a per-run timer like token-refresh calls `refreshAgentSignIn`; the activity re-reads the agent Secret, refreshes only when the stored access token is near expiry, and writes back with optimistic concurrency (resourceVersion, new `SecretStore.replaceIfVersion`) so two runs of one agent never both rotate a refresh token (the loser re-reads), then updates the grant. The pod's sign-in file holds a placeholder and no refresh token (env entry with a template); a CLI's own refresh attempt is answered with a placeholder by the plugin's answer route (Provider adapters). The expiry comes from `AgentRuntime.signInExpiresAt` and the new file from `AgentRuntime.refreshSignIn` (Provider adapters). The next run of the timer follows token-refresh's timing (`nextRefreshDelaySeconds`). On `reauth`, the stored file and the grant stay as they are, the timer stops, and the worker logs one structured warning that names the agent plugin id and holds no value. The run goes on until the access token expires.
- Failure half way: a grant written but Job create failing is replaced by the next attempt or removed by `ensureJobGone`/reconcile; a Job without a grant fails closed (407 on every call).

Runner and Kubernetes:

- `job-spec.ts`: `credentialProxyContainer`, `CREDENTIAL_PROXY_*` and the `credentialProxy` input are removed (step 2), so a run pod has one container and summed limits equal `runPodReservation` (ADR 0109; closes the infra finding). Pod env: `HTTPS_PROXY`/`https_proxy` via `secretKeyRef` (they carry the proxy key; security.md §1 forbids a secret in a literal Job env); `NO_PROXY` empty except loopback; placeholders as literal env values; the run CA cert mounted read-only from the run Secret key `broker-ca` (mode 0444). The workspace token file stays mounted but holds the placeholder, so `git-credential-agentdesk`, `bin/gh` and `bin/agentdesk-tool` need no change.
- Runner `entrypoint.sh`: builds a CA bundle (system bundle + run CA) under `/run/agentdesk` and exports `SSL_CERT_FILE`, `GIT_SSL_CAINFO`, `CURL_CA_BUNDLE`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`; fixed paths, no untrusted text.
- `fake-gateway.ts` counts every container's limits, native sidecars included, and init containers by the init-container max rule (effective = max(largest init, sum of app containers)), like a ResourceQuota. This fix and the tests that fail first land in the step 2 PR with the sidecar removal, not in step 1.
- Infra acceptance check: pod total limits equal `runPodReservation` for every Job `podJob` builds: run start, resume and setup test (step 2). Step 3 runs the same checks again with the `setup` init container counted by the init-container max rule.
- Step 3 setup-only mode: a `setup` init container (same image, `RUN_PHASE=prepare`: clone, plugins, tools, setup script) runs before the `agent` container (`RUN_PHASE=agent`) on fresh starts; Setup only secrets are `secretKeyRef` only in `setup`. Both containers get the same resources (pod effective limit = max(init, sum(app)) = reservation). `KubeGateway.streamLogs` gains a container argument so the follower reads `setup` then `agent`. Resume pods have no `setup` container.
- Setup-test pods use the broker path too (grant subject `setup-test`), since all sandbox Jobs are built by the one `podJob` function (ADR 0107).
- `network-policy.ts`: one egress rule to the broker pods (namespace + pod selector from config, proxy port). Direct public egress stays.
- Broker ingress policy (step 1): `network-policy.ts` gains `buildBrokerNetworkPolicy`, and `applyRunNetworkPolicy` creates or replaces `agentdesk-broker` in the broker pods' namespace (namespace and labels from `BROKER_POD_SELECTOR`) at worker start, next to `agentdesk-run-pods`. The policy selects only the broker pods, with policy type Ingress. It allows the proxy port only from a single peer entry that combines `namespaceSelector` `kubernetes.io/metadata.name: RUNS_NAMESPACE` and `podSelector` `app.kubernetes.io/managed-by: agentdesk` in the same entry, so both must match. It allows the health port from any source, because it carries nothing and the run pods' own egress rule allows only the proxy port. Same `RUN_NETWORK_POLICY` modes as the run pods' policy: under `managed` the worker does not start if it cannot apply either policy; `external` means the operator ships an equivalent one; `off` stays refused in production; fake mode applies neither. `ensureRunNetworkPolicy` takes the policy name from the policy's own metadata (it now hard-codes `RUN_NETWORK_POLICY_NAME` on replace), so one create-or-replace helper serves both policies; `applyRunNetworkPolicy`'s config pick gains `BROKER_POD_SELECTOR`, `BROKER_PROXY_PORT` and `BROKER_HEALTH_PORT`. The worker's start log names both policies. The policy binds only on a CNI that enforces NetworkPolicy; the broker-side `not_run_pod` guard holds on every cluster.

Provider adapters:

- `packages/plugin-sdk/src/pod-access.ts`: `PodAccessSchema = { credentials: { id, value }[], routes: { credentialId, hosts[], methods[], paths[] (templates with {repoPath} {ticketRef} {boardPath} only), attach: header|basic|query }[], env: { name, credentialId, placeholderPrefix? }[] }`. Attach kinds are a closed enum; an unknown kind fails the run before start (`PodAccessInvalid`). Optional `podAccess?(ctx, run)` on `CodePart`, `BoardPart` and `AgentRuntime`; routes keyed by credential id, so a new part kind needs no broker change. Contract minor version bump (`CONTRACT_VERSION` in `packages/plugin-sdk/src/version.ts`, step 1); testkit probe in `testkit/checks.ts`. Core raises `PodAccessInvalidError` (`packages/core/src/providers/errors.ts`) for an invalid `podAccess`; `packages/core/src/index.ts` exports the broker (`export * from './broker'`).
- Step 4 adds two closed, data-only shapes to `PodAccessSchema` for sign-in files; the broker gains no plugin code and no provider names. `CONTRACT_VERSION` gets another additive minor bump in step 4, so steps 1 to 3 carry no unused surface.
  - Substitution rule (shared by both shapes): a template is a string of at most 16 KiB. The only expansion is an exact `{{placeholder:<credentialId>}}` token, where `credentialId` names a credential declared in the same `podAccess`; the token becomes that credential's placeholder. An unknown id fails parse (`PodAccessInvalid`); all other text is copied as-is. A template never expands to a credential value.
  - Env entry with a template: an `env[]` entry is either `{ name, credentialId, placeholderPrefix? }` or `{ name, template }`. The template form carries the sign-in file's content (Codex `$CODEX_HOME/auth.json`; the file OpenCode imports) through today's `AGENT_CREDENTIAL_FILE` and `prepare.sh` path. Its value goes into the run Secret and reaches the pod by `secretKeyRef`, not as a literal env value, because a template may carry the plugin's non-credential account fields. The plugin builds the template from the stored file and never copies the refresh token into any credential value or template; the plugin's `pod-access.test.ts` asserts that neither contains the stored refresh token.
  - Route with an answer: a route is either `{ credentialId, hosts, methods, paths, attach }` or `{ hosts, methods, paths, answer: { status: 200..299, contentType: 'application/json', body: <template> } }`. An answer route needs at least one method and exact paths (no `/**`); an answer route that overlaps a swap route on the same host, method and path is refused (`PodAccessInvalid`). Each agent plugin declares its CLI's token endpoint this way, as plugin data in `plugins/<agent>/src/pod-access.ts`: for Codex, POST on the OpenAI sign-in host's token path; for OpenCode, its provider's token endpoint. The body returns the access-token placeholder and plugin-chosen non-credential fields, so the CLI keeps the same placeholder after it refreshes. The Codex and OpenCode `adapter.ts` change with it.
  - Where it is built: `compileGrant` (`packages/core/src/broker/grant.ts`) expands every template at compile time and asserts that no compiled template contains any credential value; `CompiledRoute` gains `answer?`, which holds placeholders only; `matchRequest` (`route-match.ts`) returns `{ kind: 'answer' }`; `proxy-server.ts` serves it (see Broker request handling).
- From the step 2 merge, plugins without `podAccess` fail closed, built-in or not: the worker leaves `podEnv` uncalled for the pod and logs one structured warning per run naming the plugin id (no values), rather than failing the run. `podEnv` and pod use of `mintWorkspaceToken` stay in the plugin SDK marked `@deprecated` for one release only, so out-of-tree plugins still load.
- Fail-closed tests: the cases where a plugin part with `podEnv` and no `podAccess` puts none of that output, and no workspace token, into the run Secret or the pod env go in the existing `apps/worker/test/run.activities.int.test.ts` (run start, resume) and `apps/worker/test/setup-test.activities.int.test.ts` (setup-test Job), plus a host-level unit case in `packages/core/test/providers/host.test.ts`; no new test file (reaching `podEnv` and the workspace-token mint goes through run start, which reads rows through `withOrg` and needs Postgres, and a plain `.test.ts` needing Docker would fail the test-split lint).
- New-plugin proof (step 1): a test-only plugin, defined inside the test like the fail-closed test plugin and never registered in the dev stack, whose `podAccess` declares its own loopback host, one credential and each attach kind (header, basic, query). Two cases: (a) `packages/core/test/broker/proxy-server.test.ts`: the grant compiled from that plugin's `podAccess` swaps its value into the named slot for its host and path, sends another path or method without a credential, and leaves the placeholder untouched elsewhere; (b) `apps/worker/test/run.activities.int.test.ts`: run start compiles that plugin's routes into the grant, and the run Secret and pod env hold only placeholders under the env names the plugin declared.
- Broker import boundary (step 1): `scripts/check-plugin-boundaries.ts` (with its test `scripts/check-plugin-boundaries.test.ts`) also fails when a file under `packages/core/src/broker/` imports any `@agentdesk/plugin-*` package other than `@agentdesk/plugin-sdk`.
- Built-in GitHub, GitLab, Trello and fake-scm (code + fake board) ship `podAccess` in steps 1-2; Claude, Codex, OpenCode in step 2 (API keys/tokens) and step 4 (sign-in files). Jira has no pod access today and gets none.
- `AgentRuntime.credentialProxy` and `AgentCredentialProxy` are replaced by `podAccess` (step 2); `credentialEnv` stays for the env name.
- `ConnectMethodSchema` (both kinds) gains optional `personCredential?: boolean`. GitHub `token` and GitLab `pat` set it; GitHub `app` and GitLab `bot` do not. The fake SCM plugin's existing code `token` method ("Pasted token", the fake counterpart of GitHub's `token`) sets it in step 2, so the local e2e and worker int tests prove BR-34 with a real person-credential method and no new connect code. Not `stored: true` from `mintWorkspaceToken`, and no provider names in core.
- `AgentCapabilitiesSchema.credentialTypes[]` gains optional `signInFile?: boolean` and `brokerVerified?: boolean`. Codex and OpenCode `auth_json` set `signInFile: true`; each sets `brokerVerified: true` only in the PR where its CLI refresh check in the images-job smoke is green (step 4). Production refuses `signInFile && !brokerVerified` unless the operator opts in.
- `AgentRuntime` gains two optional methods in step 4. They are the agent counterpart of `ConnectPart.credentialExpiresAt` and `refreshCredential`.
  - `signInExpiresAt?(i: { type: AgentCredentialType; value: string }): string | null` reads, with no network call, when the stored sign-in file's access token expires. It returns an ISO time, or null when it is unknown.
  - `refreshSignIn?(i: { type: AgentCredentialType; value: string }): Promise<{ value: string; expiresAt: string | null }>` calls the vendor's token endpoint through `deps.fetch` with the stored refresh token and returns the whole new stored file. It throws the plugin error `reauth` when the vendor refuses the refresh token. It never puts a value in an error or a log line.
  - The Codex and OpenCode `adapter.ts` implement both for `auth_json`. The vendor host, path and file format stay in the plugin.
  - The testkit probe fails an agent package if a credential type sets `signInFile: true` and the runtime lacks either method.
  - `refreshAgentSignIn` reaches them through the agent's runtime, resolved the way run start resolves it, so core and the worker name no provider. A runtime without them gets no refresh timer.
- Provider code (hosts, paths such as `/{repoPath}.git/git-receive-pack`, Trello `key`/`token` query params) stays in `plugins/<provider>/src/pod-access.ts`; core, tables and routes stay provider-agnostic. Every provider has its fake counterpart.

Secrets:

- Grant Secret `org-{orgId}-grant-{runId}` (setup test: `org-{orgId}-grant-setup-{setupTestId}`) in `BROKER_NAMESPACE`, holding the compiled routes JSON, only the credential values the routes swap in (including the minted workspace token and gateway-mode runner secrets), the run CA key + cert, and the SHA-256 of the proxy key. The worker writes them. The broker's service account can get Secrets only in `BROKER_NAMESPACE`; it never sees code-host App private keys or login client secrets. Names come from ids only, with orgId in the name. ADR 0107 records copies as a deliberate change from the broker comment's "references".
- The run Secret `run-{runId}` holds placeholders, the proxy URL with key, the CA cert, the repo URL, and only `exposed` runner secrets (plus `setup_only` ones, referenced only by the `setup` container); nothing long-lived reaches the agent container except Exposed secrets.
- Run CA and leaf certs: ECDSA P-256; the CA valid for the run's maximum life plus a margin (from an injected Clock), leaves short-lived; generated with `@peculiar/x509` in `packages/core/src/broker/ca.ts`. The CA is created by the worker activity when it writes the grant (so its key lives only in the grant Secret); leaves are minted by the broker per host, in memory.
- Placeholders: `<placeholderPrefix or empty>agentdesk-placeholder-<32 lowercase hex from 16 random bytes>`, made by `newPlaceholder`, never derived from the value. Unique per credential within a grant; the same while a token is refreshed within one pod (rotation changes the value in the grant, never the placeholder); new at every pod start (fresh start, resume, restart). A placeholder is not a secret: placeholders appear as literal env values.

Dev fake hosts (step 1; local dev and local e2e only):

- Where they run: `apps/api/src/dev/fake-hosts.ts` starts two `node:https` listeners from `apps/api/src/main.ts`, only when `devRoutesEnabled(config)` holds (not production, a fake plugin listed). They bind 127.0.0.1 and ::1 only, and also drop any connection whose socket address fails `isLoopbackAddress`. `localhost:${FAKE_HOSTS_PORT}` (default 3443) is the fake code host and the fake board, one origin under the path prefixes `/scm/` and `/board/`. `localhost:${FAKE_GATEWAY_HOST_PORT}` (default 3444) is the credential-checking Gateway host for BR-15: it answers 200 only when `Authorization` holds the real value of the Gateway secret, and 401 otherwise.
- Handlers: plain functions over `FakeStore` in `plugins/fake-scm/src/dev.ts` (store-backed: repo info and push recording, change request create, card and comments read, comment post, and the echo endpoints). Each checks the credential itself: 401 unless the real value is in its slot. They are not Nest routes, so nothing is added under `/dev` on the API port and the session guard is unchanged. `apps/api/src/dev/fake.controller.ts` keeps only the read-back controls the e2e helpers use, behind the session like the other `/dev/fake` routes: pushed branches and posted comments.
- Certificates: at API start, before listen, `fake-hosts.ts` makes a dev CA with `createRunCa`, valid 30 days, written to `${FAKE_STATE_DIR}/dev-hosts/ca.crt` and `ca.key` (0600), reusing an existing one unless it is within a day of expiry. It mints the `localhost` leaf in memory with `issueLeaf` and re-mints it before it expires; the leaf is issued for the host name, and the port is never part of a SAN. Only Node builtins and the approved `@peculiar/x509` (through `ca.ts`) are used: no new dependency, process or image.
- Broker trust: `broker-main.ts` sets `upstreamCa` only with `KUBE_MODE=fake`, from `${FAKE_STATE_DIR}/dev-hosts/ca.crt` (resolved as `FAKE_STATE_DIR` is); with no file present it adds nothing. There is no config key for it, and fake mode is already refused in production. The `broker` process in `process-compose.yaml` and `docker-compose.yml` has `depends_on: api` (healthy), so the CA exists before the broker reads it.
- Legs: the pod-to-broker leg is exactly production (CONNECT, `Proxy-Authorization`, TLS ended with a leaf from the run's own CA, route match, slot swap and scrub); the broker-to-host leg is a verified TLS connection, as in production.
- Hosts and egress: the fake SCM and fake board `podAccess` declare the host `localhost:${FAKE_HOSTS_PORT}`. `.env.example` sets `RUN_EGRESS_ALLOW_CIDRS=127.0.0.0/8,::1/128`, so the broker's blocked-range check passes for the dev hosts.
- The one known difference from a real pod: the fake pod's `--fake-broker-calls` always use `HTTPS_PROXY`, even though `localhost` is in `NO_PROXY`. It is the test seam for what an agent tool does on a public host. The tunnel to an undeclared host stays proved by `proxy-server.test.ts`: a tunnelled local host would need the fake pod to trust the dev CA, which no real pod does.

### Data model

Migration: `0088_secret_modes.sql`, `0089_org_secret_policies.sql`, `0090_runs_delivered_secrets.sql`, `0091_secret_mode_default.sql` (new migrations; applied migrations untouched). Grants are not in Postgres: they hold the run CA private key and credential values (rule 5).

```mermaid
erDiagram
    organization ||--o| org_secret_policies : "has at most one by org_id, no foreign key (new)"
    organization ||--o{ project_env_vars : "owns"
    runners ||--o{ project_env_vars : "holds entries (mode, gateway added)"
    organization ||--o{ runs : "owns"
    %% new: org_secret_policies; changed: project_env_vars (mode, gateway), runs (delivered_secrets)
```

#### project_env_vars (changed; scope: project)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| mode | text | yes | none | none | added | Check: null for `kind='plain'`; one of `gateway`, `setup_only`, `exposed` for `kind='secret'`. Backfill: every existing `kind='secret'` row → `exposed`. |
| gateway | jsonb | yes | none | none | added | Check: non-null iff `mode='gateway'`; `GatewaySpec` shape validated by Zod at the API edge. |

RLS: unchanged (the table already has `org_id` and `orgPolicy()`). No index needed.

#### org_secret_policies (new; scope: org)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| org_id | uuid | no | none | primary key; no foreign key (organization.id is text; same as org_plugin_settings) | added | One row per org. |
| exposed_secrets | text | no | none | none | added | Check in (`allowed`, `owner_only`, `forbidden`). Mapped to the API field `policy` in the service; the column keeps this name. |
| updated_at | timestamptz | no | none | none | added | |
| updated_by | text | yes | none | none | added | |

RLS: enable + force + `orgPolicy()`. No row means `allowed`. Its own table, not a column on better-auth's `organization` (the auth schema is better-auth's; `org_plugin_settings` is the existing pattern). The same migration seeds `secret-policy:read` and `secret-policy:update` into role templates (owner both, admin read), as `0026_seed_role_templates.sql` does. Two-org leak test.

#### runs (changed; scope: project)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| delivered_secrets | jsonb | yes | none | none | added | Array of `{name, mode}`, never values; written by `createRunSecretAndJob` under `withOrg` at each pod start (union across resumes); null on existing runs. In no API response. A column, not `run_events` (whose writers are restricted, architecture.md §6). |

RLS: unchanged.

### API

| Method | Path | Who may call it | Request | Response | Contract |
| ------ | ---- | --------------- | ------- | -------- | -------- |
| GET | `/api/runners/:runnerId/env` and alias `/api/projects/:projectId/env` (changed) | `setup:read`, project | existing | page of `EnvEntryDto`, now with `mode` (null for plain) and `gateway` (null unless gateway) per entry | `schemas/env.ts` `EnvEntryDto` |
| POST | `/api/runners/:runnerId/env-secrets` and alias `/api/projects/:projectId/env-secrets` (changed) | `secret:update`, project; Exposed also needs the org policy check | `CreateEnvSecretRequest { name, value, mode, gateway? }` (`gateway` required iff `mode = gateway`) | 201 `EnvEntryDto`; 409 problem, pointer `/mode`, when the org policy refuses Exposed (`forbidden`, or `owner_only` and the caller lacks org-level `secret-policy:update`), never a value | `schemas/env.ts` |
| PUT | `/api/runners/:runnerId/env-secrets/:name` and alias (changed) | `secret:update`, project; switching to Exposed also needs the org policy check | `UpdateEnvSecretRequest { value?, mode?, gateway? }` | 200 `EnvEntryDto`; 400 pointer `/value` when `secretChangeNeedsValue` says so and `value` is absent; 409 pointer `/mode` as above when switching to Exposed. Replacing only the value of an Exposed secret needs no owner. | `schemas/env.ts` |
| POST | runner duplicate (existing route, changed) | `setup:update` + `secret:update`, project | existing | existing; copies mode and gateway with the value server-side. Under `owner_only` a non-owner may duplicate an Exposed secret; under `forbidden` the duplicate is also copied as-is (every mode, Exposed included, with its value) and returns 201, and its runs fail at start naming the variable like the original's | existing |
| GET | `/api/projects/:projectId/runners`, `/api/runners/:runnerId` (changed) | existing (`setup:read`) | existing | `RunnerDto` gains `exposedSecrets: number` (count of this runner's Exposed secrets, server-side, beside `variables` and `secrets`) | `schemas/runners.ts` |
| GET | `/api/orgs/:orgId/secret-policy` (new) | `secret-policy:read`, org (owner, admin; `org:update` alone gives no read) | none | `SecretPolicyDto { policy, updatedAt, updatedBy }` | new `schemas/secret-policy.ts` |
| PUT | `/api/orgs/:orgId/secret-policy` (new) | `secret-policy:update`, org (owner) | `PutSecretPolicyRequest { policy }` | `SecretPolicyDto`; audit `org.updated` | new `schemas/secret-policy.ts` |
| GET | `/api/projects/:projectId/secret-policy` (new) | `setup:read`, project | none | `ProjectSecretPolicyDto { policy, canAddExposed }` for the caller: `canAddExposed` = (policy `allowed`, or `owner_only` and the caller holds org-level `secret-policy:update`) and the caller holds `secret:update` on the project | new `schemas/secret-policy.ts` |
| GET | `/api/orgs/:orgId/available-plugins`, project available-plugins, connections list (changed) | existing | existing | `ConnectMethodDto` (both kinds) gains `runsRefused: boolean`; `ConnectionDto.method` gains `runsRefused: boolean`; `AgentPluginDto.capabilities.credentialTypes[]` gains `runsRefused: boolean` (step 4). Computed per deployment from the manifest flags and config. | `schemas/providers.ts`, `connections.ts`, `plugins.ts` |

`ExposedSecretPolicy` is the enum `allowed | owner_only | forbidden`. The org setting's field is `policy` everywhere in the API; `exposedSecrets` means only the `RunnerDto` count. `schemas/resources.ts` `WaitReasonSchema` adds `broker_unavailable` (additive). `schemas/runs.ts`: no change. `route-access.ts` gains entries for the three new routes; tenant routes go through `checkTenantAccess`.

`secretChangeNeedsValue(before, after)` is one pure helper exported from `schemas/env.ts`, used by the API (the authority) and the web form. The value is needed again unless the new setting sends it nowhere new: Exposed covers Exposed and Setup only, not Gateway; Setup only covers only Setup only; Gateway covers Gateway with the same attach shape and slot name, a subset of hosts and a subset of methods (absent methods = all). A changed header prefix (`scheme`) counts as a slot change. Hosts are compared normalised, so a change in host order or case alone is not a change.

No webhook, SSE route or terminal change. The broker listens on its own ports (proxy, health), not under `/api`; it authenticates by proxy key + source pod, not by session, and ADR 0107 records it as a non-API transport. No contract for the broker's proxy protocol (not a JSON API).

Naming: every new path follows `docs/conventions/backend.md` §12 (singular one-per-parent documents `secret-policy` under the org and the project; no verbs; the project read is a view of the org document and cannot be written there). The org-admin family `/api/orgs/:orgId/...` is an allowed existing family. The existing paths `/api/runners/:runnerId/env`, `/env-secrets`, `/env-secrets/:name`, their project aliases and the runner duplicate route are kept as they are.

### Folder structure

The step that adds or changes each file is in brackets.

```text
packages/contracts/
└── src/
    ├── access.ts                        # M  secret-policy:read, secret-policy:update (org) [3]
    ├── routes.ts                        # M  three secret-policy routes [3]
    ├── route-access.ts                  # M  entries for the new routes [3]
    ├── index.ts                         # M  exports [3]
    └── schemas/
        ├── resources.ts                 # M  WaitReason broker_unavailable [1]
        ├── providers.ts                 # M  ConnectMethodDto.runsRefused [2]
        ├── connections.ts               # M  ConnectionDto.method.runsRefused [2]
        ├── env.ts                       # M  SecretMode, GatewaySpec, mode/gateway on requests and EnvEntryDto, secretChangeNeedsValue, field-error messages [3]
        ├── env.test.ts                  # M  every mode pair and gateway change [3]
        ├── runners.ts                   # M  RunnerDto.exposedSecrets [3]
        ├── secret-policy.ts             # A  ExposedSecretPolicy, SecretPolicyDto, PutSecretPolicyRequest, ProjectSecretPolicyDto (+ tests) [3]
        └── plugins.ts                   # M  credentialTypes[].runsRefused [4]
```

```text
packages/plugin-sdk/
└── src/
    ├── pod-access.ts                    # A  PodAccessSchema, closed attach kinds [1]; M env entry with a template, route with an answer [4]
    ├── version.ts                       # M  CONTRACT_VERSION minor bump [1]; additive minor bump for the step 4 fields [4]
    ├── plugins.ts                       # M  optional podAccess on parts [1]; podEnv and pod mintWorkspaceToken marked @deprecated [2]
    ├── agent.ts                         # M  podAccess on AgentRuntime [1]; AgentCredentialProxy removed [2]; signInFile, brokerVerified; optional signInExpiresAt and refreshSignIn on AgentRuntime [4]
    ├── index.ts                         # M  exports [1]
    ├── manifest.ts                      # M  ConnectMethodSchema.personCredential [2]
    └── testkit/
        └── checks.ts                    # M  podAccess probe [1]; signInFile needs both refresh methods [4]
```

```text
packages/core/
├── package.json                         # M  @peculiar/x509 (exact pin) [1]
├── src/
│   ├── broker/
│   │   ├── grant.ts                     # A  grant schema [1]; M template expansion in compileGrant, CompiledRoute.answer [4]
│   │   ├── route-match.ts               # A  route and path-template match, route host port rule [1]; M { kind: 'answer' } [4]
│   │   ├── swap.ts                      # A  slot swap [1]
│   │   ├── scrub.ts                     # A  response scrub encoder/decoder [1]
│   │   ├── ca.ts                        # A  per-run CA and leaf certs (@peculiar/x509) [1]
│   │   ├── grant-store.ts               # A  grant Secret read, 10 s cache [1]
│   │   ├── pod-directory.ts             # A  pod watch, source-pod check [1]
│   │   ├── proxy-server.ts              # A  forward proxy, CONNECT, TLS end, streaming, upstreamCa option [1]; M answer routes [4]
│   │   └── index.ts                     # A  exports [1]
│   ├── index.ts                         # M  export * from './broker' [1]
│   ├── providers/
│   │   ├── host.ts                      # M  validate and collect podAccess [1]
│   │   └── errors.ts                    # M  PodAccessInvalidError [1]
│   ├── config.ts                        # M  broker keys, opt-ins, FAKE_HOSTS_PORT, FAKE_GATEWAY_HOST_PORT (+ test) [1]
│   ├── kube/
│   │   ├── job-spec.ts                  # M  broker env, CA mount [1]; sidecar removed [2]; setup init container [3]
│   │   ├── network-policy.ts            # M  broker egress rule, buildBrokerNetworkPolicy, applyRunNetworkPolicy applies both [1]
│   │   ├── fake-pod.mjs                 # M  --fake-broker-calls seam (+ test) [1]; prepare and agent phases [3]
│   │   ├── fake-gateway.ts              # M  count every container, init max rule [2]
│   │   ├── gateway.ts                   # M  streamLogs container argument [3]
│   │   └── real-gateway.ts              # M  streamLogs container argument [3]
│   └── secrets/
│       ├── secret-store.ts              # M  replaceIfVersion [4]
│       └── {kube,memory,file}-secret-store.ts # M  replaceIfVersion [4]
└── test/
    ├── broker/
    │   ├── *.test.ts                    # A  broker unit tests [1]
    │   ├── grant.test.ts                # A  [1]; M substitution rule, unknown id refused, no value in any template [4]
    │   ├── upstream-doubles.ts          # A  loopback upstream doubles, trusted through upstreamCa [1]; M [2]
    │   ├── source-pod-cases.ts          # A  [1]
    │   └── proxy-server.test.ts         # A  plain unit test: real git, git http-backend, curl on loopback, no Docker; not_run_pod guard with an injected pod directory; test-only plugin podAccess swap and refusals [1]; M GitHub and GitLab real git clone and push with the github-scm and gitlab-scm plugins' podAccess, Trello read with real curl and the trello-tracker plugin's podAccess [2]; M answer route returned with zero upstream connections, no value or body in the log [4]
    ├── providers/
    │   └── host.test.ts                 # M  fail-closed host collection without podAccess [2]
    └── kube/
        ├── network-policy.test.ts       # M  broker ingress policy: broker pods only, proxy port from one AND entry, health port open, both applied under managed, apply failure stops start [1]
        ├── fake-gateway-capacity.test.ts # M  every container, init max rule (fail first) [2]; again with init container [3]
        └── job-spec.test.ts             # M  limits = reservation for run start, resume, setup test (fail first) [2]; again with init container [3]
```

```text
packages/db/
├── migrations/
│   ├── 0088_secret_modes.sql            # A  mode, gateway on project_env_vars; backfill exposed [3]
│   ├── 0089_org_secret_policies.sql     # A  table, RLS, role-template seed [3]
│   ├── 0090_runs_delivered_secrets.sql  # A  runs.delivered_secrets [3]
│   ├── 0091_secret_mode_default.sql     # A  a secret inserted without a mode is exposed [3]
│   └── meta/
│       ├── 0088..0091_snapshot.json     # A  [3]
│       └── _journal.json                # M  [3]
├── src/schema/
│   └── app.ts                           # M  new columns and table [3]
└── test/
    ├── migrate.int.test.ts              # M  [3]
    ├── rls.int.test.ts                  # M  org_secret_policies leak test [3]
    ├── applied-migrations.sha256        # M  [3]
    └── tenant-isolation-catalog.int.test.ts # M  [3]
```

```text
apps/worker/
├── package.json                         # M  script broker [1]
├── src/
│   ├── broker-main.ts                   # A  broker entrypoint, fake-mode upstream CA [1]
│   ├── main.ts                          # M  start log for both network policies [1]
│   ├── activities/
│   │   ├── broker-health.activity.ts    # A  checkBrokerHealth [1]
│   │   ├── run.activities.impl.ts       # M  grant write/rotate/remove, refusals [1]; no podEnv or token in run Secret [2]; modes, delivered_secrets [3]
│   │   ├── run.activities.ts            # M  [1]
│   │   ├── setup-test.activities.impl.ts # M  setup-test grant [1]; no podEnv or token in run Secret [2]
│   │   ├── reconcile.activity.ts        # M  orphan grants [1]
│   │   ├── follow-core.ts               # M  reads setup, then agent [3]
│   │   └── agent-signin-refresh.activity.ts # A  refreshAgentSignIn [4]
│   └── workflows/
│       ├── run.workflow.ts              # M  broker health wait, patched() (+ tests, replay) [1]; sign-in refresh timer [4]
│       └── setup-test.workflow.ts       # M  broker health wait (+ tests) [1]
└── test/
    ├── broker-health.activity.test.ts   # A  [1]
    ├── run.workflow.broker-health.test.ts # A  [1]
    ├── agent-signin-refresh.activity.test.ts # A  [4]
    ├── run.workflow.signin-refresh.test.ts # A  [4]
    ├── run.activities.int.test.ts       # M  test-only plugin's routes in the grant, placeholders only in run Secret and pod env [1]; fail-closed cases without podAccess (run start, resume) [2]
    └── setup-test.activities.int.test.ts # M  fail-closed case without podAccess (setup-test Job) [2]
```

```text
apps/api/
├── src/
│   ├── main.ts                          # M  starts the dev fake hosts [1]
│   ├── dev/
│   │   ├── fake-hosts.ts                # A  dev fake hosts over HTTPS, dev CA [1]
│   │   └── fake.controller.ts           # M  read-back controls: pushed branches, posted comments [1]
│   ├── connections/
│   │   └── connections.service.ts       # M  runsRefused [2]
│   ├── plugins/
│   │   └── plugins.service.ts           # M  runsRefused [2]
│   ├── setup/
│   │   ├── project-env.controller.ts    # M  mode, gateway, 400/409 [3]
│   │   ├── project-env.service.ts       # M  [3]
│   │   ├── project-secret-policy.controller.ts # A  GET /api/projects/:projectId/secret-policy [3]
│   │   └── setup.module.ts              # M  [3]
│   ├── runners/
│   │   ├── runners.controller.ts        # M  [3]
│   │   ├── runners.service.ts           # M  exposedSecrets count beside entriesOf [3]
│   │   └── runner-duplicate.ts          # M  copy mode and gateway [3]
│   └── orgs/
│       ├── secret-policy.controller.ts  # A  GET/PUT /api/orgs/:orgId/secret-policy [3]
│       ├── secret-policy.service.ts     # A  [3]
│       └── orgs.module.ts               # M  [3]
└── test/
    └── dev-fake-hosts.test.ts           # A  plain unit test [1]
```

Plus the api int tests for these routes [3], including the Forbidden duplicate case in `apps/api/test/runners.int.test.ts` (201, the Exposed entries kept, a non-zero `exposedSecrets`).

```text
apps/web/
├── e2e/local/
│   ├── run-credential-broker.spec.ts    # A  [1]
│   ├── run-credential-broker-outage.spec.ts # A  [1]
│   ├── run-credential-proxy.spec.ts     # D  [2]
│   ├── rbac-secret-policy.spec.ts       # A  [3]
│   └── run-secret-policy.spec.ts        # A  [3]
└── src/
    ├── app/routes/
    │   ├── o.$org.p.$project.desk.connections.tsx # M  [2]
    │   ├── o.$org.p.$project.desk.runners.tsx # M  [3]
    │   └── o.$org.settings.general.tsx  # M  [3]
    ├── features/
    │   ├── connections/*                # M  [2]
    │   ├── setup-script/
    │   │   ├── mutations.ts             # M  [3]
    │   │   └── queries.ts               # M  [3]
    │   ├── orgs/
    │   │   └── secretPolicy.ts          # A  [3]
    │   └── desk/*                       # M  [4]
    ├── components/
    │   ├── EnvEntryList.tsx (+ stories)  # M  mode group, Gateway fields, row mode label, Forbidden marker [3]
    │   ├── SecretModeFields.tsx (+ stories) # A  mode RadioCards and Gateway sub-fields [3]
    │   ├── SecretModeFields.module.css  # A  [3]
    │   ├── ConnectPane.tsx (+ stories)   # M  refused method disabled with reason [2]
    │   ├── ConnectionRow.tsx (+ stories) # M  "Runs can't use this" marker [2]
    │   ├── ProjectPluginList.tsx        # M  runsRefusedConnectionIds passed to ConnectionRow [2]
    │   ├── AgentPane.tsx (+ stories)     # M  refused sign-in type disabled, saved marker [4]
    │   ├── SecretField.tsx (+ stories)   # M  credentialTypes disabled + reason [4]
    │   └── AgentRow.tsx (+ stories)      # M  "Runs can't use this" marker [4]
    ├── screens/
    │   ├── RunDetail.tsx                # M  broker_unavailable notice copy (BLOCKED map, waitNote) [1]
    │   ├── DeskSetupEnvironment.tsx     # M  secrets paragraph, policy read, Forbidden banner [3]
    │   ├── OrgGeneral.tsx               # M  Runner secrets section [3]
    │   ├── OrgGeneral.module.css        # A  Runner secrets section layout [3]
    │   ├── storyIds.ts                  # M  new screen stories in screenStories [1] [2] [3] [4]
    │   ├── desk.stories.tsx             # M  Environment tab [3]
    │   ├── connections.stories.tsx      # M  "Runs can't use this" connection, refused connect method [2]; Agent tab refused sign-in type [4]
    │   ├── orgSettings.stories.tsx      # M  [3]
    │   ├── runDetail.stories.tsx        # M  broker_unavailable [1]
    │   └── runs.stories.tsx             # M  broker_unavailable [1]
    └── mocks/                           # M  run fixtures [1]; connect-method and connection fixtures with runsRefused [2]; env, runner, secret-policy fixtures, MSW handlers [3]; agent plugin fixtures with runsRefused [4]
        └── msw/handlers.ts              # M  [3]
```

Each web piece ships in the same PR as the contract field that drives it: the person-token refusal UI with `runsRefused` on `ConnectMethodDto` and `ConnectionDto.method` (step 2), the sign-in refusal UI with `runsRefused` on `AgentPluginDto.capabilities.credentialTypes[]` (step 4), the `broker_unavailable` note with its wait reason (step 1). Their stories are listed in `## UI and Storybook` and drawn in `apps/web/design/next-stories/credential-broker`.

```text
plugins/
├── fake-scm/src/
│   ├── config.ts                        # M  FAKE_HOSTS_PORT [1]
│   ├── dev.ts                           # M  dev fake host handlers over the store [1]
│   ├── code.ts                          # M  [1]
│   ├── board.ts                         # M  [1]
│   ├── pod-access.ts                    # A  fake SCM and fake board podAccess, host localhost:${FAKE_HOSTS_PORT} [1]
│   └── manifest.ts                      # M  personCredential on token [2]
├── github-scm/src/
│   ├── pod-access.ts                    # A  (+ tests) [2]
│   └── manifest.ts                      # M  personCredential on token [2]
├── gitlab-scm/src/
│   ├── pod-access.ts                    # A  (+ tests) [2]
│   └── manifest.ts                      # M  personCredential on pat [2]
├── trello-tracker/src/
│   └── pod-access.ts                    # A  (+ tests) [2]
├── claude-agent/src/
│   └── pod-access.ts                    # A  (+ tests) [2]
├── codex-agent/src/
│   ├── pod-access.ts                    # A  (+ tests) [2]; sign-in file template, token endpoint answer route [4]
│   ├── adapter.ts                       # M  signInExpiresAt and refreshSignIn for auth_json [4]
│   └── manifest.ts                      # M  signInFile, brokerVerified [4]
└── opencode-agent/src/
    ├── pod-access.ts                    # A  (+ tests) [2]; sign-in file template, token endpoint answer route [4]
    ├── adapter.ts                       # M  signInExpiresAt and refreshSignIn for auth_json [4]
    └── manifest.ts                      # M  signInFile, brokerVerified [4]
```

The adapter/index files of the six step 2 plugins change to wire `podAccess` [2]; the Codex and OpenCode `adapter.ts` change again in step 4.

```text
images/runner/
├── entrypoint.sh                        # M  CA bundle, CA env vars (+ test) [1]; RUN_PHASE=prepare|agent [3]
├── agents/
│   └── credential-proxy.mjs             # D  [2]
└── test/
    └── credential-proxy.test.ts         # D  [2]
```

```text
./
├── .env.example                         # M  broker keys, opt-ins, FAKE_HOSTS_PORT, FAKE_GATEWAY_HOST_PORT, RUN_EGRESS_ALLOW_CIDRS=127.0.0.0/8,::1/128 [1]
├── coverage-thresholds.json             # M  credential-broker coverage group [1]
├── pnpm-lock.yaml                       # M  @peculiar/x509 [1]
├── process-compose.yaml                 # M  broker process, depends_on api (healthy) [1]
├── docker-compose.yml                   # M  broker process, depends_on api (healthy) [1]
├── scripts/
│   ├── smoke-broker.sh                  # A  images-job broker smoke check, broker in fake mode with the file grant backend, fake-host CA in the shared state dir [1]; git clone + git push and gh pr create / glab mr create with grants from the GitHub and GitLab plugins' podAccess, Trello read [2]; CLI sign-in refresh [4]
│   ├── smoke-broker.test.ts             # A  script test [1]; M [2]; M [4]
│   ├── check-plugin-boundaries.ts       # M  packages/core/src/broker/ imports no @agentdesk/plugin-* but plugin-sdk [1]
│   └── check-plugin-boundaries.test.ts  # M  broker import boundary cases [1]
├── .github/workflows/
│   └── ci.yml                           # M  images job broker smoke step [1]
└── docs/
    ├── adr/
    │   ├── 0107-*.md                    # M  [1] [2] [3]
    │   ├── 0109-*.md                    # M  [1]
    │   ├── 0113-*.md                    # M  [1]
    │   ├── 0105-*.md                    # M  [2]
    │   ├── 0111-*.md                    # M  [2] [4]
    │   └── 0104-*.md                    # M  [3]
    └── conventions/
        └── security.md                  # M  §1, §2, §4 [1]
```

### Third-party libraries

| Library | New or existing | Used for | Approval |
| ------- | --------------- | -------- | -------- |
| `@peculiar/x509` | New, `packages/core` only, exact pinned version | Per-run CA and leaf certificates (ECDSA P-256), only in `packages/core/src/broker/ca.ts`; the step 1 PR lists it and its transitive dependencies for review | approved by the human |
| Node builtins `net`, `http`, `tls`, `crypto`, `zlib` (gzip, deflate, br) | existing | Proxy server, TLS end, hashing, decompression | existing |
| `@kubernetes/client-node` | existing | Grant Secrets and the pod watch | existing |
| `zod` | existing | Grant, `podAccess` and API schemas | existing |
| Guarded transport (`packages/core/src/net/guarded-http.ts`) | existing | Blocked-address checks for upstream DNS | existing |

### Services and integrations

| Service | New or existing | How it is used |
| ------- | --------------- | -------------- |
| Credential broker | New (worker image, `broker` command) | 2+ stateless replicas across zones with a disruption budget, in the platform namespace; deployment manifests are the platform's (ADR 0113: this repo holds none). |
| Kubernetes RBAC | Changed | Worker SA create/update/delete Secrets in `BROKER_NAMESPACE`, and create/update `networkpolicies` in the broker pods' namespace; broker SA get Secrets in `BROKER_NAMESPACE` and get/list/watch pods in `RUNS_NAMESPACE`. Documented in ADR 0113. |
| Code hosts, Trello, model APIs | existing | Now reached through the broker. |
| Temporal | existing | New activities and timers. |
| Postgres | existing | New columns and table. |
| SecretStore | existing | Agent Secret compare-and-swap in step 4. |
| CI `images` job | Changed | A broker smoke step (`scripts/smoke-broker.sh`, next to `scripts/smoke-app-images.sh`) runs the built worker image as broker and the built runner image against loopback fake hosts in containers; glab is fetched by the GitLab plugin's pinned URL and sha256. Grows per step: git + curl (step 1), gh, glab and Trello read (step 2: `git clone` + `git push` and `gh pr create` / `glab mr create` run with grants compiled from the GitHub and GitLab plugins' `podAccess`, not from fake SCM routes; the built runner image's `curl` reads a card through the broker container from a Trello double on the docker network alias `api.trello.com`, grant compiled from the Trello plugin's `podAccess`; `scripts/smoke-broker.test.ts` updated to match), CLI sign-in refresh (step 4). The broker runs there in fake mode with the file grant backend and trusts the fake-host container's CA by the same rule as local dev: the fake-host container writes its CA to the shared state dir. No new action or package; human review on the CI PR. |
| Local dev | Changed | `process-compose.yaml` and `docker-compose.yml` run a `broker` process; with `KUBE_MODE=fake` the pod directory comes from the fake gateway's state and the source-pod check is skipped (all fake pods are 127.0.0.1); fake mode is already refused in production. The `broker` process has `depends_on: api` (healthy); the API serves the dev fake hosts over HTTPS (Architecture › Dev fake hosts). |

### Configuration

| Name | Kind | Added or changed | Where it is set | Default | Used by | Purpose |
| ---- | ---- | ---------------- | --------------- | ------- | ------- | ------- |
| `RUN_CREDENTIAL_BROKER` | env var | added (replaces `RUN_CREDENTIAL_PROXY`, removed in step 2) | `packages/core/src/config.ts`, `.env.example` | `off` until the cutover (issue 3), then `on`; `.env.example` sets `on` | worker | `on`/`off`; from the cutover, `off` is refused in production (fail closed, like `RUN_NETWORK_POLICY=off`). |
| `BROKER_PROXY_URL` | env var | added | `packages/core/src/config.ts`, `.env.example` | none | worker | The pods' `http://host:port` for the broker. |
| `BROKER_HEALTH_URL` | env var | added | same | none | worker | `checkBrokerHealth` target. |
| `BROKER_NAMESPACE` | env var | added | same | `agentdesk-broker` | worker, broker | Where grant Secrets live. |
| `BROKER_POD_SELECTOR` | env var | added | same | none | worker | Namespace + labels of the broker pods, for the run pods' NetworkPolicy egress rule and for the `agentdesk-broker` ingress policy's namespace and pod selector. |
| `BROKER_PROXY_PORT` | env var | added | same | `3128` | broker, worker | Proxy port; the worker uses it in both network policies. |
| `BROKER_HEALTH_PORT` | env var | added | same | `3129` | broker, worker | Health port (serves only the health answer); the worker opens it in the `agentdesk-broker` ingress policy. |
| `BROKER_GRANT_CACHE_SECONDS` | env var | added | same | `10` | broker | Grant value cache TTL. |
| `RUN_ALLOW_PERSON_TOKENS` | env var | added | same | `false` | worker, api | In production, allows runs on connections whose method is `personCredential`. |
| `RUN_ALLOW_UNVERIFIED_SIGNIN` | env var | added | same | `false` | worker, api | In production, allows sign-in-file credential types that are not `brokerVerified`. |
| `FAKE_HOSTS_PORT` | env var | added | `plugins/fake-scm/src/config.ts` (`FakeConfigSchema`), `packages/core/src/config.ts`, `.env.example` | `3443` | api, fake SCM and fake board `podAccess` | Port of the dev fake code host and fake board (`localhost`, HTTPS). |
| `FAKE_GATEWAY_HOST_PORT` | env var | added | `packages/core/src/config.ts`, `.env.example` | `3444` | api, e2e helpers | Port of the dev credential-checking Gateway host (`localhost`, HTTPS). |
| `RUN_EGRESS_ALLOW_CIDRS` | env var | changed (`.env.example` value only) | `.env.example` | `127.0.0.0/8,::1/128` in `.env.example` | broker | Lets the broker's blocked-range check pass for the dev fake hosts. |
| `RUN_CREDENTIAL_PROXY` | env var | removed (step 2) | `packages/core/src/config.ts`, `.env.example` | none | none | Replaced by the broker. |

Outside `KUBE_MODE=fake`, the worker refuses to start when `RUN_CREDENTIAL_BROKER=on` and any of `BROKER_PROXY_URL`, `BROKER_HEALTH_URL` or `BROKER_POD_SELECTOR` is unset (test in `packages/core/test/config.test.ts`).

Outside production both refusals are off (dev and tests run every type). No feature flag mechanism beyond config. The proxy key reaches the pod only through the run Secret (`secretKeyRef` on `HTTPS_PROXY`/`https_proxy`), never as a literal env value.

### Other decisions

- Events and live updates: only the new wait reason `broker_unavailable` (runs row `wait_reason`, existing NOTIFY/SSE patching); reconnecting clients get it from the run read as today. No new SSE payload. `delivered_secrets` is never streamed or read. Web cache: a policy save invalidates the org and project secret-policy query keys; secret create/update/delete already invalidate runner queries, which now carry `exposedSecrets`; policy changes do not touch runner queries.
- Sensitive paths touched: run Job/runner, secrets/tokens, migrations, RLS (new org table), auth (new permissions), a new network-reachable service, the CI workflow. `review:sensitive` and a high-effort security review on every step.
- ADRs: no new ADR (credential delivery to run pods is ADR 0107's topic). Rewritten in place: ADR 0107 (credential proxy → credential broker; grant copies in a broker-only namespace, a deliberate change from "references"; Secrets, Workspace token, Runner, Network, Redaction, secret modes, org policy; still exposed: Exposed secrets, in-scope actions as the connection, exfiltration via allowed hosts, partial echoes; Network records both broker fences, the broker-side `not_run_pod` guard on every cluster and the `agentdesk-broker` ingress NetworkPolicy, which binds only on a CNI that enforces NetworkPolicy), ADR 0109 (pod limits equal reservation again; broker wait reason), ADR 0105 (`podAccess`, `personCredential`, `podEnv` deprecation, person tokens refused in production), ADR 0111 (agent credential via broker; sign-in files, `brokerVerified`), ADR 0113 (broker process from the worker image, RBAC including worker SA create/update on `networkpolicies` in the broker pods' namespace, config refusals, images-job smoke, local dev, `@peculiar/x509`; the broker Deployment, its service account and `BROKER_NAMESPACE` must be in place before the worker that turns the broker on (the cutover, issue 3) is deployed; without them every run waits with `broker_unavailable`), ADR 0104 (new permissions). `docs/conventions/security.md` §1, §2, §4 record what is still exposed.
- Rejected: plain-HTTP upstream in fake mode. It would put a branch that sends a swapped credential in clear into production code, and the local e2e would no longer exercise the upstream TLS path the broker uses in production.
- PRs: each step is its own PR of about 5,000 changed lines at most.

## UI and Storybook

Screens and components this changes:

- Runner Environment tab (`o.$org.p.$project.desk.runners` > `DeskRunners` > `DeskSetupEnvironment` > `EnvEntryList kind="secret"`, and the project-env alias routes, which use the same component). `EnvEntryList`: secret form gains the mode group and Gateway fields; rows gain a mode label, first host (+N) and an err marker for Exposed under Forbidden. Props: `secretPolicy: { policy: 'allowed' | 'owner_only' | 'forbidden'; canAddExposed: boolean } | 'loading' | 'error'` (from the project secret-policy read); rows get `mode`, `gateway`. States: default, loading, empty, error (unchanged); adding with each mode; Gateway field errors; no mode picked; Exposed disabled (owner only / forbidden); policy read loading; policy read error; policy refused on save (409, field error on the mode); editing with value required (new destination); editing Exposed to Gateway (value required) and to Setup only; editing a Gateway secret with a narrowing change (no value needed); editing an Exposed secret under Owner only as a non-owner (saved Exposed card stays picked and enabled); editing Exposed under Forbidden; saving; read-only (`setup:read` only) showing modes; Forbidden row marker; long host list (first host +N, full list in `title` and sr text). The secret row button is "Edit" (`aria-label` "Edit <name>"), replacing "Replace", so secret and variable rows read the same; the edit form's group label is "Edit <name>" for both kinds. Every secret saved before the upgrade has `mode` `exposed`. While the policy read loads or has failed, editing a saved Exposed row keeps its Exposed card picked and enabled (keeping is not a new Exposed decision); under Forbidden it is disabled with no mode preselected. When the policy is Allowed but `canAddExposed` is false, the Exposed card is disabled with no reason. A disabled Exposed card's description is the mode text followed by the reason (read through `aria-describedby`). After a failed save the secret value field is cleared; variables keep their value as today.
- New `SecretModeFields` (components, with `SecretModeFields.module.css`): mode RadioCards plus Gateway sub-fields, so `EnvEntryList` stays readable. States: Gateway, Setup only, Exposed, Exposed disabled (with the Owner only reason), errors (no mode), Gateway errors (no host, Query with no parameter), Gateway with Basic. A new secret's Gateway fields start on Header with the header name "Authorization" and the prefix "Bearer" filled in; the Methods checkboxes are GET, HEAD, POST, PUT, PATCH, DELETE. `SecretMode`, `GatewaySpec`, the field-error messages and `secretChangeNeedsValue` come from `@agentdesk/contracts` (`schemas/env.ts`); the drawing defines stand-ins for them in `SecretModeFields.tsx` only because contracts are not drawable.
- `DeskSetupEnvironment` (screens): changed secrets paragraph; reads the project secret-policy and the runner's `exposedSecrets`. The Forbidden banner sits in the Secrets group, under the reworded paragraph and above the list, not at the top of the tab. The tab intro line ("…gets these as environment variables") is not changed. States: Forbidden banner present (when `policy = forbidden` and `runner.exposedSecrets > 0`) or absent; read-only; policy read loading (no banner, Exposed card disabled); policy read error (no banner, Exposed card disabled with its reason, the list still works; the failure does not replace the tab with an error).
- `OrgGeneral` (`o.$org.settings.general`): new "Runner secrets" `SettingsSection` with a RadioCard group, on General (no new tab or route). States: editable (owner), read-only text (admin), saving, save error (form Banner), field error from the problem pointer; loading and error follow the page's existing load (one more query: Skeleton row, section-level err Banner with Retry). The section shows `policy` only; `updatedAt`/`updatedBy` are not shown. It is its own form and `SettingsSection` under Organization, with its own Save (not the org PATCH); Save is disabled until the picked value differs from the saved one, and the cards are disabled while saving. The admin read-only view shows an h3 "Exposed secrets" with the value's title and description as text and the read-only note. Its layout styles are in a new `screens/OrgGeneral.module.css`. States drawn: editable, Forbidden picked (help shown), saving, saved (toast), save error, field error, read-only, loading, load error, hidden.
- Run list row and run detail (`o.$org.p.$project.runs.index`, `o.$org.p.$project.runs.$run`; `BLOCKED` map and `waitNote` in `screens/RunDetail.tsx`): queued blocked `broker_unavailable` (no queue position, like `pool_unset`). For `broker_unavailable` only, the run detail notice's title and its `aria-label` are "Waiting for the credential broker"; the other blocked reasons keep "Waiting for capacity". The notice body is the reason's body followed by " You can leave this page."; "It starts by itself after that." is not added for this reason, because its body already says so. A run failed by a start refusal uses the existing failed state, no new UI and no new story.
- `ConnectPane` (`o.$org.p.$project.desk.connections`, step 2): methods carry `runsRefused`; a refused method's RadioCard is disabled and the reason replaces the method's own description. The component takes the refused method ids as a prop (`refusedMethods`), which the route maps from `ConnectMethodDto.runsRefused`; a refused method is never preselected and never opens on its fields, even when it is the only or the saved method. States: method step with one method disabled; only method disabled (method step shown anyway, Continue disabled); reconnect with the saved method disabled; reconnect when the saved method is the only one and is refused.
- `ConnectionRow` (step 2): optional `runsRefused` adds an `InlineStatus` tone `err` "Runs can't use this" in the status column, with the reason as its tooltip (`title`) and sr text. `ProjectPluginList` passes it from a new prop `runsRefusedConnectionIds`, which the route maps from `ConnectionDto.method.runsRefused`. States: marker; with plugin disabled (the existing "not installed/disabled" wins, no marker).
- `AgentPane` (`o.$org.p.$project.desk.agent`, step 4): Authentication `SegmentedControl` option disabled, with the reason under the Authentication control on the Add form; a new agent starts on the first allowed type; only-type case shows the reason under Credential and disables Save; saved state shows the marker. Replace on a saved credential whose type is refused switches to the first allowed type and opens the existing "Credential needed again" panel; the refused type stays in view, disabled with its reason. When the saved type is refused and the plugin has no allowed type, Replace opens no panel that can submit the refused type: the reason shows under Credential, and Test and replace, Enter submit and Save agent stay disabled. `SecretField` (step 4): `credentialTypes` entries accept `disabled` + `reason`, passed to its replace-panel `SegmentedControl`, with the reason under the control; `savedRunsRefused` shows the marker on the saved credential. The route maps `credentialTypes[].runsRefused` into an optional `runsRefused` on the `AgentKindView` credential types and on `AgentRowView`. States: type option disabled; only type refused (Save disabled); saved credential with marker; replacing a saved refused type; replacing a saved refused type when it is the only type.
- `AgentRow` (step 4): optional `runsRefused` marker beside `AgentStatusMark`, with the refused sign-in type reason as its tooltip (`title`) and sr text. States: marker; with plugin disabled (the existing "Unavailable" wins).
- Reused from ds, no new primitive: `RadioCard`, `LabelInput` + `LabelChip` (hosts), `Checkbox` (methods), `SegmentedControl` (attach shape; disabled options already supported), `Field`, `TextInput`, `PasswordInput`, `Banner`, `InlineStatus`, `LabelChip` (row mode label), `SettingsSection`, `Toast`. Tokens only, no new color, font or spacing; `StatusTone` `err` for "Turned off" rows and "Runs can't use this" markers (amber `--idle` stays reserved for "needs you"); glyph plus text.
- `RunnerDialog` (Desk > Runners > Duplicate): unchanged dialog and copy line ("Copies its size, variables, secrets and setup script…"), which stays true.
- Runner size and Resources screens: unchanged (pod limits equal the runner size again). The Exchanged mode is not shown, not even disabled.

User flows:

- F1 Add a Gateway secret: Add secret > Name > "How runs get it" pick Gateway > Hosts (1 to 10, chip input) > "Send it as" pick Header (header name, optional prefix), Basic (optional user name) or Query (parameter name) > optional Methods (none ticked = all) > Value > Add secret > row shows `Gateway` and the first host (+N). No mode picked: field error. 0 or more than 10 hosts, a bad host, a missing header or parameter name: field errors from the contracts request schema; input kept. API 409/5xx: form Banner as today; input kept, value field cleared.
- F2 Add a Setup only secret: Add secret > Name > Setup only > Value > Add. Row shows `Setup only`.
- F3 Add an Exposed secret: Add secret > Name > Exposed > Value > Add. Row shows `Exposed`. The Exposed card is enabled from `canAddExposed` of `GET /api/projects/:projectId/secret-policy`; its reason comes from `policy`. Owner only and the reader is not an org owner: Exposed card disabled, reason under it. Forbidden: Exposed card disabled, reason under it. Policy read loading: Exposed card disabled with no reason until it loads; Gateway and Setup only usable. Policy read failed: Exposed card disabled with its reason. Exposed is never enabled without the read. Policy changed while the form is open: API 409 > field error on the mode from problem `errors[]`; input kept.
- F4 Edit a secret: Edit opens the form with the saved mode, hosts, attach and methods filled; value empty.
  - Narrowing change (remove a host or a method; Exposed > Setup only): Save without a value.
  - Change that sends the value somewhere new (Exposed > Gateway, Setup only > Gateway, Gateway > Setup only, any > Exposed, add a host, add a method or clear all methods, change the attach shape or its slot name: header name, header prefix, Basic user name, query parameter): Value becomes required, with help text. Decided by `secretChangeNeedsValue(before, after)`; the API stays the authority (400, pointer `/value`).
  - Switch an existing secret to Exposed under Owner only, reader not owner: Exposed card disabled. Editing an existing Exposed secret's value or narrowing it needs no owner: the saved Exposed card stays picked and enabled for that row.
  - Edit an existing Exposed secret under Forbidden: Exposed card disabled, no mode preselected, help text. Picking Setup only saves without a value; picking Gateway makes Value required with the new-destination help. A value-only save of an Exposed row is not offered under Forbidden; the API stays the authority.
  - Change the value only: as today, from the row's Edit button.
- F5 Remove a secret: as today (confirm dialog).
- F5a Duplicate a runner (Desk > Runners > Duplicate, `RunnerDialog`): unchanged dialog; the copy keeps every secret's mode, gateway and value. Under Forbidden the API does not refuse it (201); the copy's Environment tab shows the Forbidden banner and row markers like the original, and its runs fail at start naming the variable. Under Owner only a non-owner may duplicate (not a new Exposed decision).
- F6 Org owner sets the policy: General > Runner secrets > Exposed secrets: Allowed / Owner only / Forbidden > Save > toast "Saved". Picking Forbidden shows help; no confirm dialog. Org admin (`secret-policy:read`, not update): the value as text with the read-only note. Member/viewer, or any role without `secret-policy:read` (`org:update` alone does not show it): section not shown.
- F7 Runner with Exposed secrets while Forbidden: the Environment tab shows an err Banner above the list; each Exposed row shows an err marker. A run on that runner fails at start; run detail shows the existing failed title with the worker's reason naming the variable only.
- F8 Broker down: a new run stays queued with the blocked note in the list and the run detail notice; it starts by itself once healthy. Same note on a resume, crash restart or setup test that waits. A running run only sees tool errors in its terminal.
- F9 Existing secrets after upgrade: all show `Exposed`; nothing else changes until someone edits them.
- F10 Connect a code host in production where personal tokens are refused: Add connection > pick the plugin > the method step shows the personal-token method disabled with the reason; other methods (App, service account, project token) pickable. When the personal-token method is the plugin's only method, the method step is shown anyway with it disabled and the reason, and Continue disabled. Reconnect a saved personal-token connection: the pane opens on the method step with the saved method disabled and the reason; the person picks another method; if the plugin has no other method, the reason shows and Reconnect is unavailable, and the connection keeps taking tickets. A saved connection made with a refused method: row status shows "Runs can't use this" (err) beside its normal health; tooltip / sr text gives the reason; runs fail at start with a reason naming the connection. A deployment that allows them (dev, or operator opt-in): nothing changes in the UI.
- F11 Agent sign-in file in production where that type is refused: Desk > Agent > Add or Replace > Authentication: the refused type ("Auth file") is a disabled option with the reason (`SegmentedControl` `disabled` + `aria-describedby`). If it is the plugin's only type, the reason shows under Credential and Save is disabled. A saved agent with a refused type: `AgentRow` and the `AgentPane` saved credential show "Runs can't use this" (err); Replace offers only allowed types; runs fail at start naming the agent and its sign-in type.

Forms and data:

- Contracts request schemas (`CreateEnvSecretRequest`, `UpdateEnvSecretRequest` with `mode`/`gateway`; `PutSecretPolicyRequest`), never a parallel schema; problem pointers to fields; input kept on failure, secret value cleared; `PasswordInput` starts empty. Errors on submit, focus to the first invalid field. Gateway sub-fields are kept in local state when switching mode and back; only the picked mode's fields are sent. `EnvEntryList` keeps its local-state pattern (no port to TanStack Form in this change). Disabled methods and types are never submitted; if the server still refuses (deployment changed), its field error shows on the method or type as today.
- Data through `features/*` and the contracts `api`; keys start `['org', org]`; no optimistic updates; values never cached. The project secret-policy read uses key `['org', org, 'project', project, 'secret-policy']`; the org read and PUT go through `features/orgs`. The org PUT invalidates the `['org', org]`-prefixed secret-policy keys (org and project reads); runner keys need no invalidation. Secret create/update/remove invalidate the runner env list and runner keys (counts), as today. The API computes `runsRefused`; the web never sees provider names, config keys or the person flag's logic. In flight: submit "Saving…", form `aria-busy`, as today.
- Role-based UI (show/hide only; the API is the authority): `secret:update` (project) sees Add/Edit/Remove and the mode picker, with the Exposed card per `canAddExposed`, and always enabled for keeping an existing Exposed secret under Owner only; `setup:read` without `secret:update` sees the list with modes, hosts and the Forbidden banner, no buttons; no `setup:read`: tab not reachable, as today. Org General Runner secrets: `secret-policy:update` (owner) editable, `secret-policy:read` only (admin) read-only text, neither (including `org:update` alone) hidden. Connections and agent: who may add or reconnect is unchanged; the refused state shows to everyone who sees the row or pane. Run blocked note: anyone with `run:read`. Per-run secret names and modes: no screen.
- Accessibility: mode choices in a `fieldset`/`legend` "How runs get it", native radios via `RadioCard`; a disabled option's reason is its description, tied by `aria-describedby`. Hosts chip input labelled by its `Field`; chip remove buttons keep the ds `LabelInput` name "Remove label <host>" (a different name needs a ds change, which this change does not make); errors via `Field error`. Attach `SegmentedControl` named "Send it as"; methods as labelled checkboxes in a `fieldset`. Refused connect method: disabled RadioCard keeps its description readable; refused agent type: `SegmentedControl` option stays focusable (`aria-disabled`) with `aria-describedby` to the reason. Focus as today (Name on add, first field on edit, Escape cancels, focus back to the row action after save). Markers are text plus glyph, never color alone. Forbidden banner static (no live region on first render). Org policy group: `fieldset`/`legend` "Exposed secrets".
- Layout: the secret form stacks vertically: Name and Value as today, mode cards full width under them, Gateway fields under the cards; full width at narrow widths. The Desk page fits the window; only the tab body scrolls. Form Cancel/Save at its end, not sticky. Row: name, mask, then the mode label, first host +N and "Turned off" in the existing info cell between the mask and the "Set … by …" meta, then actions; host text truncates with ellipsis, full text in `title`. `ConnectionRow` marker sits in the existing status column (stacks under health at narrow width); `AgentRow` marker beside the status mark.

Copy:

- Mode group legend: "How runs get it".
- Gateway: "Gateway"; "The agent sees a placeholder. Agent Desk adds the real value to HTTPS requests to the hosts you list."
- Setup only: "Setup only"; "Only the setup script gets it, and it is gone before the agent starts. Files the script writes stay."
- Exposed: "Exposed"; "The setup script and the agent read the real value. Use it only for what cannot go through the gateway, such as a database password or an SSH key."
- Exposed disabled, Owner only: "Only an organization owner can add an exposed secret." Forbidden: "Exposed secrets are turned off for this organization."
- Exposed disabled, policy read failed: "Couldn't check whether exposed secrets are allowed."
- Edit of Exposed under Forbidden: "Exposed secrets are turned off for this organization. Pick Gateway or Setup only."
- Hosts: "Hosts"; help "1 to 10 host names, for example registry.npmjs.org. Press Enter after each."
- Attach: "Send it as"; options "Header", "Basic", "Query"; sub-fields "Header name", "Prefix (optional)" with help "For example Bearer.", "User name (optional)", "Parameter name".
- Methods: "Methods"; help "Leave all unticked to add the value for every method."
- Mode missing: "Pick how runs get this secret."
- New destination on edit: "Enter the value again: it will go somewhere new."
- Field errors (Zod messages in `packages/contracts/src/schemas/env.ts`, in the existing contracts style): hosts empty "Add at least one host."; 11th host "Use 10 hosts or fewer."; scheme "Enter the host name without http:// or https://."; path "Enter the host name without a path."; wildcard "Enter each host name in full, without *."; any other invalid host "Enter a host name like api.example.com, with an optional :port."; duplicate host "This host is already listed."; missing header name "Enter a header name."; missing parameter name "Enter a parameter name."; missing value on a new-destination edit "Enter a value." (the existing `EnvSecretValue` message), with the help "Enter the value again: it will go somewhere new." beside it. The API's 400 `/value` uses the same field error.
- Row labels: "Gateway", "Setup only", "Exposed"; Forbidden row marker "Turned off".
- Environment secrets paragraph: "Setup scripts and the agent can read these values. ..." becomes "What setup scripts and the agent can read depends on each secret's mode. Run output shows values as ***, but keep each secret to what this project needs." Only this sentence changes, because it becomes false.
- Forbidden banner: title "Exposed secrets are turned off for this organization"; detail "Runs on this runner fail to start until you switch its exposed secrets to Gateway or Setup only, or remove them."
- Org General section "Runner secrets"; legend "Exposed secrets"; "Allowed": "Anyone who can edit secrets can add one."; "Owner only": "Only organization owners can add one or switch a secret to Exposed. Existing ones keep working."; "Forbidden": "No run starts on a runner that has one." Help on picking Forbidden: "Runs on a runner that still has an exposed secret fail to start, naming the secret." Read-only note: "Only an organization owner can change this."
- Wait reason `broker_unavailable`: run detail notice title and `aria-label` "Waiting for the credential broker"; note "Blocked: the credential broker is unavailable"; body "No run can start until the credential broker is back. This run starts by itself then."; hint "Ask your operator to check the credential broker."
- Refused connect method reason: "Runs can't use this here: it stores a personal credential. Pick another way, or ask your operator to allow it." Refused sign-in type reason: "Runs can't use this sign-in type here yet. Pick another, or ask your operator to allow it."
- Saved row marker: "Runs can't use this". Connection marker reason (tooltip and sr text): "Runs can't use it here: it holds a personal token. Reconnect it another way, or ask your operator to allow it." Agent row marker reason: the refused sign-in type reason above.
- Org Runner secrets field error (problem pointer `/policy`): "Pick Allowed, Owner only or Forbidden."
- Run failure lines (worker strings, shown by the existing failure line): "Exposed secrets are turned off for this organization: NAME_A"; "Runs can't use the <connection name> connection: it holds a personal token."; "Runs can't use the <agent name> agent's <sign-in type label> sign-in here yet." (the type label is the agent plugin's `credentialTypes[].label`, plugin data)

Stories to add or update (`@/mocks` fixtures; new screen stories listed in `screens/storyIds.ts` `screenStories`):

- `components/EnvEntryList.stories.tsx` (update): changed `Secrets`, `AddingSecret`, `ReplacingSecret`, `ReadOnlySecrets` (rows show "Exposed", the form has the mode cards); new `SecretModes`, `AddingSecretGateway`, `AddingSecretGatewayErrors`, `AddingSecretNoMode`, `AddingSecretExposedOwnerOnly`, `AddingSecretExposedForbidden`, `AddingSecretPolicyLoading`, `AddingSecretPolicyError`, `AddingSecretPolicyRefused` (409 on the mode), `EditingSecretNewDestination`, `EditingExposedToGatewayNeedsValue`, `EditingExposedToSetupOnly`, `EditingGatewayNarrowing`, `EditingExposedOwnerOnly`, `EditingExposedUnderForbidden`, `SavingSecret`, `ReadOnlySecretsWithModes`, `ForbiddenRows`, `LongHosts`.
- `components/SecretModeFields.stories.tsx` (new): `Gateway`, `SetupOnly`, `Exposed`, `ExposedDisabled` (Owner only reason), `Errors` (no mode), `GatewayErrors` (no host, Query with no parameter), `GatewayBasic`.
- `components/ConnectPane.stories.tsx` (update, step 2): `MethodRefused`, `OnlyMethodRefused`, `ReconnectRefusedMethod`, `ReconnectOnlyMethodRefused`.
- `components/ConnectionRow.stories.tsx` (update, step 2): `RunsCannotUse`, `RunsCannotUsePluginDisabled`.
- `components/AgentPane.stories.tsx` (update, step 4): `SignInTypeRefused`, `OnlySignInTypeRefused`, `SavedRefusedType`, `SavedRefusedTypeReplacing`, `SavedOnlyRefusedTypeReplacing` (Codex with only its refused sign-in file, saved, Replace pressed); `components/SecretField.stories.tsx` (update): `SavedRefusedType`, `ReplacingWithRefusedType`; `components/AgentRow.stories.tsx` (update): `RunsCannotUse`, `RunsCannotUsePluginDisabled`.
- `screens/desk.stories.tsx` (update, step 3): changed `DeskRunnerEnvironment*` stories (modes, reworded secrets paragraph; `DeskRunnerEnvironmentSaveError` presets Setup only); new `DeskRunnerEnvironmentModes`, `DeskRunnerEnvironmentAddGateway`, `DeskRunnerEnvironmentForbidden`, `DeskRunnerEnvironmentForbiddenReadOnly`, `DeskRunnerEnvironmentPolicyError`, `DeskRunnerEnvironmentPolicyLoading`.
- `screens/connections.stories.tsx` (update): step 2 `ProjectConnectionsRunsRefused`, `ProjectConnectionsConnectMethodRefused`, `ProjectConnectionsConnectOnlyMethodRefused`, `ProjectConnectionsReconnectRefusedMethod`; step 4 `ProjectConnectionsAgentSignInRefused`, `ProjectConnectionsAgentSavedRefused`. The Agent tab refused sign-in state lives here, where `AgentPane`, `AgentRow` and `SecretField` render, not in `desk.stories.tsx`.
- `screens/orgSettings.stories.tsx` (update, step 3): changed `OrgGeneral` variants (an owner sees the Runner secrets section); new `OrgGeneralRunnerSecrets`, `OrgGeneralRunnerSecretsForbiddenPicked`, `OrgGeneralRunnerSecretsSaving`, `OrgGeneralRunnerSecretsSaved`, `OrgGeneralRunnerSecretsError`, `OrgGeneralRunnerSecretsFieldError`, `OrgGeneralRunnerSecretsReadOnly`, `OrgGeneralRunnerSecretsLoading`, `OrgGeneralRunnerSecretsLoadError`, `OrgGeneralRunnerSecretsHidden`.
- `screens/runDetail.stories.tsx` (update, step 1): `RunBlockedBrokerUnavailable` (title "Waiting for the credential broker"); `screens/runs.stories.tsx` (update, step 1): `RunsBlockedBrokerUnavailable` (slots 0 of 2 used). No story for a run failed by a start refusal (it reuses the existing failed state).
- `screens/storyIds.ts`: the new screen stories above are listed in `screenStories`.
- Mocks: the web provider mocks have no fake SCM "Pasted token" method, so connect-method and connection fixtures with `runsRefused` use GitHub's and GitLab's `pat` methods (`runsRefusedMethods`, `githubTokenOnly`); agent plugin fixtures with the Codex and OpenCode sign-in file `runsRefused` (`agentKindViewsSignInRefused`, `agentKindViewsOnlySignInRefused`, `agentRowViewsSignInRefused`); secret fixtures with modes and gateway (every pre-upgrade secret `exposed`); project secret-policy fixtures (`allowed`, `owner_only` with and without `canAddExposed`, `forbidden`, loading, error); runner fixtures with `exposedSecrets`; `mocks/dto/runs.ts` `waiting('broker_unavailable', …)`; MSW env, runner, org and project secret-policy handlers (including 409 policy refusal, 400 value-required, project policy read error). The drawing passes the `broker_unavailable` reason (as a local `RunWaitReason` union in `RunDetail.tsx`) and `DeskSetupEnvironment`'s `exposedSecrets` straight into the stories, because the DTOs lack those fields until they are built; on build they come from `WaitReasonSchema` and the run and runner fixtures.

Next stories: `apps/web/design/next-stories/credential-broker` (stories under "Next/credential-broker/"): every story listed above, approved by the human at planning time.

**Blocker: stories first.** Before any task that implements this UI in `apps/web/src/{app,features}` or wires it to data starts, the related Storybook stories are added or updated and reviewed: every changed or new `ds/`, `components/` and `screens/` piece has a story for each state above (default, loading, empty, error, and the others the spec names), fed from `@/mocks` fixtures, with each new screen story listed in `screens/storyIds.ts` `screenStories`. No UI implementation work begins until that is done.

## Testing

Confirmed by the human at planning time.

| Rule | Behaviour | Layer | Where the test lives | E2E env |
| ---- | --------- | ----- | -------------------- | ------- |
| BR-1 | Terminal env and files hold placeholders only; token file holds the placeholder | e2e | `apps/web/e2e/local/run-credential-broker.spec.ts` (replaces `run-credential-proxy.spec.ts`): fake pod logs a hash line per credential env and file; no real value hash | local |
| BR-2 | Clone, push, change request through the broker | e2e | `run-credential-broker.spec.ts` via fake-pod seam `--fake-broker-calls` to the dev fake SCM; GitHub and GitLab with real git, gh and glab: the GitHub and GitLab clone, push and PR/MR creation row below | local |
| BR-3 | Read own card and comments | e2e | `run-credential-broker.spec.ts`, dev fake board | local |
| BR-4 | Other repo, board or card → sent without a credential (host's 401); a public path no route declares → sent without a credential (200) | e2e | `run-credential-broker.spec.ts` | local |
| BR-5 | Old proxy key after run end → 407 | integration | worker int (grant removal on every end path); broker integration (removed grant → 407) | — |
| BR-6 | Placeholder in a body arrives unchanged | e2e | `run-credential-broker.spec.ts` | local |
| BR-7 | Echoed value reaches the pod as the placeholder | e2e | `run-credential-broker.spec.ts` | local |
| BR-8 | Broker down: run stays queued with the blocked note, starts once healthy | e2e | `apps/web/e2e/local/run-credential-broker-outage.spec.ts`, two-phase local spec like `resources-over-allocated.spec.ts`; phase entry in `docs/runbooks/tests-and-e2e.md` §3a | local |
| BR-9 | Mid-run outage: tool errors, status unchanged | integration | broker integration (connection refused) + run workflow test | — |
| BR-10 | Run that does not fit waits "Waiting for capacity", never fails | e2e | extend `resources-admission.spec.ts` / `resources-runner-size.spec.ts` (N+1th run waits), step 2 PR with the fake's counting fix | local |
| BR-11 | Mode required | e2e | Environment tab add form with MSW | mock |
| BR-12 | Gateway host, attach and method validation | e2e | Environment tab add form with MSW | mock |
| BR-13 | Rows show mode and hosts | e2e | Environment tab with MSW | mock |
| BR-14 | Upgraded secret shows Exposed, runs get the value | e2e | `project-env.spec.ts` extension; migration test for the backfill | local |
| BR-15 | Gateway secret swapped for its host only | e2e | `run-credential-broker.spec.ts` | local |
| BR-16 | Setup only secret readable by the setup script, not the agent env | e2e | local spec: setup script line, no agent env line | local |
| BR-17 | Value required when it would go somewhere new | e2e + contract + integration | mock: Exposed → Gateway asks for the value (Save blocked until given), Exposed → Setup only and removing a host save without it, adding a host asks for it; full matrix in `packages/contracts/src/schemas/env.test.ts`; API 400 `/value` in api int | mock |
| BR-18 | Forbidden: Exposed disabled for everyone | e2e | mock (Exposed disabled from `canAddExposed`, Forbidden banner from `policy` + `exposedSecrets`); API 409 in api int | mock |
| BR-19 | Forbidden + Exposed secret: run fails at start naming the variable | e2e | local spec | local |
| BR-20 | Owner only: admin non-owner cannot add or switch to Exposed; owner can | e2e (role-based) | local `rbac-*` pattern: UI disabled + API 409 `/mode` | local |
| BR-21 | Owner edits the setting, admin read-only, member never sees it | e2e | `org-settings.spec.ts` extension (`policy` in the PUT); `secret-policy:read`/`secret-policy:update` guards (custom roles, `org:update` alone) in api int | local |
| BR-22 | Audit "updated the organization settings" | e2e | `org-settings.spec.ts` extension | local |
| BR-23 | Audit "updated a secret on runner <name>" on mode change | e2e | `project-env.spec.ts` extension | local |
| BR-24 | Duplicate keeps modes | e2e | `project-env.spec.ts` extension | local |
| BR-25 | Production personal-token connection: run fails at start naming the connection | unit + integration | `packages/core/test/config.test.ts` + worker int with production config injected (no Job, no grant) | — |
| BR-26 | Production unverified sign-in type: run fails at start with exactly "Runs can't use the <agent name> agent's <sign-in type label> sign-in here yet." | unit + integration | `config.test.ts` + worker int with production config injected (label from the plugin's `credentialTypes[].label`) | — |
| BR-27 | Resume under a refusal stays parked with the error | e2e | local spec (Forbidden + Exposed, parked run resumed) | local |
| BR-28 | Code-side ticket run gets no board route | e2e | local spec (board call goes out without a credential) | local |
| BR-29 | Two orgs' runs cannot reach each other | integration | broker integration with two orgs, two grants, swapped keys and pods | — |
| BR-31 | Refused connect method disabled with reason | e2e | ConnectPane states driven by capability data in MSW (refusing and non-refusing deployment); step 2 | mock |
| BR-32 | Saved connection row "Runs can't use this" | e2e | ConnectionRow in MSW scenarios; step 2 | mock |
| BR-33 | Refused sign-in type disabled; saved agent marked | e2e | AgentPane/SecretField/AgentRow in MSW scenarios; step 4 | mock |
| BR-34 | Personal-token connection keeps taking tickets | e2e + integration | local (dev half): a connection made with the fake SCM's `token` method (`personCredential: true`) keeps taking tickets; production half in worker int (poll and intake untouched while its run is refused) | local |
| BR-35 | GitLab service-account/project token and GitHub App run in production | integration | worker int with production config: `bot`/project token and `app` methods pass the run-start check; real clone, push and PR/MR creation: the GitHub and GitLab clone, push and PR/MR creation row below | — |
| BR-36 | Production refused sign-in type: run fails at start naming the agent | integration | worker int with production config injected | — |
| BR-37 | Owner only: admin replaces an Exposed value; Exposed runs still start | e2e (role-based) | local `rbac-*` pattern | local |
| BR-38 | Allowed → Owner only leaves Exposed secrets as they were | e2e | `org-settings.spec.ts` extension | local |
| BR-39 | Resume or setup test with just-enough capacity starts | e2e | `resources-admission.spec.ts` / `resources-runner-size.spec.ts` setup-test case; job-spec limits check | local |
| BR-40 | Plugin without `podAccess`: run starts, no credentials in the pod | integration | `apps/worker/test/run.activities.int.test.ts` (run start, resume), `apps/worker/test/setup-test.activities.int.test.ts` (setup-test Job), `packages/core/test/providers/host.test.ts` | — |
| BR-41 | Forbidden duplicate keeps Exposed secrets; its run fails at start naming the variable | integration | api int `apps/api/test/runners.int.test.ts` (201, Exposed entries kept with value, `exposedSecrets` > 0); worker int (run on the duplicate fails naming the variable) | — |
| — | Swap only into the named slot, only on the exact placeholder | unit + integration | `packages/core/test/broker/*.test.ts`, broker loopback integration | — |
| — | Scrub raw/Basic/percent/JSON forms, split chunks, gzip/deflate/br, upgrade refused | integration | broker loopback integration | — |
| — | Undeclared host tunnelled with nothing added, private address refused | integration | broker loopback integration | — |
| — | Per-run CA; run B rejects run A's CA; CA module issues ECDSA P-256 short-lived certs | unit + integration | `packages/core/test/broker/*.test.ts`, broker loopback integration | — |
| — | Proxy key hash and source-pod check; pod deletion / IP reuse | unit | broker unit with injected pod directory and ordered watch events | — |
| — | Routes from stored ids, never ticket text | unit | table-driven broker unit | — |
| — | Grant written, rotated, removed on every path; grant holds only swapped values in `BROKER_NAMESPACE`; run Secret holds no real value; refusals leave nothing | integration | `apps/worker/test/run.activities.int.test.ts`, `setup-test.activities.int.test.ts` | — |
| — | `redactionList` still covers real values; orphan grant cleanup by reconcile | integration | worker int | — |
| — | `runs.delivered_secrets` names and modes only; in no API response | integration + contract | worker int, api contract test, db test | — |
| — | `RunnerDto.exposedSecrets` counts only Exposed secrets | integration + contract | api int; `packages/contracts/src/schemas/runners.test.ts` | — |
| — | Step 1 only: a provider without `podAccess` keeps today's path | integration | `run.activities.int.test.ts`, `setup-test.activities.int.test.ts`, `host.test.ts` (flipped to the fail-closed test by the step 2 PR, never deleted without a replacement) | — |
| — | Pod total limits = reservation for run start, resume, setup test; again with the init container after step 3 | unit | `packages/core/test/kube/job-spec.test.ts`, `fake-gateway-capacity.test.ts` | — |
| — | Broker health wait, rotation, cancel at each stage, park/resume, refusals, sign-in refresh timer, idempotency, `patched()` replay | integration | `apps/worker/test/run.workflow*.test.ts` (including `run.workflow.broker-health.test.ts`, `run.workflow.signin-refresh.test.ts`), `token-refresh.test.ts` (time-skipping); `broker-health.activity.test.ts`, `agent-signin-refresh.activity.test.ts` | — |
| — | Dev fake hosts: answer with the right credential, 401 otherwise, echo, off-loopback connection dropped, not started in production or without a fake plugin | unit | `apps/api/test/dev-fake-hosts.test.ts` (plain unit test; the store is file-based) | — |
| — | Sign-in file template and answer route (step 4): substitution rule, unknown id refused, no value in any template; the answer is returned, the upstream double counts zero connections, no value or body in the log; the testkit probe parses both forms; no stored refresh token in any credential value or template | unit | `packages/core/test/broker/grant.test.ts`, `proxy-server.test.ts`, `packages/plugin-sdk/src/testkit/checks.ts`, Codex and OpenCode `pod-access.test.ts`; the CLI-level proof stays the step 4 smoke stages | — |
| — | Broker entrypoint, health endpoint, config refusal; health port answers health and never proxies | unit | `apps/worker/test/broker-main.test.ts` | — |
| — | Config refusals (`RUN_CREDENTIAL_BROKER=off` in production, opt-ins, worker start refused outside `KUBE_MODE=fake` when the broker is on and `BROKER_PROXY_URL`, `BROKER_HEALTH_URL` or `BROKER_POD_SELECTOR` is unset) | unit | `packages/core/test/config.test.ts` | — |
| — | Plugin `podAccess` per plugin; person-credential flag (fake SCM `token` included); testkit probe | unit | each plugin's `test/`, `packages/plugin-sdk/src/testkit/checks.ts` | — |
| — | NetworkPolicy egress to the broker | unit | `packages/core/test/kube/network-policy.test.ts` | — |
| — | Broker keeps proxy-port connections only from a live sandbox pod in `RUNS_NAMESPACE`; others closed with nothing read, answered or tunnelled, log reason `not_run_pod`; sandbox pod goes on to the 407 check; skipped in fake mode | integration | `packages/core/test/broker/proxy-server.test.ts` with an injected pod directory | — |
| — | `agentdesk-broker` ingress NetworkPolicy: broker pods only, proxy port from one AND entry (runs namespace + sandbox label), health port open; both policies applied under `managed`, neither under `external` or fake; apply failure stops start | unit | `packages/core/test/kube/network-policy.test.ts` | — |
| — | Trello card read with real curl through the broker | integration + CI smoke | `proxy-server.test.ts` case with the trello-tracker plugin's `podAccess` and a loopback Trello double; `scripts/smoke-broker.sh` step 2 | — |
| — | GitHub and GitLab clone, push and PR/MR creation with real git, gh and glab through the broker | integration + CI smoke | `proxy-server.test.ts` cases with the github-scm and gitlab-scm plugins' `podAccess`; `scripts/smoke-broker.sh` step 2 | — |
| — | A new plugin with `podAccess` works through the broker with no core, worker or runner change | unit + integration + lint | `proxy-server.test.ts`, `run.activities.int.test.ts` with a test-only plugin; `check-plugin-boundaries.ts` | — |
| — | Real gh, glab, CLI sign-in refresh through the broker | CI smoke | `scripts/smoke-broker.sh` in the images job; script test `scripts/smoke-broker.test.ts` | — |

Layers in more detail:

- Broker domain (route match, path-template fill, swap, scrub encoder/decoder, attach kinds, grant parse, key hash, source-pod check, cache TTL, CA module): unit in `packages/core/test/broker/*.test.ts`.
- Broker as a real forward proxy (CONNECT, TLS end with run CA, streaming, scrub across chunks, compression, upgrade refusal, tunnel, unmatched request without a credential, 407/502): loopback integration with real `git` + `git http-backend` + `curl` in the plain unit file `packages/core/test/broker/proxy-server.test.ts` (mirrors `src/broker/proxy-server.ts`; no Docker, so no `.int`: testing.md §2, `scripts/check-test-split.ts`).
- Connection-level run-pod check (step 1): `packages/core/test/broker/proxy-server.test.ts` with an injected pod directory: a connection from an unknown address, from a pod in another namespace, and from a runs-namespace pod without the sandbox label is closed with nothing read, answered or tunnelled (the client sees the socket end with zero bytes; the upstream double sees no connection; no TLS handshake starts), with one log line with reason `not_run_pod`; a sandbox pod in `RUNS_NAMESPACE` goes on to the per-request check (bad key still 407, good key 200). A pod not yet seen in the directory is handled exactly as the per-request source-pod check handles it: one table of cases runs against both, through the same helper. With `KUBE_MODE=fake` the check is off: one case shows that a connection from an unknown address reaches the per-request check.
- `apps/worker/test/broker-main.test.ts` (like `main-boot.test.ts`): the health port answers the health request and refuses a proxied request (a CONNECT or an absolute-URI GET gets no tunnel and no upstream call).
- Broker ingress NetworkPolicy (step 1) in `packages/core/test/kube/network-policy.test.ts`: `buildBrokerNetworkPolicy` selects only the broker pods (labels from `BROKER_POD_SELECTOR`), policy types exactly `[Ingress]`, the proxy port has exactly one `from` peer and that peer holds both `namespaceSelector` `kubernetes.io/metadata.name: RUNS_NAMESPACE` and `podSelector` `app.kubernetes.io/managed-by: agentdesk` (one AND entry, not two OR entries), the health port has no `from` restriction; `applyRunNetworkPolicy` creates or replaces both `agentdesk-run-pods` and `agentdesk-broker` (in the broker pods' namespace) under `managed` on a real cluster, neither under `external` or the fake cluster, and an apply error for either is passed on so start stops (extends the existing `ensureRunNetworkPolicy` / `applyRunNetworkPolicy` describes). `off` refused in production stays in `config.test.ts`.
- Real-tool Trello read (step 2, when Trello's `podAccess` lands): a new case in `packages/core/test/broker/proxy-server.test.ts`. Core already depends on `@agentdesk/plugin-trello-tracker`, so the case compiles the grant from that plugin's real `podAccess` for a fixed card. It runs the real `curl` as a child process with `HTTPS_PROXY` set to the broker and `TRELLO_API_KEY` / `TRELLO_TOKEN` holding placeholders, as in the pod, reading the card with the placeholder `key`/`token` query parameters. `api.trello.com` is mapped to the loopback Trello double per request (curl `--resolve` / `--connect-to`, not a hosts file, so the test touches nothing global); the double serves the recorded `plugins/trello-tracker/test/fixtures/card.json` and `board.actions.json` with a cert from the run CA. It checks four things: the double receives the real key and token only in the `key`/`token` parameters (nowhere else in URL, headers or body); curl's output holds the card and its comments and no real value; a GET on another board's or card's path, and a method the route does not list, go out with no key, token or placeholder. BR-3 stays on the fake board.
- Real git clone and push per provider (step 2): new cases in `packages/core/test/broker/proxy-server.test.ts` (core already depends on `@agentdesk/plugin-github-scm` and `@agentdesk/plugin-gitlab-scm`). For each of GitHub and GitLab, the case compiles the grant from that plugin's real `podAccess` for a fixed repository and runs the real `git clone` and `git push` through the broker against a `git http-backend` double mapped to `github.com` / `gitlab.com` per request (`--resolve`-style mapping, nothing global). It checks that the double receives the real token only in the plugin's declared slot, git's output holds no real value, and a clone or push of another repository's path goes out with no credential.
- New plugin with `podAccess` (step 1): a test-only plugin defined inside the test, like the fail-closed test plugin, never registered in the dev stack; its `podAccess` declares its own loopback host, one credential and each attach kind (header, basic, query). In `packages/core/test/broker/proxy-server.test.ts`, the grant compiled from it swaps the value into the named slot for its host and path, another path or method goes out without a credential, and the placeholder elsewhere is left untouched. In `apps/worker/test/run.activities.int.test.ts`, run start compiles its routes into the grant, and the run Secret and pod env hold only placeholders under the env names it declared. `scripts/check-plugin-boundaries.ts` (test `scripts/check-plugin-boundaries.test.ts`) fails when a file under `packages/core/src/broker/` imports any `@agentdesk/plugin-*` package other than `@agentdesk/plugin-sdk`.
- Contracts: podAccess schema, `SecretMode`, `GatewaySpec`, `ExposedSecretPolicy`, wait reason `broker_unavailable`, route-access entries in `packages/contracts/src/*.test.ts`. `SecretPolicyDto`/`PutSecretPolicyRequest`/`ProjectSecretPolicyDto` parse `policy` and reject an `exposedSecrets` key in the policy body; `RunnerDto.exposedSecrets` is a non-negative integer. `runsRefused` on `ConnectMethodDto` / `ConnectionDto.method` (step 2) and on `AgentPluginDto.capabilities.credentialTypes[]` (step 4) parse as booleans.
- Run-start refusals (worker int with production config): person-credential connection fails naming the connection (fake SCM `token` method flagged); unverified sign-in type fails with exactly "Runs can't use the <agent name> agent's <sign-in type label> sign-in here yet." using the plugin's `credentialTypes[].label`; Forbidden + Exposed fails naming the variable, also on a duplicated runner. No Job, no grant.
- `secretChangeNeedsValue`: table-driven contract test in `packages/contracts/src/schemas/env.test.ts`: all 9 ordered mode pairs (Exposed → Exposed and Setup only → Setup only need no value; Exposed → Gateway, Setup only → Gateway, Gateway → Setup only, Setup only → Exposed, Gateway → Exposed need it; Exposed → Setup only does not), and every Gateway → Gateway change: host removed (no), host added (yes), host replaced (yes), method removed (no), method added (yes), methods cleared to all (yes), methods set from all to a subset (no), attach kind changed (yes), header name changed, header prefix changed, Basic user name changed, query parameter changed (yes), host order or case only (no), no change (no).
- Job spec: one container, limits = runner size, no credential `secretKeyRef` but the proxy URL, placeholders, CA file mount, setup init container with setup-only secrets only there: `packages/core/test/kube/job-spec.test.ts`.
- Fail closed without `podAccess`, from the step 2 PR, in `apps/worker/test/run.activities.int.test.ts` (run start, resume) and `apps/worker/test/setup-test.activities.int.test.ts`: a test plugin part with `podEnv` returning a marker variable and no `podAccess`; assert the run Secret, the Job's pod env (`FakeKubeGateway.podEnv`) and the setup-test Job hold neither the marker name nor value, and the minted workspace token appears only in the grant Secret, never in the run Secret or a pod volume. Host collection unit in `packages/core/test/providers/host.test.ts` (`podEnv` not called / output dropped when `podAccess` is absent; the plugin still loads). Plugin SDK: a plugin declaring only `podEnv` still passes manifest load. The step 1 PR instead pins today's path for a provider without `podAccess` (same files); the step 2 PR flips that test to the fail-closed one.
- API: secret modes on runner and project-alias routes, duplicate, org secret-policy GET/PUT, Owner-only/Forbidden refusals in `apps/api/test/project-env.int.test.ts` / runner env tests and new `apps/api/test/secret-policy.int.test.ts`, with `expectContract`. PUT env-secret at the API: Exposed → Gateway without value 400 pointer `/value`, with value 200; Exposed → Setup only without value 200; remove a host without value 200. Org GET/PUT body and response use `policy`. Org GET needs `secret-policy:read`, PUT `secret-policy:update`: owner reads and writes, admin reads only, member 403, a custom role with `org:update` but no `secret-policy:read` gets 403 on GET, a custom role with only `secret-policy:read` reads but gets 403 on PUT. Duplicate under Forbidden (`apps/api/test/runners.int.test.ts`): duplicate of a runner with an Exposed secret → 201, the copy keeps the Exposed entries and value, its `exposedSecrets` > 0. Project `GET secret-policy` → `{ policy, canAddExposed }` for owner / admin non-owner / project editor without org permission / viewer, under each policy. Runner list and detail return `exposedSecrets` counting only Exposed secrets.
- DB: migrations 0088-0091, RLS on `org_secret_policies`, role-template seeds (`secret-policy:read` for owner and admin, `secret-policy:update` for owner only) in `packages/db/test/**`.
- Web: component tests next to each changed component (`EnvEntryList`, `SecretModeFields`, `OrgGeneral` section, `RunDetail` blocked reason, `ConnectPane`/`ConnectionRow`/`AgentPane` states), stories per `## UI and Storybook`. The existing `EnvEntryList` unit tests that click "Replace <name>" change to "Edit <name>" with the row button. `ConnectPane` / `ConnectionRow` tests land in step 2, `AgentPane` / `SecretField` / `AgentRow` tests in step 4, each with the contract field and the refusal that drive it.

### Not provable by e2e

- BR-5: the local stack's fake pods share loopback; grant removal on every end path is worker int, removed grant → 407 is broker integration.
- BR-9: a mid-run outage only changes tool errors; broker integration (connection refused) + workflow test (status unchanged).
- BR-25, BR-26, BR-36: production config cannot run locally (dev mode); `config.test.ts` + worker int with production config injected (no Job, no grant, error names the connection / the agent and its sign-in type); the UI half is BR-31/BR-33 mock.
- BR-34 (production half), BR-35: production config cannot run locally; worker int with production config. The real clone, push and PR/MR creation through the broker is BR-2 (local), the `proxy-server.test.ts` GitHub and GitLab cases and the CI smoke step 2.
- BR-41: not a separate e2e: the copy path is BR-24 (local) and the refusal is BR-19 (local); api int proves the Forbidden duplicate (201, Exposed kept, `exposedSecrets` > 0) and worker int its run-start refusal.
- BR-29: needs two pods with distinct addresses; broker integration with two orgs, two grants, swapped keys and pods.
- BR-40 and the fail-closed rule without `podAccess`: the local stack's plugins all declare `podAccess`, and a test-only plugin in the stack would be shipped surface; the worker int test is the lowest layer that proves it.
- Per-run delivered-secrets record: no screen or API shows it; worker int reads the run row (names + modes, no value), api contract test that the run read has no such field, db test.
- Pod limits = reservation per Job kind: a Job spec property, not a flow; job-spec unit + fake gateway capacity test; the observable effect is BR-10 and BR-39 local.
- Vendor CLI refresh and real gh/glab: no network in tests; CI smoke check + worker activity test against a loopback token endpoint + broker unit for the refresh answer.
- Multi-hour token rotation and the sign-in refresh timer: time-skipping workflow tests.
- Source-pod spoofing / IP reuse: needs a real CNI; broker unit with injected pod directory and ordered watch events.
- Broker refuses connections not from a runs-namespace sandbox pod: the local stack runs `KUBE_MODE=fake`, where the check is off by design, and the ingress NetworkPolicy binds only on a CNI that enforces it; `proxy-server.test.ts` (injected pod directory) and `network-policy.test.ts` prove it.
- Real git clone and push for GitHub and GitLab: no network in tests, and the local stack's code host is the fake SCM; the `proxy-server.test.ts` real-git cases and the CI smoke step 2 prove it.
- A new plugin with `podAccess`: a test-only plugin in the stack would be shipped surface; `proxy-server.test.ts`, `run.activities.int.test.ts` and the boundary lint prove it.
- Real-tool Trello read: no network in tests, and the local stack's board is the fake board (BR-3 stays there); the `proxy-server.test.ts` real-curl case and the CI smoke step 2 prove it.

### Fakes and fixtures

- Existing: FakeKubeGateway, MemorySecretStore, FakeTemporalClient, fake-scm / fake board plugins, recorded GitHub/GitLab/Trello payloads (`plugins/*/test/fixtures`), runner stubs (git, glab, claude, codex, opencode).
- New: loopback HTTPS upstream doubles (GitHub API, GitLab API, Trello, model API, vendor token endpoint, smart-HTTP git via `git http-backend`), certs issued with the broker's own CA module (tests add no library).
- New: fake pod directory and fake grant source for broker unit tests; the pod directory fixture holds a namespace and labels per pod, so the other-namespace and unlabelled connection cases can be built.
- New: loopback Trello double, part of the loopback doubles above, serving the recorded `plugins/trello-tracker/test/fixtures/card.json` and `board.actions.json`; the same double runs in the smoke fake-host container under the alias `api.trello.com`.
- New: FakeKubeGateway / MemorySecretStore gain namespace awareness so tests assert the grant lands in `BROKER_NAMESPACE`.
- Changed (step 2 PR): FakeKubeGateway `ensureJob` counts every container and init containers by the max rule.
- New: a test-only plugin part with `podEnv` and no `podAccess`, defined inside the worker / core test (not registered in the dev stack).
- New: a test-only plugin whose `podAccess` declares its own loopback host, one credential and each attach kind (header, basic, query), defined inside `proxy-server.test.ts` and `run.activities.int.test.ts` (not registered in the dev stack).
- New: `git http-backend` doubles mapped to `github.com` / `gitlab.com` per request for the real-git GitHub and GitLab cases.
- Changed (step 2): the fake SCM plugin's `token` method flagged `personCredential: true`; its manifest test asserts the flag.
- New: fake-pod `--fake-broker-calls` seam (always through `HTTPS_PROXY`, the one known difference from a real pod); fake-scm / fake board `podAccess` pointing at the dev fake hosts (`localhost:${FAKE_HOSTS_PORT}`).
- New: dev fake hosts over HTTPS (`apps/api/src/dev/fake-hosts.ts`, handlers in `plugins/fake-scm/src/dev.ts`): the fake code host and fake board on `localhost:${FAKE_HOSTS_PORT}`, the credential-checking Gateway host on `localhost:${FAKE_GATEWAY_HOST_PORT}`, with a dev CA in `${FAKE_STATE_DIR}/dev-hosts/`; read-back controls for pushed branches and posted comments in `apps/api/src/dev/fake.controller.ts`.
- New: loopback upstream doubles in `packages/core/test/broker/upstream-doubles.ts` (step 1, grown in step 2), trusted through `upstreamCa`; `packages/core/test/broker/source-pod-cases.ts` (step 1).
- New: broker process in process-compose for local e2e (`KUBE_MODE=fake`, source-IP check off; refused in production; `depends_on: api` healthy).
- New: CI broker smoke check `scripts/smoke-broker.sh` (script test `scripts/smoke-broker.test.ts`) run from the existing `images` job after the image builds: worker image as `broker`, a loopback fake-host container (the worker image's node running the same doubles), the built runner image as the pod, docker network aliases for the provider hosts, `RUN_EGRESS_ALLOW_CIDRS` for the docker network. Grows per step: step 1 git + curl; step 2 `git clone` + `git push` and `gh pr create` / `glab mr create` with grants compiled from the GitHub and GitLab plugins' `podAccess` (not from fake SCM routes), and Trello read (the runner image's `curl` reads the card from the Trello double on docker alias `api.trello.com`, grant compiled from the Trello plugin's `podAccess`; glab fetched by the GitLab plugin's pinned URL + sha256 from `runner-tools.ts`, the same install path pods use); step 4 Codex and OpenCode sign-in refresh. A CLI "passes" when its check is green; production keeps refusing its sign-in type until then. The loopback integration tests stay the per-PR proof in every step.
- Broker route fixtures built from each plugin's own `podAccess` (not hand-written); obvious fake values (`test-token-not-real-…`).
- Web `apps/web/src/mocks/dto`: env secrets with modes/hosts, org secret policy `{ policy, updatedAt, updatedBy }` and project secret policy `{ policy, canAddExposed }`, runners with `exposedSecrets` counts, `waiting('broker_unavailable')`, connection and agent capability data with refused methods, parsed by contracts schemas; MSW scenarios for 403/409/400 and policy states; `runsRefused` capability fixtures for connect methods in step 2 and agent sign-in types in step 4.
- Local e2e: no new seed; specs create org/project via `signInAndCreateProject`, new handles per run; owner/admin users per `rbac-cast.ts`.

### Security tests

- Two orgs, two runs: key A from pod B → 407; key A after grant removal → 407; run B to run A's repo/card → sent without a credential, neither org's value on the wire; org B's repo in run A → same (broker integration).
- Route templates from stored ids; `..`, `%2f`, `%2e`, backslash, `@`, CRLF, another host in repo/ticket text cannot widen a route (unit, table-driven).
- Swap only in the named slot and only when it holds the exact placeholder (unit + integration).
- Scrub forms, split chunks, gzip/deflate/br, upgrade refused (integration).
- Undeclared host: tunnelled, nothing added, private address refused (integration with the blocked-range check).
- Per-run CA: run B's curl/git rejects run A's CA cert (integration).
- Values never in broker logs, error bodies, metrics, spans: log capture asserts no secret in every integration case.
- Grant Secret holds only swapped values; no App private key or login client secret; named `org-{orgId}-grant-{runId}` in the broker namespace (worker int).
- Delivered-secrets record holds names and modes only; the run read DTO has no such field (worker int + api contract test).
- Org secret-policy routes guarded by `secret-policy:read` / `secret-policy:update`, not `org:update`.
- New API routes: allowed, 403, 404 out of scope, cross-tenant, project scope, ADR-0104 guard order; Owner-only refusal for admin non-owner, value replace allowed; one role-based e2e (BR-20).
- Run-start refusals: person-credential method in production, Forbidden + Exposed, unverified sign-in type: worker int, no Job and no grant created.
- No new way out for a stored value: an editor who never entered the value cannot switch an Exposed secret to Gateway with a host of their choice: API int, PUT `{mode: gateway, gateway}` without `value` → 400 `/value`, stored secret unchanged, no audit row; with `value` → 200 and the grant later holds the new value only.
- Fail closed: after step 2, no `podEnv` output and no minted workspace token in the run Secret or pod env for a plugin without `podAccess` (worker int); the token is in the grant only.
- NetworkPolicy and Job spec: no token volume, no credential `secretKeyRef` except the proxy URL.
- Broker reachable only from run pods: a connection from another namespace, an unlabelled runs-namespace pod or an unknown address is closed with zero bytes and no tunnel or TLS, and its `not_run_pod` log line holds no secret (log capture); the ingress policy's proxy-port peer is one AND entry; the health port never proxies.
- GitHub and GitLab tokens swapped only into each plugin's declared slot; a clone or push of another repository's path goes out without a credential; no real value in git's output.
- Trello key and token swapped only into the `key`/`token` query slots; another card's or board's path and an unlisted method go out without key or token; no real value in curl's output.
- `org_secret_policies`: two-org RLS leak test in `rls.int.test.ts`, entry in `tenant-isolation-catalog.int.test.ts`; role-template seed (owner read+update, admin read) asserted.
- Webhook signatures and terminal attach: not touched.
- Untrusted text never executed: the fake pod never executes the prompt (existing tests stay).

Admission finding (a bug; failing tests first, landing in the step 2 PR with the fake's counting fix and the sidecar removal, so step 1 stays green): `job-spec.test.ts` "pod total limits equal the reservation" for `buildRunJob` fresh, `buildRunJob` resume and `buildSetupTestJob` (sum of every container's limits, init containers by the max rule, compared with `runPodReservation` / `setupTestReservation`) fails today with the sidecar on (today's "the gate reservation equals the pod limits (one function)" test reads only the main container); `fake-gateway-capacity.test.ts` "counts every container's limits, native sidecars included" and "counts init containers by the max rule" fail today (`fake-gateway.ts` `ensureJob` reads `containers[0]` only); the local `resources-runner-size.spec.ts` N+1 case fails once the fake counts every container. Step 3 runs the same three checks again with the init container, and job-spec adds "init container's limits do not exceed the main container's, so the total stays the reservation".

Workers and time: time-skipping tests cover grant written before the Job, rotated at 75% life into the grant Secret, removed on finish, cancel at each stage, fail, park, refusal, rewritten on resume with a new key/CA; idempotent on retry (same grant name, create-or-replace); `broker_unavailable` wait with the 30 s timer then start; the same gate for resume and setup tests; sign-in refresh with `replaceIfVersion` (two runs, one agent: one rotation, loser re-reads); replay test for the `patched()` change.

Migrations: 0088 inserts secret rows before and asserts `exposed` after, plain variables stay null, the check constraint rejects bad combinations; 0089 as above (column keeps its name; API field `policy`, mapping tested in api int); 0090 applies on existing runs (null) and is written under `withOrg`. Applied migrations untouched (`applied-migrations.sha256`).

Determinism: chunk splits written explicitly by loopback upstreams; await `finish`/`close`, no sleeps; certificate validity from an injected `Clock`; grant cache TTL and pod-directory expiry with `vi.useFakeTimers()`; watch events in a fixed order; ports listen on 0; workflows in the time-skipping env only; e2e `expect.poll` on pod log lines, new handles per run, broker-outage phase on its own stack; a closed connection is asserted by awaiting the client socket's `end`/`close` and the zero byte count, never a timeout, and the upstream double counts connections; the real-curl Trello case uses `--max-time` only as a guard, awaits the child's exit code, and its double listens on 0; smoke check waits on health endpoints with a bounded loop (as `smoke-app-images.sh` `wait_for`) and fixed network aliases.

### Coverage risks

- The broker in `packages/core/src/broker/` is under core's floor (80/70). A new sensitive group `credential-broker` with globs `packages/core/src/broker/**` and `apps/worker/src/broker-main.ts` at the target 90 lines / 85 branches is added; `coverage-thresholds.json` is protected, so that PR waits for a human (raise only).
- Removing `credentialProxyContainer` from `job-spec.ts` (run-sandbox group 86/65) drops covered lines; job-spec tests for the new env, CA mount and init container keep it above.
- Plugin `podAccess` and `providers/host.ts` collection (secrets-tokens group 84/73): each plugin's `podAccess` tests + host tests; the fail-closed branch and the step 1 legacy branch each have a test, and the step 2 PR removes the legacy branch's code with its test, so no uncovered dead branch stays.
- `secretChangeNeedsValue` (contracts floor): the full table covers every branch.
- The connection-level run-pod check is a new branch in the `credential-broker` group (90/85): every refusal reason and the fake-mode skip has a case; `buildBrokerNetworkPolicy` and the second apply in `network-policy.ts` (run-sandbox group) are covered by the network-policy tests.
- Worker run activities (worker 68/58) grant and rotation code: worker int + workflow tests.
- `images/runner` and the smoke script are not gated; their checks are runner tests and the CI smoke, not counted.
- 80% patch coverage met by the above; no ignore comments, no wider excludes, no lowered floor.

## Needs approval

- `@peculiar/x509` in `packages/core` only, exact pinned version: per-run CA and leaf certificates in the broker's CA module; the step 1 PR lists it and its transitive dependencies for review. Approved by the human (round 1 T6).
- glab CLI in the CI `images` job broker smoke check, fetched by the GitLab plugin's own pinned URL and sha256 (no new package or action): proves glab through the broker. Approved by the human (round 1 T7); the CI change still gets the usual human review on its PR.

## Agent calls

- Agent call: one spec covers all four steps, built as four PRs (business: the chosen comment's rough order is one design) Human call (Dec 21 2026): delivered as five sub-issues of #595 instead, each kept shippable by the broker switch (see "Delivery as five sub-issues").
- Agent call: a run whose ticket is on the code side gets no board route (business: a board route would reach beyond the run's ticket).
- Agent call: after step 2, a plugin without `podAccess` fails closed by starting the run with no access for that plugin's hosts, not by failing the run; the worker logs one structured warning per run naming the plugin id (business, architecture: the requirement names no failure; the plugin's other parts still work).
- Agent call: the broker-unhealthy wait also applies to resumes, crash restarts and setup tests (business: every pod start needs the broker).
- Agent call: every start refusal happens at pod start, like `ForkChangeRequest`, so nothing is created (business: consistent with ADR-0107).
- Agent call: a resume gets a new grant and proxy key; one grant per pod start, same name, create-or-replace (business, architecture: the old pod is gone, ADR 0108; idempotency).
- Agent call: gateway hosts are DNS host names with optional port, no scheme, path or wildcard, unique within the entry; a host resolving to a non-public address is refused when used (business: follows the ADR-0107 proxy rule).
- Agent call: when no gateway method is picked, every method is allowed (business: the comment makes methods optional).
- Agent call: the org setting defaults to Allowed for existing and new orgs (business: the requirement says nothing breaks and names no other default).
- Agent call: Duplicate runner copies each secret's mode, hosts, attach and methods with the value (business: same as today's server-side copy).
- Agent call: a non-owner may duplicate an Exposed secret under Owner only (architecture: it is not a new Exposed decision; T3 restricts adding or switching).
- Agent call: a setup test under Forbidden is refused only when its script names an Exposed secret (business: a setup test only receives the secrets its script names).
- Agent call: a secret mode change is audited as "updated a secret on runner <name>" and an org setting change as `org.updated` "updated the organization settings" (business: existing audit rows).
- Agent call: one pure helper `secretChangeNeedsValue(before, after)` in contracts `schemas/env.ts` for API and web form (architecture: the rule exists once, AGENTS.md rule 1).
- Agent call: hosts are compared normalised, so a change in host order or case alone needs no value (testing: it sends the value nowhere new).
- Agent call: the org policy is its own table `org_secret_policies`, not a column on better-auth's `organization` (architecture: the auth schema is better-auth's; `org_plugin_settings` is the existing pattern).
- Agent call: the per-run record is a `runs.delivered_secrets` column, not `run_events`, and setup tests get no record (architecture: `run_events` writers are restricted; the comment says "each run records").
- Agent call: a connection with no recorded method is checked with the plugin's `confirmMethod` against its non-person methods and refused if none confirms (architecture: fail closed; the message says to reconnect).
- Agent call: `checkBrokerHealth` runs in the run and setup-test workflows before `requestSlot`, with a 30 s re-check timer and `patched()`; the gate workflow stays IO-free (architecture: ADR 0109 determinism; the run waits without holding a lease).
- Agent call: step 4 sign-in refresh is a per-run timer whose activity writes back with optimistic concurrency (`SecretStore.replaceIfVersion`) (architecture: two runs of one agent must never both rotate a refresh token).
- Agent call: Codex and OpenCode `auth_json` set `signInFile: true`, and each sets `brokerVerified: true` only in the PR where its CLI refresh smoke check is green (architecture: follows T7's "a CLI passes when its check is green").
- Agent call: the broker swaps only when the slot holds the exact placeholder (architecture: nothing else is ever replaced).
- Agent call: grant values are cached in memory for 10 s (architecture: a rotated token or removed grant takes effect within 10 s).
- Agent call: `RUN_CREDENTIAL_BROKER=off` is refused in production (architecture: fail closed, like `RUN_NETWORK_POLICY=off`). Human call (Dec 21 2026): this refusal and the `on` default land with the cutover (issue 3); before it the switch defaults to `off`, so each earlier sub-issue merges to main without changing production.
- Agent call: `ensureRunNetworkPolicy` takes the policy name from the policy's own metadata on replace, so one create-or-replace helper serves `agentdesk-run-pods` and `agentdesk-broker` (architecture: it now hard-codes `RUN_NETWORK_POLICY_NAME` on replace, so without this change one helper could not serve both policies).
- Agent call: a pod not yet seen in the pod directory is tested with one table of cases run against both the connection-level guard and the per-request source-pod check, through the same helper (testing: the human's answer requires the same handling, and only a shared case keeps them from drifting).
- Agent call: `broker-main.test.ts` gets a case that the health port answers the health request and refuses a proxied request (testing: the human's answer says the health port never proxies, and this file owns the two listeners).
- Agent call: the real-curl Trello case maps `api.trello.com` to the loopback double per request (`--resolve` / `--connect-to`), not through a hosts file (testing: the test touches nothing global).
- Agent call: local dev runs a broker process; with `KUBE_MODE=fake` the pod directory comes from the fake gateway and the source-pod check is skipped (architecture: all fake pods are 127.0.0.1; fake mode is refused in production).
- Agent call: Setup only mode uses a `setup` init container (same image, `RUN_PHASE=prepare`) before the `agent` container, with the same resources, on fresh starts only (architecture: the secret is gone before the agent starts and the pod's effective limit stays the reservation).
- Agent call: the org setting lives on the General page, not a new tab (ui-ux: one org-wide choice; no new route needed).
- Agent call: no mode is preselected on a new secret (ui-ux: "new entries must pick a mode").
- Agent call: the Exposed card is never enabled without the policy read; loading disables it with no reason, a failed read disables it with its reason, and the failure does not replace the tab with an error (ui-ux: the API stays the authority; the policy read is secondary to the list).
- Agent call: a value-only save of an Exposed row is not offered under Forbidden (ui-ux: its runs cannot start anyway).
- Agent call: no confirm dialog when picking Forbidden (ui-ux: a count would need an org-wide read the requirement does not ask for).
- Agent call: the connect method step is shown even for a one-method plugin when that method is refused, and Reconnect opens on the method step with the saved method disabled (ui-ux: the method step is the only place the reason fits; a personal token that can no longer be added cannot be re-added either).
- Agent call: a new `SecretModeFields` component holds the mode cards and Gateway fields (ui-ux: the form roughly triples and the fields need their own states).
- Agent call: on `ConnectionRow` and `AgentRow`, the existing disabled-plugin status wins over "Runs can't use this" (ui-ux: one status message at a time; the disabled plugin is the bigger problem).
- Agent call: all UI copy in `## UI and Storybook` (ui-ux: the requirement gives only the mode and setting names; wording follows the existing Environment, Connections and RunDetail screens).
- Agent call: the project secret-policy query key is `['org', org, 'project', project, 'secret-policy']` (ui-ux: follows the `['org', org]` key convention).
- Agent call: the org Runner secrets section shows only `policy` (not `updatedAt`/`updatedBy`) and has its own Save (ui-ux: no requirement to show them; the policy has its own owner-only PUT).
- Agent call: the API computes `runsRefused` for this deployment and sends it on `ConnectMethodDto`, `ConnectionDto.method` and `AgentPluginDto.capabilities.credentialTypes[]` (ui-ux: the web never sees provider names, config keys or the person flag's logic).
- Agent call: Gateway sub-fields are kept in local state when switching mode and back, and `EnvEntryList` keeps its local-state pattern (ui-ux: no port to TanStack Form in this change).
- Agent call: the Forbidden banner is static, with no live region on first render (ui-ux: accessibility).
- Agent call: the secret form stacks vertically with the mode cards full width under Name and Value (ui-ux: layout).
- Agent call: the Exchanged mode is not shown, not even disabled (ui-ux: the comment marks it later).
- Agent call: the runner duplicate dialog's existing copy line ("Copies its size, variables, secrets and setup script…") stays as is (ui-ux: it stays true, and frontend.md §8 bars rewrites).
- Agent call: a new sensitive coverage group `credential-broker` at 90 lines / 85 branches for `packages/core/src/broker/**` and `apps/worker/src/broker-main.ts` (testing: it holds every org's credentials; the protected file waits for a human).

## Open questions

- None.

## E2E requirements

These rules are requirements. Each is what a user can see at the UI (Runner Environment tab, org General page, Runs list and run detail, run terminal, connect and agent credential forms and rows): every change a person sees reaches them through these screens; the broker, worker and API changes show only through them and through the agent's tool results in the terminal. The feature is done when every case below passes as an e2e spec. Derived from this spec's business rules and ADR 0104, 0107, 0108 and 0109, not from the code.

### Rules

| Id | Category | Rule | Source |
| -- | -------- | ---- | ------ |
| BR-1 | security | When a person attached to a running run's terminal lists the environment and the workspace files, they see placeholders for the code host token, board key and token, agent credential and every Gateway or Setup only secret, never a real value. | spec §Business rules › Rules |
| BR-2 | happy-path | When the agent in a run on a GitHub, GitLab or fake code connection clones, pushes a branch and opens a pull/merge request on the run's repository, each step succeeds and the change request shows on the run. | spec §Business rules › Rules |
| BR-3 | happy-path | When the agent in a run whose ticket is a board card reads that card and its comments, it gets the card, including comments added during the run. | spec §Business rules › Rules |
| BR-4 | permission | When the agent asks for another repository, another board or another card, the request is sent without the credential and the host decides; nothing changes there with the run's access. | spec §Business rules › Rules |
| BR-5 | state-transition | When a run has ended, a request with its old proxy address is refused (407). | spec §Business rules › Rules |
| BR-6 | security | When ticket or repository text holds a placeholder that the agent posts in a comment body, the comment shows the placeholder, not the real value. | spec §Business rules › Rules |
| BR-7 | security | When a code host or board answer echoes a value the broker swapped in, the agent sees the placeholder in its place. | spec §Business rules › Rules |
| BR-8 | state-transition | When the credential broker is unhealthy, a new run stays queued with a reason that says it waits for the credential service, and starts by itself once the broker is healthy. | spec §Business rules › Rules |
| BR-9 | error | When the broker becomes unreachable during a run, the agent's calls fail with a connection error and the run keeps its status. | spec §Business rules › Rules |
| BR-10 | limit | When a run's runner size does not fit the remaining project, org or platform capacity, the run waits with "Waiting for capacity" and never fails with "pod pending for over 120 s". | spec §Business rules › Rules |
| BR-11 | validation | When an admin adds a runner secret, they must pick Gateway, Setup only or Exposed; Save without a mode shows an error. | spec §Business rules › Rules |
| BR-12 | validation | When an admin picks Gateway, they must give 1 to 10 hosts and an attach shape (header with its name, Basic with its user name, or query with its parameter name), and may pick methods; an 11th host, an empty list, a host with a scheme, path or wildcard is refused with a field error. | spec §Business rules › Rules |
| BR-13 | conditional-display | When the Environment tab lists secrets, each row shows its mode, and a Gateway row shows its hosts. | spec §Business rules › Rules |
| BR-14 | persistence | When an existing project is opened after the upgrade, every secret it had shows as Exposed and runs get the real values as before. | spec §Business rules › Rules |
| BR-15 | side-effect | When a run starts on a runner with a Gateway secret, a tool in the pod calling one of its hosts with the placeholder in the named slot gets the host's real answer; the same placeholder sent to another host reaches it unchanged. | spec §Business rules › Rules |
| BR-16 | side-effect | When a run starts on a runner with a Setup only secret, the setup script can read it and the agent's environment does not hold it. | spec §Business rules › Rules |
| BR-17 | validation | When an admin edits a secret so its value would go somewhere new (adds a gateway host, adds a method or clears the methods, changes the attach shape or its header name, header prefix, Basic user name or query parameter name, switches Exposed or Setup only to Gateway, switches Gateway to Setup only, or switches anything to Exposed), Save requires the value again and shows a field error without it; removing a host, removing a method or switching Exposed to Setup only saves without it. | spec §Business rules › Rules |
| BR-18 | permission | When the org setting is Forbidden, nobody (org owner included) can add an Exposed secret or switch one to Exposed; the choice shows disabled with its reason. | spec §Business rules › Rules |
| BR-19 | error | When the org setting is Forbidden and a run starts on a runner that still has an Exposed secret, the run fails before a pod exists and its error names the variable, never its value. | spec §Business rules › Rules |
| BR-20 | permission | When the org setting is Owner only, an org admin who is not an org owner cannot add an Exposed secret or switch an existing secret to Exposed (the Exposed choice is disabled with its reason; a direct request is refused with an error on the mode); an org owner can. | spec §Business rules › Rules |
| BR-21 | permission | When an org owner opens org General, they can change the exposed-secrets setting; an org admin sees it read-only; members and viewers never see it (read needs `secret-policy:read`). | spec §Business rules › Rules |
| BR-22 | side-effect | When an owner changes the setting, the org audit page shows "updated the organization settings". | spec §Business rules › Rules |
| BR-23 | side-effect | When an admin changes a secret's mode or gateway hosts, the project audit page shows "updated a secret on runner <name>", never a value. | spec §Business rules › Rules |
| BR-24 | persistence | When an admin duplicates a runner, each copied secret keeps its mode and gateway settings. | spec §Business rules › Rules |
| BR-25 | error | In production without the operator's opt-in, a run whose code connection uses a personal access token fails before a pod exists with an error naming the connection and saying runs can't use a personal token. | spec §Business rules › Rules |
| BR-26 | error | In production without the operator's opt-in, a run whose agent uses a Codex or OpenCode sign-in type not yet verified fails before a pod exists with the error "Runs can't use the <agent name> agent's <sign-in type label> sign-in here yet." (names the sign-in type and the agent). | spec §Business rules › Rules |
| BR-27 | state-transition | When a parked run is resumed and a refusal in BR-19, BR-25 or BR-26 applies, the resume fails and the run stays parked with the error shown. | spec §Business rules › Rules |
| BR-28 | permission | When a project has a board connection and a run's ticket is on the code side, the run gets no board access (a board call goes out without a credential). | spec §Business rules › Rules |
| BR-29 | isolation | When two runs of different orgs (or projects) run at once, neither run's proxy key or requests reach the other run's repository, card or secrets. | spec §Business rules › Rules |
| BR-31 | conditional-display | When a person opens the connect or replace form for a code host on a production deployment that refuses personal tokens, the personal access token method shows disabled with the reason that runs can't use it; on a deployment that allows it (operator opt-in, or not production) it is enabled as before. | spec §Business rules › Rules |
| BR-32 | conditional-display | When a saved connection uses a personal access token on such a deployment, its row shows "Runs can't use this"; the row loses the marker once the operator opts in. | spec §Business rules › Rules |
| BR-33 | conditional-display | When a person sets an agent's credential on a production deployment that refuses a Codex or OpenCode sign-in file type, that sign-in method shows disabled with its reason, and a saved agent using it shows "Runs can't use this". | spec §Business rules › Rules |
| BR-34 | happy-path | When a connection uses a personal access token in production without opt-in, it stays connected and new tickets from it still arrive; only its runs fail at start (BR-25). | spec §Business rules › Rules |
| BR-35 | happy-path | In production, a run on a GitLab service-account or project access token connection, or a GitHub App connection, starts, pushes and opens its change request as normal. | spec §Business rules › Rules |
| BR-36 | error | In production without the operator's opt-in, a run whose agent uses a refused sign-in file type fails before a pod exists with an error naming the agent (same message as BR-26). | spec §Business rules › Rules |
| BR-37 | permission | When the org setting is Owner only, an org admin who is not owner can still replace the value of an existing Exposed secret, and runs on runners with Exposed secrets (including those set before the upgrade) still start and get the real values. | spec §Business rules › Rules |
| BR-38 | state-transition | When an org owner changes the setting from Allowed to Owner only, existing Exposed secrets stay Exposed and runs using them are unaffected. | spec §Business rules › Rules |
| BR-39 | limit | When a person resumes a parked run or starts a setup test and capacity is just enough for its runner size, the pod starts and never fails with "pod pending for over 120 s", including on a runner whose secrets reach a setup script (Setup only). | spec §Business rules › Rules |
| BR-40 | security | After step 2, when a project's connection comes from a plugin that declares no pod access, a run on it still starts, and a person attached to its terminal sees none of that plugin's credentials or variables in the environment or workspace files. | spec §Business rules › Rules |
| BR-41 | persistence | When the org setting is Forbidden and an admin duplicates a runner that has an Exposed secret, the duplicate is created, keeps that secret as Exposed with its value, shows the same Forbidden notice and row markers as the original, and a run on it fails before a pod exists naming the variable. | spec §Business rules › Rules |

### Test cases

Local cases observe the pod through the fake pod's seams named in the spec's ## Testing: what is in the environment and workspace files is read from the fake pod's per-variable and per-file hash lines in the run's log (`agentdesk: env <NAME> <first 12 hex of sha256(value)>`); a raw value is seen only through `--fake-echo-env`, and a run's placeholder, which is not a secret, is read the same way; a call the agent would make (clone, push, read, call a host) is a `--fake-broker-calls` request. The fake pod logs only `E2E_*` project env, so runner secret names in local cases carry that prefix; mock cases keep their names. The dev fake hosts serve HTTPS on loopback: `localhost:3443` (`FAKE_HOSTS_PORT`) is the fake code host (under `/scm/`) and the fake board (under `/board/`), and `localhost:3444` (`FAKE_GATEWAY_HOST_PORT`) is the credential-checking Gateway host; the local stack's `RUN_EGRESS_ALLOW_CIDRS` covers loopback.

#### BR-1: Terminal sees placeholders only

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-1.1 | positive | local | An org owner signed in; a project with a fake code connection and a fake board connection; the runner has one Gateway secret `E2E_GW_TOKEN` and one Setup only secret `E2E_SETUP_TOKEN` with known test values; a run on a board ticket is running | 1. Open the run detail. 2. Read the run's log: the fake pod's hash lines (`agentdesk: env <NAME> <first 12 hex of sha256(value)>`) for each credential variable (code host token, board key and token, agent credential, `E2E_GW_TOKEN`) and the per-file hash line for the workspace token file. 3. Read each credential variable's value through `--fake-echo-env` | Every credential variable and the workspace token file have a hash line, and each shows a placeholder's hash: none equals the hash of the real code host token, board key, board token, agent credential or the value of `E2E_GW_TOKEN`; each value read through `--fake-echo-env` matches `agentdesk-placeholder-[0-9a-f]{32}` after any prefix |
| TC-1.2 | negative | local | Same as TC-1.1 | 1. Open the run detail. 2. Read the run's log: the fake pod's per-variable and per-file hash lines | There is no agent env hash line for `E2E_SETUP_TOKEN`, or its hash is not that of its real value and its value read through `--fake-echo-env` matches `agentdesk-placeholder-[0-9a-f]{32}` after any prefix; no variable or file hash line equals the hash of its real value |
| TC-1.3 | positive | local | Same as TC-1.1, signed in as a different person who holds `terminal:attach` on the project | 1. Open the run detail. 2. Read the run's log: the per-variable hash lines and the workspace token file's hash line. 3. Read each credential variable's value through `--fake-echo-env` | That person sees the same placeholder hashes as in TC-1.1; no hash equals that of a real value; each value read through `--fake-echo-env` matches `agentdesk-placeholder-[0-9a-f]{32}` after any prefix |

#### BR-2: Clone, push and change request through the broker

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-2.1 | positive | local | A project with a fake code connection on repository R; a ticket on R | 1. Start a run on the ticket whose fake pod makes `--fake-broker-calls` requests that clone R, push a new branch and open a change request on R. 2. Read the run's log. 3. Open the run detail | The log shows the clone, the push and the change request each succeeded; the run detail shows the change request |
| TC-2.2 | positive | local | Same as TC-2.1 | 1. Start a run on the ticket whose fake pod makes a `--fake-broker-calls` request that pushes a branch to R. 2. Open repository R in the dev fake code host | R shows the branch the request pushed |

#### BR-3: Read own board card and its comments

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-3.1 | positive | local | A project with a fake code connection and a fake board connection; a board card C with two comments is the ticket | 1. Start a run on card C whose fake pod makes a `--fake-broker-calls` request that reads C and its comments. 2. Read the run's log | The request's result in the log shows C's title, description and both comments |
| TC-3.2 | state | local | Same as TC-3.1; the run is running | 1. Add a third comment to card C on the dev fake board. 2. Let the fake pod make a `--fake-broker-calls` request that reads C's comments again. 3. Read the run's log | The second request's result now includes the third comment |

#### BR-4: Out-of-scope repository, board or card sent without the credential

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-4.1 | negative | local | A project with a fake code connection on repository R; another repository R2 exists on the same fake code host; a run on a ticket of R is running | 1. Let the fake pod make a `--fake-broker-calls` request that pushes a branch to R2. 2. Read the run's log | The request goes out without the credential and gets the host's 401; R2 shows no new branch |
| TC-4.2 | negative | local | A project with a fake board connection on board B and card C as the ticket; another board B2 and another card C2 on B exist; a run on C is running | 1. Let the fake pod make a `--fake-broker-calls` request that reads card C2. 2. Read the run's log | The request goes out without the credential and gets the host's 401 |
| TC-4.3 | negative | local | Same as TC-4.2 | 1. Let the fake pod make a `--fake-broker-calls` request that reads board B2. 2. Read the run's log | The request goes out without the credential and gets the host's 401 |
| TC-4.4 | negative | local | Same as TC-4.2 | 1. Let the fake pod make a `--fake-broker-calls` request that posts a comment on card C2. 2. Read the run's log | The request goes out without the credential and gets the host's 401; card C2 shows no new comment |
| TC-4.5 | positive | local | A project with a fake code connection on repository R; the dev fake code host serves a public file that no broker route declares; a run on a ticket of R is running | 1. Let the fake pod make a `--fake-broker-calls` request that reads that public path of the code host. 2. Read the run's log | The request goes out without the credential and gets 200; no placeholder reaches the host |

#### BR-5: Old proxy address refused after run end

Not e2e: the local stack's fake pods share loopback; proved by worker int (grant removal on every end path) and broker integration (removed grant → 407) (spec ## Testing).

#### BR-6: Placeholder posted in a comment stays a placeholder

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-6.1 | positive | local | A project with a fake code and a fake board connection; board card C is the ticket | 1. Start a run on card C. 2. Once it is running, read the run's board token placeholder through `--fake-echo-env` and put text holding it into C's description on the dev fake board. 3. With `addBrokerCalls`, make the fake pod's `--fake-broker-calls` request that posts a comment on C whose body is that description text. 4. Open card C on the dev fake board | The new comment shows the placeholder text, not the real board token; the placeholder matches `agentdesk-placeholder-[0-9a-f]{32}` after any prefix |
| TC-6.2 | positive | local | A project with a fake code connection on repository R; a ticket of R | 1. Start a run on the ticket. 2. Once it is running, read the run's code host token placeholder through `--fake-echo-env` and put a file holding it into R on the dev fake code host. 3. With `addBrokerCalls`, make the fake pod's `--fake-broker-calls` request that opens a change request whose body is that file's text. 4. Open the change request on the dev fake code host | The change request body shows the placeholder, not the real token; the placeholder matches `agentdesk-placeholder-[0-9a-f]{32}` after any prefix |

#### BR-7: Echoed value comes back as the placeholder

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-7.1 | positive | local | A project with a fake code connection; the dev fake code host (`localhost:3443`, under `/scm/`) echoes the credential it received in its answer; a run is running | 1. Let the fake pod make a `--fake-broker-calls` request to the fake code host's echoing endpoint with its token placeholder. 2. Read the request's result in the run's log | The answer shows the placeholder where the host echoed the credential, and it matches `agentdesk-placeholder-[0-9a-f]{32}` after any prefix; the real token appears nowhere |
| TC-7.2 | positive | local | A project with a fake board connection; the dev fake board (`localhost:3443`, under `/board/`) echoes the key and token it received; a run on a board card is running | 1. Let the fake pod make a `--fake-broker-calls` request to the fake board's echoing endpoint. 2. Read the request's result in the run's log | The answer shows the board key and token placeholders, each matching `agentdesk-placeholder-[0-9a-f]{32}` after any prefix; no real value |

#### BR-8: Broker unhealthy: run waits and starts by itself

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-8.1 | state | local | A project ready to run; the credential broker is stopped (broker-outage phase on its own stack) | 1. Start a run on a ticket. 2. Open the Runs list. 3. Open the run detail | The run is queued; the list row shows "Blocked: the credential broker is unavailable" with no queue position; the run detail notice shows "No run can start until the credential broker is back. This run starts by itself then." and the hint "Ask your operator to check the credential broker." |
| TC-8.2 | state | local | Same as TC-8.1, with the run queued on the broker wait | 1. Start the credential broker again. 2. Watch the run detail without any other action | The run leaves queued and starts by itself; the blocked note is gone |
| TC-8.3 | negative | local | The broker is healthy | 1. Start a run on a ticket. 2. Open the run detail | The run starts; no credential broker blocked note is shown |

#### BR-9: Broker lost mid-run

Not e2e: a mid-run outage only changes tool errors; proved by broker integration (connection refused) + run workflow test (status unchanged) (spec ## Testing).

#### BR-10: Run that does not fit waits for capacity

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-10.1 | boundary | local | A project whose capacity is just enough for N runs of the runner's size; N−1 runs are running | 1. Start one more run | The run starts |
| TC-10.2 | boundary | local | Same capacity; N runs are running | 1. Start run N+1. 2. Open the Runs list and the run detail | Run N+1 is queued with "Waiting for capacity" |
| TC-10.3 | state | local | Same as TC-10.2, run N+1 waiting for more than 120 s | 1. Watch run N+1 past 120 s. 2. End one of the N running runs | Run N+1 never fails with "pod pending for over 120 s"; after the end it starts |
| TC-10.4 | boundary | local | A project whose org capacity (not project) is the limit; the org is full | 1. Start a run | The run waits with "Waiting for capacity" and does not fail |
| TC-10.5 | boundary | local | The platform pool is full of another org's runs (an exclusive-platform spec, as `resources-admission.spec.ts` TC-19.4 does) | 1. Start a run. 2. Watch it past 120 s. 3. End one of the other org's runs | The run waits with "Waiting for capacity", never fails with "pod pending for over 120 s", and starts after the end |

#### BR-11: Secret mode required

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-11.1 | negative | mock | A project editor with `secret:update`; policy Allowed; runner Environment tab open | 1. Press Add secret. 2. Enter Name `API_KEY` and a 12-character value. 3. Pick no mode under "How runs get it". 4. Press Save | The form stays open with the field error "Pick how runs get this secret." on the mode group; Name kept |
| TC-11.2 | positive | mock | Same | 1. Press Add secret. 2. Look at "How runs get it" | The cards Gateway, Setup only and Exposed show; none is picked |
| TC-11.3 | positive | mock | Same | 1. Add `E2E_SETUP_KEY` with a 12-character value. 2. Pick Setup only. 3. Press Save | The secret is added; its row shows "Setup only" |
| TC-11.4 | positive | mock | Same | 1. Add `DB_PASS` with a 12-character value. 2. Pick Exposed. 3. Press Save | The secret is added; its row shows "Exposed" |
| TC-11.5 | positive | mock | Same | 1. Add `NPM_TOKEN` with a 12-character value. 2. Pick Gateway, Hosts `registry.npmjs.org`, Send it as Header with Header name `Authorization`. 3. Press Save | The secret is added; its row shows "Gateway" and `registry.npmjs.org` |

#### BR-12: Gateway hosts, attach and methods validation

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-12.1 | boundary | mock | Editor with `secret:update`, policy Allowed, add secret form open with Name `GW` and a 12-character value, Gateway picked, Send it as Header with Header name `Authorization` | 1. Leave Hosts empty. 2. Press Save | Field error "Add at least one host." on Hosts; nothing saved; input kept |
| TC-12.2 | boundary | mock | Same | 1. Enter one host `api.example.com`. 2. Press Save | Saved; the row shows "Gateway" and `api.example.com` |
| TC-12.3 | boundary | mock | Same | 1. Enter 10 hosts `h1.example.com` to `h10.example.com`. 2. Press Save | Saved; the row shows the first host and +9 |
| TC-12.4 | boundary | mock | Same | 1. Enter 11 hosts `h1.example.com` to `h11.example.com`. 2. Press Save | Field error "Use 10 hosts or fewer." on Hosts; nothing saved; the 11 hosts kept |
| TC-12.5 | negative | mock | Same | 1. Enter host `https://api.example.com`. 2. Press Save | Field error "Enter the host name without http:// or https://." on Hosts; nothing saved |
| TC-12.6 | negative | mock | Same | 1. Enter host `api.example.com/v1`. 2. Press Save | Field error "Enter the host name without a path." on Hosts; nothing saved |
| TC-12.7 | negative | mock | Same | 1. Enter host `*.example.com`. 2. Press Save | Field error "Enter each host name in full, without *." on Hosts; nothing saved |
| TC-12.8 | positive | mock | Same | 1. Enter host `registry.example.com:8443`. 2. Press Save | Saved; the row shows `registry.example.com:8443` |
| TC-12.9 | negative | mock | Same form, host `api.example.com`, Send it as Header | 1. Leave Header name empty. 2. Press Save | Field error "Enter a header name." on Header name; nothing saved |
| TC-12.10 | positive | mock | Same form, host `api.example.com` | 1. Pick Send it as Header, Header name `Authorization`, Prefix (optional) `Bearer`. 2. Press Save | Saved |
| TC-12.11 | positive | mock | Same form, host `api.example.com` | 1. Pick Send it as Basic and leave User name (optional) empty. 2. Press Save | Saved |
| TC-12.12 | positive | mock | Same form, host `api.example.com` | 1. Pick Send it as Basic with User name `deploy`. 2. Press Save | Saved |
| TC-12.13 | negative | mock | Same form, host `api.example.com` | 1. Pick Send it as Query and leave Parameter name empty. 2. Press Save | Field error "Enter a parameter name." on Parameter name; nothing saved |
| TC-12.14 | positive | mock | Same form, host `api.example.com` | 1. Pick Send it as Query with Parameter name `key`. 2. Press Save | Saved |
| TC-12.15 | positive | mock | Same form, host `api.example.com`, Header `Authorization` | 1. Under Methods tick GET only. 2. Press Save | Saved |
| TC-12.16 | positive | mock | Same form, host `api.example.com`, Header `Authorization` | 1. Leave every Methods box unticked (help "Leave all unticked to add the value for every method."). 2. Press Save | Saved |

#### BR-13: Rows show mode and gateway hosts

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-13.1 | positive | mock | Runner with a Gateway secret on one host `registry.npmjs.org`, a Setup only secret and an Exposed secret; policy Allowed; editor signed in | 1. Open the Environment tab | The rows show "Gateway" with `registry.npmjs.org`, "Setup only" and "Exposed" |
| TC-13.2 | positive | mock | Runner with a Gateway secret on three hosts `a.example.com`, `b.example.com`, `c.example.com` | 1. Open the Environment tab | The row shows "Gateway", `a.example.com` and +2; the full host list is available as the row's title text |
| TC-13.3 | negative | mock | Same runner as TC-13.1 | 1. Open the Environment tab | The Setup only and Exposed rows show no host |
| TC-13.4 | positive | mock | Same runner as TC-13.1; the reader holds `setup:read` but not `secret:update` | 1. Open the Environment tab | The rows show the same mode labels and hosts; no Add, Edit or Remove control |

#### BR-14: Upgraded secrets are Exposed and keep working

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-14.1 | positive | local | A project whose runner has a runner secret `E2E_LEGACY_TOKEN` in the state the upgrade leaves it (mode Exposed, set up by the test) | 1. Open the runner's Environment tab | The `E2E_LEGACY_TOKEN` row shows "Exposed" |
| TC-14.2 | positive | local | Same; org policy Allowed | 1. Start a run on that runner. 2. Read the run's log: the fake pod's hash line for `E2E_LEGACY_TOKEN` | The run starts; the `E2E_LEGACY_TOKEN` hash line shows the hash of its real value |

#### BR-15: Gateway secret swapped for its hosts only

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-15.1 | positive | local | A runner with Gateway secret `E2E_GW_TOKEN` on host H = `localhost:3444` (the dev Gateway host, `FAKE_GATEWAY_HOST_PORT`, which answers 200 only when `Authorization` holds the real `E2E_GW_TOKEN` value and 401 otherwise), Send it as Header `Authorization`; a run on that runner is running | 1. Let the fake pod make a `--fake-broker-calls` request to H with the `E2E_GW_TOKEN` placeholder in the `Authorization` header. 2. Read the request's result in the run's log | The request gets H's 200 answer, not 401; the `E2E_GW_TOKEN` placeholder read through `--fake-echo-env` matches `agentdesk-placeholder-[0-9a-f]{32}` after any prefix |
| TC-15.2 | negative | local | Same; H2 is the fake code host's echo endpoint on `localhost:3443` (`FAKE_HOSTS_PORT`), a different host from H, which echoes the header it received; the code route's slot swaps only the code placeholder | 1. Let the fake pod make a `--fake-broker-calls` request to H2 with the same placeholder in `Authorization`. 2. Read the request's result in the run's log | H2 receives the `E2E_GW_TOKEN` placeholder unchanged: its echo shows the placeholder, matching `agentdesk-placeholder-[0-9a-f]{32}` after any prefix, and not the real value |

#### BR-16: Setup only secret reaches the setup script only

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-16.1 | positive | local | A runner with Setup only secret `E2E_SETUP_TOKEN` and a setup script | 1. Start a run on that runner. 2. Read the run's log | A setup-phase hash line for `E2E_SETUP_TOKEN` shows (its hash, never the value) |
| TC-16.2 | negative | local | Same | 1. Start a run on that runner. 2. Read the run's log: the fake pod's agent env hash lines | No agent env line for `E2E_SETUP_TOKEN` |

#### BR-17: Value needed again when it would go somewhere new

All cases: mock; an editor with `secret:update`, policy Allowed; the Edit form of the named secret is open with the value field empty.

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-17.1 | negative | mock | Exposed secret `DB_PASS` | 1. Pick Gateway, host `api.example.com`, Header `Authorization`. 2. Press Save with no value | Field error "Enter a value." on the value, with the help "Enter the value again: it will go somewhere new." beside it; not saved |
| TC-17.2 | positive | mock | Same as TC-17.1 | 1. Pick Gateway, host `api.example.com`, Header `Authorization`. 2. Enter a 12-character value. 3. Press Save | Saved; the row shows "Gateway" and `api.example.com` |
| TC-17.3 | positive | mock | Exposed secret `DB_PASS` | 1. Pick Setup only. 2. Press Save with no value | Saved; the row shows "Setup only" |
| TC-17.4 | negative | mock | Setup only secret `E2E_SETUP_KEY` | 1. Pick Gateway, host `api.example.com`, Header `Authorization`. 2. Press Save with no value | Field error "Enter a value." on the value, with the help "Enter the value again: it will go somewhere new." beside it; not saved |
| TC-17.5 | negative | mock | Gateway secret `GW` on `a.example.com` | 1. Pick Setup only. 2. Press Save with no value | Field error "Enter a value." on the value, with the help "Enter the value again: it will go somewhere new." beside it; not saved |
| TC-17.6 | negative | mock | Gateway secret `GW` | 1. Pick Exposed. 2. Press Save with no value | Field error "Enter a value." on the value, with the help "Enter the value again: it will go somewhere new." beside it; not saved |
| TC-17.7 | negative | mock | Setup only secret `E2E_SETUP_KEY` | 1. Pick Exposed. 2. Press Save with no value | Field error "Enter a value." on the value, with the help "Enter the value again: it will go somewhere new." beside it; not saved |
| TC-17.8 | negative | mock | Gateway secret `GW` on `a.example.com` | 1. Add host `b.example.com`. 2. Press Save with no value | Field error "Enter a value." on the value, with the help "Enter the value again: it will go somewhere new." beside it; not saved |
| TC-17.9 | positive | mock | Gateway secret `GW` on `a.example.com` and `b.example.com` | 1. Remove host `b.example.com`. 2. Press Save with no value | Saved; the row shows only `a.example.com` |
| TC-17.10 | negative | mock | Gateway secret `GW` with method GET only | 1. Also tick POST. 2. Press Save with no value | Field error "Enter a value." on the value, with the help "Enter the value again: it will go somewhere new." beside it; not saved |
| TC-17.11 | negative | mock | Gateway secret `GW` with methods GET and POST | 1. Untick every method. 2. Press Save with no value | Field error "Enter a value." on the value, with the help "Enter the value again: it will go somewhere new." beside it; not saved |
| TC-17.12 | positive | mock | Gateway secret `GW` with methods GET and POST | 1. Untick POST. 2. Press Save with no value | Saved |
| TC-17.13 | negative | mock | Gateway secret `GW` sent as Header `Authorization` | 1. Switch Send it as to Query with Parameter name `key`. 2. Press Save with no value | Field error "Enter a value." on the value, with the help "Enter the value again: it will go somewhere new." beside it; not saved |
| TC-17.14 | negative | mock | Gateway secret `GW` sent as Header `Authorization` | 1. Change Header name to `X-Api-Key`. 2. Press Save with no value | Field error "Enter a value." on the value, with the help "Enter the value again: it will go somewhere new." beside it; not saved |
| TC-17.15 | negative | mock | Gateway secret `GW` sent as Header `Authorization`, Prefix `Bearer` | 1. Change Prefix to `Token`. 2. Press Save with no value | Field error "Enter a value." on the value, with the help "Enter the value again: it will go somewhere new." beside it; not saved |
| TC-17.16 | negative | mock | Gateway secret `GW` sent as Basic, User name `deploy` | 1. Change User name to `ci`. 2. Press Save with no value | Field error "Enter a value." on the value, with the help "Enter the value again: it will go somewhere new." beside it; not saved |
| TC-17.17 | negative | mock | Gateway secret `GW` sent as Query, Parameter name `key` | 1. Change Parameter name to `token`. 2. Press Save with no value | Field error "Enter a value." on the value, with the help "Enter the value again: it will go somewhere new." beside it; not saved |

#### BR-18: Forbidden: no new Exposed secret for anyone

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-18.1 | permission | mock | Org policy Forbidden; signed in as an org owner with `secret:update` | 1. Open the runner Environment tab. 2. Press Add secret | The Exposed card is disabled with "Exposed secrets are turned off for this organization."; Gateway and Setup only are enabled |
| TC-18.2 | permission | mock | Org policy Forbidden; signed in as an org admin (not owner) with `secret:update` | 1. Open the Environment tab. 2. Press Add secret | The Exposed card is disabled with "Exposed secrets are turned off for this organization." |
| TC-18.3 | permission | mock | Org policy Forbidden; org owner; runner with Gateway secret `GW` | 1. Edit `GW` | The Exposed card is disabled with its reason |
| TC-18.4 | permission | mock | Org policy Forbidden; org owner; runner with Exposed secret `DB_PASS` | 1. Edit `DB_PASS` | The Exposed card is disabled, no mode is picked, and the help "Exposed secrets are turned off for this organization. Pick Gateway or Setup only." shows |
| TC-18.5 | positive | mock | Org policy Allowed; org admin with `secret:update` | 1. Press Add secret | The Exposed card is enabled |
| TC-18.6 | positive | mock | Org policy Forbidden; runner with one Exposed secret `DB_PASS` | 1. Open the Environment tab | A banner "Exposed secrets are turned off for this organization" with "Runs on this runner fail to start until you switch its exposed secrets to Gateway or Setup only, or remove them." shows above the list; the `DB_PASS` row shows "Turned off" |
| TC-18.7 | negative | mock | Org policy Forbidden; runner with no Exposed secret | 1. Open the Environment tab | No Forbidden banner; no "Turned off" marker |

#### BR-19: Forbidden + Exposed secret: run fails naming the variable

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-19.1 | negative | local | Org owner added Exposed secret `E2E_DB_PASS` (value `test-dbpass-not-real-1`) to the runner while Allowed, then set the org policy to Forbidden | 1. Start a run on that runner. 2. Open the run detail | The run fails; the failure line reads "Exposed secrets are turned off for this organization: E2E_DB_PASS"; `test-dbpass-not-real-1` appears nowhere on the page |
| TC-19.2 | positive | local | Org policy Forbidden; the runner has only Gateway and Setup only secrets | 1. Start a run on that runner | The run starts |
| TC-19.3 | state | local | Same as TC-19.1; then `E2E_DB_PASS` switched to Setup only | 1. Start a run on that runner | The run starts |

#### BR-20: Owner only: only org owners add or switch to Exposed

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-20.1 | permission | local | Org policy Owner only; signed in as an org admin who is not owner, with `secret:update` on the project | 1. Open the runner Environment tab. 2. Press Add secret | The Exposed card is disabled with "Only an organization owner can add an exposed secret." |
| TC-20.2 | permission | local | Same admin | 1. Send `POST /api/runners/:runnerId/env-secrets` with `{ name: "E2E_DB_PASS", value: "test-dbpass-not-real-1", mode: "exposed" }` | 409 problem with an error at pointer `/mode`; no value in the body; the Environment tab shows no `E2E_DB_PASS` |
| TC-20.3 | permission | local | Same admin; runner has Gateway secret `GW` | 1. Edit `GW` | The Exposed card is disabled with its reason |
| TC-20.4 | permission | local | Same admin; runner has Gateway secret `GW` | 1. Send `PUT /api/runners/:runnerId/env-secrets/GW` with `{ mode: "exposed", value: "test-gw-not-real-1" }` | 409 problem with an error at pointer `/mode`; `GW` still shows "Gateway" |
| TC-20.5 | permission | local | Org policy Owner only; signed in as an org owner | 1. Add secret `E2E_DB_PASS` with a 12-character value and pick Exposed. 2. Press Save | Saved; the row shows "Exposed" |
| TC-20.6 | permission | local | Org policy Owner only; org owner; runner has Gateway secret `GW` | 1. Edit `GW`, pick Exposed, enter a 12-character value. 2. Press Save | Saved; the row shows "Exposed" |
| TC-20.7 | positive | local | Org policy Allowed; the same org admin who is not owner | 1. Add secret `E2E_DB_PASS` with Exposed and a 12-character value. 2. Press Save | Saved; the row shows "Exposed" |

#### BR-21: Who sees and edits the org exposed-secrets setting

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-21.1 | permission | local | Signed in as the org owner; setting Allowed | 1. Open org General. 2. In "Runner secrets", under "Exposed secrets", pick Owner only. 3. Press the section's Save | A toast "Saved" shows; after reload the section shows Owner only |
| TC-21.2 | permission | local | Signed in as an org admin (not owner); setting Owner only | 1. Open org General | The "Runner secrets" section shows "Owner only" as text and the note "Only an organization owner can change this."; no control to change it |
| TC-21.3 | permission | local | Signed in as an org member | 1. Open org General | No "Runner secrets" section |
| TC-21.4 | permission | local | Signed in as an org viewer | 1. Open org General | No "Runner secrets" section |
| TC-21.5 | positive | local | Org owner; setting Allowed | 1. Open org General. 2. Pick Forbidden. 3. Press Save | Help "Runs on a runner that still has an exposed secret fail to start, naming the secret." shows when Forbidden is picked; toast "Saved"; reload shows Forbidden |

#### BR-22: Setting change is audited

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-22.1 | positive | local | Org owner; setting Allowed | 1. On org General set Exposed secrets to Owner only and Save. 2. Open the org audit page | A new entry by the owner reads "updated the organization settings" |

#### BR-23: Secret mode or host change is audited

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-23.1 | positive | local | Editor; runner `build` has Exposed secret `E2E_DB_PASS` (value `test-dbpass-not-real-1`) | 1. Edit `E2E_DB_PASS`, pick Setup only, Save. 2. Open the project audit page | A new entry reads "updated a secret on runner build"; `test-dbpass-not-real-1` appears nowhere on the page |
| TC-23.2 | positive | local | Editor; runner `build` has Gateway secret `GW` on `a.example.com` and `b.example.com` | 1. Edit `GW`, remove `b.example.com`, Save. 2. Open the project audit page | A new entry reads "updated a secret on runner build"; no value shown |

#### BR-24: Duplicate keeps each secret's mode and gateway settings

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-24.1 | positive | local | Editor with `setup:update` and `secret:update`; runner `build` with Gateway secret `GW` on `a.example.com` and `b.example.com`, Send it as Header `Authorization`, method GET | 1. Desk > Runners > Duplicate `build`. 2. Open the copy's Environment tab. 3. Edit `GW` | The `GW` row shows "Gateway", `a.example.com` and +1; the Edit form shows both hosts, Header `Authorization` and GET ticked |
| TC-24.2 | positive | local | Same editor; runner `build` with Setup only secret `E2E_SETUP_KEY` and Exposed secret `E2E_DB_PASS` | 1. Duplicate `build`. 2. Open the copy's Environment tab | `E2E_SETUP_KEY` shows "Setup only"; `E2E_DB_PASS` shows "Exposed" |
| TC-24.3 | positive | local | Same as TC-24.2 | 1. Duplicate `build`. 2. Start a run on the copy. 3. Read the run's log: the fake pod's hash line for `E2E_DB_PASS` | In the copy's run, the `E2E_DB_PASS` hash line shows the hash of its real value |
| TC-24.4 | permission | local | Org policy Owner only; an org admin who is not owner, with `setup:update` and `secret:update`; runner `build` with Exposed secret `E2E_DB_PASS` | 1. Duplicate `build`. 2. Open the copy's Environment tab | The copy is created; `E2E_DB_PASS` shows "Exposed" |

#### BR-25: Production personal-token connection refused at run start

Not e2e: production config cannot run locally (dev mode); proved by `config.test.ts` + worker int with production config injected (no Job, no grant, error names the connection); the UI half is BR-31/BR-33 mock (spec ## Testing).

#### BR-26: Production unverified sign-in type refused at run start

Not e2e: production config cannot run locally (dev mode); proved by `config.test.ts` + worker int with production config injected (error names the agent and its sign-in type) (spec ## Testing).

#### BR-27: Resume under a refusal stays parked

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-27.1 | state | local | Policy Allowed; runner has Exposed secret `E2E_DB_PASS`; a run on it started and was parked with Stop session (paused); the org owner then set the policy to Forbidden | 1. Open the run detail. 2. Press Resume | The terminal area shows a line starting "Resume failed" that names `E2E_DB_PASS` and not its value; the headline still reads "Stopped: can be resumed for …"; Resume stays enabled; the run status stays paused |
| TC-27.2 | state | local | Same as TC-27.1, then `E2E_DB_PASS` switched to Setup only | 1. Open the run detail. 2. Press Resume | The run resumes and is running again |

#### BR-28: Code-side ticket run gets no board access

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-28.1 | negative | local | A project with a fake code connection and a fake board connection; the ticket is an issue on the code side; a run on it is running | 1. Let the fake pod make a `--fake-broker-calls` request that reads any card on the fake board. 2. Read the run's log | The board request goes out without a credential and gets the host's 401 |
| TC-28.2 | negative | local | Same | 1. Read the run's log: the fake pod's per-variable hash lines | No hash line for a board key or token variable (not even a placeholder) is present |

#### BR-29: Two orgs' runs cannot reach each other

Not e2e: needs two pods with distinct addresses; proved by broker integration with two orgs, two grants, swapped keys and pods (spec ## Testing).

#### BR-31: Refused personal-token method on the connect form

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-31.1 | positive | mock | Production deployment refusing personal tokens; a code host plugin offering a personal access token method and an App method; a person who may add connections | 1. Add connection. 2. Pick the plugin | The method step shows the personal access token method disabled with "Runs can't use this here: it stores a personal credential. Pick another way, or ask your operator to allow it."; the App method is selectable |
| TC-31.2 | positive | mock | Same deployment; a plugin whose only method is the personal access token | 1. Add connection. 2. Pick the plugin | The method step shows anyway, with the method disabled and its reason; Continue is disabled |
| TC-31.3 | positive | mock | Same deployment; a saved connection made with the personal access token method; its plugin also offers an App method | 1. Reconnect the connection | The pane opens on the method step with the personal access token method disabled and its reason; the App method can be picked |
| TC-31.4 | negative | mock | Deployment with the operator opt-in | 1. Add connection. 2. Pick the same plugin | The personal access token method is enabled with no reason |
| TC-31.5 | negative | mock | Non-production deployment | 1. Add connection. 2. Pick the same plugin | The personal access token method is enabled with no reason |
| TC-31.6 | positive | mock | Refusing deployment; saved personal-token connection whose plugin has no other method | 1. Reconnect the connection | The reason shows and reconnecting is not available |

#### BR-32: Saved personal-token connection marked

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-32.1 | positive | mock | Refusing deployment; a saved connection made with a personal access token, plugin enabled | 1. Open Desk > Connections | The row's status shows "Runs can't use this" beside its health |
| TC-32.2 | negative | mock | Deployment with the operator opt-in; same connection | 1. Open Desk > Connections | No "Runs can't use this" marker |
| TC-32.3 | negative | mock | Refusing deployment; a saved GitHub App connection | 1. Open Desk > Connections | No marker on that row |
| TC-32.4 | negative | mock | Refusing deployment; a saved personal-token connection whose plugin is disabled | 1. Open Desk > Connections | The row shows the existing disabled-plugin status, not "Runs can't use this" |

#### BR-33: Refused sign-in type on the agent form and row

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-33.1 | positive | mock | Production deployment refusing the Codex "Sign-in file (auth.json)" sign-in type; the Codex plugin offers it and an API key type | 1. Desk > Agent > Add. 2. Look at Authentication | The "Sign-in file (auth.json)" option is disabled with "Runs can't use this sign-in type here yet. Pick another, or ask your operator to allow it."; the API key type can be picked |
| TC-33.2 | positive | mock | Same deployment; an agent plugin whose only type is the refused sign-in file | 1. Desk > Agent > Add | The reason shows under Credential; Save is disabled |
| TC-33.3 | positive | mock | Same deployment; a saved Codex agent using "Sign-in file (auth.json)", plugin enabled | 1. Open Desk > Agent | The agent row and the saved credential show "Runs can't use this" |
| TC-33.4 | positive | mock | Same as TC-33.3 | 1. Replace the credential | Only allowed types can be picked; "Sign-in file (auth.json)" is disabled with its reason |
| TC-33.5 | negative | mock | Deployment with the operator opt-in; same saved agent | 1. Open Desk > Agent. 2. Desk > Agent > Add | No marker; "Sign-in file (auth.json)" is enabled |
| TC-33.6 | negative | mock | Refusing deployment; same saved agent whose plugin is disabled | 1. Open Desk > Agent | The row shows the existing "Unavailable", not "Runs can't use this" |
| TC-33.7 | positive | mock | Production deployment refusing the OpenCode sign-in file type; the OpenCode plugin offers its "Credentials file" type and an API key type | 1. Desk > Agent > Add with the OpenCode plugin. 2. Look at Authentication | "Credentials file" is disabled with "Runs can't use this sign-in type here yet. Pick another, or ask your operator to allow it."; the API key type can be picked |

#### BR-34: Personal-token connection keeps taking tickets

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-34.1 | positive | local | Local (non-production) stack; a project whose code connection was made with the fake code host's "Pasted token" method | 1. Create a new issue on the dev fake code host. 2. Open the project's tickets | The connection shows as connected; the new ticket arrives |
| TC-34.2 | positive | local | Same | 1. Start a run on that ticket | The run starts (outside production the personal-token refusal is off) |

#### BR-35: GitLab service account, project token and GitHub App run in production

Not e2e: production config cannot run locally; proved by worker int with production config; the real clone, push and PR/MR creation is BR-2 (local), the `proxy-server.test.ts` GitHub and GitLab cases and the CI smoke step 2 (spec ## Testing).

#### BR-36: Production refused sign-in type fails at start

Not e2e: production config cannot run locally (dev mode); proved by worker int with production config injected (spec ## Testing).

#### BR-37: Owner only: admin keeps Exposed secrets working

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-37.1 | permission | local | Org policy Owner only; runner has Exposed secret `E2E_DB_PASS` (added by the owner); signed in as an org admin who is not owner with `secret:update` | 1. Edit `E2E_DB_PASS`; the Exposed card stays picked and enabled. 2. Enter a new 12-character value. 3. Press Save | Saved; the row still shows "Exposed" |
| TC-37.2 | positive | local | Same; value replaced by the admin with `test-dbpass-not-real-2` | 1. Start a run on that runner. 2. Read the run's log: the fake pod's hash line for `E2E_DB_PASS` | The run starts; the `E2E_DB_PASS` hash line shows the hash of `test-dbpass-not-real-2` |
| TC-37.3 | positive | local | Org policy Owner only; runner has a runner secret `E2E_LEGACY_TOKEN` in the state the upgrade leaves it (mode Exposed, set up by the test) | 1. Start a run on that runner. 2. Read the run's log: the fake pod's hash line for `E2E_LEGACY_TOKEN` | The run starts; the `E2E_LEGACY_TOKEN` hash line shows the hash of its real value |

#### BR-38: Allowed to Owner only leaves Exposed secrets alone

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-38.1 | state | local | Policy Allowed; runner has Exposed secret `E2E_DB_PASS` | 1. As org owner, set Exposed secrets to Owner only on org General and Save. 2. Open the runner's Environment tab | `E2E_DB_PASS` still shows "Exposed"; no banner and no "Turned off" marker |
| TC-38.2 | state | local | Same, after the change | 1. Start a run on that runner. 2. Read the run's log: the fake pod's hash line for `E2E_DB_PASS` | The run starts; the `E2E_DB_PASS` hash line shows the hash of its real value |

#### BR-39: Resume and setup test with just-enough capacity start

| Case | Type | Env | Given | Steps | Expected |
| ---- | ---- | --- | ----- | ----- | -------- |
| TC-39.1 | boundary | local | A paused run; the remaining capacity is exactly the runner's size | 1. Open the run detail. 2. Press Resume | The pod starts and the run is running; it never fails with "pod pending for over 120 s" |
| TC-39.2 | boundary | local | No run holds capacity beyond leaving exactly the runner's size free | 1. Start a setup test on the runner | The setup test starts and completes; it never fails with "pod pending for over 120 s" |
| TC-39.3 | boundary | local | Same capacity; the runner has a Setup only secret named in its setup script | 1. Start a setup test on the runner | The setup test starts and completes; it never fails with "pod pending for over 120 s" |

#### BR-40: Plugin without pod access

Not e2e: the local stack's plugins all declare `podAccess`, and a test-only plugin in the stack would be shipped surface; proved by worker int (`run.activities.int.test.ts`, `setup-test.activities.int.test.ts`) and `host.test.ts` (spec ## Testing).

#### BR-41: Forbidden duplicate keeps Exposed secrets

Not e2e: the copy path is BR-24 (local) and the refusal is BR-19 (local); proved by api int (201, Exposed kept, `exposedSecrets` > 0) and worker int (run on the duplicate fails naming the variable) (spec ## Testing).

### Open questions

- None.
