<!-- dev-plan: kind=plan id=multi-provider-projects rev=1 hash=4e623a8baf5c spec=docs/superpowers/specs/2026-12-04-multi-provider-projects-design.md spec-hash=3b04d0dc3842 -->
# Multi-provider Projects Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A project links one repository and one board from any installed provider (GitHub, GitLab, Jira, Trello) through provider plugins on a plugin SDK; people sign in once (GitHub or an operator OIDC provider), link several accounts per tool on a Profile page, and start runs from any board.

**Architecture:** A new `@agentdesk/plugin-sdk` package (plain-data Zod types, `PluginError`, test kit) is the only channel to independent plugin packages under `plugins/*`. `packages/core` gains a provider registry (`PROVIDER_PLUGINS`) and a plugin host that binds one connection's credential from SecretStore; every api/worker caller moves from the old `AdapterRegistry` to the host, then the old adapters are deleted. Phases: 1 = SDK, GitHub, GitLab, fakes, Connections, repo+board setup; 2 = OIDC sign-in, linked accounts, Profile; 3 = Jira, Trello, mixed projects; 4 = invitation chain re-check.

**Tech Stack:** NestJS/Fastify, better-auth (`genericOAuth`), Temporal, Drizzle/Postgres (RLS, `withOrg`), Zod, Vite/TanStack Router/Query, Storybook, Playwright (mock and local), Vitest, POSIX shell (runner image).

**Spec:** `docs/superpowers/specs/2026-12-04-multi-provider-projects-design.md`

## Global Constraints

