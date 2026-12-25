<!-- dev-plan: kind=spec id=multi-provider-projects rev=3 hash=3b04d0dc3842 source=issue#396 -->
# Multi-provider projects design

Status: draft. Sensitive paths: webhooks (new per-connection webhook route), secrets/tokens (connection credentials, OAuth refresh, redaction), auth (OIDC sign-in, account linking, no email merge), RLS/withOrg (`resolve_project` SECURITY DEFINER change, linked-account reads across the person's orgs), migrations (one per phase), run Job/runner (plugin-declared tools installed at pod start).
Source: issue #396

## Summary

Today a project is tied to GitHub: the repo is also the board, sign-in is GitHub, and GitHub code sits in `packages/core`. After this change a project links one repository and one board from any installed provider (GitHub, GitLab, Jira, Trello), through provider plugins built on a plugin SDK and shipped as independent workspace packages. People sign in once (GitHub or an operator-configured OIDC identity provider) and link their accounts at each tool (several per tool allowed) on a new Profile page, so a command comment on any board starts a run as them. Org admins manage connections on a new Connections settings page. Existing GitHub projects and users keep working with no action. One spec covers all four phases; the plan is split by phase (1: contract + GitHub + GitLab, 2: sign-in + linked accounts, 3: Jira + Trello + mixed projects, 4: invitation chain).

## Business rules

Confirmed by the human at planning time.

### Goal

A project links one repo and one board from any installed provider; people sign in once and link provider accounts; runs start from any board. Success is the requirement's S1..S8.

### Actors

| Actor | May do |
| ----- | ------ |
| Platform admin | Invites org owners/admins to new or existing orgs (exists, FR-23). |
| Org owner / org admin | Connects providers (`connection:create`, org level), creates projects (`project:create`, org level), invites at org or project scope (FR-9, FR-10, FR-24). |
| Project admin (`admin` on a project scope) | Invites admin, member or viewer into their own projects only, including people not yet in the org (T5; rbac-foundation BR-60). |
| Member | Links own accounts; starts runs by comment where they hold `run:create` (FR-18, FR-19). |
| Viewer | Links own accounts; cannot start runs (no `run:create`). |
| Every signed-in person | Manages own sign-in methods and linked accounts on the Profile page (user level, no org). |
| Operator | Chooses the installed plugins (`PROVIDER_PLUGINS`) and the OIDC identity providers for the deployment; sees the refusal message for a plugin of an unsupported contract version (FR-7). |
| Outside parties | The board/code provider sending webhooks or answering polls (untrusted); a third-party plugin author using the test kit (J5; the operator adds the plugin at deploy). |

Agent call: the "cannot start runs until you link" notice shows only to people who hold `run:create` on that project (business: a viewer could not start runs even when linked, so the notice would mislead).

### Rules

Surface: UI (Connections, project setup, Profile, sign-in, run page, Members/Invitations) plus the board ticket itself (the outermost surfaces: comments start runs there and results appear there).

| Id    | Category            | Rule |
| ----- | ------------------- | ---- |
| BR-1  | conditional-display | When an org admin opens Connections, they see every installed provider with its name, logo and what it offers (code, board), from the installed plugins only. |
| BR-2  | happy-path          | When an org admin follows a provider's connect steps, the new connection shows in the list as working with its account name. |
| BR-3  | permission          | When a member, viewer or project admin opens Connections or calls its API, they get no access (403); a user of another org never sees the connection (404). |
| BR-4  | conditional-display | When a connection's access is revoked or expired at the provider, Connections shows it as "needs reconnect" with a reconnect action, and its projects show they cannot start runs. |
| BR-5  | state-transition    | When an org admin reconnects a "needs reconnect" connection, it shows working again and its projects start runs again. |
| BR-6  | conditional-display | When a provider's plugin is removed from the deployment, its connections and projects still show, marked unavailable, and nothing is deleted; re-adding the plugin shows them working. |
| BR-7  | validation          | When an org admin creates a project, the repo picker lists only code-capable connections and the board picker only board-capable ones; both are required. |
| BR-8  | happy-path          | When an org admin picks a repo from one provider and a board from another (e.g. GitLab + Jira), the project is created and shows both. |
| BR-9  | happy-path          | When an org admin picks the same connection for repo and board (GitHub with GitHub), the project is created as today. |
| BR-10 | conditional-display | When the chosen board's plugin supports only webhook or only polling, setup offers only that mode. |
| BR-11 | security            | When a connection credential (e.g. a token) has been saved, no screen or API shows it again, and it never appears in run output, events or logs. |
| BR-12 | side-effect         | When a linked member with `run:create` posts a command comment on a ticket of the project's board (any provider), a run starts, works in the project's repo, opens a pull/merge request there, and posts the result comment on the board ticket. |
| BR-13 | permission          | Superseded by [ADR 0051](../../adr/0051-provider-user-mapping-replaces-account-linking.md). When the comment author's provider account is not linked to any user, no run starts and the ticket gets no comment. |
| BR-14 | permission          | Superseded by [ADR 0051](../../adr/0051-provider-user-mapping-replaces-account-linking.md). When the author is linked but lacks `run:create` on that project (e.g. viewer, or admin of another project only), no run starts. |
| BR-15 | permission          | When a GitHub or GitLab commenter is not a trusted commenter there (outside contributor / not a project member), no run starts even if linked; on Jira and Trello any commenter who is linked and holds `run:create` may start a run (T4). |
| BR-16 | edge                | When the same comment arrives twice (webhook retry, or webhook and poll), at most one run starts. |
| BR-17 | conditional-display | When a run's board ticket and pull/merge request are on different providers, the run page links both. |
| BR-18 | happy-path          | Superseded by [ADR 0051](../../adr/0051-provider-user-mapping-replaces-account-linking.md). When a person opens their profile, they see their sign-in methods and, per installed identity-capable provider, every account they linked there (account name and Unlink) plus a Link action. |
| BR-19 | happy-path          | Superseded by [ADR 0051](../../adr/0051-provider-user-mapping-replaces-account-linking.md). When a person links a provider account by signing in at that provider, the profile lists it under that provider with its account name, next to any account already linked there. |
| BR-20 | validation          | Superseded by [ADR 0051](../../adr/0051-provider-user-mapping-replaces-account-linking.md). When a person tries to link a provider account already linked to another user, linking is refused with "already linked to another Agent Desk user" and no name. |
| BR-21 | validation          | Superseded by [ADR 0051](../../adr/0051-provider-user-mapping-replaces-account-linking.md). When a person already has an account linked at a provider, the profile still offers "Link another account" there; linking an account they already linked is refused with "already linked to you" and adds no row. |
| BR-22 | state-transition    | Superseded by [ADR 0051](../../adr/0051-provider-user-mapping-replaces-account-linking.md). When a person unlinks one account, only comments from that account stop starting runs; their other linked accounts keep working; existing runs keep them as owner. |
| BR-23 | validation          | When a person tries to remove their last sign-in method, it is refused with a message that one is required. |
| BR-24 | conditional-display | Superseded by [ADR 0051](../../adr/0051-provider-user-mapping-replaces-account-linking.md). When a person with `run:create` on a project has not linked the provider of its board (no account linked at that provider), the project page and their profile tell them they cannot start runs from that board until they link it, with a link action. |
| BR-25 | happy-path          | When a person with no GitHub account signs in through an OIDC identity provider configured by the operator for the whole deployment (T2, T10) using an invited verified email, they get one Agent Desk identity and can accept the invitation. |
| BR-26 | edge                | When someone signs in with a new method whose email matches an existing user, no account is merged or created; they see they must sign in with their existing method and add this one from their profile. |
| BR-27 | compatibility       | When an existing GitHub user signs in as before, they land where they did, and their profile shows GitHub as both a sign-in method and a linked account. |
| BR-28 | compatibility       | When a project created before this change gets a command comment, it runs exactly as before, with no owner action. |
| BR-29 | permission          | When a person in two orgs starts runs from boards in both, each run is checked against their role in that project only, and neither org's pages show the other's data. |
| BR-30 | permission          | When a project admin opens the invite dialog, they can invite into their own projects only, with roles admin, member or viewer (T5), and the whole-org scope is not offered (exists). |
| BR-31 | permission          | When anyone tries to grant a role higher than their own or outside their scope, it is refused (403) (FR-26; exists). |
| BR-32 | happy-path          | When a project admin invites an email not in the org and the person accepts, they join the org seeing only that project (FR-25, S6; exists). |
| BR-33 | side-effect         | When an invitation is created, accepted, declined or revoked, or a role changes or a member is removed, the audit of that level shows it (FR-29; exists). |
| BR-34 | side-effect         | When a linked person with `run:create` comments a command on the code host's pull/merge request of a mixed project, a run starts and its result is posted on that pull/merge request (T6). |
| BR-35 | edge                | Superseded by [repository and board redesign](2026-12-25-repository-board-redesign-design.md) BR-3, BR-4 and BR-6 (issue #688), from its step 2 on. Until then: when someone comments a command on an issue of the code host in a project whose board is another provider, no run starts. |
| BR-36 | conditional-display | Superseded by [ADR 0051](../../adr/0051-provider-user-mapping-replaces-account-linking.md). When a project's board and code host are different providers, the unlinked notice (BR-24) names each of the two the person has not linked. |
| BR-37 | happy-path          | When an org admin connects a provider, they can choose to connect as a bot/app (token or app install) or as a person (sign in at the provider), where the plugin offers both (T3, T11, T12: GitHub app install, pasted token or as a person; GitLab, Jira and Trello pasted token or as a person); the connection shows which way it was made and, for a person, as whom. |
| BR-38 | happy-path          | When an org admin connects GitHub for repositories, it works whether or not they signed in to Agent Desk with GitHub (T3: login and repository access are separate flows). |
| BR-39 | validation          | When an OIDC identity provider returns an email that is not marked verified, sign-in is refused and no account is made (the sign-up gate needs a verified email, org-onboarding BR-1). |
| BR-40 | conditional-display | When a person opens the sign-in page, they see "Sign in with GitHub" plus one button per configured OIDC identity provider, with the name the deployment gives it; no other method (T2). |
| BR-41 | state-transition    | When a connection made as a person stops working because that person's access is revoked at the provider, it shows "needs reconnect" (BR-4) and its projects start no runs until an admin reconnects. |
| BR-42 | conditional-display | When a run, ticket or project list shows a ticket or pull/merge request, it shows the id exactly as the provider gives it and a link "Open in {provider name}" (T15, FR-3). |
| BR-43 | happy-path          | Superseded by [ADR 0051](../../adr/0051-provider-user-mapping-replaces-account-linking.md). When a person with two accounts linked at one provider comments a command from either, in any project where they hold `run:create`, a run starts with them as owner. |
| BR-44 | side-effect         | Superseded by [ADR 0051](../../adr/0051-provider-user-mapping-replaces-account-linking.md). When a run commits, the commits are authored by the commenting account if the trigger comment is on the code host; else by the owner's only linked account at the code host's provider; with none or several, by the bot. |

### Not observable

- Plugin contract version refusal: an operator log line at boot; its effect is BR-1 (the provider is not listed).
- Test kit pass: a developer check (S8); its effect is BR-1 and BR-12 with the fake plugins.
- A plugin receives only the credential of the connection it acts for (FR-6): internal; proven by security tests.
- The GitHub trusted-commenter rule (OWNER/MEMBER/COLLABORATOR) moves from core into the GitHub plugin: effect covered by BR-15 and BR-28.
- The internal ticket kind name stays `issue | pr`: never shown (T15).
- Contract stability (S3): phase 3 adds the Jira and Trello plugins without a breaking contract change, proven by the GitHub and GitLab plugins' test-kit runs staying green unchanged. A developer/CI check; its user-visible effect is BR-28 (existing projects keep running) and BR-12/BR-34 on GitHub and GitLab. Agent call: "unchanged" means phase 3 edits no GitHub or GitLab plugin file and no existing test-kit check; contract changes in phase 3 are additive only (new optional fields or methods); the phase-3 PR shows both suites green (business).
- Phase-1 paper review: the phase-1 contract is reviewed on paper against Jira and Trello, with S3 as the measure in phase 3. A section inside the provider-plugin SDK ADR, not a user-visible behaviour; gaps needing a breaking change are fixed before phase 1 merges, additive ones can land later (see Architecture, Other decisions).

### States

- Connection health (FR-12): working → needs reconnect when the provider refuses the credential (revoked/expired, or today's stored `suspended`/`revoked`); needs reconnect → working when an org admin reconnects. Any state → unavailable when no installed plugin serves the connection (FR-8); unavailable → the previous state when the plugin is added back. A person-way connection whose person loses access → needs reconnect (BR-41). Agent call: today's `suspended` and `revoked` both show as "needs reconnect" (business: both mean the provider refuses access and the admin fixes it at the provider).
- Project availability: a project whose code or board connection is unavailable or needs reconnect shows that state and starts no runs; nothing is deleted (FR-8, FR-12). Agent call: running runs are not cancelled when a plugin is removed (business: run lifecycle is out of scope); they can no longer report back, which the run page shows as the connection state.
- Linked account (per account): not linked → linked (the person links at the provider); linked → not linked (the person unlinks that account). A person may hold several linked accounts at one provider; a provider with zero linked accounts is "not linked" (BR-21, BR-22, BR-24).
- Sign-in method: added → removed by the person, except the last one, which cannot be removed (BR-23).
- Invitation states: unchanged (org-onboarding §States).

### Limits and validation

- Create project: name optional as today; code connection + repo required, from a code-capable connection; board connection + board required, from a board-capable connection; trigger mode limited to what the board plugin declares (FR-1); poll interval as today. Agent call: the trigger-mode choice offers only modes the board's plugin declares, and a plugin declaring one mode preselects it (business).
- Repo and board pickers list only what the connection can reach (as today's repo list).
- Agent call: one project per (code connection, repo) is kept; two projects may share a board but not a repo, as today (business: the PRD does not forbid a shared board).
- Link account: a person may link several accounts per provider; a provider account is linked to at most one person (FR-18). Linking a provider account already linked to another person is refused with "already linked to another Agent Desk user" (no name shown); linking one the person already linked is refused with "already linked to you" and adds no row (BR-21). Every link is proved at the provider, a second account at the same provider included (FR-20). Agent call: no cap on accounts per provider (business, architecture: none stated).
- Connection credentials entered on a form (pasted token, API key, secret field): write-only, never shown again (FR-13).
- OIDC sign-in only with `email_verified` true (BR-39).
- Invitation inputs as today (email format/length, 2-day expiry).
- No new quotas or rate limits.

### Edge cases

- Comment by an unlinked author: no run, the board stays silent (ADR-0031/0034 for humans); the author sees the FR-21 notice in the product.
- Linked author without `run:create`: no run, silent (as today).
- Author unlinks between comment and processing: treated as unlinked at processing time (no run).
- The same provider account tries to link to a second person: refused (BR-20).
- A person links an account they already linked: refused "already linked to you", no second row (BR-21).
- A person with several accounts at one provider comments from any of them: recognised as that person in any project where they hold `run:create` (BR-43). Follows FR-19/ADR-0031: the comment's account maps to the person and `run:create` is checked in the comment's project; there is no per-project account pick.
- Agent call: unlink is per account, not per provider: comments from the unlinked account stop starting runs, the person's other accounts keep working, and existing runs keep their owner (business). Unlinking an account that is also a sign-in method leaves the sign-in method in place (architecture: separate tables).
- Agent call: the unlinked notice (BR-24, BR-36) means "no account linked at that provider"; with one or more nothing is shown, because the product cannot know which account a board expects (business, architecture).
- Webhook replay or poll overlap: at most one run per comment (FR-14; `runs` unique `(project_id, trigger_comment_id)`).
- Connection credential revoked at the provider: health shows needs reconnect; intake for its projects records an ignored outcome with that reason; no silent failure (FR-12).
- Plugin removed: connections and projects kept and shown unavailable; webhooks for that provider are refused as an unknown provider; re-adding the plugin restores them (FR-8).
- Plugin built for an unsupported contract version: refused at start with a clear operator message; its provider does not appear in Connections (FR-7).
- The desk's own comments on a board never start a run (bot loop), as today.
- Board ticket deleted or moved out of the board: comment ignored (ticket unknown), as today's `ignored_target`.
- Superseded by [repository and board redesign](2026-12-25-repository-board-redesign-design.md) BR-3, BR-4 and BR-6 (issue #688), from its step 2 on. It replaces the "code host's own issues start nothing" call in the next item.
- Mixed project, comment on the code host's pull/merge request: starts a run (T6, BR-34). Agent call: in a mixed project only the code host's pull/merge requests count; the code host's own issues start nothing (business: one board per project, PRD non-goals). Agent call: the commenter on the code host is recognised through their linked account at the code provider, and a run started from a pull/merge request reports back on that pull/merge request, as today (business).
- A person in two orgs: switching orgs keeps their linked accounts (user level); each run is checked against the project's org only (S5, ADR-0039).
- Unlinking while owning live runs: runs keep their owner; only new comments are affected. Agent call: unlink changes recognition of future comments only (business: run ownership is history).
- Agent call: unlinking the last sign-in method is refused (business: otherwise the person locks themselves out; FR-17 one identity).
- Agent call: signing in with a new method whose email belongs to an existing user is refused with "sign in with your existing method and add this one from your profile"; it never creates a second user or joins the existing one (business: FR-20 never merge by email).

### Tenancy and permission

- Connections, projects and runs are org-scoped under `withOrg` (rule 4, ADR-0006). Connection list and create need org-level `connection:read` / `connection:create`; another org never sees a connection (FR-9, ADR-0039).
- Plugins act only for the one connection they are called for and get only that connection's credential (FR-6).
- Linked accounts and sign-in methods are user-level personal data: only the person sees and changes their own; no org admin sees another person's linked accounts. Agent call: the project's "unlinked provider" notice is shown only to the person themselves, never as a list of who is unlinked (business: no requirement asks admins to see others' links).
- Run start: `run:create` (project level, any) on the project the board belongs to, checked per org (ADR-0039).
- Invitations: unchanged guard rules (rbac-foundation BR-60); FR-26 enforced as today (an admin never grants owner; a project admin only on own projects, roles admin/member/viewer, T5). The existing route `invitations.create` = `orgAdmin('member:create','assignment:create')` already lets a project-scope `assignment:create` holder invite.
- Webhooks: signature verified before any side effect (rule 7), per provider plugin.

### Lifecycle, compatibility and side effects

- Connections: create (connect), reconnect (needs reconnect → working), unavailable (plugin removed), never deleted by plugin removal (FR-8). Existing disconnect behaviour unchanged.
- Projects: created with repo + board. Agent call: changing a project's repo or board after creation is not offered (business: not in the requirement).
- Linked accounts: link and unlink by the person. Agent call: no audit entry for link/unlink (business: FR-29 lists only invitations, acceptances, role changes and removals; adding it is scope).
- Invitations, role changes, removals: audited at their level (FR-29; exists).
- Existing GitHub projects: board = the same repo; they keep working with no owner action (G7, S7).
- Existing users: their GitHub account becomes both a sign-in method and a linked account, with no action (FR-22).
- Existing connection statuses map to the new health labels (see States).
- The GitHub trusted-commenter rule keeps its behaviour, moved behind the GitHub plugin (FR-2).
- Commit identity (BR-44): the account that wrote the triggering comment when that comment is on the code host; otherwise the owner's only linked account at the code host's provider; with none or several there, the bot (`resolveRunAuthor`). Agent call: never guess between a person's accounts, so a personal account never lands on a work repo (business, architecture).
- What users see happen: result comments on the board ticket even when the board is not the code host (FR-11); the pull/merge request opened on the code host; the run page links the board ticket and the pull/merge request when they are on different providers (FR-15); connection health on Connections (FR-12); the unlinked notice on project and Profile (FR-21); audit entries (FR-29, exists); the bot-trigger refusal comment (ADR-0034) stays as is on every board provider.
- Phase 4 is mostly built already (FR-23, FR-24, FR-25 including people not yet in the org, FR-27, FR-29); its work is proving the chain end to end (J4, S6) and keeping it working.
- Untrusted text: ticket titles/bodies, comments, author names/logins, board and repo names and provider account names from every plugin are shown as text, never run, never put in shell, k8s specs or SQL (rule 6). Provider display names and logos come from installed plugins (operator-trusted) and are still escaped.
- Terms (rule 3, ADR-0005): provider, plugin, capability (code, board, identity), connection, project repo, project board, linked account, sign-in method, ticket; a pull/merge request is named with the provider's own term only through the plugin's declared label (FR-3: no screen names a provider on its own).

### Out of scope

As stated in the requirement: a marketplace or runtime install of plugins, plugins as separate services, Bitbucket, more than one repo or more than one board per project, Agent Desk's own board UI, company SSO/SAML (leave room for it), ticket sync, per-organization identity providers, and changes to agents, skills, routing, run lifecycle or billing beyond what this needs. Outside-plugin review (PRD Q5) is an operator process; nothing is built.

## Architecture

Confirmed by the human at planning time.

### Overview

```mermaid
flowchart LR
    subgraph web["apps/web"]
        CONN["Connections page"]:::new
        PROF["Profile page"]:::new
        SETUP["Setup step 1 (repo + board)"]:::changed
        SIGN["Sign-in (GitHub + OIDC)"]:::changed
    end
    subgraph api["apps/api"]
        ROUTES["connections / projects / me / providers routes"]:::changed
        WH["POST /webhooks/:provider[/:orgId/:connectionId]"]:::changed
        AUTH["better-auth + genericOAuth (OIDC)"]:::changed
    end
    subgraph worker["apps/worker"]
        POLL["poll + run activities"]:::changed
    end
    subgraph core["packages/core"]
        HOST["plugin host + registry (PROVIDER_PLUGINS)"]:::new
        INTAKE["intake / router"]:::changed
    end
    subgraph plugins["plugins/* (independent packages)"]
        PGH["@agentdesk/plugin-github"]:::new
        PGL["@agentdesk/plugin-gitlab"]:::new
        PJ["@agentdesk/plugin-jira"]:::new
        PT["@agentdesk/plugin-trello"]:::new
        PF["@agentdesk/plugin-fake"]:::new
    end
    SDK["@agentdesk/plugin-sdk (+ testkit)"]:::new
    PG[("Postgres")]
    SS[("SecretStore")]
    K8S["Kubernetes Job (runner)"]:::changed
    EXT["GitHub / GitLab / Jira / Trello / OIDC IdPs"]

    web -->|"HTTP (contracts DTOs)"| api
    api --> core
    worker --> core
    HOST -->|"one connection's credential"| plugins
    plugins --> SDK
    HOST --> SDK
    plugins -->|"fetch"| EXT
    EXT -->|"webhooks"| WH
    WH --> INTAKE
    core -->|"withOrg"| PG
    HOST -->|"org-{orgId}-connection-{connectionId}"| SS
    worker -->|"KubeGateway job spec + runnerTools env"| K8S
    AUTH -->|"OIDC"| EXT
    classDef new fill:#e6f4ea,stroke:#2e7d32
    classDef changed fill:#fff4e5,stroke:#ef6c00
```

Layer placement. The built-in plugins live in this repo, but each is its own workspace package that depends only on the plugin SDK package, never on Agent Desk code (`contracts`, `core`, `db`, apps) (human design change: "the built-in plugins should ship together with this repo, but we need pack the way independent with agentdesk code").

- `packages/plugin-sdk` (`@agentdesk/plugin-sdk`): SDK types, plain-data Zod schemas, `PluginError`, the contract version, and the test kit at subpath `@agentdesk/plugin-sdk/testkit`. Imports `zod` only.
- `plugins/github`, `plugins/gitlab`, `plugins/jira`, `plugins/trello`, `plugins/fake` (`@agentdesk/plugin-<provider>`): one package per provider holding its capability plugins (github/gitlab: code + board + identity; jira/trello: board + identity; fake exports `fake` and `fake-board`). Each depends only on `@agentdesk/plugin-sdk` and `zod`, with its own tests, recorded fixtures (`plugins/<provider>/test/fixtures/`), config schema and runner tool declarations. `pnpm-workspace.yaml` adds `plugins/*`.
- `packages/core`: plugin host (per-connection context, credential load and refresh), registry (`PROVIDER_PLUGINS`, contract-version check), mapping from SDK values to `contracts` DTOs, and `providers/builtin.ts`, the one place that imports the built-in plugin packages.
- `packages/contracts`: API DTOs only (`ProviderDto`, `ConnectionDto`, …); it does not import the SDK.
- `packages/db`, `apps/api`, `apps/worker`, `apps/web`: as before; apps never import a plugin package (one exception below).
- Dependency direction: `apps → core → db → contracts`, plus `core → plugin-* → plugin-sdk → zod` and `core → plugin-sdk`; `web → contracts` only. `docs/conventions/architecture.md` §1 table and §3 are updated in the same change (they name `core/src/adapters/<provider>/`).
- All provider code moves out of `packages/core/src/adapters/github` and `fake` into `plugins/<provider>/`; `fake` is updated with every SDK change. GitHub moves onto the SDK with no change in what users see (G7).

Agent call: package names `@agentdesk/plugin-sdk` and `@agentdesk/plugin-<provider>`, folder `plugins/` at the repo root beside `packages/` (architecture: plugin packages are visibly apart from Agent Desk code; docs say "provider plugin", never `packages/core/src/plugins/`, which is Claude Code plugins per ADR-0019).
Agent call: boundaries enforced twice: each plugin's `package.json` lists only `@agentdesk/plugin-sdk` and `zod` (pnpm strict deps), and an ESLint `no-restricted-imports` block on `plugins/*` and `packages/plugin-sdk` forbids `@agentdesk/contracts|core|db` and any app (architecture: FR-6, a plugin cannot reach the database, SecretStore or another connection).
Agent call: the SDK repeats the few shared words it needs (provider id slug, capability names, ticket kinds) instead of importing `contracts`; core maps SDK values to contract DTOs in one module (architecture: API types stay defined only in `contracts`, rule 1, and the SDK stays independent).
Agent call: the only app import of a plugin package is the api dev module using `@agentdesk/plugin-fake/dev` (fake store controls behind `/dev/fake/*`, dev only, refused in production as today) (architecture: local e2e needs the fake store).
Agent call: plugin packages are private workspace packages built and tested by Turbo like the others, not published to a registry (architecture: in-repo only, T7; nothing ties them to this repo, so they can be published later).
Agent call: the plugin packages ship together with the api and worker images as workspace deps of core; `PROVIDER_PLUGINS` chooses which run (architecture).

Plugin SDK (the only channel between Agent Desk and a plugin).

- Agent call (T8): six capability plugins grouped by provider: `github` {code, board, identity}, `gitlab` {code, board, identity}, `jira` {board, identity}, `trello` {board, identity}, plus `fake` {code, board, identity} and `fake-board` {board, identity} for tests. A connection belongs to a provider; one GitHub App install or GitLab token serves both its code and board plugins. `PROVIDER_PLUGINS` names capability plugins (`github-code,github-board,gitlab-code,…`); a connection offers only the capabilities whose plugin is installed (architecture: T8's per-capability plugins; FR-10 "may be the same connection").
- Agent call: `Provider` becomes an open slug `ProviderId` checked against the registry at runtime (unknown → 404) (architecture: FR-4).
- Agent call: plain data only, so a plugin can later be a service: every method's input and output is a Zod schema, no Buffer or class instances; failures are one `PluginError { code: 'reauth'|'unavailable'|'rate_limited'|'not_found'|'conflict'|'bad_signature' }`, never provider text (architecture).
- Provider manifest: `id`, `contractVersion`, `displayName`, `logo {viewBox, paths[]}` (path data, painted by `ProviderMark`, never markup), `changeRequestLabel` (the provider's own term for a pull/merge request, used in accessible names), `connect` = list of methods, each with a `label` and a one-line `description` and either `{kind:'redirect'}` or `{kind:'form', fields:[{key,label,type:'text'|'url'|'secret'}]}`, `intake: ('webhook'|'polling')[]`, `config` Zod schema, `secretShapes` (token regexes for redaction, FR-13).
- Connect: `startConnect(state, redirectUri) → url`, `completeConnect(params | fields) → { connection, credential }`; `checkConnection(ctx) → ok | reauth | unavailable`.
- Webhook: `verifyWebhook(headers, rawBody (base64 string), secret) → ok | bad_signature`, then `parseWebhook → { side: 'board'|'code', event } | null`.
- Board: `pollEvents`, `getTicket`, `comment`, `listBoards`.
- Code: `listRepos`, `mintWorkspaceToken`, `repoUrl`, `fileUrlBase`, `gitCredentialUsername`, `checkoutRef`, `commitIdentity`, skills CRUD, `readRepoFile`, `changeRequestStates` (moved from board; amends ADR-0033), `findChangeRequest(branch)`, `parseChangeRequestEvents` / `pollChangeRequestEvents` (T6), `runnerTools` (T8).
- Identity: `startLink(state, redirectUri, selectAccount?) → url`, `completeLink(params) → { externalId, login }`. Agent call: `selectAccount` is optional and additive (contractVersion 1), set when the person already has an account at that provider so the tool lets them choose (GitHub OAuth `prompt=select_account`; others show their own login) (architecture).
- `TicketEvent.authorAssociation` is replaced by `authorTrusted: boolean`. The GitHub plugin keeps OWNER/MEMBER/COLLABORATOR; Jira and Trello return true (T4). Agent call: GitLab trusts members of the project (business: its equivalent of GitHub's rule).
- Ticket refs (T15): a ticket or change request is stored and shown by the id string the tool gives (`#12`, `!5`, `ABC-12`, a Trello card short id) as `ticket_ref`, never reformatted. `Ticket.number` is dropped from the SDK; each plugin parses its own ref back for API calls and checkout (`refs/pull/N/head` stays inside the GitHub plugin).
- Agent call: internal `TicketKind` keeps `issue | pr` (architecture, business, ui-ux: never shown; no rename keeps data and callers as is).
- `contractVersion` major is checked by the registry at boot; a plugin of an unsupported major is refused with an operator log line and left out (FR-7).

### Data model

Migration: one additive migration per phase that changes the schema, never editing an applied one (rule 8). Phase 4: no schema change (T5).

```mermaid
erDiagram
    ORGS ||--o{ CONNECTIONS : "owns"
    ORGS ||--o{ PROJECTS : "owns"
    CONNECTIONS ||--o{ PROJECTS : "code_connection_id"
    CONNECTIONS ||--o{ PROJECTS : "board_connection_id"
    PROJECTS ||--o{ RUNS : "has"
    PROJECTS ||--o{ INBOUND_EVENTS : "receives"
    USER ||--o{ LINKED_ACCOUNTS : "links (new)"
    USER ||--o{ ACCOUNT : "signs in with (better-auth)"
    %% LINKED_ACCOUNTS is new; PROJECTS and RUNS gain columns
```

#### projects (changed; scope: org)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| board_path | text | no | backfilled `= repo_path` | index `(board_connection_id, board_path)` | added | The board inside the board connection. Two projects may share a board, never a repo (existing unique `(code_connection_id, repo_path)` kept). |

RLS: unchanged.

#### runs (changed; scope: org, project)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| ticket_side | text | no | `'board'` | — | added | `board` or `code`: where the trigger ticket lives, so the reply goes back there (T6). |
| change_request_url | text | yes | — | — | added | https URL on the code host only (FR-15). |
| change_request_ref | text | yes | — | — | added | The change request's ref as its provider gives it (`#7`, `!7`); set with `change_request_url` (migration 0056, Task 29), shown with its provider (FR-15). |
| ticket_ref | text | no | — | existing | changed (data only) | Existing GitHub/fake digit refs rewritten to `#N`. |
| linked_issue_refs | text[] | — | — | existing | changed (data only) | Existing digit refs rewritten to `#N`. |
| ticket_number | integer | yes | — | — | changed (no longer written or read) | Kept; dropped in a later cleanup migration, never edited in place. |

RLS: unchanged.

#### inbound_events (changed; scope: org, project)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| ticket_ref | text | yes | — | existing | changed (data only) | Existing GitHub/fake digit refs rewritten to `#N`. |

RLS: unchanged.

Agent call: one migration rewrites existing GitHub/fake digit refs to `#N` in `runs.ticket_ref`, `inbound_events.ticket_ref` and `runs.linked_issue_refs` in one transaction; `ticket_number` is kept but no longer written or read; the GitHub plugin accepts both `12` and `#12` so in-flight workflows started before the migration still post their comments; linked-ref parsing (`normalizeLinkedRefs`, ADR-0034) moves into the GitHub plugin; run search matches the ref text (architecture: T15 stores the tool's own id, and today's display `#N`, run search by number, `RunDto.ticket.number`, `prStates` refs and the fake dev route's `ticketNumber` depend on the numeric id).

#### linked_accounts (new; scope: user)

| Field | Type | Null | Default | Key / index | Change | Notes |
| ----- | ---- | ---- | ------- | ----------- | ------ | ----- |
| id | uuid | no | — | pk | added | |
| user_id | text | no | — | fk `user` on delete cascade; plain index `(user_id, provider)` (not unique) | added | A person may link several accounts per provider. |
| provider | text | no | — | unique `(provider, external_id)` | added | Provider id slug. |
| external_id | text | no | — | unique `(provider, external_id)` | added | The provider account id; linked to at most one person (FR-18). |
| login | text | — | — | — | added | Provider account name shown on Profile. |
| linked_at | timestamptz | — | — | — | added | |

RLS: none (user-level personal data like the better-auth tables; no `org_id`). Read only by the person's own `user` routes and by the intake owner lookup. No tokens stored (rule 5).
Agent call: a new table instead of better-auth `account` (T14; architecture: Jira/Trello linking is not a better-auth sign-in, `account` stores tokens in Postgres, and its index is not unique). Sign-in methods stay in better-auth `account`.
Backfill: from `account` rows with `provider_id` in (`github`, `fake`), each existing GitHub sign-in account as one linked account, skipping a provider account held by two users (fail closed, as migration 0025) (FR-22).
A linked account maps a commenter's `(provider, external_id)` to one Agent Desk user for the run owner and `run:create` check (`packages/core/src/access/linked-user.ts`) and gives the commit identity (`packages/core/src/run-author.ts`); it grants no access (roles do, ADR-0036). Connections stay org-level and unchanged. No new permission and no change to `access.ts`: the linked-account routes are `user` level, own rows only.
Agent call: the same account name on two hosts of one provider (a later GitHub Enterprise host) is out of scope: one host per provider per deployment today (`GITLAB_BASE_URL`); a `host` column can join the key later, additively (architecture).

#### resolve_project (changed SQL function, SECURITY DEFINER)

`resolve_project(provider, external_id, path, side)` replaces the 3-argument function (drop + create, same hardening as migration 0045). `side='board'` matches the board connection and `board_path`; `side='code'` matches the code connection and `repo_path` (T6). Same-connection projects (`board_path = repo_path`) match once per side. A change to a SECURITY DEFINER function gets a security review.

#### connections (no column change; scope: org)

- Credentials (GitLab token or OAuth refresh token, GitHub install data, Jira/Trello tokens, per-connection webhook secret) live in SecretStore under `org-{orgId}-connection-{connectionId}`, never in Postgres (ADR-0012).
- `config` holds non-secret data only: base URL, account id, chosen connect method (`config.method`). Agent call: a person-way connection stores that person's refresh token in SecretStore and acts as them; `config.method` records the way used and the existing `linked_by_user_id` keeps who connected (architecture: BR-37 shows the way and the person).
- Status: stored values kept; `suspended`/`revoked` show as `needs_reconnect`; `unavailable` is computed at read time when no installed plugin serves the connection (FR-8, nothing deleted).

RLS: unchanged.

### API

All new routes get a `routeAccess` entry and go through `checkTenantAccess` (rule 7, ADR-0036 guard order). API schemas live in `packages/contracts`.

| Method | Path | Who may call it | Request | Response | Contract |
| ------ | ---- | --------------- | ------- | -------- | -------- |
| GET | `/api/providers` | any signed-in user (`user`) | — | installed providers' manifests (FR-3) | `ProviderDto[]` (new) |
| POST | `/api/connections/:provider/install` | org `connection:create` (existing) | — | redirect URL (redirect method) | existing, `:provider` becomes `ProviderId` |
| GET | `/api/connections/:provider/callback` | outside the route table (existing) | provider callback params | redirect back | existing |
| POST | `/api/connections/:provider` | org `connection:create` (new) | `{ method, fields }` validated against the manifest | created connection; secret fields go to SecretStore, never returned (FR-13) | `ConnectFormRequest` (new), `ConnectionDto` |
| POST | `/api/connections/:connectionId/reconnect` | org `connection:create` (new) | as connect (redirect URL or form) | keeps the row (BR-5) | `ConnectFormRequest`, `ConnectionDto` |
| POST | `/api/connections/:provider/sync` | org `connection:create` (existing) | — | — | existing; kept for GitHub only through the new connect authorization, no sign-in token |
| GET | `/api/connections` | org `connection:read` (existing) | — | list + `health` | `ConnectionDto` + `health: working \| needs_reconnect \| unavailable`, capabilities from installed plugins |
| GET | `/api/connections/:connectionId/boards` | org `connection:read` (new) | — | boards the connection can reach | `BoardDto[]` (new) |
| POST | `/api/projects` | org `project:create` (existing) | `codeConnectionId, repoPath, boardConnectionId, boardPath` | project | `CreateProjectRequest` (changed), `ProjectDto` (+ `boardProvider`, `boardPath`, `boardHealth`, `codeHealth`, `boardLinkRequired`); checks each connection's capability (FR-10) and that both belong to the session org (404 otherwise) |
| GET | `/api/me/linked-accounts` | `user`, own rows only | — | own links grouped by provider `{ provider, accounts: [{ id, login, linkedAt }], neededBy }[]`; `neededBy` = projects in the person's orgs, read per org under `withOrg` and `visibleProjects`, where the person holds `run:create` and has no account linked at the board provider (FR-21) | `LinkedAccountsDto` (new) |
| POST | `/api/me/linked-accounts/:provider/start` | `user` | — | `{ url }` (asks the tool to let the person choose an account when they already have one there) | new |
| GET | `/api/me/linked-accounts/:provider/callback` | outside the route table; state signed and bound to the session user, provider and the browser (nonce cookie, cleared at the callback) | provider callback params | redirect to Profile; account already linked to this person: no-op "already linked to you"; to another person: refused (BR-20) | new |
| DELETE | `/api/me/linked-accounts/:linkedAccountId` | `user`, own row only; another person's row or an unknown id → 404 (no existence leak) | — | 204 | new |
| GET | `/api/auth-methods` | public, allow-listed like `/auth` | — | sign-in methods to show (GitHub + configured OIDC providers), names only | `SignInMethodsDto` (new) |
| — | run DTO | as today | — | — | `RunDto` + `ticketSide`, `changeRequestUrl` |

Webhooks:
- `POST /webhooks/:provider` (existing): deployment-wide secret (GitHub App).
- `POST /webhooks/:provider/:orgId/:connectionId` (new): per-connection secret (GitLab, Jira, Trello, and token/person-way connections of every provider). Agent call: the secret is read by name `org-{orgId}-connection-{connectionId}` from SecretStore, so the signature is checked (constant time) by the plugin's `verifyWebhook` before any database read or write; no secret → 401 (architecture: rule 7).
- An unknown provider (no installed plugin) is refused (FR-8).

Invitations: no change (T5). No new WebSocket or SSE route.

### Third-party libraries

| Library | New or existing | Used for | Approval |
| ------- | --------------- | -------- | -------- |
| zod | existing | SDK and plugin schemas | existing |
| better-auth (`genericOAuth` plugin, inside the existing package) | existing | OIDC sign-in | existing |
| `node:crypto` | existing (Node built-in) | dev-only fake OIDC issuer signing | existing |
| `glab` CLI | new | GitLab runner tool, downloaded by the run pod at start, version pinned, sha256 verified | approved by the human |
| `@agentdesk/plugin-sdk` (`packages/plugin-sdk`) | new workspace package | plugin SDK + test kit | approved by the human |
| `@agentdesk/plugin-github`, `plugin-gitlab`, `plugin-jira`, `plugin-trello`, `plugin-fake` (`plugins/*`) | new workspace packages | built-in provider plugins | approved by the human |

No new third-party library for plugins: they use `fetch` and Zod. Agent call: no email service (architecture: not needed, there is no email/password sign-in, T2).

### Services and integrations

| Service | New or existing | How it is used |
| ------- | --------------- | -------------- |
| GitLab API | new | code, board, identity, OAuth (GitLab plugin) |
| Jira Cloud REST | new | board, identity (Jira plugin) |
| Trello REST | new | board, identity (Trello plugin) |
| Customer OIDC identity providers | new | sign-in, operator-configured for the deployment (T10) |
| GitHub | existing | code, board, identity, App install (GitHub plugin) |
| Temporal | existing | poll and run workflows, unchanged |
| Kubernetes | existing | run Job; gains the `runnerTools` env value |
| SecretStore | existing | connection credentials by name |
| Postgres | existing | schema changes above |
| better-auth | existing | sign-in methods |

### Configuration

| Name | Kind | Added or changed | Where it is set | Default | Used by | Purpose |
| ---- | ---- | ---------------- | --------------- | ------- | ------- | ------- |
| `PROVIDER_PLUGINS` | env var | added | `packages/core` config schema, `.env.example`, Helm chart | `github-code,github-board` | core registry (api, worker) | Which capability plugins run; unknown id refused at boot. |
| `GITLAB_BASE_URL` | env var | added | GitLab plugin config schema merged into `parseConfig`, `.env.example`, chart | `gitlab.com` | GitLab plugin | GitLab instance URL. |
| `GITLAB_CLIENT_ID` | env var | added | GitLab plugin config schema, `.env.example`, chart | none | GitLab plugin | OAuth app for connect/link as a person. |
| `GITLAB_CLIENT_SECRET` | secret | added | GitLab plugin config schema; set from a k8s Secret | none | GitLab plugin | OAuth app secret. |
| Other plugin keys | env var / secret | added | each plugin package's own Zod config (provider-prefixed keys), merged by core into `parseConfig` | per plugin | that plugin | Env is read only through the config schema (architecture.md §7). |
| `AUTH_OIDC_PROVIDERS` | env var | added | api config schema, `.env.example`, chart | none | api auth (`genericOAuth`) | JSON list: id, display name, issuer, client id (T10). |
| OIDC client secrets | secret | added | named k8s Secret referenced from `AUTH_OIDC_PROVIDERS` | none | api auth | Client secret per OIDC provider. |
| `org-{orgId}-connection-{connectionId}` | secret | added | SecretStore | — | plugin host, webhook route | Connection credential and per-connection webhook secret. |

Agent call: `PROVIDER_PLUGINS` plus each plugin package's own Zod config with provider-prefixed keys merged into `parseConfig`, with keys in `.env.example` and the chart (architecture: env is read only through the config schema).
Agent call: the api reads sign-in providers through one `IdentityProviderSource` interface, config-backed now, so a per-org source can be added later without changing sign-in or linked accounts (architecture: T10 "built so per-org config can be added later").
Agent call: a dev-only fake OIDC issuer in the api dev module (`node:crypto` signing, no new library), loaded only when `AUTH_DEV_LOGIN` and not production, for local e2e (architecture, testing: S4 offline).

### Other decisions

Connect and sign-in:
- Every plugin offers a bot way and a person way where its tool supports them (T3, T11, T12): GitHub = App install, pasted token, and as a person (OAuth); GitLab = pasted project/group token and as a person (OAuth); Jira = site URL + email + API token and as a person (Atlassian OAuth); Trello = API key + token and as a person (Trello authorize).
- Repository and board auth is always separate from sign-in: no connect path reads the sign-in token (`ProviderTokens` leaves the connect path).
- Agent call: GitHub App install keeps its deployment-wide webhook; token and person-way connections (every provider) get a webhook the plugin registers with a per-connection secret, with polling as fallback (architecture).
- OIDC identity providers are set by the operator for the deployment (T10), through better-auth `genericOAuth`; sign-in only with `email_verified` true.
- Agent call: better-auth is set so a new sign-in account never links to an existing user by email (architecture, business: FR-20, BR-26).
- Agent call: OIDC sign-in only with `email_verified` true (business: BR-39, the sign-up gate needs a verified email).

Worker (no new workflow; poll and run activities call plugins through the plugin host with the one connection's credential, ADR-0009):
- Agent call: polling of a board-only project polls the board plugin; a mixed project also polls the code plugin's change-request comments (T6), with `poll_cursors` keyed per side (architecture).
- Agent call: intake computes `checkoutRef` with the code plugin; the reply and result comments go to `ticket_side` (board plugin, or code plugin for a change request) (architecture).
- Agent call: `PluginError{reauth}` marks the connection `revoked` (needs reconnect) and fails non-retryably, like poll's `revoked` today (architecture: FR-12).
- Agent call: OAuth credentials are refreshed by the plugin host and written back to SecretStore under a Postgres advisory lock per connection, so api and worker never refresh the same token twice (architecture).
- Agent call: commit identity per BR-44: the commenter's own account when the trigger comment is on the code host; else the owner's only linked account at the code provider; several or none → bot (architecture, business: never guess between two accounts).
- Agent call: the runner reports branches it pushed through the agent status protocol (ADR-0020); the worker asks `code.findChangeRequest(branch)` and stores `runs.change_request_url` (https on the code host only); the GitHub `bin/gh` "Authorized by" line stays as is (architecture: provider-neutral FR-15).
- `RunDto` changes ride the existing run events (ADR-0015); no new SSE stream. Connection health is read on page load.

Runner and Kubernetes:
- Job spec through KubeGateway; the per-run Secret holds only the code workspace token; board credentials never enter the pod (FR-6, ADR-0012). No ticket, comment or repo text in specs or shell (rule 6).
- Agent call (T8): the code plugin declares `runnerTools: [{ name, version, url per arch, sha256, tokenEnv }]` (in-repo plugin code, never request data). The worker passes the list to the Job as one validated env value; the runner entrypoint installs them at fresh start, before the agent, verifying sha256 (same phase as the Claude Code plugins install), behind one generic wrapper that exports `tokenEnv` from the token file (generalises `bin/gh`). GitHub keeps `gh` baked in, with no behaviour change (architecture).
- The GitLab code plugin declares `glab` as its runner tool (T13, approved).

Secrets:
- Connection credentials by name in SecretStore, never in Postgres, logs, events or errors (ADR-0012, rule 5). Link and connect flows drop provider tokens after use. Each plugin's `secretShapes` is added to redaction (FR-13).
- Pre-existing and not changed here: better-auth keeps the GitHub sign-in token in `account`; flagged for the security review.

Test kit:
- Agent call: the test kit is a framework-free checker in `@agentdesk/plugin-sdk/testkit`, run by each plugin package's Vitest suite with an injected fake HTTP transport and its recorded payloads (`plugins/<provider>/test/fixtures/`, T9); `fake` and `fake-board` pass it (architecture: S8).

Failure and observability:
- Unsupported plugin version: operator log, provider absent, its connections `unavailable`.
- Credential refused: connection `needs_reconnect`; intake records an ignored outcome with that reason; runs fail with a clear code (FR-12).
- Unlinked commenter: existing `ignored_owner_unlinked` (FR-19).
- Runner tool download fails or checksum mismatch: the run fails at setup with a fixed failure code (no URL or output in the message).
- Logs carry provider id, connection id and error code only. Per-connection Secret reads are cached within one activity or request only.

Coverage and CI files:
- Agent call: each new package needs coverage floors in `coverage-thresholds.json` / `coverage-baseline.json`; those files are protected and wait for a human (testing.md §10), noted in the PR (architecture).

Sensitive paths: webhooks (new route), connection credentials and refresh, auth (OIDC sign-in, linking, no email merge), `resolve_project` change, migrations, run Job/runner (tools at pod start), intake owner lookup.

Contract stability across phases:
- Phase 3 adds the Jira and Trello plugins with no breaking SDK change (S3). Proof: the GitHub and GitLab plugin packages' test-kit runs stay green with no edit to those packages or their fixtures in the phase-3 change.
- Phase 1 ends with a paper review of the SDK against Jira and Trello, written as a section of the provider-plugin SDK ADR. For each SDK part (manifest, connect ways, webhook verify/parse, polling, ticket refs such as `ABC-12`, comments, author identity and identity link, board listing, connect by token or as a person), it records how Jira and Trello would fill it from their public API docs, and each gap, marked breaking or additive. Gaps that need a breaking change are fixed before phase 1 merges; additive ones can land later. It is reviewed in the phase-1 PR. S3 measures it in phase 3. Agent call: the phase-1 plan has a task that writes this ADR section as a table mapping each Jira and Trello concept to a contract method or field, with the gaps (testing, business).

ADRs needed:
- New ADR "Provider plugin SDK and independent plugin packages" (amends 0005, 0013, 0033, 0039, and the packages table of 0001 / architecture.md).
- New ADR "Sign-in separate from linked accounts and connections" (amends 0008).
- ADR for runner tools installed at pod start (amends the 0019 pattern / 0010).

## UI and Storybook

Screens and components this changes:
- NEW `/o/$org/settings/connections` (route `o.$org.settings.connections.tsx`), screen `OrgConnections`, entry from the org settings side menu "Connections", tab gated by `connection:read` (org scope). Page: title "Connections" and intro, then a "Connected" section (one `ConnectionRow` per connection) and an "Available tools" section (one `ProviderCard` per installed provider, each with a Connect button; a provider that is not installed is never listed there, even when one of its connections shows "Unavailable" under Connected). States: loading (skeleton under the title and intro), empty connected ("No tools connected yet" + "Connect a tool below. Projects pick their repository and board from the tools you connect.", Available tools still shown), error (`RouteStates` "Internal server error" + requestId + Retry), forbidden (no `connection:read` → existing Forbidden "You don't have access" / "Go to projects"), read-only (no `connection:create`: no Connect buttons on the cards, no Reconnect and no row menu on the rows), row health working / needs reconnect (message under the row + Reconnect button) / unavailable (message under the row, no Reconnect), row menu open (one item, "Reconnect"), connecting in flight (the clicked card's button reads "Connecting…", disabled), connect dialog: method choice, declared fields, field errors (message under each field), saving (Cancel disabled, submit "Connecting…" disabled), connect failed (banner at the top of the dialog "Could not connect to {Provider}" + "Check the details and try again." + requestId, fields kept). Phone: each connection is a stacked card with labelled lines "Account", "Tools", "Made with", "Status", the intro is shortened to its first sentence, and the provider cards stack in one column. Agent call: placed after Invitations in `ORG_SETTINGS_ORDER` (members, invitations, connections, audit, general, resources) (ui-ux: keeps people-first order; connections are setup).
- NEW `/profile` (route `profile.tsx`, outside `/o/$org`, like `/invitations`), screen `Profile`, entry from the account menu item "Profile" above "My invitations". Agent call: drawn in the non-org shell like MyInvitations (no org switcher crumb, no org side menu; breadcrumb "Profile") (ui-ux). No per-project page and no new project menu item. Page: title "Profile", a "Linked accounts" section (intro, then one `LinkedAccountGroup` per installed identity-capable provider: provider mark + name as the group heading, one `LinkedAccountRow` per linked account ("@{login}", "Linked {date}", Unlink), then "Link another {Provider} account" with the hint "Sign out of {Provider} first, or pick another account there, to link a different one." when the group has an account, or "Link" when it has none; an empty group shows "Not linked" and "Needed by {project}, {project}" when projects need it) and a "Sign-in methods" section (one `SignInMethodRow` per method: "Added" + Remove, or "Not added" + Add). States: loading (skeleton), error (`RouteStates` "Internal server error" + requestId + Retry), empty (no installed provider with identity: "Nothing to link yet" + "None of the tools connected in your organizations needs a linked account."; the Sign-in methods section still shows), group not linked (+ Needed by), group with one account, group with several accounts, linking in flight (the clicked button, "Link" or "Link another {Provider} account", reads "Linking…", disabled; other buttons stay usable), link refused by another person (banner "That {Provider} account is already linked to another Agent Desk user.", rows unchanged), link refused as already yours (banner "@{login} is already linked to you.", rows unchanged), link succeeded (live banner "Linked @{login}", new row added), unlink confirm (dialog "Unlink @{login}?", Cancel / Unlink), unlink in flight (both dialog buttons disabled, "Unlinking…"), unlink failed (banner inside the dialog "Could not unlink {Provider}" + requestId, dialog stays open, the row stays), provider unavailable (the group heading shows "Unavailable", its rows keep Unlink, no Link button, message "{Provider} is unavailable on this deployment. You can still unlink an account, but you cannot link one until it is back."; Agent call: Unlink still allowed so a person can clean up (ui-ux)). Unlinking the last account at a provider turns the group "Not linked" and brings back "Needed by" and the project banner. Sign-in methods section: added, not added, last method (Remove disabled, hint "You need at least one way to sign in."), adding (the clicked button reads "Adding…", disabled), remove failed (banner "Could not remove {method}" + requestId, row stays "Added"). Account menu: name and email at the top, then "Profile", "My invitations", "Logout". Phone: single column, row actions drop under the handle.
- CHANGED `/o/$org/projects/new/$step` step 1 (`Setup1`): picks a code connection + repository and a board connection + board. States: no code connection, no board connection, connection needs reconnect, repo list loading/empty/error, board list loading/empty/error, field errors. Layout: "Project name"; a "Repository" group with a "Connection" picker (connections that offer code, shown "{Provider} · {account}") above the repository list (name + "Private, updated {when}"); a "Board" group with a "Connection" picker (connections that offer board) above the board list (board key + "{name}, {n} open tickets"); the trigger choice "How Agent Desk hears about new comments on the board" (Webhook / Polling, only the modes the board plugin declares); Continue; a side panel "Connections in use" (Repository "{Provider}, {account}", Board "{Provider}, {account}"). State details: repo list empty "No repositories on this connection. Change which repositories {Provider} shares, then come back."; board list empty "No boards on this connection."; list error "Could not load repositories" / "Could not load boards" + requestId + Retry; list loading is a skeleton inside the group; field errors "Pick a repository." / "Pick a board." under the lists; needs reconnect is an inline warning in the group ("Needs reconnect" + the needs-reconnect message + "Open Connections"); no board connection "No connected tool offers a board." + "Open Connections"; no connection at all replaces both groups with one "Repository and board" group: "No tools connected yet" + "Connect a tool to pick a repository and a board." + "Open Connections" (`connection:create`) or "Ask an admin of {org} to connect a tool." (others). Continue is disabled in every empty, error, needs-reconnect and no-connection state. Agent call: stays one step ("Connect a repository and a board", Step 1 of 5; the setup boards' older "Step 1 of 4" rail is fixed in the Storybook work), and the board defaults to the same connection when it offers board (ui-ux: keeps step count, boards and e2e for GitHub, G7). The "Reconnect GitHub" banner (login token expired) is removed: repo lookup uses the connection, so its failure shows as the connection's "Needs reconnect" with an "Open Connections" action. Setup1 no longer installs the GitHub App inline; connecting happens on Connections (link out and back).
- CHANGED `/sign-in` (`SignIn`): provider-neutral copy; "Sign in with GitHub" plus one button per configured OIDC provider, label "Sign in with {name}" (name from config, monogram mark, no logo upload). States: default (GitHub only), several methods (buttons side by side), signing in (the clicked button reads "Signing in…"), error (banner "Sign-in failed" + requestId above the buttons), no invitation (existing), email already used (banner above the buttons). With several methods the page reads "Hand tickets to Claude Code, and watch every run live.", "Comment a command on a ticket. …" and "We read your name and email from the account you choose. Nothing else."
- CHANGED Desk Agent "GitHub" tab → generic `ConnectionPanel`. Agent call: tab label "Repository and board" (ui-ux). The project side menu item and breadcrumb read "Repository and board". Panel: intro "Where commands come from, and where agents write."; a "Repository" block ("Where agents write code.": Connection "{Provider}, {account}", Status, Repository, Default branch) and a "Board" block ("Where commands come from.": Connection, Status, Board, Trigger mode Webhook / Polling, last event line). States: both working, board needs reconnect (Status "Needs reconnect"), board unavailable (Status "Unavailable").
- CHANGED project runs page / side menu: unlinked-provider banner, connection needs reconnect, provider unavailable; `RepoBlock` adds a board line with health per side. Removing only one capability plugin marks only that side unavailable. Side menu: under the existing "Repository" block a "Board" block reads "{Provider} · {account} / {board}" with its health ("Connected", "Needs reconnect" or "Unavailable"). Project banners above the runs: needs reconnect ("Needs reconnect" + the needs-reconnect message + "Open Connections"), provider unavailable ("{Provider} is unavailable" + the unavailable message), unlinked provider ("Link your {Provider} account" + the not-linked message + "Link", which goes to `/profile`; decided by the human: "Link" as on the approved board, not "Open profile").
- CHANGED run detail: board ≠ code host shows two refs; change request not yet opened shows the ticket ref only. Mixed example: header "/code-build on ACME-142 opened !48", actions "Open in Jira" and "Open in GitLab" (one per ref).
- CHANGED Runs list: a run started from a change request with no known ticket shows as its own group (today's "PR only" row, `RunsPagedLinkedPrOnly`); a ticket run with a change request shows the ticket head + change ref on the code host.
- CHANGED Projects list, setup ready, projects empty, Runs/Problems copy: provider names from plugin data (FR-3).
- New components (each with a story): `ConnectionRow` (provider mark, account name, capability chips, health badge, how it was made "{method label}" and, for a person, "as {login}", "Connected by {name}", row menu), `ProviderCard` (mark, name, capability chips, Connect button), `ConnectDialog` (method choice, then redirect or declared fields: text, url, secret; states: field errors, saving, form error; secret never shown again), `SignInMethodRow` (method name, Added/Add, Remove), `LinkedAccountGroup` (provider mark + name, list of `LinkedAccountRow`, "Link another {Provider} account" button or "Link" when empty, "Needed by {project}, {project}" when empty; stories Empty, One, Several, NeededBy, Linking, Unavailable), `LinkedAccountRow` (one account: "@{login}", "Linked {date}", Unlink; "Needed by" lives on the group), `CapabilityChips` (code / board).
- Changed components (story update): `TicketRef` (provider id shown verbatim, kind stays issue|pr, keeps PR state colour), `TicketSummary` / `RunRow` ("Open in {Provider}"), `RepoBlock` (board line + health per side), `ProjectRow` (repo + board with marks), `ProviderMark` (accepts plugin-declared logo data), `AccountMenu` (Profile item; shows name or email when there is no login), `Setup1`, `SignIn`, `GitHubPanel` → `ConnectionPanel`.
- Invitation screens: no new route and no UI change (existing project-admin invite in Desk Members and org Invitations; `InviteDialog` role filter = FR-26, T5).
- Reused: `SettingsSection`, `EmptyState`, `RouteStates`, `Banner`, `StatusBadge`, `Dialog`, `Field`/`TextInput`/`SecretField`, `ProviderMark`, `RadioCard`, `Select`, `useRowMenu`, `RepoBlock`.
- Agent call (T8): the UI groups by provider; a provider card shows chips for the capabilities its installed plugins offer (GitHub: Code + Board); repo/board pickers filter connections by capability (ui-ux).
- Agent call (T11/T12): `ConnectDialog` always starts with the method choice (a `RadioCard` per declared method, plugin label + one-line description) when there are two or more methods; one method skips the choice (ui-ux).
- Agent call (T15): the accessible name of `TicketRef` adds the kind word, "Ticket {id}" or "{changeRequestLabel} {id}" (plugin manifest), so the visible text is only the provider id; GitHub's "PR #148" long form becomes "#148" with the PR glyph in the copy pass (ui-ux).
- Agent call: the plugin logo is path data (viewBox + paths) painted by `ProviderMark` in currentColor with a monogram fallback, never plugin-supplied markup (ui-ux: XSS) and no new colors.

User flows:
- J1 connect: Settings > Connections > Available tools card > Connect > method choice (when 2+) > redirect to the provider and back, or form of declared fields > Save > row appears "Working".
- Reconnect: row "Needs reconnect" > Reconnect > same connect steps > row "Working".
- J1 project: Projects > New project > step 1: pick code connection > repo list > board connection (default: the same, if it offers board) > board list > trigger mode (only modes the board plugin declares) > Continue. No code/board connection: empty state with "Open Connections" (`connection:create`) or "Ask an admin of {org} to connect a tool" (others).
- J2/J3 link first: Account menu > Profile > provider group "Not linked" > Link > provider proof (redirect) > back to Profile, the group shows one row "@{login}", live banner "Linked @{login}".
- Link another: Profile > provider group > "Link another {Provider} account" > provider proof > back, a new row is added. Agent call: the provider's sign-in may reuse the account already signed in there, so the hint under the button says "Sign out of {Provider} first, or pick another account there, to link a different one." (ui-ux: no product control over the provider's session).
- Same account again: refused "@{login} is already linked to you.", rows unchanged. Linked to another person: refused "That {Provider} account is already linked to another Agent Desk user." (BR-20).
- Unlink one: row > Unlink > confirm > row removed; the other rows keep working (BR-22).
- FR-21: project page with an unlinked provider (person holds `run:create`) > banner "Link your {Provider} account" > Profile. In a mixed project the notice covers every unlinked provider among the project's board and code providers.
- Run from a non-host board (FR-15): run detail shows the ticket (board link) and the pull/merge request (code host link) as two refs.
- Plugin removed (FR-8): connection row and project show "Unavailable"; project banner; nothing deleted.
- Sign-in: SignIn > GitHub or an OIDC button > provider > back signed in. Email already used by another account: refusal banner. No invitation: existing refusal.
- Sign-in methods: Profile > Sign-in methods > Add > provider > back, row Added. Remove > confirm > removed; for the last one Remove is disabled.
- Redirect return focuses the page heading and announces the result in a live `Banner`.

Copy (Agent call: decided by ui-ux in the existing board style, short sentences, plain words, provider name from data):
- Tab/page "Connections"; intro "Tools this organization works with. A project picks one repository and one board from them."
- Sections "Connected", "Available tools". Chips "Code", "Board". Health "Working", "Needs reconnect", "Unavailable".
- Buttons "Connect", "Reconnect", "Link", "Unlink", "Open Connections".
- Unavailable: "{Provider} is not installed on this deployment. Its projects keep their history; runs cannot start until an operator adds it back."
- Needs reconnect: "{Provider} no longer accepts this connection. Reconnect it to keep runs starting."
- No connection (non-admin): "Ask an admin of {org} to connect a tool".
- Profile: title "Profile"; section "Linked accounts", intro "Link your accounts at the tools your projects use, so a command you comment starts a run as you. You can link more than one account per tool."; buttons "Link" (first account) and "Link another {Provider} account"; hint "Sign out of {Provider} first, or pick another account there, to link a different one."; refused (own) "@{login} is already linked to you."; linked "Linked @{login}".
- Not linked: "Link your {Provider} account to start runs from the {project} board." (project banner); "Needed by {project}" (profile group, only when no account is linked at that provider).
- Link refused: "That {Provider} account is already linked to another Agent Desk user."
- Unlink confirm: "Unlink @{login}? Commands you comment as @{login} on {Provider} stop starting runs. Your other {Provider} accounts keep working."
- Last sign-in method hint: "You need at least one way to sign in."
- Email already used on sign-in: "This email already has an Agent Desk account. Sign in the way you did before, then add this method from your profile."
- Connect dialog: title "Connect {Provider}"; method choice "How should Agent Desk connect?" (e.g. GitHub: "Install the GitHub App" / "Agent Desk acts as an app on the repositories you choose. Best for teams." and "Use a personal access token" / "Agent Desk acts as you. Comments and pull requests show your login."), buttons "Cancel", "Continue"; declared fields (e.g. Jira: "Site URL", "Email", "API token"), secret hint "Stored encrypted. It is never shown again.", buttons "Cancel", "Connect"; field errors "Enter a full URL, like {example}.", "Enter an email address.", "Enter the {field label}."; failure "Could not connect to {Provider}" / "Check the details and try again."
- Empty Connections: "No tools connected yet" / "Connect a tool below. Projects pick their repository and board from the tools you connect." Empty Profile: "Nothing to link yet" / "None of the tools connected in your organizations needs a linked account."
- Profile unavailable provider: "{Provider} is unavailable on this deployment. You can still unlink an account, but you cannot link one until it is back."
- Pending labels "Connecting…", "Linking…", "Unlinking…", "Adding…", "Signing in…". Failures "Could not unlink {Provider}", "Could not remove {method}", "Sign-in failed", each with the requestId.
- Setup1 title "Connect a repository and a board", intro "Pick where the code lives and where tickets come from. Tools are connected on the Connections page.", step rail "Connect repository and board"; groups "Repository", "Board", each with a "Connection" picker; trigger "How Agent Desk hears about new comments on the board" with hint "Only the modes the board's tool offers are listed. Webhook is near-instant; polling works without a public URL."; side panel "Connections in use" with "A project picks one repository and one board. The board can be on a different tool than the repository."; no "Same as the repository" option: the default selection is the same connection.
- Project banners: "{Provider} is unavailable" (title of the unavailable banner), "Link your {Provider} account" (title of the unlinked banner, action "Link").
- Desk tab "Repository and board". Sign-in buttons "Sign in with GitHub", "Sign in with {name}". Run "Open in {Provider}".
- All existing "GitHub" strings become "{Provider}" templates; GitHub projects read exactly as today. The copy change lands in its own copy-pass PR (frontend.md §8).

Visual, data, forms, roles, accessibility, layout:
- Tokens only; StatusTone ok (working) / warn (needs reconnect) / off (unavailable) (frontend.md §5). Closest boards: OrgInvitations/OrgMembers (Connections), MyInvitations (Profile), Setup1, RunsSideMenuRepo* (side menu), DeskAgentGitHub (Desk tab), RunSucceeded (run refs).
- Data: `features/connections/queries.ts` lists providers and org connections (key `['org', slug, 'connections']`); connect/reconnect invalidates the list; no optimistic add. Agent call: linked accounts use key `['session', 'linkedAccounts']`, session-scoped like `['session']`, not org (ui-ux); it returns `{ provider, accounts: [{ id, login, linkedAt }], neededBy }[]`; link return and unlink invalidate it and the projects' FR-21 notice queries. Agent call: no optimistic updates; unlink removes the row only after the server answers (ui-ux: the server decides refusals). Setup1 queries repos and boards per connection, invalidated on connection change. Connection health refetches on focus (frontend.md §3). No secret cached.
- Forms (frontend.md §11): `ConnectDialog` validated by the contracts request schema built from the plugin's declared fields; errors from `fieldErrorsFromProblem`; input kept on failure except secret fields, which start empty (password inputs). Setup1 keeps its form behaviour plus a board field error.
- Roles (UI hiding only; the API is the authority): Connections tab hidden without `connection:read` (org scope); Connect/Reconnect hidden without `connection:create`; setup step 1 needs `project:create` (unchanged), "Open Connections" only with `connection:create`; Profile for every signed-in person, own accounts only; FR-21 banner only for people with `run:create` in that project; invite unchanged.
- Accessibility (frontend.md §10): real buttons/links; `ConnectDialog` traps focus and returns it to the opener; each linked-account group is a section with the provider name as heading and its rows are a list; Unlink buttons are named "Unlink @{login} ({Provider})"; the Unlink confirm traps focus and returns it to the next row's Unlink, or the group's Link button when the row is gone; health = badge glyph + text; provider mark has its text name beside it; row menus via `useRowMenu` keyboard; capability chips are text, not color.
- Layout: Connections rows collapse to stacked cards at phone width (like OrgMembers phone); the available-tools grid wraps 3 → 1 columns; Profile is single column with max width like MyInvitations, row actions drop under the handle at phone width, and long account lists grow the page (no inner scroll); Setup1 repo and board lists scroll inside their groups as today.
- Phases: phase 1 = Connections page, connect dialog, Setup1 repo/board split, provider-neutral copy pass, `TicketRef` ref text, `RepoBlock` board line, Desk "Repository and board" tab, unavailable/needs-reconnect states; phase 2 = SignIn methods, Profile, FR-21 notice, AccountMenu Profile item; phase 3 = Jira/Trello fixtures and stories, mixed run refs, mixed Runs grouping; phase 4 = no new screen, stories and e2e re-checked.

Stories: `components/` ConnectionRow, ProviderCard, ConnectDialog, LinkedAccountGroup, LinkedAccountRow, SignInMethodRow, CapabilityChips (new); TicketRef, TicketSummary, RunRow, RepoBlock, ProjectRow, ProviderMark, AccountMenu (updated). `screens/` new `connections.stories.tsx` (OrgConnections states) and `profile.stories.tsx` (Default: GitHub with two accounts, GitLab not linked + Needed by, Jira one; Loading, Error, Empty, LinkRefusedOther, LinkRefusedOwn, UnlinkConfirm, UnlinkFailed, Unavailable, Phone); updated `setup.stories` (Setup1 mixed, no connection), `entry.stories` (SignIn with OIDC buttons, email-used error), `runs.stories` (side menu board line, unlinked banner, unavailable), `runDetail.stories` (two refs), `desk.stories` (ConnectionPanel). Fixtures in `@/mocks`: providers (github, gitlab, jira, trello, fake, fake-board), connections with each health, boards, linked accounts (two GitHub accounts for one person), sign-in methods, a run with board ref + change-request ref.

Prototype: approved by the human; boards in `design/prototype/project/`: OrgConnections, OrgConnectionsLoading, OrgConnectionsEmpty, OrgConnectionsError, OrgConnectionsForbidden, OrgConnectionsReadOnly, OrgConnectionsNeedsReconnect, OrgConnectionsUnavailable, OrgConnectionsRowMenu, OrgConnectionsConnecting, OrgConnectionsConnectMethod, OrgConnectionsConnectFields, OrgConnectionsConnectFieldErrors, OrgConnectionsConnectSaving, OrgConnectionsConnectFormError, OrgConnectionsPhone, Profile, ProfileLoading, ProfileError, ProfileEmpty, ProfileLinking, ProfileLinkAnother, ProfileLinkRefused, ProfileLinkRefusedOwn, ProfileUnavailable, ProfileUnlinkConfirm, ProfileUnlinking, ProfileUnlinkFailed, ProfileLastMethod, ProfileMethodAdding, ProfileMethodRemoveFailed, ProfileAccountMenu, ProfilePhone, Setup1Mixed, Setup1SameConnection, Setup1NoConnection, Setup1NoConnectionMember, Setup1NoBoardConnection, Setup1NeedsReconnect, Setup1RepoLoading, Setup1RepoEmpty, Setup1RepoError, Setup1BoardLoading, Setup1BoardEmpty, Setup1BoardError, Setup1FieldErrors, SignInMethods, SignInSigningIn, SignInError, SignInEmailUsed, RunsSideMenuBoard, RunsSideMenuBoardReconnect, RunsSideMenuBoardUnavailable, RunsConnectionNeedsReconnect, RunsProviderUnavailable, RunsUnlinkedBanner, DeskAgentConnection, DeskAgentConnectionNeedsReconnect, DeskAgentConnectionUnavailable, RunSucceededMixed (60 boards, `.dc.html`). The Profile boards show several accounts per provider outside the org shell. Fixed in the Storybook work, not in the boards: the Setup1 boards' step rail ("Step 1 of 5") and OrgConnectionsUnavailable, which must not list the uninstalled Trello under "Available tools".

**Blocker: Storybook first.** Before any task that implements this UI in `apps/web/src/{app,features}` or wires it to data starts, the related Storybook stories are added or updated and reviewed: every changed or new `ds/`, `components/` and `screens/` piece has a story for each state above (default, loading, empty, error, and the others this spec names), fed from `@/mocks` fixtures. No UI implementation work begins until that is done.

## Testing

Confirmed by the human at planning time.

Proof of the real tools is fake plugins in local e2e plus recorded data per plugin, with no live check (T9). Every BR has an e2e, mock when the web alone proves it, local when it crosses the API, worker or fake pod.
Agent call: local e2e uses fake plugins mirroring T8's split: `fake` repo plugin + `fake` board plugin (one connection, standing for GitHub/GitLab same-tool projects) and a board-only fake provider `fake-board` (form connect with a secret field, key-style refs `FB-12` stored and shown as given (T15), webhook + polling) standing for Jira/Trello. The `fake` plugin offers every connect way (app-style redirect, pasted token, as a person) so BR-37/BR-41 run offline. A mixed project = fake repo + fake-board board (testing: the only way to drive cross-tool loops offline).

| Rule | Behaviour | Layer | Where the test lives | E2E env |
| ---- | --------- | ----- | -------------------- | ------- |
| BR-1 | Connections lists exactly the plugins in the stack's `PROVIDER_PLUGINS` with capability chips | e2e | `apps/web/e2e/local/` | local |
| BR-2 | Connect `fake` (redirect) and `fake-board` (form with secret) → rows Working | e2e | `apps/web/e2e/local/` | local |
| BR-3 | Member, viewer, project admin see no Connections tab and get 403 from the API; org B admin gets 404 for org A's connection | e2e + API int | `apps/web/e2e/local/`, `apps/api/test/*.int.test.ts` | local |
| BR-4 | Dev route revokes a fake connection → Needs reconnect; project shows it cannot start runs; a comment starts nothing | e2e | `apps/web/e2e/local/` | local |
| BR-5 | Reconnect → Working; next comment starts a run | e2e | `apps/web/e2e/local/` | local |
| BR-6 | Two-phase: phase 1 makes a fake-board project; restart without `fake-board` in `PROVIDER_PLUGINS`; phase 2 (gated `E2E_REQUIRE_PLUGIN_REMOVED=1`) sees Unavailable and the project's runs still listed; screen states also mock | e2e | `apps/web/e2e/local/` (pattern `resources-over-allocated.spec.ts`) | local |
| BR-7 | Pickers list only code-capable / board-capable connections, both required; server-side capability check in API int | e2e + API int | `apps/web/e2e/mock/`, `apps/api/test/` | mock |
| BR-8 | Create fake repo + fake-board board project; both shown | e2e | `apps/web/e2e/local/` | local |
| BR-9 | Same-connection fake project through the setup wizard (extends `helpers.ts` setup) | e2e | `apps/web/e2e/local/` | local |
| BR-10 | A board plugin declaring polling only preselects polling, no webhook option | e2e | `apps/web/e2e/mock/` | mock |
| BR-11 | After saving the fake-board secret, the reopened dialog shows an empty secret, `GET /api/connections` has no secret, a run's pod log has no secret value | e2e | `apps/web/e2e/local/` | local |
| BR-12 | J2 on a mixed project: comment on a fake-board ticket by a linked member → run works in the fake repo → result posted on the fake-board ticket (`/dev/fake/posted`) | e2e | `apps/web/e2e/local/` | local |
| BR-13 | Unlinked author → no run, nothing posted | e2e | `apps/web/e2e/local/` (pattern `rbac-triggers.spec.ts`) | local |
| BR-14 | Linked viewer, and admin of another project → no run | e2e | `apps/web/e2e/local/` | local |
| BR-15 | Fake board comment marked untrusted (fake plugin trust flag) → no run even when linked; Jira/Trello trust-all proven by their test-kit cases | e2e + unit | `apps/web/e2e/local/`, `plugins/{jira,trello}/test/` | local |
| BR-16 | Same comment delivered by webhook twice and by poll → one run | e2e + core int | `apps/web/e2e/local/`, `packages/core/test/intake.int.test.ts` | local |
| BR-17 | Run page of a mixed-project run links the fake-board ticket and the fake repo change request | e2e | `apps/web/e2e/local/` | local |
| BR-18 | Profile shows sign-in methods and, per identity-capable provider, every linked account with Unlink plus a Link or "Link another" action | e2e | `apps/web/e2e/local/` | local |
| BR-19 | Link fake-board account #1, then "Link another" with account #2 via the fake identity redirect → both listed under fake-board with their names | e2e | `apps/web/e2e/local/` | local |
| BR-20 | Second user links fake-board account #1 → refused, no name shown; `linked_accounts` constraints in db int (two accounts for one person ok, one account for two people refused, re-link of the same account by the same person adds no row) | e2e + db int | `apps/web/e2e/local/`, `packages/db/test/` | local |
| BR-21 | A provider with one linked account offers "Link another" next to that account's Unlink; linking the same account again → "already linked to you", no new row (API int and story only: the web alone does not prove the refusal and the API int does) | e2e + API int + story | `apps/web/e2e/mock/`, `apps/api/test/*.int.test.ts`, Profile stories | mock |
| BR-22 | Unlink account #1 → a comment from #1 starts no run, a comment from #2 still starts one, the earlier run keeps its owner | e2e | `apps/web/e2e/local/` | local |
| BR-23 | Removing the last sign-in method is refused with the message | e2e | `apps/web/e2e/local/` | local |
| BR-24 | Member with `run:create`, no fake-board account linked → banner on project and Profile; viewer sees none; once one account is linked the notice is gone | e2e | `apps/web/e2e/local/` | local |
| BR-25 | Sign in through the fake OIDC issuer configured as an operator IdP with an invited email → one identity, accept invitation | e2e + API int | `apps/web/e2e/local/`, `apps/api/test/auth.int.test.ts` | local |
| BR-26 | Fake OIDC sign-in whose email matches an existing user → refused, no second user | e2e + API int | `apps/web/e2e/local/`, `apps/api/test/auth.int.test.ts` | local |
| BR-27 | Existing GitHub account becomes sign-in method + linked account; GitHub sign-in still works | db int + API int | `packages/db/test/migrate.int.test.ts`, `apps/api/test/auth.int.test.ts` (loopback GitHub OAuth stub) | — |
| BR-28 | Existing `run.spec.ts` / `e2e-local.ts` scenarios run unchanged on a same-connection fake project; pre-change rows by db migration int + core intake int on migrated rows | e2e + db int + core int | `apps/web/e2e/local/`, `packages/db/test/migrate.int.test.ts`, `packages/core/test/intake.int.test.ts` | local |
| BR-29 | One person in two orgs starts runs in both without signing out; neither org's pages show the other's runs or connections | e2e | `apps/web/e2e/local/` (pattern `org-switch.spec.ts`) | local |
| BR-30 | Project admin invites into own projects only, roles admin/member/viewer | e2e (exists) | `apps/web/e2e/local/rbac-project-admin-invitations.spec.ts` (re-run if touched) | local |
| BR-31 | Granting a higher role or outside scope → 403 | e2e (exists) | `apps/web/e2e/local/rbac-invitations.spec.ts`, `rbac-denials.spec.ts` | local |
| BR-32 | Project admin invites an outside email; on accept they see only that project | e2e (exists) | `apps/web/e2e/local/rbac-project-admin-invitations.spec.ts` | local |
| BR-33 | Invitation and membership events audited at their level | e2e (exists) | `apps/web/e2e/local/org-audit.spec.ts`, `rbac-project-admin-audit.spec.ts` (re-run only) | local |
| BR-34 | Comment on the fake repo's change request in the mixed project starts a run; result posted on that change request (`runs.ticket_side = code`) | e2e | `apps/web/e2e/local/` | local |
| BR-35 | Comment on a fake repo issue in a mixed project → no run, nothing posted | e2e | `apps/web/e2e/local/` | local |
| BR-36 | Person unlinked on both fake and fake-board sees a notice naming both | e2e | `apps/web/e2e/local/` | local |
| BR-37 | Connect `fake` by pasted token and by "as a person" redirect; each row shows the way and, for a person, as whom | e2e | `apps/web/e2e/local/` | local |
| BR-38 | A dev-login user (never signed in with `fake`) connects the fake repo; GitHub App callback runs its own user authorization with no sign-in token read (API int with a loopback GitHub stub) | e2e + API int | `apps/web/e2e/local/`, `apps/api/test/` | local |
| BR-39 | Fake OIDC issuer returns `email_verified=false` for a chosen e2e user → sign-in refused, no user row | e2e | `apps/web/e2e/local/` | local |
| BR-40 | Sign-in page shows "Sign in with GitHub" plus the fake OIDC provider under the operator-given name from `AUTH_OIDC_PROVIDERS`; zero and several providers in mock | e2e | `apps/web/e2e/local/`, `apps/web/e2e/mock/` | local |
| BR-41 | Connection made as a person; dev route revokes that person's fake access → Needs reconnect, a comment starts nothing | e2e | `apps/web/e2e/local/` | local |
| BR-42 | Ticket and change-request ids shown exactly as the provider gives them with "Open in {provider name}": web route test + stories; local e2e checks a fake-board ticket `FB-12` and a GitHub-style `#N` ref | e2e + component/story | `apps/web/e2e/local/`, `*.route.test.tsx`, `TicketRef` / `TicketSummary` / `RunRow` stories | local |
| BR-43 | One user with fake accounts #1 and #2 linked: a comment from #1 in project P1 and one from #2 in project P2 (both with `run:create`) each start a run owned by that user; owner lookup with several accounts per person in core int | e2e + core int | `apps/web/e2e/local/`, `packages/core/test/intake.int.test.ts`, `packages/core/test/access/run-owner.int.test.ts` | local |
| BR-44 | Commit author: code-host comment → commenter's account; board comment + one code account → that account; none → bot; several → bot; job-spec unit asserts the author env the runner gets | unit | `packages/core/test/run-author.test.ts`, `packages/core/test/kube/job-spec.test.ts` | — |
| — | N14 (S3) phase 3 adds Jira and Trello without a breaking contract change: GitHub and GitLab plugin packages' test-kit runs (`contract.test.ts` and fixture tests) stay green with no change to those packages, their `test/` folders or fixtures | unit (test kit) | `plugins/github/test/`, `plugins/gitlab/test/` | — |
| — | N1 plugin of an unsupported contract version refused at boot (FR-7) | unit | `packages/core/test/providers/` | — |
| — | N2 plugin gets only its own connection's credential; cannot import db/SecretStore (FR-6) | unit + lint fixture | `packages/core/test/providers/`, ESLint fixture | — |
| — | N3 test kit passes for every plugin incl. fake (FR-5, S3, S8) | unit | `plugins/<provider>/test/contract.test.ts` | — |
| — | N4 / N12 `PROVIDER_PLUGINS` selects plugins; absent package not loaded; unknown id refused | unit | `packages/core/test/providers/` | — |
| — | N5 plugin-declared runner tools land in the job spec, never interpolating untrusted text; entrypoint installs with sha256 check | unit + runner test | `packages/core/test/kube/job-spec.test.ts`, `images/runner/test/` | — |
| — | N6 each plugin's token shapes redacted in run output (FR-13) | unit | `packages/core/test/redact.test.ts`, test kit case | — |
| — | N7 migration backfills linked accounts and `board_path` on existing GitHub data (FR-22, G7) | db int | `packages/db/test/migrate.int.test.ts` | — |
| — | N8 `resolve_project` matches the right connection per side | db int | `packages/db/test/functions.int.test.ts` | — |
| — | N9 `reauth` plugin error marks the connection revoked and fails non-retryably (FR-12) | worker unit | `apps/worker/test/` | — |
| — | N11 each plugin package depends only on the SDK package | script test | `scripts/` boundary check, `pnpm test:scripts` | — |
| — | N13 each plugin package builds and tests on its own | package suite | `pnpm --filter <plugin pkg> test` | — |
| — | Each plugin's HTTP behaviour (connect token/OAuth, webhook verify/parse, poll, comment, boards/repos list, change-request states, token mint) | unit | `plugins/<provider>/test/` with `test/fixtures/` | — |
| — | Routes (providers, connections form/redirect, boards, projects create, me/linked-accounts, per-connection webhooks) with `expectContract` and the full access matrix | API int | `apps/api/test/*.int.test.ts` | — |
| — | Web route tests and stories for every new/changed component and state; MSW fixtures parsed by contracts schemas | component/story | `*.route.test.tsx`, stories, `mocks/msw/contract.test.ts` | — |

Role-based e2e (AGENTS.md): BR-3, BR-14 and BR-24 cover a lower role.

Invitations (phase 4): no new route, permission or schema change (T5), so no new invitation tests; the existing invitation specs (BR-30..BR-33) are re-run only.

### Not provable by e2e

- BR-27: the built-in GitHub sign-in needs real GitHub OAuth, and a stack cannot be seeded with pre-migration rows. Proven by the db migration int (N7: the GitHub account becomes a sign-in method and a linked account) and the API auth int with GitHub's OAuth endpoints answered by a loopback stub.
- BR-28 (pre-change data part): same reason. Proven by the db migration int and a core intake int on migrated rows resolving and starting a run.
- N5 (runner tools including the approved `glab`, T13): the fake pod installs and runs no CLI. Proven by the job-spec unit (validated `runnerTools` env), an entrypoint test installing a tool from a local fixture file with sha256 check (bad hash refused), and a stub `glab` wrapper test in `images/runner/test` like the stub `gh`.
- The phase-1 paper review of the contract against Jira and Trello is a section inside the provider-plugin SDK ADR, not a test; it is checked in the phase-1 PR review and measured by N14 (S3) in phase 3.
- BR-44: the fake pod makes no real commit identity a person could see. Proven by the run-author unit (all four cases) plus a job-spec unit asserting the author env the runner gets.
- N1, N2, N3, N4, N6..N9, N11..N14: internal, with no user-visible flow beyond the BRs above; proven at the unit/int layers in the table.

### Fakes and fixtures

Existing: FakeStore + fake adapters (moving into `plugins/fake`), FakeKubeGateway, FakeTemporalClient, MemorySecretStore, MSW, injected fetch (`RegistryOptions.fetch`). Existing `packages/core/test/fixtures/github/*` move to the GitHub plugin package unchanged.

New:
- Fake plugins split into `fake` repo / `fake` board plugins plus the `fake-board` board-only provider. Agent call: `fake` and `fake-board` are plugin packages too, written only from the SDK + test kit, which is how S8 is proven and how the local e2e exercises a package-built plugin; the api dev routes (`/dev/fake/*`) talk to the fake package's store through its public exports only (testing).
- Fake identity link flow for fake providers (dev-only redirect + callback). The dev authorize page hands out more than one distinct fake account for one Agent Desk user, chosen by a query parameter (BR-19, BR-22, BR-43). No new dependency.
- Fake OIDC issuer in the api dev module (discovery, JWKS, authorize, token), signing with `node:crypto`, switching `email_verified` true/false per e2e user (BR-39). Agent call: in-repo, no mock-IdP image or JOSE library, since either would be a new dependency; loaded only when `AUTH_DEV_LOGIN` and not production, like `/dev/fake` (testing). Operator config only (T10); no per-org issuer tests.
- Dev route to revoke / restore a fake connection credential (BR-4, BR-5, BR-41).
- Loopback stub for GitHub OAuth endpoints in the API auth int (sign-in) and connections int (App callback user authorization, BR-38).
- Runner tool fixture: a small local file + its sha256; no download in tests.
- Recorded payloads for GitLab (repo, board), Jira (board), Trello (board). Agent call: with no live accounts (T9), fixtures are built from each provider's published API reference examples, scrubbed, and each file names its doc source in a sibling README; real recordings are swapped in when someone captures them (testing).
- `apps/web/src/mocks/dto/`: providers (github repo/board, gitlab repo/board, jira, trello, fake, fake-board), connections in each health state, boards, linked accounts (two accounts on one provider, one on another, and one provider with none plus `neededBy`), sign-in methods, run with board ref + change-request ref; parsed by contracts schemas; shared by stories, route tests and mock e2e.
- Local e2e helpers (`apps/web/e2e/local/helpers.ts`): install fake / fake-board connections, `linkFakeAccount(provider, accountNo)` and `unlinkFakeAccount(linkedAccountId)`, post fake-board tickets and comments, revoke a connection; `e2e-<rand>` handles and the existing stack lock.
- Backend factories through real paths (`withOrg` inserts) for connections with capabilities, projects with board path, linked accounts.

Determinism: injected Clock for invitation expiry, token expiry and poll cursors; fake OIDC tokens issued with a long validity so better-auth's real clock cannot flake; fixed fixtures; provider/connection lists sorted before asserting, and Profile lists sorted by provider then login; no sleeps (`findBy*` / `expect.poll`); the two-phase spec is gated by an env var so a plain run skips it rather than passing falsely.

Worker and time: polling for board-only providers tested for back-off and retry in the time-skipping env (`apps/worker/test/poll*.test.ts` pattern); replay test for any workflow code change; OAuth token refresh in plugin-host tests with an injected Clock (expired refresh → needs reconnect, BR-41); refresh under the per-connection advisory lock as an int test (real Postgres) with two concurrent refreshes against a gated fake transport → one refresh call, both callers get the new token; duplicate delivery / webhook + poll → one run (core intake int).

Migrations: one migration per phase, each with a migration int test that seeds today's shape (GitHub users with `account` rows including one ambiguous account, connections, projects) and asserts `board_path = repo_path`, linked accounts backfilled (each existing GitHub sign-in account as one linked account) except the ambiguous one, statuses mapped, and ticket refs rewritten. It also asserts that no unique index on `(user_id, provider)` exists, that two rows for one user at one provider insert, and that a duplicate `(provider, external_id)` is refused.

### Security tests

- Every new route: allowed, 403 (permission before id lookup), 404 out of scope, cross-org A vs B, project scope (admin on P1 gets nothing in P2), own vs other (`/api/me/linked-accounts` returns own rows only; DELETE of another person's row returns 404 with no existence leak; a body `userId` is ignored). Real guard and `withOrg`, never mocked.
- Per-connection webhook: wrong signature → 401 before any db read (spy shows no query); constant-time compare; missing secret → 401. Each plugin's verifier in the test kit.
- N2: the plugin host gives only the called connection's credential; org B's secret name is never read.
- BR-20 / FR-18 / FR-20: `linked_accounts` unique `(provider, external_id)` holds across many accounts per person (db int); the link callback state is tied to user + provider, and a replayed or swapped state is refused (API int); no token in a row or DTO; still user-level data, so no new RLS table; no email-based link in the better-auth config (API int: an OIDC email matching an existing user creates nothing).
- BR-11 / N6: no secret in any DTO, audit row, log line or run output; redaction per declared token pattern.
- Rule 6: hostile ticket text (Jira ADF, Trello markdown, GitLab notes with shell metacharacters) parsed as data, never in job spec env/args (job-spec unit).
- Plugin logo: path data only, no markup (web unit on `ProviderMark` rejecting non-path data).
- `resolve_project(provider, external_id, path, side)`: the board side matches only the board connection + `board_path`, the code side only the code connection + `repo_path`; a same-connection project matches once per side; another org's connection never matches; SECURITY DEFINER hardening kept (db int, as the 0045 tests).
- Runner tools: only plugin-declared tools, sha256 verified, no request text in the env value; board credentials never in the pod Secret (job-spec unit).
- GitHub connect no longer reads the sign-in token (API int asserts `ProviderTokens` is not called on connect).

### Coverage risks

- Moving `adapters/github/webhook.ts` / `github/app.ts` drops them from the `webhooks` / `secrets-tokens` sensitive groups. Agent call: the plan moves the globs to the new paths in the plugin packages and adds every plugin's webhook-verify and credential files plus the per-connection webhook route; `coverage-thresholds.json` is protected, so that PR waits for a human; no threshold lowered (testing).
- Plugin code leaves core, so core's measured lines shift and the new packages have no floor or baseline. Agent call: each plugin package gets a `packages` floor equal to core's (80 lines / 70 branches) in `coverage-thresholds.json` and a baseline entry set from its first CI run with `coverage-ratchet.ts --update`; core's floor and baseline are not lowered; if core's coverage drops because well-tested GitHub code left it, the PR adds core tests or files a `## Coverage exceptions` section. Protected files, so the PR waits for a human (testing).
- The auth group (90/72) gains OIDC and linking code: API int covers every branch, including refusals.
- New dev-only code (fake OIDC issuer, fake routes) counts toward the api floor: API int tests exercise it.
- The web floor (60) with many new screens: route tests + stories cover them.
- CI: one `unit` matrix row per new package in `.github/workflows/ci.yml` (testing.md §9); that edits CI, so the PR waits for a human. Agent call: package folders fit the matrix's `<dir>/<pkg>` path shape so only rows are added, not workflow logic (testing).
- Agent call: N11 is a boundary check in `scripts/` run by `pnpm lint` and tested in `pnpm test:scripts`, like `scripts/check-test-split.ts`, failing when a plugin `package.json` lists another `@agentdesk/*` package or a source file imports one; ESLint `no-restricted-imports` stays as the in-editor guard (testing).

## Needs approval

- `glab` CLI: GitLab runner tool, downloaded by the run pod at start, version pinned, sha256 verified. Approved by the human.
- `@agentdesk/plugin-sdk` (`packages/plugin-sdk`, new workspace package): plugin SDK and test kit. Approved by the human.
- `@agentdesk/plugin-github`, `plugin-gitlab`, `plugin-jira`, `plugin-trello`, `plugin-fake` (`plugins/*`, new workspace packages): built-in provider plugins. Approved by the human.

## Agent calls

- Agent call: the "cannot start runs until you link" notice shows only to people with `run:create` on the project (business: a viewer could not start runs even when linked).
- Agent call: unlinking the last sign-in method is refused (business: avoids lock-out; FR-17).
- Agent call: a new sign-in method whose email matches an existing user is refused, never merged or duplicated (business: FR-20).
- Agent call: GitLab trusts members of the project as trusted commenters (business: GitLab's equivalent of GitHub's rule).
- Agent call: stored `suspended` and `revoked` both show as "needs reconnect" (business: both mean the provider refuses access).
- Agent call: running runs are not cancelled when a plugin is removed (business: run lifecycle out of scope).
- Agent call: trigger mode offers only the board plugin's declared modes, one mode preselected (business: FR-1).
- Agent call: keep one project per (code connection, repo); a board may be shared (business: PRD does not forbid it).
- Agent call: in a mixed project only the code host's pull/merge requests start runs, not its issues (business: one board per project).
- Agent call: a code-host commenter is recognised through their linked account at the code provider; the reply goes on that pull/merge request (business: as today).
- Agent call: unlinking affects future comments only; run ownership is history (business).
- Agent call: the unlinked notice is shown only to the person themselves (business: no requirement asks admins to see others' links).
- Agent call: a project's repo or board cannot be changed after creation (business: not in the requirement).
- Agent call: no audit entry for link/unlink (business: not in FR-29).
- Agent call: OIDC sign-in only with `email_verified` true (business: sign-up gate needs a verified email).
- Agent call: one connection per provider account serves both the provider's code and board plugins (business, architecture: FR-10, J1).
- Agent call: a person links accounts per provider, not per plugin (business: FR-18).
- Agent call: unlink is per account; the person's other accounts keep working (business, architecture).
- Agent call: a provider with a linked account still offers "Link another account"; re-linking the same account is refused "already linked to you" with no new row (business, architecture).
- Agent call: commit author per BR-44; several or none → bot, never a guess (business, architecture, testing).
- Agent call: the FR-21 notice and `neededBy` mean no account linked at that provider (business, architecture, testing).
- Agent call: no cap on accounts per provider (business, architecture).
- Agent call: no per-project account pick; any linked account recognises the person where they hold `run:create` (testing, business, architecture).
- Agent call: `startLink` takes optional `selectAccount` so the tool lets the person choose (architecture).
- Agent call: unlinking an account that is also a sign-in method leaves the sign-in method (architecture).
- Agent call: the same account name on two hosts of one provider is out of scope; a `host` column can join the key later (architecture).
- Agent call: re-linking the same account is tested in API int and stories only, no e2e (testing).
- Agent call: the sign-in page lists OIDC providers by the operator-given name; per-org identity providers are not built (business: PRD non-goals).
- Agent call: internal ticket kind stays `issue | pr` (business, architecture, ui-ux: never shown; minimal change).
- Agent call: package names `@agentdesk/plugin-sdk` / `@agentdesk/plugin-<provider>`, folder `plugins/` at the repo root (architecture: visibly apart from Agent Desk code, no clash with Claude Code plugins).
- Agent call: plugin boundaries enforced by strict package deps and an ESLint `no-restricted-imports` block (architecture: FR-6).
- Agent call: the SDK repeats the few shared words it needs; core maps SDK values to contract DTOs in one module (architecture: rule 1 and SDK independence).
- Agent call: the api dev module is the only app import of a plugin package (`@agentdesk/plugin-fake/dev`) (architecture: dev-only fake controls).
- Agent call: plugin packages are private workspace packages, not published (architecture: T7 in-repo only).
- Agent call: plugin packages ship with the api and worker images; `PROVIDER_PLUGINS` chooses which run (architecture).
- Agent call: coverage floors for the new packages wait for a human (architecture: protected files).
- Agent call: six capability plugins grouped by provider plus `fake` and `fake-board`; `PROVIDER_PLUGINS` names capability plugins (architecture: T8).
- Agent call: `Provider` becomes an open `ProviderId` slug checked against the registry (architecture: FR-4).
- Agent call: SDK is plain data with one `PluginError` type, never provider text (architecture: a plugin can later be a service).
- Agent call: digit ticket refs rewritten to `#N` by migration; `ticket_number` kept unused; GitHub plugin accepts `12` and `#12`; linked-ref parsing moves into the GitHub plugin; run search matches ref text (architecture: T15).
- Agent call: linked accounts in a new `linked_accounts` table, sign-in methods stay in better-auth `account` (architecture: T14; no tokens, unique `(provider, external_id)`, plain index `(user_id, provider)`).
- Agent call: a person-way connection stores that person's refresh token in SecretStore; `config.method` records the way and `linked_by_user_id` who connected (architecture: BR-37).
- Agent call: per-connection webhook secret read by name from SecretStore so the signature is checked before any database access (architecture: rule 7).
- Agent call: board-only projects poll the board plugin; mixed projects also poll the code plugin's change-request comments, cursors per side (architecture: T6).
- Agent call: `checkoutRef` from the code plugin; replies go to `ticket_side` (architecture: T6).
- Agent call: `PluginError{reauth}` marks the connection revoked and fails non-retryably (architecture: FR-12).
- Agent call: OAuth refresh by the plugin host under a per-connection advisory lock (architecture: no double refresh).
- Agent call: commit identity per BR-44 (architecture).
- Agent call: change request URL found via `code.findChangeRequest(branch)` from pushed branches (architecture: provider-neutral FR-15).
- Agent call: code plugins declare `runnerTools`, installed with sha256 check at pod start behind one generic wrapper; GitHub keeps `gh` baked in (architecture: T8).
- Agent call: GitHub App keeps its deployment-wide webhook; token and person-way connections get a per-connection webhook with polling fallback (architecture).
- Agent call: test kit is a framework-free checker in `@agentdesk/plugin-sdk/testkit` (architecture: S8).
- Agent call: no email service (architecture: no email/password sign-in, T2).
- Agent call: `PROVIDER_PLUGINS` plus per-plugin Zod config merged into `parseConfig` (architecture: env only through the config schema).
- Agent call: sign-in providers read through an `IdentityProviderSource` interface (architecture: per-org source later, T10).
- Agent call: dev-only fake OIDC issuer in the api dev module, `node:crypto`, no new library (architecture, testing: offline S4).
- Agent call: better-auth never links a new sign-in account to an existing user by email (architecture: FR-20).
- Agent call: Connections tab after Invitations in org settings (ui-ux: people-first order).
- Agent call: Setup stays one step with the board defaulting to the same connection (ui-ux: G7).
- Agent call: Desk tab label "Repository and board" (ui-ux).
- Agent call: copy strings as listed in UI and Storybook (ui-ux: existing board style).
- Agent call: plugin logo is path data painted by `ProviderMark`, never markup (ui-ux: XSS).
- Agent call: linked accounts query key is session-scoped (ui-ux: user-level data).
- Agent call: the UI groups by provider with capability chips (ui-ux: T8).
- Agent call: `ConnectDialog` starts with the method choice when there are two or more methods (ui-ux: T11/T12).
- Agent call: Profile is drawn in the non-org shell like MyInvitations (ui-ux).
- Agent call: the "Link another" hint tells the person to sign out of the provider or pick another account there (ui-ux: no control over the provider's session).
- Agent call: Unlink stays allowed when the provider is unavailable (ui-ux: lets a person clean up).
- Agent call: no optimistic updates on Profile (ui-ux: the server decides refusals).
- Agent call: `TicketRef` accessible name adds the kind word; GitHub "PR #148" becomes "#148" with the PR glyph (ui-ux: T15).
- Agent call: local e2e uses `fake` (repo + board) and `fake-board` plugins; `fake` offers every connect way (testing: offline cross-tool loops).
- Agent call: `fake` and `fake-board` are plugin packages built only from the SDK + test kit (testing: S8).
- Agent call: fake OIDC issuer in-repo, no mock-IdP image or JOSE library (testing: no new dependency).
- Agent call: GitLab/Jira/Trello fixtures built from published API examples, scrubbed, with a source README (testing: T9, no live accounts).
- Agent call: N11 boundary check script run by `pnpm lint` (testing: package independence).
- Agent call: package folders fit the CI matrix path shape (testing: only rows added).
- Agent call: sensitive coverage globs move to the plugin packages; protected file waits for a human (testing).
- Agent call: each plugin package gets core's floor and a first-run baseline; core's numbers not lowered (testing).
- Agent call: S3 "unchanged" means phase 3 edits no GitHub or GitLab plugin file or existing test-kit check, and phase-3 contract changes are additive only (business).
- Agent call: the phase-1 paper review (a section inside the provider-plugin SDK ADR) is written by a phase-1 plan task as a concept-to-contract table with gaps (testing, business).

## Open questions

None.

## E2E requirements

These rules are requirements. Each is what a user can see at the UI (Connections, project setup, Profile, sign-in, run page, Members/Invitations) plus the board ticket itself; the feature is done when every case below passes as an e2e spec. Derived from this spec's business rules and testing plan, not from the code.

### Rules

| Id | Category | Rule | Source |
| --- | --- | --- | --- |
| BR-1 | conditional-display | When an org admin opens Connections, they see every installed provider with its name, logo and what it offers (code, board), from the installed plugins only. | spec Rules BR-1; UI (OrgConnections) |
| BR-2 | happy-path | When an org admin follows a provider's connect steps, the new connection shows in the list as working with its account name. | spec Rules BR-2; UI (J1 connect, ConnectDialog) |
| BR-3 | permission | When a member, viewer or project admin opens Connections or calls its API, they get no access (403); a user of another org never sees the connection (404). | spec Rules BR-3; Tenancy and permission; UI (forbidden) |
| BR-4 | conditional-display | When a connection's access is revoked or expired at the provider, Connections shows it as "needs reconnect" with a reconnect action, and its projects show they cannot start runs. | spec Rules BR-4; States; UI (row health, project banners) |
| BR-5 | state-transition | When an org admin reconnects a "needs reconnect" connection, it shows working again and its projects start runs again. | spec Rules BR-5; Lifecycle |
| BR-6 | conditional-display | When a provider's plugin is removed from the deployment, its connections and projects still show, marked unavailable, and nothing is deleted; re-adding the plugin shows them working. | spec Rules BR-6; Edge cases; Testing (two-phase) |
| BR-7 | validation | When an org admin creates a project, the repo picker lists only code-capable connections and the board picker only board-capable ones; both are required. | spec Rules BR-7; Limits and validation; UI (Setup1) |
| BR-8 | happy-path | When an org admin picks a repo from one provider and a board from another (e.g. GitLab + Jira), the project is created and shows both. | spec Rules BR-8; UI (J1 project) |
| BR-9 | happy-path | When an org admin picks the same connection for repo and board (GitHub with GitHub), the project is created as today. | spec Rules BR-9; UI (Setup1 default) |
| BR-10 | conditional-display | When the chosen board's plugin supports only webhook or only polling, setup offers only that mode. | spec Rules BR-10; Limits and validation |
| BR-11 | security | When a connection credential (e.g. a token) has been saved, no screen or API shows it again, and it never appears in run output, events or logs. | spec Rules BR-11; Limits and validation; UI (secret hint) |
| BR-12 | side-effect | When a linked member with `run:create` posts a command comment on a ticket of the project's board (any provider), a run starts, works in the project's repo, opens a pull/merge request there, and posts the result comment on the board ticket. | spec Rules BR-12; Lifecycle (what users see) |
| BR-13 | permission | Superseded by [ADR 0051](../../adr/0051-provider-user-mapping-replaces-account-linking.md). When the comment author's provider account is not linked to any user, no run starts and the ticket gets no comment. | spec Rules BR-13; Edge cases |
| BR-14 | permission | Superseded by [ADR 0051](../../adr/0051-provider-user-mapping-replaces-account-linking.md). When the author is linked but lacks `run:create` on that project (e.g. viewer, or admin of another project only), no run starts. | spec Rules BR-14; Edge cases |
| BR-15 | permission | When a GitHub or GitLab commenter is not a trusted commenter there (outside contributor / not a project member), no run starts even if linked; on Jira and Trello any commenter who is linked and holds `run:create` may start a run (T4). | spec Rules BR-15; Testing (fake trust flag) |
| BR-16 | edge | When the same comment arrives twice (webhook retry, or webhook and poll), at most one run starts. | spec Rules BR-16; Edge cases |
| BR-17 | conditional-display | When a run's board ticket and pull/merge request are on different providers, the run page links both. | spec Rules BR-17; UI (run detail) |
| BR-18 | happy-path | Superseded by [ADR 0051](../../adr/0051-provider-user-mapping-replaces-account-linking.md). When a person opens their profile, they see their sign-in methods and, per installed identity-capable provider, every account they linked there (account name and Unlink) plus a Link action. | spec Rules BR-18; UI (Profile) |
| BR-19 | happy-path | Superseded by [ADR 0051](../../adr/0051-provider-user-mapping-replaces-account-linking.md). When a person links a provider account by signing in at that provider, the profile lists it under that provider with its account name, next to any account already linked there. | spec Rules BR-19; UI (Link first / Link another) |
| BR-20 | validation | Superseded by [ADR 0051](../../adr/0051-provider-user-mapping-replaces-account-linking.md). When a person tries to link a provider account already linked to another user, linking is refused with "already linked to another Agent Desk user" and no name. | spec Rules BR-20; Limits and validation |
| BR-21 | validation | Superseded by [ADR 0051](../../adr/0051-provider-user-mapping-replaces-account-linking.md). When a person already has an account linked at a provider, the profile still offers "Link another account" there; linking an account they already linked is refused with "already linked to you" and adds no row. | spec Rules BR-21; UI (Profile) |
| BR-22 | state-transition | Superseded by [ADR 0051](../../adr/0051-provider-user-mapping-replaces-account-linking.md). When a person unlinks one account, only comments from that account stop starting runs; their other linked accounts keep working; existing runs keep them as owner. | spec Rules BR-22; UI (unlink confirm) |
| BR-23 | validation | When a person tries to remove their last sign-in method, it is refused with a message that one is required. | spec Rules BR-23; UI (Sign-in methods) |
| BR-24 | conditional-display | Superseded by [ADR 0051](../../adr/0051-provider-user-mapping-replaces-account-linking.md). When a person with `run:create` on a project has not linked the provider of its board (no account linked at that provider), the project page and their profile tell them they cannot start runs from that board until they link it, with a link action. | spec Rules BR-24; UI (project banners) |
| BR-25 | happy-path | When a person with no GitHub account signs in through an OIDC identity provider configured by the operator for the whole deployment (T2, T10) using an invited verified email, they get one Agent Desk identity and can accept the invitation. | spec Rules BR-25; UI (Sign-in) |
| BR-26 | edge | When someone signs in with a new method whose email matches an existing user, no account is merged or created; they see they must sign in with their existing method and add this one from their profile. | spec Rules BR-26; Edge cases |
| BR-27 | compatibility | When an existing GitHub user signs in as before, they land where they did, and their profile shows GitHub as both a sign-in method and a linked account. | spec Testing, Not provable by e2e |
| BR-28 | compatibility | When a project created before this change gets a command comment, it runs exactly as before, with no owner action. | spec Rules BR-28; Lifecycle |
| BR-29 | permission | When a person in two orgs starts runs from boards in both, each run is checked against their role in that project only, and neither org's pages show the other's data. | spec Rules BR-29; Edge cases |
| BR-30 | permission | When a project admin opens the invite dialog, they can invite into their own projects only, with roles admin, member or viewer (T5), and the whole-org scope is not offered (exists). | spec Rules BR-30; Testing (exists) |
| BR-31 | permission | When anyone tries to grant a role higher than their own or outside their scope, it is refused (403) (FR-26; exists). | spec Rules BR-31; Testing (exists) |
| BR-32 | happy-path | When a project admin invites an email not in the org and the person accepts, they join the org seeing only that project (FR-25, S6; exists). | spec Rules BR-32; Testing (exists) |
| BR-33 | side-effect | When an invitation is created, accepted, declined or revoked, or a role changes or a member is removed, the audit of that level shows it (FR-29; exists). | spec Rules BR-33; Testing (exists) |
| BR-34 | side-effect | When a linked person with `run:create` comments a command on the code host's pull/merge request of a mixed project, a run starts and its result is posted on that pull/merge request (T6). | spec Rules BR-34 |
| BR-35 | edge | When someone comments a command on an issue of the code host in a project whose board is another provider, no run starts. | spec Rules BR-35; Edge cases |
| BR-36 | conditional-display | Superseded by [ADR 0051](../../adr/0051-provider-user-mapping-replaces-account-linking.md). When a project's board and code host are different providers, the unlinked notice (BR-24) names each of the two the person has not linked. | spec Rules BR-36; UI (project banners) |
| BR-37 | happy-path | When an org admin connects a provider, they can choose to connect as a bot/app (token or app install) or as a person (sign in at the provider), where the plugin offers both (T3, T11, T12: GitHub app install, pasted token or as a person; GitLab, Jira and Trello pasted token or as a person); the connection shows which way it was made and, for a person, as whom. | spec Rules BR-37; UI (ConnectDialog) |
| BR-38 | happy-path | When an org admin connects GitHub for repositories, it works whether or not they signed in to Agent Desk with GitHub (T3: login and repository access are separate flows). | spec Rules BR-38; Testing |
| BR-39 | validation | When an OIDC identity provider returns an email that is not marked verified, sign-in is refused and no account is made (the sign-up gate needs a verified email, org-onboarding BR-1). | spec Rules BR-39 |
| BR-40 | conditional-display | When a person opens the sign-in page, they see "Sign in with GitHub" plus one button per configured OIDC identity provider, with the name the deployment gives it; no other method (T2). | spec Rules BR-40; UI (SignIn) |
| BR-41 | state-transition | When a connection made as a person stops working because that person's access is revoked at the provider, it shows "needs reconnect" (BR-4) and its projects start no runs until an admin reconnects. | spec Rules BR-41; States |
| BR-42 | conditional-display | When a run, ticket or project list shows a ticket or pull/merge request, it shows the id exactly as the provider gives it and a link "Open in {provider name}" (T15, FR-3). | spec Rules BR-42; UI (TicketRef) |
| BR-43 | happy-path | Superseded by [ADR 0051](../../adr/0051-provider-user-mapping-replaces-account-linking.md). When a person with two accounts linked at one provider comments a command from either, in any project where they hold `run:create`, a run starts with them as owner. | spec Rules BR-43; Edge cases |
| BR-44 | side-effect | Superseded by [ADR 0051](../../adr/0051-provider-user-mapping-replaces-account-linking.md). When a run commits, the commits are authored by the commenting account if the trigger comment is on the code host; else by the owner's only linked account at the code host's provider; with none or several, by the bot. | spec Testing, Not provable by e2e |

### Test cases

#### BR-1: Connections lists installed providers

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-1.1 | positive | local | Org admin; the stack installs the `fake` and `fake-board` plugins only | 1. Open Settings > Connections | The "Available tools" section has one card per installed provider (`fake`, `fake-board`), each with its name, logo (or monogram), the chips "Code" and/or "Board" it offers, and a Connect button; no other provider card is listed |
| TC-1.2 | negative | local | Same stack; GitHub, GitLab, Jira and Trello are not installed | 1. Open Settings > Connections | No card for GitHub, GitLab, Jira or Trello appears under "Available tools" |

#### BR-2: Connect a provider

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-2.1 | positive | local | Org admin on Connections; `fake` offers a redirect connect | 1. Press **Connect** on the `fake` card 2. Complete the redirect at the fake provider and return | Under "Connected" a new row shows the provider, its account name and the health "Working" |
| TC-2.2 | positive | local | Org admin on Connections; `fake-board` connects with a form with a secret field | 1. Press **Connect** on the `fake-board` card 2. Fill the declared fields and the secret field 3. Press **Connect** in the dialog | The dialog closes; a new row under "Connected" shows the account name and "Working" |
| TC-2.3 | negative | local | Org admin; the `fake-board` dialog is open | 1. Leave a required declared field empty 2. Press **Connect** | A message under that field says to enter it; no row is added; the dialog stays open |
| TC-2.4 | negative | local | Org admin; the `fake-board` dialog is open; the fake provider refuses the details | 1. Fill the fields with details the provider refuses 2. Press **Connect** | A banner at the top of the dialog reads "Could not connect to {Provider}" and "Check the details and try again." with a request id; the fields are kept; no row is added |

#### BR-3: Connections is closed to non-admins

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-3.1 | permission | local | Signed in as a member of org A | 1. Open org A settings and look for the Connections entry 2. Open the Connections page address directly 3. Send `GET /api/connections` as that member | No Connections tab in the side menu; the page shows "You don't have access" with "Go to projects"; the API answers 403 |
| TC-3.2 | permission | local | Signed in as a viewer of org A | 1. Open the Connections page address directly 2. Send `GET /api/connections` | The page shows "You don't have access"; the API answers 403 |
| TC-3.3 | permission | local | Signed in as an admin of one project only in org A | 1. Look for the Connections entry in the org settings menu 2. Send `GET /api/connections` | No Connections tab; the API answers 403 (a project grant gives no org-level permission) |
| TC-3.4 | permission | local | Org A has a connection C; signed in as an org admin of org B only | 1. Request org A's connection C by its id through the API as the org B admin | The API answers 404; nothing of C is shown |
| TC-3.5 | permission | local | Signed in as an org admin of org A | 1. Open Settings > Connections | The page opens and lists org A's connections; Connect buttons are present |

#### BR-4: Revoked connection shows needs reconnect

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-4.1 | state | local | Org admin; a working `fake` connection used by project P | 1. Revoke the connection at the fake provider using the stack's dev route 2. Reload Connections 3. Open project P | The connection row shows "Needs reconnect" with the message "{Provider} no longer accepts this connection. Reconnect it to keep runs starting." and a Reconnect button; project P shows a "Needs reconnect" banner with "Open Connections" |
| TC-4.2 | negative | local | Same state; a linked member with `run:create` on P | 1. Post a command comment on a ticket of P's board | No run starts and no result comment appears on the ticket |
| TC-4.3 | negative | local | Connection revoked; a viewer of project P | 1. Open Connections as the viewer | No Reconnect button is offered (no Connections access) |

#### BR-5: Reconnect restores runs

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-5.1 | state | local | Org admin; a "Needs reconnect" connection used by project P | 1. Press **Reconnect** on the row 2. Complete the same connect steps | The row shows "Working"; project P no longer shows the needs-reconnect banner |
| TC-5.2 | state | local | Connection just reconnected; a linked member with `run:create` on P | 1. Post a command comment on a ticket of P's board | A run starts for P |
| TC-5.3 | negative | local | Connection is "Needs reconnect"; org admin opens its row menu | 1. Open the row menu | The single item is "Reconnect"; the project still starts no runs until the reconnect completes |

#### BR-6: Plugin removal marks things unavailable

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-6.1 | state | local | Phase 1: a project with a `fake-board` board and one run exist. Phase 2: the stack restarts without `fake-board` installed | 1. Open Connections 2. Open the project and its runs list | The `fake-board` connection row shows "Unavailable" with "{Provider} is not installed on this deployment. Its projects keep their history; runs cannot start until an operator adds it back." and no Reconnect; no `fake-board` card under "Available tools"; the project shows an "{Provider} is unavailable" banner and its run is still listed |
| TC-6.2 | state | local | Phase 3: the stack restarts with `fake-board` installed again | 1. Open Connections and the project | The connection shows its previous health (Working) and the project shows no unavailable banner |
| TC-6.3 | negative | local | Plugin removed; a linked member with `run:create` | 1. Post a command comment on a ticket of that board | No run starts |
| TC-6.4 | state | mock | Mocked data: a connection whose provider (Trello) is not installed, and a project on it with one run | 1. Open Connections 2. Open the project and its runs list | The connection row is marked "Unavailable" and has no Reconnect; the project is still listed and its run is shown; Trello is not shown under "Available tools" |

#### BR-7: Project pickers filter by capability

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-7.1 | positive | mock | Org admin with a code-only connection and a board-only connection; mocked connections | 1. Open New project, step 1 2. Open the Connection picker in "Repository" 3. Open the Connection picker in "Board" | The Repository picker lists only the code-capable connection ("{Provider} · {account}"); the Board picker lists only the board-capable connection |
| TC-7.2 | negative | mock | Same state; step 1 open | 1. Pick a repository only 2. Press **Continue** | "Pick a board." shows under the board list; the page does not advance |
| TC-7.3 | negative | mock | Same state; step 1 open | 1. Pick a board only 2. Press **Continue** | "Pick a repository." shows under the repository list; the page does not advance |
| TC-7.4 | state | mock | Org admin; no connection offers a board | 1. Open step 1 | The Board group reads "No connected tool offers a board." with "Open Connections"; Continue is disabled |

#### BR-8: Mixed-provider project

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-8.1 | positive | local | Org admin; connected `fake` (code) and `fake-board` (board) | 1. Open New project, step 1 2. Pick the `fake` connection and a repository 3. Pick the `fake-board` connection and a board 4. Press **Continue** and finish the setup | The project is created; its project page shows the repository from `fake` and the board from `fake-board`, each with its provider |

#### BR-9: Same-connection project

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-9.1 | positive | local | Org admin; one connected `fake` that offers code and board | 1. Open step 1; check the Board Connection picker 2. Pick a repository and a board 3. Press **Continue** and finish the setup | The Board picker defaults to the same connection as the repository; the project is created and shows both repository and board on that connection |

#### BR-10: Trigger mode follows the board plugin

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-10.1 | positive | mock | Mocked board plugin declaring polling only | 1. Pick that board in step 1 | The trigger choice offers only Polling and it is preselected; no Webhook option |
| TC-10.2 | positive | mock | Mocked board plugin declaring webhook only | 1. Pick that board in step 1 | The trigger choice offers only Webhook and it is preselected; no Polling option |
| TC-10.3 | positive | mock | Mocked board plugin declaring both | 1. Pick that board in step 1 | Both Webhook and Polling are offered |

#### BR-11: Credentials are never shown again

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-11.1 | positive | local | Org admin; a `fake-board` connection saved with a known secret value | 1. Open the connect dialog for `fake-board` again (Reconnect) 2. Request `GET /api/connections` | The secret field is empty; the response contains no secret value |
| TC-11.2 | positive | local | Same connection used by a project; a run completes on it | 1. Open the run page and read its output and events | The secret value appears nowhere in the run output or events |

#### BR-12: Command comment on any board starts a run

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-12.1 | positive | local | Mixed project (`fake` repo + `fake-board` board); a member with `run:create` whose `fake-board` account is linked | 1. Post a command comment on a `fake-board` ticket | A run appears for the project owned by that member; it works in the `fake` repo and a change request opens there; the result comment is posted on the `fake-board` ticket |
| TC-12.2 | positive | local | Same-connection project; a linked member with `run:create` | 1. Post a command comment on a ticket of the board | A run starts, a change request opens and the result comment appears on the ticket |

#### BR-13: Unlinked author starts nothing

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-13.1 | negative | local | Project with a `fake-board` board; a comment author whose `fake-board` account is linked to nobody | 1. Post a command comment on a ticket | No run starts and the ticket gets no comment |
| TC-13.2 | negative | local | Member who unlinks between comment and processing | 1. Post a command comment, and unlink the account before the comment is processed | No run starts |

#### BR-14: Author without run:create starts nothing

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-14.1 | permission | local | Project P; a linked viewer of P | 1. Post a command comment on a ticket of P's board | No run starts; the ticket gets no comment |
| TC-14.2 | permission | local | Projects P1 and P2; a linked user who is admin of P2 only | 1. Post a command comment on a ticket of P1's board | No run starts for P1 |
| TC-14.3 | permission | local | Same user | 1. Post a command comment on a ticket of P2's board | A run starts for P2 |

#### BR-15: Trusted commenter rule

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-15.1 | permission | local | Project with a `fake` board; the commenter is linked and holds `run:create`; the comment is posted with a non-trusted author value | 1. Post a command comment on the `fake` board as that commenter | No run starts |
| TC-15.2 | permission | local | Same project; commenter linked, holding `run:create`; the comment is posted with a trusted author value | 1. Post a command comment on the `fake` board | A run starts |
| TC-15.3 | boundary | local | A project on the `fake-board` board (stands in for Jira/Trello: author is always trusted); commenter linked with `run:create`, not a project member of the code host | 1. Post a command comment on the `fake-board` board | A run starts |

#### BR-16: Duplicate comment starts one run

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-16.1 | negative | local | Project with a webhook-fed `fake-board` board; a linked member with `run:create` | 1. Deliver the same comment twice by webhook 2. Open the project's runs list | Exactly one run exists for that comment |
| TC-16.2 | negative | local | Project that uses polling and also receives the webhook | 1. Deliver the comment by webhook and let polling pick it up 2. Open the runs list | Exactly one run exists for that comment |

#### BR-17: Run page links both refs

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-17.1 | positive | local | A run of a mixed project with its change request opened | 1. Open the run page | The run shows the `fake-board` ticket ref and the `fake` change request ref, with one "Open in {Provider}" action per ref |
| TC-17.2 | boundary | local | A run of a mixed project whose change request is not yet opened | 1. Open the run page | Only the ticket ref and its "Open in {Provider}" action are shown |

#### BR-18: Profile content

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-18.1 | positive | local | Signed-in person with two accounts linked at `fake-board` and none at `fake`; both are identity-capable | 1. Open the account menu and press **Profile** | The account menu shows name and email, "Profile", "My invitations", "Logout". The Profile page has "Linked accounts" with a group per provider; the `fake-board` group lists both rows ("@{login}", "Linked {date}", Unlink) and "Link another {Provider} account"; the `fake` group reads "Not linked" with a "Link" button; a "Sign-in methods" section lists the methods |
| TC-18.2 | boundary | local | Person where no installed provider has identity capability | 1. Open Profile | "Nothing to link yet" and "None of the tools connected in your organizations needs a linked account." show; Sign-in methods still shows |

#### BR-19: Link a provider account

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-19.1 | positive | local | Person with no `fake-board` account linked | 1. On Profile press **Link** in the `fake-board` group 2. Complete the fake identity redirect as account #1 and return | The group shows one row "@{login}" and a banner "Linked @{login}" |
| TC-19.2 | positive | local | Same person with account #1 linked | 1. Press **Link another {Provider} account** 2. Complete the redirect as account #2 | The group lists both accounts with their names |

#### BR-20: Account linked to another user is refused

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-20.1 | negative | local | User A has `fake-board` account #1 linked; user B signed in | 1. As user B press **Link** in the `fake-board` group 2. Complete the redirect as account #1 | A banner reads "That {Provider} account is already linked to another Agent Desk user."; it does not name user A; B's rows are unchanged |
| TC-20.2 | positive | local | One person linking two different accounts at one provider | 1. Link account #1, then account #2 | Both link (no refusal) |

#### BR-21: Linking an account you already linked

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-21.1 | positive | mock | Mocked Profile with one account at a provider | 1. Open Profile | "Link another {Provider} account" sits next to the account's Unlink, with the hint "Sign out of {Provider} first, or pick another account there, to link a different one." |
| TC-21.2 | negative | mock | Mocked link-return answered "already yours" | 1. Press **Link another {Provider} account** and return from the provider | A banner reads "@{login} is already linked to you."; rows are unchanged |

#### BR-22: Unlink one account

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-22.1 | state | local | Person with `fake-board` accounts #1 and #2 linked and a run owned by them | 1. Press Unlink on #1 2. Confirm in the dialog "Unlink @{login}?" | Row #1 is removed; row #2 stays; the earlier run still shows the person as owner |
| TC-22.2 | negative | local | Same state after unlink; member has `run:create` | 1. Comment a command as account #1 | No run starts |
| TC-22.3 | positive | local | Same state | 1. Comment a command as account #2 | A run starts owned by the person |
| TC-22.4 | negative | local | Unlink dialog open | 1. Press **Cancel** | Nothing is removed |

#### BR-23: Last sign-in method

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-23.1 | negative | local | Person with one sign-in method | 1. Open Profile > Sign-in methods 2. Try Remove on the only method | Remove is disabled with the hint "You need at least one way to sign in."; the method stays "Added" |
| TC-23.2 | negative | local | Same person | 1. Send `POST /auth/unlink-account` with `{providerId}` of the only method | The response is 400 with code `FAILED_TO_UNLINK_LAST_ACCOUNT` (assert the status and the code, not the English text); the method stays |
| TC-23.3 | positive | local | Person with two sign-in methods | 1. Remove one method and confirm | It is removed; the other stays and its Remove is now disabled |

#### BR-24: Unlinked-provider notice

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-24.1 | positive | local | Member with `run:create` on project P (board `fake-board`); no `fake-board` account linked | 1. Open project P 2. Open Profile | P shows "Link your {Provider} account" with "Link to the Profile"; the Profile group shows "Not linked" with "Needed by {project}" |
| TC-24.2 | permission | local | Viewer of P with no account linked | 1. Open project P | No unlinked banner appears |
| TC-24.3 | negative | local | Member with `run:create`; one `fake-board` account then linked | 1. Link one account 2. Open P | The banner and "Needed by" are gone |

#### BR-25: OIDC sign-in with invitation

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-25.1 | positive | local | The stack configures the fake OIDC issuer as operator IdP; an invitation exists for a verified email; person has no GitHub account | 1. Open the sign-in page 2. Press **Sign in with {name}** 3. Authenticate at the fake issuer with the invited email 4. Press the button named "Accept" (exact: true), next to "Decline" (it calls `POST /api/me/invitations/:invitationId/accept`) | The person is signed in with one Agent Desk identity and joins the org through the invitation |

#### BR-26: Email match is not merged

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-26.1 | negative | local | A user exists with email E through the first method; the fake OIDC issuer authenticates E | 1. Press **Sign in with {name}** 2. Authenticate with E | A banner reads "This email already has an Agent Desk account. Sign in the way you did before, then add this method from your profile."; no session; no second user exists |

#### BR-27: Existing GitHub sign-in

Not e2e: the built-in GitHub sign-in needs real GitHub OAuth and a stack cannot hold pre-migration rows; proved by the db migration int and the API auth int (spec ## Testing).

#### BR-28: Existing projects run as before

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-28.1 | positive | local | A same-connection `fake` project made the way the existing e2e setup makes one; a linked member with `run:create` | 1. Run the existing run scenarios (`run.spec.ts`, `e2e-local.ts`) unchanged | Each scenario passes as before: comment, run, change request and result comment, with no owner action |

#### BR-29: Two orgs, checked per project

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-29.1 | permission | local | One person with accounts linked, role `run:create` in project P-A (org A) and viewer in P-B (org B) | 1. Comment a command on the P-A board 2. Comment a command on the P-B board | A run starts in P-A; none in P-B |
| TC-29.2 | permission | local | Same person with `run:create` in both orgs | 1. Comment on both boards without signing out 2. Switch org and open each org's runs and Connections | A run starts in each; org A's pages show no org B runs or connections and vice versa |

#### BR-30: Project admin invite dialog

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-30.1 | permission | local | Project admin of P1 (no org role) | 1. Open the invite dialog in P1's members (fields "Email", "Role", "Access") | The Access cards offer "Some projects" with only P1 selectable and not "Whole organization"; roles offered are admin, member and viewer |

#### BR-31: Granting too high is refused

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-31.1 | permission | local | Project admin of P1 | 1. Send `POST /api/orgs/:orgId/invitations` for the owner role 2. Send `POST /api/orgs/:orgId/invitations` scoped to project P2 | Both answer 403 |
| TC-31.2 | permission | local | Org admin | 1. Send `POST /api/orgs/:orgId/invitations` for the owner role | Answers 403 |

#### BR-32: Project admin invites an outside email

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-32.1 | positive | local | Project admin of P1; an email not in the org | 1. Invite that email to P1 as member 2. As that person accept the invitation | The person joins the org and sees only P1 |

#### BR-33: Invitation events are audited

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-33.1 | positive | local | Org admin; an org invitation exists | 1. Create, accept, decline and revoke an invitation (`POST/DELETE /api/orgs/:orgId/invitations...`, `POST /api/me/invitations/:id/accept` and `/decline`); change a member's role (`/api/orgs/:orgId/members/:userId/role`); remove a member (`/api/orgs/:orgId/members/:userId`) 2. Open the org audit (`/api/orgs/:orgId/audit`) | The org audit shows: "invited {email} as {role}", "accepted an invitation as {role}", "declined an invitation", "revoked the invitation for {email}", "changed {x}'s role from A to B", "removed {x} from the organization" |
| TC-33.2 | positive | local | Project admin of P1 | 1. Do the same events on P1 (`/api/projects/:projectId/members...`) 2. Open the project audit (`/api/projects/:projectId/audit`) | The project audit shows the invitation sentences above and "changed {x}'s project role from A to B", "removed {x} from this project" |
| TC-33.3 | permission | local | A project-level event; a project admin | 1. Open the org audit as the project admin | The project admin sees only the project audit events they may see |

#### BR-34: Run from a change request comment

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-34.1 | positive | local | Mixed project; a linked member with `run:create` whose `fake` account is linked | 1. Comment a command on a change request of the `fake` repo | A run starts and its result is posted on that change request |

#### BR-35: Code-host issue comment in a mixed project

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-35.1 | negative | local | Mixed project; a linked member with `run:create` | 1. Comment a command on an issue of the `fake` repo | No run starts and nothing is posted |

#### BR-36: Notice names every unlinked provider

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-36.1 | positive | local | Mixed project (`fake` code, `fake-board` board); member with `run:create`, accounts linked at neither | 1. Open the project | The notice names both providers |
| TC-36.2 | boundary | local | Same member with `fake-board` linked only | 1. Open the project | The notice names only `fake` |

#### BR-37: Connect as a bot or as a person

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-37.1 | positive | local | Org admin; the `fake` plugin declares three ways: "App install" (redirect), "Pasted token" (form with a secret field "Token") and "As a person" (redirect) | 1. Press **Connect** on `fake` 2. See the "How should Agent Desk connect?" choice 3. Pick "Pasted token", fill "Token", press **Connect** | The row contains "Pasted token" and no person name (assert with contains) |
| TC-37.2 | positive | local | Org admin | 1. Press **Connect** on `fake` 2. Pick "As a person" and complete the redirect | The row contains "As a person, as {login}" (assert with contains) |
| TC-37.3 | boundary | local | `fake-board` offers a single way | 1. Press **Connect** | The method choice is skipped and the form shows directly |

#### BR-38: Connect GitHub-style without GitHub sign-in

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-38.1 | positive | local | Org admin signed in by dev-login, never with `fake` | 1. Press **Connect** on the `fake` card and finish | The connection is "Working" and its repositories can be picked |

#### BR-39: Unverified OIDC email refused

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-39.1 | negative | local | Fake OIDC issuer returns `email_verified=false` for the e2e user | 1. Press **Sign in with {name}** 2. Authenticate | A "Sign-in failed" banner shows with a request id; the person is not signed in and no account exists |
| TC-39.2 | positive | local | The issuer returns `email_verified=true` | 1. Sign in the same way | The person is signed in |

#### BR-40: Sign-in page methods

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-40.1 | positive | local | The stack's `AUTH_OIDC_PROVIDERS` has one fake issuer with a given name | 1. Open the sign-in page | Buttons "Sign in with GitHub" and "Sign in with {name}" show; no other method |
| TC-40.2 | boundary | mock | Mocked config with no OIDC provider | 1. Open the sign-in page | Only "Sign in with GitHub" shows |
| TC-40.3 | boundary | mock | Mocked config with several OIDC providers | 1. Open the sign-in page | One button per provider with its name, plus GitHub |

#### BR-41: Person-way connection revoked

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-41.1 | state | local | A `fake` connection made as a person, used by project P | 1. Revoke that person's access at the fake provider by the dev route 2. Open Connections | The row shows "Needs reconnect" |
| TC-41.2 | negative | local | Same | 1. Comment a command on P's board as a linked member with `run:create` | No run starts until an admin reconnects |

#### BR-42: Ids as the provider gives them

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-42.1 | positive | local | A `fake-board` ticket with id `FB-12` and a run started from it | 1. Open the runs list and the run page | The id shows exactly as FB-12 with "Open in {Provider}" |
| TC-42.2 | positive | local | A run with a change request numbered like #N | 1. Open the run page | The change request shows as given (#N) with "Open in {Provider}" |

#### BR-43: Two accounts, either comments

| Case | Type | Env | Given | Steps | Expected |
| --- | --- | --- | --- | --- | --- |
| TC-43.1 | positive | local | A user with `fake-board` accounts #1 and #2 linked, `run:create` in P1 and P2 | 1. Comment as #1 on P1's board 2. Comment as #2 on P2's board | A run starts in each, both owned by that user |

#### BR-44: Commit author

Not e2e: the fake pod makes no commit identity a person could see; proved by the run-author unit and the job-spec unit (spec ## Testing).

### Open questions

None.
