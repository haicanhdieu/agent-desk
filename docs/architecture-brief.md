# Agent Desk: architecture brief

How Agent Desk is built: its parts, how one run flows through them, the data model and the code layout. For what the product does, who uses it, and the roles and permissions, see the [product brief](./product-brief.md).

Checked against the code at commit `d7c8a500` (2026-12-29). This is an overview. The [ADRs](adr/README.md) hold the binding decisions, and the [conventions](conventions/README.md) hold the coding rules.

**Status:** a proof of concept heading toward a multi-tenant product. Everything below exists in the code unless it is marked **Planned** or **Partial**.

## 1. The short version

Agent Desk turns a ticket comment or a schedule into a run of a coding agent. Each run gets its own Kubernetes Job. People can watch the run and type into its terminal.

Five ideas explain most of the design:

1. **The control plane and the sandbox are separate.** The API and worker are trusted. The run pod executes untrusted code and is fenced off from the database, Temporal and the API inside the cluster.
2. **Temporal drives, Postgres records.** Each run is one Temporal workflow. The `runs` table is what the UI reads.
3. **Real credentials stay out of the pod where possible.** A credential broker adds them to outgoing requests. Section 6 lists the exceptions.
4. **Postgres enforces the organization boundary.** Row-level security (RLS) hides other organizations' rows even if a query forgets to filter.
5. **Providers are plugins.** Code hosts, ticket boards, agents and login methods sit behind one SDK.

## 2. High-level architecture

```mermaid
flowchart TB
  browser["Browser<br/>apps/web (React SPA)"]
  tracker["Code host or ticket board"]
  model["Model API"]

  subgraph control["Control plane (trusted)"]
    api["API<br/>apps/api"]
    worker["Worker<br/>apps/worker"]
    broker["Credential broker<br/>worker image, own process"]
    temporal["Temporal"]
    pg[("Postgres")]
    secrets[("Secret store<br/>Kubernetes Secrets")]
    grants[("Per-run grants<br/>separate namespace")]
  end

  subgraph runs["Runs namespace (untrusted code)"]
    pod["Run pod, one Job per run<br/>images/runner: agent CLI in tmux"]
    vol[("Per-run volume")]
  end

  browser -- "REST, SSE, WebSocket" --> api
  tracker -- "signed webhooks" --> api
  worker -- "polling, status comments" --> tracker
  api --> pg
  api --> secrets
  api -- "start, signal, update" --> temporal
  temporal -- "tasks" --> worker
  worker --> pg
  worker --> secrets
  worker -- "write grant" --> grants
  grants --> broker
  worker -- "create Job, follow logs" --> pod
  api -- "exec for the terminal" --> pod
  pod --- vol
  pod -- "requests with placeholders" --> broker
  broker -- "real credential added" --> tracker
  broker -- "real credential added" --> model
```

Some points the picture does not show:

- **Only hosts named in the run's grant go through the broker.** Other public hosts are reached directly, or through a gateway container when the runner's network access is limited.
- **The API and worker never call each other.** They share Postgres, Temporal and the secret store.
- **The browser never holds Kubernetes credentials.** The API relays terminal bytes.
- **The web app and API must share one origin.** Something outside this repo has to provide that routing in a deployment. Locally, the Vite proxy does it.

### One run, from ticket to result

This is a webhook run that goes well. Polling differs only at the start: the worker reads new comments and calls the same intake function. Schedules have their own intake and no ticket.

```mermaid
sequenceDiagram
  autonumber
  participant T as Code host or board
  participant A as API
  participant D as Postgres
  participant W as Worker (Temporal)
  participant K as Run pod
  participant B as Broker
  participant U as Browser

  T->>A: POST /webhooks/:provider/:orgId/:connectionId
  A->>A: Verify signature (no database access yet)
  A->>D: Route, check author and owner, insert queued run
  A->>W: Start RunWorkflow run-{runId}
  A-->>T: 202 run created
  W->>W: Check broker health, ask the resource gate for a slot
  W->>D: Status starting
  W->>B: Write the run's grant (as a Secret)
  W->>K: Create Secret, volume and Job
  W->>T: Comment "started"
  K-->>W: Status, activity and transcript lines on stdout
  W->>D: Redact, store, NOTIFY run_status
  D-->>A: LISTEN run_status
  A-->>U: Server-sent events
  K->>B: git, gh and model calls with placeholders
  B->>T: Same call with the real credential
  U->>A: Open terminal WebSocket
  A->>A: Check origin, session, terminal permission, run state
  A->>K: exec agentdesk-attach (joins tmux)
  K-->>U: Terminal bytes, relayed by the API
  K-->>W: Agent declares done
  W->>D: Status done
  Note over W,K: Finish, or the idle time runs out
  W->>K: End session, delete Job and Secret
  W->>D: Status succeeded, session kept for a while
  W->>T: Comment with the result
```

What happens when things go differently:

