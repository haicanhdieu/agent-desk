# Architecture Decision Records

ADRs are the long-term record of Agent Desk's architecture, one file per topic. Each states the decisions **as the code implements them now**, so that new work matches. Read the ADRs for an area before you design or build in it. The code is the source of truth: where an ADR and the code disagree, say so to a human.

New to the project? Read the [architecture brief](../architecture-brief.md) first for the overview.

## Index

| ADR                                               | Topic                                    | Covers                                                                      |
| ------------------------------------------------- | ---------------------------------------- | --------------------------------------------------------------------------- |
| [0100](0100-system-architecture-and-layering.md)  | System architecture and layering         | Packages, dependency direction, runtime, contracts, naming, list paging     |
| [0101](0101-web-app.md)                           | Web app                                  | Routing, shell, API access, rendering untrusted text                        |
| [0102](0102-tenancy-and-data-access.md)           | Tenancy and data access                  | Orgs in the database, RLS, `withOrg`, definer functions, migrations         |
| [0103](0103-identity-sign-in-and-orgs.md)         | Identity, sign-in and organizations      | Sign-in, sessions, org membership, invitations, platform admins, suspension |
| [0104](0104-access-control-rbac.md)               | Access control (RBAC)                    | Permissions, roles, scopes, guard order, route access, audit                |
| [0105](0105-provider-plugins-and-connections.md)  | Plugins and connections                  | Plugin SDK, naming, agent and login plugins, connections, credentials       |
| [0106](0106-ticket-intake-and-triggers.md)        | Ticket intake and triggers               | Webhooks, polling, who may start a run, replies, PR state                   |
| [0107](0107-run-sandbox-and-secrets.md)           | Run sandbox and secrets                  | Kubernetes Job, volumes, secrets, tokens, the runner                        |
| [0108](0108-run-lifecycle.md)                     | Run lifecycle                            | Temporal workflows, statuses, park, resume, finish                          |
| [0109](0109-capacity-and-admission.md)            | Capacity and admission                   | Resource pool, org and project limits, queueing                             |
| [0110](0110-live-view-terminal-sse-transcript.md) | Live view: terminal, updates, transcript | WebSocket terminal, server-sent events, transcript lines                    |
| [0111](0111-agents-models-prompts-usage.md)       | Agents, models, prompts and usage        | Agent kinds and configs, rules, prompt templates, cost                      |
| [0112](0112-skills-store-and-writes.md)           | Skills store and writes                  | Where skills live and how they are written to the repo                      |
| [0113](0113-build-ci-and-deployment.md)           | Build, CI and deployment                 | Images, CI gates, coverage, releases, platform settings, planned infra      |
| [0114](0114-plugin-availability.md)               | Plugin availability                      | Platform and org switches, effective plugins, hard disable                  |

## When to write or change an ADR

Change an ADR when your change alters what it states, in the same PR. Add a new file only for a topic no ADR covers. A topic needs one when a choice:

- picks or replaces a framework, library, datastore, queue, protocol or hosting platform that more than one module depends on;
- sets a cross-cutting rule that code must follow (naming, tenancy, secrets, security boundaries, the shape of a contract);
- changes how runs are isolated, triggered, observed or delivered;
- would be expensive to reverse (data model, URL scheme, packaging, deployment).

Not needed for local refactors, bug fixes, UI copy or choices contained in one module.

## Rules

- **Rewrite in place.** Replace the old rule with the new one. No amendment logs and no superseding files; git keeps the history.
- **Verify against the code** on your branch and update `Last verified`.
- **No short-term documents.** Never link or cite specs or plans. Cite code paths, other ADRs, issues and PRs.
- **Numbers are never reused.** Copy [`0000-template.md`](0000-template.md), name the file `NNNN-kebab-title.md` with the next free number, and add it to the index.
- **Status** is `Accepted` or `Deprecated` (no longer applies and nothing replaced it).

## Old numbers

The first ADRs (0001–0054) were merged into the topics above. Applied migrations and older issues still cite those numbers.

