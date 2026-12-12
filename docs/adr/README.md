# Architecture Decision Records

An Architecture Decision Record (ADR) is a short, dated note that captures one
significant decision about Agent Desk: the context that forced it, what was
chosen, what was set aside and why, and what follows from it. ADRs are the
durable "why" behind the specs in `docs/superpowers/specs/` and the PoC docs in
`docs/`. Specs describe the system; ADRs explain the choices that shaped it.

## When an ADR is required

Write an ADR when a change:

- picks or replaces a framework, library, datastore, queue, protocol or hosting
  platform that more than one module depends on;
- sets a cross-cutting rule that code must follow (naming, tenancy, secret
  handling, security boundaries, the shape of a seam or contract);
- changes how runs are isolated, triggered, observed or delivered;
- would be expensive to reverse (data model, URL scheme, packaging, deployment);
- reverses or narrows an earlier ADR.

Not needed for: local refactors, bug fixes, UI copy, a dependency bump within
the same major, or choices fully contained in one module.

## Naming and process

- File name: `NNNN-kebab-title.md`, a four-digit, zero-padded, never reused
  number, followed by a short kebab-case title (for example
  `0010-one-kubernetes-job-per-run.md`).
- Copy [`0000-template.md`](0000-template.md), fill it in, add a row to the
  index below, and land it in the same PR as the change it governs.
- An accepted ADR is not rewritten. To change a decision, write a new ADR and
  set the old one's status to `Superseded by NNNN`.

## Statuses

| Status             | Meaning                                   |
| ------------------ | ----------------------------------------- |
| Proposed           | Under discussion; not yet binding         |
| Accepted           | Binding; code and specs follow it         |
| Superseded by NNNN | Replaced by a later ADR, which is linked  |
| Deprecated         | No longer applies and nothing replaced it |

## Template

```markdown
# NNNN. Title

- Status: Proposed | Accepted | Superseded by NNNN | Deprecated
- Date: YYYY-MM-DD
- Source: spec, plan or doc (section)

## Context

Forces, constraints, roadmap pressure. Facts, not the answer.

## Decision

The choice and the concrete rules that follow from it.

## Alternatives considered

| Alternative | Why rejected                                        |
| ----------- | --------------------------------------------------- |
| ...         | ... (from the source; say so if none were recorded) |

## Consequences

### Positive

- ...

### Negative

- ...

## Links

- Source docs and related ADRs
```

## Index