- **Temporal is down at intake.** The run stays `queued`. A sweep every 30 seconds starts runs that have no workflow.
- **No capacity.** The run waits as `queued` with a reason. A single `ResourceGateWorkflow` admits all runs and setup tests against platform, organization and project CPU and memory limits ([ADR-0109](adr/0109-capacity-and-admission.md)).
- **The agent has a question.** The run becomes `idle`. If nobody answers in time, it is parked as `paused`: the pod is deleted and the volume is kept. A resume starts a new pod on the same volume.
- **The pod dies after the agent started.** The run is normally parked, not failed, and can resume itself a limited number of times.

Run statuses are `queued`, `starting`, `running`, `idle`, `done`, `paused`, and the final `succeeded`, `failed`, `cancelled`, `timed_out` and `expired`. The full rules are in [ADR-0108](adr/0108-run-lifecycle.md), and intake is in [ADR-0106](adr/0106-ticket-intake-and-triggers.md).

## 3. Tech stack

Versions are the major versions in the manifests. For packages below 1.0, the minor version is shown too.

| Area               | Technology                                                                      | Used for                                                                             |
| ------------------ | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Language, runtime  | TypeScript 6 and 7, Node.js 22, tsx 4                                           | All packages. TypeScript 7 runs the type check. API and worker run source via `tsx`. |
| Workspace          | pnpm 10, Turborepo 2, devbox                                                    | Monorepo, task running, pinned local tools                                           |
| API                | NestJS 11 on Fastify 5, `ws` 8                                                  | HTTP, webhooks, server-sent events, terminal WebSocket                               |
| Contracts          | Zod 4                                                                           | API schemas, validation at boundaries, typed client                                  |
| Workflows          | Temporal SDK 1 (server from the Temporal CLI 1 image)                           | Run lifecycle, timers, schedules, capacity gate                                      |
| Database           | PostgreSQL 18 (local compose), Drizzle ORM 0.45, `pg` 8                         | Data, RLS, `LISTEN/NOTIFY` for live updates                                          |
| Auth               | better-auth 1                                                                   | Sessions, sign-in, organizations                                                     |
| Kubernetes         | `@kubernetes/client-node` 2                                                     | Jobs, Secrets, volumes, logs, exec, network policy                                   |
| Web                | React 19, Vite 8, TanStack Router 1, Query 5 and Form 1                         | Single-page app                                                                      |
| Terminal, Markdown | xterm.js 6, Streamdown 2, Mermaid 11                                            | Browser terminal, transcript and diagram rendering                                   |
| UI workshop        | Storybook 10                                                                    | Source of truth for the UI                                                           |
| Observability      | OpenTelemetry 2, pino 10                                                        | Optional traces, API logs                                                            |
| Tests              | Vitest 5, Testcontainers 12, Playwright 1, MSW 2                                | Unit, integration on real Postgres, e2e, mocked API                                  |
| Code quality       | ESLint 10, Prettier 3                                                           | Lint and format                                                                      |
| Agent CLIs         | Claude Code 2, Codex 0.179, OpenCode 2, Gemini CLI 0.74, GitHub Copilot CLI 1.0 | Installed in the runner image, exact versions pinned per plugin                      |
| Delivery           | Docker images, GitHub Actions, GitHub Container Registry                        | Four arm64 images: `api`, `worker`, `web`, `runner`                                  |

**Deployment manifests: none in this repo.** There is no Helm chart, Kustomize or Terraform. `docker-compose.yml` and `process-compose.yaml` are for local development only. **Planned:** one Helm chart delivered by Flux, with a values file per target. See [ADR-0113](adr/0113-build-ci-and-deployment.md).

Local development needs no cluster. `KUBE_MODE=fake`, the default, replaces Kubernetes with a fake pod process and keeps secrets in files. Production refuses that mode.

## 4. Main components

### Apps

| Component     | Responsibility                                                                                                                                                                           |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api`    | Every HTTP route, sign-in, access checks, webhook intake, server-sent events, terminal relay. It asks workflows to change a run's status and never writes the status of an existing run. |
| `apps/worker` | Temporal workflows (decisions and timers) and activities (all I/O): starts pods, follows logs, posts comments, polls, cleans up.                                                         |
| Broker        | Second entry point of the worker image (`src/broker-main.ts`). Proxies pod requests and swaps placeholders for credentials. It has no database access.                                   |
| `apps/web`    | The SPA. It uses permissions only to show or hide controls. The API decides.                                                                                                             |

### Packages

| Package               | Responsibility                                                                                                                                           |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/contracts`  | Zod schemas, route table, permission list, `routeAccess` table, typed client. API changes start here.                                                    |
| `packages/core`       | Intake and routing, plugin registry and host, `KubeGateway`, pod spec, `SecretStore`, broker, network gateway, capacity rules, redaction, configuration. |
| `packages/db`         | Drizzle schema, SQL migrations, `withOrg`, cross-tenant functions, notifications.                                                                        |
| `packages/plugin-sdk` | The plugin contract and the test kit that every plugin runs.                                                                                             |
| `images/runner`       | The image each run pod starts from: entrypoint, tmux session, status commands, agent CLIs.                                                               |