| Old                   | Was about                           | Now in                                                                                                                  |
| --------------------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 0001                  | pnpm + Turborepo                    | [0100](0100-system-architecture-and-layering.md)                                                                        |
| 0002                  | NestJS on Fastify                   | [0100](0100-system-architecture-and-layering.md)                                                                        |
| 0003                  | Vite SPA, org URLs                  | [0101](0101-web-app.md)                                                                                                 |
| 0004                  | Contracts-first Zod                 | [0100](0100-system-architecture-and-layering.md)                                                                        |
| 0005                  | Provider-agnostic naming            | [0100](0100-system-architecture-and-layering.md); [0105](0105-provider-plugins-and-connections.md)                      |
| 0006                  | org_id + RLS                        | [0102](0102-tenancy-and-data-access.md); [0103](0103-identity-sign-in-and-orgs.md)                                      |
| 0007                  | Drizzle                             | [0102](0102-tenancy-and-data-access.md)                                                                                 |
| 0008                  | better-auth                         | [0103](0103-identity-sign-in-and-orgs.md)                                                                               |
| 0009                  | Temporal                            | [0108](0108-run-lifecycle.md)                                                                                           |
| 0010                  | Job per run                         | [0107](0107-run-sandbox-and-secrets.md)                                                                                 |
| 0011                  | Claude in tmux                      | [0107](0107-run-sandbox-and-secrets.md)                                                                                 |
| 0012                  | Credentials in Secrets              | [0107](0107-run-sandbox-and-secrets.md)                                                                                 |
| 0013                  | Webhook + polling intake            | [0106](0106-ticket-intake-and-triggers.md)                                                                              |
| 0014                  | Terminal relay                      | [0110](0110-live-view-terminal-sse-transcript.md)                                                                       |
| 0015                  | SSE + NOTIFY                        | [0110](0110-live-view-terminal-sse-transcript.md)                                                                       |
| 0016                  | QA k3s on Mac mini                  | [0113](0113-build-ci-and-deployment.md); [0109](0109-capacity-and-admission.md)                                         |
| 0017                  | Helm + Flux                         | [0113](0113-build-ci-and-deployment.md)                                                                                 |
| 0018                  | Portable app layer                  | [0113](0113-build-ci-and-deployment.md)                                                                                 |
| 0019                  | Setup script + approved plugins     | [0107](0107-run-sandbox-and-secrets.md)                                                                                 |
| 0020                  | Status protocol                     | [0108](0108-run-lifecycle.md)                                                                                           |
| 0021                  | 7-day limit, token refresh          | [0108](0108-run-lifecycle.md); [0107](0107-run-sandbox-and-secrets.md)                                                  |
| 0022                  | Pause/resume, per-run volume        | [0108](0108-run-lifecycle.md); [0107](0107-run-sandbox-and-secrets.md)                                                  |
| 0023                  | Entrypoint owns pod end             | [0108](0108-run-lifecycle.md)                                                                                           |
| 0024                  | Transient errors                    | [0108](0108-run-lifecycle.md)                                                                                           |
| 0025                  | Setup-test pod deleted              | [0108](0108-run-lifecycle.md)                                                                                           |
| 0026                  | Agent adapters                      | [0111](0111-agents-models-prompts-usage.md)                                                                             |
| 0027                  | Transcript protocol                 | [0110](0110-live-view-terminal-sse-transcript.md)                                                                       |
| 0028                  | Offset pagination                   | [0100](0100-system-architecture-and-layering.md); [0101](0101-web-app.md)                                               |
| 0029                  | Auto-resume                         | [0108](0108-run-lifecycle.md)                                                                                           |
| 0030                  | Finish after reopen (pre-0032 runs) | [0108](0108-run-lifecycle.md)                                                                                           |
| 0031                  | Scoped RBAC, invite-only            | [0104](0104-access-control-rbac.md); [0103](0103-identity-sign-in-and-orgs.md)                                          |
| 0032                  | Reopen keeps result                 | [0108](0108-run-lifecycle.md)                                                                                           |
| 0033                  | Live PR state                       | [0106](0106-ticket-intake-and-triggers.md)                                                                              |
| 0034                  | Bot trigger owner                   | [0106](0106-ticket-intake-and-triggers.md)                                                                              |
| 0035                  | Per-request org check               | [0103](0103-identity-sign-in-and-orgs.md)                                                                               |
| 0036                  | RBAC model                          | [0104](0104-access-control-rbac.md) (whole)                                                                             |
| 0037                  | Platform admins                     | [0103](0103-identity-sign-in-and-orgs.md); [0102](0102-tenancy-and-data-access.md); [0104](0104-access-control-rbac.md) |
| 0038 (suspended orgs) | Suspended orgs                      | [0103](0103-identity-sign-in-and-orgs.md)                                                                               |
| 0038 (env vars)       | Project env vars and secrets        | [0107](0107-run-sandbox-and-secrets.md)                                                                                 |
| 0039                  | Per-org connections, fan-out        | [0106](0106-ticket-intake-and-triggers.md); [0105](0105-provider-plugins-and-connections.md)                            |
| 0040                  | Usage, prices                       | [0111](0111-agents-models-prompts-usage.md); [0102](0102-tenancy-and-data-access.md)                                    |
| 0041                  | Several agent configs               | [0111](0111-agents-models-prompts-usage.md)                                                                             |
| 0042                  | `/reply`                            | [0106](0106-ticket-intake-and-triggers.md)                                                                              |
| 0043                  | Resource gate                       | [0109](0109-capacity-and-admission.md) (whole)                                                                          |
| 0044                  | Org allocations table               | [0102](0102-tenancy-and-data-access.md); [0109](0109-capacity-and-admission.md)                                         |
| 0045                  | Plugin SDK                          | [0105](0105-provider-plugins-and-connections.md); [0100](0100-system-architecture-and-layering.md)                      |
| 0046                  | Runner tools at pod start           | [0107](0107-run-sandbox-and-secrets.md)                                                                                 |
| 0047                  | Sign-in vs connections              | [0103](0103-identity-sign-in-and-orgs.md); [0105](0105-provider-plugins-and-connections.md)                             |
| 0048                  | Platform prompt templates           | [0111](0111-agents-models-prompts-usage.md); [0102](0102-tenancy-and-data-access.md)                                    |
| 0049                  | Skill store + symlinks              | [0112](0112-skills-store-and-writes.md)                                                                                 |
| 0050                  | Trigger mode per side               | [0106](0106-ticket-intake-and-triggers.md)                                                                              |
| 0051                  | Provider-user mapping               | [0105](0105-provider-plugins-and-connections.md); [0103](0103-identity-sign-in-and-orgs.md)                             |
| 0052                  | Project-scoped connections          | [0105](0105-provider-plugins-and-connections.md)                                                                        |
| 0053                  | Manual webhook config               | [0106](0106-ticket-intake-and-triggers.md)                                                                              |
| 0054                  | Managed webhooks, Trello creds      | [0106](0106-ticket-intake-and-triggers.md); [0105](0105-provider-plugins-and-connections.md); [0101](0101-web-app.md)   |