| #                                                                      | Title                                                                                                | Status                              | Date       |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------- | ---------- |
| [0001](0001-pnpm-turborepo-monorepo.md)                                | pnpm workspaces and Turborepo monorepo                                                               | Accepted                            | 2026-11-12 |
| [0002](0002-nestjs-on-fastify-backend.md)                              | NestJS on Fastify for the control plane                                                              | Accepted                            | 2026-11-12 |
| [0003](0003-vite-spa-tanstack-router.md)                               | Vite SPA with TanStack Router and org-scoped URLs                                                    | Accepted                            | 2026-11-12 |
| [0004](0004-contracts-first-zod-schemas.md)                            | Contracts-first shared Zod schemas                                                                   | Accepted                            | 2026-11-12 |
| [0005](0005-provider-agnostic-naming-adapter-seams.md)                 | Provider-agnostic naming with adapter seams                                                          | Accepted                            | 2026-11-12 |
| [0006](0006-tenant-ready-schema-with-rls.md)                           | Tenant-ready schema: `org_id` everywhere and Postgres RLS                                            | Accepted                            | 2026-11-12 |
| [0007](0007-drizzle-for-data-access.md)                                | Drizzle for data access and migrations                                                               | Accepted                            | 2026-11-12 |
| [0008](0008-better-auth-in-process.md)                                 | better-auth in process for authentication                                                            | Accepted                            | 2026-11-12 |
| [0009](0009-temporal-for-durable-work.md)                              | Temporal for the run lifecycle and background work                                                   | Accepted, partly superseded by 0043 | 2026-11-12 |
| [0010](0010-one-kubernetes-job-per-run.md)                             | One Kubernetes Job per run as the sandbox                                                            | Accepted                            | 2026-11-11 |
| [0011](0011-interactive-claude-code-in-tmux.md)                        | Claude Code interactive in tmux with bypass permissions                                              | Accepted                            | 2026-11-11 |
| [0012](0012-credentials-in-kubernetes-secrets.md)                      | Agent credentials in Kubernetes Secrets, never in Postgres                                           | Accepted                            | 2026-11-11 |
| [0013](0013-webhook-and-polling-intake.md)                             | Webhook and polling intake feeding one router                                                        | Accepted                            | 2026-11-11 |
| [0014](0014-terminal-over-websocket-exec-relay.md)                     | Terminal: xterm.js over a WebSocket relayed to `pods/exec`                                           | Accepted                            | 2026-11-11 |
| [0015](0015-live-updates-over-sse.md)                                  | Live run updates over SSE fed by Postgres NOTIFY                                                     | Accepted                            | 2026-11-12 |
| [0016](0016-qa-on-separate-k3s-in-shared-podman.md)                    | QA on a separate k3s container in the Mac mini's shared Podman machine                               | Accepted                            | 2026-11-12 |
| [0017](0017-helm-chart-delivered-by-flux.md)                           | One Helm chart delivered by Flux from OCI release bundles                                            | Accepted                            | 2026-11-12 |
| [0018](0018-portable-app-layer-target-contracts.md)                    | Portable app layer: targets supply capabilities behind fixed names                                   | Accepted                            | 2026-11-12 |
| [0019](0019-repo-setup-and-approved-store-plugins.md)                  | Repo setup script and plugins from approved stores only                                              | Accepted                            | 2026-11-13 |
| [0020](0020-agent-status-protocol.md)                                  | Agent-neutral status protocol with per-agent adapters and declared outcomes                          | Proposed                            | 2026-11-14 |
| [0021](0021-run-time-limit-7-days-with-token-refresh.md)               | Run time limit up to 7 days, with the workspace token refreshed in the pod                           | Proposed                            | 2026-11-15 |
| [0022](0022-pause-and-resume-runs-on-a-per-run-volume.md)              | Pause idle runs and resume them on a per-run volume                                                  | Accepted, partly superseded by 0043 | 2026-11-15 |
| [0023](0023-runner-entrypoint-owns-the-end-of-a-run-pod.md)            | The runner entrypoint owns the end of a run pod                                                      | Accepted                            | 2026-11-16 |
| [0024](0024-transient-cluster-errors-never-end-a-run.md)               | Transient cluster errors never end a run                                                             | Accepted                            | 2026-11-17 |
| [0025](0025-setup-test-pod-deleted-when-the-result-is-recorded.md)     | A setup test's pod is deleted as soon as its result is recorded                                      | Accepted                            | 2026-11-18 |
| [0026](0026-agent-adapters-for-models-and-endpoint.md)                 | Agent adapters own the model list, the model and the API address                                     | Accepted                            | 2026-11-19 |
| [0027](0027-agent-neutral-transcript-protocol.md)                      | Agent-neutral transcript protocol with per-agent adapters                                            | Accepted                            | 2026-11-19 |
| [0028](0028-offset-pagination-for-data-lists.md)                       | Data lists use offset pages with a total                                                             | Proposed                            | 2026-11-19 |
| [0029](0029-unexpected-pod-ends-resume-automatically.md)               | Unexpected pod ends resume automatically, up to a per-agent limit                                    | Accepted                            | 2026-11-20 |
| [0030](0030-finish-after-reopen-keeps-the-session.md)                  | Finish after Re-open keeps the session until its original deadline                                   | Accepted                            | 2026-11-20 |
| [0031](0031-scoped-rbac-roles-assignments.md)                          | Scoped RBAC with roles, assignments and invitation-only sign-up                                      | Accepted                            | 2026-11-21 |
| [0032](0032-reopened-session-keeps-the-result.md)                      | A reopened session keeps the run's result                                                            | Accepted                            | 2026-11-21 |
| [0033](0033-live-pr-state-through-the-board-adapter.md)                | Live PR state through the board adapter                                                              | Accepted                            | 2026-11-21 |
| [0034](0034-bot-trigger-owner-from-linked-issue.md)                    | A bot trigger on a PR takes its owner from the PR's linked issue                                     | Proposed                            | 2026-11-21 |
| [0035](0035-per-request-org-check-and-auth-allow-list.md)              | Per-request org check and the /auth allow-list                                                       | Accepted                            | 2026-11-21 |
| [0036](0036-rbac-permissions-roles-scope.md)                           | RBAC has three dimensions: permissions, roles and scope                                              | Accepted                            | 2026-11-22 |
| [0037](0037-platform-admins-in-database.md)                            | Platform admins are stored in the database and seeded by hand                                        | Accepted                            | 2026-11-22 |
| [0038](0038-suspended-orgs-refused-at-guard-intake-and-first-start.md) | Suspended orgs are refused at the tenant guard, the intake and the first start of a run              | Accepted                            | 2026-11-23 |
| [0038](0038-project-env-vars-and-secrets.md)                           | Project environment variables and secrets are injected into workspace pods                           | Accepted                            | 2026-11-23 |
| [0039](0039-per-org-connections-and-webhook-fan-out.md)                | Per-org connection ownership and webhook fan-out to every matching project                           | Accepted                            | 2026-11-24 |
| [0040](0040-usage-wire-line-price-source-and-price-snapshots.md)       | Agent-neutral usage wire line, a pluggable price-source adapter and a price snapshot per usage entry | Accepted                            | 2026-11-24 |
| [0041](0041-multiple-agent-configurations-per-project.md)              | A project holds several named agent configurations, one default                                      | Accepted                            | 2026-11-25 |
| [0042](0042-answer-agent-question-from-the-ticket.md)                  | Answer an agent's question from the ticket with a reserved `/reply` comment                          | Accepted                            | 2026-11-30 |
| [0043](0043-hierarchical-resource-gate.md)                             | One platform-wide gate admits runs against hierarchical CPU and RAM limits                           | Accepted                            | 2026-12-01 |
| [0044](0044-platform-org-allocations-table.md)                         | Org allocations live in a platform table without `org_id`                                            | Accepted                            | 2026-12-01 |
| [0045](0045-provider-plugin-sdk-and-independent-plugin-packages.md)    | Provider plugin SDK and independent plugin packages, with the Jira and Trello paper review           | Accepted                            | 2026-12-04 |
| [0046](0046-runner-tools-installed-at-pod-start.md)                    | Runner tools installed at pod start                                                                  | Accepted                            | 2026-12-04 |
| [0047](0047-sign-in-separate-from-linked-accounts-and-connections.md)  | Sign-in is separate from linked accounts and connections                                             | Accepted                            | 2026-12-05 |
| [0048](0048-platform-prompt-templates-outside-rls.md)                  | Platform prompt templates live in a table without `org_id`, snapshotted per run at intake            | Accepted                            | 2026-12-05 |
| [0049](0049-shared-skill-store-and-agent-symlinks.md)                  | Skills are stored once in `.agent/skills`; each agent's folder holds a symlink to it                 | Accepted                            | 2026-12-07 |
| [0050](0050-trigger-mode-per-side-and-on-demand-webhooks.md)           | Trigger mode per side, exclusive, Polling by default; webhooks registered on demand per target       | Accepted                            | 2026-12-08 |
| [0051](0051-provider-user-mapping-replaces-account-linking.md)         | Provider-user mapping replaces account linking                                                       | Accepted                            | 2026-12-08 |
| [0052](0052-project-scoped-connections.md)                             | Project-scoped connections and per-project GitHub Apps                                               | Accepted                            | 2026-12-09 |
| [0053](0053-manual-webhook-configuration.md)                           | Manual webhook configuration; "ready" means configured                                               | Accepted                            | 2026-12-11 |
| [0054](0054-managed-provider-webhooks.md)                              | Managed provider webhooks and per-connection Trello credentials                                      | Accepted                            | 2026-12-12 |

The specs these ADRs come from were marked "draft for review" when written; the
ADRs are recorded as Accepted because implementation has started on them (the
workspace and contracts commits on `main`).