### Layering rules

Arrows show which workspace packages may be imported:

```mermaid
flowchart LR
  web["apps/web"] --> contracts["packages/contracts"]
  api["apps/api"] --> core["packages/core"]
  worker["apps/worker"] --> core
  api --> db["packages/db"]
  worker --> db
  api --> contracts
  worker --> contracts
  core --> db
  core --> contracts
  core --> sdk["packages/plugin-sdk"]
  core -- "builtin.ts only" --> plugins["plugins/*"]
  plugins --> sdk
```

- No app imports another app. `db`, `contracts` and `plugin-sdk` import no workspace package.
- One exception: the API's development routes import the fake plugin (`plugins/fake-scm`).
- **Partial enforcement:** ESLint and `scripts/check-plugin-boundaries.ts` check the plugin, SDK and broker boundaries. The other rules rely on package manifests and review.

More in [ADR-0100](adr/0100-system-architecture-and-layering.md) and [architecture conventions](conventions/architecture.md).

### Provider plugins

Shared code uses neutral words such as connection, code, board and agent. Provider code belongs in `plugins/`, one package per plugin:

| Kind                             | Packages                                              | What it provides                                                                    |
| -------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Connector (`*-scm`, `*-tracker`) | GitHub, GitLab (code and board); Jira, Trello (board) | Connecting, webhooks, tickets, comments, repositories, user lookup                  |
| Agent (`*-agent`)                | Claude Code, Codex, OpenCode, Gemini CLI, Copilot CLI | Models, credentials, launch settings, and a `runner/` folder of scripts for the pod |
| Login (`*-login`)                | GitHub, GitLab, Google, Keycloak, OIDC                | Sign-in endpoints and profile mapping                                               |
| Development only                 | `fake-scm`                                            | A local code host and board. Production refuses it.                                 |

How it fits together:

- **A plugin is a manifest plus a runtime.** The manifest is data: names, form fields, help text, secret shapes. The web app renders it without knowing the provider.
- **Agent plugins preview repository plugins.** Claude Code, Codex and OpenCode each name the config files they read and parse them for the API, so the runner's setup tab can list, per agent, what a run will install ([ADR-0114](adr/0114-plugin-availability.md)). Gemini CLI and GitHub Copilot CLI install none.
- **Plugins declare pod access.** `podAccess` lists the hosts, paths and credentials a run may use. The worker turns it into the broker grant. No declaration means no access.
- **Installing is a build and config choice.** `packages/core/src/providers/builtin.ts` lists the packages in the build. `PROVIDER_PLUGINS` selects connectors and agents. Platform and organization switches can then turn those off. Login methods are set up by platform admins instead.
- **The contract is versioned.** `CONTRACT_VERSION` is `2.23.0`. A connector or agent with another major version is not loaded; a login plugin with one stops the API at boot.

More in [ADR-0105](adr/0105-provider-plugins-and-connections.md) and [ADR-0114](adr/0114-plugin-availability.md). To build one, see the [agent plugin runbook](runbooks/build-an-agent-plugin.md).

### Sandbox and access checks