- Layering: `apps → core → db → contracts`, plus `core → plugin-* → plugin-sdk → zod` and `core → plugin-sdk`; `web → contracts` only. A plugin package's `package.json` lists only `@agentdesk/plugin-sdk` and `zod` (devDeps: the repo's existing `vitest`, `typescript`); no plugin imports `@agentdesk/contracts|core|db` or an app. The only app import of a plugin package is the api dev module using `@agentdesk/plugin-fake/dev`.
- Package names `@agentdesk/plugin-sdk` (`packages/plugin-sdk`) and `@agentdesk/plugin-<provider>` (`plugins/<provider>`); private workspace packages, not published. No other new dependency; the `glab` CLI is the only new runner tool. Plugins use `fetch` and Zod only.
- SDK is plain data: every method input/output is a Zod-parseable value (no Buffer, no class instance); raw webhook bodies are base64 strings. Failures are one `PluginError { code: 'reauth'|'unavailable'|'rate_limited'|'not_found'|'conflict'|'bad_signature' }`, never provider text.
- `PROVIDER_PLUGINS` default `github-code,github-board`; an unknown id is refused at boot; a plugin of an unsupported `contractVersion` major is left out with an operator log line.
- Connection credentials and per-connection webhook secrets live in SecretStore under `org-{orgId}-connection-{connectionId}`, never in Postgres, logs, events, errors, DTOs or commits. Linked accounts store no token.
- Health labels: `working | needs_reconnect | unavailable`; stored `suspended` and `revoked` both read `needs_reconnect`; `unavailable` is computed at read time when no installed plugin serves the connection. Nothing is deleted when a plugin is removed.
- Webhooks: `POST /webhooks/:provider` (deployment-wide secret, GitHub App) and `POST /webhooks/:provider/:orgId/:connectionId` (per-connection secret); signature checked in constant time by the plugin before any database read or write; no secret → 401; unknown provider → 404.
- Tickets and change requests are stored and shown by the provider's own id string (`#12`, `!5`, `ABC-12`, `FB-12`); internal `TicketKind` stays `issue | pr`; `runs.ticket_number` is kept but no longer written or read.
- `linked_accounts`: unique `(provider, external_id)`, plain index `(user_id, provider)` (not unique), no RLS, no token columns. Refusal copy: "That {Provider} account is already linked to another Agent Desk user." and "@{login} is already linked to you."
- Access: every new route has a `routeAccess` entry and passes `checkTenantAccess`, except the two browser callbacks and `GET /api/auth-methods` (public, allow-listed). Connections: org `connection:read` / `connection:create`; projects create: org `project:create`; `/api/me/linked-accounts*` and `/api/providers`: `user`, own rows only. No change to `packages/contracts/src/access.ts`. ADR-0036 guard order; never 403 for another org's record.
- Migrations: 0055 (phase 1), 0056 (Task 29: `runs.change_request_ref`), 0057 (phase 2), 0059 (phase 3; 0058 went to #422); phase 4 has none. Never edit an applied migration.
- UI copy is taken verbatim from the spec's "UI and Storybook › Copy" and screen sections; tokens only; StatusTone ok/warn/off for working/needs reconnect/unavailable. Plugin logos are path data painted by `ProviderMark` in currentColor with a monogram fallback, never markup.
- Storybook first is a blocker from the spec, not an ordering preference: every task that implements or wires UI depends on the Storybook task for that UI.
- Sensitive paths (`review:sensitive`): webhooks, connection credentials/refresh, auth (OIDC, linking), `resolve_project`, migrations, runner tools, intake owner lookup. Protected files (`coverage-thresholds.json`, `coverage-baseline.json`, `.github/workflows/ci.yml`) wait for a human.
- No real sleeps; inject the Clock; sort lists before asserting.

## Review Focus

- A webhook for a connection whose plugin was removed, whose org was deleted or whose secret is missing: 404 or 401 with no database query, never 500. Pinned in Task 15.
- In-flight runs started before migration 0055 still post results with digit refs (`12`): the GitHub and fake plugins accept `12` and `#12`. Pinned in Task 6 and Task 8.
- Existing GitHub App connections have no SecretStore entry: the host binds an empty credential and they keep working with no owner action (BR-28). Pinned in Task 5 and Task 16.
- A link callback whose state is not bound to the signed-in user and the provider, or has expired (10 minutes), is refused and adds no row, and so is a replayed state (the nonce cookie set at start is cleared at the callback). Pinned in Task 41.
- Hostile provider text (repo/board names, ticket titles, account logins with markup or shell metacharacters) is shown as text and never reaches a job spec; a manifest logo with non-path data falls back to the monogram. Pinned in Task 13, Task 23 and Task 7.

Agent call: one `ProviderPackage` export per provider package exposes its connect, webhook and capability parts; capability plugin ids are `<provider>-<capability>` matched exactly against the ids the installed packages generate, so the board-only fake's board plugin is `fake-board-board` and `fake-board` means the `fake` provider's board (reason: T8 per-capability ids without ambiguity).
Agent call: a provider's identity capability is installed whenever any of its code/board plugins is installed (reason: the spec default `github-code,github-board` must still give GitHub linked accounts, BR-27).
Agent call: the registry validates manifests at boot and creates a provider's runtime lazily on first use (reason: plugin skeletons can merge before their implementation without breaking boot).
Agent call: `CreateProjectRequest` keeps `connectionId` as a deprecated alias of `codeConnectionId`, and an absent board pair means the code connection and repo path (reason: TC-28.1 runs `run.spec.ts` and `e2e-local.ts` unchanged; BR-9 default).
Agent call: `ProjectDto` gets `boardLinkRequired` (spec) plus `codeLinkRequired` (reason: BR-36 names each unlinked provider of a mixed project).
Agent call: migration split 0055 = `board_path`, `ticket_side`, `change_request_url`, ref rewrite, `resolve_project`; 0056 = `runs.change_request_ref` (Task 29); 0057 = `linked_accounts`; 0059 = `poll_cursors.side` (reason: one migration per phase that changes the schema).
Agent call: `GET /api/auth-methods` is registered outside the route table (public, allow-listed like `/auth`), with `SignInMethodsDto` in contracts (reason: routeAccess has no public scope).
Agent call: GitHub and fake provider code is copied into the plugin packages in phase 1 and the old `packages/core/src/adapters/{github,fake}` are deleted in Task 22 once no caller uses them (reason: callers move in parallel tasks).
Agent call: `PluginError` carries an optional fixed `reason` code for the skill and repo-file errors core already distinguishes (reason: no provider text, keeps `SkillConflictError` etc.).
Agent call: there is no Helm chart in this repo (ADR-0017 delivers it elsewhere); config keys go to `.env.example` and `docs/runbooks/platform-setup.md` (reason: spec lists "chart" but nothing exists here to edit).
Agent call: `ENABLE_FAKE_PROVIDER` is replaced by fake ids in `PROVIDER_PLUGINS`; config refuses any `fake*` id in production (reason: one switch for installed plugins).
Agent call: dev-login also writes a `linked_accounts` row for the `fake` handle (reason: existing local e2e authors keep starting runs after phase 2).
Agent call: new ADRs are 0045 (provider plugin SDK), 0046 (runner tools), 0047 (sign-in vs linked accounts).
Agent call: the Storybook tasks are chained because they share `canvas.json`, `screens/storyIds.ts` and `scripts/parity.mjs`; they also add the `@/mocks` fixtures, MSW handlers and mock scenarios their screens use.
Agent call: the Setup1 step-rail and OrgConnectionsUnavailable fixes are made in stories only; the `.dc.html` boards are not edited (spec: "fixed in the Storybook work, not in the boards").

---

## Phase 1: plugin SDK, GitHub, GitLab, fakes, Connections, repository + board setup

<!-- dev-plan:graph:begin -->
## Task graph

Generated by `dev-plan.mjs graph --write` from each task's **Depends on:** line. Do not edit it by hand.
Tasks in the same wave touch no common file and can be built in parallel; a task starts when everything it depends on is merged.

| Wave | Task | Depends on |
| ---- | ---- | ---------- |
| 1 | Task 1: Plugin SDK package, plugin package skeletons and boundary guards | none |
| 1 | Task 3: Contracts for providers, connections, project board and run refs | none |
| 1 | Task 4: Phase 1 migration: project board, run side and change request, provider refs, resolve_project by side | none |
| 2 | Task 2: Plugin SDK test kit | Task 1 |
| 2 | Task 5: Core provider registry, plugin host, config and redaction | Task 1, Task 3 |
| 2 | Task 12: ADR 0045 provider plugin SDK, with the Jira and Trello paper review | Task 1 |
| 2 | Task 23: Storybook: Connections components and screen | Task 3 |
| 2 | Task 37: Phase 2 migration: linked accounts with backfill | Task 4 |
| 3 | Task 6: GitHub plugin: client, connect, webhook, board and identity | Task 2 |
| 3 | Task 8: Fake plugin: store, code, board and webhook | Task 2 |
| 3 | Task 10: GitLab plugin: client, connect, webhook, board and identity | Task 2 |
| 3 | Task 13: Runner tools installed at pod start | Task 1, Task 12 |
| 3 | Task 14: Core intake on the plugin host | Task 4, Task 5 |
| 3 | Task 24: Storybook: repository and board setup, project menu, banners and desk panel | Task 23 |
| 3 | Task 26: Web: Connections page | Task 23 |
| 4 | Task 7: GitHub plugin: code | Task 6 |
| 4 | Task 9: Fake plugins: connect ways, identity, fake-board provider and dev controls | Task 8 |
| 4 | Task 11: GitLab plugin: code and the glab runner tool | Task 10 |
| 4 | Task 25: Storybook: ticket refs and run refs | Task 24 |
| 4 | Task 27: Web: repository and board setup step | Task 24 |
| 4 | Task 28: Web: project health, board line and desk Repository and board tab | Task 24, Task 26 |
| 5 | Task 15: API webhooks: deployment-wide and per-connection routes | Task 9, Task 14 |
| 5 | Task 16: API providers and connections on the plugin host | Task 5, Task 9 |
| 5 | Task 17: API project create and read with repository and board | Task 4, Task 5, Task 9 |
| 5 | Task 18: API tickets, skills and repo plugins on the plugin host | Task 5, Task 9 |
| 5 | Task 19: API dev fake routes on the fake plugin package | Task 9, Task 14 |
| 5 | Task 20: Worker polling and setup tests on the plugin host | Task 9, Task 14 |
| 6 | Task 21: Worker run activities on the plugin host | Task 4, Task 13, Task 20 |
| 6 | Task 29: Ticket refs as given: drop the ticket number from contracts, API and web | Task 18, Task 25, Task 28 |
| 6 | Task 36: Contracts for linked accounts, sign-in methods and project link flags | Task 17, Task 24 |
| 7 | Task 22: Wire the plugins and remove the old adapters | Task 7, Task 11, Task 15, Task 16, Task 17, Task 18, Task 19, Task 21 |
| 7 | Task 30: Web: provider-neutral copy pass | Task 27, Task 29 |
| 7 | Task 38: Core run owner and commit author from linked accounts | Task 14, Task 21, Task 37 |
| 7 | Task 42: Storybook: Profile, sign-in methods, account menu and unlinked banner | Task 25, Task 36 |
| 8 | Task 31: E2E: Connections (local) | Task 19, Task 22, Task 26 |
| 8 | Task 35: CI rows and coverage floors for the new packages | Task 22 |
| 8 | Task 39: API OIDC sign-in, sign-in methods route and ADR 0047 | Task 22, Task 36 |
| 8 | Task 41: API linked accounts routes and project link flags | Task 22, Task 36, Task 37 |
| 8 | Task 43: Web: Profile page | Task 26, Task 42 |
| 8 | Task 44: Web: sign-in methods on the sign-in page | Task 42 |
| 8 | Task 45: Web: unlinked-provider notice on project pages | Task 29, Task 42 |
| 8 | Task 56: Re-check the invitation chain end to end | Task 22 |
| 9 | Task 32: E2E: connection health and reconnect (local) | Task 28, Task 31 |
| 9 | Task 33: E2E: repository and board setup (mock and local) | Task 27, Task 31 |
| 9 | Task 40: API dev fake OIDC issuer | Task 39 |
| 9 | Task 53: Web: mixed run refs on run detail and runs list | Task 30, Task 45 |
| 10 | Task 34: E2E: plugin removed (two-phase local, and mock) | Task 32, Task 33 |
| 10 | Task 49: Phase 3 foundation: poll cursor per side, Jira and Trello package skeletons and registration | Task 37, Task 40 |
| 11 | Task 46: E2E: Profile and linking (local and mock) | Task 34, Task 38, Task 41, Task 43, Task 45 |
| 11 | Task 50: Jira plugin | Task 49 |
| 11 | Task 51: Trello plugin | Task 49 |
| 11 | Task 52: Mixed projects: change-request comments start runs and are polled | Task 38, Task 49 |
| 12 | Task 47: E2E: OIDC sign-in (local and mock) | Task 40, Task 44, Task 46 |
| 12 | Task 48: E2E: comments start runs through linked accounts (local) | Task 15, Task 46 |
| 12 | Task 55: CI rows and coverage floors for Jira and Trello | Task 35, Task 50, Task 51 |
| 13 | Task 54: E2E: mixed projects and provider ids (local) | Task 48, Task 52, Task 53 |

```mermaid
graph LR
  T1["1: Plugin SDK package, plugin package skeletons and boundary guards"]
  T2["2: Plugin SDK test kit"]
  T3["3: Contracts for providers, connections, project board and run refs"]
  T4["4: Phase 1 migration: project board, run side and change request, provider refs, resolve_project by side"]
  T5["5: Core provider registry, plugin host, config and redaction"]
  T6["6: GitHub plugin: client, connect, webhook, board and identity"]
  T7["7: GitHub plugin: code"]
  T8["8: Fake plugin: store, code, board and webhook"]
  T9["9: Fake plugins: connect ways, identity, fake-board provider and dev controls"]
  T10["10: GitLab plugin: client, connect, webhook, board and identity"]
  T11["11: GitLab plugin: code and the glab runner tool"]
  T12["12: ADR 0045 provider plugin SDK, with the Jira and Trello paper review"]
  T13["13: Runner tools installed at pod start"]
  T14["14: Core intake on the plugin host"]
  T15["15: API webhooks: deployment-wide and per-connection routes"]
  T16["16: API providers and connections on the plugin host"]
  T17["17: API project create and read with repository and board"]
  T18["18: API tickets, skills and repo plugins on the plugin host"]
  T19["19: API dev fake routes on the fake plugin package"]
  T20["20: Worker polling and setup tests on the plugin host"]
  T21["21: Worker run activities on the plugin host"]
  T22["22: Wire the plugins and remove the old adapters"]
  T23["23: Storybook: Connections components and screen"]
  T24["24: Storybook: repository and board setup, project menu, banners and desk panel"]
  T25["25: Storybook: ticket refs and run refs"]
  T26["26: Web: Connections page"]
  T27["27: Web: repository and board setup step"]
  T28["28: Web: project health, board line and desk Repository and board tab"]
  T29["29: Ticket refs as given: drop the ticket number from contracts, API and web"]
  T30["30: Web: provider-neutral copy pass"]
  T31["31: E2E: Connections (local)"]
  T32["32: E2E: connection health and reconnect (local)"]
  T33["33: E2E: repository and board setup (mock and local)"]
  T34["34: E2E: plugin removed (two-phase local, and mock)"]
  T35["35: CI rows and coverage floors for the new packages"]
  T36["36: Contracts for linked accounts, sign-in methods and project link flags"]
  T37["37: Phase 2 migration: linked accounts with backfill"]
  T38["38: Core run owner and commit author from linked accounts"]
  T39["39: API OIDC sign-in, sign-in methods route and ADR 0047"]
  T40["40: API dev fake OIDC issuer"]
  T41["41: API linked accounts routes and project link flags"]
  T42["42: Storybook: Profile, sign-in methods, account menu and unlinked banner"]
  T43["43: Web: Profile page"]
  T44["44: Web: sign-in methods on the sign-in page"]
  T45["45: Web: unlinked-provider notice on project pages"]
  T46["46: E2E: Profile and linking (local and mock)"]
  T47["47: E2E: OIDC sign-in (local and mock)"]
  T48["48: E2E: comments start runs through linked accounts (local)"]
  T49["49: Phase 3 foundation: poll cursor per side, Jira and Trello package skeletons and registration"]
  T50["50: Jira plugin"]
  T51["51: Trello plugin"]
  T52["52: Mixed projects: change-request comments start runs and are polled"]
  T53["53: Web: mixed run refs on run detail and runs list"]
  T54["54: E2E: mixed projects and provider ids (local)"]
  T55["55: CI rows and coverage floors for Jira and Trello"]
  T56["56: Re-check the invitation chain end to end"]
  T1 --> T2
  T1 --> T5
  T3 --> T5
  T2 --> T6
  T6 --> T7
  T2 --> T8
  T8 --> T9
  T2 --> T10
  T10 --> T11
  T1 --> T12
  T1 --> T13
  T12 --> T13
  T4 --> T14
  T5 --> T14
  T9 --> T15
  T14 --> T15
  T5 --> T16
  T9 --> T16
  T4 --> T17
  T5 --> T17
  T9 --> T17
  T5 --> T18
  T9 --> T18
  T9 --> T19
  T14 --> T19
  T9 --> T20
  T14 --> T20
  T4 --> T21
  T13 --> T21
  T20 --> T21
  T7 --> T22
  T11 --> T22
  T15 --> T22
  T16 --> T22
  T17 --> T22
  T18 --> T22
  T19 --> T22
  T21 --> T22
  T3 --> T23
  T23 --> T24
  T24 --> T25
  T23 --> T26
  T24 --> T27
  T24 --> T28
  T26 --> T28
  T18 --> T29
  T25 --> T29
  T28 --> T29
  T27 --> T30
  T29 --> T30
  T19 --> T31
  T22 --> T31
  T26 --> T31
  T28 --> T32
  T31 --> T32
  T27 --> T33
  T31 --> T33
  T32 --> T34
  T33 --> T34
  T22 --> T35
  T17 --> T36
  T24 --> T36
  T4 --> T37
  T14 --> T38
  T21 --> T38
  T37 --> T38
  T22 --> T39
  T36 --> T39
  T39 --> T40
  T22 --> T41
  T36 --> T41
  T37 --> T41
  T25 --> T42
  T36 --> T42
  T26 --> T43
  T42 --> T43
  T42 --> T44
  T29 --> T45
  T42 --> T45
  T34 --> T46
  T38 --> T46
  T41 --> T46
  T43 --> T46
  T45 --> T46
  T40 --> T47
  T44 --> T47
  T46 --> T47
  T15 --> T48
  T46 --> T48
  T37 --> T49
  T40 --> T49
  T49 --> T50
  T49 --> T51
  T38 --> T52
  T49 --> T52
  T30 --> T53
  T45 --> T53
  T48 --> T54
  T52 --> T54
  T53 --> T54
  T35 --> T55
  T50 --> T55
  T51 --> T55
  T22 --> T56
```
<!-- dev-plan:graph:end -->

### Task 1: Plugin SDK package, plugin package skeletons and boundary guards

**Depends on:** none

**Files:**

- Create: `packages/plugin-sdk/package.json`
- Create: `packages/plugin-sdk/tsconfig.json`
- Create: `packages/plugin-sdk/vitest.config.ts`
- Create: `packages/plugin-sdk/src/index.ts`
- Create: `packages/plugin-sdk/src/ids.ts`
- Create: `packages/plugin-sdk/src/manifest.ts`
- Create: `packages/plugin-sdk/src/values.ts`
- Create: `packages/plugin-sdk/src/plugins.ts`
- Create: `packages/plugin-sdk/src/errors.ts`
- Create: `packages/plugin-sdk/src/version.ts`
- Create: `packages/plugin-sdk/test/schemas.test.ts`
- Create: `packages/plugin-sdk/test/errors.test.ts`
- Create: `plugins/github/package.json`
- Create: `plugins/github/tsconfig.json`
- Create: `plugins/github/vitest.config.ts`
- Create: `plugins/github/src/index.ts`
- Create: `plugins/gitlab/package.json`
- Create: `plugins/gitlab/tsconfig.json`
- Create: `plugins/gitlab/vitest.config.ts`
- Create: `plugins/gitlab/src/index.ts`
- Create: `plugins/fake/package.json`
- Create: `plugins/fake/tsconfig.json`
- Create: `plugins/fake/vitest.config.ts`
- Create: `plugins/fake/src/index.ts`
- Create: `scripts/check-plugin-boundaries.ts`
- Create: `scripts/check-plugin-boundaries.test.ts`
- Modify: `pnpm-workspace.yaml`
- Modify: `pnpm-lock.yaml`
- Modify: `package.json`
- Modify: `eslint.config.mjs`
- Modify: `packages/core/package.json`
- Modify: `apps/api/package.json`

**Interfaces:**

- Produces (all exported from `@agentdesk/plugin-sdk`; each type has a same-named Zod schema `XSchema` where it crosses the boundary):

```ts
export const CONTRACT_VERSION = '1.0.0';
export const ProviderIdSchema: z.ZodString; // /^[a-z][a-z0-9-]{1,31}$/
export type ProviderId = string;
export type Capability = 'code' | 'board' | 'identity';
export type TicketKind = 'issue' | 'pr';
export type TicketSide = 'board' | 'code';
export type IntakeMode = 'webhook' | 'polling';
export type PrState = 'open' | 'draft' | 'merged' | 'closed'; // same literals as contracts PrState

export interface ConnectField { key: string; label: string; type: 'text' | 'url' | 'secret'; example?: string }
export type ConnectMethod =
  | { id: string; label: string; description: string; kind: 'redirect'; actsAsPerson: boolean }
  | { id: string; label: string; description: string; kind: 'form'; fields: ConnectField[]; actsAsPerson: false };
export interface ProviderManifest {
  id: ProviderId; contractVersion: string; displayName: string;
  logo: { viewBox: string; paths: string[] } | null;
  changeRequestLabel: string; connect: ConnectMethod[]; intake: IntakeMode[]; // non-empty
  offers: { code: boolean; board: boolean; identity: boolean };
  secretShapes: string[]; // RegExp sources for redaction
}

export type Credential = Record<string, string>;
export interface ConnectionContext { connectionId: string; externalId: string; config: Record<string, unknown>; credential: Credential }
export interface CompletedConnection {
  externalId: string; accountName: string; capabilities: { code: boolean; board: boolean };
  config: Record<string, unknown>; credential: Credential; actingAs: { login: string } | null; manageUrl: string | null;
}
export interface TicketEvent {
  deliveryId: string; commentId: string; externalId: string; path: string; // repo path or board path
  ticketRef: string; ticketKind?: TicketKind; body: string; author: string; authorId?: string;
  authorTrusted: boolean; createdAt: string;
}
export interface ParsedWebhook { side: TicketSide; event: TicketEvent }
export interface Ticket { ref: string; kind: TicketKind; title: string; url: string; labels: { name: string; color: string }[]; linkedRefs: string[] }
export interface PollCursor { since: string; etag: string | null }
export type PollResult = { kind: 'events'; events: TicketEvent[]; cursor: PollCursor } | { kind: 'not_modified' };
export interface BoardInfo { path: string; name: string; openTickets: number | null }
export interface RepoInfo { repoPath: string; private: boolean; defaultBranch: string; updatedAt: string | null }
export interface RepoTarget { repoPath: string; defaultBranch?: string; skillFolders?: readonly string[] }
export interface RunnerTool { name: string; version: string; tokenEnv: string; artifacts: { arch: 'amd64' | 'arm64'; url: string; sha256: string }[] }
export type SkillChangeResult =
  | { kind: 'commit'; commitSha: string; targetBranch: string }
  | { kind: 'change_request'; sourceBranch: string; targetBranch: string; url: string; id: string };

export interface PluginDeps { config: Record<string, unknown>; fetch: typeof fetch; now: () => Date; publicOrigin: string; log: { warn(fields: Record<string, string | number>, msg: string): void } }

export interface ConnectPart {
  startConnect(i: { methodId: string; state: string; redirectUri: string }): Promise<{ url: string }>;
  completeConnect(i: { methodId: string; params?: Record<string, string>; fields?: Record<string, string>; redirectUri: string }): Promise<CompletedConnection>;
  checkConnection(ctx: ConnectionContext): Promise<'ok' | 'reauth' | 'unavailable'>;
  refreshCredential?(ctx: ConnectionContext): Promise<{ credential: Credential; expiresAt: string | null }>;
  credentialExpiresAt?(credential: Credential): string | null;
  registerWebhook?(ctx: ConnectionContext, i: { url: string; secret: string }): Promise<void>;
}
export interface WebhookPart {
  verifyWebhook(i: { headers: Record<string, string>; rawBody: string; secret: string | null }): Promise<'ok' | 'bad_signature'>;
  parseWebhook(i: { headers: Record<string, string>; rawBody: string }): Promise<ParsedWebhook | null>;
}
export interface BoardPart {
  listBoards(ctx: ConnectionContext): Promise<BoardInfo[]>;
  pollEvents(ctx: ConnectionContext, i: { boardPath: string; cursor: PollCursor }): Promise<PollResult>;
  getTicket(ctx: ConnectionContext, i: { boardPath: string; ref: string }): Promise<Ticket>;
  comment(ctx: ConnectionContext, i: { boardPath: string; ref: string; text: string }): Promise<{ commentId: string }>;
}
export interface CodePart {
  listRepos(ctx: ConnectionContext): Promise<RepoInfo[]>;
  mintWorkspaceToken(ctx: ConnectionContext, i: { repoPath: string }): Promise<{ token: string; expiresAt: string }>;
  repoUrl(ctx: ConnectionContext, i: { repoPath: string }): Promise<string>;
  fileUrlBase(ctx: ConnectionContext, i: { repoPath: string; ref: string }): Promise<string | null>;
  gitCredentialUsername(): string;
  cliTokenEnvName(): string;
  checkoutRef(i: { kind: TicketKind; ref: string; defaultBranch?: string }): string;
  commitIdentity(i: { login: string; externalId: string }): { name: string; email: string } | null;
  listSkills(ctx: ConnectionContext, t: RepoTarget): Promise<{ name: string; description: string; folder: string }[]>;
  readSkill(ctx: ConnectionContext, t: RepoTarget, name: string): Promise<{ name: string; body: string; sha: string; folder: string }>;
  writeSkill(ctx: ConnectionContext, t: RepoTarget, i: { name: string; body: string; message: string; sha?: string }): Promise<SkillChangeResult>;
  deleteSkill(ctx: ConnectionContext, t: RepoTarget, i: { name: string; message: string }): Promise<SkillChangeResult>;
  readRepoFile(ctx: ConnectionContext, t: RepoTarget, path: string): Promise<string | null>;
  changeRequestStates(ctx: ConnectionContext, i: { repoPath: string; refs: string[] }): Promise<{ states: Record<string, PrState>; unresolved: string[] }>;
  findChangeRequest(ctx: ConnectionContext, i: { repoPath: string; branch: string }): Promise<{ ref: string; url: string } | null>;
  getChangeRequest(ctx: ConnectionContext, i: { repoPath: string; ref: string }): Promise<Ticket>;
  commentOnChangeRequest(ctx: ConnectionContext, i: { repoPath: string; ref: string; text: string }): Promise<{ commentId: string }>;
  pollChangeRequestEvents(ctx: ConnectionContext, i: { repoPath: string; cursor: PollCursor }): Promise<PollResult>;
  runnerTools: RunnerTool[];
}
export interface IdentityPart {
  startLink(i: { state: string; redirectUri: string; selectAccount?: boolean }): Promise<{ url: string }>;
  completeLink(i: { params: Record<string, string>; redirectUri: string }): Promise<{ externalId: string; login: string }>;
}
export interface ProviderRuntime { connect: ConnectPart; webhook?: WebhookPart; code?: CodePart; board?: BoardPart; identity?: IdentityPart }
export interface ProviderPackage { manifest: ProviderManifest; config: z.ZodObject<z.ZodRawShape>; create(deps: PluginDeps): ProviderRuntime }

export type PluginErrorCode = 'reauth' | 'unavailable' | 'rate_limited' | 'not_found' | 'conflict' | 'bad_signature';
export type PluginErrorReason = 'skill_branch_exists' | 'skill_cr_branch' | 'skill_cr_commit' | 'skill_cr_change_request' | 'skill_cr_permission' | 'skill_not_found' | 'repo_file_unreadable';
export class PluginError extends Error { readonly code: PluginErrorCode; readonly reason?: PluginErrorReason; readonly retryAfter?: string; readonly upstreamStatus?: number }
export function isPluginError(e: unknown): e is PluginError;
export function capabilityPluginIds(m: ProviderManifest): string[]; // `${id}-code`, `${id}-board` for what it offers
export function notImplementedPackage(manifest: ProviderManifest, replacedBy: string): ProviderPackage; // create() throws "not implemented: replaced by <replacedBy>"
```

- Produces: placeholder packages `@agentdesk/plugin-github` (export `githubProvider`, replaced by Task 6 and Task 7), `@agentdesk/plugin-gitlab` (export `gitlabProvider`, replaced by Task 10 and Task 11), `@agentdesk/plugin-fake` (exports `fakeProvider` and `fakeBoardProvider`, replaced by Task 8 and Task 9), each with a valid manifest from the spec and `notImplementedPackage(...)`.
- Produces: `scripts/check-plugin-boundaries.ts` exit code 1 with the offending file when a plugin or SDK `package.json` lists another `@agentdesk/*` package (other than `plugin-sdk` for plugins) or a source file imports one; wired into the root `lint` script.

- [x] **Step 1: Write failing tests**: `ProviderManifestSchema accepts the GitHub manifest and rejects an empty intake list`, `ProviderIdSchema rejects uppercase, dots and slashes`, `ConnectMethodSchema rejects a form method with no fields`, `TicketEventSchema requires authorTrusted`, `logo paths reject strings containing "<"`, `PluginError keeps code, reason and never a message from the caller`, `capabilityPluginIds returns fake-code,fake-board for fake and fake-board-board for fake-board`, `notImplementedPackage create() throws naming the replacing task`; boundary script: `flags a plugin package.json that depends on @agentdesk/core`, `flags an import of @agentdesk/db in a plugin source file`, `passes the five plugin skeletons`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/plugin-sdk test` and `pnpm test:scripts -- check-plugin-boundaries`; expect FAIL (modules missing).
- [x] **Step 3: Implement** the SDK modules with the signatures above; add `plugins/*` to `pnpm-workspace.yaml`; add an ESLint `no-restricted-imports` block for `plugins/**` and `packages/plugin-sdk/**` forbidding `@agentdesk/contracts`, `@agentdesk/core`, `@agentdesk/db` and `apps/*`; add the workspace deps to core (`plugin-sdk`, `plugin-github`, `plugin-gitlab`, `plugin-fake`) and api (`plugin-fake`), then `pnpm install`.
- [x] **Step 4: Run** the tests, `pnpm --filter "./plugins/*" typecheck`, `pnpm lint`; expect PASS.
- [x] **Step 5: Commit** `feat(plugin-sdk): add provider plugin SDK, plugin skeletons and boundary checks` after `devbox run fix` prints `fix: clean.`.

### Task 2: Plugin SDK test kit

**Depends on:** Task 1

**Files:**

- Create: `packages/plugin-sdk/src/testkit/index.ts`
- Create: `packages/plugin-sdk/src/testkit/checks.ts`
- Create: `packages/plugin-sdk/src/testkit/transport.ts`
- Create: `packages/plugin-sdk/test/testkit.test.ts`
- Modify: `packages/plugin-sdk/package.json`

**Interfaces:**

- Consumes: Task 1 types.
- Produces (subpath `@agentdesk/plugin-sdk/testkit`, framework-free):

```ts
export interface RecordedExchange { method: string; url: string | RegExp; status: number; body?: unknown; headers?: Record<string, string> }
export function recordedTransport(exchanges: RecordedExchange[]): { fetch: typeof fetch; unmatched(): string[] };
export interface ContractFixtures {
  connection: ConnectionContext;
  webhook?: { headers: Record<string, string>; rawBody: string; secret: string | null; expectSide: TicketSide; badHeaders: Record<string, string> };
  boardPath?: string; ticketRef?: string; repoPath?: string; branch?: string;
  form?: { methodId: string; fields: Record<string, string> };
  link?: { params: Record<string, string> };
}
export interface ContractReport { checks: { name: string; ok: boolean; detail: string }[]; failures: string[] }
export function runContractChecks(i: { pkg: ProviderPackage; deps: PluginDeps; fixtures: ContractFixtures }): Promise<ContractReport>;
```

- Checks: manifest parses and `contractVersion` major equals `CONTRACT_VERSION` major; every declared part exists for what `offers` says; every output parses with its schema; `verifyWebhook` returns `bad_signature` for `badHeaders` and a tampered body; `parseWebhook` side matches; errors thrown are `PluginError` with no message text from the transport; `secretShapes` each match the fixture credential values; `runnerTools` entries have 64-hex `sha256` and https URLs.

- [x] **Step 1: Write failing tests**: `a well-formed stub package passes every check`, `a package whose getTicket returns an extra Buffer field fails "plain data"`, `a verifier that accepts a tampered body fails`, `a thrown plain Error fails "PluginError only"`, `recordedTransport reports unmatched requests`, `a runner tool with an http URL fails`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/plugin-sdk test -- testkit`; expect FAIL.
- [x] **Step 3: Implement** the checker and transport; add the `./testkit` export to `package.json`.
- [x] **Step 4: Run** the tests; expect PASS.
- [x] **Step 5: Commit** `feat(plugin-sdk): add framework-free contract test kit`.

### Task 3: Contracts for providers, connections, project board and run refs

**Depends on:** none

**Files:**

- Modify: `packages/contracts/src/enums.ts`
- Create: `packages/contracts/src/schemas/providers.ts`
- Create: `packages/contracts/src/schemas/providers.test.ts`
- Modify: `packages/contracts/src/schemas/connections.ts`
- Create: `packages/contracts/src/schemas/connections.test.ts`
- Modify: `packages/contracts/src/schemas/projects.ts`
- Modify: `packages/contracts/src/schemas/projects.test.ts`
- Modify: `packages/contracts/src/schemas/runs.ts`
- Modify: `packages/contracts/src/schemas/runs.test.ts`
- Modify: `packages/contracts/src/routes.ts`
- Modify: `packages/contracts/src/routes.test.ts`
- Modify: `packages/contracts/src/route-access.ts`
- Modify: `packages/contracts/src/route-access.test.ts`
- Modify: `packages/contracts/src/index.ts`
- Modify: `apps/api/src/connections/connections.service.ts`
- Modify: `apps/api/src/projects/projects.service.ts`
- Modify: `apps/api/src/runs/runs.service.ts`
- Modify: `apps/web/src/mocks/dto/connections.ts`
- Modify: `apps/web/src/mocks/dto/projects.ts`
- Modify: `apps/web/src/mocks/dto/runs.ts`
- Modify: `apps/web/src/mocks/msw/db.ts`

**Interfaces:**

- Produces:
  - `Provider` becomes `z.string().regex(/^[a-z][a-z0-9-]{1,31}$/)`; `ProviderId` alias exported. `ConnectionHealth = z.enum(['working','needs_reconnect','unavailable'])`, `TicketSide = z.enum(['board','code'])`.
  - `ProviderDto = { id, displayName, logo: { viewBox, paths: string[] } | null, changeRequestLabel, capabilities: { code, board, identity }, connect: ConnectMethodDto[], intake: TriggerMode[] }`; `ConnectMethodDto` mirrors the SDK `ConnectMethod` (redirect | form with fields `{ key, label, type: 'text'|'url'|'secret', example? }`).
  - `ConnectionDto` adds `health: ConnectionHealth`, `method: { id: string; label: string } | null`, `actingAs: string | null`, `connectedBy: string | null` (display name), keeps `status`, `capabilities`, `manageUrl`.
  - `ConnectFormRequest = { method: z.string().min(1), fields: z.record(z.string(), z.string().max(4096)) }`; `ConnectStartResponse = { url: string }` (reuses `InstallResponse` shape); `BoardDto = { path, name, openTickets: number | null }`.
  - `CreateProjectRequest = { name?, codeConnectionId?, connectionId? (deprecated alias), repoPath, boardConnectionId?, boardPath?, triggerMode, pollIntervalSeconds? }` refined: exactly one of `codeConnectionId`/`connectionId`; `boardConnectionId` and `boardPath` both or neither.
  - `ProjectDto` adds `boardProvider: Provider.nullable()`, `boardPath: string`, `codeHealth: ConnectionHealth`, `boardHealth: ConnectionHealth`, `boardAccountName: string | null`, `codeAccountName: string | null`.
  - `RunDto` adds `ticketSide: TicketSide`, `changeRequestUrl: z.string().url().nullable()` (https only, refine).
  - Routes: `providers.list` `GET /api/providers` → `ProviderDto[]`; `connections.connectForm` `POST /api/connections/:provider` body `ConnectFormRequest` → `ConnectionDto`; `connections.reconnect` `POST /api/connections/:connectionId/reconnect` body `ConnectFormRequest.partial()` → `ConnectStartResponse | ConnectionDto` (union tagged `{ kind: 'redirect', url } | { kind: 'connected', connection }`); `connections.boards` `GET /api/connections/:connectionId/boards` → `BoardDto[]`; `connections.install` and `connections.sync` params use `Provider`; `connections.install` gains optional body `{ method?: string }`.
  - `routeAccess`: `providers.list` `{ scope: 'user' }`, `connections.connectForm` and `connections.reconnect` `org('connection:create')`, `connections.boards` `org('connection:read')`.
- Placeholders (named, replaced later): api `toConnectionDto` fills `health` from `status` only and `method/actingAs/connectedBy` from `config`/`linked_by_user_id` as null when absent (replaced by Task 16); `projects.service` fills `boardPath = repoPath`, `boardProvider = codeProvider`, both healths from `status`, account names null, and maps the legacy `connectionId` (replaced by Task 17); `runs.service` fills `ticketSide: 'board'`, `changeRequestUrl: null` (replaced by Task 29).

- [x] **Step 1: Write failing tests**: `ProviderDto parses the six spec providers`, `ConnectionDto requires health`, `ConnectFormRequest rejects a field over 4096 chars`, `CreateProjectRequest accepts the legacy connectionId shape and the new four-field shape, rejects both ids at once and a board id without a board path`, `RunDto changeRequestUrl rejects http and javascript URLs`, `Provider accepts "fake-board" and rejects "GitHub"`, `routeAccess has an entry for every route` (existing test, now covering the new keys), `providers.list is user scope and connections.connectForm is org connection:create`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/contracts test`; expect FAIL.
- [x] **Step 3: Implement** the schemas and routes; apply the named placeholders in api so `pnpm --filter @agentdesk/api typecheck` passes; update the web DTO fixtures so `mocks/msw/contract.test.ts` parses them.
- [x] **Step 4: Run** `pnpm --filter @agentdesk/contracts test`, `pnpm --filter @agentdesk/api typecheck`, `pnpm --filter @agentdesk/web test -- contract mocks`; expect PASS.
- [x] **Step 5: Commit** `feat(contracts): add provider, connection health, project board and run ref contracts`.

### Task 4: Phase 1 migration: project board, run side and change request, provider refs, resolve_project by side

**Depends on:** none

**Files:**

- Create: `packages/db/migrations/0055_multi_provider_projects.sql`
- Create: `packages/db/migrations/meta/0055_snapshot.json`
- Modify: `packages/db/migrations/meta/_journal.json`
- Modify: `packages/db/src/schema/app.ts`
- Modify: `packages/db/src/functions.ts`
- Modify: `packages/db/test/migrate.int.test.ts`
- Modify: `packages/db/test/functions.int.test.ts`
- Modify: `packages/core/src/intake/process-ticket-event.ts`

**Interfaces:**

- Produces: `projects.boardPath` (`board_path text not null`, backfilled `= repo_path`, index `projects_board_connection_path_idx (board_connection_id, board_path)`); `runs.ticketSide` (`ticket_side text not null default 'board'`, check in `('board','code')`); `runs.changeRequestUrl` (`change_request_url text null`, check `like 'https://%'`); data rewrite in one transaction: `runs.ticket_ref`, `inbound_events.ticket_ref` and each `runs.linked_issue_refs` element matching `^[1-9][0-9]*$` on rows whose connection provider is `github` or `fake` become `#N`.
- Produces: `resolve_project(p_provider text, p_external_id text, p_path text, p_side text)` (drop the 3-arg function, create the 4-arg one, `SECURITY DEFINER`, owner `agentdesk_owner`, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE TO agentdesk_app`, same `search_path` hardening as 0045). `side='board'` joins `board_connection_id` + `board_path`; `side='code'` joins `code_connection_id` + `repo_path`; the connection must belong to the project's org.
- Produces: `resolveProjects(db: Db, provider: string, externalId: string, path: string, side: 'board' | 'code'): Promise<{ orgId: string; projectId: string }[]>`. Core intake passes `'board'` (compile fix; Task 14 decides the side).

- [x] **Step 1: Write failing tests** in `migrate.int.test.ts` (seed today's shape: GitHub and fake connections, projects, runs with `ticket_ref '12'`, linked refs `{'3','4'}`, an inbound event with `'7'`): `0055 backfills board_path = repo_path`, `0055 rewrites digit refs to #N for github and fake rows only`, `ticket_number is unchanged`, `ticket_side defaults to board`, `change_request_url refuses http`. In `functions.int.test.ts`: `board side matches only board connection + board_path`, `code side matches only code connection + repo_path`, `a same-connection project matches once per side`, `another org's connection never matches`, `the 3-argument function no longer exists`, `the function stays SECURITY DEFINER with search_path set and no PUBLIC execute`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/db test:integration -- migrate functions`; expect FAIL.
- [x] **Step 3: Implement** the migration (hand-written SQL plus `drizzle-kit` snapshot), the schema columns and `resolveProjects`; pass `'board'` in `process-ticket-event.ts`.
- [x] **Step 4: Run** the db integration tests and `pnpm --filter @agentdesk/core typecheck`; expect PASS.
- [x] **Step 5: Commit** `feat(db): add project board path, run ticket side and side-aware resolve_project`.

### Task 5: Core provider registry, plugin host, config and redaction

**Depends on:** Task 1, Task 3

**Files:**

- Create: `packages/core/src/providers/index.ts`
- Create: `packages/core/src/providers/registry.ts`
- Create: `packages/core/src/providers/host.ts`
- Create: `packages/core/src/providers/credential.ts`
- Create: `packages/core/src/providers/errors.ts`
- Create: `packages/core/src/providers/to-dto.ts`
- Create: `packages/core/src/providers/builtin.ts`
- Create: `packages/core/src/providers/testing.ts`
- Modify: `packages/core/src/config.ts`
- Modify: `packages/core/src/redact.ts`
- Modify: `packages/core/src/index.ts`
- Create: `packages/core/test/providers/registry.test.ts`
- Create: `packages/core/test/providers/host.test.ts`
- Create: `packages/core/test/providers/host-refresh.int.test.ts`
- Create: `packages/core/test/providers/to-dto.test.ts`
- Modify: `packages/core/test/config.test.ts`
- Modify: `packages/core/test/redact.test.ts`
- Create: `apps/api/src/providers/plugin-host.module.ts`
- Modify: `apps/api/src/app.module.ts`
- Modify: `apps/worker/src/worker.module.ts`

**Interfaces:**

- Consumes: Task 1 SDK types; Task 3 `ProviderDto`, `ConnectionDto`, `ConnectionHealth`.
- Produces:

```ts
export interface InstalledProvider { manifest: ProviderManifest; capabilities: { code: boolean; board: boolean; identity: boolean }; runtime(): ProviderRuntime }
export interface ProviderRegistry { get(id: string): InstalledProvider | null; list(): InstalledProvider[] }
export function createProviderRegistry(i: { enabled: readonly string[]; packages: readonly ProviderPackage[]; deps: (m: ProviderManifest) => PluginDeps; log: { warn(f: object, m: string): void } }): ProviderRegistry;
export const BUILTIN_PROVIDER_PACKAGES: readonly ProviderPackage[]; // the only import site of plugin-* packages
export function connectionSecretName(orgId: string, connectionId: string): string; // `org-${orgId}-connection-${connectionId}`
export interface HostConnectionRow { id: string; orgId: string; provider: string; externalId: string; config: Record<string, unknown>; status: string; capabilities: { code: boolean; board: boolean } }
type Bound<T> = { [K in keyof T]: T[K] extends (ctx: ConnectionContext, ...a: infer A) => infer R ? (...a: A) => R : T[K] };
export type BoundCode = Bound<CodePart>; export type BoundBoard = Bound<BoardPart>;
export interface BoundConnection { row: HostConnectionRow; provider: InstalledProvider | null; code(): BoundCode; board(): BoundBoard; check(): Promise<'ok' | 'reauth' | 'unavailable'> }
export interface PluginHost {
  registry: ProviderRegistry;
  bind(row: HostConnectionRow): Promise<BoundConnection>;
  load(orgId: string, connectionId: string): Promise<BoundConnection | null>; // withOrg read; null when not in that org
  saveCredential(orgId: string, connectionId: string, credential: Credential, webhookSecret?: string): Promise<void>;
  webhookSecret(orgId: string, connectionId: string): Promise<string | null>; // SecretStore read only, no db
}
export function createPluginHost(d: { db: Db; secrets: SecretStore; registry: ProviderRegistry; clock: Clock; log: { warn(f: object, m: string): void } }): PluginHost;
export class ConnectionUnavailableError extends Error {} // no installed plugin serves this capability
export function connectionHealth(row: { provider: string; status: string; capabilities: { code: boolean; board: boolean } }, registry: ProviderRegistry): ConnectionHealth;
export function toProviderDto(p: InstalledProvider): ProviderDto;
export function stubProviderPackage(o: { id: string; offers?: Partial<ProviderManifest['offers']>; runtime?: Partial<ProviderRuntime>; intake?: IntakeMode[] }): ProviderPackage; // tests
// Config: PROVIDER_PLUGINS (csv, default 'github-code,github-board'), each builtin package's config schema merged into parseConfig.
```

- Behaviour: `bind` reads the secret once per bound connection (cache inside the object only) and passes `{}` when none exists; when `credentialExpiresAt` is within 60 s of `clock.now()`, `refreshCredential` runs under `pg_advisory_xact_lock(hashtext('connection-refresh:' || connectionId))` inside `withOrg`, re-reads the secret after taking the lock, and writes the new credential back. Every bound call maps `PluginError{reauth}` → sets `connections.status = 'revoked'` (withOrg) and throws `ProviderReauthRequiredError`; `unavailable`/`rate_limited` → `ProviderUnavailableError`; skill/repo reasons → the existing `SkillBranchExistsError`, `SkillChangeRequestError(stage)`, `SkillNotFoundError`, `SkillConflictError`, `RepoFileError`. Redaction adds every installed manifest's `secretShapes`. Config refuses `fake*` ids when `NODE_ENV=production`.
- The api `PluginHostModule` (global) provides `PLUGIN_HOST` and `PROVIDER_REGISTRY`; the worker module provides the same tokens. Neither is used by a caller yet; `AdapterRegistry` stays until Task 22.

- [x] **Step 1: Write failing tests**: registry: `unknown PROVIDER_PLUGINS id throws at boot`, `unsupported contract major is left out with a log line naming id and version` (N1), `identity is installed with any capability of the provider`, `fake-board and fake-board-board resolve to different providers`, `runtime is created lazily once`, `a package not listed is never created` (N4/N12). host: `bind passes only the bound connection's credential and never reads another secret name` (N2, spy on SecretStore), `a connection with no secret binds an empty credential`, `reauth marks the row revoked and throws ProviderReauthRequiredError` (FR-12), `skill_branch_exists maps to SkillBranchExistsError`, `code() on a provider without code throws ConnectionUnavailableError`. host-refresh int: `two concurrent binds of an expiring credential call refreshCredential once and both get the new credential` (real Postgres, gated fake transport), `an expired refresh answered reauth leaves needs_reconnect` (BR-41, injected Clock). to-dto: `suspended and revoked read needs_reconnect`, `a provider not installed reads unavailable`, `toProviderDto copies the manifest logo path data only`. config: `PROVIDER_PLUGINS defaults to github-code,github-board`, `fake-code is refused in production`. redact: `a declared secret shape is redacted` (N6).
- [x] **Step 2: Run** `pnpm --filter @agentdesk/core test -- providers config redact`; expect FAIL.
- [x] **Step 3: Implement** the modules; register `PluginHostModule` in `app.module.ts` and the tokens in `worker.module.ts`.
- [x] **Step 4: Run** `pnpm --filter @agentdesk/core test -- providers config redact`, `pnpm --filter @agentdesk/core test:integration -- host-refresh`, `pnpm --filter @agentdesk/api typecheck`, `pnpm --filter @agentdesk/worker typecheck`; expect PASS.
- [x] **Step 5: Commit** `feat(core): add provider registry and plugin host`.

### Task 6: GitHub plugin: client, connect, webhook, board and identity

**Depends on:** Task 2

**Files:**

- Create: `plugins/github/src/client.ts`
- Create: `plugins/github/src/config.ts`
- Create: `plugins/github/src/manifest.ts`
- Create: `plugins/github/src/connect.ts`
- Create: `plugins/github/src/webhook.ts`
- Create: `plugins/github/src/board.ts`
- Create: `plugins/github/src/identity.ts`
- Create: `plugins/github/src/refs.ts`
- Modify: `plugins/github/src/index.ts`
- Create: `plugins/github/test/connect.test.ts`
- Create: `plugins/github/test/webhook.test.ts`
- Create: `plugins/github/test/board.test.ts`
- Create: `plugins/github/test/identity.test.ts`
- Create: `plugins/github/test/refs.test.ts`
- Create: `plugins/github/test/contract.test.ts`
- Create: `plugins/github/test/fixtures/comments.list.json`
- Create: `plugins/github/test/fixtures/graphql.pr-closing-issues.json`
- Create: `plugins/github/test/fixtures/installation.token.json`
- Create: `plugins/github/test/fixtures/issue.json`
- Create: `plugins/github/test/fixtures/issue_comment.created.json`
- Create: `plugins/github/test/fixtures/pull.json`
- Create: `plugins/github/test/fixtures/pull.closes.json`
- Create: `plugins/github/test/fixtures/oauth.token.json`
- Create: `plugins/github/test/fixtures/user.json`

**Interfaces:**

- Consumes: Task 1 SDK, Task 2 test kit. Source to port: `packages/core/src/adapters/github/{app.ts,board.ts,webhook.ts}` and `packages/core/src/adapters/linked-refs.ts` (copy; deleted in Task 22). Fixtures copied unchanged from `packages/core/test/fixtures/github/`.
- Produces: `githubProvider: ProviderPackage` with manifest id `github`, `displayName: 'GitHub'`, `changeRequestLabel: 'Pull request'`, intake `['webhook','polling']`, offers code/board/identity, connect methods `app` ("Install the GitHub App", redirect), `token` ("Use a personal access token", form field `token` secret), `person` (OAuth, redirect, `actsAsPerson: true`); config keys `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` (same names as today); `secretShapes` for `ghp_`, `gho_`, `ghu_`, `ghs_`, `github_pat_`.
- `authorTrusted` = `author_association` in `OWNER|MEMBER|COLLABORATOR` (moved from core). `parseGithubRef(ref: string): number | null` accepts `12` and `#12`; tickets are returned with ref `#N`; `normalizeLinkedRefs` lives here and returns `#N` strings. App-install connections keep `credential = {}` and use the deployment App key; the App callback runs its own user authorization (OAuth code exchange inside `completeConnect`), never a sign-in token (BR-38). `startLink` with `selectAccount` adds `prompt=select_account`.

- [x] **Step 1: Write failing tests**: `verifyWebhook accepts the recorded delivery and refuses a tampered body in constant time`, `parseWebhook maps issue_comment.created to side board with authorTrusted from author_association`, `an outside contributor comment has authorTrusted false`, `getTicket returns ref #N and linked refs #N, capped at 10`, `comment accepts both "12" and "#12"`, `pollEvents returns not_modified on 304`, `a 401 throws PluginError reauth`, `a 403 rate limit throws rate_limited with retryAfter`, `completeConnect(app) exchanges the callback code and returns the installation as externalId with an empty credential`, `completeConnect(token) checks the token and stores it as credential.token`, `completeConnect(person) returns actingAs login and a refresh token credential`, `startLink sets prompt=select_account when selectAccount`, `completeLink returns id and login`, and `runContractChecks passes` (board, identity, connect, webhook parts).
- [x] **Step 2: Run** `pnpm --filter @agentdesk/plugin-github test`; expect FAIL.
- [x] **Step 3: Implement** the modules; `index.ts` exports `githubProvider` whose runtime has `connect`, `webhook`, `board`, `identity` (code added by Task 7).
- [x] **Step 4: Run** the package tests and `pnpm lint`; expect PASS.
- [x] **Step 5: Commit** `feat(plugin-github): port GitHub connect, webhook, board and identity onto the SDK`.

### Task 7: GitHub plugin: code

**Depends on:** Task 6

**Files:**

- Create: `plugins/github/src/code.ts`
- Create: `plugins/github/src/skills.ts`
- Modify: `plugins/github/src/index.ts`
- Create: `plugins/github/test/code.test.ts`
- Create: `plugins/github/test/skills.test.ts`
- Modify: `plugins/github/test/contract.test.ts`
- Create: `plugins/github/test/fixtures/commits.skill.json`
- Create: `plugins/github/test/fixtures/contents.settings-file.json`
- Create: `plugins/github/test/fixtures/contents.skill-file.json`
- Create: `plugins/github/test/fixtures/contents.skills-dir.json`
- Create: `plugins/github/test/fixtures/graphql.pr-states.json`
- Create: `plugins/github/test/fixtures/installation.repos.json`

**Interfaces:**

- Consumes: Task 6 `client.ts`, `refs.ts`. Source to port: `packages/core/src/adapters/github/codehost.ts`.
- Produces: `githubProvider.create(deps).code: CodePart`: `checkoutRef` returns `refs/pull/N/head` for `pr` (parsing `#N` or `N`) and the default branch for issues; `cliTokenEnvName()` `GH_TOKEN`; `gitCredentialUsername()` `x-access-token`; `runnerTools: []` (`gh` stays baked in); `findChangeRequest` lists open PRs by `head=<owner>:<branch>` and returns `{ ref: '#N', url }` (https only); `changeRequestStates` takes `#N` refs; `getChangeRequest`/`commentOnChangeRequest`/`pollChangeRequestEvents` use the PR issue endpoints. Token connections mint by returning the stored token; App connections mint an installation token.

- [x] **Step 1: Write failing tests**: ported `listRepos`, `mintWorkspaceToken`, `repoUrl`, `fileUrlBase`, skills CRUD (commit and change-request paths, branch-exists, conflict → `PluginError conflict` with reason), `readRepoFile` (directory → `repo_file_unreadable`), `changeRequestStates` (partial answer leaves refs unresolved), plus new `findChangeRequest returns #N and https URL for a pushed branch`, `findChangeRequest returns null when no PR`, `checkoutRef accepts 12 and #12`, `commitIdentity returns the noreply form and null for an invalid login`, `token connection mints the stored token`, and the contract test with the code part.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/plugin-github test`; expect FAIL.
- [x] **Step 3: Implement** `code.ts` and `skills.ts`; add `code` to the runtime.
- [x] **Step 4: Run** the package tests; expect PASS.
- [x] **Step 5: Commit** `feat(plugin-github): port the GitHub code host onto the SDK`.

### Task 8: Fake plugin: store, code, board and webhook

**Depends on:** Task 2

**Files:**

- Create: `plugins/fake/src/store.ts`
- Create: `plugins/fake/src/config.ts`
- Create: `plugins/fake/src/manifest.ts`
- Create: `plugins/fake/src/code.ts`
- Create: `plugins/fake/src/board.ts`
- Create: `plugins/fake/src/webhook.ts`
- Modify: `plugins/fake/src/index.ts`
- Create: `plugins/fake/test/store.test.ts`
- Create: `plugins/fake/test/code.test.ts`
- Create: `plugins/fake/test/board.test.ts`
- Create: `plugins/fake/test/webhook.test.ts`

**Interfaces:**

- Consumes: Task 1 SDK. Source to port: `packages/core/src/adapters/fake/{store.ts,board.ts,codehost.ts}` (copy; deleted in Task 22).
- Produces: `FakeStore` (file-backed under `FAKE_STATE_DIR`, injected `now`) with today's ticket/comment/posted/PR-state operations plus per-ticket `refStyle: 'hash' | 'key'`, comment `trusted: boolean` (default true), connection credential flags `revoked: boolean` keyed by externalId, and `branches` → change requests (fake change requests use `#N` refs); `FAKE_SIGNATURE_HEADER`, `fakeSignature(secret, body)` move here. `fakeProvider` (id `fake`, display name `Fake`, intake `['webhook','polling']`, offers code/board/identity) runtime parts `code`, `board`, `webhook`. Board/code calls on a revoked connection throw `PluginError('reauth')`. Config keys `FAKE_STATE_DIR`, `FAKE_WEBHOOK_SECRET`. Accepts refs `12` and `#12`.

- [x] **Step 1: Write failing tests**: ported fake adapter tests (from `packages/core/test/adapters/fake.test.ts`), plus `a comment stored untrusted parses with authorTrusted false` (BR-15), `a revoked connection throws reauth on comment and poll` (BR-4), `findChangeRequest returns the change request opened for a branch`, `comment accepts 12 and #12`, `webhook verify refuses a bad signature`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/plugin-fake test`; expect FAIL.
- [x] **Step 3: Implement** the modules; `index.ts` exports `fakeProvider` (connect part still the Task 1 placeholder throwing "not implemented: replaced by Task 9") and keeps the `fakeBoardProvider` placeholder.
- [x] **Step 4: Run** the package tests; expect PASS.
- [x] **Step 5: Commit** `feat(plugin-fake): port the fake store, code host and board onto the SDK`.

### Task 9: Fake plugins: connect ways, identity, fake-board provider and dev controls

**Depends on:** Task 8

**Files:**

- Create: `plugins/fake/src/connect.ts`
- Create: `plugins/fake/src/identity.ts`
- Create: `plugins/fake/src/fake-board.ts`
- Create: `plugins/fake/src/dev.ts`
- Modify: `plugins/fake/src/index.ts`
- Modify: `plugins/fake/src/store.ts`
- Modify: `plugins/fake/package.json`
- Create: `plugins/fake/test/connect.test.ts`
- Create: `plugins/fake/test/identity.test.ts`
- Create: `plugins/fake/test/fake-board.test.ts`
- Create: `plugins/fake/test/contract.test.ts`

**Interfaces:**

- Consumes: Task 8 store and parts.
- Produces: `fakeProvider.connect` methods `app` ("App install", redirect), `token` ("Pasted token", form, secret field `token` labelled "Token"), `person` ("As a person", redirect, `actsAsPerson: true`, returns `actingAs.login`); the redirect goes to `${publicOrigin}/dev/fake/authorize?kind=connect&state=…&account=<n>`; `fakeBoardProvider` (id `fake-board`, display name `Fake Board`, `changeRequestLabel: 'Change request'`, offers board + identity, intake `['webhook','polling']`, one connect method `key` (form: `site` url, `email` text, `apiKey` secret)), key-style refs `FB-<n>` stored and shown as given, `authorTrusted` always true, per-connection webhook with `X-Fake-Board-Signature`. A form whose `apiKey` equals `refuse` makes `completeConnect` throw `PluginError('unavailable')` (TC-2.4). Identity for both: `startLink` → `/dev/fake/authorize?kind=link&provider=<id>&state=…`, `completeLink` returns `{ externalId: '<provider>-acct-<n>', login: 'e2e-<n>' }` for account number `n` from the query (several accounts per person; BR-19/22/43). `@agentdesk/plugin-fake/dev` exports `fakeDevControls(store)`: `revoke(externalId)`, `restore(externalId)`, `addTicket(...)`, `addComment({ ..., trusted?, author })`, `posted()`, `authorizeRedirect(query)`.

- [x] **Step 1: Write failing tests**: `fake connect token stores the token as credential and returns method token`, `fake connect person returns actingAs`, `fake-board form refuses apiKey "refuse" with PluginError unavailable`, `fake-board tickets are FB-12 and comments come back as FB-12`, `identity hands out distinct accounts by number for one person`, `dev revoke then restore flips checkConnection between reauth and ok`, and `runContractChecks passes for fakeProvider and fakeBoardProvider` (S8).
- [x] **Step 2: Run** `pnpm --filter @agentdesk/plugin-fake test`; expect FAIL.
- [x] **Step 3: Implement** the modules and the `./dev` export.
- [x] **Step 4: Run** the package tests and `pnpm lint`; expect PASS.
- [x] **Step 5: Commit** `feat(plugin-fake): add fake connect ways, identity, fake-board and dev controls`.

### Task 10: GitLab plugin: client, connect, webhook, board and identity

**Depends on:** Task 2

**Files:**

- Create: `plugins/gitlab/src/client.ts`
- Create: `plugins/gitlab/src/config.ts`
- Create: `plugins/gitlab/src/manifest.ts`
- Create: `plugins/gitlab/src/connect.ts`
- Create: `plugins/gitlab/src/webhook.ts`
- Create: `plugins/gitlab/src/board.ts`
- Create: `plugins/gitlab/src/identity.ts`
- Create: `plugins/gitlab/src/refs.ts`
- Modify: `plugins/gitlab/src/index.ts`
- Create: `plugins/gitlab/test/connect.test.ts`
- Create: `plugins/gitlab/test/webhook.test.ts`
- Create: `plugins/gitlab/test/board.test.ts`
- Create: `plugins/gitlab/test/identity.test.ts`
- Create: `plugins/gitlab/test/contract.test.ts`
- Create: `plugins/gitlab/test/fixtures/README.md`
- Create: `plugins/gitlab/test/fixtures/note.issue.json`
- Create: `plugins/gitlab/test/fixtures/note.merge_request.json`
- Create: `plugins/gitlab/test/fixtures/issue.json`
- Create: `plugins/gitlab/test/fixtures/issue.notes.json`
- Create: `plugins/gitlab/test/fixtures/project.members.json`
- Create: `plugins/gitlab/test/fixtures/oauth.token.json`
- Create: `plugins/gitlab/test/fixtures/user.json`

**Interfaces:**

- Consumes: Task 1 SDK, Task 2 test kit.
- Produces: `gitlabProvider` manifest id `gitlab`, `displayName: 'GitLab'`, `changeRequestLabel: 'Merge request'`, intake `['webhook','polling']`, offers code/board/identity, connect methods `token` (form: `token` secret, "Use a project or group access token") and `person` (OAuth, `actsAsPerson: true`); config `GITLAB_BASE_URL` (default `https://gitlab.com`), `GITLAB_CLIENT_ID`, `GITLAB_CLIENT_SECRET`; `secretShapes` `glpat-…`, `gloas-…`, `glrt-…`. Webhook: `X-Gitlab-Token` compared in constant time with the per-connection secret; note hooks map to side `board` for issues (`ticketRef` `#N`) and side `code` for merge requests (`!N`). `authorTrusted` = author is a project member with access level ≥ Developer (30) (spec Agent call). `registerWebhook` creates a project hook with the secret token. Fixtures built from GitLab's published API examples, scrubbed; the README names each doc source.

- [x] **Step 1: Write failing tests**: `verifyWebhook refuses a wrong token and a missing header`, `an issue note parses to side board with ref #N`, `a merge request note parses to side code with ref !N`, `a non-member author has authorTrusted false`, `pollEvents pages notes since the cursor`, `401 → reauth`, `429 → rate_limited`, `completeConnect(token) reads the token's user and project`, `completeConnect(person) exchanges the code and stores the refresh token`, `refreshCredential returns a new access token and expiry`, `registerWebhook posts the hook with the secret`, `listBoards lists projects with open issue counts`, `completeLink returns id and username`, and the contract test.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/plugin-gitlab test`; expect FAIL.
- [x] **Step 3: Implement** the modules (`fetch` + Zod only).
- [x] **Step 4: Run** the package tests; expect PASS.
- [x] **Step 5: Commit** `feat(plugin-gitlab): add GitLab connect, webhook, board and identity`.

### Task 11: GitLab plugin: code and the glab runner tool

**Depends on:** Task 10

**Files:**

- Create: `plugins/gitlab/src/code.ts`
- Create: `plugins/gitlab/src/skills.ts`
- Create: `plugins/gitlab/src/runner-tools.ts`
- Modify: `plugins/gitlab/src/index.ts`
- Create: `plugins/gitlab/test/code.test.ts`
- Create: `plugins/gitlab/test/skills.test.ts`
- Modify: `plugins/gitlab/test/contract.test.ts`
- Create: `plugins/gitlab/test/fixtures/projects.json`
- Create: `plugins/gitlab/test/fixtures/merge_requests.json`
- Create: `plugins/gitlab/test/fixtures/repository.files.json`
- Create: `plugins/gitlab/test/fixtures/repository.tree.json`

**Interfaces:**

- Consumes: Task 10 client and refs.
- Produces: `gitlabProvider` code part: `checkoutRef` `refs/merge-requests/N/head` for `pr` (refs `!N`), default branch for issues; `gitCredentialUsername()` `oauth2`; `cliTokenEnvName()` `GITLAB_TOKEN`; `mintWorkspaceToken` returns the token connection's token or the refreshed OAuth access token; `findChangeRequest` by `source_branch`; `changeRequestStates` (`opened`→`open`, draft flag→`draft`, `merged`, `closed`); skills CRUD through the repository files API with a merge request for protected branches; `commitIdentity` uses `<id>-<username>@users.noreply.<host>`; `runnerTools: [{ name: 'glab', version: <pinned>, tokenEnv: 'GITLAB_TOKEN', artifacts: [{ arch: 'amd64', url: <https release URL>, sha256: <64 hex> }, { arch: 'arm64', … }] }]` (T13 approved; values read from the GitLab release page at implementation time and recorded in the PR).

- [x] **Step 1: Write failing tests**: `listRepos maps projects to RepoInfo with default branch`, `checkoutRef handles !5`, `findChangeRequest returns !N and https URL`, `changeRequestStates maps draft and merged`, `skills write on a protected branch opens a merge request`, `readRepoFile returns null on 404`, `commitIdentity refuses a username with spaces`, `runnerTools lists glab with https URLs and 64-hex sha256 for amd64 and arm64`, and the contract test with the code part.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/plugin-gitlab test`; expect FAIL.
- [x] **Step 3: Implement** the code part and runner tool declaration.
- [x] **Step 4: Run** the package tests; expect PASS.
- [x] **Step 5: Commit** `feat(plugin-gitlab): add the GitLab code host and glab runner tool`.

### Task 12: ADR 0045 provider plugin SDK, with the Jira and Trello paper review

**Depends on:** Task 1

**Files:**

- Create: `docs/adr/0045-provider-plugin-sdk-and-independent-plugin-packages.md`
- Modify: `docs/adr/README.md`
- Modify: `docs/conventions/architecture.md`

**Interfaces:**

- Consumes: Task 1 SDK signatures.
- Produces: the ADR (amends 0001's packages table, 0005, 0013, 0033, 0039) covering package layout, boundaries, plain-data rule, `PluginError`, capability ids, registry, contract versioning; a section "Paper review against Jira and Trello": a table with one row per SDK part (manifest, connect ways, webhook verify/parse, polling, ticket refs such as `ABC-12`, comments, author identity and identity link, board listing, connect by token or as a person) and columns "Jira", "Trello", "Contract method/field", "Gap", "Breaking or additive", from each provider's public API docs. Any breaking gap is listed as a blocker for phase 1 with the SDK change it needs. `architecture.md` §1 table and §3 name `packages/plugin-sdk` and `plugins/<provider>/` instead of `core/src/adapters/<provider>/`, and the dependency direction above; the `ENABLE_FAKE_PROVIDER` mention becomes `PROVIDER_PLUGINS`.

- [x] **Step 1: Draft** the ADR with the paper-review table; mark each gap.
- [x] **Step 2: Check** every breaking gap: if any, stop and report it to the orchestrator before Task 6/10 merge (spec: fixed before phase 1 merges).
- [x] **Step 3: Update** the ADR index and `architecture.md`.
- [x] **Step 4: Run** `pnpm exec prettier --check docs/adr/0045-*.md docs/conventions/architecture.md`; expect PASS.
- [x] **Step 5: Commit** `docs(adr): add ADR 0045 provider plugin SDK with Jira and Trello paper review`.

### Task 13: Runner tools installed at pod start

**Depends on:** Task 1, Task 12

**Files:**

- Modify: `packages/core/src/kube/job-spec.ts`
- Modify: `packages/core/test/kube/job-spec.test.ts`
- Create: `images/runner/install-tools.mjs`
- Create: `images/runner/bin/agentdesk-tool`
- Modify: `images/runner/entrypoint.sh`
- Modify: `images/runner/Dockerfile`
- Create: `images/runner/test/install-tools.test.ts`
- Create: `images/runner/test/tool-wrapper.test.ts`
- Create: `images/runner/test/fixtures/tool-fixture.tar.gz`
- Create: `images/runner/test/stubs/glab`
- Modify: `images/runner/test/dockerfile.test.ts`
- Create: `docs/adr/0046-runner-tools-installed-at-pod-start.md`
- Modify: `docs/adr/README.md`

**Interfaces:**

- Consumes: Task 1 `RunnerTool`.
- Produces: job-spec input gains `runnerTools?: readonly RunnerTool[]` (default `[]`); the run container gets env `AGENTDESK_RUNNER_TOOLS` = JSON of the list after re-validation with `RunnerToolSchema` (names `^[a-z][a-z0-9-]{0,31}$`, versions `^[0-9A-Za-z.+-]{1,32}$`, https URLs, 64-hex sha256, `tokenEnv` `^[A-Z][A-Z0-9_]{0,63}$`); invalid input throws before any spec is built. `install-tools.mjs` (fresh start only, same phase as the plugins install, before the agent): picks the artifact for `uname -m`, downloads to a temp file, verifies sha256, extracts the named binary into `$HOME/.agentdesk/tools/<name>`, and links `bin/agentdesk-tool` as `<name>` on PATH; the wrapper exports `tokenEnv` from `$AGENTDESK_TOKEN_FILE` (generalises `bin/gh`). Failure prints only `agentdesk: tool <name> failed` and exits with code 86, so the run fails at the setup stage like any setup failure (no URL or tool output in the message). Agent call: the spec's "fixed failure code" is this exit code and fixed line, not a new `FailureCode` value (reason: a new value would need a contracts and `runs` check-constraint change the spec does not list). `gh` stays baked in.

- [x] **Step 1: Write failing tests**: job-spec: `runnerTools land in AGENTDESK_RUNNER_TOOLS as validated JSON`, `a tool name with a shell metacharacter throws`, `an http URL throws`, `no ticket or comment text reaches env or args` (N5, rule 6), `board credentials never enter the pod Secret`. runner: `install-tools installs a tool from a local fixture file with a matching sha256`, `a bad sha256 is refused with exit 86 and no URL in output`, `the wrapper exports GITLAB_TOKEN from the token file and runs the stub glab`, `the Dockerfile copies install-tools.mjs and agentdesk-tool`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/core test -- job-spec` and `pnpm --filter @agentdesk/runner test -- install-tools tool-wrapper dockerfile`; expect FAIL.
- [x] **Step 3: Implement** the job-spec change, installer, wrapper, entrypoint phase and ADR 0046 (amends the 0019 pattern / 0010).
- [x] **Step 4: Run** the same tests; expect PASS.
- [x] **Step 5: Commit** `feat(runner): install plugin-declared runner tools at pod start`.

### Task 14: Core intake on the plugin host

**Depends on:** Task 4, Task 5

**Files:**

- Modify: `packages/core/src/intake/process-ticket-event.ts`
- Modify: `packages/core/src/intake/route-reply.ts`
- Modify: `packages/core/src/intake/deliver-reply.ts`
- Modify: `packages/core/src/intake/start-run.ts`
- Modify: `packages/core/src/access/run-owner.ts`
- Modify: `packages/core/test/intake.int.test.ts`
- Modify: `packages/core/test/deliver-reply.test.ts`
- Modify: `packages/core/test/fixtures/reply-event.ts`
- Modify: `packages/core/test/fixtures/bot-comment.ts`
- Create: `packages/core/src/intake/legacy-event.ts`
- Modify: `apps/api/src/intake/intake.service.ts`
- Modify: `apps/api/src/intake/webhooks.controller.ts`
- Modify: `apps/api/src/dev/fake.controller.ts`
- Modify: `apps/worker/src/activities/poll.activity.ts`

**Interfaces:**

- Consumes: Task 5 `PluginHost`, `stubProviderPackage`; Task 4 `resolveProjects(..., side)`, `runs.ticketSide`.
- Produces: `IntakeDeps` replaces `registry` with `host: PluginHost`; core exports `type IntakeTicketEvent = TicketEvent /* SDK */ & { provider: ProviderId; side: TicketSide }` and the intake takes it in place of the old core `TicketEvent`; `processTicketEvent(deps, event, channel, known?)` resolves projects by `event.side`; board-side events read/comment through the project's board connection, code-side events through the code connection (`getChangeRequest`/`commentOnChangeRequest`); `checkoutRef` comes from the code connection's plugin; the new run row records `ticketSide = event.side`; `isAuthorizedAuthor` uses `event.authorTrusted` (no association literals left in core); a project whose board or code connection health is not `working` records outcome `ignored_connection` with reason `needs_reconnect` or `unavailable` and posts nothing. Code-side events in a project whose board connection differs from the code connection are recorded `ignored_target` until Task 52 (placeholder named there).
- Placeholder: `fromLegacyEvent(e: LegacyTicketEvent): IntakeTicketEvent` in `legacy-event.ts` (side `board`, `authorTrusted` from `OWNER|MEMBER|COLLABORATOR` or the fake's flag) keeps the old-adapter callers compiling: the webhooks controller (replaced by Task 15), the dev fake controller (replaced by Task 19) and the poll activity (replaced by Task 20). Task 22 deletes it.

- [x] **Step 1: Write failing tests** (core intake int, stub provider packages): `a board comment creates a run with ticket_side board and the checkout ref from the code plugin`, `same comment twice by webhook then poll creates one run` (BR-16), `an untrusted author creates no run` (BR-15), `a needs-reconnect board connection records ignored_connection and posts nothing` (BR-4, FR-12), `an unavailable provider records ignored_connection`, `a project created before 0055 (migrated rows) resolves and starts a run` (BR-28), `the reply is delivered to the ticket's side`, `owner notice comments through the board connection`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/core test:integration -- intake` and `pnpm --filter @agentdesk/core test -- deliver-reply`; expect FAIL.
- [x] **Step 3: Implement** the host-based intake, update `IntakeService` to pass `host` from `PLUGIN_HOST`, and wrap the three legacy callers with `fromLegacyEvent`.
- [x] **Step 4: Run** the tests, `pnpm --filter @agentdesk/api typecheck` and `pnpm --filter @agentdesk/worker typecheck`; expect PASS.
- [x] **Step 5: Commit** `feat(core): route intake through the plugin host by ticket side`.

### Task 15: API webhooks: deployment-wide and per-connection routes

**Depends on:** Task 9, Task 14

**Files:**

- Modify: `apps/api/src/intake/webhooks.controller.ts`
- Modify: `apps/api/src/intake/raw-body.ts`
- Modify: `apps/api/test/webhooks.int.test.ts`

**Interfaces:**

- Consumes: Task 5 `PluginHost.webhookSecret`, registry; Task 14 `IntakeService.process`.
- Produces: `POST /webhooks/:provider` (secret `null` → the plugin's deployment secret) and `POST /webhooks/:provider/:orgId/:connectionId` (`orgId`, `connectionId` parsed as uuid → 404 otherwise; secret from `host.webhookSecret`, none → 401). Order: provider lookup (unknown or not installed → 404), raw body present, secret, `verifyWebhook` (bad → 401), then `parseWebhook` and intake. The per-connection route also checks after parsing that the event's `externalId` equals that connection's `externalId` (else 401) before intake. Raw body is passed base64.

- [x] **Step 1: Write failing tests**: `wrong signature on the per-connection route answers 401 and runs no query` (spy on the pool), `missing secret answers 401 with no query`, `unknown provider answers 404`, `a removed plugin's provider answers 404` (FR-8), `non-uuid orgId answers 404`, `a valid fake-board delivery creates a run (202)`, `an event whose externalId differs from the connection answers 401`, `the deployment route keeps today's GitHub-style behaviour for fake`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/api test:integration -- webhooks`; expect FAIL.
- [x] **Step 3: Implement** both handlers.
- [x] **Step 4: Run** the tests; expect PASS.
- [x] **Step 5: Commit** `feat(api): add per-connection webhooks verified by the provider plugin`.

### Task 16: API providers and connections on the plugin host

**Depends on:** Task 5, Task 9

**Files:**

- Create: `apps/api/src/connections/providers.controller.ts`
- Modify: `apps/api/src/connections/connections.controller.ts`
- Modify: `apps/api/src/connections/connections.service.ts`
- Modify: `apps/api/src/connections/install-state.ts`
- Delete: `apps/api/src/connections/provider-tokens.ts`
- Modify: `apps/api/src/app.module.ts`
- Create: `apps/api/test/providers.int.test.ts`
- Modify: `apps/api/test/connections.int.test.ts`
- Modify: `apps/api/test/connections-token.int.test.ts`
- Create: `apps/api/test/helpers/github-oauth-stub.ts`

**Interfaces:**

- Consumes: Task 3 routes/DTOs; Task 5 host, `toProviderDto`, `connectionHealth`, `connectionSecretName`.
- Produces: `GET /api/providers` (installed providers, sorted by display name); `GET /api/connections` with `health`, capabilities limited to installed plugins, `method`, `actingAs`, `connectedBy`; `POST /api/connections/:provider/install` (body `{ method? }`, redirect methods only, state signed with `{ orgId, userId, provider, methodId, connectionId? }`); callback verifies state then `completeConnect`; `POST /api/connections/:provider` (form methods; fields validated against the manifest's declared fields: unknown key → 400, missing required → 400 with field errors, url fields must be https); `POST /api/connections/:connectionId/reconnect` (keeps the row; redirect → `{ kind: 'redirect', url }`, form → `{ kind: 'connected', connection }`); `GET /api/connections/:connectionId/boards`; `sync` kept for GitHub only via the connect authorization (no sign-in token; `ProviderTokens` removed). On create/reconnect: `config.method`, `config.actingAs` stored; credential and a fresh 32-byte webhook secret saved by `host.saveCredential`; for token/person connections `registerWebhook` is called with `${PUBLIC_ORIGIN}/webhooks/:provider/:orgId/:connectionId` (failure logged by code, polling still works). Unknown provider → 404. Status reset to `active` on reconnect.

- [x] **Step 1: Write failing tests** (real guard and `withOrg`): access matrix for every new route (allowed org admin; member, viewer and project admin → 403 before id lookup; org B admin → 404 for org A's connection id; `GET /api/providers` for any signed-in user); `form connect stores the secret in SecretStore and returns no secret field` (BR-11; scan the JSON for the value); `a missing declared field answers 400 with that field's error`; `reconnect keeps the row id and health becomes working` (BR-5); `a connection whose plugin is not installed lists as unavailable and is not deleted` (BR-6); `suspended lists as needs_reconnect`; `GitHub App callback runs its own user authorization and never calls the sign-in token path` (BR-38, loopback stub); `existing App connections with no secret still list working` (BR-28); `person connect shows actingAs`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/api test:integration -- providers connections`; expect FAIL.
- [x] **Step 3: Implement** the service on `PLUGIN_HOST`; register `ProvidersController` in `app.module.ts`.
- [x] **Step 4: Run** the tests; expect PASS.
- [x] **Step 5: Commit** `feat(api): connect providers through plugins with form, redirect and reconnect`.

### Task 17: API project create and read with repository and board

**Depends on:** Task 4, Task 5, Task 9

**Files:**

- Modify: `apps/api/src/projects/projects.service.ts`
- Modify: `apps/api/src/projects/project-schedules.ts`
- Modify: `apps/api/test/projects.int.test.ts`

**Interfaces:**

- Consumes: Task 3 `CreateProjectRequest`/`ProjectDto`; Task 4 `projects.boardPath`; Task 5 host.
- Produces: create resolves `codeConnectionId ?? connectionId` and `(boardConnectionId, boardPath) ?? (code connection, repoPath)`; both connections must be in the session org (404 otherwise), the code one must offer installed code, the board one installed board (400 `{ field: 'codeConnectionId' | 'boardConnectionId' }` otherwise, FR-10); `triggerMode` must be one the board plugin's `intake` declares (400); repo must be in `listRepos`, board in `listBoards` (400). `ProjectDto` fills `boardProvider`, `boardPath`, `codeHealth`, `boardHealth`, account names; `repoUrl`/`skillFileBaseUrl` via the code plugin; polling schedule uses the board connection. Replaces the Task 3 projects placeholders.

- [x] **Step 1: Write failing tests**: `creates a mixed project (fake code + fake-board board) and returns both` (BR-8), `legacy connectionId body creates a same-connection project` (BR-9, BR-28), `a board-only connection as code answers 400` (BR-7), `a board connection of another org answers 404`, `polling on a webhook-only board plugin answers 400` (BR-10), `the same repo twice on one code connection answers 409`, `two projects may share a board`, `health fields read needs_reconnect for a revoked board connection`, access: org admin allowed, member 403, org B 404.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/api test:integration -- projects`; expect FAIL.
- [x] **Step 3: Implement**.
- [x] **Step 4: Run** the tests; expect PASS.
- [x] **Step 5: Commit** `feat(api): create projects with a repository and a board from any connection`.

### Task 18: API tickets, skills and repo plugins on the plugin host

**Depends on:** Task 5, Task 9

**Files:**

- Modify: `apps/api/src/tickets/tickets.service.ts`
- Modify: `apps/api/src/skills/skills.service.ts`
- Modify: `apps/api/src/setup/plugins.service.ts`
- Modify: `apps/api/test/tickets.int.test.ts`
- Modify: `apps/api/test/skills.int.test.ts`
- Modify: `apps/api/test/plugins.int.test.ts`

**Interfaces:**

- Consumes: Task 5 host and error mapping.
- Produces: PR states read through the code connection's `changeRequestStates` with ref strings as stored (`#N`); skills and repo file reads through the code connection; `ProviderReauthRequiredError` / `ProviderUnavailableError` keep today's problem types. No route change.

- [x] **Step 1: Write failing tests**: `pr-states returns states keyed by #N refs`, `skills list/read/write/delete go through the code connection`, `a revoked code connection answers the reauthorization problem`, `plugins list reads .claude/settings.json through the code plugin`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/api test:integration -- tickets skills plugins`; expect FAIL.
- [x] **Step 3: Implement**.
- [x] **Step 4: Run** the tests; expect PASS.
- [x] **Step 5: Commit** `refactor(api): read tickets, skills and repo files through the plugin host`.

### Task 19: API dev fake routes on the fake plugin package

**Depends on:** Task 9, Task 14

**Files:**

- Modify: `apps/api/src/dev/fake.controller.ts`
- Create: `apps/api/src/dev/fake-authorize.controller.ts`
- Modify: `apps/api/src/intake/intake.module.ts`
- Create: `apps/api/test/dev-fake.int.test.ts`

**Interfaces:**

- Consumes: `@agentdesk/plugin-fake/dev` (`fakeDevControls`), Task 14 intake.
- Produces (dev only, refused in production as today): existing `POST /dev/fake/tickets`, `POST /dev/fake/comments` (adds `provider: 'fake' | 'fake-board'`, `trusted?: boolean`, `ticketRef?` for `FB-…`; `ticketNumber` still accepted for `fake`), `GET /dev/fake/posted` (adds `provider`, `ticketRef`); new `POST /dev/fake/connections/:externalId/revoke` and `/restore`; `GET /dev/fake/authorize` (renders a minimal page with a "Continue" button per `account` number, then redirects to the connect or link callback with `code`); all inputs Zod-validated, refs and paths strict regexes.

- [x] **Step 1: Write failing tests**: `fake-board comment by webhook reaches intake with ref FB-12`, `revoke then restore flips connection health`, `authorize redirects to the callback with the state unchanged and account n`, `every /dev route answers 404 when dev routes are off`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/api test:integration -- dev-fake`; expect FAIL.
- [x] **Step 3: Implement**.
- [x] **Step 4: Run** the tests; expect PASS.
- [x] **Step 5: Commit** `feat(api): drive the fake plugins from dev routes`.

### Task 20: Worker polling and setup tests on the plugin host

**Depends on:** Task 9, Task 14

**Files:**

- Modify: `apps/worker/src/activities/poll.activity.ts`
- Modify: `apps/worker/src/activities/poll-ops.ts`
- Modify: `apps/worker/src/activities/setup-test.activities.impl.ts`
- Modify: `apps/worker/src/main.ts`
- Modify: `apps/worker/test/poll.int.test.ts`
- Modify: `apps/worker/test/poll-ops.test.ts`
- Modify: `apps/worker/test/setup-test.activities.int.test.ts`

**Interfaces:**

- Consumes: Task 5 host and `PLUGIN_HOST`.
- Produces: poll deps `{ host: PluginHost }` replace `registry`; polling calls the board connection's `pollEvents({ boardPath, cursor })` and hands events to intake with `side: 'board'`; `ProviderReauthRequiredError` (host already marked the row `revoked`) pauses polling with `pausedReason 'revoked'` and fails non-retryably (N9); setup tests mint the workspace token through the code connection. `main.ts` passes `host` to these activities.

- [x] **Step 1: Write failing tests**: `polling a fake-board project hands FB refs to intake`, `reauth marks the connection revoked and the activity fails non-retryably` (N9, FR-12), `rate_limited backs off until retryAfter` (time-skipping env), `setup test mints through the code connection`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/worker test -- poll-ops` and `pnpm --filter @agentdesk/worker test:integration -- poll setup-test`; expect FAIL.
- [x] **Step 3: Implement**.
- [x] **Step 4: Run** the tests; expect PASS.
- [x] **Step 5: Commit** `refactor(worker): poll boards and run setup tests through the plugin host`.

### Task 21: Worker run activities on the plugin host

**Depends on:** Task 4, Task 13, Task 20

**Files:**

- Modify: `apps/worker/src/activities/run.activities.impl.ts`
- Modify: `apps/worker/src/activities/run.activities.ts`
- Modify: `apps/worker/src/main.ts`
- Modify: `images/runner/agentdesk-status.mjs`
- Modify: `images/runner/test/agentdesk-status.test.ts`
- Modify: `apps/worker/test/run.activities.int.test.ts`

**Interfaces:**

- Consumes: Task 5 host; Task 13 `runnerTools` job-spec input; Task 4 `runs.ticketSide`, `runs.changeRequestUrl`.
- Produces: run deps `{ host }` replace `adapters`; token mint, `repoUrl`, `gitCredentialUsername`, `cliTokenEnvName`, `checkoutRef` and `commitIdentity` from the code connection; job spec gets `runnerTools` from the code plugin; result and status comments go to `runs.ticket_side` (board connection `comment` or code connection `commentOnChangeRequest`); the status protocol (ADR-0020) adds `pushedBranches: string[]` from the runner, and the worker calls `findChangeRequest(branch)` for each new branch and stores the first https `url` in `runs.change_request_url` (never a non-https URL); `PluginError{reauth}` fails non-retryably.

- [x] **Step 1: Write failing tests**: `a fake-board run mints from the fake code connection and posts the result on the FB ticket` (BR-12 at activity level), `a code-side run posts on the change request`, `a pushed branch fills change_request_url with the https URL`, `a non-https URL from a plugin is not stored`, `runner tools from the code plugin reach the job spec`, `reauth fails the activity non-retryably`; runner: `status reports pushed branches`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/worker test:integration -- run.activities` and `pnpm --filter @agentdesk/runner test -- agentdesk-status`; expect FAIL.
- [x] **Step 3: Implement**.
- [x] **Step 4: Run** the tests; expect PASS.
- [x] **Step 5: Commit** `refactor(worker): run activities use the plugin host and report change requests`.

### Task 22: Wire the plugins and remove the old adapters

**Depends on:** Task 7, Task 11, Task 15, Task 16, Task 17, Task 18, Task 19, Task 21

**Files:**

- Delete: `packages/core/src/adapters/registry.ts`
- Delete: `packages/core/src/adapters/linked-refs.ts`
- Modify: `packages/core/src/adapters/project.ts`
- Delete: `packages/core/src/intake/legacy-event.ts`
- Delete: `packages/core/src/adapters/github/app.ts`
- Delete: `packages/core/src/adapters/github/board.ts`
- Delete: `packages/core/src/adapters/github/codehost.ts`
- Delete: `packages/core/src/adapters/github/webhook.ts`
- Delete: `packages/core/src/adapters/fake/board.ts`
- Delete: `packages/core/src/adapters/fake/codehost.ts`
- Delete: `packages/core/src/adapters/fake/store.ts`
- Modify: `packages/core/src/adapters/types.ts`
- Modify: `packages/core/src/index.ts`
- Modify: `packages/core/src/config.ts`
- Delete: `packages/core/test/adapters/github.test.ts`
- Delete: `packages/core/test/adapters/fake.test.ts`
- Delete: `packages/core/test/adapters/linked-refs.test.ts`
- Modify: `packages/core/test/adapters/project.test.ts`
- Delete: `packages/core/test/fixtures/github/comments.list.json`
- Delete: `packages/core/test/fixtures/github/commits.skill.json`
- Delete: `packages/core/test/fixtures/github/contents.settings-file.json`
- Delete: `packages/core/test/fixtures/github/contents.skill-file.json`
- Delete: `packages/core/test/fixtures/github/contents.skills-dir.json`
- Delete: `packages/core/test/fixtures/github/graphql.pr-closing-issues.json`
- Delete: `packages/core/test/fixtures/github/graphql.pr-states.json`
- Delete: `packages/core/test/fixtures/github/installation.repos.json`
- Delete: `packages/core/test/fixtures/github/installation.token.json`
- Delete: `packages/core/test/fixtures/github/issue.json`
- Delete: `packages/core/test/fixtures/github/issue_comment.created.json`
- Delete: `packages/core/test/fixtures/github/pull.closes.json`
- Delete: `packages/core/test/fixtures/github/pull.json`
- Delete: `apps/api/src/adapters/adapter-registry.module.ts`
- Modify: `apps/api/src/app.module.ts`
- Modify: `apps/worker/src/worker.module.ts`
- Modify: `apps/worker/src/main.ts`
- Modify: `apps/api/test/helpers/fixtures.ts`
- Modify: `.env.example`
- Modify: `turbo.json`
- Modify: `apps/web/playwright.config.ts`
- Modify: `scripts/e2e-local.ts`
- Modify: `docs/runbooks/local-dev.md`
- Modify: `docs/runbooks/platform-setup.md`
- Modify: `docs/conventions/security.md`
- Modify: `docs/conventions/backend.md`

**Interfaces:**

- Consumes: every caller task above; the real `githubProvider`, `gitlabProvider`, `fakeProvider`, `fakeBoardProvider`.
- Produces: `AdapterRegistry`, `BoardAdapter`, `CodeHostAdapter`, `createAdapterRegistry`, `ENABLE_FAKE_PROVIDER` gone; `adapters/types.ts` keeps only the error classes and `skillDescription`/`skillFoldersOf` still used (or they move to `providers/errors.ts`; exports keep their names). `toAdapterProject` is removed (host binding replaces it); `browserRepoUrl` stays in `adapters/project.ts`; the Task 14 `fromLegacyEvent` placeholder is deleted. `.env.example`: `PROVIDER_PLUGINS=fake-code,fake-board,fake-board-board`, `GITLAB_BASE_URL`, `GITLAB_CLIENT_ID`, `GITLAB_CLIENT_SECRET`; the local stack, turbo env passthrough and Playwright web server use `PROVIDER_PLUGINS`. No placeholder from Task 1 remains for github, gitlab or fake.

- [x] **Step 1: Write the failing check**: `grep -rn "AdapterRegistry\|ENABLE_FAKE_PROVIDER\|adapters/github\|adapters/fake\|fromLegacyEvent\|toAdapterProject" apps packages scripts turbo.json .env.example` must print nothing; add `registry.test.ts` case `BUILTIN_PROVIDER_PACKAGES create real runtimes for github, gitlab, fake and fake-board`.
- [x] **Step 2: Run** the grep and `pnpm --filter @agentdesk/core test -- providers`; expect FAIL.
- [x] **Step 3: Delete** the old adapters and module, wire the host everywhere, update env and docs.
- [x] **Step 4: Run** `pnpm typecheck`, `pnpm --filter @agentdesk/core test`, `pnpm --filter @agentdesk/api test:integration -- connections projects webhooks`, `pnpm --filter @agentdesk/worker test:integration -- poll run.activities`, then with the stack up `pnpm --filter @agentdesk/web exec playwright test e2e/local/run.spec.ts` and `pnpm exec tsx scripts/e2e-local.ts` (BR-28, TC-28.1 unchanged); expect PASS.
- [x] **Step 5: Commit** `refactor(core): replace the adapter registry with provider plugins`.

### Task 23: Storybook: Connections components and screen

**Depends on:** Task 3

Blocker from the spec ("Storybook first"): Task 26 and Task 34 wait for this task.

**Files:**

- Create: `apps/web/src/components/CapabilityChips.tsx`
- Create: `apps/web/src/components/CapabilityChips.stories.tsx`
- Create: `apps/web/src/components/ProviderCard.tsx`
- Create: `apps/web/src/components/ProviderCard.module.css`
- Create: `apps/web/src/components/ProviderCard.stories.tsx`
- Create: `apps/web/src/components/ConnectionRow.tsx`
- Create: `apps/web/src/components/ConnectionRow.module.css`
- Create: `apps/web/src/components/ConnectionRow.stories.tsx`
- Create: `apps/web/src/components/ConnectionRow.test.tsx`
- Create: `apps/web/src/components/ConnectDialog.tsx`
- Create: `apps/web/src/components/ConnectDialog.module.css`
- Create: `apps/web/src/components/ConnectDialog.stories.tsx`
- Create: `apps/web/src/components/ConnectDialog.test.tsx`
- Modify: `apps/web/src/components/ProviderMark.tsx`
- Modify: `apps/web/src/components/ProviderMark.stories.tsx`
- Modify: `apps/web/src/components/ProviderMark.test.tsx`
- Modify: `apps/web/src/ds/providerLogos.ts`
- Modify: `apps/web/src/ds/providerLogos.test.ts`
- Create: `apps/web/src/screens/OrgConnections.tsx`
- Create: `apps/web/src/screens/connections.stories.tsx`
- Modify: `apps/web/src/screens/storyIds.ts`
- Create: `apps/web/src/mocks/dto/providers.ts`
- Modify: `apps/web/src/mocks/dto/connections.ts`
- Create: `apps/web/src/mocks/msw/connections.ts`
- Modify: `apps/web/src/mocks/msw/handlers.ts`
- Modify: `apps/web/src/mocks/msw/scenarios.ts`
- Modify: `apps/web/src/mocks/msw/contract.test.ts`
- Modify: `apps/web/scripts/parity.mjs`
- Modify: `design/prototype/project/canvas.json`

**Interfaces:**

- Consumes: Task 3 `ProviderDto`, `ConnectionDto`, `ConnectFormRequest`.
- Produces: presentational components (props are contract DTOs plus callbacks): `ProviderMark({ provider: ProviderDto | { id: string; displayName: string; logo: ProviderDto['logo'] }, size? })` paints path data in currentColor with a monogram fallback and refuses any path containing `<` or `"`; `CapabilityChips({ capabilities })`; `ProviderCard({ provider, canConnect, connecting, onConnect })`; `ConnectionRow({ connection, provider: ProviderDto | null, canManage, onReconnect })` (phone stacked lines "Account", "Tools", "Made with", "Status"); `ConnectDialog({ provider, open, saving, fieldErrors, formError: { requestId } | null, onSubmit(method, fields), onRedirect(method), onClose })` (method choice when 2+ methods, secret inputs always start empty); screen `OrgConnections({ state: 'loading' | 'error' | 'forbidden' | 'ready', providers, connections, canConnect, requestId?, ... })`. Fixtures: providers github, gitlab, jira, trello, fake, fake-board; connections in each health; MSW handlers for `GET /api/providers`, `GET/POST /api/connections*`; mock scenario `connections-uninstalled-provider` (a Trello connection, Trello not installed) for TC-6.4.
- Stories: one per spec state and board: OrgConnections, Loading, Empty, Error, Forbidden, ReadOnly, NeedsReconnect, Unavailable (no Trello under Available tools), RowMenu, Connecting, ConnectMethod, ConnectFields, ConnectFieldErrors, ConnectSaving, ConnectFormError, Phone; component stories for each new component's states. Register every new board in `canvas.json`, `storyIds.ts` and `parity.mjs` together.

- [x] **Step 1: Write failing tests**: `ConnectionRow shows "Needs reconnect" with the message and a Reconnect button only when canManage`, `ConnectionRow for a person connection shows "as {login}"`, `ConnectDialog skips the method choice for one method`, `ConnectDialog secret field is empty on reopen and has type password`, `ConnectDialog keeps text fields after a form error`, `ProviderMark falls back to the monogram for markup in path data`, `contract test parses providers and connections fixtures`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web test -- ConnectionRow ConnectDialog ProviderMark contract`; expect FAIL.
- [x] **Step 3: Implement** components, screen, fixtures, handlers, stories and registrations.
- [x] **Step 4: Run** the tests, then `pnpm --filter @agentdesk/web build-storybook && (cd apps/web && node scripts/parity.mjs)` and compare the new boards' `parity-out/<board>.{story,proto}.png`; expect PASS (stories match the boards except the two story-only fixes named in the plan header).
- [x] **Step 5: Commit** `feat(web): add Connections components, screen and stories`.

### Task 24: Storybook: repository and board setup, project menu, banners and desk panel

**Depends on:** Task 23

Blocker from the spec ("Storybook first"): Task 27 and Task 28 wait for this task.

**Files:**

- Modify: `apps/web/src/screens/Setup1.tsx`
- Modify: `apps/web/src/screens/setup.stories.tsx`
- Modify: `apps/web/src/components/RepoBlock.tsx`
- Modify: `apps/web/src/components/RepoBlock.stories.tsx`
- Modify: `apps/web/src/components/RepoBlock.test.tsx`
- Modify: `apps/web/src/components/ProjectRow.tsx`
- Modify: `apps/web/src/components/ProjectRow.stories.tsx`
- Create: `apps/web/src/components/ProjectNotices.tsx`
- Create: `apps/web/src/components/ProjectNotices.stories.tsx`
- Create: `apps/web/src/components/ProjectNotices.test.tsx`
- Modify: `apps/web/src/screens/DeskAgentPanels.tsx`
- Modify: `apps/web/src/screens/DeskAgent.tsx`
- Modify: `apps/web/src/screens/desk.stories.tsx`
- Modify: `apps/web/src/screens/runs.stories.tsx`
- Modify: `apps/web/src/screens/storyIds.ts`
- Create: `apps/web/src/mocks/dto/boards.ts`
- Modify: `apps/web/src/mocks/dto/projects.ts`
- Modify: `apps/web/src/mocks/setup.ts`
- Modify: `apps/web/src/mocks/shellMenus.tsx`
- Modify: `apps/web/src/mocks/msw/connections.ts`
- Modify: `apps/web/src/mocks/msw/scenarios.ts`
- Modify: `apps/web/scripts/parity.mjs`
- Modify: `design/prototype/project/canvas.json`

**Interfaces:**

- Consumes: Task 23 components; Task 3 DTOs.
- Produces: `Setup1` props: `{ codeConnections, boardConnections, codeConnectionId, boardConnectionId, repos: ListState<RepoDto>, boards: ListState<BoardDto>, triggerModes: TriggerMode[], fieldErrors: { repo?, board? }, canConnect, orgName, ... }` with states for every spec case (no code connection, no board connection, needs reconnect, lists loading/empty/error, field errors) and step rail "Step 1 of 5"; `RepoBlock` adds a board line with health per side; `ProjectNotices({ needsReconnect: ProviderDto[], unavailable: ProviderDto[], unlinked: [] })` (unlinked rendering arrives in Task 42); `ConnectionPanel` (replaces `GitHubPanel`) with Repository and Board blocks; desk tab label "Repository and board". Mock scenarios `setup-split-connections` (code-only + board-only), `board-polling-only`, `board-webhook-only`, `board-both-modes`, `no-board-connection`.
- Stories: Setup1Mixed, Setup1SameConnection, Setup1NoConnection, Setup1NoConnectionMember, Setup1NoBoardConnection, Setup1NeedsReconnect, Setup1RepoLoading, Setup1RepoEmpty, Setup1RepoError, Setup1BoardLoading, Setup1BoardEmpty, Setup1BoardError, Setup1FieldErrors, RunsSideMenuBoard, RunsSideMenuBoardReconnect, RunsSideMenuBoardUnavailable, RunsConnectionNeedsReconnect, RunsProviderUnavailable, DeskAgentConnection, DeskAgentConnectionNeedsReconnect, DeskAgentConnectionUnavailable; registrations in all three files.

- [x] **Step 1: Write failing tests**: `RepoBlock shows "{Provider} · {account} / {board}" with health per side`, `only the side whose plugin is removed reads Unavailable`, `ProjectNotices needs-reconnect banner has "Open Connections"`, `Setup1 disables Continue in every empty, error, needs-reconnect and no-connection state` (story play or unit).
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web test -- RepoBlock ProjectNotices setup`; expect FAIL.
- [x] **Step 3: Implement** the presentational changes, fixtures, scenarios, stories and registrations.
- [x] **Step 4: Run** the tests and the parity check as in Task 23 for the new boards; expect PASS.
- [x] **Step 5: Commit** `feat(web): add repository and board setup, project health and desk panel stories`.

### Task 25: Storybook: ticket refs and run refs

**Depends on:** Task 24

Blocker from the spec ("Storybook first"): Task 29 and Task 53 wait for this task.

**Files:**

- Modify: `apps/web/src/ds/TicketRef.tsx`
- Create: `apps/web/src/ds/TicketRef.stories.tsx`
- Modify: `apps/web/src/components/TicketSummary.tsx`
- Modify: `apps/web/src/components/RunRow.tsx`
- Modify: `apps/web/src/components/RunRow.stories.tsx`
- Modify: `apps/web/src/screens/RunDetail.tsx`
- Modify: `apps/web/src/screens/runDetail.stories.tsx`
- Modify: `apps/web/src/screens/Runs.tsx`
- Modify: `apps/web/src/screens/runs.stories.tsx`
- Modify: `apps/web/src/screens/storyIds.ts`
- Modify: `apps/web/src/mocks/dto/runs.ts`
- Modify: `apps/web/src/mocks/runDetail.tsx`
- Modify: `apps/web/scripts/parity.mjs`
- Modify: `design/prototype/project/canvas.json`

**Interfaces:**

- Produces: `TicketRef({ refText: string; kind: TicketKind; provider: { displayName: string; changeRequestLabel: string }; state? })` shows only the provider's id, accessible name "Ticket {id}" or "{changeRequestLabel} {id}"; `TicketSummary`/`RunRow` take `{ ticket, changeRequest: { ref, url, provider } | null, ticketProvider }` and render "Open in {Provider}" per ref; `RunDetail` header for a mixed run ("/code-build on ACME-142 opened !48") with two actions; Runs list "change request only" group. Stories: TicketRef variants (`#148`, `!5`, `FB-12`, `ABC-12`), RunSucceededMixed, change request not yet opened, RunsPagedLinkedPrOnly updated.

- [x] **Step 1: Write failing tests**: `TicketRef shows FB-12 verbatim with accessible name "Ticket FB-12"`, `a GitHub PR reads "#148" with name "Pull request #148"`, `RunRow shows "Open in Fake Board"`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web test -- TicketRef RunRow`; expect FAIL.
- [x] **Step 3: Implement** presentational changes, fixtures, stories and registrations.
- [x] **Step 4: Run** the tests and the parity check as in Task 23 for RunSucceededMixed; expect PASS.
- [x] **Step 5: Commit** `feat(web): show ticket and change request ids as the provider gives them in stories`.

### Task 26: Web: Connections page

**Depends on:** Task 23

**Files:**

- Create: `apps/web/src/app/routes/o.$org.settings.connections.tsx`
- Modify: `apps/web/src/app/routeTree.gen.ts`
- Create: `apps/web/src/features/connections/queries.ts`
- Create: `apps/web/src/features/connections/mutations.ts`
- Create: `apps/web/src/features/connections/connect.form.ts`
- Create: `apps/web/src/features/connections/connect.form.test.ts`
- Create: `apps/web/src/features/connections/connections.route.test.tsx`
- Modify: `apps/web/src/features/chrome/nav.ts`
- Modify: `apps/web/src/features/chrome/nav.test.ts`

**Interfaces:**

- Consumes: Task 23 `OrgConnections`, `ConnectDialog`; Task 3 routes.
- Produces: query keys `['org', slug, 'providers']` and `['org', slug, 'connections']` (refetch on focus); mutations `connectForm`, `startConnect` (navigates to the returned URL), `reconnect`; all invalidate the connections list, no optimistic add; `connectFormSchema(provider)` builds the request schema from declared fields with the spec's field errors ("Enter a full URL, like {example}.", "Enter an email address.", "Enter the {field label}."); `fieldErrorsFromProblem` for server errors. Nav: `ORG_SETTINGS_ORDER` = members, invitations, connections, audit, general, resources; tab gated by `connection:read`; Connect/Reconnect hidden without `connection:create`. Redirect return focuses the heading and announces in a live `Banner`.

- [x] **Step 1: Write failing tests**: route test (MSW): `lists installed providers and connections`, `hides Connect without connection:create`, `shows the forbidden state without connection:read`, `a form error keeps text fields and clears the secret`, `the tab sits after Invitations`; form: `url field error uses the example`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web test -- connections nav`; expect FAIL.
- [x] **Step 3: Implement** the route, queries, mutations and nav.
- [x] **Step 4: Run** the tests and `pnpm --filter @agentdesk/web typecheck`; expect PASS.
- [x] **Step 5: Commit** `feat(web): add the org Connections page`.

### Task 27: Web: repository and board setup step

**Depends on:** Task 24

**Files:**

- Modify: `apps/web/src/app/routes/o.$org.projects.new.$step.tsx`
- Modify: `apps/web/src/features/setup/queries.ts`
- Modify: `apps/web/src/features/setup/mutations.ts`
- Modify: `apps/web/src/features/setup/map.ts`
- Modify: `apps/web/src/features/setup/map.test.ts`
- Modify: `apps/web/src/features/setup/setup.route.test.tsx`
- Delete: `apps/web/src/features/setup/reauth.ts`

**Interfaces:**

- Consumes: Task 24 `Setup1` props; Task 3 `CreateProjectRequest` (new four-field shape).
- Produces: queries `['org', slug, 'connections', id, 'repos']` and `['org', slug, 'connections', id, 'boards']` invalidated on connection change; code picker lists connections with installed code, board picker with installed board; board defaults to the code connection when it offers board; trigger choice limited to the board provider's `intake`, single mode preselected; create sends `{ codeConnectionId, repoPath, boardConnectionId, boardPath, triggerMode, pollIntervalSeconds? }`; the inline GitHub install and "Reconnect GitHub" banner are removed.

- [x] **Step 1: Write failing tests**: `board picker defaults to the same connection when it offers board`, `polling-only board preselects polling and hides webhook`, `Continue stays disabled until repo and board are picked and shows "Pick a board."`, `no connection shows "Open Connections" for admins and "Ask an admin of {org}…" for others`, `create sends the four-field body`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web test -- setup`; expect FAIL.
- [x] **Step 3: Implement**.
- [x] **Step 4: Run** the tests; expect PASS.
- [x] **Step 5: Commit** `feat(web): pick a repository and a board in project setup`.

### Task 28: Web: project health, board line and desk "Repository and board" tab

**Depends on:** Task 24, Task 26

**Files:**

- Modify: `apps/web/src/app/shell/ShellHost.tsx`
- Modify: `apps/web/src/app/routes/o.$org.p.$project.runs.index.tsx`
- Modify: `apps/web/src/app/routes/o.$org.p.$project.desk.agent.tsx`
- Modify: `apps/web/src/app/routes/o.$org.p.$project.runs.$run.tsx`
- Modify: `apps/web/src/features/projects/map.ts`
- Modify: `apps/web/src/features/projects/map.test.ts`
- Modify: `apps/web/src/features/chrome/nav.ts`
- Modify: `apps/web/src/features/chrome/nav.test.ts`
- Modify: `apps/web/src/features/desk/agent.tabs.route.test.tsx`
- Modify: `apps/web/src/features/runs/runs.route.test.tsx`

**Interfaces:**

- Consumes: Task 24 `RepoBlock`, `ProjectNotices`, `ConnectionPanel`; `ProjectDto` health fields; providers query from Task 26.
- Produces: side menu board line and health; runs page and run detail banners for needs reconnect (with "Open Connections" only for `connection:create`) and unavailable (a running run that can no longer report back shows the connection state); desk tab and side menu item "Repository and board".

- [x] **Step 1: Write failing tests**: `runs page shows the needs-reconnect banner for a revoked board connection`, `unavailable provider shows "{Provider} is unavailable"`, `side menu reads "Repository and board"`, `desk tab renders ConnectionPanel with both blocks`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web test -- runs.route agent.tabs nav projects/map`; expect FAIL.
- [x] **Step 3: Implement**.
- [x] **Step 4: Run** the tests; expect PASS.
- [x] **Step 5: Commit** `feat(web): show repository and board health on project pages`.

### Task 29: Ticket refs as given: drop the ticket number from contracts, API and web

**Depends on:** Task 4, Task 14, Task 18, Task 21, Task 25, Task 28

**Files:**

- Modify: `packages/contracts/src/schemas/runs.ts`
- Modify: `packages/contracts/src/schemas/runs.test.ts`
- Modify: `apps/api/src/runs/runs.service.ts`
- Modify: `apps/api/src/runs/run-search.ts`
- Modify: `apps/api/src/runs/linked-tickets.ts`
- Modify: `apps/api/test/runs.int.test.ts`
- Modify: `apps/web/src/features/runs/map.ts`
- Modify: `apps/web/src/features/runs/map.test.ts`
- Modify: `apps/web/src/features/runs/detail.map.ts`
- Modify: `apps/web/src/features/runs/detail.map.test.ts`
- Modify: `apps/web/src/features/runs/runs.route.test.tsx`
- Modify: `apps/web/src/mocks/dto/runs.ts`
- Modify: `apps/web/src/mocks/runsLinked.ts`
- Modify: `apps/web/src/mocks/msw/linkedTickets.ts`
- Modify: `apps/web/src/mocks/msw/prStates.ts`
- Modify: `packages/db/src/schema/app.ts` (`runs.change_request_ref`)
- Create: `packages/db/migrations/0056_change_request_ref.sql`, `packages/db/migrations/meta/0056_snapshot.json` (journal entry)
- Modify: `apps/worker/src/activities/run.activities.impl.ts` (store the ref with the URL)
- Modify: `packages/core/src/intake/process-ticket-event.ts` (no `ticket_number` write)

**Interfaces:**

- Consumes: Task 25 `TicketRef` props; Task 4 rewritten refs.
- Produces: `TicketDto` and `LinkedTicketDto` lose `number`; `RunDto.ticketSide`/`changeRequestUrl` from the columns (replaces the Task 3 runs placeholders); `RunDto` adds `ticketProvider: Provider` and `changeRequest: { ref: string; url: string; provider: Provider } | null`; the run list `ticket` filter and free-text search match `ticket_ref` text exactly / by substring (no number cast); linked-ticket ordering by ref text with natural sort of the digits; `ticket_number` is never written or read.

- [x] **Step 1: Write failing tests**: `search "#12" finds runs on ticket #12`, `search "FB-12" finds the fake-board run`, `RunDto has no ticket.number and has ticketSide`, `linked tickets sort #2 before #10`, web map tests with refs.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/api test:integration -- runs` and `pnpm --filter @agentdesk/web test -- runs`; expect FAIL.
- [x] **Step 3: Implement**.
- [x] **Step 4: Run** the tests, `pnpm --filter @agentdesk/contracts test`, `pnpm typecheck`; expect PASS.
- [x] **Step 5: Commit** `feat(api): store and show ticket ids as the provider gives them`.

### Task 30: Web: provider-neutral copy pass

**Depends on:** Task 27, Task 29

**Files:**

- Modify: `apps/web/src/screens/Projects.tsx`
- Modify: `apps/web/src/screens/ProjectsEmpty.tsx`
- Modify: `apps/web/src/screens/SetupReady.tsx`
- Modify: `apps/web/src/screens/RunsProblems.tsx`
- Modify: `apps/web/src/screens/RunTerminalArea.tsx`
- Modify: `apps/web/src/screens/Overview.tsx`
- Modify: `apps/web/src/screens/deleteProjectCopy.ts`
- Modify: `apps/web/src/components/GitHubComment.tsx`
- Modify: `apps/web/src/screens/overview.stories.tsx`
- Modify: `apps/web/src/mocks/connection.ts`

**Interfaces:**

- Produces: every "GitHub" string in these files becomes a `{Provider}` template fed from `ProviderDto.displayName` (or the project's `codeProvider`/`boardProvider` display name); GitHub projects read exactly as today. Its own PR (frontend.md §8).

- [x] **Step 1: Write failing check**: `grep -nw "GitHub" <files above>` prints only provider-data fallbacks; story snapshot for a GitLab project shows "GitLab".
- [x] **Step 2: Run** the grep and `pnpm --filter @agentdesk/web test -- Projects Overview`; expect FAIL.
- [x] **Step 3: Implement** the copy pass.
- [x] **Step 4: Run** the tests; expect PASS.
- [x] **Step 5: Commit** `fix(web): name providers from plugin data`.

### Task 31: E2E: Connections (local)

**Depends on:** Task 19, Task 22, Task 26

**Files:**

- Create: `apps/web/e2e/local/connections.spec.ts`
- Modify: `apps/web/e2e/local/helpers.ts`
- Modify: `apps/web/e2e/local/connections-sync-access.spec.ts`

**Interfaces:**

- Produces helpers: `connectFake(page, method: 'app' | 'token' | 'person', account?: number): Promise<ConnectionDto>`, `connectFakeBoard(page, fields?): Promise<ConnectionDto>`, `revokeConnection(page, externalId)`, `restoreConnection(page, externalId)`, `createProjectWith(page, { code: ConnectionDto; repo: string; board?: ConnectionDto; boardPath?: string; triggerMode? }): Promise<{ projectId: string }>`, `addFakeBoardTicket(page, boardPath): Promise<string /* FB-n */>`, `commentOnFakeBoard(page, { projectId, ticketRef, body, author, deliver })`.
- Covers BR-1, BR-2, BR-3, BR-11 (part), BR-37, BR-38: TC-1.1, TC-1.2, TC-2.1, TC-2.2, TC-2.3, TC-2.4, TC-3.1, TC-3.2, TC-3.3, TC-3.4, TC-3.5, TC-11.1, TC-37.1, TC-37.2, TC-37.3, TC-38.1.

- [x] **Step 1: Write** the spec with one `test()` per TC id in its title; role cases use `freshUser` + `grant` (TC-3.x are the lower-role e2e).
- [x] **Step 2: Run** with the stack up `pnpm --filter @agentdesk/web exec playwright test e2e/local/connections.spec.ts e2e/local/connections-sync-access.spec.ts`; fix only real bugs (a bug fix starts with a failing unit/int test in the owning package).
- [x] **Step 3: Run** again; expect PASS.
- [x] **Step 4: Commit** `test(web): e2e for connecting providers and Connections access`.

### Task 32: E2E: connection health and reconnect (local)

**Depends on:** Task 28, Task 31

**Files:**

- Create: `apps/web/e2e/local/connection-health.spec.ts`

**Interfaces:**

- Consumes: Task 31 helpers.
- Covers BR-4, BR-5, BR-11 (run output), BR-41: TC-4.1, TC-4.2, TC-4.3, TC-5.1, TC-5.2, TC-5.3, TC-11.2, TC-41.1, TC-41.2.

- [x] **Step 1: Write** the spec (TC-11.2: run on a fake-board-secret connection, then assert the secret value is absent from `GET /api/runs/:id/log`, the transcript and run events).
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web exec playwright test e2e/local/connection-health.spec.ts`; expect PASS after fixes.
- [x] **Step 3: Commit** `test(web): e2e for needs-reconnect and reconnect`.

### Task 33: E2E: repository and board setup (mock and local)

**Depends on:** Task 27, Task 31

**Files:**

- Create: `apps/web/e2e/mock/setup-repo-board.spec.ts`
- Modify: `apps/web/e2e/mock/mock.ts`
- Create: `apps/web/e2e/local/setup-repo-board.spec.ts`

**Interfaces:**

- Produces mock helper `setSetupScenario(page, scenario: 'setup-split-connections' | 'board-polling-only' | 'board-webhook-only' | 'board-both-modes' | 'no-board-connection')`.
- Covers BR-7, BR-8, BR-9, BR-10, BR-28: TC-7.1, TC-7.2, TC-7.3, TC-7.4, TC-10.1, TC-10.2, TC-10.3 (mock); TC-8.1, TC-9.1 (local); TC-28.1 by running `e2e/local/run.spec.ts` and `scripts/e2e-local.ts` unchanged.

- [x] **Step 1: Write** both specs.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web exec vite build --mode mock`, `pnpm --filter @agentdesk/web exec playwright test e2e/mock/setup-repo-board.spec.ts`, then with the stack up `pnpm --filter @agentdesk/web exec playwright test e2e/local/setup-repo-board.spec.ts e2e/local/run.spec.ts`; expect PASS.
- [x] **Step 3: Commit** `test(web): e2e for repository and board setup`.

### Task 34: E2E: plugin removed (two-phase local, and mock)

**Depends on:** Task 32, Task 33

**Files:**

- Create: `apps/web/e2e/local/plugin-removed.spec.ts`
- Create: `apps/web/e2e/mock/connections-unavailable.spec.ts`
- Modify: `apps/web/e2e/mock/mock.ts`
- Modify: `docs/runbooks/tests-and-e2e.md`

**Interfaces:**

- Covers BR-6: TC-6.1, TC-6.2, TC-6.3 (local, pattern `resources-over-allocated.spec.ts`: phase 1 creates the fake-board project and run; phase 2 gated by `E2E_REQUIRE_PLUGIN_REMOVED=1` after restarting with `PROVIDER_PLUGINS=fake-code,fake-board`; phase 3 gated by `E2E_REQUIRE_PLUGIN_RESTORED=1` after restarting with `fake-board-board` back), TC-6.4 (mock, scenario `connections-uninstalled-provider`). The runbook §3a gains the restart steps.

- [x] **Step 1: Write** both specs and the runbook note.
- [x] **Step 2: Run** phase 1, restart without `fake-board-board`, run phase 2 with the env var, restart with it, run phase 3; run the mock spec; expect PASS.
- [x] **Step 3: Commit** `test(web): e2e for a removed provider plugin`.

### Task 35: CI rows and coverage floors for the new packages

**Depends on:** Task 22

**Files:**

- Modify: `.github/workflows/ci.yml`
- Modify: `coverage-thresholds.json`
- Modify: `coverage-baseline.json`
- Modify: `scripts/ci-changes.ts`
- Modify: `scripts/ci-changes.test.ts`

**Interfaces:**

- Produces: `unit` matrix rows for `plugin-sdk` (`dir: packages`) and `plugin-github`, `plugin-gitlab`, `plugin-fake` (`dir: plugins`, with an explicit `path: plugins/<provider>` used for the coverage artifact path because the folder is not `<dir>/<pkg>`; Agent call: the spec expected rows only, so this one-line workflow change is flagged for the human in the PR); `ci-changes` maps `plugins/**` and `packages/plugin-sdk/**` to their packages; `coverage-thresholds.json` package floors 80 lines / 70 branches for each new package, the `webhooks` and `secrets-tokens` sensitive globs moved from `packages/core/src/adapters/github/{webhook,app}.ts` to `plugins/*/src/{webhook,connect,client}.ts` plus `apps/api/src/intake/webhooks.controller.ts` and `packages/core/src/providers/{host,credential}.ts`; baseline entries from the first CI run (`coverage-ratchet.ts --update`). Core's floor and baseline are not lowered. Protected files: the PR waits for a human.

- [x] **Step 1: Write failing test**: `ci-changes maps plugins/gitlab/src/x.ts to plugin-gitlab`.
- [x] **Step 2: Run** `pnpm test:scripts -- ci-changes`; expect FAIL.
- [x] **Step 3: Implement** the rows, mapping and coverage entries.
- [x] **Step 4: Run** `pnpm test:scripts -- ci-changes ci-matrix coverage-check`; expect PASS.
- [x] **Step 5: Commit** `ci: add plugin packages to the unit matrix and coverage gates`.

## Phase 2: sign-in methods, linked accounts and Profile

### Task 36: Contracts for linked accounts, sign-in methods and project link flags

**Depends on:** Task 17, Task 24

**Files:**

- Create: `packages/contracts/src/schemas/linked-accounts.ts`
- Create: `packages/contracts/src/schemas/linked-accounts.test.ts`
- Create: `packages/contracts/src/schemas/auth-methods.ts`
- Modify: `packages/contracts/src/schemas/projects.ts`
- Modify: `packages/contracts/src/schemas/projects.test.ts`
- Modify: `packages/contracts/src/routes.ts`
- Modify: `packages/contracts/src/route-access.ts`
- Modify: `packages/contracts/src/route-access.test.ts`
- Modify: `packages/contracts/src/index.ts`
- Modify: `apps/api/src/projects/projects.service.ts`
- Modify: `apps/web/src/mocks/dto/projects.ts`

**Interfaces:**

- Produces: `LinkedAccountsDto = { provider: Provider; accounts: { id: Id; login: string; linkedAt: Timestamp }[]; neededBy: { projectId: Id; projectName: string; orgSlug: string }[] }[]`; `LinkStartResponse = { url: string }`; `LinkResult = z.enum(['linked','already_yours','linked_to_other','failed'])` (query param on the Profile return); `SignInMethodsDto = { github: boolean; oidc: { id: string; name: string }[] }`; `ProjectDto` adds `boardLinkRequired: boolean`, `codeLinkRequired: boolean`. Routes: `me.linkedAccounts` `GET /api/me/linked-accounts`; `me.startLink` `POST /api/me/linked-accounts/:provider/start` → `LinkStartResponse`; `me.unlink` `DELETE /api/me/linked-accounts/:linkedAccountId` → empty; all `{ scope: 'user' }`. Placeholder: projects service sets both flags `false` (replaced by Task 41).

- [x] **Step 1: Write failing tests**: `LinkedAccountsDto allows several accounts per provider`, `ProjectDto requires both link flags`, `me routes are user scope`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/contracts test`; expect FAIL.
- [x] **Step 3: Implement** with the placeholder and fixtures.
- [x] **Step 4: Run** contracts tests, api typecheck, web contract test; expect PASS.
- [x] **Step 5: Commit** `feat(contracts): add linked accounts, sign-in methods and project link flags`.

### Task 37: Phase 2 migration: linked accounts with backfill

**Depends on:** Task 4, Task 29

**Files:**

- Create: `packages/db/migrations/0057_linked_accounts.sql`
- Create: `packages/db/migrations/meta/0057_snapshot.json`
- Modify: `packages/db/migrations/meta/_journal.json`
- Modify: `packages/db/src/schema/auth.ts`
- Modify: `packages/db/src/index.ts`
- Modify: `packages/db/test/migrate.int.test.ts`
- Create: `packages/db/test/linked-accounts.int.test.ts`

**Interfaces:**

- Produces: table `linked_accounts` (`id uuid pk default gen_random_uuid()`, `user_id text not null references "user"(id) on delete cascade`, `provider text not null`, `external_id text not null`, `login text not null`, `linked_at timestamptz not null default now()`), unique `linked_accounts_provider_external_id_key (provider, external_id)`, index `linked_accounts_user_provider_idx (user_id, provider)`; grants to `agentdesk_app` like the better-auth tables; no RLS. Backfill from `account` where `provider_id in ('github','fake')`, one row per account, skipping any `(provider_id, account_id)` held by two users (fail closed, as 0025). Drizzle export `linkedAccounts`.

- [x] **Step 1: Write failing tests**: migrate int: `0057 backfills each GitHub and fake sign-in account as one linked account`, `an account held by two users is skipped`, `no unique index on (user_id, provider)`; linked-accounts int: `two rows for one user at one provider insert`, `a duplicate (provider, external_id) is refused`, `deleting the user cascades`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/db test:integration -- migrate linked-accounts`; expect FAIL.
- [x] **Step 3: Implement**.
- [x] **Step 4: Run** the tests; expect PASS.
- [x] **Step 5: Commit** `feat(db): add linked_accounts with backfill from sign-in accounts`.

### Task 38: Core run owner and commit author from linked accounts

**Depends on:** Task 14, Task 21, Task 37

**Files:**

- Modify: `packages/core/src/access/linked-user.ts`
- Modify: `packages/core/src/run-author.ts`
- Modify: `packages/core/test/run-author.test.ts`
- Modify: `packages/core/test/access/run-owner.int.test.ts`
- Modify: `packages/core/test/intake.int.test.ts`
- Modify: `packages/core/test/kube/job-spec.test.ts`
- Modify: `apps/worker/src/activities/run.activities.impl.ts`
- Modify: `apps/api/src/auth/dev-login.controller.ts`

**Interfaces:**

- Produces: `findLinkedUser(tx: Tx, provider: string, externalId: string): Promise<string | null>` reads `linked_accounts` (unique, so one or none); `resolveRunAuthor(run: { triggeredBy: string | null; triggeredByExternalId: string | null; ticketSide: TicketSide; ownerUserId: string | null }, ownerCodeAccounts: { login: string; externalId: string }[], bot, code: Pick<BoundCode, 'commitIdentity'>): RunAuthor` per BR-44: code-side trigger → commenter; board-side → the owner's only linked account at the code provider; none or several → bot; the existing unsafe-value guard stays. Worker loads `ownerCodeAccounts` with one `linked_accounts` query by `ownerUserId` and code provider. Dev-login inserts a `linked_accounts` row `('fake', handle, handle)` next to its `account` row.

- [x] **Step 1: Write failing tests**: run-author: the four BR-44 cases plus `an unsafe login falls back to the bot`; job-spec: `RUN_AUTHOR_NAME/EMAIL carry the resolved author`; run-owner int: `a person with two accounts at one provider is found from either` (BR-43), `an unlinked author is null` (BR-13); intake int: `a comment from account #2 in P2 creates a run owned by the person`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/core test -- run-author job-spec` and `pnpm --filter @agentdesk/core test:integration -- run-owner intake`; expect FAIL.
- [x] **Step 3: Implement**.
- [x] **Step 4: Run** the tests and worker/api typecheck; expect PASS.
- [x] **Step 5: Commit** `feat(core): recognise commenters and commit authors through linked accounts`.

### Task 39: API OIDC sign-in, sign-in methods route and ADR 0047

**Depends on:** Task 22, Task 36

**Files:**

- Modify: `apps/api/src/auth/auth.ts`
- Create: `apps/api/src/auth/identity-provider-source.ts`
- Create: `apps/api/src/auth/identity-provider-source.test.ts`
- Create: `apps/api/src/auth/auth-methods.controller.ts`
- Modify: `apps/api/src/auth/auth.module.ts`
- Modify: `apps/api/src/auth/allowed-paths.ts`
- Modify: `apps/api/src/auth/allowed-paths.test.ts`
- Modify: `packages/core/src/config.ts`
- Modify: `packages/core/test/config.test.ts`
- Modify: `apps/api/test/auth.int.test.ts`
- Create: `apps/api/test/helpers/oidc-stub.ts`
- Modify: `.env.example`
- Create: `docs/adr/0047-sign-in-separate-from-linked-accounts-and-connections.md`
- Modify: `docs/adr/README.md`

**Interfaces:**

- Produces: config `AUTH_OIDC_PROVIDERS` (JSON array of `{ id: slug, name: string(1..40), issuer: https URL, clientId: string, clientSecretName: string }`, default `[]`), secrets read by name; `interface IdentityProviderSource { list(): Promise<OidcProvider[]> }` with `configIdentityProviderSource(config)`; better-auth `genericOAuth` with one entry per provider, `mapProfileToUser` refusing `email_verified !== true` (error code `OIDC_EMAIL_NOT_VERIFIED`), `account.accountLinking = { enabled: true, disableImplicitLinking: true }` (explicit `link-social` works; sign-in never attaches by email) so a sign-in whose email matches an existing user is refused with code `EMAIL_ALREADY_USED` and no user row; GitHub social sign-in unchanged (and kept as a linked account by Task 37's backfill and Task 41's link). `GET /api/auth-methods` → `SignInMethodsDto` (public, allow-listed). Removing the last sign-in method is better-auth's built-in `FAILED_TO_UNLINK_LAST_ACCOUNT` (asserted). ADR 0047 amends 0008.

- [x] **Step 1: Write failing tests**: auth int (loopback OIDC and GitHub stubs): `an invited verified OIDC email signs in with one user` (BR-25), `email_verified false creates no user` (BR-39), `an email matching an existing user is refused with EMAIL_ALREADY_USED and no second user` (BR-26), `an existing GitHub user signs in as before and keeps a linked account` (BR-27), `unlinking the last account answers 400 FAILED_TO_UNLINK_LAST_ACCOUNT` (BR-23), `GET /api/auth-methods lists GitHub and the configured names only`; config: `AUTH_OIDC_PROVIDERS refuses an http issuer`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/api test:integration -- auth` and `pnpm --filter @agentdesk/api test -- identity-provider-source allowed-paths`; expect FAIL.
- [x] **Step 3: Implement**.
- [x] **Step 4: Run** the tests; expect PASS.
- [x] **Step 5: Commit** `feat(api): sign in through operator-configured OIDC providers`.

### Task 40: API dev fake OIDC issuer

**Depends on:** Task 39

**Files:**

- Create: `apps/api/src/dev/fake-oidc.controller.ts`
- Create: `apps/api/src/dev/fake-oidc-keys.ts`
- Modify: `apps/api/src/auth/auth.module.ts`
- Create: `apps/api/test/fake-oidc.int.test.ts`
- Modify: `.env.example`

**Interfaces:**

- Produces (loaded only when `AUTH_DEV_LOGIN` and not production): `/dev/oidc/.well-known/openid-configuration`, `/dev/oidc/jwks`, `/dev/oidc/authorize` (form: email and an `unverified` checkbox), `/dev/oidc/token`; RS256 keys generated at boot with `node:crypto`, tokens valid 24 h; `.env.example` dev value `AUTH_OIDC_PROVIDERS=[{"id":"dev-oidc","name":"Dev SSO","issuer":"http://localhost:3000/dev/oidc",...}]` with an explicit dev-only http allowance in config when `AUTH_DEV_LOGIN` is on.

- [x] **Step 1: Write failing tests**: `discovery lists the endpoints`, `id_token verifies against JWKS`, `unverified flag sets email_verified false`, `routes answer 404 in production mode`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/api test:integration -- fake-oidc`; expect FAIL.
- [x] **Step 3: Implement**.
- [x] **Step 4: Run** the tests; expect PASS.
- [x] **Step 5: Commit** `feat(api): add a dev-only fake OIDC issuer for local e2e`.

### Task 41: API linked accounts routes and project link flags

**Depends on:** Task 22, Task 36, Task 37

**Files:**

- Create: `apps/api/src/linked-accounts/linked-accounts.controller.ts`
- Create: `apps/api/src/linked-accounts/linked-accounts.service.ts`
- Create: `apps/api/src/linked-accounts/link-state.ts`
- Modify: `apps/api/src/app.module.ts`
- Modify: `apps/api/src/projects/projects.service.ts`
- Create: `apps/api/test/linked-accounts.int.test.ts`
- Modify: `apps/api/test/projects.int.test.ts`

**Interfaces:**

- Produces: `GET /api/me/linked-accounts` (own rows grouped per installed identity provider, sorted by provider then login; `neededBy` = projects in each of the person's orgs, read per org under `withOrg` and `visibleProjects`, where they hold `run:create` and have no account at the board provider); `POST /api/me/linked-accounts/:provider/start` (unknown/not identity → 404; state HMAC-signed with `{ userId, provider, nonce, exp }`, 10 min, and its nonce also set as an HttpOnly `SameSite=Lax` cookie scoped to `/api/me/linked-accounts`; `selectAccount: true` when they already have one there); `GET /api/me/linked-accounts/:provider/callback` (state must match the session user and path provider and its nonce the cookie, which is cleared; then `completeLink`; insert; same user + same account → redirect `?link=already_yours&login=`; another user → `?link=linked_to_other` with no name; success → `?link=linked&login=`; tokens dropped); `DELETE /api/me/linked-accounts/:linkedAccountId` (own row only; other/unknown → 404; a body `userId` ignored); `ProjectDto.boardLinkRequired`/`codeLinkRequired` true only when the viewer holds `run:create` and has no account at that provider (replaces the Task 36 placeholder).

- [x] **Step 1: Write failing tests**: `lists only own rows` (two users), `DELETE another person's row answers 404`, `a replayed state is refused and adds no row`, `a state for provider A redeemed on provider B is refused`, `a state redeemed by another signed-in user is refused`, `re-linking the same account adds no row and reports already_yours` (BR-21), `an account of another user reports linked_to_other with no name` (BR-20), `two accounts at one provider both link` (BR-19), `neededBy lists a project only where the person has run:create` (viewer excluded, org B project never leaks), `no token in any row or DTO`; projects int: `boardLinkRequired true for a member without a fake-board account, false for a viewer`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/api test:integration -- linked-accounts projects`; expect FAIL.
- [x] **Step 3: Implement**; register the controller.
- [x] **Step 4: Run** the tests; expect PASS.
- [x] **Step 5: Commit** `feat(api): link and unlink provider accounts from the profile`.

### Task 42: Storybook: Profile, sign-in methods, account menu and unlinked banner

**Depends on:** Task 25, Task 36

Blocker from the spec ("Storybook first"): Task 43, Task 44 and Task 45 wait for this task.

**Files:**

- Create: `apps/web/src/components/LinkedAccountGroup.tsx`
- Create: `apps/web/src/components/LinkedAccountGroup.module.css`
- Create: `apps/web/src/components/LinkedAccountGroup.stories.tsx`
- Create: `apps/web/src/components/LinkedAccountGroup.test.tsx`
- Create: `apps/web/src/components/LinkedAccountRow.tsx`
- Create: `apps/web/src/components/LinkedAccountRow.stories.tsx`
- Create: `apps/web/src/components/SignInMethodRow.tsx`
- Create: `apps/web/src/components/SignInMethodRow.stories.tsx`
- Modify: `apps/web/src/components/AccountMenu.tsx`
- Modify: `apps/web/src/components/AccountMenu.stories.tsx`
- Modify: `apps/web/src/components/ProjectNotices.tsx`
- Modify: `apps/web/src/components/ProjectNotices.stories.tsx`
- Create: `apps/web/src/screens/Profile.tsx`
- Create: `apps/web/src/screens/profile.stories.tsx`
- Modify: `apps/web/src/screens/SignIn.tsx`
- Modify: `apps/web/src/screens/entry.stories.tsx`
- Modify: `apps/web/src/screens/runs.stories.tsx`
- Modify: `apps/web/src/screens/storyIds.ts`
- Create: `apps/web/src/mocks/dto/linkedAccounts.ts`
- Create: `apps/web/src/mocks/dto/signInMethods.ts`
- Create: `apps/web/src/mocks/msw/profile.ts`
- Modify: `apps/web/src/mocks/msw/handlers.ts`
- Modify: `apps/web/src/mocks/msw/auth-handlers.ts`
- Modify: `apps/web/src/mocks/msw/scenarios.ts`
- Modify: `apps/web/scripts/parity.mjs`
- Modify: `design/prototype/project/canvas.json`

**Interfaces:**

- Produces: `LinkedAccountGroup({ provider, accounts, neededBy, unavailable, linking, onLink, onUnlink })`, `LinkedAccountRow({ account, provider, onUnlink })` (button name "Unlink @{login} ({Provider})"), `SignInMethodRow({ name, added, isLast, adding, onAdd, onRemove })`, `Profile` screen (states: loading, error, empty, link banners, unlink confirm/in flight/failed, unavailable, last method, adding, remove failed, phone) drawn in the non-org shell, `AccountMenu` items name/email then "Profile", "My invitations", "Logout", `SignIn({ methods, pending, error })` with one button per OIDC method, `ProjectNotices` unlinked variant ("Link your {Provider} account", action "Link" to `/profile`). Fixtures per spec (two GitHub accounts, GitLab not linked + Needed by, Jira one). Mock scenarios `profile-empty`, `profile-link-already-yours`, `sign-in-no-oidc`, `sign-in-several-oidc`.
- Stories: Profile, ProfileLoading, ProfileError, ProfileEmpty, ProfileLinking, ProfileLinkAnother, ProfileLinkRefused, ProfileLinkRefusedOwn, ProfileUnavailable, ProfileUnlinkConfirm, ProfileUnlinking, ProfileUnlinkFailed, ProfileLastMethod, ProfileMethodAdding, ProfileMethodRemoveFailed, ProfileAccountMenu, ProfilePhone, SignInMethods, SignInSigningIn, SignInError, SignInEmailUsed, RunsUnlinkedBanner; component stories Empty, One, Several, NeededBy, Linking, Unavailable; registrations.

- [x] **Step 1: Write failing tests**: `group with an account offers "Link another {Provider} account" with the hint`, `empty group shows "Not linked" and "Needed by"`, `unavailable group keeps Unlink and hides Link`, `last method disables Remove with the hint`, `unlink confirm returns focus to the next row's Unlink`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web test -- LinkedAccountGroup SignInMethodRow`; expect FAIL.
- [x] **Step 3: Implement** components, screens, fixtures, handlers, stories and registrations.
- [x] **Step 4: Run** the tests and the parity check as in Task 23 for the new boards; expect PASS.
- [x] **Step 5: Commit** `feat(web): add Profile, sign-in methods and unlinked-notice stories`.

### Task 43: Web: Profile page

**Depends on:** Task 26, Task 42

**Files:**

- Create: `apps/web/src/app/routes/profile.tsx`
- Modify: `apps/web/src/app/routeTree.gen.ts`
- Create: `apps/web/src/features/profile/queries.ts`
- Create: `apps/web/src/features/profile/mutations.ts`
- Create: `apps/web/src/features/profile/linkReturn.ts`
- Create: `apps/web/src/features/profile/linkReturn.test.ts`
- Create: `apps/web/src/features/profile/profile.route.test.tsx`
- Modify: `apps/web/src/features/chrome/appBar.ts`
- Modify: `apps/web/src/features/chrome/appBar.route.test.tsx`

**Interfaces:**

- Produces: query key `['session', 'linkedAccounts']`; link start navigates to the returned URL; `parseLinkReturn(search): { result: LinkResult; login?: string } | null` drives the live banner and clears the query; unlink removes the row only after the server answers and invalidates `['session','linkedAccounts']` and the projects' queries; sign-in methods via the better-auth client (`listAccounts`, `linkSocial` (OIDC providers through `/link-social` with the provider id), `unlinkAccount`); account menu "Profile" item.

- [x] **Step 1: Write failing tests**: `link=linked shows "Linked @{login}" and focuses the heading`, `link=linked_to_other shows the refusal with no name`, `link=already_yours keeps rows`, `unlink failure keeps the dialog open with the requestId`, `account menu has Profile above My invitations`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web test -- profile appBar`; expect FAIL.
- [x] **Step 3: Implement**.
- [x] **Step 4: Run** the tests; expect PASS.
- [x] **Step 5: Commit** `feat(web): add the Profile page for linked accounts and sign-in methods`.

### Task 44: Web: sign-in methods on the sign-in page

**Depends on:** Task 42

**Files:**

- Modify: `apps/web/src/app/routes/sign-in.tsx`
- Create: `apps/web/src/features/auth/signInMethods.ts`
- Modify: `apps/web/src/features/auth/session.ts`
- Modify: `apps/web/src/features/auth/auth.test.tsx`

**Interfaces:**

- Produces: `GET /api/auth-methods` query; OIDC buttons call better-auth `POST /sign-in/social` with `{ provider: <id> }`; error codes `EMAIL_ALREADY_USED` → the email-used banner, `OIDC_EMAIL_NOT_VERIFIED` and others → "Sign-in failed" + requestId.

- [x] **Step 1: Write failing tests**: `renders GitHub plus one button per OIDC method`, `EMAIL_ALREADY_USED shows the email-used banner`, `pending button reads "Signing in…"`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web test -- auth`; expect FAIL.
- [x] **Step 3: Implement**.
- [x] **Step 4: Run** the tests; expect PASS.
- [x] **Step 5: Commit** `feat(web): offer OIDC sign-in methods`.

### Task 45: Web: unlinked-provider notice on project pages

**Depends on:** Task 29, Task 42

**Files:**

- Modify: `apps/web/src/app/routes/o.$org.p.$project.runs.index.tsx`
- Modify: `apps/web/src/features/runs/runs.route.test.tsx`

**Interfaces:**

- Produces: the runs page shows `ProjectNotices` unlinked entries for `boardLinkRequired` (board provider) and `codeLinkRequired` (code provider, only when different), action "Link" to `/profile`.

- [x] **Step 1: Write failing tests**: `member without a link sees "Link your {Provider} account"`, `a mixed project names both providers`, `a viewer sees no notice (flags false)`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web test -- runs.route`; expect FAIL.
- [x] **Step 3: Implement**.
- [x] **Step 4: Run** the tests; expect PASS.
- [x] **Step 5: Commit** `feat(web): tell people which board accounts to link`.

### Task 46: E2E: Profile and linking (local and mock)

**Depends on:** Task 34, Task 38, Task 41, Task 43, Task 45

**Files:**

- Create: `apps/web/e2e/local/profile-links.spec.ts`
- Modify: `apps/web/e2e/local/helpers.ts`
- Create: `apps/web/e2e/mock/profile.spec.ts`
- Modify: `apps/web/e2e/mock/mock.ts`

**Interfaces:**

- Produces helpers `linkFakeAccount(page, provider: 'fake' | 'fake-board', accountNo: number): Promise<{ id: string; login: string }>` (drives the Profile Link button and the fake authorize page), `unlinkFakeAccount(page, linkedAccountId)`.
- Covers BR-18, BR-19, BR-20, BR-21, BR-22 (UI part), BR-23, BR-24: TC-18.1, TC-19.1, TC-19.2, TC-20.1, TC-20.2, TC-22.1, TC-22.4, TC-23.1, TC-23.2, TC-23.3, TC-24.1, TC-24.2, TC-24.3 (local); TC-18.2, TC-21.1, TC-21.2 (mock). TC-24.2 is the lower-role case.
- Agent call: TC-18.2 runs in mock (`ProfileEmpty` scenario) instead of local, because a local stack that runs the fake plugins always has identity-capable providers installed.

- [x] **Step 1: Write** both specs.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web exec playwright test e2e/local/profile-links.spec.ts` and the mock spec; expect PASS.
- [x] **Step 3: Commit** `test(web): e2e for linking accounts on the Profile page`.

### Task 47: E2E: OIDC sign-in (local and mock)

**Depends on:** Task 40, Task 44, Task 46

**Files:**

- Create: `apps/web/e2e/local/sign-in-oidc.spec.ts`
- Create: `apps/web/e2e/mock/sign-in-methods.spec.ts`
- Modify: `apps/web/e2e/mock/mock.ts`

**Interfaces:**

- Covers BR-25, BR-26, BR-39, BR-40: TC-25.1, TC-26.1, TC-39.1, TC-39.2, TC-40.1 (local, fake OIDC issuer "Dev SSO"); TC-40.2, TC-40.3 (mock). TC-23.2's API refusal is in Task 46.

- [x] **Step 1: Write** both specs.
- [x] **Step 2: Run** them; expect PASS.
- [x] **Step 3: Commit** `test(web): e2e for OIDC sign-in`.

### Task 48: E2E: comments start runs through linked accounts (local)

**Depends on:** Task 15, Task 46

**Files:**

- Create: `apps/web/e2e/local/intake-linked.spec.ts`

**Interfaces:**

- Covers BR-12 (same connection), BR-13, BR-14, BR-15, BR-16, BR-22 (runs part), BR-29, BR-43: TC-12.2, TC-13.1, TC-13.2, TC-14.1, TC-14.2, TC-14.3, TC-15.1, TC-15.2, TC-15.3, TC-16.1, TC-16.2, TC-22.2, TC-22.3, TC-29.1, TC-29.2, TC-43.1. TC-14.x are lower-role cases (pattern `rbac-triggers.spec.ts`, `org-switch.spec.ts`).

- [x] **Step 1: Write** the spec.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web exec playwright test e2e/local/intake-linked.spec.ts`; expect PASS.
- [x] **Step 3: Commit** `test(web): e2e for runs started by linked accounts`.

## Phase 3: Jira, Trello and mixed projects

S3: no task in this phase edits a file under `plugins/github/` or `plugins/gitlab/`, and SDK changes are additive only. Task 49, Task 50 and Task 51 each run `git diff --stat <phase-3 base> -- plugins/github plugins/gitlab` (must be empty) and `pnpm --filter @agentdesk/plugin-github --filter @agentdesk/plugin-gitlab test` (must pass) before committing.

### Task 49: Phase 3 foundation: poll cursor per side, Jira and Trello package skeletons and registration

**Depends on:** Task 37, Task 40

**Files:**

- Create: `packages/db/migrations/0059_poll_cursor_side.sql`
- Create: `packages/db/migrations/meta/0059_snapshot.json`
- Modify: `packages/db/migrations/meta/_journal.json`
- Modify: `packages/db/src/schema/app.ts`
- Modify: `packages/db/test/migrate.int.test.ts`
- Create: `plugins/jira/package.json`
- Create: `plugins/jira/tsconfig.json`
- Create: `plugins/jira/vitest.config.ts`
- Create: `plugins/jira/src/index.ts`
- Create: `plugins/trello/package.json`
- Create: `plugins/trello/tsconfig.json`
- Create: `plugins/trello/vitest.config.ts`
- Create: `plugins/trello/src/index.ts`
- Modify: `packages/core/package.json`
- Modify: `packages/core/src/providers/builtin.ts`
- Modify: `packages/core/test/providers/registry.test.ts`
- Modify: `pnpm-lock.yaml`
- Modify: `.env.example`

**Interfaces:**

- Produces: `poll_cursors.side text not null default 'board'` (check `in ('board','code')`), primary key becomes `(project_id, side)`; Drizzle `pollCursors.side`. Placeholders `jiraProvider` (manifest id `jira`, `displayName: 'Jira'`, offers board + identity, replaced by Task 50) and `trelloProvider` (id `trello`, `displayName: 'Trello'`, offers board + identity, replaced by Task 51) via `notImplementedPackage`; both registered in `BUILTIN_PROVIDER_PACKAGES`; `.env.example` lists `JIRA_*` and `TRELLO_*` keys (commented) and how to add `jira-board`, `trello-board` to `PROVIDER_PLUGINS`.

- [x] **Step 1: Write failing tests**: `0059 keeps existing cursors as side board`, `a project may hold a board and a code cursor`, `registry lists jira and trello manifests when enabled`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/db test:integration -- migrate` and `pnpm --filter @agentdesk/core test -- registry`; expect FAIL.
- [x] **Step 3: Implement**.
- [x] **Step 4: Run** the tests and the S3 check; expect PASS.
- [x] **Step 5: Commit** `feat(db): key poll cursors by side and register Jira and Trello packages`.

### Task 50: Jira plugin

**Depends on:** Task 49

**Files:**

- Create: `plugins/jira/src/client.ts`
- Create: `plugins/jira/src/config.ts`
- Create: `plugins/jira/src/manifest.ts`
- Create: `plugins/jira/src/connect.ts`
- Create: `plugins/jira/src/webhook.ts`
- Create: `plugins/jira/src/board.ts`
- Create: `plugins/jira/src/identity.ts`
- Create: `plugins/jira/src/adf.ts`
- Modify: `plugins/jira/src/index.ts`
- Create: `plugins/jira/test/connect.test.ts`
- Create: `plugins/jira/test/webhook.test.ts`
- Create: `plugins/jira/test/board.test.ts`
- Create: `plugins/jira/test/adf.test.ts`
- Create: `plugins/jira/test/identity.test.ts`
- Create: `plugins/jira/test/contract.test.ts`
- Create: `plugins/jira/test/fixtures/README.md`
- Create: `plugins/jira/test/fixtures/comment_created.json`
- Create: `plugins/jira/test/fixtures/issue.json`
- Create: `plugins/jira/test/fixtures/search.comments.json`
- Create: `plugins/jira/test/fixtures/projects.json`
- Create: `plugins/jira/test/fixtures/myself.json`
- Create: `plugins/jira/test/fixtures/oauth.token.json`

**Interfaces:**

- Produces: `jiraProvider`, `changeRequestLabel: 'Pull request'` (unused, board only), intake `['webhook','polling']`, connect `token` (form: `site` url, `email` text, `apiToken` secret) and `person` (Atlassian OAuth 3LO, `actsAsPerson: true`); config `JIRA_CLIENT_ID`, `JIRA_CLIENT_SECRET`; refs are issue keys (`ABC-12`) as given; boards are Jira projects (`path` = project key); comments posted as ADF built from plain text, ADF bodies parsed to plain text (never executed); `authorTrusted: true` (T4); webhook registered with a per-connection secret and verified by HMAC-SHA256 header (`X-Hub-Signature`) in constant time; `secretShapes` for Atlassian API tokens. Fixtures from Atlassian's published examples, scrubbed, sources in README.

- [x] **Step 1: Write failing tests**: `a comment_created webhook parses to side board with ref ABC-12 and authorTrusted true` (BR-15 Jira), `hostile ADF (marks, mentions, code with shell metacharacters) becomes inert text`, `a bad signature is refused`, `pollEvents uses JQL updated since cursor`, `401 → reauth`, `listBoards lists projects with open counts`, `completeConnect(token) reads /myself`, `completeLink returns accountId and display name`, contract test.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/plugin-jira test`; expect FAIL.
- [x] **Step 3: Implement**.
- [x] **Step 4: Run** the tests and the S3 check; expect PASS.
- [x] **Step 5: Commit** `feat(plugin-jira): add the Jira board and identity plugin`.

### Task 51: Trello plugin

**Depends on:** Task 49

**Files:**

- Create: `plugins/trello/src/client.ts`
- Create: `plugins/trello/src/config.ts`
- Create: `plugins/trello/src/manifest.ts`
- Create: `plugins/trello/src/connect.ts`
- Create: `plugins/trello/src/webhook.ts`
- Create: `plugins/trello/src/board.ts`
- Create: `plugins/trello/src/identity.ts`
- Modify: `plugins/trello/src/index.ts`
- Create: `plugins/trello/test/connect.test.ts`
- Create: `plugins/trello/test/webhook.test.ts`
- Create: `plugins/trello/test/board.test.ts`
- Create: `plugins/trello/test/identity.test.ts`
- Create: `plugins/trello/test/contract.test.ts`
- Create: `plugins/trello/test/fixtures/README.md`
- Create: `plugins/trello/test/fixtures/action.commentCard.json`
- Create: `plugins/trello/test/fixtures/card.json`
- Create: `plugins/trello/test/fixtures/board.actions.json`
- Create: `plugins/trello/test/fixtures/members.me.boards.json`
- Create: `plugins/trello/test/fixtures/members.me.json`

**Interfaces:**

- Produces: `trelloProvider`, intake `['webhook','polling']`, connect `key` (form: `apiKey` text, `token` secret) and `person` (Trello authorize redirect, `actsAsPerson: true`); config `TRELLO_API_KEY`, `TRELLO_API_SECRET`; refs are the card short id as Trello gives it; boards by board id with name; `authorTrusted: true`; webhook verified by Trello's HMAC-SHA1 of body + callback URL (`X-Trello-Webhook`) in constant time, callback URL is the per-connection route; markdown comments treated as text; `secretShapes` for Trello tokens.

- [x] **Step 1: Write failing tests**: `a commentCard action parses to side board with the card short id`, `a bad X-Trello-Webhook is refused`, `pollEvents reads board actions since the cursor`, `401 → reauth`, `completeConnect(key) reads members/me`, `completeLink returns id and username`, contract test.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/plugin-trello test`; expect FAIL.
- [x] **Step 3: Implement**.
- [x] **Step 4: Run** the tests and the S3 check; expect PASS.
- [x] **Step 5: Commit** `feat(plugin-trello): add the Trello board and identity plugin`.

### Task 52: Mixed projects: change-request comments start runs and are polled

**Depends on:** Task 38, Task 49

**Files:**

- Modify: `packages/core/src/intake/process-ticket-event.ts`
- Modify: `packages/core/test/intake.int.test.ts`
- Modify: `apps/worker/src/activities/poll.activity.ts`
- Modify: `apps/worker/src/activities/poll-ops.ts`
- Modify: `apps/worker/test/poll.int.test.ts`
- Modify: `apps/worker/test/poll.retry.test.ts`

**Interfaces:**

- Consumes: Task 49 `pollCursors.side`; Task 14 side-aware intake.
- Produces: replaces the Task 14 placeholder: in a project whose board connection differs from its code connection, code-side events start runs only for `ticketKind 'pr'` (change requests); code-host issues record `ignored_target` (BR-35); the commenter is recognised through their linked account at the code provider; replies go to the change request. Polling a mixed project polls the board (side `board` cursor) and the code plugin's `pollChangeRequestEvents` (side `code` cursor); same-connection projects poll once as today.

- [x] **Step 1: Write failing tests**: intake int: `a change-request comment in a mixed project creates a run with ticket_side code` (BR-34), `a code-host issue comment in a mixed project creates nothing` (BR-35), `a same-connection project still handles issues and PRs as today` (BR-28); worker: `a mixed project keeps separate board and code cursors`, `code-side rate limiting backs off without stopping board polling` (time-skipping env).
- [x] **Step 2: Run** `pnpm --filter @agentdesk/core test:integration -- intake` and `pnpm --filter @agentdesk/worker test -- poll.retry` and `pnpm --filter @agentdesk/worker test:integration -- poll`; expect FAIL.
- [x] **Step 3: Implement**.
- [x] **Step 4: Run** the tests; expect PASS.
- [x] **Step 5: Commit** `feat(core): start runs from change-request comments in mixed projects`.

### Task 53: Web: mixed run refs on run detail and runs list

**Depends on:** Task 30, Task 45

**Files:**

- Modify: `apps/web/src/app/routes/o.$org.p.$project.runs.$run.tsx`
- Modify: `apps/web/src/features/runs/detail.map.ts`
- Modify: `apps/web/src/features/runs/detail.map.test.ts`
- Modify: `apps/web/src/features/runs/detail.route.test.tsx`
- Modify: `apps/web/src/features/runs/map.ts`
- Modify: `apps/web/src/features/runs/map.test.ts`

**Interfaces:**

- Consumes: Task 25 `RunDetail`/`RunRow` props; Task 29 `RunDto.changeRequest`, `ticketProvider`.
- Produces: run detail shows the board ticket ref and the change-request ref with one "Open in {Provider}" each when providers differ (BR-17), only the ticket ref while no change request exists; runs list groups a change-request-only run on its own and shows "ticket head + change ref" for ticket runs.

- [x] **Step 1: Write failing tests**: `mixed run shows "Open in Fake Board" and "Open in Fake"`, `no change request shows only the ticket ref`, `a change-request-only run gets its own group`.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web test -- runs/detail runs/map`; expect FAIL.
- [x] **Step 3: Implement**.
- [x] **Step 4: Run** the tests; expect PASS.
- [x] **Step 5: Commit** `feat(web): link both ticket and change request on mixed runs`.

### Task 54: E2E: mixed projects and provider ids (local)

**Depends on:** Task 48, Task 52, Task 53

**Files:**

- Create: `apps/web/e2e/local/mixed-project.spec.ts`
- Create: `apps/web/e2e/local/ticket-refs.spec.ts`

**Interfaces:**

- Covers BR-12 (mixed), BR-17, BR-34, BR-35, BR-36, BR-42: TC-12.1, TC-17.1, TC-17.2, TC-34.1, TC-35.1, TC-36.1, TC-36.2 (`mixed-project.spec.ts`); TC-42.1, TC-42.2 (`ticket-refs.spec.ts`).

- [x] **Step 1: Write** both specs.
- [x] **Step 2: Run** `pnpm --filter @agentdesk/web exec playwright test e2e/local/mixed-project.spec.ts e2e/local/ticket-refs.spec.ts`; expect PASS.
- [x] **Step 3: Commit** `test(web): e2e for mixed projects and provider ids`.

### Task 55: CI rows and coverage floors for Jira and Trello

**Depends on:** Task 35, Task 50, Task 51

**Files:**

- Modify: `.github/workflows/ci.yml`
- Modify: `coverage-thresholds.json`
- Modify: `coverage-baseline.json`

**Interfaces:**

- Produces: unit rows for `plugin-jira`, `plugin-trello` (same shape as Task 35), floors 80/70, their `webhook.ts` and `connect.ts` in the sensitive globs, baselines from the first CI run. Protected files: waits for a human.

- [x] **Step 1: Add** the rows and entries.
- [x] **Step 2: Run** `pnpm test:scripts -- ci-matrix coverage-check`; expect PASS.
- [x] **Step 3: Commit** `ci: add Jira and Trello plugins to the unit matrix and coverage gates`.

## Phase 4: invitation chain

### Task 56: Re-check the invitation chain end to end

**Depends on:** Task 22

**Files:**

- Modify: `apps/web/e2e/local/rbac-project-admin-invitations.spec.ts`
- Modify: `apps/web/e2e/local/rbac-invitations.spec.ts`
- Modify: `apps/web/e2e/local/org-audit.spec.ts`
- Modify: `apps/web/e2e/local/rbac-project-admin-audit.spec.ts`

**Interfaces:**

- Covers BR-30, BR-31, BR-32, BR-33 (exist; T5, no new route, permission or schema): TC-30.1, TC-31.1, TC-31.2, TC-32.1, TC-33.1, TC-33.2, TC-33.3. Compare each TC with the existing specs and add only missing assertions (for example the "Some projects" Access card with only P1 selectable, the audit sentences listed in TC-33.1/33.2); no access test is weakened.

- [ ] **Step 1: Map** each TC to an existing `test()`; add the missing assertions.
- [ ] **Step 2: Run** `pnpm --filter @agentdesk/web exec playwright test e2e/local/rbac-project-admin-invitations.spec.ts e2e/local/rbac-invitations.spec.ts e2e/local/org-audit.spec.ts e2e/local/rbac-project-admin-audit.spec.ts e2e/local/rbac-denials.spec.ts`; expect PASS.
- [ ] **Step 3: Commit** `test(web): re-check the invitation chain after multi-provider changes`.