The run sandbox, the credential broker, access checks and plugin isolation are in [section 6](#6-security).

## 5. Data model

The schema has 50 tables: 33 tenant tables and 17 outside RLS. The diagrams show the important ones with only their key columns.

### Organization and access

```mermaid
erDiagram
  organization ||--o{ member : has
  user ||--o{ member : "belongs through"
  organization ||--o{ projects : "owns (org_id)"
  organization ||--o{ roles : "owns (org_id)"
  roles ||--o{ role_permissions : contains
  roles ||--o{ role_assignments : "granted by"
  user ||--o{ role_assignments : receives
  projects |o--o{ role_assignments : "may scope"
  roles ||--o{ invitations : offers

  role_assignments {
    uuid org_id
    text user_id
    uuid role_id
    text scope_type "org or project"
    uuid project_id "null for org scope"
  }
```

`org_id` on tenant tables is a plain column. It has no foreign key to `organization`. RLS and `withOrg` give it meaning.

### Project configuration

```mermaid
erDiagram
  projects ||--o{ connections : owns
  connections |o--o{ projects : "code side"
  connections |o--o{ projects : "board side"
  connections ||--o{ provider_user_mappings : maps
  projects ||--o{ agents : has
  projects ||--o{ runners : has
  projects ||--o{ rules : has
  agents |o--o{ rules : "used by"
  runners |o--o{ rules : "used by"
  runners ||--o{ runner_network_profiles : limits
  runners |o--o{ project_env_vars : holds
  runners |o--o{ setup_script_versions : holds

  projects {
    uuid id
    uuid org_id
    uuid code_connection_id
    text repo_path
    uuid board_connection_id
    text board_path
  }
  rules {
    text trigger_type "command or schedule"
    jsonb trigger_config
    text skill_name "or prompt"
    text owner_user_id
  }
  agents {
    text provider "agent plugin"
    text model
    text credential_secret_name "a name, not a value"
  }
```

- A **connection** belongs to one project. The project can use it for code, for its board, or for both.
- A **rule** is what the UI calls a spawner: a command or schedule that starts runs.
- A **runner** is a named environment: size, variables, setup script and network access.

### Runs

```mermaid
erDiagram
  projects ||--o{ runs : has
  projects |o--o{ inbound_events : receives
  inbound_events |o--o{ runs : starts
  rules |o--o{ runs : triggers
  agents |o--o{ runs : executes
  runners |o--o{ runs : hosts
  user |o--o{ runs : owns
  runs |o--o{ runs : "origin of"
  runs ||--o{ run_events : logs
  runs ||--o{ run_transcript_entries : records
  runs ||--o{ run_activity : reports
  runs ||--o{ run_usage_entries : costs
  runs ||--o{ run_change_requests : creates
  runs ||--o{ run_comment_claims : claims

  runs {
    uuid id
    uuid org_id
    uuid project_id
    int number "per project"
    text status
    text ticket_ref "null for schedule or manual"
    text owner_user_id
    text workflow_id
    timestamptz session_expires_at
  }
```

- **Runs keep a snapshot.** Agent name, model, prompt, trigger and ticket title are copied at intake, so later edits do not change history.
- **Duplicates are blocked by unique keys.** One comment, or one schedule tick, starts at most one run.
- **Secret values are never stored in Postgres.** Rows hold metadata, and in some cases the Secret's name.

### Other tables

| Group                         | Tables                                                                                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Intake                        | `webhook_targets`, `poll_cursors`, `pending_triggers`                                                                                                  |
| Run extras                    | `run_activity_state`, `run_blocked_sites`, `terminal_leases`                                                                                           |
| Setup tests                   | `setup_tests`, `setup_test_events`                                                                                                                     |
| Organization settings, audit  | `resource_allocations`, `org_plugin_settings`, `org_secret_policies`, `audit_log`                                                                      |
| Platform (no RLS)             | `platform_admins`, `platform_login_methods`, `platform_audit_log`, `platform_org_allocations`, `platform_plugin_settings`, `platform_prompt_templates` |
| Shared catalogs (no RLS)      | `role_templates`, `role_template_permissions`, `model_price_versions`, `model_prices`                                                                  |
| Sign-in, better-auth (no RLS) | `user`, `session`, `account`, `verification`, `organization`, `member`, `invitation`                                                                   |

The product's own invitations are in `invitations`, a tenant table. `invitation` belongs to better-auth, and its invitation routes are turned off.

Tenant isolation, including RLS and `withOrg`, is in [section 6](#6-security).

## 6. Security

Two parts: how the platform protects itself and its tenants, and how a run pod is contained. The pod gets more detail because it runs hostile input on purpose. Known gaps are listed at the end of each part. The rules for contributors are in the [security conventions](conventions/security.md).

### 6.1 Platform security

#### Trust boundaries and threats

| Boundary                          | Main threat                                                | Main defence                                                             |
| --------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------ |
| Internet to API                   | Forged webhooks, stolen or cross-site sessions             | Signatures, session guard, origin check on the terminal                  |
| Organization to organization      | Reading or changing another tenant's data                  | RLS, access guard, one broker grant per run                              |
| Project to project                | An admin of one project reaching another                   | Access guard and `project_id` filters. RLS does not help here.           |
| Ticket and repository text to run | Prompt injection, script injection                         | Trigger rules, text passed as data, the run pod as the sandbox           |
| Run pod to control plane          | Stealing credentials, reaching the database or the cluster | No service account token, NetworkPolicy, credential broker               |
| Plugins to platform               | Buggy or malicious provider code                           | Few inputs and a guarded `fetch`. It is **not** a sandbox (see Plugins). |

The API, worker, broker, Temporal, Postgres and the Kubernetes API are trusted. Whoever controls the API or worker can reach the secrets of every tenant.

#### Authentication and sessions

- **Sign-in goes through login plugins.** Platform admins set them up in the app. better-auth runs inside the API and keeps sessions in Postgres. Password sign-in exists only for dev login, which production refuses.
- **Sign-up is by invitation.** A new user needs a verified email and a pending invitation or a platform admin entry. Sign-in never links a new method to an existing user by email.
- **Only listed `/auth` endpoints answer** (`apps/api/src/auth/allowed-paths.ts`). The rest return 404.
- **Provider tokens are dropped** at sign-in and never stored.
- **Cookie flags, session lifetime and sign-in rate limits are better-auth's defaults.** The code does not set its own. The API works out the client address itself, and trusts `X-Forwarded-For` only from `TRUSTED_PROXY_CIDRS`.
- **First-run setup needs a one-time code** from the secret store. It is compared in constant time and deleted after use.

More in [ADR-0103](adr/0103-identity-sign-in-and-orgs.md).

#### How access is enforced

Roles and permissions are described in the [product brief](./product-brief.md). Technically:

1. Every contract route has an entry in `packages/contracts/src/route-access.ts`. A missing entry fails the type check, and an unknown `/api` route is refused.
2. A global guard (`apps/api/src/auth/session.guard.ts`) checks the session and that the organization named by the page is the active one.
3. `checkTenantAccess` then checks membership, suspension, and whether the user holds the permission at all. This happens before any id lookup.
4. Only then does it load the target's project and owner. A target outside the user's scope answers 404. One that is visible but not allowed answers 403.
5. Open run and project event streams are re-checked every 30 seconds, and open terminals every 60 seconds. **Gap:** setup-test event streams are not re-checked.

Changes made through the tenant API are written to `audit_log`, without secret fields. Webhooks have no session and rely on the provider's signature. The exact guard order is in [ADR-0104](adr/0104-access-control-rbac.md).

#### How tenant isolation works

1. **Every tenant table has `org_id` and one policy.** `org_isolation` allows a row only when `org_id` equals the database setting `app.org_id`. RLS is also forced on the table owner.
2. **`withOrg(db, orgId, fn)` sets that value** for one transaction only, so it cannot leak through the connection pool. Outside `withOrg`, a tenant table returns no rows.
3. **The app's database role is weak.** `agentdesk_app` cannot bypass RLS and owns no tables. Migrations run as a different role, `agentdesk_owner`.
4. **The organization comes from a trusted place:** the session, a workflow input or a verified webhook route. It never comes from a request body.
5. **Cross-tenant reads are rare and narrow.** Six `SECURITY DEFINER` functions cover intake routing, two sweeps, invitations and platform statistics. They return only ids, counts and times.
6. **Tests guard the rule.** A catalog test fails if a table with `org_id` lacks the policy.

**RLS separates organizations, not projects.** Project isolation is application code: the guard checks the project, and queries also filter by `project_id`.

**Known gap:** no lint rule stops code from querying a tenant table without `withOrg`. Such a query returns nothing, so it fails safe.

Two intake details: `inbound_events` accepts rows with no organization, for events that match no project, and no tenant can read those rows. Tables outside RLS must be filtered by hand.

More in [ADR-0102](adr/0102-tenancy-and-data-access.md) and [database conventions](conventions/database.md).

#### Secrets

- **Values live in Kubernetes Secrets**, written through `SecretStore` (`packages/core/src/secrets/`). Postgres holds only metadata and names. Local fake mode uses files instead.
- **Writes are one way.** The API never returns a saved credential. The UI shows only that it is set.
- **Three places hold values:** the app namespace (the originals), the broker namespace (a copy of what one run may use) and the per-run Secret (what the pod may see).
- **Workflows carry ids, not values.** Activities read secrets themselves, so values stay out of Temporal's history.
- **Encryption at rest is up to the cluster.** Nothing in this repo sets it or checks it.

#### Redaction

The worker masks run output before storing it (`packages/core/src/redact.ts`). It knows the run's own secrets, common encodings of them, private keys and known token shapes. It covers logs, transcripts, notes, the final prompt and ticket comments.

This is a backstop, not a control. It matches literal text, so a secret that is split up or encoded in an unusual way slips through. Secrets over 256 characters are masked only as written. Plain project variables and live terminal bytes are not redacted.

#### Webhooks

- Each connection has its own URL and secret. The plugin verifies the signature in constant time before any database access. A missing secret is a refusal.
- After that, the payload must belong to that connection, and only that connection's project can start a run.
- Unique keys on the delivery and on the comment stop replays from starting a second run. Only GitLab's signature also covers a timestamp, with a 5 minute limit.

Code: `apps/api/src/intake/webhooks.controller.ts` and each plugin's `src/webhook.ts`. More in [ADR-0106](adr/0106-ticket-intake-and-triggers.md).

#### Untrusted text

Ticket text, comments, branch names, repository files and pod output are all treated as hostile.

- **Not everyone can start a run.** A commenter must be trusted by the plugin, mapped to an Agent Desk user, and hold `run:create` on the project. GitHub trusts owners, members and collaborators. Jira and Trello trust anyone who can comment, so there the mapping is the real gate.
- **Text is passed as data.** The prompt and setup script reach the pod as environment values. They are never built into a command, a Kubernetes name or SQL.
- **Code from forks is refused.** A run on a change request whose head is in a fork fails before any token exists.
- **The web app never runs it.** Markdown is sanitized, and nginx sends a strict Content-Security-Policy.

None of this stops prompt injection itself. An allowed user can point a run at a ticket that a stranger wrote. The run pod is what limits the damage.

#### Terminal

Attaching is the same as having a shell in the pod, so it has its own checks (`apps/api/src/terminal/terminal.gateway.ts`):

- The `Origin` header must be present and match the public origin.
- The caller needs a session and `terminal:attach` on the run's project. Members can attach only to their own runs.
- The API runs one fixed command in the pod. The browser never sees a pod name or a Kubernetes credential.
- At most 4 terminals per run, counted in Postgres across API replicas.

More in [ADR-0110](adr/0110-live-view-terminal-sse-transcript.md).

#### Plugins

- **Plugins see little.** They get their configuration, a guarded `fetch`, a clock, a logger and the connection in use. They get no database or secret store access.
- **The guarded `fetch` blocks private addresses**, also after DNS lookup and on every redirect.
- **Only built-in plugins load.** They are listed in `packages/core/src/providers/builtin.ts`.
- **They are not isolated.** Plugins run inside the API and worker processes and can use Node directly. Running them in their own process is **not built** ([ADR-0105](adr/0105-provider-plugins-and-connections.md)).

#### Platform gaps

- **Terminal attaches are not in `audit_log`.** They are only in the API's own log. What people type is not recorded.
- **A terminal stays open if its re-check fails with an error**, such as a database outage. Event streams close in that case.
- **No rate limit on API routes or webhooks**, apart from sign-in. Sign-in limits are counted per API replica.
- **Temporal may run without authentication.** Production requires a client certificate or API key, unless the operator sets `TEMPORAL_ALLOW_PLAINTEXT`. Anyone who reaches such a Temporal can control every tenant's workflows.
- **Not built in CI:** dependency vulnerability scanning, secret scanning, build provenance and policy checks on manifests.

### 6.2 Runner pod security

#### The threat

A run pod holds an AI agent that reads text strangers may have written, and it can run any command. Claude Code, Codex, Gemini CLI and GitHub Copilot CLI start with their own permission prompts and sandbox switched off, because the pod is the sandbox. Repository hooks, setup scripts and agent plugins run there too.

So the design assumes the code in the pod is hostile. It must not reach the cluster, other runs or real credentials, and it must end on time.

#### The pod and its connections

This is a run whose setup and agent containers are both limited, the default for a new runner:

```mermaid
flowchart LR
  api["API<br/>terminal relay"]
  worker["Worker"]
  dns["Cluster DNS"]
  internal["Postgres, Temporal, API,<br/>Kubernetes API, metadata, other pods"]

  subgraph pod["Run pod: no service account token, no inbound network"]
    setup["setup<br/>init container, own locked room"]
    agent["agent<br/>agent CLI in tmux, own locked room"]
    gw["gateway sidecar<br/>checks host and path"]
    vol[("Run volume<br/>/workspace")]
  end

  broker["Credential broker<br/>separate namespace"]
  known["Code host, board, model API"]
  sites["Allowed public sites"]

  api -- "exec, through the Kubernetes API" --> agent
  worker -- "create Job, read logs" --> pod
  setup --- vol
  agent --- vol
  setup -- "Unix socket" --> gw
  agent -- "Unix socket" --> gw
  gw -- "hosts in the grant" --> broker
  broker -- "real credential added" --> known
  gw -- "other allowed hosts" --> sites
  gw --> dns
  pod -. "blocked by NetworkPolicy" .-x internal
```

A container with **Full** network access has no gateway. It calls the broker itself for hosts in the grant, and reaches any other public host directly.

#### Controls

`podJob` in the table is the function in `packages/core/src/kube/job-spec.ts` that builds every run and setup-test pod.

| Control              | What it does                                                                                                                                                            | Where                                                 |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| User                 | Runs as uid and gid 10001, never root. The gateway is uid 10002.                                                                                                        | `podJob`                                              |
| Capabilities         | All dropped. No privilege escalation.                                                                                                                                   | `podJob`                                              |
| Seccomp              | `RuntimeDefault`. A limited `setup` or `agent` uses `agentdesk/room.json`, which also allows `unshare` and `setns` to build its room.                                   | `podJob`, `images/runner/seccomp/room.json`           |
| Service account      | Token not mounted. Service environment variables are off.                                                                                                               | `podJob`                                              |
| Kernel isolation     | Uses the runtime class the operator names. Production needs one, or an explicit opt-out.                                                                                | `podJob`, `packages/core/src/config.ts`               |
| User namespace       | `hostUsers: false`, only if the operator turns it on. Off by default.                                                                                                   | `podJob`, `packages/core/src/config.ts`               |
| CPU, memory, storage | Limits on `setup` and `agent`. Defaults are 2 CPU, 2Gi memory and 4Gi temporary storage; the runner's size replaces the first two.                                      | `podJob`, `packages/core/src/config.ts`               |
| Time                 | The Job is killed at its time allowance plus 120 seconds. It never retries. The limit is 24 hours by default and 7 days at most; Auto requeue can extend a working run. | `podJob`                                              |
| Filesystem           | One volume per run at `/workspace`. The token file is read-only. The container's own root filesystem is **writable**.                                                   | `podJob`                                              |
| Untrusted text       | Passed only as environment values, with `$` escaped.                                                                                                                    | `podJob`, `images/runner/entrypoint.sh`               |
| Network fence        | Nothing connects in. Out: cluster DNS, the broker and public addresses. Private, metadata and reserved ranges are blocked, apart from ranges the operator opens.        | `packages/core/src/kube/network-policy.ts`            |
| Locked room          | A limited container runs in its own user and network namespace. The gateway's socket is the only way out. If the room cannot be made, the start fails.                  | `images/runner/room.sh`, `room-relay.pl`              |
| Site rules           | Checks host, port and path of each request, per container. Looks up only allowed names.                                                                                 | `packages/core/src/gateway/`                          |
| Credential broker    | Adds real credentials outside the pod, on allowed routes only.                                                                                                          | `packages/core/src/broker/`                           |
| Agent settings       | For Claude Code, Codex, Gemini CLI and Copilot CLI, Agent Desk's hooks are system-level settings under `/etc`; Gemini CLI also starts with the repository untrusted.    | `images/runner/Dockerfile`, `plugins/*-agent/runner/` |
| Image                | The base image is pinned by digest and agent CLIs by exact version. Extra tools are checked by SHA-256.                                                                 | `images/runner/`                                      |

#### Containers

All containers use the runner image. Which ones a pod has depends on the run:

| Container     | When                                                               | Role                                                                    |
| ------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| `gateway`     | Setup or agent network access is None or Limited                   | Sidecar and only way out. Alone holds the site rules and its own CA key |
| `fetch-tools` | Fresh start, tools needed, and the container installing is limited | Downloads tools before any repository code exists                       |
| `setup`       | Fresh start with a setup script, or with plugins in setup          | Clones, runs the setup script, then exits                               |
| `agent`       | Always                                                             | Runs the agent and serves the terminal                                  |

#### Network access

Each runner has two settings, one for setup and one for the agent:

- **None:** only what the run itself needs: its repository, ticket, model API and Gateway secret hosts.
- **Limited:** the same, plus listed sites and, if ticked, package managers. This is the default for a new runner.
- **Full:** any public address.

Before it creates a limited pod, the worker asks the cluster in a dry run whether it keeps the pod's shared memory limit, and refuses the start if not. Changes apply to the next pod, not a running one.

#### Credentials: what the pod can see

The broker is a separate process in its own namespace. For each pod start the worker writes a **grant**: the allowed routes, the real values and a hash of a new proxy key. The pod gets placeholders. The broker swaps in the real value only when the host, method and path match a route.

The broker also checks that the caller's address is the live pod of that exact run. It masks real values in the replies to those requests, and it always verifies the other side's TLS certificate.

| Credential                                   | In the pod?                                                        |
| -------------------------------------------- | ------------------------------------------------------------------ |
| Code host, board and agent credentials       | Placeholder only                                                   |
| Codex, OpenCode and Gemini CLI sign-in files | A rebuilt file with placeholders and no stored refresh token       |
| **Gateway** project secrets                  | Placeholder only                                                   |
| **Setup only** project secrets               | Real value, in the `setup` container only                          |
| **Exposed** project secrets                  | Real value, readable by the agent                                  |
| The run's own broker proxy key               | Yes in a Full container. In a limited pod only the gateway has it. |
| App private keys, webhook and login secrets  | Never                                                              |
| Database, Temporal or Kubernetes credentials | Never                                                              |

An organization can restrict or forbid Exposed secrets. The broker is on by default, and production refuses to turn it off. With it off, in development, real tokens are in the pod.

#### Lifetime and cleanup

- **Every start is a new pod** with a new proxy key, placeholders and CA.
- **When the pod ends**, the worker removes the grant first, then the Job and its Secret. The broker may serve a removed grant for up to 10 seconds more, because it caches grants.
- **The volume can outlive the pod.** A paused run keeps it for 7 days by default, and a finished run for 1 day. Cancelled, failed and timed-out runs lose it at once.
- **A daily job deletes leftovers:** Jobs, Secrets, volumes and grants with no live run.

#### Attach access

A person who attaches joins the agent's tmux session. They can type, run commands and read everything the agent can, Exposed secrets included. There is no read-only attach. In a limited pod the terminal enters the same locked room, so it has the same network limits.

#### Runner gaps

**Not protected, by design or by choice:**

- **The agent can misuse what it is allowed to use.** It can use a brokered credential on every route in its grant while the run lives. On GitHub that covers the whole API of the run's repository, including merging. With an admin's personal token it could change webhooks or deploy keys, and that outlasts the run.
- **GraphQL is not limited to the repository.** It reaches whatever the connection's token can reach, on GitHub and GitLab.
- **Data can leave.** An allowed site can receive data. With Full access, so can any public host, and DNS lookups are open too.
- **Setup only secrets can leak through the volume.** Anything the setup script writes there, the agent can read.
- **Pod output can be forged.** The agent can print Agent Desk's own status lines. That should affect only its own run.
- **A run can start another run** by posting a comment with a command. The usual owner, permission and run limits still apply.

**Depends on the cluster. The code does not check it:**

- **Kernel isolation.** Agent Desk ships no kernel sandbox. The config checks only that a runtime class is named, not that it is gVisor or Kata. With `RUN_POD_ALLOW_SHARED_KERNEL=true`, pods share the node's kernel.
- **NetworkPolicy.** It works only if the cluster's network plugin enforces it. The worker applies it once at start and does not notice if it is deleted later. In `external` mode it is not checked at all.
- **Disk size.** The volume size is a request. Whether it is a hard cap depends on the storage class.
- **Permissions and namespaces.** The service accounts, their RBAC and the broker's deployment come from the platform. This repo has no manifest for them.

**Not built:**

- A read-only root filesystem, and a process count limit set by Agent Desk.
- A Pod Security label and ResourceQuota for the runs namespace.
- A check that `RUNNER_IMAGE` is pinned by digest. A tag is accepted.
- A signature on status lines, to tell real ones from forged ones.

**Not proven yet:**

- **The locked room on real Kubernetes or gVisor.** CI runs a list of escape attempts on Docker only. A person must run the [cluster check](runbooks/network-access-cluster-check.md) on each cluster.
- **The refusal when a node lacks the seccomp profile.** The worker looks for an error text that has not been seen on a real cluster.
- **A second barrier inside a limited pod.** If the room has a hole, only the NetworkPolicy is left, and it allows public addresses.
- **The broker against real providers.** CI uses fake hosts.

More in [ADR-0107](adr/0107-run-sandbox-and-secrets.md).

## 7. Folder structure

```text
agent-desk/
├── apps/
│   ├── api/                 NestJS API
│   │   ├── src/             one folder per area: access, auth, intake, runs, sse, terminal, ...
│   │   └── test/            integration tests
│   ├── worker/
│   │   └── src/
│   │       ├── workflows/   Temporal workflows (no I/O)
│   │       ├── activities/  all side effects
│   │       ├── main.ts      worker process
│   │       └── broker-main.ts  credential broker process
│   └── web/
│       ├── src/
│       │   ├── app/         router, routes, shell
│       │   ├── features/    data hooks and page logic
│       │   ├── screens/     full screens, no data fetching
│       │   ├── components/  shared components with stories
│       │   ├── ds/          design system
│       │   └── mocks/       mocked API
│       ├── design/          stories for planned UI
│       └── e2e/             Playwright specs (mock and local)
├── packages/
│   ├── contracts/src/       schemas, routes, permissions, client
│   ├── core/src/            intake, router, providers, kube, broker, gateway, secrets, ...
│   ├── db/
│   │   ├── src/schema/      Drizzle tables
│   │   └── migrations/      SQL, append-only
│   └── plugin-sdk/src/      plugin contract and testkit
├── plugins/                 one package per plugin
│   ├── <name>-scm/          github, gitlab, fake
│   ├── <name>-tracker/      jira, trello
│   ├── <name>-agent/        claude, codex, opencode, gemini-cli, github-copilot-cli (each with runner/)
│   └── <name>-login/        github, gitlab, google, keycloak, oidc
├── images/runner/           run pod image: Dockerfile, entrypoint, agents, seccomp
├── docs/
│   ├── adr/                 architecture decisions
│   ├── conventions/         coding rules
│   └── runbooks/            how-tos
├── scripts/                 dev, CI, smoke tests, broker gate, releases
├── .github/workflows/       CI, image publishing, promotion, releases
├── .agent/                  skills and model tiers for coding agents
├── AGENTS.md                rules for contributors and agents
├── docker-compose.yml       local Postgres and Temporal
└── process-compose.yaml     local process order
```

## 8. Limits worth knowing

- **One gate admits everything.** The resource gate is a single workflow, which could become a bottleneck at larger scale.
- **Images are arm64 only.** There are no amd64 builds.
- **Provider names still leak in places.** Some web code and the shared redaction patterns name GitHub. The web app builds some repository and issue links as `github.com` whatever the provider ([ADR-0101](adr/0101-web-app.md)).
- **Capacity is declared, not measured.** The platform pool is set in environment variables, and nothing compares it with the real cluster.

## 9. Where to read next

| Topic                              | ADR                                                   |
| ---------------------------------- | ----------------------------------------------------- |
| Web app                            | [0101](adr/0101-web-app.md)                           |
| Sign-in and organizations          | [0103](adr/0103-identity-sign-in-and-orgs.md)         |
| Terminal, live updates, transcript | [0110](adr/0110-live-view-terminal-sse-transcript.md) |
| Agents, prompts, usage and cost    | [0111](adr/0111-agents-models-prompts-usage.md)       |
| Skills                             | [0112](adr/0112-skills-store-and-writes.md)           |
| Running it locally                 | [Local development runbook](runbooks/local-dev.md)    |
| Preparing a cluster                | [Platform setup runbook](runbooks/platform-setup.md)  |
